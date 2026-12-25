// 会话级切换执行账号的确认框：选目标账号（每行写明能不能用、各窗口剩余，打开期间定时刷新额度）、选该账号下的模型与思考程度、
// 看清风险（缓存失效要重新写入的估算花费、执行中会等安全点），再「仅切换」或（会话因额度 / 出错停下时）「立即执行」。
// 目标账号任一窗口剩余不足 5% 时醒目提示但不禁止。
import { useEffect, useMemo, useRef, useState } from 'react';
import { effortsFor, fitEffortForModel, type Effort, type SessionConfig } from '@cosyee/shared';
import { fitConfigToModels, type ModelSource } from '../../app/useDraftModelMemory';
import { codexModelEfforts, fitCodexEffort, followsModelEffort } from '../../core/effort';
import {
  NO_MODEL_SOURCE, clampEffortFor, effortOptionList, effortSelectHint, effortSelectLabel, modelOptionList,
} from './modelPick';
import type { QuotaWindow } from '../sidebar/AccountQuota';
import { resetShort } from '../usage/format';
import { formatTokens } from '../context/formatTokens';
import { formatUsd } from '../context/cost';
import { Icon } from '../icons/Icon';
import { Button, Dialog, Select, type DialogHandle } from '../kit';
import { accountAvail, liveWindows, recommendAccount, type AvailQuota } from './accountAvail';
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
  quota?: AvailQuota | null;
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
  engine?: SessionConfig['engine'];
  /** 按账号 id 的可选模型来源；Claude 没有来源时按内置模型表 */
  models?: Record<string, AccountModelSource | undefined>;
  /** 各账号最后一次用的模型配置（Bootstrap.accountConfigs） */
  memory?: Record<string, SessionConfig> | undefined;
  /** 全局默认模型配置；不传则不出现模型 / 思考程度 */
  defaults?: SessionConfig | null;
  /** 展开模型下拉时读取当前选中账号的模型列表 */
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

/** 额度剩余（%）：取用量最高的那个窗口（忽略已过重置时间的窗口）；没有数据返回 null */
export function remainPct(info: AvailQuota | null | undefined, now = Date.now()): number | null {
  const window = lowestWindow(info, now);
  return window ? Math.max(0, Math.min(100, Math.round(100 - window.percent))) : null;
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
  engine?: SessionConfig['engine'],
): SessionConfig {
  const fit = fitConfigToModels(memory?.[account] ?? defaults, src, defaults, engine);
  if (followsModelEffort(engine)) {
    const effort = fitCodexEffort(fit.effort, codexModelEfforts(fit.model, src.list));
    return { ...fit, effort };
  }
  if (engine === 'pi') {
    const model = Array.isArray(src.list) ? src.list.find((m) => m.value === fit.model) : undefined;
    if (!model) return fit;
    // 没记忆且全局默认模型不在这份列表里：落到第一项时用新模型的 defaultEffort（而不是占位的 medium/旧模型强度）
    const useModelDefault = !memory?.[account] && fit.model !== defaults.model;
    const effort = fitEffortForModel(useModelDefault ? undefined : fit.effort, model, undefined, 'none') ?? fit.effort;
    return { ...fit, effort: effort as Effort };
  }
  const effort = clampEffortFor(fit.effort, fit.model, src);
  return { ...fit, effort };
}

const LOW_PCT = 5;

/** 低额度提示：用完了说「已用尽」并带重置时间，没用完才说「可能很快用尽」 */
export function lowText(label: string, win: (Pick<QuotaWindow, 'label' | 'resetsAt'> & Partial<QuotaWindow>) | null, remain: number, now = Date.now()): string {
  const which = win ? `${label} 的「${win.label}」额度` : `${label} 的额度`;
  if (remain > 0) return `${which}只剩 ${remain}%，切过去可能很快用尽。`;
  const reset = win ? resetShort(win.resetsAt, now) : '';
  return `${which}已用尽，切过去请求会被限制${reset ? `，${reset}` : '，要等额度重置'}。`;
}

/** 额度窗口里用量最高的那个（低额度提示里点名的窗口）；没有窗口返回 null */
export function lowestWindow(quota: AvailQuota | null | undefined, now = Date.now()): QuotaWindow | null {
  if (!quota) return null;
  const ws = liveWindows(quota, now);
  return ws.reduce<QuotaWindow | null>((a, w) => (!a || w.percent > a.percent ? w : a), null);
}

