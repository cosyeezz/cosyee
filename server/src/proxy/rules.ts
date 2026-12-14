import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ProxyRulesView, ProxySettings } from '@cosyee/shared';
import { withBootstrap, type FetchFn } from './kernel/net.js';
import { normalizeDomain, parseCidr } from './match.js';
import { proxyDir } from './settings.js';

type Settings = ProxySettings['rules'];
type Row = ProxyRulesView['sets'][number];
type Id = Row['id'];
const ids: Id[] = ['cnDomains', 'cnIp', 'ads'];
const files = { cnDomains: 'direct-list.txt', cnIp: 'cn.txt', ads: 'reject-list.txt' };
const repo = 'Loyalsoldier/v2ray-rules-dat';
const day = 24 * 60 * 60_000;

function domains(lines: string[]) {
  const suffix = new Set<string>();
  const full = new Set<string>();
  let skipped = 0;
  for (const raw of lines) {
    const line = raw.split('#', 1)[0]!.trim().replace(/:?@.*$/, '').trim();
    if (!line) continue;
    const name = normalizeDomain(line.replace(/^(domain|full):/, ''));
    if (!name) { skipped++; continue; }
    const set = line.startsWith('full:') ? full : suffix;
    set.add(name.replace(/^\./, ''));
  }
  return {
    count: suffix.size + full.size, skipped,
    match(host: string) {
      let h = host.toLowerCase().replace(/\.$/, '');
      if (net.isIP(h)) return false;
      if (full.has(h)) return true;
      while (!suffix.has(h)) {
        const dot = h.indexOf('.');
        if (dot < 0) return false;
        h = h.slice(dot + 1);
      }
      return true;
    },
  };
}

function ranges(lines: string[]) {
  type Range = { start: bigint; end: bigint };
  const v4: Range[] = [], v6: Range[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const c = /^[\da-fA-F:.]+\/\d+$/.test(line) && parseCidr(line);
    if (!c) throw new Error('国内 IP 规则含非法 CIDR');
    const all = c.v6 ? (1n << 128n) - 1n : 0xffffffffn;
    (c.v6 ? v6 : v4).push({ start: c.bits, end: c.bits | (all ^ c.mask) });
  }
  for (const list of [v4, v6]) {
    list.sort((a, b) => Number(a.start - b.start));
    // 保存前缀最大终点，嵌套网段也能二分。
    let end = 0n;
    for (const range of list) {
      if (range.end > end) end = range.end;
      else range.end = end;
    }
  }
  return {
    count: v4.length + v6.length, skipped: 0,
    match(host: string) {
      const h = host.replace(/^\[|\]$/g, '');
      const ip = net.isIP(h) && parseCidr(h);
      if (!ip) return false;
      const list = ip.v6 ? v6 : v4;
      let lo = 0, hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid]!.start <= ip.bits) lo = mid + 1;
        else hi = mid;
      }
      return lo > 0 && list[lo - 1]!.end >= ip.bits;
    },
  };
}

export function parseRules(id: Id, text: string) {
  const lines = text.split('\n');
  const index = id === 'cnIp' ? ranges(lines) : domains(lines);
  if (index.count < (id === 'cnDomains' ? 10000 : 1000)) throw new Error(files[id] + ' 规则条数不足');
  return index;
}

async function download(fetch: FetchFn, url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { 'User-Agent': 'rules-updater' } });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error('下载失败 HTTP ' + res.status);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error('规则文件过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function fetchSets(fetch: FetchFn, enabled: Id[]) {
  // 规则集使用日期标签，不能沿用浏览器安装器的 semver 校验。
  const release = enabled.some(id => id !== 'cnIp')
    ? JSON.parse((await download(fetch, 'https://api.github.com/repos/' + repo + '/releases/latest')).toString())
    : null;
  const result = [];
  for (const id of enabled) {
    let url = 'https://raw.githubusercontent.com/Loyalsoldier/geoip/release/text/cn.txt';
    let version = new Date().toISOString();
    let digest: string | undefined;
    if (id !== 'cnIp') {
      const tag = release?.tag_name;
      const asset = release?.assets?.find((a: { name: string }) => a.name === files[id]);
      if (typeof tag !== 'string' || !/^[\w.-]+$/.test(tag) || !/^sha256:[a-f0-9]{64}$/i.test(asset?.digest)) {
        throw new Error(files[id] + ' 缺少有效版本或 SHA256');
      }
      version = tag;
      url = 'https://github.com/' + repo + '/releases/download/' + tag + '/' + files[id];
      digest = asset.digest.toLowerCase();
    }
    const data = await download(fetch, url);
    if (digest && 'sha256:' + createHash('sha256').update(data).digest('hex') !== digest) throw new Error(files[id] + ' SHA256 校验失败');
    result.push({ id, version, data, index: parseRules(id, data.toString()) });
  }
  return result;
}

