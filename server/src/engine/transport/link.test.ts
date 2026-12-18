import { once } from 'node:events';
import { Duplex, duplexPair, PassThrough, Transform } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fault, type Link } from '../contract.ts';
import { createLink, LINK_VERSION, type LinkOptions } from './index.ts';
import { Decoder, encode, type Frame } from './wire.ts';

const links: Link[] = [];
afterEach(() => {
  for (const link of links.splice(0)) link.close();
});

function state(link: Link, want: Link['state']): Promise<void> {
  return new Promise(resolve => {
    if (link.state === want) return resolve();
    const off = link.onState(s => {
      if (s === want) { off(); resolve(); }
    });
  });
}

function pair(options: Omit<LinkOptions, 'connect'> = {}) {
  const b = createLink();
  const sockets: Duplex[] = [];
  const a = createLink({
    reconnectDelayMs: 5, ...options,
    connect() {
      const [client, server] = duplexPair();
      sockets.push(client);
      b.accept(server);
      return client;
    },
  });
  links.push(a, b);
  return { a, b, sockets };
}

describe('双向调用和事件', () => {
  it('握手前可排队，双方可同时调用同名方法，按 id 匹配乱序响应', async () => {
    const { a, b } = pair();
    let first!: (x: string) => void;
    a.handle('run', async x => ({ x }));
    b.handle('run', async x => x === 1 ? new Promise(r => { first = r; }) : b.call('run', x));
    const slow = a.call('run', 1);
    expect(await b.call('run', 3)).toEqual({ x: 3 });
    expect(await a.call('run', 2)).toEqual({ x: 2 });
    first('done');
    expect(await slow).toBe('done');
    expect(a.id).not.toBe(b.id);
  });

  it('保留 EngineFault 字段，屏蔽非契约错误；方法注销和序列化失败不影响后续帧', async () => {
    const { a, b } = pair();
    const off = b.handle('x', async () => { throw fault('RATE_LIMITED', '稍后重试', { retryable: true, retryAt: 23 }); });
    expect(() => b.handle('x', async () => 1)).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
    await expect(a.call('x', null)).rejects.toMatchObject({ error: {
      code: 'RATE_LIMITED', retryable: true, retryAt: 23, message: '稍后重试',
    } });
    off();
    await expect(a.call('x', null)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    b.handle('x', async () => { throw new Error('internal details'); });
    await expect(a.call('x', null)).rejects.toMatchObject({ code: 'INTERNAL', message: '对端调用失败' });
    await expect(a.call('x', 1n)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    b.handle('empty', async () => undefined);
    expect(await a.call('empty', undefined)).toBeUndefined();
  });

  it('取消和超时都通知对端，迟到结果不串入其它调用', async () => {
    const { a, b } = pair();
    const active: AbortSignal[] = [];
    const ctrl = new AbortController();
    b.handle('wait', async (_p, { signal }) => {
      active.push(signal);
      await once(signal, 'abort');
      return 'late';
    });
    b.handle('barrier', async () => 42);
    const pending = a.call('wait', 1, { signal: ctrl.signal });
    await a.call('barrier', null);
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(a.call('wait', 2, { signal: ctrl.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(a.call('wait', 3, { timeoutMs: 20 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(await a.call('barrier', null)).toBe(42);
    expect(active.map(s => s.aborted)).toEqual([true, true]);
  });

  it('多订阅、注销、事件快照和回调异常隔离', async () => {
    const { a, b } = pair();
    const seen: unknown[] = [];
    b.on('item', () => { throw new Error(); });
    b.on('item', async () => { throw new Error('异步订阅失败'); });
    const off = b.on('item', x => seen.push(x));
    b.handle('sync', async () => null);
    const value = { n: 0 };
    a.emit('item', value);
    value.n++;
    await a.call('sync', null);
    off();
    a.emit('item', value);
    await a.call('sync', null);
    expect(seen).toEqual([{ n: 0 }]);
  });

  it('序列化期间的嵌套发送不能覆盖已排队帧，关闭也不能遗留待答调用', async () => {
    const { a, b } = pair();
    const seen: unknown[] = [];
    b.on('x', value => seen.push(value));
    b.handle('sync', async () => true);
    const nested = { toJSON() { a.emit('x', 1); return 2; } };
    expect(() => a.emit('x', nested)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    await a.call('sync', null);
    expect(seen).toEqual([1]);
    const closing = { toJSON() { a.close(); return null; } };
    await expect(a.call('sync', closing, { timeoutMs: 100 })).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  });

  it('显式关闭终止两端的调用、等待开流和处理器', async () => {
    const { a, b } = pair();
    let running!: AbortSignal;
    b.handle('wait', async (_p, { signal }) => { running = signal; await once(signal, 'abort'); });
    b.handle('sync', async () => null);
    const pending = a.call('wait', null);
    await a.call('sync', 0);
    const closed = state(b, 'closed');
    const stream = a.openStream('wait');
    a.close();
    a.close();
    await expect(pending).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    await expect(stream).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    await closed;
    expect(running.aborted).toBe(true);
    await expect(a.call('sync', 0)).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  });
});

describe('重连和累计确认', () => {
  it('内存 Duplex 串行调用 P95 和断线后补发 1 万条 1 KiB 事件', async () => {
    const { a, b, sockets } = pair();
    const payload = 'x'.repeat(1024);
    const times: number[] = [];
    b.handle('echo', async x => x);
    await state(a, 'open');
    for (let i = 0; i < 2000; i++) {
      const start = performance.now();
      const value = await a.call('echo', payload);
      times.push(performance.now() - start);
      expect(value).toBe(payload);
    }
    times.sort((x, y) => x - y);

    const body = payload.slice(4);
    const events = Array.from({ length: 10_000 }, (_, i) => String(i).padStart(4, '0') + body);
    const seen: unknown[] = [];
    b.on('item', value => seen.push(value));
    sockets[0].destroy();
    await state(a, 'reconnecting');
    // 同一轮同步排队，计入编码、自动重连、握手和末尾 RPC 往返，断言放在计时外。
    const start = performance.now();
    for (const event of events) a.emit('item', event);
    const result = await a.call('echo', 'done');
    const elapsed = performance.now() - start;
    console.log(`Duplex P95 ${times[1899].toFixed(3)} ms，补发 10000 条 ${elapsed.toFixed(1)} ms`);
    expect(result).toBe('done');
    expect(sockets).toHaveLength(2);
    expect(seen).toEqual(events);
    expect(elapsed).toBeLessThanOrEqual(1000);
  });

  it('丢 ACK 及应答后重连，已交付调用只执行一次，双向离线消息有序，取消的不再执行', async () => {
    const { a, b, sockets } = pair({ reconnectDelayMs: 30 });
    const states: string[] = [];
    a.onState(s => states.push(s));
    const received: unknown[] = [];
    const reverse: unknown[] = [];
    a.on('push', x => reverse.push(x));
    b.on('push', x => received.push(x));
    const fn = vi.fn(async () => {
      sockets[0].destroy();
      return 'once';
    });
    b.handle('drop', fn);
    b.handle('sync', async () => null);
    await state(a, 'open');
    a.emit('push', 0);
    const result = a.call('drop', null);
    await state(a, 'reconnecting');
    const ctrl = new AbortController();
    const skipped = a.call('drop', null, { signal: ctrl.signal });
    ctrl.abort();
    await expect(skipped).rejects.toMatchObject({ code: 'CANCELLED' });
    for (let i = 1; i <= 5; i++) { a.emit('push', i); b.emit('push', i); }
    a.onState(s => { if (s === 'open') a.emit('push', 6); });
    expect(await result).toBe('once');
    await a.call('sync', 1);
    expect(received).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(reverse).toEqual([1, 2, 3, 4, 5]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['open', 'reconnecting', 'open']);
  });

  it('旧握手延迟到达和旧承载的关闭都不能抢占新一代', async () => {
    const { a, b, sockets } = pair();
    b.handle('echo', async x => x);
    expect(await a.call('echo', 1)).toBe(1);
    const [old, incoming] = duplexPair();
    b.accept(incoming);
    sockets[0].destroy();
    await state(a, 'reconnecting');
    expect(await a.call('echo', 2)).toBe(2);
    old.write(encode({ t: 'hello', id: a.id, peer: b.id, generation: 1, ack: 0, contract: 1 }));
    await tick();
    expect(incoming.destroyed).toBe(true);
    expect(await a.call('echo', 3)).toBe(3);
    expect(sockets).toHaveLength(2);
    old.destroy();
  });

  it('承载已写入但对端未读的事件和结果一并补发，不重做调用', async () => {
    const { a, b, sockets } = pair();
    const seen: unknown[] = [];
    a.on('item', x => seen.push(x));
    const work = vi.fn(async () => {
      b.emit('item', 'first');
      return 42;
    });
    b.handle('work', work);
    await state(a, 'open');
    sockets[0].pause();
    const pending = a.call('work', null);
    await tick();
    expect(sockets[0].readableLength).toBeGreaterThan(0);
    expect(seen).toEqual([]);
    sockets[0].destroy(new Error('承载写入后断开'));
    await state(a, 'reconnecting');
    expect(await pending).toBe(42);
    expect(seen).toEqual(['first']);
    expect(work).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
  });

  it('握手超时和拨号失败自动重试，过期拨号结果被销毁', async () => {
    const b = createLink();
    let late!: (io: Duplex) => void;
    let n = 0;
    const a = createLink({
      handshakeTimeoutMs: 20, reconnectDelayMs: 2,
      connect() {
        if (++n === 1) return new Promise<Duplex>(r => { late = r; });
        if (n === 2) throw new Error();
        const [c, s] = duplexPair();
        if (n === 3) s.resume();
        else b.accept(s);
        return c;
      },
    });
    links.push(a, b);
    b.handle('ok', async () => true);
    expect(await a.call('ok', null)).toBe(true);
    const [stale, remote] = duplexPair();
    late(stale);
    await tick();
    expect(stale.destroyed).toBe(true);
    remote.destroy();
    expect(n).toBe(4);
    expect(a.state).toBe('open');
  });

  it('承载静默失联会重新拨号，旧承载不再监听数据', async () => {
    const { a, b, sockets } = pair({ heartbeatMs: 10 });
    b.handle('echo', async x => x);
    expect(await a.call('echo', 1)).toBe(1);
    sockets[0].pause();
    await state(a, 'reconnecting');
    expect(sockets[0].destroyed).toBe(true);
    expect(sockets[0].listenerCount('data')).toBe(0);
    expect(await a.call('echo', 2)).toBe(2);
    expect(sockets).toHaveLength(2);
  });

  it('关闭时中止未完成的拨号，丢弃迟到的承载且不再重试', async () => {
    let dial!: AbortSignal;
    let resolve!: (io: Duplex) => void;
    const connect = vi.fn((signal: AbortSignal) => {
      dial = signal;
      return new Promise<Duplex>(ok => { resolve = ok; });
    });
    const a = createLink({ connect, reconnectDelayMs: 1 });
    links.push(a);
    const pending = a.call('wait', null);
    await tick();
    a.close();
    expect(dial.aborted).toBe(true);
    const [c, s] = duplexPair();
    resolve(c);
    await expect(pending).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    await wait(5);
    expect(c.destroyed).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    s.destroy();
  });

  it('对端重启后不向新实例重放在途操作', async () => {
    let b = createLink();
    links.push(b);
    let socket!: Duplex;
    const a = createLink({
      reconnectDelayMs: 2,
      connect() {
        const [c, s] = duplexPair();
        b.accept(s);
        socket = c;
        return c;
      },
    });
    links.push(a);
    const fn = vi.fn(async () => 1);
    b.handle('work', async () => {
      socket.destroy();
      b = createLink();
      links.push(b);
      b.handle('work', fn);
      return 1;
    });
    await expect(a.call('work', {})).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(a.state).toBe('closed');
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([{ maxBufferedFrames: 2 }, { maxBufferedBytes: 200 }])('超过上限关闭并拒绝在途调用 %o', async limits => {
    const b = createLink(limits);
    links.push(b);
    const pending = b.call('pending', null);
    b.emit('x', 1);
    expect(() => b.emit('x', 'a'.repeat(500))).toThrowError(expect.objectContaining({ code: 'TRANSPORT_LOST' }));
    await expect(pending).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(b.state).toBe('closed');
  });

  it('ACK 释放帧数和字节数配额', async () => {
    const { a, b } = pair({ maxBufferedFrames: 2, maxBufferedBytes: 200 });
    b.handle('echo', async x => x);
    for (let i = 0; i < 50; i++) expect(await a.call('echo', i)).toBe(i);
  });
});

describe('流控字节流', () => {
  it('开流处理器异步失败只重置本流，不泄漏内部错误', async () => {
    const { a, b } = pair();
    b.onStream('io', async () => { throw new Error('内部错误'); });
    b.handle('sync', async () => true);
    const s = await a.openStream('io');
    expect(await a.call('sync', 1)).toBe(true);
    expect(s.errored).toMatchObject({ code: 'INTERNAL', message: '字节流处理失败' });
    expect(a.state).toBe('open');
  });

  it('未注册的流被拒绝；双向同时打开，半关闭后仍可回写', async () => {
    const { a, b } = pair();
    await expect(a.openStream('none')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const seen: unknown[] = [];
    for (const end of [a, b]) {
      end.onStream('pipe', (stream, meta) => {
        seen.push(meta);
        void buffer(stream).then(data => stream.end(data));
      });
    }
    const [s, t] = await Promise.all([a.openStream('pipe', 'one'), b.openStream('pipe', 'two')]);
    const payload = Buffer.from([0, 255, 0, 10, 128]);
    s.end(payload);
    t.end('two');
    expect(await buffer(s)).toEqual(payload);
    expect((await buffer(t)).toString()).toBe('two');
    expect(seen.sort()).toEqual(['one', 'two']);
  });

  it('慢消费者限制预读，RPC 不受阻，恢复读和中途重连后字节完全一致', async () => {
    const { a, b, sockets } = pair();
    let reader!: Duplex;
    b.onStream('body', s => { reader = s; });
    b.handle('sync', async () => true);
    const writer = await a.openStream('body');
    const bytes = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    const written = vi.fn();
    expect(writer.write(bytes, written)).toBe(false);
    writer.end();
    expect(await a.call('sync', 0)).toBe(true);
    expect(await a.call('sync', 0)).toBe(true);
    expect(reader.readableLength).toBeGreaterThan(0);
    expect(reader.readableLength).toBeLessThanOrEqual(128 * 1024);
    expect(written).not.toHaveBeenCalled();
    sockets[0].destroy();
    await state(a, 'reconnecting');
    const data = await buffer(reader);
    expect(data.equals(bytes)).toBe(true);
    expect(written).toHaveBeenCalledTimes(1);
    reader.end();
    expect((await buffer(writer)).length).toBe(0);
  });

  it('流被销毁时释放阻塞的写回调并通知另一端，链路仍可用', async () => {
    const { a, b } = pair();
    let reader!: Duplex;
    b.onStream('io', s => { reader = s; });
    const writer = await a.openStream('io');
    const done = vi.fn();
    writer.write(Buffer.alloc(256 * 1024), done);
    const error = once(writer, 'error');
    reader.destroy();
    expect((await error)[0]).toMatchObject({ code: 'CANCELLED' });
    expect(done).toHaveBeenCalledTimes(1);
    expect(a.state).toBe('open');
  });

  it('链路关闭时两端流和被背压阻塞的写回调都收到 TRANSPORT_LOST', async () => {
    const { a, b } = pair();
    let reader!: Duplex;
    b.onStream('body', s => { reader = s; });
    b.handle('sync', async () => null);
    const writer = await a.openStream('body');
    const done = vi.fn();
    writer.write(Buffer.alloc(256 * 1024), done);
    await a.call('sync', null);
    expect(done).not.toHaveBeenCalled();
    const errors = Promise.all([once(writer, 'error'), once(reader, 'error')]);
    a.close();
    for (const [error] of await errors) expect(error).toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0][0]).toMatchObject({ code: 'TRANSPORT_LOST' });
  });
});

describe('帧边界与协议校验', () => {
  it('任意 Duplex 分片下传输调用；一块内多帧与分片结果一致', async () => {
    const split = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        for (const byte of chunk) this.push(Buffer.from([byte]));
        done();
      },
    });
    const back = new PassThrough();
    const b = createLink();
    b.accept(Duplex.from({ readable: split, writable: back }));
    const a = createLink({ connect: () => Duplex.from({ readable: back, writable: split }) });
    links.push(a, b);
    b.handle('echo', async x => x);
    expect(await a.call('echo', '跨字节')).toBe('跨字节');
    const frames: Frame[] = [{ t: 'ping' }, { t: 'data', id: 1, seq: 1, data: Buffer.from([1, 2]) }];
    const result: Frame[] = [];
    new Decoder().read(Buffer.concat(frames.map(encode)), f => { result.push(f); return true; });
    expect(result).toEqual(frames);
  });

  it.each(['版本不匹配', '超长帧', '不可达确认序号', '序列缺口'])('%s 时拒绝继续', async kind => {
    const [c, s] = duplexPair();
    const a = createLink({ connect: () => c });
    links.push(a);
    s.resume();
    const result = a.call('work', 1);
    await tick();
    const hello = encode({ t: 'hello', id: 'remote', peer: a.id, generation: 1, contract: 1, ack: 0 });
    if (kind === '版本不匹配') hello[4] = LINK_VERSION + 1;
    if (kind === '超长帧') hello.writeUInt32BE(0xffffffff);
    s.write(hello);
    if (kind === '不可达确认序号') s.write(encode({ t: 'ack', ack: 12 }));
    if (kind === '序列缺口') s.write(encode({ t: 'event', channel: 'x', data: 2, seq: 2 }));
    await expect(result).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    s.destroy();
  });

  it('重复序号只交付一次', async () => {
    const [c, s] = duplexPair();
    const b = createLink();
    links.push(b);
    b.accept(s);
    c.resume();
    const seen = vi.fn();
    b.on('x', seen);
    c.write(encode({ t: 'hello', id: 'caller', generation: 1, contract: 1, ack: 0 }));
    for (const seq of [1, 1, 2, 1]) c.write(encode({ t: 'event', channel: 'x', data: seq, seq }));
    await wait(1);
    expect(seen.mock.calls).toEqual([[1], [2]]);
    c.destroy();
  });
});
