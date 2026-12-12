import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { NetcheckInfo, NetPeerPath } from '@cosyee/shared';
import { supportsBypassTun, type PingResult } from './cli.js';
import type { Collected } from './paths.js';

const BACKOFF = [1, 2, 5, 10, 30];
const REBIND_INTERVAL = 30 * 60_000;

interface Options {
  dataHome: string;
  now: () => number;
  ping: (ip: string, count: number, peer: NetPeerPath) => Promise<PingResult | null>;
  collect: () => Promise<Collected>;
  netcheck: (network: string) => Promise<NetcheckInfo | null>;
  readBypass: () => boolean | null;
  applyBypass: (enabled: boolean, network: string) => Promise<void>;
  rebind: () => Promise<void>;
  networkKey: () => string | Promise<string>;
  manual?: () => boolean;
  delay?: (ms: number) => Promise<void>;
}

interface Success {
  bypass: boolean | null;
  local: NetcheckInfo['ipv4'] | null;
  via: string;
  latencyMs: number | null;
  at: number;
}

interface Memory {
  network: string;
  peers: { id: string; successes: Success[] }[];
  failed?: boolean;
  reboundAt?: number;
  tried?: boolean;
  unchanged?: boolean;
}

export class DirectHealer {
  private readonly file: string;
  private memories: Memory[] = [];
  private current?: string;
  private readonly retries = new Map<string, { count: number; next: number; rebound: boolean }>();
  readonly exhausted = new Set<string>();