export interface RulesDeps {
  settings: () => Settings;
  gatewayPort: () => number | null;
  onChange: () => void;
  dir?: string;
  fetch?: FetchFn;
  readSystemProxy?: () => Promise<string | null>;
}

type Meta = Pick<ProxyRulesView, 'lastCheckAt' | 'lastError' | 'via'> & {
  sets: Partial<Record<Id, Omit<Row, 'id' | 'enabled'>>>;
};

export class RulesManager {
  private readonly dir: string;
  private meta: Meta = { lastCheckAt: null, sets: {} };
  private indexes: Partial<Record<Id, ReturnType<typeof parseRules>>> = {};
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private requested = new Set<Id>();

  constructor(private readonly deps: RulesDeps) {
    this.dir = deps.dir ?? path.join(proxyDir(), 'rules');
  }

  load() {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(this.dir, 'meta.json'), 'utf8'));
      if (meta?.sets && typeof meta.sets === 'object') this.meta = meta;
    } catch { /* 首次启动或元数据损坏时仍尝试加载本地规则 */ }
    for (const id of ids) {
      try {
        this.indexes[id] = parseRules(id, fs.readFileSync(path.join(this.dir, files[id]), 'utf8'));
      } catch {
        delete this.indexes[id];
        delete this.meta.sets[id];
      }
    }
  }

  match(id: Id, host: string) {
    return this.deps.settings()[id] && !!this.indexes[id]?.match(host);
  }

  view(): ProxyRulesView {
    const settings = this.deps.settings();
    const sets = ids.map(id => ({
      id, enabled: settings[id], count: this.indexes[id]?.count ?? 0, skipped: this.indexes[id]?.skipped ?? 0,
      version: this.meta.sets[id]?.version ?? null, updatedAt: this.meta.sets[id]?.updatedAt ?? null,
    }));
    return { ...this.meta, sets, autoUpdate: settings.autoUpdate, updating: !!this.pending };
  }

  startTimers() {
    this.refreshDue();
    this.timer = setInterval(() => this.refreshDue(), 30 * 60_000).unref();
  }

  stop() {
    clearInterval(this.timer);
    this.requested.clear();
  }

  refreshDue(before?: Settings) {
    const current = this.deps.settings();
    for (const id of ids) {
      if (!current[id]) this.requested.delete(id);
      else if (before && !before[id]) this.requested.add(id);
    }
    const due = current.autoUpdate && ids.some(id => current[id] && Date.now() - (this.meta.sets[id]?.updatedAt ?? 0) >= day);
    if (this.pending || (!this.requested.size && !due)) return;
    if (this.deps.fetch || this.deps.gatewayPort()) void this.update({ manual: false }).catch(() => {});
  }

  update({ manual }: { manual: boolean }): Promise<void> {
    this.pending ??= this.run(manual).finally(() => {
      this.pending = undefined;
      if (this.requested.size) this.refreshDue();
    });
    return this.pending;
  }

  private write(name: string, data: Buffer | string) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, name);
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  private async run(manual: boolean) {
    const enabled = ids.filter(id => this.deps.settings()[id]);
    this.requested.clear();
    if (!enabled.length) return;
    this.meta.lastCheckAt = Date.now();
    let changed = false;
    try {
      const { value, via } = this.deps.fetch
        ? { value: await fetchSets(this.deps.fetch, enabled), via: '测试' }
        : await withBootstrap({
          gatewayPort: this.deps.gatewayPort(), gatewayOnly: !manual, readSystemProxy: this.deps.readSystemProxy,
          upstreamOnly: true,
        }, fetch => fetchSets(fetch, enabled));
      for (const { id, data, version, index } of value) {
        this.write(files[id], data);
        this.indexes[id] = index;
        changed = true;
        this.meta.sets[id] = { version, updatedAt: Date.now(), count: index.count, skipped: index.skipped };
      }
      this.meta.via = via;
      delete this.meta.lastError;
    } catch (e) {
      this.meta.lastError = (e as Error).message;
      throw e;
    } finally {
      if (changed) this.deps.onChange();
      this.write('meta.json', JSON.stringify(this.meta, null, 2));
    }
  }
}
