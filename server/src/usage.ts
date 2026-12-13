import { parseCodexRateLimits } from './accounts/codex-status.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { agyAccountEnv } from './accounts/agy-env.js';
import { parseQuota } from './accounts/agy-status.js';
import { resolveAgy } from './delegate/agy.js';
// 订阅额度：起一个不发消息的 claude 进程，发 control_request get_usage 取额度（不调用模型、不写会话记录）。
// 只下发 limits 里的百分比 / 重置时间 / 模型名，不含账号、花费、使用习惯等其它字段。
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import type { UsageInfo, UsageLimit, UsageSeverity } from '@cosyee/shared';
import { LineSplitter } from './transcript.js';
import { claudeEnv, resolveClaude, spawnSpec, watchProxyChild } from './claude/bin.js';
import { proxyEnvValues } from './proxy/env.js';
import { getProxyRuntime } from './proxy/runtime.js';
import { isObj, toEpochMs, utilizationToPercent } from './ledger/collect/common.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TTL_OK = 60_000;
const TTL_FAIL = 30_000;
const TIMEOUT = 25_000;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pct = (v: unknown): number => Math.max(0, Math.min(100, Math.round(num(v) ?? 0)));
const time = (v: unknown): number | null => {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
};
const severity = (v: unknown, p: number): UsageSeverity =>
  v === 'critical' || v === 'warning' || v === 'normal' ? v : p >= 100 ? 'critical' : p >= 80 ? 'warning' : 'normal';

/** get_usage 的 response → UsageInfo；没有额度信息返回 null。 */
export function parseUsage(r: Json | null | undefined, at = Date.now()): UsageInfo | null {
  const rl = r?.rate_limits;
  if (!rl || typeof rl !== 'object' || r?.rate_limits_available === false) return null;
  const limits: UsageLimit[] = [];
  const raw: Json[] = Array.isArray(rl.limits) ? rl.limits : [];
  if (raw.length) {
    const shares: Json[] = Array.isArray(rl.weekly_scoped_shares) ? rl.weekly_scoped_shares : [];
    const scopedName = (l: Json) => {
      const m = l?.scope?.model;
      return typeof m?.display_name === 'string' ? m.display_name : typeof m?.id === 'string' ? m.id : null;
    };
    raw.forEach((l, i) => {
      const p = pct(l?.percent);
      const base = { percent: p, severity: severity(l?.severity, p), resetsAt: time(l?.resets_at) };
      if (l?.kind === 'session') limits.push({ kind: 'session', ...base });
      else if (l?.kind === 'weekly_all') {
        const segs = shares
          .map((s) => ({ model: scopedName(raw[s?.limit_index]), percent: pct(s?.used_percent_of_weekly) }))
          .filter((s): s is { model: string; percent: number } => !!s.model && s.percent > 0);
        limits.push({ kind: 'weekly', ...base, shares: segs });
      } else if (l?.kind === 'weekly_scoped') {
        const model = scopedName(l);
        if (!model) return;
        const share = shares.find((s) => s?.limit_index === i);
        limits.push({ kind: 'scoped', ...base, model, allowance: num(share?.allowance_percent_of_weekly) });
      }
    });
  } else {
    // 旧版 CLI 没有 limits，退回 five_hour / seven_day
    const w = (k: string, kind: 'session' | 'weekly') => {
      const o = rl[k];
      if (!o || typeof o !== 'object') return;
      const p = pct(o.utilization);
      limits.push({ kind, percent: p, severity: severity(null, p), resetsAt: time(o.resets_at) });
    };
    w('five_hour', 'session');
    w('seven_day', 'weekly');
  }
  return limits.length ? { limits, at } : null;
}

