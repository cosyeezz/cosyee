// 账号可用性：把一个账号的额度窗口（5h / 本周 / 模型专属）归成「能不能用」的结论，供切换框 / 交接框的账号行使用。
// 任一窗口用尽即「已用尽」（例：5h 剩 100% 但本周用完，照样不能用），恢复时间取用尽窗口里最晚重置的那个。
import { dropExpiredQuotaWindows, type UsageInfo } from '@cosyee/shared';
import { claudeWindows, knownWindow, quotaDecision, type QuotaWindow } from '../sidebar/AccountQuota';
import { resetShort } from '../usage/format';

/** ok 可用；low 可用但瓶颈窗口剩余不足 LOW_REMAIN；out 有窗口用尽；unknown 无额度信息；loading 还在读；disabled 不可选（未登录等） */
export type AvailState = 'ok' | 'low' | 'out' | 'unknown' | 'loading' | 'disabled';

export const LOW_REMAIN = 20;

export interface AvailWindow {
  key: string;
  /** 5h / 本周 / 模型名 */
  label: string;
  /** 剩余百分比 0–100 */
  remain: number;
  severity?: QuotaWindow['severity'];
  rejected?: boolean;
  resetsAt: number | null;
}

export interface AccountAvail {
  state: AvailState;
  reason?: ReturnType<typeof quotaDecision>['reason'];
  /** 瓶颈窗口（剩余最少）的剩余百分比；缺少任一有效窗口的百分比为 null */
  remain: number | null;
  windows: AvailWindow[];
  /** state=out 时恢复可用的时间（用尽窗口里最晚的重置时间）；不知道为 null */
  until: number | null;
  /** 剩余最少的窗口 */
  bottleneck: AvailWindow | null;
}

/** Claude 给 UsageInfo；Agy / Codex 等其它引擎先用 AccountQuota 的 agyWindows / codexWindows 转成统一窗口 */
export type AvailQuota = UsageInfo | QuotaWindow[];

export interface AvailInput {
  /** undefined = 还在读；null = 没有额度信息 */
  quota?: AvailQuota | null;
  disabled?: boolean;
}

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/** 统一成还没到重置时间的窗口（已过重置时间的窗口数据已失效，那个窗口已经恢复，不计入） */
export function liveWindows(q: AvailQuota, now = Date.now()) {
  return dropExpiredQuotaWindows(Array.isArray(q) ? q : claudeWindows(q), now);
}

export function accountAvail(a: AvailInput, now = Date.now()): AccountAvail {
  const none = { remain: null, windows: [], until: null, bottleneck: null };
  if (a.disabled) return { state: 'disabled', ...none };
  if (a.quota === undefined) return { state: 'loading', ...none };
  if (a.quota === null) return { state: 'unknown', ...none };
  const live = liveWindows(a.quota, now);
  const { reason, until, lowest } = quotaDecision(live);
  if (!lowest && !reason) return { state: 'unknown', ...none };
  const windows: AvailWindow[] = [];
  let bottleneck: AvailWindow | null = null;
  for (const w of live) {
    if (!knownWindow(w)) continue;
    const win = { key: w.key, label: w.label, remain: clamp(100 - w.percent),
      severity: w.severity, rejected: w.rejected, resetsAt: w.resetsAt };
    windows.push(win);
    if (w === lowest) bottleneck = win;
  }
  const remain = bottleneck?.remain ?? null;
  if (reason) return { state: 'out', reason, remain, windows, until, bottleneck };
  return { state: remain !== null && remain < LOW_REMAIN ? 'low' : 'ok', remain, windows, until, bottleneck };
}

/** 「周三 23:00 恢复」「2小时14分后恢复」 */
export function recoverText(at: number | null, now = Date.now()): string {
  if (at == null) return '';
  return resetShort(at, now).replace(/重置$/, '恢复');
}

/** 账号行右侧的状态文字 */
export function availText(v: AccountAvail, note?: string, now = Date.now()): string {
  switch (v.state) {
    case 'disabled': return note ?? '不可用';
    case 'loading': return '读取额度…';
    case 'unknown': return '无额度信息';
    case 'out': {
      const r = recoverText(v.until, now);
      const reason = v.reason ?? '已用尽';
      return r ? `${reason} · ${r}` : reason;
    }
    case 'low': return `偏低 · 余 ${v.remain}%`;
    default: return `可用 · 余 ${v.remain}%`;
  }
}

/**
 * 推荐切过去的账号：不是当前账号、能用（ok / low）、瓶颈窗口剩余最多的那个；
 * 剩余相同取列表里靠前的。没有能用的返回 null。
 */
export function recommendAccount(
  targets: readonly (AvailInput & { id: string; current?: boolean })[],
  currentId: string | null | undefined,
  now = Date.now(),
): string | null {
  let best: { id: string; remain: number } | null = null;
  for (const t of targets) {
    if (t.current || t.id === currentId) continue;
    const v = accountAvail(t, now);
    if (v.state !== 'ok' && v.state !== 'low') continue;
    if (!best || v.remain! > best.remain) best = { id: t.id, remain: v.remain! };
  }
  return best?.id ?? null;
}
