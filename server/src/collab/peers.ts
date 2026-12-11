// 跨机协同的机器发现：复用 TailnetNodes.overview()，并发探测对端 /api/collab/info，缓存结果并定时刷新。
import os from 'node:os';
import type { CollabInfo, CollabPeer, TailnetOverview } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';

const PEER_DISCOVERY_JOB = 'collab.peers.refresh';

export const COLLAB_PORT = 7878;
const PROBE_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 30_000;
const MOBILE_OS = new Set(['android', 'ios']);

/** 取节点名或主机名的第一段（去尾部点号与 MagicDNS 后缀）并转小写 */
export function shortMachineName(raw: string): string {
  return raw.trim().replace(/\.$/, '').split('.')[0]?.trim().toLowerCase() ?? '';
}

function parseOverridePeers(raw: string): { name: string; url: string }[] {
  const out: { name: string; url: string }[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = shortMachineName(trimmed.slice(0, eq));
    const url = trimmed.slice(eq + 1).trim().replace(/\/+$/, '');
    if (!name || !url || !/^https?:\/\/\S+$/i.test(url)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, url });
  }
  return out;
}

export interface CollabPeersOptions {
  overview: () => Promise<TailnetOverview>;
  fetch?: typeof fetch;
  localAgentNames?: () => string[];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  ttlMs?: number;
  probeTimeoutMs?: number;
  hostname?: () => string;
  /** 本机回环地址（本机作为委派目标时的 url），缺省用默认端口 */
  selfUrl?: () => string;
}

export class CollabPeers {
  private readonly overview: () => Promise<TailnetOverview>;
  private readonly fetchFn: typeof fetch;
  private readonly localAgentNames: () => string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly probeTimeoutMs: number;
  private readonly hostnameFn: () => string;
  private readonly selfUrlFn: () => string;

  private cached: CollabPeer[] = [];
  private cachedSelf: string | null = null;
  private lastRefreshAt = 0;
  private inflight: Promise<CollabPeer[]> | null = null;
  private refreshSeq = 0;
  private started = false;
  private readonly onlineListeners = new Set<(peer: CollabPeer) => void>();

  constructor(opts: CollabPeersOptions) {
    this.overview = opts.overview;
    this.fetchFn = opts.fetch ?? fetch;
    this.localAgentNames = opts.localAgentNames ?? (() => []);
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? CACHE_TTL_MS;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.hostnameFn = opts.hostname ?? os.hostname;
    this.selfUrlFn = opts.selfUrl ?? (() => `http://127.0.0.1:${COLLAB_PORT}`);
  }

