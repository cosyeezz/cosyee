import type { AccountRow, ManagedAccountView, ResetProbeStatus } from '@cosyee/shared';
import { hasQuotaData, quotaIssue } from '../sidebar/quotaBoardData';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { loginExpiry, subscriptionEstimate } from '../usage/format';
import { KIND_UI } from './kindUi';

export function accountFacts(a: ManagedAccountView, row?: AccountRow) {
  const guest = a.place === 'vm';
  // 接口账号旧界面在编辑表单里改备注名，新表单不带备注名，所以这里也给改名入口。
  const ui = KIND_UI[a.kind];
  const canRename = !row?.isDefault || ui.renameDefault;
  const canTest = a.loggedIn && !(ui.blockExpiredTest && row?.login?.expiresAt != null && row.login.expiresAt <= Date.now());
  const quota = a.capabilities.supportsQuota && hasQuotaData(a.kind, {
    authMode: row && 'authMode' in row ? row.authMode : undefined,
    baseUrl: row && 'origin' in row ? row.origin : null,
    kiro: guest ? { vm: true } : undefined,
  });
  const actions = a.capabilities.actions.filter(action => {
    if (action.places && (!a.place || !action.places.includes(a.place))) return false;
    switch (action.name) {
      case 'reset-probe': case 'reset-probe-enabled':
        return canTest && (ui.resetProbe === 'any' || (ui.resetProbe === 'hostOnly' && !guest)
          || (ui.resetProbe === 'chatgpt' && row && 'authMode' in row && row.authMode === 'chatgpt'));
      case 'manage-models': case 'models-view':
        return row && 'authType' in row && row.authType === 'custom' && !a.disabled;
      case 'model-map': return !(guest && ui.hostOnlyModelMap);
      case 'service-status': case 'service-start': case 'service-stop': return !guest;
      case 'create-main': return a.loggedIn && !a.disabled;
      default: return true;
    }
  });
  return { quota, actions, canRename, canTest };
}

export function probeText(probe?: ResetProbeStatus) {
  if (!probe) return;
  const { lastTest: test, lastRun: run, state, checks, nextAt } = probe;
  const window = probe.window === 'weekly' ? '周窗口' : '5h 窗口';
  if (state === 'warn') {
    // 旧轮次可能残留，只有同轮且检查次数完整时才推断原因。
    if (run?.ok === false && test && Number.isFinite(test.at) && Number.isFinite(run.at)) {
      if (!test.ok && (test.at > run.at || (test.at === run.at && !checks))) return '探测失败：测试请求未成功';
      if (test.ok && test.at < run.at && checks === 3 && run.window === probe.window) return `${window}未固定：连续 3 次检测重置时间未固定`;
    }
    return '探测告警';
  }
  if (state === 'sending') return '测试中…';
  const result = test?.ok ? `连通 · ${(test.ms / 1000).toFixed(1)}s${test.model ? ` · ${test.model}` : ''} · ${formatAbsoluteTime(test.at)}` : '';
  if (state === 'checking') return `${test && (!run || test.at > run.at) && result ? `${result} · ` : ''}检测${window} ${checks ?? 0}/3`;
  if (run?.ok) return `${result ? `${result} · ` : ''}${run.window === 'weekly' ? '周窗口' : '5h 窗口'}已固定${run.resetsAt ? ` · 重置 ${formatAbsoluteTime(run.resetsAt)}` : ''} · 探测于 ${formatAbsoluteTime(run.at)}`;
  if (run || test?.ok === false) return '探测失败';
  if (nextAt && probe.enabled) return `下次探测 ${formatAbsoluteTime(nextAt)}`;
}

export function AccountHistory({ row, quota, probe }: { row: AccountRow; quota: boolean; probe?: ResetProbeStatus }) {
  const expiry = loginExpiry(row.login.expiresAt);
  const estimate = 'subscribedAt' in row && row.plan && row.login.status === 'loggedIn' && !row.api && !row.kiro && subscriptionEstimate(row.subscribedAt);
  const issue = quotaIssue(row.quota);
  const status = probeText(probe);
  return <div className="cz-am-detail__meta">
    {estimate && <span title={estimate.title}>{estimate.text}</span>}
    {expiry && <span className={`is-${expiry.tone}`}>{expiry.text}</span>}
    {row.login.lastLoginAt != null && <span><span>上次登录</span> <time>{formatAbsoluteTime(row.login.lastLoginAt)}</time></span>}
    {row.login.checkedAt != null && <span><span>登录检查</span> <time>{formatAbsoluteTime(row.login.checkedAt)}</time></span>}
    {'kiro' in row && row.kiro?.kirocliReason && <span>{row.kiro.kirocliReason}</span>}
    {quota && <>
      {issue && <span>{issue}</span>}
      {row.quota.fetchedAt != null && <span><span>{issue ? '上次有效值' : '采样'}</span> <time>{formatAbsoluteTime(row.quota.fetchedAt)}</time></span>}
      {row.unifiedQuota?.windows.map(w => w.usedPercent == null && !w.unavailableReason && (w.value || w.amount != null)
        ? <span key={w.key}><span>{w.label}</span> <span>{w.value ?? `${w.amount} ${w.currency ?? ''}`}</span></span> : null)}
    </>}
    {status && <span role={probe?.state === 'warn' ? 'alert' : 'status'}>{status}</span>}
  </div>;
}
