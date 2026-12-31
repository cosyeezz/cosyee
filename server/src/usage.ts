// 订阅额度：起一个不发消息的 claude 进程，发 control_request get_usage 取额度（不调用模型、不写会话记录）。
// 只下发 limits 里的百分比 / 重置时间 / 模型名，不含账号、花费、使用习惯等其它字段。
import { spawn } from 'node:child_process';
import os from 'node:os';
import type { AccountRef, AgyQuota, EgressInfo, QuotaInfo, UsageInfo, UsageLimit } from '@cosyee/shared';
import { quotaAllowed, quotaRejected, quotaSeverity, sameQuotaCycle } from '@cosyee/shared';
import { isIsolatedDir } from './accounts/isolated.js';
import { vmEgress } from './engine/contract.js';
import { activeConfigDir } from './paths.js';
import { LineSplitter } from './engine/shared/jsonLines.js';
import { claudeEnv, resolveClaude } from './claude/bin.js';
import { killChild, spawnSpec, watchProxyChild } from './cli/process.js';
import { proxyEnvValues } from './proxy/env.js';
import { getProxyRuntime } from './proxy/runtime.js';
import { isObj, toEpochMs, utilizationToPercent } from './ledger/collect/common.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const TIMEOUT = 25_000;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pct = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.max(0, Math.min(100, Math.round(n)));
};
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
      const rejected = quotaRejected(l);
      const base = { percent: p, ...(rejected && { rejected }), severity: quotaSeverity(p, rejected ? 'rejected' : l?.severity ?? l?.status), resetsAt: time(l?.resets_at) };
      if (l?.kind === 'session') limits.push({ kind: 'session', ...base });
      else if (l?.kind === 'weekly_all') {
        const segs = shares
          .map((s) => ({ model: scopedName(raw[s?.limit_index]), percent: pct(s?.used_percent_of_weekly) }))
          .filter((s): s is { model: string; percent: number } => !!s.model && s.percent !== null && s.percent > 0);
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
      const rejected = quotaRejected(o);
      limits.push({ kind, percent: p, ...(rejected && { rejected }), severity: quotaSeverity(p, rejected ? 'rejected' : o.status), resetsAt: time(o.resets_at) });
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
    const p = pct(w.usedPercent);
    const resetsAt = typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null;
    const rejected = quotaRejected(w);
    const base = { percent: p, ...(rejected && { rejected }), severity: quotaSeverity(p, rejected ? 'rejected' : undefined), resetsAt };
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
    const percent = pct(w.usedPercent);
    if (cut < 1 || (percent === null && !quotaRejected(w))) continue;
    const name = w.id.slice(0, cut);
    const group = groups.get(name) ?? { name, buckets: [] };
    const rejected = quotaRejected(w);
    group.buckets.push({ window: w.id.slice(cut + 1), percent, ...(rejected && { rejected }),
      severity: quotaSeverity(percent, rejected ? 'rejected' : undefined), resetsAt: w.resetsAt ?? null });
    groups.set(name, group);
  }
  return quota && groups.size ? { groups: [...groups.values()], at: quota.asOf } : null;
}

export interface VmQuotaBridge {
  namespaceOf(ref: AccountRef): string | null | undefined;
  egressInfo(ref: AccountRef): EgressInfo;
  vmRunning(ref: AccountRef): Promise<boolean>;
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
    if (!(await bridge.vmRunning(ref)) || controller.signal.aborted) return null;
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
    const kill = () => killChild(proc);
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
  const target = info.rateLimitType ?? info.rate_limit_type;
  let appliedTarget = false;
  let changed = false;
  const apply = (type: unknown, raw: unknown) => {
    const kind = type === 'five_hour' ? 'session' : type === 'seven_day' ? 'weekly' : null;
    if (!kind || !isObj(raw)) return;
    const index = limits.findIndex(l => l.kind === kind);
    const old = limits[index];
    const top = type === target ? info : undefined;
    const reset = toEpochMs(raw.resetsAt ?? raw.resets_at ?? top?.resetsAt ?? top?.resets_at);
    const within = old?.resetsAt == null || reset === null || sameQuotaCycle(old.resetsAt, reset);
    if (!within && reset < old.resetsAt!) {
      if (top) appliedTarget = true;
      return;
    }
    const same = old && (old.resetsAt === null || old.resetsAt > at) && within;
    const resetsAt = reset ?? (same ? old.resetsAt : null);
    const reported = utilizationToPercent(raw.utilization ?? top?.utilization);
    const state = quotaRejected(raw) || quotaAllowed(raw) ? raw : top ?? (target == null && quotaRejected(info) ? info : raw);
    const denied = quotaRejected(state);
    const recovered = quotaAllowed(state);
    if (reported === null && !denied && reset === null && !(same && recovered)) return;
    const rejected = denied || (same && old.rejected && !recovered);
    const percent = reported ?? (same ? old.percent : null);
    const shares = kind === 'weekly' ? limits[index]?.shares : undefined;
    limits[index < 0 ? limits.length : index] = {
      kind, percent, ...(rejected && { rejected: true }), severity: quotaSeverity(percent, rejected ? 'rejected' : state.status), resetsAt,
      ...(shares && { shares }),
    };
    changed = true;
    if (top) appliedTarget = true;
  };
  if (isObj(info.unifiedWindows)) {
    apply('five_hour', info.unifiedWindows.five_hour);
    apply('seven_day', info.unifiedWindows.seven_day);
  }
  if (!appliedTarget) apply(target, info);
  return changed ? { limits, at } : null;
}
