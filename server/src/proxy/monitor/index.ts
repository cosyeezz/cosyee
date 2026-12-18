import fs from 'node:fs';
import path from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { FAKE_IP_CIDR } from '@cosyee/shared';
import { createDirectMatcher, type DirectMatcher } from '../match.js';
import { dnsCache, WindowsSampler } from './windows.js';
import type { ProxyLeakEvent, ProxyMonitorView, ProxySettings } from '@cosyee/shared';
import { getProxyRuntime } from '../runtime.js';
import { proxyDir } from '../settings.js';
import type { Upstream } from '../upstream.js';
import { sampler, type Proc } from './snapshot.js';
import { ip, leaks, Tree, Journal, type Exclusions } from './tracker.js';

const fake = createDirectMatcher([FAKE_IP_CIDR], []);

export function dnsHosts(rows: Awaited<ReturnType<typeof dnsCache>>) {
  const hosts = new Map<string, string[]>();
  for (const row of rows) {
    const remote = ip(row.ip);
    if (fake.match(remote)) continue;
    const names = hosts.get(remote) ?? [];
    names.push(row.name);
    hosts.set(remote, names);
  }
  return (remote: string, matcher: DirectMatcher) => {
    const names = hosts.get(remote);
    return names?.find(name => matcher.match(name)) ?? names?.at(-1);
  };
}

export class LeakLog {
  // 已处理 id 独立于 200 条展示窗口，日志轮转时保留。
  private handled = new Set<string>();
  private events = new Map<string, ProxyLeakEvent>();
  constructor(private file: string) {
    if (fs.existsSync(file + '.handled')) {
      this.handled = new Set(JSON.parse(fs.readFileSync(file + '.handled', 'utf8')));
    }
    for (const name of [file + '.1', file]) {
      if (!fs.existsSync(name)) continue;
      for (const line of fs.readFileSync(name, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const e = JSON.parse(line);
          if (typeof e.id === 'string' && Number.isFinite(e.lastAt)) this.put(e);
        } catch { /* 跳过损坏的行 */ }
      }
    }
  }

  private put(e: ProxyLeakEvent) {
    if (e.handled) this.handled.add(e.id);
    this.events.delete(e.id);
    this.events.set(e.id, e);
    if (this.events.size > 200) this.events.delete(this.events.keys().next().value!);
  }

  record(hits: ProxyLeakEvent[], onFresh?: (events: ProxyLeakEvent[]) => void) {
    const added: ProxyLeakEvent[] = [];
    const lines: string[] = [];
    // 先更新仍在内存中的事件，避免同一轮新增记录把待更新的记录逐个挤出。
    const known = hits.filter(hit => this.events.has(hit.id));
    const fresh = hits.filter(hit => !this.events.has(hit.id));
    for (const hit of [...known, ...fresh]) {
      if (this.handled.has(hit.id)) continue;
      const old = this.events.get(hit.id);
      if (old) {
        const updated = { ...old, ...hit, firstAt: old.firstAt, count: old.count + 1 };
        this.put(updated);
        if (hit.host && old.host !== hit.host) lines.push(JSON.stringify(updated));
      } else {
        this.put(hit);
        added.push(hit);
        console.warn('[proxy] 疑似直连', hit);
        lines.push(JSON.stringify(hit));
      }
    }
    if (!lines.length) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.file, lines.join('\n') + '\n', { mode: 0o600 });
    if (fs.statSync(this.file).size > 1024 * 1024) {
      if (this.handled.size) {
        const file = this.file + '.handled';
        fs.writeFileSync(file + '.tmp', JSON.stringify([...this.handled]), { mode: 0o600 });
        fs.renameSync(file + '.tmp', file);
      }
      fs.renameSync(this.file, this.file + '.1');
    }
    if (onFresh && added.length) {
      const direct = new Set<string>(getProxyRuntime().directBackends);
      const visible = added.filter(e => !e.handled && !(e.backend && direct.has(e.backend)));
      if (visible.length) onFresh(visible);
    }
  }

  handle(id: string, action: 'ignore' | 'direct') {
    const event = this.events.get(id);
    if (!event || this.handled.has(id)) return;
    const updated = { ...event, handled: action, handledAt: Date.now() };
    fs.appendFileSync(this.file, JSON.stringify(updated) + '\n', { mode: 0o600 });
    this.put(updated);
  }

  list() { return [...this.events.values()].reverse(); }

  clear() {
    for (const file of [this.file, this.file + '.1', this.file + '.handled']) fs.rmSync(file, { force: true });
    this.events.clear();
    this.handled.clear();
  }
}

type Context = Omit<Exclusions, 'upstream'> & { upstream: Upstream | null };