  /** 启动后台定时刷新（立马拉一次，之后按 ttlMs 周期刷新，定时器 unref 不阻塞退出） */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.refresh().catch(() => {});
    scheduler.register({
      id: PEER_DISCOVERY_JOB,
      owner: 'collab.peers',
      title: '刷新协作对端',
      group: 'collab',
      lane: 'network',
      cost: 'medium',
      schedule: { kind: 'interval', everyMs: this.ttlMs },
      run: async () => { await this.refresh(); },
    });
  }

  /** 停止后台定时刷新 */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    scheduler.unregister(PEER_DISCOVERY_JOB);
  }

  /** 同步返回当前缓存的可协同机器列表（首次刷新未完成时为空） */
  list(): CollabPeer[] {
    return this.cached.map((p) => ({ ...p }));
  }

  /** 本机别名：优先取 Tailscale self 节点短名，拿不到时退回 os.hostname() 小写短名 */
  selfName(): string {
    return this.cachedSelf || shortMachineName(this.hostnameFn()) || 'local';
  }

  /**
   * 本机作为委派目标：不在 list() 里（协同面板与 /api/collab/peers 只列远端机器），仅供 resolve / 委派代理列表使用。
   * agent 名与远端机器同规则，撞本地代理名时加 remote- 前缀。
   */
  selfPeer(): CollabPeer {
    const name = this.selfName();
    const localLower = new Set(this.localAgentNames().map((n) => n.trim().toLowerCase()).filter(Boolean));
    return {
      name,
      agent: this.agentNameFor(name, localLower),
      url: this.selfUrlFn().replace(/\/+$/, ''),
      os: process.platform,
      online: true,
      vault: 2,
    };
  }

  /** 订阅「机器上线」事件（刷新时对比新旧在线集合，新上线的机器各触发一次） */
  onPeerOnline(fn: (peer: CollabPeer) => void): () => void {
    this.onlineListeners.add(fn);
    return () => {
      this.onlineListeners.delete(fn);
    };
  }

  /** 当前是否处于 COSYEE_COLLAB_PEERS 环境变量覆盖模式 */
  isOverrideMode(): boolean {
    const raw = this.env.COSYEE_COLLAB_PEERS;
    return raw !== undefined && raw.trim() !== '';
  }

  /** 按机器短名或委派代理名查找 */
  resolve(nameOrAgent: string): CollabPeer | undefined {
    const key = nameOrAgent.trim().toLowerCase();
    if (!key) return undefined;
    const hit = this.cached.find((p) => p.name.toLowerCase() === key || p.agent.toLowerCase() === key);
    if (hit) return { ...hit };
    const self = this.selfPeer();
    if (self.name.toLowerCase() === key || self.agent.toLowerCase() === key) return self;
    return undefined;
  }

  /** 异步刷新发现结果；TTL 内直接返回缓存（force=true 时强制重新探测） */
  async refresh(force = false): Promise<CollabPeer[]> {
    if (!force && this.lastRefreshAt > 0 && this.now() - this.lastRefreshAt < this.ttlMs) {
      return this.list();
    }
    if (!force && this.inflight) {
      return this.inflight;
    }
    const seq = ++this.refreshSeq;
    const run = this.discover()
      .then((peers) => {
        if (seq === this.refreshSeq) {
          const prevOnline = new Set(this.cached.filter((p) => p.online).map((p) => p.name.toLowerCase()));
          this.cached = peers;
          this.lastRefreshAt = this.now();
          if (this.onlineListeners.size > 0) {
            for (const p of peers) {
              if (p.online && !prevOnline.has(p.name.toLowerCase())) {
                const copy = { ...p };
                for (const fn of this.onlineListeners) {
                  try {
                    fn(copy);
                  } catch { /* 回调异常不影响刷新 */ }
                }
              }
            }
          }
        }
        return this.list();
      })
      .finally(() => {
        if (this.inflight === run) this.inflight = null;
      });
    this.inflight = run;
    return run;
  }

  private agentNameFor(name: string, localLower: ReadonlySet<string>): string {
    return localLower.has(name) ? `remote-${name}` : name;
  }

  private async probeInfo(baseUrl: string): Promise<CollabInfo | null> {
    try {
      const res = await this.fetchFn(`${baseUrl}/api/collab/info`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as unknown;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
      const o = data as Record<string, unknown>;
      if (typeof o.version !== 'string' || typeof o.machine !== 'string' || typeof o.workspace !== 'string') {
        return null;
      }
      return {
        version: o.version,
        machine: o.machine,
        workspace: o.workspace,
        defaults: o.defaults as CollabInfo['defaults'],
        ...(typeof o.os === 'string' && o.os ? { os: o.os } : {}),
        ...(typeof o.mailbox === 'number' ? { mailbox: o.mailbox } : {}),
        ...(o.vault === 1 || o.vault === 2 ? { vault: o.vault } : {}),
      };
    } catch {
      return null;
    }
  }

  private async discover(): Promise<CollabPeer[]> {
    const localLower = new Set(this.localAgentNames().map((n) => n.trim().toLowerCase()).filter(Boolean));
    const overrideRaw = this.env.COSYEE_COLLAB_PEERS;
    if (overrideRaw !== undefined && overrideRaw.trim() !== '') {
      const specs = parseOverridePeers(overrideRaw);
      const probed = await Promise.all(
        specs.map(async ({ name, url }): Promise<CollabPeer> => {
          const info = await this.probeInfo(url);
          const agent = this.agentNameFor(name, localLower);
          if (!info) {
            return { name, agent, url, online: false };
          }
          return {
            name,
            agent,
            url,
            ...(info.os ? { os: info.os } : {}),
            version: info.version,
            workspace: info.workspace,
            online: true,
            ...(info.vault === 1 || info.vault === 2 ? { vault: info.vault } : {}),
          };
        }),
      );
      return probed;
    }

    let ov: TailnetOverview;
    try {
      ov = await this.overview();
    } catch {
      return [];
    }

    const selfRaw = ov.self ? ov.self.name || ov.self.dns || ov.self.hostName : '';
    const selfShort = shortMachineName(selfRaw);
    this.cachedSelf = selfShort || null;

    const candidates = (ov.peers ?? []).filter((p) => {
      if (p.self) return false;
      if (!p.online) return false;
      if (typeof p.ip !== 'string' || !p.ip.trim()) return false;
      if (MOBILE_OS.has((p.os ?? '').toLowerCase())) return false;
      return true;
    });

    const probed = await Promise.all(
      candidates.map(async (p): Promise<CollabPeer | null> => {
        const name = shortMachineName(p.name || p.dns || p.hostName);
        if (!name) return null;
        const ip = p.ip.trim();
        const url = ip.includes(':') ? `http://[${ip}]:${COLLAB_PORT}` : `http://${ip}:${COLLAB_PORT}`;
        const info = await this.probeInfo(url);
        if (!info) return null;
        const peerOs = info.os || (p.os ? p.os : undefined);
        return {
          name,
          agent: this.agentNameFor(name, localLower),
          url,
          ...(peerOs ? { os: peerOs } : {}),
          version: info.version,
          workspace: info.workspace,
          online: true,
          ...(info.vault === 1 || info.vault === 2 ? { vault: info.vault } : {}),
        };
      }),
    );

    const seen = new Set<string>();
    const out: CollabPeer[] = [];
    for (const p of probed) {
      if (!p || seen.has(p.name)) continue;
      seen.add(p.name);
      out.push(p);
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }
}
