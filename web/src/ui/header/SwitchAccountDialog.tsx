// 会话级切换执行账号的确认框：选目标账号（每行写明能不能用、各窗口剩余，打开期间定时刷新额度）、选该账号下的模型与思考程度、
// 看清风险（缓存失效要重新写入的估算花费、执行中会等安全点），再「仅切换」或（会话因额度 / 出错停下时）「立即执行」。
// 目标账号任一窗口剩余不足 5% 时醒目提示但不禁止。
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clampEffort, effortsFor, type Effort, type SessionConfig, type UsageInfo } from '@cosyee/shared';
import { fitConfigToModels, type ModelSource } from '../../app/useDraftModelMemory';
import { NO_MODEL_SOURCE, effortOptionList, modelOptionList } from './modelPick';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { claudeWindows, type QuotaWindow } from '../sidebar/AccountQuota';
import { resetShort } from '../usage/format';
import { formatTokens } from '../context/formatTokens';
import { formatUsd } from '../context/cost';
import { Icon } from '../icons/Icon';
import { Button, Select } from '../kit';
import { accountAvail, recommendAccount } from './accountAvail';
import { AccountAvailRow } from './AccountAvailRow';
import './SwitchAccountDialog.css';

/** 某个账号的可选模型来源（CLI 模型列表 + API 映射表）；loading = 还在读 */
export interface AccountModelSource extends ModelSource {
  loading?: boolean;
}

/** 确认框的结果：pickOnly 时只有 account；run = 切号后立即重试（仅 stopped 时可能为 true） */
export interface SwitchAccountResult {
  account: string;
  model?: string;
  effort?: Effort;
  run: boolean;
}

export interface SwitchAccountTarget {
  id: string;
  label: string;
  /** undefined = 还在读；null = 没有额度信息（API Key 账号等） */
  quota?: UsageInfo | null;
  disabled?: boolean;
  /** 不可选的原因（未登录等） */
  note?: string;
  /** 会话当前所用的账号（排第一、带「当前」标记；会话切换框里选它只改模型 / 思考程度，或同账号重试） */
  current?: boolean;
}

export interface SwitchAccountDialogProps {
  from: { id: string; label: string } | null;
  /** 顶部 from 前的说明，默认「当前会话」（新会话底栏传「不选时用」） */
  fromCaption?: string;
  /** 可选的账号；会话切换框里含会话当前的账号（current），排第一 */
  targets: SwitchAccountTarget[];
  initial?: string | null;
  /** 只选账号、不切换（计划卡 / 草稿底栏「选择账号」）：标题与按钮换成「选择」，不显示模型 / 思考程度、风险信息与「立即执行」，由调用方决定何时切换 */
  pickOnly?: boolean;
  /** 会话有停止记录（额度或出错停下）：多出「立即执行」，切号后马上重试 */
  stopped?: boolean;
  /** 按账号 id 的可选模型来源；没有的账号按内置模型表 */
  models?: Record<string, AccountModelSource | undefined>;
  /** 各账号最后一次用的模型配置（Bootstrap.accountConfigs） */
  memory?: Record<string, SessionConfig> | undefined;
  /** 全局默认模型配置；不传则不出现模型 / 思考程度 */
  defaults?: SessionConfig | null;
  /** 选中某账号时调用（让调用方去读该账号的模型列表） */
  onNeedModels?: (account: string) => void;
  /** 会话正在执行：会在安全点暂停后再切 */
  running: boolean;
  contextTokens?: number | null;
  /** 换号后重新写缓存的估算花费（美元）；null = 算不出 */
  recacheUsd?: number | null;
  /** 强制重读各账号额度：打开时调一次，之后每 QUOTA_REFRESH_MS 调一次 */
  onRefreshQuota?: () => void;
  onConfirm: (r: SwitchAccountResult) => Promise<void> | void;
  onClose: () => void;
}

/** 对话框打开期间重读额度的间隔 */
export const QUOTA_REFRESH_MS = 60_000;
/** 重算「x 分钟后恢复」、过期窗口的间隔 */
const CLOCK_MS = 30_000;

/** 对话框打开期间的额度实时性：挂载即刷新、定时再刷新，并定时推进 now（倒计时与已重置的窗口跟着变） */
export function useLiveQuota(onRefresh?: () => void): number {
  const [now, setNow] = useState(() => Date.now());
  const ref = useRef(onRefresh);
  ref.current = onRefresh;
  useEffect(() => {
    ref.current?.();
    const r = window.setInterval(() => ref.current?.(), QUOTA_REFRESH_MS);
    const c = window.setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => { window.clearInterval(r); window.clearInterval(c); };
  }, []);
  return now;
}

/** 还没到重置时间的窗口（resetsAt 已过的窗口数据已失效，忽略） */
export function liveLimits(info: UsageInfo, now = Date.now()): UsageInfo['limits'] {
  return info.limits.filter((l) => l.resetsAt === null || l.resetsAt > now);
}

