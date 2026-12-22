import { expect, it, onTestFinished, vi } from 'vitest';
import type { DriverContext } from '../../contract.js';
import {
  agyLogFault, agyLogUnknown, cleanupAgyLog, pendingAgyLogFault, spawnAgy, watchAgyFallback,
} from './protocol.js';

// 仅模拟一个进程的只读日志。记录每次申请的范围、实际字节数及描述符释放。
const block = 256 * 1024;
const fallback = 'Agent "测试" not found, falling back to default';
const unknown = 'unknown component: tool "模型" not found in registry';
function memoryFile() {
  return {
    data: Buffer.alloc(0), limit: block, fail: '', opened: 0, closed: 0, removed: 0,
    reads: [] as [number, number, number][],
  };
}
let file: ReturnType<typeof memoryFile>;

vi.mock('node:fs', () => ({
  lstatSync() {
    if (file.fail === 'missing') throw Object.assign(Error(), { code: 'ENOENT' });
    if (file.fail === 'stat') throw Object.assign(Error('private path'), { code: 'EACCES' });
    return { isFile: () => file.fail !== 'directory', size: file.data.length };
  },
  openSync() {
    if (file.fail === 'open') throw Object.assign(Error('private path'), { code: 'ENOENT' });
    file.opened++;
    return 7;
  },
  readSync(_fd: number, target: Buffer, offset: number, length: number, pos: number) {
    if (file.fail === 'read') throw Error('private path');
    const count = file.data.copy(target, offset, pos, pos + Math.min(length, file.limit));
    file.reads.push([pos, length, count]);
    return count;
  },
  closeSync() {
    file.closed++;
    if (file.fail === 'close') throw Error('private path');
  },
}));
vi.mock('node:fs/promises', () => ({
  async mkdir() {},
  async unlink() { file.removed++; },
}));
vi.mock('../codex/common/rpc.js', () => ({
  Rpc: class { proc = { child: {} }; },
  childEnv: () => ({}),
  locate: async () => ({ command: 'memory' }),
}));

async function fixture() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  file = memoryFile();
  const dir = process.env.COSYEE_HOME!;
  const rpc = await spawnAgy({ workDir: dir } as DriverContext, undefined, { accountId: 'fake', home: dir, env: {} });
  const seen: string[] = [];
  const stop = watchAgyFallback(rpc, (_line, kind) => seen.push(kind));
  const check = () => pendingAgyLogFault(rpc, () => false);
  onTestFinished(async () => {
    try {
      stop();
      await cleanupAgyLog(rpc);
      expect(file.opened).toBe(file.closed);
      expect(file.removed).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  return { rpc, seen, check };
}

it('固定可见终点，块间让出，新追加的日志留给下次检查', async () => {
  const f = await fixture();
  file.data = Buffer.alloc(block * 2 + 13, '.');
  const first = f.check();
  const immediate = file.reads.slice();
  file.data = Buffer.concat([file.data, Buffer.from('\n' + fallback)]);
  expect(await first).toBeUndefined();
  expect(immediate).toEqual([[0, block, block]]);
  expect(file.reads).toEqual([[0, block, block], [block, block, block], [block * 2, 13, 13]]);
  expect(file.closed).toBe(1);
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED' });
  expect(file.reads.at(-1)?.[0]).toBe(block * 2 + 13);
});

it('读取期间轮询和同步查错不抢游标，重复主动检查不能误报成功', async () => {
  const f = await fixture();
  file.data = Buffer.alloc(block * 2 + 3, '.');
  const first = f.check();
  vi.advanceTimersByTime(50);
  const sync = agyLogFault(f.rpc);
  const duplicate = await f.check();
  const immediate = file.reads.length;
  expect(await first).toBeUndefined();
  expect(sync).toBeUndefined();
  expect(duplicate).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(immediate).toBe(1);
  expect(file.reads.map(r => r[0])).toEqual([0, block, 2 * block]);
});

it('部分读取按实读推进，保留跨块标记和多字节工具名', async () => {
  const f = await fixture();
  file.limit = 5;
  file.data = Buffer.from(unknown);
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining(unknown) });
  expect(file.reads.map(r => r[0])).toEqual(Array.from({ length: Math.ceil(file.data.length / 5) }, (_, i) => 5 * i));
  expect(f.seen).toEqual(['unknown']);
});

