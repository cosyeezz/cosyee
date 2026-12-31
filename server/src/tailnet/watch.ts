// 「网络」页的服务端：采集 + 诊断 + 后台巡检 + 手动优化（disco ping 触发打洞）。
// 巡检每分钟按退避时间：对在线、未过期且走 DERP 或闲置的 peer 做一轮 tailscale ping --c 10；
// 连续 3 轮仍是中继的标「持续中继」。结果只给「网络」页看，不写进 evolve 问题列表。
// 直连保活每 25 秒对在线的桌面和直连手机节点做一次 tailscale ping --c 1：CLI ping 会刷新 magicsock 的会话活跃时间
// （闲置超过 45 秒就停心跳，NAT / 有状态防火墙的映射随后过期，下次有流量时先掉回 DERP），
// 保活让两端一直每 3 秒心跳，映射不过期；同时用结果记录路径切换，近 1 小时切换多的判「直连不稳定」。
// 设置（已知代理出口、保活开关）存 <dataHome>/tailnet/network.json，最近一次探测结果存 <dataHome>/tailnet/probes.json。
import fs from 'node:fs';
import path from 'node:path';
import type { NetLastProbe, NetPeerPath, NetProbeKind, NetworkFixPrompt, NetworkStatus } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';
import { NetworkProbe, type NetworkProbeOptions } from './bypassWatch.js';
import { pingPeer, readBypassTunState, rebindTailscale, tailscaleCli, type PingResult } from './cli.js';
import { DirectHealer } from './heal.js';
import { diagnoseAll } from './diagnose.js';
import { collectPaths, detectProxyProcs, type Collected } from './paths.js';
import type { TailnetNodes } from './nodes.js';

export const WATCH_INTERVAL_MS = 60_000;
const PROBE_TTL_MS = 10 * 60_000;
export const IDLE_PROBE_MIN_INTERVAL_MS = 2 * 60_000;
const PING_CONCURRENCY = 4;
const WATCH_OWNER = 'tailnet.watch';
const WATCH_JOB = 'tailnet.watch';
const KEEPALIVE_JOB = 'tailnet.keepalive';
const IDLE_PROBE_JOB = 'tailnet.idleProbe';
let idleProbeSequence = 0;
const VALID_PROBE_KINDS = new Set<NetProbeKind>(['direct', 'derp', 'peer-relay', 'timeout']);

function isExpired(p: NetPeerPath, now: number): boolean {
  return p.expired || (p.keyExpiry !== null && Date.parse(p.keyExpiry) < now);
}
/** 要小于 tailscaled 的 sessionActiveTimeout（45 秒），留出 ping 本身的耗时 */
export const KEEPALIVE_MS = 25_000;
export const FLIP_WINDOW_MS = 60 * 60_000;
/** 保活用的节点列表缓存多久（status + netmap 比 ping 重，不必每轮都采） */
const PEER_LIST_TTL_MS = 2 * 60_000;
/** 移动端只保活已建立的直连 */
const MOBILE_OS = new Set(['android', 'ios', 'ipados', 'tvos']);

export interface NetworkSettings {
  proxyExits: string[];
  /** 直连保活，默认开 */
  keepAlive: boolean;
}

interface PathTrack {
  key: string;
  since: number;
  flips: number[];
}

export function keepAliveEligible(p: NetPeerPath, now: number): boolean {
  return p.online && !isExpired(p, now) && !!p.ip && (p.path === 'direct' || !MOBILE_OS.has(p.os.trim().toLowerCase()));
}

export interface NetworkServiceOptions extends NetworkProbeOptions {
  dataHome: string;
  /** 工具包 tailnet 子技能的 SKILL.md 绝对路径（「交给模型修复」的预填提示里用） */
  skillPath: string;
  now?: () => number;
  intervalMs?: number;
  keepAliveMs?: number;
  /** 测试注入 */
  collect?: () => Promise<Collected>;
  ping?: (ip: string, count: number) => Promise<PingResult>;
  rebind?: () => Promise<void>;
  proxyProcs?: () => Promise<string[]>;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function normalizeExits(v: unknown): string[] {
  if (!Array.isArray(v)) throw new Error('proxyExits 必须是 IP 数组');
  const out = new Set<string>();
  for (const x of v) {
    const ip = typeof x === 'string' ? x.trim() : '';
    const m = IPV4.exec(ip);
    if (!m || m.slice(1).some((n) => Number(n) > 255)) throw new Error(`不是 IPv4 地址：${String(x)}`);
    out.add(ip);
  }
  return [...out].sort();
}

export class NetworkService {
  private readonly file: string;
  private readonly probesFile: string;
  private readonly now: () => number;
  private readonly probes = new Map<string, NonNullable<NetPeerPath['probe']>>();
  private readonly lastProbeAttempt = new Map<string, number>();
  private readonly relayRounds = new Map<string, number>();
  private readonly optimizing = new Set<string>();
  private readonly tracks = new Map<string, PathTrack>();
  private started = false;
  private stopped = false;
  private keepAliveScheduled = false;
  private readonly healer: DirectHealer;
  private readonly networkProbe: NetworkProbe;
  private keepTicking = false;
  private peerList: { at: number; peers: NetPeerPath[] } | null = null;
  private watchedAt: number | null = null;
  private ticking = false;
  private settings: NetworkSettings;