/** dir：账号的配置目录（null = 默认账号，不传 = 当前账号） */
export function fetchUsage(dir?: string | null): Promise<UsageInfo | null> {
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
    const proxy = proxyEnvValues(getProxyRuntime());
    if (proxy) args.push('--settings', JSON.stringify({ env: proxy }));
    const spec = spawnSpec(resolveClaude(), args);
    let done = false;
    const finish = (v: UsageInfo | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { proc.stdin?.end(); } catch { /* ignore */ }
      setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, 2000).unref();
      resolve(v);
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(spec.command, spec.args, {
        cwd: os.homedir(),
        env: claudeEnv(dir),
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
      });
    } catch {
      resolve(null);
      return;
    }
    watchProxyChild(proc);
    const timer = setTimeout(() => finish(null), TIMEOUT);
    const splitter = new LineSplitter();
    proc.stdout!.on('data', (d: Buffer) => {
      for (const line of splitter.push(d)) {
        let m: Json;
        try { m = JSON.parse(line); } catch { continue; }
        if (m?.type !== 'control_response' || m.response?.request_id !== 'usage') continue;
        finish(m.response.subtype === 'success' ? parseUsage(m.response.response) : null);
      }
    });
    proc.stdin!.on('error', () => { /* 进程已退出 */ });
    proc.on('error', () => finish(null));
    proc.on('close', () => finish(null));
    proc.stdin!.write(JSON.stringify({ type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage' } }) + '\n');
  });
}

export class UsageProvider {
  private cached: { at: number; ttl: number; value: UsageInfo | null } | null = null;
  private pending: Promise<UsageInfo | null> | null = null;
  /** 最近一次真正的 get_usage 成功时间（事件合并不会更新它） */
  private fetchedAt = 0;
  /** 切换账号时递增：旧账号还在路上的结果直接丢弃，不进缓存 */
  private gen = 0;

  constructor(
    private readonly fetcher: () => Promise<UsageInfo | null> = fetchUsage,
    private readonly now: () => number = Date.now,
  ) {}

  /** 读取当前内存缓存（不触发远端拉取）；无缓存返回 null */
  peek(): UsageInfo | null {
    return this.cached?.value ?? null;
  }

  /** 切换账号后调用：清掉缓存与在途请求 */
  reset(): void {
    this.gen++;
    this.cached = null;
    this.pending = null;
    this.fetchedAt = 0;
  }

  /** 将 CLI 推送的 rate_limit_event 合并到内存缓存（覆盖 session / weekly，保留 weekly.shares 与 scoped）；不改 fetchedAt / pending */
  mergeEvent(ev: unknown, at = this.now()): void {
    if (!isObj(ev) || ev.type !== 'rate_limit_event') return;
    const info = ev.rate_limit_info;
    if (!isObj(info)) return;

    const toLimit = (kind: 'session' | 'weekly', raw: Record<string, unknown>): UsageLimit | null => {
      const percent = utilizationToPercent(raw.utilization);
      if (percent === null) return null;
      const status = raw.status;
      const sev: UsageSeverity =
        status === 'rejected' ? 'critical' : status === 'allowed_warning' ? 'warning' : severity(null, percent);
      return { kind, percent, severity: sev, resetsAt: toEpochMs(raw.resetsAt ?? raw.resets_at) };
    };

    const incoming: UsageLimit[] = [];
    const unified = info.unifiedWindows;
    if (isObj(unified)) {
      const map: ReadonlyArray<readonly [string, 'session' | 'weekly']> = [
        ['five_hour', 'session'],
        ['seven_day', 'weekly'],
      ];
      for (const [key, kind] of map) {
        const w = unified[key];
        if (!isObj(w)) continue;
        const lim = toLimit(kind, w);
        if (lim) incoming.push(lim);
      }
    }

    if (!incoming.length) {
      const rawType = info.rateLimitType ?? info.rate_limit_type;
      const kind = rawType === 'five_hour' ? 'session' : rawType === 'seven_day' ? 'weekly' : null;
      if (kind) {
        const lim = toLimit(kind, info);
        if (lim) incoming.push(lim);
      }
    }

    if (!incoming.length) return;

    const prev = this.cached?.value;
    let limits: UsageLimit[];
    if (prev) {
      limits = [...prev.limits];
      for (const lim of incoming) {
        const idx = limits.findIndex((x) => x.kind === lim.kind);
        if (idx >= 0) {
          const existing = limits[idx]!;
          limits[idx] = lim.kind === 'weekly' && existing.shares !== undefined
            ? { ...lim, shares: existing.shares }
            : lim;
        } else {
          limits.push(lim);
        }
      }
    } else {
      limits = incoming;
    }

    this.cached = { at, ttl: TTL_OK, value: { limits, at } };
  }

