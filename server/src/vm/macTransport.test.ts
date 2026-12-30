import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMacTransport } from './macTransport.ts';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), stat: vi.fn() }));
vi.mock('node:net', () => ({ createConnection: mocks.connect }));
vi.mock('node:fs/promises', () => ({ lstat: mocks.stat }));
const options = { socketPath: '/private/vm/exec.sock', port: 7001 };
let transport = createMacTransport(options);

function frame(type: string, body: number | string | Buffer) {
  const bytes = typeof body === 'number' ? Buffer.alloc(4) : Buffer.from(body);
  if (typeof body === 'number') bytes.writeInt32BE(body);
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}
const ack = frame('A', options.port);

function peer(reply: (io: Duplex, type: string, body: Buffer) => void, mode = 0o700) {
  const uid = process.getuid?.() ?? 501;
  if (!process.getuid) vi.stubGlobal('process', Object.assign(Object.create(process), { getuid: () => uid }));
  mocks.stat.mockResolvedValue({ uid, mode, isDirectory: () => true, isSocket: () => true });
  const io = new Duplex({
    read() {},
    write(data: Buffer, _, done) {
      reply(this, data.toString('ascii', 0, 1), data.subarray(5));
      done();
    },
  });
  mocks.connect.mockReturnValue(io);
  return io;
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); transport = createMacTransport(options); });

