// 「网络」页的服务端：采集 + 诊断 + 后台巡检 + 手动优化（disco ping 触发打洞）。
// 巡检每 10 分钟一轮：对在线、最近有流量却走 DERP 的 peer 做一轮 tailscale ping --c 10；
// 连续 3 轮仍是中继的标「持续中继」。结果只给「网络」页看，不写进 evolve 问题列表。
// 设置（已知代理出口）存 <dataHome>/tailnet/network.json。
import fs from 'node:fs';
import path from 'node:path';
import type { NetPeerPath, NetworkFixPrompt, NetworkStatus } from '@cosyee/shared';
import { pingPeer, tailscaleCli, type PingResult } from './cli.js';
import { diagnoseAll } from './diagnose.js';
import { collectPaths, detectProxyProcs, type Collected } from './paths.js';

export const WATCH_INTERVAL_MS = 10 * 60_000;
const PING_CONCURRENCY = 4;

export interface NetworkSettings {
  proxyExits: string[];
}

export interface NetworkServiceOptions {
  dataHome: string;
  /** 工具包 tailnet 子技能的 SKILL.md 绝对路径（「交给模型修复」的预填提示里用） */
  skillPath: string;
  now?: () => number;
  intervalMs?: number;
  /** 测试注入 */
  collect?: () => Promise<Collected>;
  ping?: (ip: string, count: number) => Promise<PingResult>;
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
  private readonly now: () => number;
  private readonly probes = new Map<string, NonNullable<NetPeerPath['probe']>>();
  private readonly relayRounds = new Map<string, number>();
  private readonly optimizing = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private watchedAt: number | null = null;
  private ticking = false;
  private settings: NetworkSettings;

  constructor(private readonly opts: NetworkServiceOptions) {
    this.file = path.join(opts.dataHome, 'tailnet', 'network.json');
    this.now = opts.now ?? Date.now;
    this.settings = this.load();
  }

  private load(): NetworkSettings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { proxyExits?: unknown };
      return { proxyExits: normalizeExits(raw.proxyExits ?? []) };
    } catch {
      return { proxyExits: [] };
    }
  }

  setProxyExits(v: unknown): void {
    this.settings = { ...this.settings, proxyExits: normalizeExits(v) };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 2) + '\n');
  }

  get proxyExits(): string[] {
    // 模型修复时可能直接改了文件：每次读最新的
    this.settings = this.load();
    return this.settings.proxyExits;
  }

  start(): void {
    if (this.timer) return;
    const every = this.opts.intervalMs ?? WATCH_INTERVAL_MS;
    // 启动后先等一会儿，避开服务刚起来时 tailscaled 还在建连
    this.firstTimer = setTimeout(() => void this.tick(), Math.min(60_000, every));
    this.firstTimer.unref?.();
    this.timer = setInterval(() => void this.tick(), every);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.timer) clearInterval(this.timer);
    this.firstTimer = null;
    this.timer = null;
    this.watchedAt = null;
  }

  get watching(): boolean {
    return this.timer !== null;
  }

  private collect(): Promise<Collected> {
    return (this.opts.collect ?? collectPaths)();
  }

  private overlay(c: Collected): Collected {
    const peers = c.peers.map((p) => {
      const probe = this.probes.get(p.id);
      const q: NetPeerPath = { ...p, relayRounds: this.relayRounds.get(p.id) ?? 0, ...(probe ? { probe } : {}) };
      // 闲置节点的 status 没有路径信息，ping 过就用 ping 的结果
      if (q.path === 'idle' && probe && this.now() - probe.at < WATCH_INTERVAL_MS) {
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

  async status(): Promise<NetworkStatus> {
    const base = {
      cli: tailscaleCli(),
      at: this.now(),
      watchedAt: this.watchedAt,
      watching: this.watching,
      optimizing: [...this.optimizing],
      proxyExits: this.proxyExits,
    };
    let c: Collected;
    try {
      c = this.overlay(await this.collect());
    } catch (e) {
      return { ...base, available: false, reason: e instanceof Error ? e.message : String(e), self: null, peers: [], proxyProcs: [] };
    }
    const proxyProcs = await (this.opts.proxyProcs ?? detectProxyProcs)();
    const peers = diagnoseAll({ self: c.self, peers: c.peers, proxyExits: base.proxyExits, proxyProcs, now: this.now() });
    return { ...base, available: true, self: c.self, peers, proxyProcs };
  }

  private async probe(p: NetPeerPath): Promise<PingResult | null> {
    if (this.optimizing.has(p.id)) return null;
    this.optimizing.add(p.id);
    try {
      const r = await (this.opts.ping ?? pingPeer)(p.ip, 10);
      this.probes.set(p.id, { at: this.now(), kind: r.kind, via: r.via, latencyMs: r.latencyMs });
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
  async optimize(peer?: string): Promise<NetworkStatus> {
    const c = await this.collect();
    const now = this.now();
    const list = c.peers.filter((p) => {
      if (peer) return p.id === peer || p.name === peer || p.dns === peer;
      const expired = p.expired || (p.keyExpiry !== null && Date.parse(p.keyExpiry) < now);
      return p.online && !expired && p.path !== 'direct' && !!p.ip;
    });
    if (peer && list.length === 0) throw new Error(`找不到节点：${peer}`);
    await this.probeAll(list);
    return this.status();
  }

  /** 后台一轮巡检 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const c = await this.collect();
      const relayed = c.peers.filter((p) => p.online && p.path === 'derp' && !p.expired && !!p.ip);
      const results = await this.probeAll(relayed);
      const relayedIds = new Set(relayed.map((p) => p.id));
      for (const p of c.peers) {
        if (!relayedIds.has(p.id)) {
          if (p.path === 'direct' || p.path === 'peer-relay' || !p.online) this.relayRounds.delete(p.id);
          continue;
        }
        const r = results.get(p.id);
        if (r && r.kind === 'derp') this.relayRounds.set(p.id, (this.relayRounds.get(p.id) ?? 0) + 1);
        else if (r && (r.kind === 'direct' || r.kind === 'peer-relay')) this.relayRounds.delete(p.id);
      }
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