  /** 轮末补全按模型每周额度：距上次真正的 get_usage 不足 minGapMs 时直接返回缓存 */
  afterTurn(minGapMs = 180_000): Promise<UsageInfo | null> {
    if (this.fetchedAt > 0 && this.now() - this.fetchedAt < minGapMs) {
      return Promise.resolve(this.cached?.value ?? null);
    }
    return this.startFetch();
  }

  /** 等待后台刷新完成（测试用） */
  async waitForRefresh(): Promise<void> {
    if (this.pending) await this.pending.catch(() => {});
  }

  private startFetch(): Promise<UsageInfo | null> {
    if (this.pending) return this.pending;
    const gen = this.gen;
    const p: Promise<UsageInfo | null> = this.fetcher()
      .catch(() => null)
      .then((value) => {
        if (gen !== this.gen) return null;
        const now = this.now();
        if (value) this.fetchedAt = now;
        // 失败时保留上一次的成功结果
        const keep = value ?? this.cached?.value ?? null;
        this.cached = { at: now, ttl: value ? TTL_OK : TTL_FAIL, value: keep };
        return keep;
      })
      .finally(() => {
        if (this.pending === p) this.pending = null;
      });
    this.pending = p;
    return p;
  }

  async get(refresh = false): Promise<UsageInfo | null> {
    if (refresh) return this.startFetch();
    const c = this.cached;
    if (c) {
      if (this.now() - c.at < c.ttl) return c.value;
      // 非手动强制刷新且有缓存：stale-while-revalidate，先返回缓存，后台异步刷新
      void this.startFetch();
      return c.value;
    }
    return this.startFetch();
  }
}

export function parseAgyUsage(raw: Json, at = Date.now()): UsageInfo | null {
  const groups = raw?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const quota = parseQuota({ response: { groups: groups.map(g => ({
    displayName: g?.name,
    buckets: Array.isArray(g?.buckets) ? g.buckets.map((b: Json) => ({
      bucketId: b.id, window: b.window, remainingFraction: b.remaining_fraction, resetTime: b.reset_time,
    })) : [],
  })) } }, at);
  if (!quota) return null;
  return { at, limits: quota.groups.flatMap(group => group.buckets.map(b => ({
    kind: /week|7d/i.test(b.window) ? 'weekly' as const : 'session' as const,
    model: group.name, percent: b.percent, resetsAt: b.resetsAt, severity: b.severity,
  }))) };
}

// usage 子命令不接受 ACP 的 --gemini-dir / --app-data-dir，隔离 HOME，只复制令牌。
export async function fetchAgyUsage(dir: string | null): Promise<UsageInfo | null> {
  const exe = resolveAgy();
  if (!exe || !dir) return null;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cosyee-agy-usage-'));
  const account = path.join(home, '.gemini', 'antigravity-cli');
  const token = 'antigravity-oauth-token';
  try {
    const source = path.join(dir, token);
    if (!(await fs.lstat(source)).isFile()) return null;
    await fs.mkdir(account, { recursive: true });
    await fs.copyFile(source, path.join(account, token));
    const { stdout } = await promisify(execFile)(exe, ['usage', '--json'], {
      cwd: home, timeout: TIMEOUT, windowsHide: true,
      env: { ...agyAccountEnv(dir), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home },
    });
    return parseAgyUsage(JSON.parse(stdout));
  } catch {
    return null;
  } finally {
    // Windows 的 agy 更新器可能短暂占用 update.lock，先移除凭据。
    await fs.rm(path.join(account, token), { force: true });
    await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

export function parseCodexUsage(raw: unknown, at = Date.now()): UsageInfo | null {
  const quota = parseCodexRateLimits(raw, at);
  if (!quota) return null;
  const limits: UsageInfo['limits'] = [];
  for (const group of quota.groups) {
    for (const window of [group.primary, group.secondary]) {
      if (!window) continue;
      const scoped = group.limitId !== 'codex';
      const percent = window.usedPercent;
      limits.push({ kind: scoped ? 'scoped' : window === group.primary ? 'session' : 'weekly',
        ...(scoped ? { model: group.limitName || group.limitId } : {}),
        percent, severity: severity(null, percent), resetsAt: window.resetsAt });
    }
  }
  return limits.length ? { limits, at } : null;
}
