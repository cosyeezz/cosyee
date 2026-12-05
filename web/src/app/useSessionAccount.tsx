// 会话绑定账号的前端接线：会话行「切换账号」与标题栏账号按钮打开的确认框、对话末尾的等待提示条、
// 额度用尽提示里的「切换账号」、会话详情的账号轨迹。组件本身不访问后端，都在这里调 api。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { recacheCost, type AccountList, type PriceTable, type SessionAccountUsageSegment, type SessionConfig, type SessionSummary, type StopInfo, type UsageInfo } from '@cosyee/shared';
import { api } from '../core/api';
import { entryTitle, claudeUsable } from '../ui/sidebar/accountParts';
import type { RowAccountMenu } from '../ui/sidebar/SessionRowMenu';
import type { HeaderAccountMark } from '../ui/header/SessionHeader';
import type { PlanAccountMenu } from '../ui/prompt/PromptPanel';
import type { DraftAccountMenu } from '../ui/composer/DraftAccountPicker';
import { SwitchAccountDialog, type AccountModelSource } from '../ui/header/SwitchAccountDialog';
import { AccountSwitchNotice } from '../ui/flow/AccountSwitchNotice';
import { AccountTrail } from '../ui/context/AccountTrail';
import type { SessionView } from './useSessionStream';

/** 额度读一次后这么久内不重读 */
const QUOTA_TTL_MS = 30_000;

export interface UseSessionAccountArgs {
  accounts: AccountList | null;
  /** 当前选中的（非草稿）会话 */
  current: SessionSummary | null;
  /** 当前会话的流状态（id 不同时忽略） */
  view: Pick<SessionView, 'id' | 'accountSwitch' | 'stop'> | null;
  running: boolean;
  pricing: PriceTable;
  model?: string | null;
  contextTokens?: number | null;
  findSession: (id: string) => SessionSummary | undefined;
  /** 按账号 id 的可选模型来源（切换框里的模型下拉用） */
  models?: Record<string, AccountModelSource | undefined>;
  /** 读某个账号的模型列表（选中账号时调用，已有缓存则不重复读） */
  loadModels?: (accountId: string) => void;
  /** 各账号最后一次用的模型配置 / 全局默认配置（切换框里模型的默认值） */
  accountConfigs?: Record<string, SessionConfig>;
  defaults?: SessionConfig | null;
}

interface DialogState {
  session: SessionSummary;
  initial: string | null;
}

