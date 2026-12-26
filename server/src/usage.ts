import { parseCodexRateLimits } from './accounts/codex-status.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { agyAccountEnv } from './accounts/agy-env.js';
import { parseQuota } from './accounts/agy-status.js';
import { resolveAgy } from './delegate/agy.js';
// 订阅额度：起一个不发消息的 claude 进程，发 control_request get_usage 取额度（不调用模型、不写会话记录）。
// 只下发 limits 里的百分比 / 重置时间 / 模型名，不含账号、花费、使用习惯等其它字段。
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import type { AccountRef, AgyQuota, EgressInfo, QuotaInfo, UsageInfo, UsageLimit } from '@cosyee/shared';
import { classifyAgyWindow, quotaSeverity } from '@cosyee/shared';
import { isIsolatedDir } from './accounts/isolated.js';
import { vmEgress } from './engine/contract.js';
import { activeConfigDir } from './paths.js';
import { LineSplitter } from './transcript.js';
import { claudeEnv, resolveClaude } from './claude/bin.js';
import { spawnSpec, watchProxyChild } from './cli/process.js';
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
      const rejected = l?.status === 'rejected' || l?.severity === 'rejected';
      const base = { percent: p, ...(rejected && { rejected }), severity: quotaSeverity(p, rejected ? 'rejected' : l?.severity ?? l?.status), resetsAt: time(l?.resets_at) };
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
      limits.push({ kind, percent: p, severity: quotaSeverity(p), resetsAt: time(o.resets_at) });
    };
    w('five_hour', 'session');
    w('seven_day', 'weekly');
  }
  return limits.length ? { limits, at } : null;
}

/** 引擎层的 QuotaInfo（虚拟机里采集的窗口）→ 界面通用的 UsageInfo；无有效窗口返回 null。 */
export function quotaInfoToUsage(quota: QuotaInfo | null | undefined): UsageInfo | null {
  if (!quota || !Array.isArray(quota.windows) || !quota.windows.length) return null;
  const limits: UsageLimit[] = [];
  for (const w of quota.windows) {
    if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) continue;
    const p = pct(w.usedPercent);
    const resetsAt = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null;
    const base = { percent: p, severity: quotaSeverity(p), resetsAt };
    if (w.id === 'session' || w.id === 'five_hour') {
      limits.push({ kind: 'session', ...base });
    } else if (w.id === 'weekly_all' || w.id === 'seven_day') {
      limits.push({ kind: 'weekly', ...base });
    } else if (w.id.startsWith('weekly_scoped:') || w.id.startsWith('seven_day_')) {
      const model = w.label || w.id.replace(/^(?:weekly_scoped:|seven_day_)/, '');
      if (model) limits.push({ kind: 'scoped', ...base, model, allowance: null });
    }
  }
  return limits.length ? { limits, at: quota.asOf } : null;
}

/** 引擎层的 QuotaInfo → Antigravity 的分组额度；窗口编号固定是「组名.窗口」。没有有效窗口返回 null */
export function quotaInfoToAgy(quota: QuotaInfo | null): AgyQuota | null {
  const groups = new Map<string, AgyQuota['groups'][number]>();
  for (const w of quota?.windows ?? []) {
    const cut = w.id.lastIndexOf('.');
    if (cut < 1 || num(w.usedPercent) === null) continue;
    const name = w.id.slice(0, cut);
    const percent = pct(w.usedPercent);
    const group = groups.get(name) ?? { name, buckets: [] };
    group.buckets.push({ window: w.id.slice(cut + 1), percent, severity: quotaSeverity(percent), resetsAt: w.resetsAt ?? null });
    groups.set(name, group);
  }
  return quota && groups.size ? { groups: [...groups.values()], at: quota.asOf } : null;
}

export interface VmQuotaBridge {
  namespaceOf(ref: AccountRef): string | null | undefined;
  egressInfo(ref: AccountRef): EgressInfo;
  vmRunning(): Promise<boolean>;
  quota(ref: AccountRef, signal: AbortSignal): Promise<QuotaInfo | null>;
}

const VM_QUOTA_TIMEOUT_MS = 20_000;