it('UTF-8 在 256 KiB 边界切开，未换行的标记仍能完整识别', async () => {
  const f = await fixture();
  const pad = Buffer.alloc(block - Buffer.byteLength('Agent "') - 1, '.');
  pad[pad.length - 1] = 10;
  file.data = Buffer.concat([pad, Buffer.from(fallback)]);
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining(fallback) });
  expect(f.seen).toEqual(['fallback']);
});

it('先检查当块的未换行文本，再限长保留跨块尾部', async () => {
  const f = await fixture();
  file.data = Buffer.from(fallback + '.'.repeat(10000));
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED' });
});

it('文件缩短后从头读，不拼接旧的半行或半个 UTF-8 字符', async () => {
  const f = await fixture();
  file.data = Buffer.concat([Buffer.alloc(100, '.'), Buffer.from('\nAgent "old'), Buffer.from([0xe6])]);
  expect(await f.check()).toBeUndefined();
  file.data = Buffer.from(fallback);
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('：' + fallback) });
  expect(file.reads.at(-1)?.[0]).toBe(0);
});

it('轮询遇到半个 UTF-8 字符，下一次主动核验接着解码', async () => {
  const f = await fixture();
  const bytes = Buffer.from(fallback);
  file.data = bytes.subarray(0, Buffer.byteLength('Agent "') + 1);
  vi.advanceTimersByTime(50);
  expect(f.seen).toEqual([]);
  file.data = bytes;
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining(fallback) });
  expect(file.reads[1][0]).toBe(file.reads[0][2]);
});

it('读取中途截短，不将未读完的可见范围误作成功', async () => {
  const f = await fixture();
  file.data = Buffer.alloc(block + 20, '.');
  const first = f.check();
  file.data = file.data.subarray(0, block);
  expect(await first).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(file.reads.at(-1)).toEqual([block, 20, 0]);
  expect(file.closed).toBe(1);
});

it('已知还有字节却读到零，不空转、不放行', async () => {
  const f = await fixture();
  file.data = Buffer.from(fallback);
  file.limit = 0;
  expect(await f.check()).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(file.reads).toEqual([[0, file.data.length, 0]]);
});

it('日志尚未创建时兼容，之后出现仍能识别', async () => {
  const f = await fixture();
  file.fail = 'missing';
  expect(await f.check()).toBeUndefined();
  expect(file.opened).toBe(0);
  file.fail = '';
  file.data = Buffer.from(unknown);
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED' });
});

it.each(['stat', 'directory', 'open', 'read', 'close'])('主动检查 %s 失败不放行，不泄漏路径', async fail => {
  const f = await fixture();
  file.data = Buffer.from('normal');
  file.fail = fail;
  const failure = await f.check();
  expect(failure).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(failure?.message).not.toContain('private path');
  expect(file.opened).toBe(file.closed);
});

it('关闭描述符抛错仍以已经读到的回退为准', async () => {
  const f = await fixture();
  file.data = Buffer.from(fallback);
  file.fail = 'close';
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED' });
  expect(file.closed).toBe(1);
});

it('命中或被 stderr 中断后不继续读后续积压', async () => {
  const f = await fixture();
  file.data = Buffer.concat([Buffer.alloc(2 * block, '.'), Buffer.from('\n' + fallback + '\n'), Buffer.alloc(2 * block, '.')]);
  let interrupted = false;
  const pending = pendingAgyLogFault(f.rpc, () => interrupted);
  interrupted = true;
  await pending;
  expect(file.reads).toHaveLength(1);
  expect(file.closed).toBe(1);
  expect(await f.check()).toMatchObject({ code: 'UNSUPPORTED' });
  expect(file.reads).toHaveLength(3);
});

it('普通同步查询与轮询单次只读一块，未知工具沿用原分类', async () => {
  const f = await fixture();
  file.data = Buffer.concat([Buffer.alloc(block * 2, '.'), Buffer.from('\n' + unknown)]);
  expect(agyLogFault(f.rpc)).toBeUndefined();
  expect(file.reads).toHaveLength(1);
  vi.advanceTimersByTime(50);
  expect(file.reads).toHaveLength(2);
  expect(f.seen).toEqual([]);
  expect(agyLogUnknown(f.rpc)).toBe(unknown);
  expect(f.seen).toEqual(['unknown']);
});