  constructor(private readonly opts: Options) {
    this.file = path.join(opts.dataHome, 'tailnet', 'direct-memory.json');
    try {
      const rows: Memory[] = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.memories = rows.filter((m) => typeof m.network === 'string' && Array.isArray(m.peers)
        && m.peers.every((p) => Array.isArray(p.successes) && p.successes.every((s) => typeof s?.at === 'number'))).slice(0, 20);
    } catch {
      /* 首次运行或文件损坏 */
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.memories) + '\n');
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (error) {
      console.warn('直连记忆保存失败', error);
    }
  }

  private online(c: Collected): NetPeerPath[] {
    return c.peers.filter((p) => p.online && !p.expired && (!p.keyExpiry || Date.parse(p.keyExpiry) >= this.opts.now()));
  }

  private reset(id: string): void {
    this.retries.delete(id);
    this.exhausted.delete(id);
  }

  private async probe(peers: NetPeerPath[]): Promise<Map<string, PingResult>> {
    const results = new Map<string, PingResult>();
    let i = 0;
    const worker = async () => {
      while (i < peers.length) {
        const p = peers[i++]!;
        if (!p.ip) continue;
        const r = await this.opts.ping(p.ip, 10, p).catch(() => null);
        if (r) results.set(p.id, r);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, peers.length) }, worker));
    return results;
  }

  private remember(m: Memory, peers: NetPeerPath[], results: Map<string, PingResult>, bypass: boolean | null, info: NetcheckInfo | null) {
    for (const p of peers) {
      const r = results.get(p.id);
      if (r ? r.kind !== 'direct' : p.path !== 'direct') continue;
      this.reset(p.id);
      const old = m.peers.find((q) => q.id === p.id)?.successes ?? [];
      const via = r?.via ?? p.curAddr;
      const previous = old.find((s) => s.bypass === bypass && s.via === via);
      const success = {
        bypass, via, at: this.opts.now(), local: info?.ipv4 ?? previous?.local ?? null,
        latencyMs: r?.latencyMs ?? (p.probe?.via === via ? p.probe.latencyMs : null) ?? previous?.latencyMs ?? null,
      };
      m.peers = m.peers.filter((q) => q.id !== p.id);
      m.peers.unshift({ id: p.id, successes: [success, ...old.filter((s) => s.bypass !== bypass)] });
      m.peers.splice(50);
    }
  }

  async tick(): Promise<void> {
    const o = this.opts;
    const network = await o.networkKey();
    const c = await o.collect();
    if (c.self.backendState !== 'Running') return;
    const peers = this.online(c);
    const changed = this.current !== undefined && network !== this.current;
    if (changed) {
      this.retries.clear();
      this.exhausted.clear();
    }
    this.current = network;
    const m: Memory = this.memories.find((x) => x.network === network) ?? { network, peers: [] };
    this.memories = [m, ...this.memories.filter((x) => x !== m)].slice(0, 20);
    let bypass = supportsBypassTun(c.self.version) ? o.readBypass() : null;
    const automatic = !o.manual?.();
    const history = m.peers.flatMap((p) => p.successes);
    const preferred = history.sort((a, b) => b.at - a.at).find((s) => s.bypass !== null && s.bypass !== m.failed)?.bypass;
    let info = await o.netcheck(network);
    if (changed && automatic && bypass !== null && preferred != null && preferred !== bypass) {
      try {
        await o.applyBypass(preferred, network);
        bypass = preferred;
        info = null;
      } catch (error) {
        console.warn('换网恢复绕行失败', error);
      }
    }

    const eligible = peers.filter((p) => p.ip && (p.path === 'derp' || p.path === 'idle'));
    for (const id of this.retries.keys()) if (!eligible.some((p) => p.id === id)) this.reset(id);
    const started = o.now();
    const targets = changed ? peers : eligible.filter((p) => (this.retries.get(p.id)?.next ?? 0) <= started);
    const results = await this.probe(targets);
    if (network !== await o.networkKey()) return;
    this.remember(m, peers, results, bypass, info);
    const failed = eligible.filter((p) => {
      const r = results.get(p.id);
      return r && r.kind !== 'direct' && r.kind !== 'peer-relay';
    });
    for (const p of failed) {
      const old = this.retries.get(p.id);
      const count = (old?.count ?? 0) + 1;
      const next = started + BACKOFF[Math.min(count, BACKOFF.length) - 1]! * 60_000;
      if (old?.rebound) this.exhausted.add(p.id);
      this.retries.set(p.id, { count, next, rebound: old?.rebound ?? false });
    }
    this.save();
    if (changed || !failed.length) return;

    // 打洞可能耗时几十秒，重读路径，保护期间新建立的直连。
    const fresh = await o.collect();
    if (fresh.self.backendState !== 'Running' || network !== await o.networkKey()) return;
    const online = this.online(fresh);
    const direct = online.filter((p) => p.path === 'direct' || results.get(p.id)?.kind === 'direct');
    const remaining = failed.filter((p) => online.some((q) => q.id === p.id && (q.path === 'idle' || q.path === 'derp')));
    if (!remaining.length) return;
    const other = m.peers.filter((p) => p.successes.some((s) => s.bypass === !bypass));
    const covers = other.length > direct.length && direct.every((p) => other.some((q) => q.id === p.id));
    const unknown = !m.peers.length && !m.tried && info?.udp === false;
    if (automatic && bypass !== null && m.failed !== !bypass && m.unchanged !== !bypass && (covers || (!direct.length && unknown))) {
      m.tried = true;
      try {
        await o.applyBypass(!bypass, network);
      } catch (error) {
        m.failed = !bypass;
        this.save();
        console.warn('直连自愈切换绕行失败', error);
        return;
      }
      try {
        await (o.delay ?? wait)(20_000);
        if (network !== await o.networkKey()) return;
        const after = this.online(await o.collect());
        const retest = await this.probe(after);
        if (network !== await o.networkKey()) return;
        const count = [...retest.values()].filter((r) => r.kind === 'direct').length;
        if (count >= direct.length) {
          this.remember(m, after, retest, !bypass, await o.netcheck(network));
          // 同样多且没有新增直连时，避免两种历史状态来回切换。
          if (count === direct.length) m.unchanged = bypass;
          return;
        }
      } catch (error) {
        console.warn('绕行复测失败，恢复原开关', error);
      } finally {
        this.save();
      }
      m.failed = !bypass;
      this.save();
      await o.applyBypass(bypass, network);
      return;
    }

    if (direct.length || !remaining.some((p) => this.retries.get(p.id)!.count >= 3)
      || o.now() - (m.reboundAt ?? -Infinity) < REBIND_INTERVAL) return;
    m.reboundAt = o.now();
    for (const p of remaining) {
      const retry = this.retries.get(p.id)!;
      if (retry.count >= 3) retry.rebound = true;
    }
    this.save();
    try {
      await o.rebind();
    } catch (error) {
      console.warn('直连自愈 rebind 失败', error);
    }
  }
}