describe('macOS vfkit 命令通道', () => {
  it('探活仅连接私有 Unix socket，核对端口', async () => {
    peer(io => io.push(ack));
    await transport.probe();
    expect(mocks.connect).toHaveBeenCalledWith({ path: options.socketPath });
    peer(io => io.push(frame('A', 7002)));
    await expect(transport.probe()).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  });

  it('非私有目录不连接；不接受网络地址', async () => {
    peer(() => {}, 0o755);
    await expect(transport.exec(['true'])).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(() => createMacTransport({ ...options, socketPath: 'localhost:7001' })).toThrow();
  });

  it('保留 argv 与二进制输入，解析拆包、粘包、分流及非零退出', async () => {
    const argv = ['example', 'a b', ''];
    const input = Buffer.alloc(131073, 255), received: Buffer[] = [];
    let request;
    peer((io, type, body) => {
      if (type === 'Q') { request = JSON.parse(body.toString()); io.push(ack); }
      if (type === 'I') { received.push(body); io.push(frame('W', Buffer.from([1]))); }
      if (type === 'F') {
        const data = Buffer.concat([frame('O', '中文'), frame('E', 'err'), frame('X', 7)]);
        io.push(data.subarray(0, 3));
        setImmediate(() => io.push(data.subarray(3)));
      }
    });
    expect(await transport.exec(argv, { input })).toEqual({ code: 7, stdout: '中文', stderr: 'err' });
    expect(request).toEqual({ argv, port: options.port });
    expect(Buffer.concat(received).equals(input)).toBe(true);
  });

  it('合计限制输出，并拒绝截断的退出帧', async () => {
    peer((io, type) => {
      if (type !== 'Q') return;
      io.push(ack);
      const full = frame('O', Buffer.alloc(65536));
      for (let i = 0; i < 128; i++) io.push(full);
      io.push(frame('E', 'x'));
    });
    await expect(transport.exec(['x'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    peer((io, type) => {
      if (type !== 'Q') return;
      io.push(Buffer.concat([ack, frame('X', 0).subarray(0, 7)]));
      io.push(null);
    });
    await expect(transport.exec(['x'])).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  });

  it('断开、超时、取消都关闭通道', async () => {
    peer(io => io.push(null));
    await expect(transport.exec(['x'])).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    const slow = peer(() => {});
    await expect(transport.exec(['x'], { timeoutMs: 20 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(slow.destroyed).toBe(true);
    const controller = new AbortController();
    const io = peer(() => setImmediate(() => controller.abort()));
    await expect(transport.exec(['x'], { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(io.destroyed).toBe(true);
  });

  it('排空覆盖探活、命令和长连接，并同步拒绝新请求', async () => {
    const pendingStat = new Promise<never>(() => {});
    peer(() => {});
    mocks.stat.mockReturnValue(pendingStat);
    const probe = expect(transport.probe()).rejects.toMatchObject({ code: 'CANCELLED' });
    const exec = expect(transport.exec(['x'])).rejects.toMatchObject({ code: 'CANCELLED' });
    const proc = transport.spawn(['x']);
    const draining = transport.drain();
    expect(transport.drain()).toBe(draining);
    expect(() => transport.spawn(['x'])).toThrow();
    await expect(transport.exec(['x'])).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(transport.probe()).rejects.toMatchObject({ code: 'CANCELLED' });
    await Promise.all([draining, probe, exec, proc.exited]);
    expect(transport.cleanupUncertain).toBe(false);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('阻塞输入时不排队第二块，排空升级至 K 并等待 X', async () => {
    const sent: string[] = [];
    let ready!: () => void;
    const first = new Promise<void>(resolve => { ready = resolve; });
    peer((io, type) => {
      sent.push(type);
      if (type === 'Q') io.push(ack);
      if (type === 'I') ready();
      if (type === 'K') io.push(frame('X', -9));
    });
    const proc = transport.spawn(['x']);
    proc.child.stdin!.end(Buffer.alloc(200000));
    await first;
    await transport.drain();
    expect(sent).toEqual(['Q', 'I', 'T', 'K']);
    expect(await proc.exited).toEqual({ code: null, signal: 'SIGKILL' });
    expect(transport.cleanupUncertain).toBe(false);
  });

  it('排空覆盖已有长宽限期；无 X 时 stop 和 drain 都不能报告成功', async () => {
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const sent: string[] = [];
    peer((io, type) => {
      sent.push(type);
      if (type === 'Q') { io.push(ack); ready(); }
    });
    const proc = transport.spawn(['x']);
    await started;
    const stop = expect(proc.stop({ graceMs: 30000 })).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    await expect(transport.drain()).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    await stop;
    expect(sent).toEqual(['Q', 'T', 'K']);
    expect(transport.cleanupUncertain).toBe(true);
  });

  it('exec 取消后无 X 保留取消错误并提供重建标记', async () => {
    const controller = new AbortController();
    peer((io, type) => {
      if (type === 'Q') { io.push(ack); setImmediate(() => controller.abort()); }
      if (type === 'K') io.push(null);
    });
    const detail = await transport.exec(['x'], { signal: controller.signal }).catch(e => e.error);
    expect(detail.code).toBe('CANCELLED');
    expect(detail.detail.cleanupUncertain).toBe(true);
    expect(transport.cleanupUncertain).toBe(true);
  });

  it('无 X 的强停标为不确定，再次探活不能消除', async () => {
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    peer((io, type) => { if (type === 'Q') { io.push(ack); ready(); } });
    const proc = transport.spawn(['x']);
    await started;
    await expect(proc.stop({ graceMs: 0 })).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect((await proc.exited).code).toBe(-1);
    peer(io => io.push(ack));
    await transport.probe();
    expect(transport.cleanupUncertain).toBe(true);
    await expect(transport.drain()).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  });

  it('spawn 可在 stdin 结束前收发，并等待停止信号', async () => {
    const event = new EventEmitter();
    const ready = new Promise<void>(resolve => event.once('ready', resolve));
    peer((io, type, body) => {
      if (type === 'Q') io.push(ack);
      if (type === 'I') io.push(frame('O', body));
      if (type === 'T') io.push(frame('X', -15));
    });
    const proc = transport.spawn(['example']);
    proc.child.stdout!.once('data', data => { if (data.toString() === 'OK') event.emit('ready'); });
    proc.child.stdin!.write('OK');
    await ready;
    await proc.stop();
    expect(await proc.exited).toEqual({ code: null, signal: 'SIGTERM' });
  });
});
