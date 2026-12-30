import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { Duplex } from 'node:stream';
import { afterEach, it, vi } from 'vitest';
import { buildVfkitArgs, createMacHost, type MacHostOptions, type MacHostPlan } from './macHost.js';
import { createMacTransport } from './macTransport.ts';
import { planMacMounts } from './macMounts.ts';

const mocks = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('node:net', () => ({ createConnection: mocks.connect }));
vi.mock('node:os', () => ({ homedir: () => '/Users/test' }));
vi.mock('node:fs/promises', () => ({
  lstat: async () => ({ uid: process.getuid?.(), mode: 0o700, dev: 1n, ino: 2n,
    isDirectory: () => true, isSocket: () => true }),
  realpath: async (path: string) => path,
  mkdir: async () => { throw new Error('unexpected creation'); }, rmdir: async () => {},
}));
afterEach(() => { mocks.connect.mockReset(); vi.unstubAllGlobals(); });

const options: MacHostOptions = {
  vfkit: '/bin/vfkit', kernel: '/vm/kernel', initrd: '/vm/initrd', cmdline: 'root=/dev/vda rw',
  privateDir: '/vm', socketPath: '/vm/control.sock', vsockPort: 1010, probe: async () => {},
};
const shares = [{ tag: 'work', hostPath: '/work tree', readOnly: false }];
const plan = { revision: 'revision-1', shares };

function fixture(overrides: Partial<MacHostOptions> = {}) {
  const children: ChildProcess[] = [];
  const signals: string[] = [];
  const host = createMacHost({ ...options, ...overrides }, () => {
    const child = new ChildProcess();
    Object.defineProperty(child, 'pid', { value: 42, configurable: true });
    child.kill = signal => {
      signals.push(String(signal));
      queueMicrotask(() => child.emit('close', null, signal));
      return true;
    };
    children.push(child);
    return child;
  });
  return { host, children, signals };
}

function peer(ack: boolean) {
  if (!process.getuid) vi.stubGlobal('process', Object.assign(Object.create(process), { getuid: () => 501 }));
  const transport = createMacTransport({ socketPath: options.socketPath, port: options.vsockPort });
  let request!: (frame: Buffer) => void;
  const received = new Promise<Buffer>(resolve => { request = resolve; });
  const io = new Duplex({
    read() {},
    write(frame: Buffer, _, done) {
      request(frame);
      if (ack) {
        const reply = Buffer.from([65, 0, 0, 0, 4, 0, 0, 0, 0]);
        reply.writeUInt32BE(options.vsockPort, 5);
        this.push(reply);
      }
      done();
    },
  });
  mocks.connect.mockReturnValue(io);
  return { ...fixture({ probe: transport.probe, readyTimeoutMs: 1500 }), received, io };
}

it('真实传输层 ACK resolve 即就绪，并发合并，关闭幂等', async () => {
  const { host, children, signals, received, io } = peer(true);
  await Promise.all([host.start(plan), host.start(plan)]);
  const frame = await received;
  assert.equal(frame[0], 81);
  assert.deepEqual(JSON.parse(frame.subarray(5).toString()), { port: options.vsockPort, argv: null });
  assert.ok(io.destroyed);
  await host.start(plan);
  assert.equal(children.length, 1);
  assert.ok(host.isRunning());
  await Promise.all([host.stop(), host.stop()]);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.ok(!host.isRunning());
});

it('无 ACK 时停止会取消真实传输层探活并关闭 socket', async () => {
  const { host, received, io, signals } = peer(false);
  const waiting = assert.rejects(host.start(plan), /取消/);
  await received;
  assert.ok(!io.destroyed && !host.isRunning());
  await host.stop();
  await waiting;
  assert.ok(io.destroyed);
  assert.deepEqual(signals, ['SIGTERM']);
});

it('仅账号 key 变化时即使物理共享相同也不能复用或中断活跃实例', async () => {
  const hostPath = '/Volumes/Work/project';
  const make = (key: string) => planMacMounts([{ key, mount: { host: hostPath, guest: hostPath, mode: 'rw' } }], '/Users/test/.cosyee');
  const a = await make('a'), b = await make('b');
  assert.deepEqual(a.shares, b.shares);
  assert.notEqual(a.revision, b.revision);
  const { host, children, signals } = fixture();
  const starting = host.start(a);
  await assert.rejects(host.start(b), /授权已变更/);
  await starting;
  await assert.rejects(host.start(b), /授权已变更/);
  assert.ok(host.isRunning());
  assert.equal(children.length, 1);
  assert.deepEqual(signals, []);
  await host.stop();
  await host.start(b);
  assert.equal(children.length, 2);
  await host.stop();
});

it('缺失或空白 revision 不启动，相同 revision 独立核对物理共享', async () => {
  const { host, children, signals } = fixture();
  for (const invalid of [undefined, { shares }, { shares, revision: ' ' }]) {
    await assert.rejects(host.start(invalid as MacHostPlan), /revision/);
  }
  assert.equal(children.length, 0);
  const a = { ...shares[0] }, b = { ...a, tag: 'other', hostPath: '/other' };
  await host.start({ ...plan, shares: [a, b] });
  await host.start({ ...plan, shares: [b, a] });
  await assert.rejects(host.start(plan), /授权已变更/);
  await assert.rejects(host.start({ ...plan, shares: [a, { ...b, readOnly: true }] }), /只读/);
  a.hostPath = '/new';
  await assert.rejects(host.start({ ...plan, shares: [a, b] }), /授权已变更/);
  assert.ok(host.isRunning());
  assert.deepEqual(signals, []);
  await host.stop();
});

