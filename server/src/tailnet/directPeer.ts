import { createHash, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { COLLAB_PORT, type CollabPeers } from '../collab/peers.js';
import { isTailscaleAddr, plainAddr } from '../security.js';
import { TailscaleWhoisVerifier, type VaultWhoisVerifier } from '../vault/peers.js';
import { isNetcheckBlockedByProxy, pingPeer, readNetmap, readStatus } from './cli.js';
import { applyDirectEndpoint } from './directApply.js';
import { prepareUdp, targets, validPorts, type Observation } from './directPeerUdp.js';
import { directSnapshot } from './directService.js';

interface Options {
  peers: Pick<CollabPeers, 'list' | 'refresh'>;
  networkKey: () => Promise<string>;
  applyDirectEndpoint?: typeof applyDirectEndpoint;
  whois?: Pick<VaultWhoisVerifier, 'verify'>;
  status?: typeof readStatus;
  netmap?: typeof readNetmap;
  ping?: typeof pingPeer;
  prepare?: typeof prepareUdp;
  fetch?: typeof fetch;
}

class Disconnected extends Error {}
const nonce = () => randomBytes(32).toString('hex');
const token = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const base = (ip: string) => `http://${ip}:${COLLAB_PORT}`;
function requireValid(ok: unknown, reason = '直连协作请求无效或已过期'): asserts ok {
  if (!ok) throw new Error(reason);
}
function record(v: unknown): Record<string, unknown> {
  requireValid(v && typeof v === 'object' && !Array.isArray(v));
  return v as Record<string, unknown>;
}
function unblocked() {
  requireValid(!isNetcheckBlockedByProxy(), '代理启用时不允许直连探测');
}

type Snapshot = ReturnType<typeof directSnapshot>;
type Session = {
  ip: string; before: Snapshot; expires: number; challenge: string;
  pending?: Promise<Observation[]>; reverse?: boolean; tested?: Observation; secret?: string;
  ticket?: string; deadline?: number; verified?: boolean;
};
type Transaction = Awaited<ReturnType<typeof applyDirectEndpoint>>;

/** 只通过已发现的 7878 同用户节点协作。入站身份取 TCP 源地址，不读转发头、主机名或请求中的 URL。 */
export function createDirectPeer(options: Options) {
  const whois = options.whois ?? new TailscaleWhoisVerifier({ cacheTtlMs: 0 });
  const status = options.status ?? readStatus;
  const netmap = options.netmap ?? readNetmap;
  const ping = options.ping ?? pingPeer;
  const prepare = options.prepare ?? prepareUdp;
  const shutdown = new AbortController();
  let session: Session | undefined;
  let transaction: { tx: Transaction; timer: NodeJS.Timeout; ticket: string; ip: string } | undefined;
  let busy: string | undefined;
  let rollingBack = false;
  let windowStart = 0, calls = 0, probes = 0;

  async function trusted(ip: string) {
    shutdown.signal.throwIfAborted();
    requireValid(isIPv4(ip) && isTailscaleAddr(ip));
    const known = () => options.peers.list().some(p => p.online && p.url === base(ip));
    if (!known()) await options.peers.refresh();
    requireValid(known() && await whois.verify(ip), '对端未通过同用户协作校验');
  }

  async function snapshot(ip: string, expected?: Snapshot) {
    const [s, key] = await Promise.all([status(), options.networkKey()]);
    requireValid(key);
    const network = createHash('sha256').update(key).digest('hex');
    const now = directSnapshot(s, ip, network);
    if (expected) requireValid(now.owner === expected.owner && now.pair === expected.pair && now.network === expected.network, '对端身份或网络发生变化');
    const id = Object.values(s.Peer ?? {}).find(p => p.TailscaleIPs?.includes(ip))!.ID;
    return { now, self: s.Self!.ID, id };
  }

  async function call(ip: string, action: string, params: object = {}, signal = shutdown.signal) {
    const limit = AbortSignal.any([signal, shutdown.signal, AbortSignal.timeout(action === 'verify' ? 26000 : 15000)]);
    limit.throwIfAborted();
    await trusted(ip);
    limit.throwIfAborted();
    if (action !== 'rollback') unblocked();
    const response = await (options.fetch ?? fetch)(`${base(ip)}/api/collab/direct-peer`, {
      method: 'POST', redirect: 'error', signal: limit, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...params }),
    }).catch(error => {
      if (error instanceof TypeError || error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Disconnected();
      throw error;
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('对端拒绝直连协作或版本不支持');
    }
    const reader = response.body?.getReader();
    requireValid(reader);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read().catch(() => { throw new Disconnected(); });
        if (chunk.done) break;
        size += chunk.value.byteLength;
        requireValid(size <= 4096);
        chunks.push(chunk.value);
      }
    } finally { await reader.cancel(); }
    if (!size) throw new Disconnected();
    const body = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    requireValid(body.ok === true, '对端直连协作失败');
    return body;
  }

  async function settle(commit: boolean) {
    const active = transaction;
    requireValid(active);
    clearTimeout(active.timer);
    transaction = undefined;
    if (commit) await active.tx.commit();
    else await active.tx.rollback();
  }

  async function dispatch(ip: string, body: Record<string, unknown>) {
    const { action, ports, reverse, challenge, ticket } = body;
    if (action === 'rollback') {
      requireValid(transaction && transaction.ip === ip && ticket === transaction.ticket);
      await settle(false);
      return { ok: true };
    }
    unblocked();
    if (action === 'network') {
      requireValid(!transaction && !session?.pending);
      const { now } = await snapshot(ip);
      // 应用前的再次核对不能覆盖已记录的基线或尚未兑换的票据。
      if (!session || session.ip !== ip || session.expires < Date.now() || (session.expires - Date.now() < 45000 && !session.ticket) || session.before.pair !== now.pair ||
          session.before.owner !== now.owner || session.before.network !== now.network) {
        session = { ip, before: now, expires: Date.now() + 150000, challenge: nonce() };
      }
      session.challenge = nonce();
      return { ok: true, network: now.network, challenge: session.challenge };
    }
    const s = session;
    requireValid(s && s.ip === ip && s.expires > Date.now());
    if (action === 'probe') {
      requireValid(!transaction && !s.pending && token(challenge) && s.challenge === challenge && validPorts(ports) && typeof reverse === 'boolean');
      requireValid(++probes <= 6, '双端探测次数已达上限');
      s.challenge = '';
      s.tested = undefined;
      s.ticket = undefined;
      s.verified = false;
      s.reverse = reverse;
      const [{ now, self, id }, map] = await Promise.all([snapshot(ip, s.before), netmap()]);
      const ips = targets(map, self, id);
      requireValid(s.expires > Date.now());
      const prepared = await prepare({ ips, ports, adjusting: reverse, signal: shutdown.signal });
      s.secret = nonce();
      s.before = { ...now, active: [...new Set([...s.before.active, ...now.active])] };
      s.deadline = Date.now() + 10000;
      s.pending = prepared.measure(s.secret, body.mapping).catch(() => []);
      return { ok: true, secret: s.secret, mapping: prepared.mapping, network: now.network };
    }
    if (action === 'result') {
      requireValid(s.pending && s.deadline && s.deadline > Date.now() && body.secret === s.secret);
      const observations = await s.pending;
      s.pending = undefined;
      s.tested = undefined;
      const matches = body.matches;
      requireValid(Array.isArray(matches) && matches.length <= 18);
      for (const match of matches) {
        const other = record(match);
        s.tested = observations.find(r => r.local === other.remote && r.remote === other.local);
        if (s.tested) break;
      }
      if (!s.tested) return { ok: true };
      s.ticket = s.reverse ? nonce() : undefined;
      s.deadline = Date.now() + 20000;
      return { ok: true, endpoint: s.reverse ? s.tested.local : s.tested.remote, ticket: s.ticket };
    }
    if (action === 'apply') {
      requireValid(!transaction && s.reverse && s.tested && token(ticket) && ticket === s.ticket && s.deadline && Date.now() < s.deadline);
      s.ticket = undefined;
      const [{ now, self, id }, map] = await Promise.all([snapshot(ip, s.before), netmap()]);
      const ips = targets(map, self, id);
      requireValid(!now.direct && ips.self.includes(s.tested.local.split(':')[0]) && ips.peer.includes(s.tested.remote.split(':')[0]) && Date.now() < s.deadline);
      unblocked();
      shutdown.signal.throwIfAborted();
      s.verified = false;
      const tx = await (options.applyDirectEndpoint ?? applyDirectEndpoint)(s.tested.local);
      if (shutdown.signal.aborted || isNetcheckBlockedByProxy()) {
        await tx.rollback();
        throw new Error('直连协作已中断');
      }
      const timer = setTimeout(() => { void settle(false).catch(() => console.error('对端直连自动回滚待核实')); }, 30000);
      timer.unref();
      transaction = { ip, ticket, timer, tx };
      return { ok: true };
    }
    if (action === 'ready') {
      requireValid(transaction?.ip === ip && transaction.ticket === ticket);
      await snapshot(ip, s.before);
      return { ok: true, ready: transaction?.ticket === ticket };
    }
    if (action === 'verify') {
      requireValid(!s.pending && s.tested && (!s.reverse || transaction));
      s.verified = false;
      const before = await snapshot(ip, s.before);
      if (!before.now.direct) return { ok: true, verified: false };
      for (let i = 0; i < 5; i++) {
        unblocked();
        shutdown.signal.throwIfAborted();
        if ((await ping(ip, 1)).kind !== 'direct' || (s.reverse && !transaction)) return { ok: true, verified: false };
      }
      const { now } = await snapshot(ip, s.before);
      unblocked();
      s.verified = (!s.reverse || !!transaction) && now.direct && s.before.active.every(id => now.active.includes(id));
      return { ok: true, verified: s.verified };
    }
    requireValid(action === 'commit' && s.verified && transaction?.ip === ip && ticket === transaction.ticket);
    const { now } = await snapshot(ip, s.before);
    unblocked();
    requireValid(now.direct && s.before.active.every(id => now.active.includes(id)));
    await settle(true);
    session = undefined;
    return { ok: true };
  }

  async function handle(remoteAddress: string | undefined, input: unknown): Promise<unknown> {
    const ip = plainAddr(remoteAddress ?? '');
    const body = record(input);
    const action = body.action;
    requireValid(typeof action === 'string' && ['network', 'probe', 'result', 'apply', 'ready', 'verify', 'commit', 'rollback'].includes(action));
    requireValid(isIPv4(ip) && isTailscaleAddr(ip));
    // 发起侧可能在本端验证失败时立即回滚，无须等对端五次 ping 完成。
    if (action === 'rollback') {
      requireValid(!rollingBack && (!busy || busy === 'verify') && transaction?.ip === ip && body.ticket === transaction.ticket);
      rollingBack = true;
      try {
        await trusted(ip);
        return await dispatch(ip, body);
      } finally { rollingBack = false; }
    }
    requireValid(!busy && !rollingBack);
    if (Date.now() - windowStart > 60000) { windowStart = Date.now(); calls = probes = 0; }
    requireValid(++calls <= 40);
    busy = action;
    try {
      await trusted(ip);
      if (session?.pending && Date.now() >= session.deadline!) session.pending = undefined;
      return await dispatch(ip, body);
    } finally { busy = undefined; }
  }

  async function network(ip: string) {
    unblocked();
    const reply = await call(ip, 'network');
    requireValid(token(reply.network));
    return reply.network;
  }

  async function probe(ip: string, ports: number[], reverse: boolean, signal: AbortSignal) {
    unblocked();
    requireValid(validPorts(ports));
    const hello = await call(ip, 'network', {}, signal);
    requireValid(token(hello.challenge) && token(hello.network));
    const [{ self, id }, map] = await Promise.all([snapshot(ip), netmap()]);
    const ips = targets(map, self, id);
    if (!ips.self.length || !ips.peer.length) return { network: hello.network, steps: ['缺少双方 netmap 公网候选，未发包'] };
    const prepared = await prepare({ ips, ports, adjusting: !reverse, signal: AbortSignal.any([signal, shutdown.signal]) });
    let matches: Observation[];
    let secret: string;
    try {
      const start = await call(ip, 'probe', { ports, reverse, challenge: hello.challenge, mapping: prepared.mapping }, signal);
      requireValid(token(start.secret) && start.network === hello.network);
      secret = start.secret;
      matches = await prepared.measure(secret, start.mapping);
    } finally { await prepared.close(); }
    const result = await call(ip, 'result', { matches, secret }, signal);
    signal.throwIfAborted();
    unblocked();
    const steps = [`双端 UDP 实收核对：${result.endpoint ? '通过' : '未通过'}`];
    if (!result.endpoint) return { network: hello.network, steps };
    const endpoint = result.endpoint;
    requireValid(typeof endpoint === 'string' && matches.some(m => endpoint === (reverse ? m.remote : m.local)));
    if (reverse) requireValid(token(result.ticket));
    return { network: hello.network, steps, endpoint, ticket: reverse ? result.ticket as string : undefined };
  }

  async function apply(ip: string, ticket: string): Promise<Transaction> {
    requireValid(token(ticket));
    unblocked();
    // 重绑可能截断已生效的 POST 回执。只查原交易，不重放 apply；无法核实时不允许叠加变更。
    try { await call(ip, 'apply', { ticket }); }
    catch (error) {
      if (!(error instanceof Disconnected)) throw error;
      const limit = AbortSignal.any([shutdown.signal, AbortSignal.timeout(12000)]);
      let ready = false;
      for (let i = 0; i < 6 && !limit.aborted; i++) {
        try {
          await wait(1000, undefined, { signal: limit });
          if ((await call(ip, 'ready', { ticket }, limit)).ready === true) { ready = true; break; }
        } catch { /* 组件重连期间可能尚未恢复 */ }
      }
      if (!ready) {
        try { await call(ip, 'rollback', { ticket }); }
        catch { throw new Error('对端改动状态未知，回滚待核实，请勿叠加修改'); }
        throw new Error('对端改动未确认，已回滚');
      }
    }
    return {
      commit: async () => { await call(ip, 'commit', { ticket }); },
      rollback: async () => { await call(ip, 'rollback', { ticket }); },
    };
  }
  async function verify(ip: string, signal: AbortSignal) {
    return (await call(ip, 'verify', {}, signal)).verified === true;
  }
  async function stop() {
    shutdown.abort();
    if (transaction) await settle(false);
  }
  return { handle, network, probe, apply, verify, stop };
}