export function useSessionAccount({ accounts, current, view, running, pricing, model, contextTokens, findSession, models, loadModels, accountConfigs, defaults }: UseSessionAccountArgs) {
  const list = accounts?.list;
  const activeId = list?.find((a) => a.active)?.id ?? null;
  const labels = useMemo(() => new Map((list ?? []).map((a) => [a.id, entryTitle(a)])), [list]);
  const labelOf = useCallback((id: string) => labels.get(id) ?? (id === 'default' ? '默认账号' : '已移除的账号'), [labels]);

  // 各账号额度：菜单 / 确认框打开时读，30 秒内复用
  const [quota, setQuota] = useState<Record<string, UsageInfo | null> | null>(null);
  const quotaAt = useRef(0);
  const loadQuota = useCallback((refresh = false) => {
    if (!refresh && Date.now() - quotaAt.current < QUOTA_TTL_MS) return;
    quotaAt.current = Date.now();
    api.accountsQuota(refresh ? { refresh: true } : {}).then(setQuota).catch(() => { quotaAt.current = 0; });
  }, []);

  // 可选账号：停用的账号不出现在任何选择列表里（labelOf 仍用全量列表，已停用账号的名字照常显示）
  const selectable = useMemo(() => (list ?? []).filter((a) => !a.disabled), [list]);

  const options = useMemo(() => {
    const now = Date.now();
    return selectable.map((a) => {
      const usable = claudeUsable(a, now);
      return {
        id: a.id,
        label: entryTitle(a),
        disabled: !usable,
        note: usable ? undefined : a.loggedIn ? '登录已过期' : '未登录',
      };
    });
  }, [selectable]);

  const [dialog, setDialog] = useState<DialogState | null>(null);
  // 打开切换框时强制刷新一次额度，保证看到的剩余额度是新的
  const openDialog = useCallback((s: SessionSummary, initial: string | null) => {
    loadQuota(true);
    setDialog({ session: s, initial });
  }, [loadQuota]);

  const rowAccount = useMemo<RowAccountMenu | undefined>(() => {
    if (!list || selectable.length < 2) return undefined;
    return {
      active: activeId,
      labelOf,
      onSwitch: (s) => openDialog(s, null),
    };
  }, [list, selectable, activeId, labelOf, openDialog]);

  // 计划卡「选择账号」：可选账号不含当前会话的账号，一个都不剩就不显示按钮；额度与会话切换框共用同一份数据
  const planAccounts = useMemo<PlanAccountMenu | undefined>(() => {
    if (!rowAccount || !current || !list) return undefined;
    const cur = current.account ?? activeId;
    const targets = selectable
      .filter((a) => a.id !== cur)
      .map((a) => {
        const o = options.find((x) => x.id === a.id)!;
        return { id: a.id, label: o.label, quota: quota ? quota[a.id] ?? null : undefined, disabled: o.disabled, note: o.note };
      });
    if (!targets.length) return undefined;
    return { from: cur ? { id: cur, label: labelOf(cur) } : null, targets, onOpen: () => loadQuota() };
  }, [rowAccount, current, activeId, list, selectable, options, quota, labelOf, loadQuota]);

  // 新会话底栏「选择账号」：列出全部账号；只有一个账号时不显示
  const draftAccounts = useMemo<DraftAccountMenu | undefined>(() => {
    if (!rowAccount || !list) return undefined;
    const targets = selectable.map((a) => {
      const o = options.find((x) => x.id === a.id)!;
      return { id: a.id, label: o.label, quota: quota ? quota[a.id] ?? null : undefined, disabled: o.disabled, note: o.note };
    });
    const defaultLabel = activeId ? labelOf(activeId) : '默认账号';
    return { defaultLabel, targets, onOpen: () => loadQuota() };
  }, [rowAccount, list, selectable, options, quota, activeId, labelOf, loadQuota]);

  // 当前会话的切换状态：流里的事件优先，刷新页面后由会话摘要里的 accountSwitching 补上
  const live = view && current && view.id === current.id ? view : null;
  const sw = live?.accountSwitch ?? null;
  // 本次订阅里收到过该会话的切换事件后，以流为准：done / cancelled 清空后不再回落到可能过期的摘要
  const [liveSeen, setLiveSeen] = useState<string | null>(null);
  if (sw && current && liveSeen !== current.id) setLiveSeen(current.id);
  const summarySwitching = current && liveSeen !== current.id ? current.accountSwitching ?? null : null;
  const pendingTo = sw?.state === 'waiting' ? sw.to ?? null : sw ? null : summarySwitching?.to ?? null;

  const headerMark = useMemo<HeaderAccountMark | null>(() => {
    if (!current || !rowAccount) return null;
    const acct = current.account ?? activeId;
    return {
      label: acct ? labelOf(acct) : '',
      switching: pendingTo ? labelOf(pendingTo) : null,
      onOpen: () => openDialog(current, null),
    };
  }, [current, rowAccount, activeId, labelOf, pendingTo, openDialog]);

  // 失败提示可关闭：按错误内容记住已关闭的那一条
  const [dismissed, setDismissed] = useState<string | null>(null);
  const failKey = sw?.state === 'failed' ? `${current?.id}:${sw.to}:${sw.error ?? ''}` : null;
  let notice: ReactNode = null;
  if (current && pendingTo) {
    const id = current.id;
    notice = (
      <AccountSwitchNotice
        key={`${id}:${pendingTo}`}
        state="waiting"
        to={labelOf(pendingTo)}
        phase={sw?.phase ?? null}
        onCancel={() => { void api.cancelSessionAccountSwitch(id).catch(() => {}); }}
        onForce={() => { void api.forceSessionAccountSwitch(id).catch(() => {}); }}
      />
    );
  } else if (current && sw?.state === 'failed' && failKey !== dismissed) {
    notice = (
      <AccountSwitchNotice
        state="failed"
        to={sw.to ? labelOf(sw.to) : '目标账号'}
        error={sw.error ?? null}
        onDismiss={() => setDismissed(failKey)}
      />
    );
  }

  // 额度用尽：可选账号不少于 2 个就提供「切换账号」；服务端建议的账号（suggest）只用作弹框里的默认选中
  const stop: StopInfo | null = live?.stop ?? null;
  const stopOffer = stop?.kind === 'rate_limit' && rowAccount && !pendingTo ? stop : null;
  const suggest = stopOffer?.suggest;
  const stopSwitch = useMemo(() => {
    if (!stopOffer || !current) return null;
    const s = current;
    return {
      label: suggest ? `切到 ${labelOf(suggest.account)} 继续（余 ${Math.round(suggest.remainPct)}%）` : '切换账号',
      onClick: () => openDialog(s, suggest?.account ?? null),
    };
  }, [stopOffer, suggest, current, labelOf, openDialog]);

  // 账号轨迹：切会话、切换完成、一轮结束后重读
  const [trail, setTrail] = useState<{ id: string; segments: SessionAccountUsageSegment[] } | null>(null);
  const curId = current?.id ?? null;
  const switchDone = sw === null && !summarySwitching;
  useEffect(() => {
    if (!curId || running || !switchDone) return;
    let alive = true;
    api.sessionUsageByAccount(curId)
      .then((r) => { if (alive) setTrail({ id: curId, segments: r.segments }); })
      .catch(() => { if (alive) setTrail({ id: curId, segments: [] }); });
    return () => { alive = false; };
  }, [curId, running, switchDone]);
  const trailNode = trail && trail.id === curId && trail.segments.length > 0
    ? <AccountTrail segments={trail.segments} labelOf={labelOf} />
    : null;

  let dialogNode: ReactNode = null;
  if (dialog) {
    const s = findSession(dialog.session.id) ?? dialog.session;
    const isCurrent = s.id === curId;
    const from = s.account ?? activeId;
    const ctx = isCurrent ? contextTokens ?? null : null;
    const sRunning = isCurrent ? running : s.dot === 'running' || s.dot === 'waiting';
    // 会话有停止记录（额度 / 出错停下）且当前没在执行：允许「立即执行」
    const stopped = !sRunning && (isCurrent ? !!stop && stop.state !== 'retrying' : s.dot === 'error' || s.dot === 'retry');
    dialogNode = (
      <SwitchAccountDialog
        from={from ? { id: from, label: labelOf(from) } : null}
        targets={[...selectable]
          .sort((a, b) => Number(b.id === from) - Number(a.id === from))
          .map((a) => {
            const o = options.find((x) => x.id === a.id)!;
            return { id: a.id, label: o.label, quota: quota ? quota[a.id] ?? null : undefined, disabled: o.disabled, note: o.note, current: a.id === from };
          })}
        initial={dialog.initial}
        running={sRunning}
        stopped={stopped}
        models={models}
        memory={accountConfigs}
        defaults={defaults}
        onNeedModels={loadModels}
        contextTokens={ctx}
        recacheUsd={ctx ? recacheCost(pricing, isCurrent ? model : s.lastModel, ctx) : null}
        onConfirm={async ({ account, model: m, effort, run }) => {
          await api.switchSessionAccount(s.id, { account, model: m, effort, run });
        }}
        onClose={() => setDialog(null)}
      />
    );
  }

  return { rowAccount, planAccounts, draftAccounts, headerMark, notice, stopSwitch, trail: trailNode, dialog: dialogNode };
}