/**
 * 独立账号的虚拟机额度查询：
 * - 没配置网络直接返回 null；
 * - 定时采集（manual=false）只在出口已是 ok 时走虚拟机，绝不为此拉起出口或启动虚拟机；
 * - 主动刷新（manual=true）允许拉起 idle 出口，但虚拟机未运行时仍返回 null。
 */
export async function fetchVmQuota(
  bridge: VmQuotaBridge | undefined,
  type: 'claude' | 'agy',
  accountId: string,
  manual: boolean,
  signal?: AbortSignal,
  timeoutMs = VM_QUOTA_TIMEOUT_MS,
): Promise<QuotaInfo | null> {
  if (!bridge || signal?.aborted) return null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  const cancelled = new Promise<null>(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
  const query = async () => {
    const ref: AccountRef = { machine: 'local', type, accountId };
    if (!bridge.namespaceOf(ref)) return null;
    const egress = bridge.egressInfo(ref);
    if (!vmEgress(egress)) return null;
    if (manual ? egress.state !== 'ok' && egress.state !== 'idle' : egress.state !== 'ok') return null;
    if (!(await bridge.vmRunning()) || controller.signal.aborted) return null;
    return bridge.quota(ref, controller.signal);
  };
  try {
    const result = await Promise.race([query(), cancelled]);
    return controller.signal.aborted ? null : result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function fetchIsolatedClaudeQuota(
  bridge: VmQuotaBridge | undefined,
  accountId: string,
  manual: boolean,
  signal?: AbortSignal,
): Promise<UsageInfo | null> {
  return quotaInfoToUsage(await fetchVmQuota(bridge, 'claude', accountId, manual, signal));
}

/** dir：账号的配置目录（null = 默认账号，不传 = 当前账号） */
export function fetchUsage(dir?: string | null, signal?: AbortSignal): Promise<UsageInfo | null> {
  if (signal?.aborted) return Promise.resolve(null);
  if (isIsolatedDir(dir === undefined ? activeConfigDir() : dir, 'claude')) return Promise.resolve(null);
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
    const proxy = proxyEnvValues(getProxyRuntime());
    if (proxy) args.push('--settings', JSON.stringify({ env: proxy }));
    const spec = spawnSpec(resolveClaude(), args);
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
    // 收到响应或发出终止信号都不代表 CLI 已退出。持有方只能在 close 后释放账号目录。
    let result: UsageInfo | null | undefined;
    let force: NodeJS.Timeout | undefined;
    const kill = () => { try { proc.kill('SIGKILL'); } catch { /* 仍等实际退出 */ } };
    const finish = (value: UsageInfo | null) => {
      if (result !== undefined) return;
      result = value;
      clearTimeout(timer);
      force = setTimeout(kill, 2000).unref();
      try { proc.stdin?.end(); } catch { /* 已退出 */ }
    };
    const abort = () => { finish(null); kill(); };
    const timer = setTimeout(abort, TIMEOUT);
    proc.once('close', () => {
      clearTimeout(timer);
      clearTimeout(force);
      signal?.removeEventListener('abort', abort);
      resolve(signal?.aborted ? null : result ?? null);
    });
    proc.on('error', () => finish(null));
    watchProxyChild(proc);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    const splitter = new LineSplitter();
    proc.stdout!.on('data', (d: Buffer) => {
      if (result !== undefined) return;
      for (const line of splitter.push(d)) {
        let m: Json;
        try { m = JSON.parse(line); } catch { continue; }
        if (m?.type !== 'control_response' || m.response?.request_id !== 'usage') continue;
        finish(m.response.subtype === 'success' ? parseUsage(m.response.response) : null);
      }
    });
    proc.stdin!.on('error', () => { /* 进程已退出 */ });
    try {
      proc.stdin!.write(JSON.stringify({ type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage' } }) + '\n');
    } catch { abort(); }
  });
}

export function mergeClaudeEvent(prev: UsageInfo | null | undefined, ev: unknown, at: number): UsageInfo | null {
  if (!Number.isSafeInteger(at) || at < 0 || (prev && at <= prev.at)) return null;
  if (!isObj(ev) || ev.type !== 'rate_limit_event' || !isObj(ev.rate_limit_info)) return null;
  const info = ev.rate_limit_info;
  const limits = prev?.limits.slice() ?? [];
  let changed = false;
  const apply = (type: unknown, raw: unknown) => {
    const kind = type === 'five_hour' ? 'session' : type === 'seven_day' ? 'weekly' : null;
    if (!kind || !isObj(raw)) return;
    const percent = utilizationToPercent(raw.utilization);
    if (percent === null) return;
    const index = limits.findIndex(l => l.kind === kind);
    const shares = kind === 'weekly' ? limits[index]?.shares : undefined;
    limits[index < 0 ? limits.length : index] = {
      kind, percent, ...(raw.status === 'rejected' && { rejected: true }), severity: quotaSeverity(percent, raw.status), resetsAt: toEpochMs(raw.resetsAt ?? raw.resets_at),
      ...(shares && { shares }),
    };
    changed = true;
  };
  if (isObj(info.unifiedWindows)) {
    apply('five_hour', info.unifiedWindows.five_hour);
    apply('seven_day', info.unifiedWindows.seven_day);
  }
  if (!changed) apply(info.rateLimitType ?? info.rate_limit_type, info);
  return changed ? { limits, at } : null;
}

export class UsageProvider {
  /** at 用于计算缓存期限和失败退避，只有 value.at 表示有效样本的采集时间。 */
  private cached: { at: number; ttl: number; value: UsageInfo | null } | null = null;
  private pending: Promise<UsageInfo | null> | null = null;
  /** 最近一次真正的 get_usage 成功时间（事件合并不会更新它） */
  private fetchedAt = 0;
  /** 切换账号时递增：旧账号还在路上的结果直接丢弃，不进缓存 */
  private gen = 0;
  /** 本实例固定对应一个账号，缓存只归属上次核实的账号代次。 */
  private generation?: number;

  constructor(
    private readonly fetcher: (() => Promise<UsageInfo | null>) | {
      fetchWithInvalidation(invalidate: () => void): Promise<UsageInfo | null>;
    } = fetchUsage,
    private readonly now: () => number = Date.now,
    private readonly generationOf?: () => number | undefined,
  ) {}

  private checkedGeneration(): number | undefined {
    if (!this.generationOf) return this.gen;
    let current: number | undefined;
    try { current = this.generationOf(); } catch { /* 无法核实身份 */ }
    if (current === undefined || !Number.isSafeInteger(current) || current < 1) {
      // 暂时失去证据时隐藏原值。即使同代身份恢复，跨过失效期的请求也不能再提交。
      if (this.pending) {
        this.gen++;
        this.pending = null;
      }
      return;
    }
    if (this.generation !== undefined && current !== this.generation) this.reset();
    this.generation = current;
    return current;
  }

  /** 读取当前内存缓存（不触发远端拉取）；无缓存返回 null */
  peek(): UsageInfo | null {
    if (this.checkedGeneration() === undefined) return null;
    return this.cached?.value ?? null;
  }

  /** 切换账号后调用：清掉缓存与在途请求 */
  reset(): void {
    this.gen++;
    this.generation = undefined;
    this.cached = null;
    this.pending = null;
    this.fetchedAt = 0;
  }

  /** 将 CLI 推送的 rate_limit_event 合并到内存缓存（覆盖 session / weekly，保留 weekly.shares 与 scoped）；不改 fetchedAt / pending */
  mergeEvent(ev: unknown, at = this.now()): void {
    if (this.checkedGeneration() === undefined) return;
    const value = mergeClaudeEvent(this.cached?.value, ev, at);
    if (value) this.cached = { at, ttl: TTL_OK, value };
  }

  /** 轮末补全按模型每周额度：距上次真正的 get_usage 不足 minGapMs 时直接返回缓存 */
  afterTurn(minGapMs = 180_000): Promise<UsageInfo | null> {
    const generation = this.checkedGeneration();
    if (generation === undefined) return Promise.resolve(null);
    if (this.fetchedAt > 0 && this.now() - this.fetchedAt < minGapMs) {
      return Promise.resolve(this.cached?.value ?? null);
    }
    return this.startFetch(generation);
  }

  /** 等待后台刷新完成（测试用） */
  async waitForRefresh(): Promise<void> {
    if (this.pending) await this.pending.catch(() => {});
  }

  /** 调用方同步核实一次，等待结束后再核实，失效结果不能当作普通失败续期。 */
  private startFetch(generation: number): Promise<UsageInfo | null> {
    if (this.pending) return this.pending;
    const gen = this.gen;
    const valueAtStart = this.cached?.value ?? null;
    let settled = false;
    const invalidate = () => {
      if (!settled && this.gen === gen) this.reset();
    };
    let request: Promise<UsageInfo | null>;
    try {
      request = typeof this.fetcher === 'function'
        ? this.fetcher()
        : this.fetcher.fetchWithInvalidation(invalidate);
    } catch {
      settled = true;
      request = Promise.resolve(null);
    }
    const finish = (value: UsageInfo | null) => {
      settled = true;
      if (gen !== this.gen || this.checkedGeneration() !== generation) return null;
      const now = this.now();
      // mergeEvent 会替换值对象。同刻样本只可覆盖发起请求时已有的值，不能覆盖等待中收到的事件。
      const previous = this.cached?.value ?? null;
      const accepted = value && Number.isFinite(value.at) && (!previous || value.at > previous.at
        || (value.at === previous.at && previous === valueAtStart));
      if (accepted) this.fetchedAt = now;
      const keep = accepted ? value : previous;
      this.cached = { at: now, ttl: value ? TTL_OK : TTL_FAIL, value: keep };
      return keep;
    };
    const p = request.then(finish, () => finish(null)).finally(() => {
      if (this.pending === p) this.pending = null;
    });
    // 来源可能在发起请求时同步报告失效，不能重新挂回已作废的请求。
    if (this.gen === gen) this.pending = p;
    return p;
  }

  async get(refresh = false): Promise<UsageInfo | null> {
    const generation = this.checkedGeneration();
    if (generation === undefined) return null;
    if (refresh) return this.startFetch(generation);
    const c = this.cached;
    if (c) {
      if (this.now() - c.at < c.ttl) return c.value;
      // 非手动强制刷新且有缓存：stale-while-revalidate，先返回缓存，后台异步刷新
      const gen = this.gen;
      void this.startFetch(generation);
      return this.gen === gen ? c.value : null;
    }
    return this.startFetch(generation);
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
  return agyQuotaToUsage(quota);
}

export function agyQuotaToUsage(quota: AgyQuota): UsageInfo {
  return { at: quota.at, limits: quota.groups.flatMap(group => group.buckets.map(b => ({
    kind: classifyAgyWindow(b.window).kind === 'weekly' ? 'weekly' as const : 'session' as const,
    model: group.name, percent: b.percent, resetsAt: b.resetsAt, severity: quotaSeverity(b.percent, b.severity),
  }))) };
}

// usage 子命令不接受 ACP 的 --gemini-dir / --app-data-dir，隔离 HOME，只复制令牌。
export async function fetchAgyUsage(dir: string | null, signal?: AbortSignal): Promise<UsageInfo | null> {
  if (signal?.aborted || isIsolatedDir(dir, 'agy')) return null;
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
    if (signal?.aborted) return null;
    // execFile 的 error 回调可能早于 close；发出取消后仍须等进程退出才能清理临时凭据。
    const stdout = await new Promise<string | null>(resolve => {
      let output: string | null = null;
      const child = execFile(exe, ['usage', '--json'], {
        cwd: home, timeout: TIMEOUT, killSignal: 'SIGKILL', windowsHide: true,
        env: { ...agyAccountEnv(dir), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home },
      }, (error, text) => { if (!error) output = text; });
      const cancel = () => { try { child.kill('SIGKILL'); } catch { /* 仍等 close */ } };
      child.once('close', () => {
        signal?.removeEventListener('abort', cancel);
        resolve(signal?.aborted ? null : output);
      });
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    });
    return stdout ? parseAgyUsage(JSON.parse(stdout)) : null;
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
        percent, severity: quotaSeverity(percent), resetsAt: window.resetsAt });
    }
  }
  return limits.length ? { limits, at } : null;
}