export function SwitchAccountDialog({
  from,
  fromCaption = '当前会话',
  targets,
  initial,
  pickOnly = false,
  stopped = false,
  engine = 'claude',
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
  const dialogRef = useRef<DialogHandle>(null);

  const firstPick = targets.find((t) => t.id === initial && !t.disabled)
    ?? (pickOnly ? null : targets.find((t) => t.current && !t.disabled))
    ?? targets.find((t) => !t.disabled) ?? null;
  const [pick, setPick] = useState<string | null>(firstPick?.id ?? null);
  useEffect(() => {
    if (engine !== 'claude' && !targets.some((t) => t.id === pick && !t.disabled)) setPick(firstPick?.id ?? null);
  }, [engine, targets, pick, firstPick]);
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
  const selectable = !!target && !target.disabled;
  const needModels = !pickOnly && !!defaults && selectable;
  const src = (pick ? models?.[pick] : undefined) ?? NO_MODEL_SOURCE;
  const missing = needModels && engine !== 'claude' && !Array.isArray(src.list);
  const unavailable = needModels && engine !== 'claude' && src.list?.length === 0;
  // 目录未知时仍能改绑，只提交账号，不带上一个账号的模型或强度。
  const showModel = needModels && !unavailable && !missing;
  const modelLoading = !!(pick && models?.[pick]?.loading);
  const modelBlocked = unavailable || (missing && !onNeedModels);
  const base = showModel ? defaultModelConfig(pick!, memory, defaults!, src, engine) : null;
  const ov = override && override.account === pick ? override : null;
  const model = showModel ? ov?.model ?? base!.model : null;
  const effortOptions = model ? effortOptionList(model, src, engine) : [];
  const legacyLevels = model && engine !== 'pi' ? effortsFor(model, src.list) : null;
  const showEffort = !!model && effortOptions.length > 0 && (engine === 'pi' || !!legacyLevels);
  const pi = engine === 'pi';
  const effort = model ? clampEffortFor((ov?.effort ?? base!.effort) as Effort, model, src, engine) : null;
  const modelOptions = useMemo(() => (showModel ? modelOptionList(src, model, engine) : []), [showModel, src, model, engine]);
  // 选的是会话当前账号：没改模型 / 思考程度就等于什么都没变，「仅切换」不可点
  const sameAccount = !pickOnly && !!target?.current;
  const unchanged = sameAccount && (!ov || ((ov.model ?? base?.model) === base?.model && (ov.effort ?? base?.effort) === base?.effort));
  const pickModel = (id: string) => {
    if (!pick) return;
    setOverride({ account: pick, model: id, effort: clampEffortFor((effort ?? base!.effort) as Effort, id, src, engine) });
  };
  const pickEffort = (e: Effort) => {
    if (!pick) return;
    setOverride({ account: pick, model: model ?? undefined, effort: e });
  };
  const includeEffort = showModel && !!effort && (engine === 'pi' || showEffort);

  const confirm = async (run: boolean) => {
    if (!pick || !selectable || busy || modelBlocked) return;
    setBusy(true);
    setBusyRun(run);
    setError(null);
    try {
      await onConfirm({
        account: pick,
        ...(showModel && model ? { model } : {}),
        ...(includeEffort ? { effort } : {}),
        run,
      });
      dialogRef.current?.leave();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      ref={dialogRef}
      title={pickOnly ? '选择执行账号' : '切换执行账号'}
      size="md"
      dismiss="outside"
      busy={busy}
      className="cz-swacct"
      onClose={onClose}
      footer={({ close }) => (
        <>
          <Button onClick={close} disabled={busy}>取消</Button>
          <Button variant={stopped && !pickOnly ? 'neutral' : 'primary'} onClick={() => void confirm(false)} disabled={!selectable || modelBlocked || unchanged} loading={busy && !busyRun}>
            {pickOnly ? '选择' : '仅切换'}
          </Button>
          {stopped && !pickOnly && (
            <Button variant="primary" onClick={() => void confirm(true)} disabled={!selectable || modelBlocked || busy} loading={busy && busyRun}>立即执行</Button>
          )}
        </>
      )}
    >
      <div className="cz-swacct__route">
        <span className="cz-swacct__cap">{fromCaption}</span>
        <span className="cz-swacct__from">{from?.label ?? '默认账号'}</span>
        <Icon name="arrow-right" size={14} className="cz-swacct__arrow" />
        <span className={`cz-swacct__to${target ? '' : ' is-empty'}`}>{target?.label ?? '选择账号'}</span>
      </div>

      {targets.length === 0 ? (
        <p className="cz-swacct__empty">没有其它可用的账号。</p>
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

      {unavailable && <div className="cz-swacct__cfg">该账号暂无可用模型</div>}
      {missing && !onNeedModels && <div className="cz-swacct__cfg">正在加载模型…</div>}
      {(showModel || (missing && onNeedModels)) && (
        <div className="cz-swacct__cfg">
          <div className="cz-swacct__field">
            <span className="cz-swacct__field-label">模型</span>
            <Select
              size="sm"
              aria-label="模型"
              value={model ?? ''}
              placeholder={modelLoading ? '正在加载模型…' : '选择模型'}
              disabled={busy || modelLoading}
              onOpenChange={(open) => { if (open && pick) onNeedModels?.(pick); }}
              options={missing ? [{ value: 'loading', label: '正在加载模型…', disabled: true }] : modelOptions.map((o) => ({
                value: o.id,
                label: o.label,
                ...(pi && o.description && o.description !== o.label ? { title: o.description } : {}),
              }))}
              onValueChange={pickModel}
              renderOption={(o) => {
                const desc = modelOptions.find((x) => x.id === o.value)?.description;
                if (pi) return <span>{o.label}</span>;
                return desc ? <span>{o.label} · {desc}</span> : <span>{o.label}</span>;
              }}
            />
          </div>
          {showEffort && (
            <div className="cz-swacct__field">
              <span className="cz-swacct__field-label">思考程度</span>
              <Select
                size="sm"
                aria-label="思考程度"
                value={effort ?? ''}
                disabled={busy || modelLoading}
                options={effortOptions.map((e) => ({
                  value: e.id,
                  label: pi
                    ? effortSelectLabel(e)
                    : e.disabled
                      ? `${e.label}（${e.reason ?? '暂不支持'}）`
                      : e.description && e.description !== e.label ? `${e.label} · ${e.description}` : e.label,
                  ...(pi ? { title: effortSelectHint(e) } : {}),
                  disabled: e.disabled,
                }))}
                onValueChange={(v) => pickEffort(v as Effort)}
                renderOption={pi ? (o) => {
                  return <span>{o.label}</span>;
                } : undefined}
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

      {error && <p className="cz-swacct__err" role="alert">{error}</p>}
    </Dialog>
  );
}