  constructor(private readonly opts: NetworkServiceOptions) {
    this.file = path.join(opts.dataHome, 'tailnet', 'network.json');
    this.probesFile = path.join(opts.dataHome, 'tailnet', 'probes.json');
    this.now = opts.now ?? Date.now;
    this.networkProbe = new NetworkProbe(opts.dataHome, this.now, opts);
    this.settings = this.load();
    this.loadProbes();
    this.healer = new DirectHealer({
      dataHome: opts.dataHome, now: this.now,
      networkKey: () => this.networkProbe.networkKey(),
      netcheck: async (network) => this.networkProbe.cached(network),
      readBypass: opts.readBypassTun ?? readBypassTunState,
      manual: () => this.networkProbe.manual,
      applyBypass: (enabled, network) => this.networkProbe.applyAutomatic(enabled, network),
      rebind: opts.rebind ?? rebindTailscale,
      collect: async () => {
        const c = await this.collect();
        this.peerList = { at: this.now(), peers: c.peers.map((p) => ({ ...p })) };
        for (const p of c.peers) {
          if (!p.online || p.path === 'direct' || p.path === 'peer-relay') this.relayRounds.delete(p.id);
          const probe = this.probes.get(p.id);
          if (probe) p.probe = probe;
        }
        return c;
      },
      ping: async (_, __, p) => {
        const r = await this.probe(p);
        if (r?.kind === 'derp') this.relayRounds.set(p.id, (this.relayRounds.get(p.id) ?? 0) + 1);
        else if (r && r.kind !== 'timeout') this.relayRounds.delete(p.id);
        return r;
      },
    });
  }

