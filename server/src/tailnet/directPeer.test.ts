import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSocket } from 'node:dgram';
import { discoverMapping } from './directStun.js';
import { createDirectPeer } from './directPeer.js';
import { prepareUdp, targets, validPorts } from './directPeerUdp.js';
import { isNetcheckBlockedByProxy } from './cli.js';

vi.mock('node:dgram', () => ({ createSocket: vi.fn() }));
vi.mock('node:timers/promises', async orig => ({ ...await orig<typeof import('node:timers/promises')>(),
  setTimeout: (delay: number) => new Promise(resolve => setTimeout(resolve, delay)),
}));
vi.mock('./directStun.js', () => ({ discoverMapping: vi.fn() }));
vi.mock('./cli.js', async orig => ({ ...await orig<typeof import('./cli.js')>(), isNetcheckBlockedByProxy: vi.fn(() => false) }));

const a = '100.64.0.1', b = '100.64.0.2';
const adjusted = '8.8.4.4', mapped = '9.9.9.9';
const signal = () => new AbortController().signal;
const sockets = new Map<number, FakeSocket>();
let corrupt = false;
class FakeSocket extends EventEmitter {
  port = 0;
  bind({ port }: { port: number }, ready: () => void) {
    this.port = port || 45002;
    sockets.set(this.port, this);
    ready();
  }
  send(data: Buffer, port: number, ip: string) {
    const observer = this.port === 45002;
    expect(ip).toBe(observer ? adjusted : mapped);
    expect(port).toBe(observer ? 45001 : 50658);
    const src = { address: observer ? mapped : adjusted, port: observer ? 50658 : this.port };
    Promise.resolve().then(() => sockets.get(observer ? 45001 : 45002)?.emit('message', corrupt ? Buffer.alloc(32) : data, src));
  }
  close(done?: () => void) { sockets.delete(this.port); this.emit('close'); done?.(); }
}

function setup(reverse = false) {
  const apply = vi.fn(async (_endpoint: string) => tx);
  const tx = { commit: vi.fn(async () => {}), rollback: vi.fn(async () => {}) };
  const whois = { verify: vi.fn(async () => true) };
  const ping = vi.fn(async (): Promise<import('./cli.js').PingResult> => ({ kind: 'direct', via: 'udp', latencyMs: 4, tail: '' }));
  const state = { direct: false, other: true, key: 'network', dropResponse: false };
  function side(ip: string, peer: string) {
    const list = () => [{ url: `http://${peer}:7878`, name: 'node', agent: 'node', online: true }];
    const self = { ID: ip, UserID: 1, HostName: 'host', DNSName: '', OS: 'macOS' };
    const endpoints = (id: string) => [`${(id === b) === reverse ? adjusted : mapped}:41641`];
    return {
      peers: { list, refresh: async () => list() }, whois, ping, applyDirectEndpoint: apply,
      networkKey: async () => state.key,
      status: async () => ({ Self: self, MagicDNSSuffix: 'example', BackendState: 'Running', Peer: {
        target: { ...self, ID: peer, TailscaleIPs: [peer], Online: true, CurAddr: state.direct ? 'udp' : '' },
        other: { ...self, ID: 'other', Active: state.other, CurAddr: 'udp' },
      } }),
      netmap: async () => ({ SelfNode: { StableID: ip, Endpoints: endpoints(ip) }, Peers: [{ StableID: peer, Endpoints: endpoints(peer) }] }),
    };
  }
  const remote = createDirectPeer(side(b, a));
  const local = createDirectPeer({ ...side(a, b), fetch: async (url, init) => {
    expect(url).toBe(`http://${b}:7878/api/collab/direct-peer`);
    expect(init?.redirect).toBe('error');
    const body = JSON.parse(String(init?.body));
    const reply = await remote.handle(`::ffff:${a}`, body);
    if (body.action === 'apply' && state.dropResponse) throw new TypeError('fetch failed');
    return Response.json(reply);
  } });
  async function run() {
    const result = local.probe(b, [45001], reverse, signal());
    await vi.advanceTimersByTimeAsync(2100);
    return result;
  }
  return { local, remote, state, tx, apply, whois, ping, run };
}

