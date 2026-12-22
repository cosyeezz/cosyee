import { expect, it, vi } from 'vitest';
import { createJob, WindowsJob } from './windowsJob.js';

vi.mock('node:net', async () => {
  const { PassThrough } = await import('node:stream');
  return { Socket: class extends PassThrough { connect() {} } };
});

it('创建调用前绑定专用 Job 和且仅三个标准句柄，创建失败完整释放', () => {
  const calls: string[] = [];
  const attributes: number[][] = [];
  const closed: number[] = [];
  let next = 100;
  let limits = 0;
  const api: Parameters<typeof createJob>[0] = {
    address: () => 777n, systemDir: 'C:\\Windows\\System32', systemDirectory: () => 0,
    createJob: () => 77, error: () => 0, flags: () => 1,
    setJob(_job, _kind, b) {
      if (Buffer.isBuffer(b)) limits = b.readUInt32LE(16);
      return 1;
    },
    pipe: () => next++,
    client(_h, b) {
      if (Buffer.isBuffer(b)) b.writeUInt32LE(process.pid);
      return 1;
    },
    init(_b, _count, _flags, size) {
      if (Buffer.isBuffer(size)) size.writeBigUInt64LE(64n);
      return 1;
    },
    update(_table, _flags, key, value) {
      if (!Buffer.isBuffer(value)) throw new Error('attribute');
      calls.push('update');
      const row = [Number(key)];
      for (let i = 0; i < value.length; i += 8) row.push(Number(value.readBigUInt64LE(i)));
      attributes.push(row);
      return 1;
    },
    create(_file, _line, _p, _t, inherit, flags, _env, _cwd, startup) {
      calls.push('create');
      expect(inherit).toBe(1);
      expect(flags).toBe(0x80408);
      if (!Buffer.isBuffer(startup)) throw new Error('startup');
      expect([80, 88, 96, 104].map(i => Number(startup.readBigUInt64LE(i)))).toEqual([100, 101, 102, 777]);
      return 0;
    },
    dispose: () => { calls.push('dispose'); return 0; },
    close: h => { closed.push(Number(h)); return 1; },
    queryJob: () => 0, terminate: () => 0, member: () => 0, wait: () => 0, exitCode: () => 0, open: () => 0,
  };
  const file = 'C:\\probe.exe';
  expect(() => createJob(api, { file, line: file, argv: [file], cwd: 'C:\\', environment: Buffer.alloc(4) }))
    .toThrowError('Win32 CreateProcessW');
  expect(limits).toBe(0x2000);
  expect(calls).toEqual(['update', 'update', 'create', 'dispose']);
  expect(attributes).toEqual([[0x2000d, 77], [0x20002, 100, 101, 102]]);
  expect(closed).toEqual([100, 101, 102, 77]);
});

// 用模拟 Job 验证大成员集，不在 CI 上启动数百个进程。
function fixture(count: number, truncated = false) {
  let sealed = false;
  let terminated = false;
  let pending = true;
  let snapshots = 0;
  const api = {
    setJob(job: number, kind: number, info: Buffer) {
      sealed = job === 10 && kind === 9 && info.readUInt32LE(16) === 0x2008 && info.readUInt32LE(20) === 0;
      return 1;
    },
    queryJob(_job: number, kind: number, out: Buffer) {
      if (kind === 1) {
        out.writeUInt32LE(terminated ? 0 : 1, 40);
        return 1;
      }
      expect(sealed).toBe(true);
      snapshots++;
      out.writeUInt32LE(count);
      if (truncated || out.length < 8 + count * 8) return 0;
      out.writeUInt32LE(count, 4);
      for (let i = 0; i < count; i++) out.writeBigUInt64LE(BigInt(100 + i), 8 + i * 8);
      return 1;
    },
    error: () => 234,
    open: (_access: number, _inherit: number, pid: number) => pid,
    member(h: number, _job: number, out: Buffer) {
      // 模拟 PID 已复用，不能等待无关进程。
      out.writeInt32LE(h === 101 ? 0 : 1);
      return 1;
    },
    wait: (h: number) => h === 101 || (pending && h === count + 99) ? 258 : 0,
    terminate: vi.fn(() => { terminated = true; return 1; }),
    close: vi.fn((_handle: number) => 1),
    exitCode: (_h: number, code: Buffer) => { code.writeUInt32LE(37); return 1; },
  };
  return { job: new WindowsJob(api, 10, 11, 100, []), api, snapshots: () => snapshots, finish: () => { pending = false; } };
}

it('停止前封住新派生并扩容到完整成员集，等待最后一个句柄，关闭一次', () => {
  const f = fixture(513);
  f.job.terminate();
  f.job.terminate();
  expect(f.snapshots()).toBe(2);
  expect(f.api.terminate.mock.calls).toEqual([[10, 1]]);
  expect(f.api.close.mock.calls).toEqual([[101]]);
  expect(f.job.poll()).toBeUndefined();
  f.finish();
  expect(f.job.poll()).toBe(37);
  f.job.close();
  f.job.close();
  expect(f.api.close).toHaveBeenCalledTimes(514);
  expect(new Set(f.api.close.mock.calls.map(([h]) => h)).size).toBe(514);
});

it('持续截断的成员列表有限重试并报错，关闭 Job 兜底', () => {
  const f = fixture(20, true);
  expect(() => f.job.terminate()).toThrowError(/JobObjectBasicProcessIdList/);
  expect(f.snapshots()).toBe(4);
  f.job.close();
  expect(f.api.close.mock.calls).toEqual([[10], [11]]);
});

it('EOF 短等只发起一次，关闭时保留被等待的句柄直到回调返回', () => {
  const f = fixture(1);
  let complete!: (error: unknown, state: number) => void;
  const wait = vi.fn((_h: number, _ms: number, callback: typeof complete) => { complete = callback; });
  Object.assign(f.api.wait, { async: wait });
  const wake = vi.fn();
  f.job.notifyExit(wake);
  f.job.notifyExit(wake);
  f.job.close();
  expect(wait).toHaveBeenCalledTimes(1);
  expect(wait).toHaveBeenCalledWith(11, 12, expect.any(Function));
  expect(f.api.close.mock.calls).toEqual([[10]]);
  complete(null, 0);
  expect(wake).not.toHaveBeenCalled();
  expect(f.api.close.mock.calls).toEqual([[10], [11]]);
});