/** 额度剩余（%）：取用量最高的那个窗口（忽略已过重置时间的窗口）；没有数据返回 null */
export function remainPct(info: UsageInfo | null | undefined, now = Date.now()): number | null {
  if (!info) return null;
  const limits = liveLimits(info, now);
  if (limits.length === 0) return null;
  const used = Math.max(...limits.map((l) => l.percent));
  return Math.max(0, Math.min(100, Math.round(100 - used)));
}

/**
 * 选中某账号后模型 / 思考程度的默认值：该账号最后一次用的配置 → 全局默认 → 可选列表第一项
 * （前者不在该账号可选模型里就依次往后落；思考程度按所选模型收敛）
 */
export function defaultModelConfig(
  account: string,
  memory: Record<string, SessionConfig> | undefined,
  defaults: SessionConfig,
  src: ModelSource,
): SessionConfig {
  const fit = fitConfigToModels(memory?.[account] ?? defaults, src, defaults);
  return { ...fit, effort: clampEffort(fit.effort, effortsFor(fit.model, src.list)) };
}

const LOW_PCT = 5;

/** 低额度提示：用完了说「已用尽」并带重置时间，没用完才说「可能很快用尽」 */
export function lowText(label: string, win: QuotaWindow | null, remain: number, now = Date.now()): string {
  const which = win ? `${label} 的「${win.label}」额度` : `${label} 的额度`;
  if (remain > 0) return `${which}只剩 ${remain}%，切过去可能很快用尽。`;
  const reset = win ? resetShort(win.resetsAt, now) : '';
  return `${which}已用尽，切过去请求会被限制${reset ? `，${reset}` : '，要等额度重置'}。`;
}

/** 额度窗口里用量最高的那个（低额度提示里点名的窗口）；没有窗口返回 null */
export function lowestWindow(quota: UsageInfo | null | undefined, now = Date.now()): QuotaWindow | null {
  if (!quota) return null;
  const ws = claudeWindows({ ...quota, limits: liveLimits(quota, now) });
  return ws.reduce<QuotaWindow | null>((a, w) => (!a || w.percent > a.percent ? w : a), null);
}