beforeEach(() => {
  vi.useFakeTimers();
  corrupt = false;
  vi.mocked(createSocket).mockImplementation(() => new FakeSocket() as never);
  vi.mocked(discoverMapping).mockImplementation(async socket => {
    expect(socket).toBe(sockets.get(45002));
    return { ip: mapped, port: 50658 };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  expect(sockets.size).toBe(0);
});

describe('受信直连协作', () => {
  it.each([false, true])('非调整端 45002 → 50658，双端核对后才允许调整 reverse=%s', async reverse => {
    const { run, local, state, tx, ping, apply } = setup(reverse);
    const network = await local.network(b);
    const result = await run();
    expect(result).toMatchObject({ network, endpoint: `${adjusted}:45001` });
    expect(discoverMapping).toHaveBeenCalledOnce();
    expect(sockets.size).toBe(0);
    const t = reverse ? await local.apply(b, result.ticket!) : null;
    if (reverse) {
      expect(apply).toHaveBeenCalledWith(`${adjusted}:45001`);
      await expect(local.apply(b, result.ticket!)).rejects.toThrow();
      await expect(t!.commit()).rejects.toThrow();
    } else expect(result.ticket).toBeUndefined();
    state.direct = true;
    expect(await local.verify(b, signal())).toBe(true);
    expect(ping).toHaveBeenCalledTimes(5);
    expect(ping).toHaveBeenCalledWith(a, 1);
    if (t) { await t.commit(); expect(tx.commit).toHaveBeenCalledOnce(); }
  });
  it('改动后断链只查原票据，验证途中可优先回滚且迟到结果无效', async () => {
    const { run, state, apply, local, ping, tx } = setup(true);
    state.dropResponse = true;
    const applying = local.apply(b, (await run()).ticket!);
    await vi.advanceTimersByTimeAsync(1100);
    const t = await applying;
    expect(apply).toHaveBeenCalledOnce();
    state.direct = true;
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    ping.mockImplementationOnce(async () => { await paused; return { kind: 'direct', via: 'udp', latencyMs: 4, tail: '' }; });
    const verifying = local.verify(b, signal());
    await vi.advanceTimersByTimeAsync(1);
    expect(ping).toHaveBeenCalledOnce();
    await t.rollback();
    expect(tx.rollback).toHaveBeenCalledOnce();
    release();
    expect(await verifying).toBe(false);
    await expect(t.commit()).rejects.toThrow();
  });
  it('伪造报文无有效观测，不能拿到票据', async () => {
    corrupt = true;
    const { run, apply } = setup(true);
    expect((await run()).endpoint).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  });
  it('同一限时挑战只接受一次，不能用过期挑战启动探测', async () => {
    const { remote } = setup();
    const hello = await remote.handle(a, { action: 'network' }) as { challenge: string };
    const request = { action: 'probe', challenge: hello.challenge, reverse: false, ports: [45001] };
    await remote.handle(a, request);
    await vi.advanceTimersByTimeAsync(11000);
    await expect(remote.handle(a, request)).rejects.toThrow();
    const next = await remote.handle(a, { action: 'network' }) as { challenge: string };
    await vi.advanceTimersByTimeAsync(151000);
    await expect(remote.handle(a, { ...request, challenge: next.challenge })).rejects.toThrow();
    expect(discoverMapping).toHaveBeenCalledOnce();
  });
  it('五次验证中途走 DERP 立即拒绝验收', async () => {
    const { run, local, state, ping } = setup();
    await run();
    state.direct = true;
    ping.mockResolvedValueOnce({ kind: 'direct', via: 'udp', latencyMs: 4, tail: '' })
      .mockResolvedValueOnce({ kind: 'derp', via: 'relay', latencyMs: 40, tail: '' });
    expect(await local.verify(b, signal())).toBe(false);
    expect(ping).toHaveBeenCalledTimes(2);
  });
  it('其他直连退化拒绝提交，超时自动回滚', async () => {
    const { run, local, state, tx } = setup(true);
    const t = await local.apply(b, (await run()).ticket!);
    state.direct = true;
    state.other = false;
    expect(await local.verify(b, signal())).toBe(false);
    await expect(t.commit()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30001);
    expect(tx.rollback).toHaveBeenCalledOnce();
  });
  it('网络变化和过期票据拒绝执行', async () => {
    const { run, local, state, apply } = setup(true);
    const result = await run();
    state.key = 'changed';
    await expect(local.apply(b, result.ticket!)).rejects.toThrow();
    const next = await run();
    await vi.advanceTimersByTimeAsync(21000);
    await expect(local.apply(b, next.ticket!)).rejects.toThrow();
    expect(apply).not.toHaveBeenCalled();
  });
  it('拒绝回环、未知节点、跨用户、未知动作、代理环境', async () => {
    const { remote, whois } = setup();
    for (const ip of ['127.0.0.1', '100.64.1.3', '100.64.0.1:7878']) await expect(remote.handle(ip, { action: 'network' })).rejects.toThrow();
    await expect(remote.handle(a, { action: 'command' })).rejects.toThrow();
    whois.verify.mockResolvedValueOnce(false);
    await expect(remote.handle(a, { action: 'network' })).rejects.toThrow();
    vi.mocked(isNetcheckBlockedByProxy).mockReturnValueOnce(true);
    await expect(remote.handle(a, { action: 'network' })).rejects.toThrow();
    expect(createSocket).not.toHaveBeenCalled();
  });
  it('netmap 仅接受本对节点的最多六个公网候选，映射不能指向第三方', async () => {
    const ips = targets({ SelfNode: { StableID: a, Endpoints: [`${adjusted}:41641`] }, Peers: [{ StableID: b,
      Endpoints: ['127.0.0.1:5', '100.64.0.1:5', '169.254.169.254:80', '224.0.0.1:12', 'host:12', ...Array.from({ length: 7 }, (_, i) => `9.9.9.${i + 1}:41641`)] }] }, a, b);
    expect(ips.peer).toEqual(Array.from({ length: 6 }, (_, i) => `9.9.9.${i + 1}`));
    for (const list of [[], [80], [10240, 10240], [65536], [45001, 45002, 45003, 45004]]) expect(validPorts(list)).toBe(false);
    const prepared = await prepareUdp({ ips, ports: [45001], adjusting: true, signal: signal() });
    await expect(prepared.measure('nonce', { ip: '8.8.8.8', port: 50658 })).rejects.toThrow();
  });
});