  private loadProbes(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.probesFile, 'utf8')) as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') return;
      for (const [id, entry] of Object.entries(raw)) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as { path?: unknown; endpoint?: unknown; at?: unknown; latencyMs?: unknown };
        if (typeof e.path !== 'string' || !VALID_PROBE_KINDS.has(e.path as NetProbeKind)) continue;
        if (typeof e.at !== 'number' || !Number.isFinite(e.at)) continue;
        const via = typeof e.endpoint === 'string' ? e.endpoint : '';
        const latencyMs = typeof e.latencyMs === 'number' && Number.isFinite(e.latencyMs) ? e.latencyMs : null;
        this.probes.set(id, { at: e.at, kind: e.path as NetProbeKind, via, latencyMs });
      }
    } catch {
      /* 尚无探测缓存或文件损坏：从空开始 */
    }
  }

  private saveProbes(): void {
    try {
      const out: Record<string, NetLastProbe & { latencyMs: number | null }> = {};
      for (const [id, p] of this.probes) {
        out[id] = { path: p.kind, endpoint: p.via, at: p.at, latencyMs: p.latencyMs };
      }
      fs.mkdirSync(path.dirname(this.probesFile), { recursive: true });
      fs.writeFileSync(this.probesFile, JSON.stringify(out, null, 2) + '\n');
    } catch {
      /* 写入失败不影响运行 */
    }
  }

  private load(): NetworkSettings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { proxyExits?: unknown; keepAlive?: unknown };
      return { proxyExits: normalizeExits(raw.proxyExits ?? []), keepAlive: raw.keepAlive !== false };
    } catch {
      return { proxyExits: [], keepAlive: true };
    }
  }

  private save(next: NetworkSettings): void {
    this.settings = next;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 2) + '\n');
  }

  setProxyExits(v: unknown): void {
    this.save({ ...this.load(), proxyExits: normalizeExits(v) });
  }

  setKeepAlive(v: unknown): void {
    if (typeof v !== 'boolean') throw new Error('keepAlive 必须是布尔值');
    this.save({ ...this.load(), keepAlive: v });
    if (this.started && v) this.startKeepAlive();
    else this.stopKeepAlive();
  }

  get keepAliveSetting(): boolean {
    this.settings = this.load();
    return this.settings.keepAlive;
  }

  get keepingAlive(): boolean {
    return this.keepAliveScheduled;
  }

  get proxyExits(): string[] {
    // 模型修复时可能直接改了文件：每次读最新的
    this.settings = this.load();
    return this.settings.proxyExits;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.networkProbe.refresh();
    const every = Math.max(1, this.opts.intervalMs ?? WATCH_INTERVAL_MS);
    const startedAt = Date.now();
    // 首轮等 tailscaled 建连，后续仍从启动时间计算周期。
    const firstAt = startedAt + Math.min(60_000, every);
    const nextRoundAt = (now: number) => now < firstAt
      ? firstAt
      : startedAt + (Math.floor((now - startedAt) / every) + 1) * every;
    scheduler.register({
      id: WATCH_JOB,
      owner: WATCH_OWNER,
      title: '巡检 Tailnet 节点连接',
      group: 'tailnet',
      lane: 'process',
      cost: 'high',
      schedule: {
        kind: 'nextAt',
        nextAt: ({ now, lastRunAt }) => lastRunAt === null ? firstAt : nextRoundAt(now),
      },
      run: async ({ now, setNextAt }) => {
        await this.tick();
        setNextAt(nextRoundAt(now()));
      },
    });
    if (this.keepAliveSetting) this.startKeepAlive();
  }

  stop(): void {
    this.started = false;
    this.stopped = true;
    scheduler.disposeOwner(WATCH_OWNER);
    this.watchedAt = null;
    this.stopKeepAlive();
  }

  private startKeepAlive(): void {
    if (this.keepAliveScheduled) return;
    this.keepAliveScheduled = true;
    scheduler.register({
      id: KEEPALIVE_JOB,
      owner: WATCH_OWNER,
      title: '保持 Tailnet 节点直连',
      group: 'tailnet',
      lane: 'process',
      cost: 'high',
      schedule: { kind: 'interval', everyMs: this.opts.keepAliveMs ?? KEEPALIVE_MS },
      run: () => this.keepAliveTick(),
    });
  }

  private stopKeepAlive(): void {
    scheduler.unregister(KEEPALIVE_JOB);
    this.keepAliveScheduled = false;
    // 停了就看不到切换，旧的统计不再可信
    this.tracks.clear();
    this.peerList = null;
  }

  /** 记一次路径观察：直连按地址区分，中继按类型区分；超时不算。返回路径是否和上次不同（含首次） */
  private observe(id: string, r: PingResult): boolean {
    if (r.kind === 'timeout') return false;
    const now = this.now();
    this.probes.set(id, { at: now, kind: r.kind, via: r.via, latencyMs: r.latencyMs });
    const key = r.kind === 'direct' ? `direct ${r.via}` : r.kind;
    const t = this.tracks.get(id);
    if (!t) {
      this.tracks.set(id, { key, since: now, flips: [] });
      return true;
    }
    const changed = t.key !== key;
    if (changed) {
      t.key = key;
      t.since = now;
      t.flips.push(now);
    }
    t.flips = t.flips.filter((at) => now - at < FLIP_WINDOW_MS);
    return changed;
  }

  /** 一轮保活：每个符合条件的节点 ping 一次 */
  async keepAliveTick(): Promise<void> {
    if (this.keepTicking) return;
    this.keepTicking = true;
    try {
      const now = this.now();
      if (!this.peerList || now - this.peerList.at >= PEER_LIST_TTL_MS) {
        this.peerList = { at: now, peers: (await this.collect()).peers };
      }
      const list = this.peerList.peers.filter((p) => keepAliveEligible(p, now) && !this.optimizing.has(p.id));
      const ping = this.opts.ping ?? pingPeer;
      let i = 0;
      let changed = false;
      const worker = async () => {
        while (i < list.length) {
          const p = list[i++]!;
          try {
            const r = await ping(p.ip, 1);
            if (this.observe(p.id, r)) changed = true;
            if (MOBILE_OS.has(p.os.trim().toLowerCase()) && r.kind !== 'direct') this.peerList = null;
          } catch {
            /* 单个节点失败不影响其他节点 */
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(PING_CONCURRENCY, list.length) }, worker));
      // 路径没变时只更新内存里的探测时间，不每 25 秒写盘
      if (changed) this.saveProbes();
    } catch {
      /* tailscaled 不可用：等下一轮 */
      this.peerList = null;
    } finally {
      this.keepTicking = false;
    }
  }

  get watching(): boolean {
    return this.started;
  }

  private collect(): Promise<Collected> {
    return (this.opts.collect ?? collectPaths)();
  }

  private overlay(c: Collected, now: number): Collected {
    const peers = c.peers.map((p) => {
      const probe = this.probes.get(p.id);
      const lastProbe: NetLastProbe | undefined = probe ? { path: probe.kind, endpoint: probe.via, at: probe.at } : undefined;
      const t = this.tracks.get(p.id);
      const q: NetPeerPath = {
        ...p,
        relayRounds: this.relayRounds.get(p.id) ?? 0,
        flips: t ? t.flips.filter((at) => now - at < FLIP_WINDOW_MS).length : 0,
        pathSince: t ? t.since : null,
        ...(probe ? { probe, lastProbe } : {}),
      };
      // 闲置节点的 status 没有路径信息：10 分钟内的新鲜探测覆盖当前路径；超过 10 分钟只保留 lastProbe
      if (q.path === 'idle' && probe && now - probe.at < PROBE_TTL_MS) {
        if (probe.kind === 'direct') {
          q.path = 'direct';
          q.curAddr = probe.via;
        } else if (probe.kind === 'peer-relay') {
          q.path = 'peer-relay';
          q.peerRelay = probe.via;
        } else if (probe.kind === 'derp') {
          q.path = 'derp';
        }
      }
      return q;
    });
    return { ...c, peers };
  }

  /** 对没有新鲜探测结果的在线闲置节点发起后台探测（单飞 + 最小间隔去重，不阻塞 status） */
  private triggerIdleProbes(peers: NetPeerPath[], now: number): void {
    if (this.stopped) return;
    const list = peers.filter((p) => {
      if (!p.online || isExpired(p, now) || !p.ip || p.path !== 'idle') return false;
      if (this.optimizing.has(p.id)) return false;
      const probe = this.probes.get(p.id);
      if (probe && now - probe.at < PROBE_TTL_MS) return false;
      const lastTry = this.lastProbeAttempt.get(p.id);
      if (lastTry !== undefined && now - lastTry < IDLE_PROBE_MIN_INTERVAL_MS) return false;
      return true;
    });
    if (list.length === 0) return;
    for (const p of list) this.lastProbeAttempt.set(p.id, now);
    const id = scheduler.upsertKeyed({
      id: IDLE_PROBE_JOB,
      owner: WATCH_OWNER,
      title: '探测闲置 Tailnet 节点',
      group: 'tailnet',
      lane: 'process',
      cost: 'high',
      schedule: { kind: 'nextAt', nextAt: () => null },
      run: async () => { await this.probeAll(list); },
    }, String(++idleProbeSequence));
    void scheduler.runNow(id).finally(() => scheduler.unregister(id));
  }

  setLocalBypassTun<T>(enabled: boolean, apply: () => Promise<T>): Promise<T> {
    return this.networkProbe.setManual(enabled, apply);
  }

  async status(nodes?: TailnetNodes): Promise<NetworkStatus> {
    let raw: Collected;
    try {
      raw = await this.collect();
    } catch (e) {
      return {
        cli: tailscaleCli(),
        at: this.now(),
        watchedAt: this.watchedAt,
        watching: this.watching,
        optimizing: [...this.optimizing],
        proxyExits: this.proxyExits,
        keepAlive: this.keepingAlive,
        keepAliveSetting: this.settings.keepAlive,
        available: false,
        reason: e instanceof Error ? e.message : String(e),
        self: null,
        peers: [],
        proxyProcs: [],
      };
    }
    const now = this.now();
    const c = this.overlay(raw, now);
    if (!this.watching) this.triggerIdleProbes(raw.peers, now);
    const optimizing = [...this.optimizing];
    const proxyExits = this.proxyExits;
    const proxyProcs = await (this.opts.proxyProcs ?? detectProxyProcs)();
    const { netcheck, bypassTun, bypassAutoOff } = this.networkProbe.observe(c.self.version);
    const self = { ...c.self, bypassTun };
    const input = { self, peers: c.peers, proxyExits, proxyProcs, optimizing, now, netcheck, exhausted: this.healer.exhausted };
    let peers = diagnoseAll(input);
    const candidates = peers.flatMap((p) => p.diagnosis.relayCandidates?.map((r) => r.ip) ?? []);
    if (nodes && candidates.length) {
      const managedPeerIps = await nodes.probeReachable(candidates);
      if (managedPeerIps.size) peers = diagnoseAll({ ...input, managedPeerIps });
    }
    return {
      cli: tailscaleCli(),
      at: now,
      watchedAt: this.watchedAt,
      watching: this.watching,
      optimizing,
      proxyExits,
      available: true,
      self,
      netcheck,
      bypassAutoOff,
      peers,
      proxyProcs,
      keepAlive: this.keepingAlive,
      keepAliveSetting: this.settings.keepAlive,
    };
  }

  private async probe(p: NetPeerPath): Promise<PingResult | null> {
    if (this.optimizing.has(p.id)) return null;
    this.optimizing.add(p.id);
    this.lastProbeAttempt.set(p.id, this.now());
    try {
      const r = await (this.opts.ping ?? pingPeer)(p.ip, 10);
      // 手机打通后下一轮就应保活，不能等到下一次分钟巡检。
      if (MOBILE_OS.has(p.os.trim().toLowerCase())) {
        const cached = this.peerList?.peers.find((q) => q.id === p.id);
        if (cached) cached.path = r.kind === 'timeout' ? 'idle' : r.kind;
      }
      this.probes.set(p.id, { at: this.now(), kind: r.kind, via: r.via, latencyMs: r.latencyMs });
      this.saveProbes();
      if (this.tracks.has(p.id)) this.observe(p.id, r);
      return r;
    } catch {
      return null;
    } finally {
      this.optimizing.delete(p.id);
    }
  }

  private async probeAll(list: NetPeerPath[]): Promise<Map<string, PingResult | null>> {
    const out = new Map<string, PingResult | null>();
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const p = list[i++]!;
        out.set(p.id, await this.probe(p));
      }
    };
    await Promise.all(Array.from({ length: Math.min(PING_CONCURRENCY, list.length) }, worker));
    return out;
  }

  /** 手动优化：peer 为 id 或名字；不传时对所有在线、没过期、还没直连的 peer 各做一轮 */
  async optimize(peer?: string, nodes?: TailnetNodes): Promise<NetworkStatus> {
    const c = await this.collect();
    const now = this.now();
    const list = c.peers.filter((p) => {
      if (peer) return p.id === peer || p.name === peer || p.dns === peer;
      return p.online && !isExpired(p, now) && p.path !== 'direct' && !!p.ip;
    });
    if (peer && list.length === 0) throw new Error(`找不到节点：${peer}`);
    await this.probeAll(list);
    return this.status(nodes);
  }

  directNetworkKey() { return this.networkProbe.networkKey(); }

  serializeDirect<T>(work: () => Promise<T>) { return this.networkProbe.serialize(work); }

  /** 后台一轮巡检 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.networkProbe.refresh();
      await this.networkProbe.serialize(() => this.healer.tick());
      this.watchedAt = this.now();
    } catch {
      /* tailscaled 不可用：等下一轮 */
    } finally {
      this.ticking = false;
    }
  }

  /** 「交给模型修复」：新建会话的预填提示 */
  async fixPrompt(peer?: string): Promise<NetworkFixPrompt> {
    const st = await this.status();
    if (!st.available || !st.self) throw new Error(st.reason || '本机没有系统级 Tailscale');
    const rows = st.peers.filter((p) => (peer ? p.id === peer || p.name === peer : p.diagnosis.scope === 'local'));
    const lines = rows.map((p) => `- ${p.name}（${p.ip}）：${p.diagnosis.title}。${p.diagnosis.detail}`);
    const text = [
      `本机（${st.self.name}）的 tailnet 有节点没能直连，问题在本机配置。`,
      `先用 Read 读工具包的 tailnet 子技能 \`${this.opts.skillPath}\`，按其中「代理软件」一节检查并修复本机的代理配置，让 tailscaled 的 UDP 直连。`,
      '',
      '「网络」页的诊断：',
      ...(lines.length ? lines : ['- （当前没有本机侧的结论，按子技能的排查流程从头查）']),
      '',
      `本机候选：${st.self.addrs.join('、') || '无'}；检测到的代理进程：${st.proxyProcs.join('、') || '无'}。`,
      '要求：只改本机的配置；改之前先备份，改完重载配置，用 tailscale ping 复测，确认直连后才算完成；失败就回滚。',
    ].join('\n');
    return { text };
  }
}