export function SwitchAccountDialog({
  from,
  fromCaption = '当前会话',
  targets,
  initial,
  pickOnly = false,
  stopped = false,
  models,
  memory,
  defaults,
  onNeedModels,
  running,
  contextTokens,
  recacheUsd,
  onRefreshQuota,
  onConfirm,
  onClose,
}: SwitchAccountDialogProps) {
  const now = useLiveQuota(onRefreshQuota);
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  useFocusTrap(panelRef);
  const close = () => requestClose(onClose);

  const firstPick = targets.find((t) => t.id === initial && !t.disabled)
    ?? (pickOnly ? null : targets.find((t) => t.current && !t.disabled))
    ?? targets.find((t) => !t.disabled) ?? null;
  const [pick, setPick] = useState<string | null>(firstPick?.id ?? null);
  // 用户手动改过的模型 / 思考程度（只对改动时选中的账号有效，换账号后回到该账号的默认值）
  const [override, setOverride] = useState<{ account: string; model?: string; effort?: Effort } | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyRun, setBusyRun] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const target = useMemo(() => targets.find((t) => t.id === pick) ?? null, [targets, pick]);
  const targetRemain = remainPct(target?.quota, now);
  const low = targetRemain !== null && targetRemain < LOW_PCT;
  const lowWindow = useMemo(() => lowestWindow(target?.quota, now), [target, now]);
  const recommended = useMemo(() => recommendAccount(targets, from?.id, now), [targets, from, now]);

  // 模型 / 思考程度：按选中账号取可选模型；默认值见 defaultModelConfig
  const showModel = !pickOnly && !!defaults && !!pick;
  const src = (pick ? models?.[pick] : undefined) ?? NO_MODEL_SOURCE;
  const modelLoading = !!(pick && models?.[pick]?.loading);
  useEffect(() => {
    if (showModel && pick) onNeedModels?.(pick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showModel, pick]);
  const base = showModel ? defaultModelConfig(pick!, memory, defaults!, src) : null;
  const ov = override && override.account === pick ? override : null;
  const model = showModel ? ov?.model ?? base!.model : null;
  const levels = model ? effortsFor(model, src.list) : null;
  const effort = model ? clampEffort(ov?.effort ?? base!.effort, levels) : null;
  const modelOptions = useMemo(() => (showModel ? modelOptionList(src, model) : []), [showModel, src, model]);
  // 选的是会话当前账号：没改模型 / 思考程度就等于什么都没变，「仅切换」不可点
  const sameAccount = !pickOnly && !!target?.current;
  const unchanged = sameAccount && (!ov || ((ov.model ?? base?.model) === base?.model && (ov.effort ?? base?.effort) === base?.effort));
  const effortOptions = model && levels ? effortOptionList(model, src) : [];
  const pickModel = (id: string) => {
    if (!pick) return;
    setOverride({ account: pick, model: id, effort: clampEffort(effort ?? base!.effort, effortsFor(id, src.list)) });
  };
  const pickEffort = (e: Effort) => {
    if (!pick) return;
    setOverride({ account: pick, model: model ?? undefined, effort: e });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 下拉弹层先处理 Esc（会 preventDefault），这时只关下拉
      if (e.key === 'Escape' && !busy && !e.defaultPrevented) {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const confirm = async (run: boolean) => {
    if (!pick || busy) return;
    setBusy(true);
    setBusyRun(run);
    setError(null);
    try {
      await onConfirm({
        account: pick,
        ...(showModel && model ? { model } : {}),
        ...(showModel && effort && levels ? { effort } : {}),
        run,
      });
      requestClose(onClose);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return createPortal(
    <div ref={scrimRef} className="cz-acct-dlg__scrim cz-modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) close(); }}>
      <div ref={panelRef} className="cz-acct-dlg cz-swacct cz-modal" role="dialog" aria-modal="true" aria-labelledby="cz-swacct-title">
        <div className="cz-swacct__head">
          <div id="cz-swacct-title" className="cz-acct-dlg__title">{pickOnly ? '选择执行账号' : '切换执行账号'}</div>
          <div className="cz-swacct__route">
            <span className="cz-swacct__cap">{fromCaption}</span>
            <span className="cz-swacct__from">{from?.label ?? '默认账号'}</span>
            <Icon name="arrow-right" size={14} className="cz-swacct__arrow" />
            <span className={`cz-swacct__to${target ? '' : ' is-empty'}`}>{target?.label ?? '选择账号'}</span>
          </div>
        </div>

        {targets.length === 0 ? (
          <p className="cz-acct-dlg__text cz-acct-dlg__text--muted">没有其它可用的账号。</p>
        ) : (
          <div className="cz-swacct__list" role="radiogroup" aria-label="目标账号">
            {targets.map((t) => {
              const sel = t.id === pick;
              const v = accountAvail(t, now);
              return (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={sel}
                  disabled={t.disabled || busy}
                  className={`cz-swacct__opt${sel ? ' is-selected' : ''} is-${v.state}`}
                  onClick={() => setPick(t.id)}
                >
                  <span className="cz-swacct__radio" aria-hidden="true" />
                  <AccountAvailRow
                    label={t.label}
                    avail={v}
                    note={t.note}
                    current={!!t.current || t.id === from?.id}
                    recommended={t.id === recommended}
                    now={now}
                  />
                </button>
              );
            })}
          </div>
        )}

        {showModel && (
          <div className="cz-swacct__cfg">
            <div className="cz-swacct__field">
              <span className="cz-swacct__field-label">模型</span>
              <Select
                size="sm"
                aria-label="模型"
                value={model ?? ''}
                disabled={busy || modelLoading}
                options={modelOptions.map((o) => ({ value: o.id, label: o.label }))}
                onValueChange={pickModel}
              />
            </div>
            {levels && (
              <div className="cz-swacct__field">
                <span className="cz-swacct__field-label">思考程度</span>
                <Select
                  size="sm"
                  aria-label="思考程度"
                  value={effort ?? ''}
                  disabled={busy || modelLoading}
                  options={effortOptions.map((e) => ({ value: e.id, label: e.label }))}
                  onValueChange={(v) => pickEffort(v as Effort)}
                />
              </div>
            )}
          </div>
        )}

        {low && (
          <div className="cz-swacct__warn" role="alert">
            <Icon name="alert" size={15} />
            <span>
              {lowText(target!.label, lowWindow, targetRemain!, now)}
            </span>
          </div>
        )}

        {!pickOnly && !sameAccount && (
          <dl className="cz-swacct__facts">
            <div className="cz-swacct__fact">
              <dt>当前上下文</dt>
              <dd>{contextTokens ? `${formatTokens(contextTokens)} tokens` : '—'}</dd>
            </div>
            <div className="cz-swacct__fact">
              <dt>重新写缓存</dt>
              <dd>{recacheUsd == null ? '—' : `约 ${formatUsd(recacheUsd)}`}</dd>
            </div>
            <p className="cz-swacct__fact-hint">换账号后原来的缓存不能用，下一次请求要把整段上下文重新写入缓存。</p>
          </dl>
        )}

        {running && !pickOnly && (
          <p className="cz-swacct__running">
            <span className="cz-swacct__pulse" aria-hidden="true" />
            正在执行：会在下一个安全点（工具调用结束或回复结束）暂停后切换，期间发的消息先暂存。
          </p>
        )}

        {error && <p className="cz-acct-dlg__text cz-acct-dlg__text--error">{error}</p>}

        <div className="cz-acct-dlg__btns">
          <Button variant="ghost" onClick={close} disabled={busy}>取消</Button>
          <Button variant={stopped && !pickOnly ? 'neutral' : 'primary'} onClick={() => void confirm(false)} disabled={!pick || unchanged} loading={busy && !busyRun}>
            {pickOnly ? '选择' : '仅切换'}
          </Button>
          {stopped && !pickOnly && (
            <Button variant="primary" onClick={() => void confirm(true)} disabled={!pick || busy} loading={busy && busyRun}>立即执行</Button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
