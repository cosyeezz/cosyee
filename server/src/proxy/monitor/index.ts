import fs from 'node:fs';
import path from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { ProxyLeakEvent, ProxyMonitorView, ProxySettings } from '@cosyee/shared';
import { proxyDir } from '../settings.js';
import type { Upstream } from '../upstream.js';
import { sampler, type Proc } from './snapshot.js';
import { ip, leaks, Tree, Journal, type Exclusions } from './tracker.js';

export class LeakLog {
  private events = new Map<string, ProxyLeakEvent>();
  constructor(private file: string) {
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
    this.events.delete(e.id);
    this.events.set(e.id, e);
    if (this.events.size > 200) this.events.delete(this.events.keys().next().value!);
  }

  record(hits: ProxyLeakEvent[]) {
    const lines: string[] = [];
    // 先更新仍在内存中的事件，避免同一轮新增记录把待更新的记录逐个挤出。
    const known = hits.filter(hit => this.events.has(hit.id));
    const fresh = hits.filter(hit => !this.events.has(hit.id));
    for (const hit of [...known, ...fresh]) {
      const old = this.events.get(hit.id);
      if (old) {
        this.put({ ...old, lastAt: hit.lastAt, count: old.count + 1 });
      } else {
        this.put(hit);
        console.warn('[proxy] 疑似直连', hit);
        lines.push(JSON.stringify(hit));
      }
    }
    if (!lines.length) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.file, lines.join('\n') + '\n', { mode: 0o600 });
    if (fs.statSync(this.file).size > 1024 * 1024) fs.renameSync(this.file, this.file + '.1');
  }

  list() { return [...this.events.values()].reverse(); }

  clear() {
    for (const file of [this.file, this.file + '.1']) fs.rmSync(file, { force: true });
    this.events.clear();
  }
}

type Context = Omit<Exclusions, 'upstream'> & { upstream: Upstream | null };

export class ProxyMonitor {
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

  constructor(private context: () => Context) {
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
      this.log.record(leaks(snapshot, tracked, { ...latest, direct, upstream, port: ctx.upstream?.port }, Date.now()));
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
      if (this.running) this.timer = setTimeout(() => void this.poll(), this.intervalMs).unref();
    }
  }

  view(): ProxyMonitorView {
    const events = this.log?.list() ?? [];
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
    this.source?.killSync();
    this.tracked = undefined;
    this.tree = new Tree();
  }
}