it('NoCloud 仅附加两个 argv 元素，逐路径引用逗号，保留空格和 Unicode', () => {
  const base = { ...options, shares: [], disk: '/vm/root.img' };
  for (const [userData, metaData, encoded] of [
    ['/云 配置/user-data', '/云 配置/meta-data', '/云 配置/user-data,/云 配置/meta-data'],
    ['/a,b/user-data', '/dir/meta-data', '"/a,b/user-data",/dir/meta-data'],
    ['/dir/user-data', '/c,d/meta-data', '/dir/user-data,"/c,d/meta-data"'],
    ['/a,b/user-data', '/c,d/meta-data', '"/a,b/user-data","/c,d/meta-data"'],
  ]) {
    assert.deepEqual(buildVfkitArgs({ ...base, cloudInit: { userData, metaData } }),
      [...buildVfkitArgs(base), '--cloud-init', encoded]);
  }
});

it('拒绝相对路径、双引号、错误文件名及控制字符', () => {
  for (const userData of ['user-data', '/a/../user-data', '/a"b/user-data', '/vm/meta-data', '/vm/user-data/', '/x\n/user-data']) {
    assert.throws(() => buildVfkitArgs({ ...options, shares, cloudInit: { userData, metaData: '/vm/meta-data' } }), /NoCloud/);
  }
  for (const metaData of ['meta-data', '/vm/user-data', '/x"/meta-data']) {
    assert.throws(() => buildVfkitArgs({ ...options, shares, cloudInit: { userData: '/vm/user-data', metaData } }), /NoCloud/);
  }
});

it('生成独立参数，不添加网卡或 TCP 监听', () => {
  assert.deepEqual(buildVfkitArgs({ ...options, shares, disk: '/vm/root.raw' }), [
    '--cpus', '4', '--memory', '2048', '--kernel', '/vm/kernel', '--initrd', '/vm/initrd',
    '--kernel-cmdline', 'root=/dev/vda rw', '--device', 'virtio-rng',
    '--device', 'virtio-vsock,port=1010,socketURL=/vm/control.sock,connect',
    '--device', 'virtio-blk,path=/vm/root.raw', '--device', 'virtio-fs,sharedDir=/work tree,mountTag=work',
  ]);
  assert.ok(!buildVfkitArgs({ ...options, shares }).some(arg => arg.includes('virtio-blk')));
});

it('拒绝越界路径、设备分隔符、重复标签和无法保证的只读共享', () => {
  for (const hostPath of ['/', homedir(), '/vm', '/tmp,extra', '/work/../vm']) {
    assert.throws(() => buildVfkitArgs({ ...options, shares: [{ ...shares[0], hostPath }] }));
  }
  assert.throws(() => buildVfkitArgs({ ...options, shares: [...shares, ...shares] }));
  assert.throws(() => buildVfkitArgs({ ...options, shares: [{ ...shares[0], readOnly: true }] }), /只读/);
  assert.throws(() => buildVfkitArgs({ ...options, shares, socketPath: '/other/control' }));
  assert.throws(() => buildVfkitArgs({ ...options, shares, vsockPort: 0 }));
});

it('探活不返回也受超时限制，终止探活并等待关闭', async () => {
  let probeSignal: AbortSignal | undefined;
  const { host, signals } = fixture({ readyTimeoutMs: 20, probe: ({ signal }) => {
    probeSignal = signal;
    return new Promise(() => {});
  } });
  await assert.rejects(host.start(plan), /超时/);
  assert.ok(probeSignal?.aborted);
  assert.deepEqual(signals, ['SIGTERM']);
});

it('立即停止取消启动，重试后意外退出可重新启动', async () => {
  const { host, children } = fixture();
  const first = assert.rejects(host.start(plan), /取消/);
  await host.stop();
  await first;
  await host.start(plan);
  children[1].emit('exit', 1, null);
  assert.ok(!host.isRunning());
  children[1].emit('close', 1, null);
  await host.start(plan);
  assert.equal(children.length, 3);
  await host.stop();
});

it('探活短暂失败后重试，只有成功后才报告运行', async () => {
  let attempts = 0;
  const { host } = fixture({ probe: async () => {
    if (!attempts++) throw new Error('not listening');
  } });
  const starting = host.start(plan);
  assert.ok(!host.isRunning());
  await starting;
  assert.equal(attempts, 2);
  assert.ok(host.isRunning());
  await host.stop();
});

it('未能创建进程时保留错误并释放启动槽', async () => {
  const { host, children, signals } = fixture();
  const waiting = assert.rejects(host.start(plan), /ENOENT/);
  Object.defineProperty(children[0], 'pid', { value: undefined });
  children[0].emit('error', new Error('ENOENT'));
  children[0].emit('close', -1, null);
  await waiting;
  assert.deepEqual(signals, []);
  await host.start(plan);
  await host.stop();
});

it('启动期间进程退出，所有等待者收到退出原因', async () => {
  const { host, children, signals } = fixture({ probe: async () => { throw new Error('pending'); } });
  const waiting = [host.start(plan), host.start(plan)].map(p => assert.rejects(p, /退出/));
  await Promise.resolve();
  children[0].emit('exit', 2, null);
  children[0].emit('close', 2, null);
  await Promise.all(waiting);
  assert.deepEqual(signals, []);
});