export class ProxyMonitor {
  // 独立的常驻进程，DNS 查询超时也不占用 TCP 快照通道。
  private dnsWorker = new WindowsSampler();
  private dnsTimer?: NodeJS.Timeout;
  private hostFor = dnsHosts([]);
  private tree = new Tree();
  private tracked?: ReturnType<Tree['update']>;
  private source = sampler(procs => this.track(procs).keys());
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private busy = false;
  private running = false;
  private enabled = false;
  private intervalMs = 2000;
  private lastScanAt: number | null = null;
  private scanMs: number | null = null;
  private error?: string;
  private log?: LeakLog;
  private cache?: { host: string; addresses: string[]; until: number };
  journal?: Journal;
  chromePids: () => number[] = () => [];

  constructor(private context: () => Context, private onFresh?: (events: ProxyLeakEvent[]) => void) {
    try { this.log = new LeakLog(path.join(proxyDir(), 'leaks.jsonl')); }
    catch (e) { this.error = String(e); }
  }

  private track(procs: Proc[]) {
    return this.tracked = this.tree.update(procs, [...this.chromePids(), ...(this.journal?.roots(procs) ?? [])]);
  }

  private async addresses(up: Upstream | null) {
    if (!up) return [];
    const host = ip(up.host);
    if (isIP(host)) return [host];
    if (this.cache?.host === host && Date.now() < this.cache.until) return this.cache.addresses;
    const addresses = (await lookup(host, { all: true })).map(r => ip(r.address));
    this.cache = { host, addresses, until: Date.now() + 30000 };
    return addresses;
  }

  configure(settings: ProxySettings, timers = true) {
    this.enabled = settings.monitor.enabled;
    this.intervalMs = settings.monitor.intervalMs;
    if (!this.source || !timers || !this.enabled || settings.mode === 'off') return this.stop();
    if (!this.running && process.platform === 'win32') {
      const refresh = async () => {
        try { this.hostFor = dnsHosts(await dnsCache(this.dnsWorker)); }
        catch { /* 查询失败保留上次缓存 */ }
      };
      void refresh();
      this.dnsTimer = setInterval(refresh, 15000).unref();
    }
    this.running = true;
    clearTimeout(this.timer);
    if (!this.busy) void this.poll();
  }

  private async poll() {
    const started = Date.now();
    const generation = this.generation;
    this.busy = true;
    try {
      const ctx = this.context();
      let dnsError: string | undefined;
      const upstream = await this.addresses(ctx.upstream).catch(e => { dnsError = String(e); return []; });
      if (generation !== this.generation) return;
      const snapshot = await this.source!.snapshot();
      if (generation !== this.generation) return;
      const tracked = process.platform === 'linux' ? this.tracked! : this.track(snapshot.procs);
      const latest = this.context();
      const direct = [...ctx.direct, ...latest.direct];
      this.log ??= new LeakLog(path.join(proxyDir(), 'leaks.jsonl'));
      this.log.record(leaks(snapshot, tracked, { ...latest, direct, upstream,
        hostFor: remote => this.hostFor(remote, latest.matcher), port: ctx.upstream?.port }, Date.now()), this.onFresh);
      this.error = dnsError;
    } catch (e) {
      if (generation === this.generation) this.error = String(e);
    } finally {
      this.busy = false;
      if (!this.running) {
        this.tracked = undefined;
        this.tree = new Tree();
      } else if (generation === this.generation) {
        this.lastScanAt = Date.now();
        this.scanMs = this.lastScanAt - started;
      }
      if (this.running) {
        // macOS 每轮要起 ps/lsof 子进程，调度间隔下限降到 5 秒以降低常驻开销。
        const delay = process.platform === 'darwin' ? Math.max(this.intervalMs, 5000) : this.intervalMs;
        this.timer = setTimeout(() => void this.poll(), delay).unref();
      }
    }
  }

  handle(id: string, action: 'ignore' | 'direct') {
    this.log?.handle(id, action);
    return this.view();
  }

  view(): ProxyMonitorView {
    const direct = new Set<string>(getProxyRuntime().directBackends);
    const { matcher } = this.context();
    const events = (this.log?.list() ?? []).flatMap(e => {
      if (e.handled || (e.backend && direct.has(e.backend))) return [];
      if (matcher.match(e.remote) || (e.host && matcher.match(e.host))) return [];
      const host = this.hostFor(e.remote, matcher);
      if (host && matcher.match(host)) return [];
      return host && !e.host ? [{ ...e, host, hostSource: 'dns-cache' as const }] : [e];
    });
    const since = Date.now() - 600000;
    return { enabled: this.enabled, running: this.running, intervalMs: this.intervalMs, method: 'poll',
      platform: process.platform, lastScanAt: this.lastScanAt, scanMs: this.scanMs, trackedPids: this.tracked?.size ?? 0,
      error: this.source ? this.error : '当前平台不支持连接监控', events, recentCount: events.filter(e => e.lastAt >= since).length };
  }

  clear() {
    this.generation++;
    this.log?.clear();
    return this.view();
  }

  stop() {
    this.generation++;
    this.running = false;
    clearTimeout(this.timer);
    clearInterval(this.dnsTimer);
    this.dnsWorker.killSync();
    this.source?.killSync();
    this.tracked = undefined;
    this.tree = new Tree();
  }
}
