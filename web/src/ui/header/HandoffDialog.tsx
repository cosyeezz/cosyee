// 「交给新会话」确认框：先用「整理用」的账号 / 模型把未完成的工作写成交接说明，再交给「新会话用」的账号 / 模型继续。
// 两组各有账号（写明能不能用与各窗口剩余，打开期间定时刷新额度）、模型、思考程度下拉；模型按账号取，默认值规则见 handoffDefaults。
// 会话正在执行时不能交接（主按钮灰掉并提示），错误显示在框内。
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clampEffort, effortsFor, type Effort, type HandoffChoice, type HandoffPref, type SessionConfig, type UsageInfo } from '@cosyee/shared';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { Icon } from '../icons/Icon';
import { Button, Select } from '../kit';
import { defaultModelConfig, lowText, lowestWindow, remainPct, useLiveQuota, type AccountModelSource } from './SwitchAccountDialog';
import { accountAvail, recommendAccount } from './accountAvail';
import { AccountAvailRow } from './AccountAvailRow';
import { handoffDefaults } from './handoffDefaults';
import { NO_MODEL_SOURCE, clampEffortFor, effortOptionList, modelOptionList } from './modelPick';
import './HandoffDialog.css';

export interface HandoffAccountOption {
  id: string;
  label: string;
  /** undefined = 还在读；null = 没有额度信息（API Key 账号等） */
  quota?: UsageInfo | null;
  disabled?: boolean;
  /** 不可选的原因（未登录等） */
  note?: string;
}

export interface HandoffRequest {
  organize: HandoffChoice;
  target: HandoffChoice;
}

export interface HandoffDialogProps {
  /** 会话当前所用账号（默认值与记忆都以它为准） */
  from: { id: string; label: string };
  accounts: HandoffAccountOption[];
  /** 按原账号记忆的交接设置；没有时按默认规则 */
  pref?: HandoffPref | null;
  /** 会话当前的模型 / 思考程度（整理组的默认值） */
  session?: Partial<SessionConfig> | null;
  models?: Record<string, AccountModelSource | undefined>;
  memory?: Record<string, SessionConfig> | undefined;
  defaults: SessionConfig;
  /** 选中某账号时调用（让调用方去读该账号的模型列表） */
  onNeedModels?: (account: string) => void;
  /** 会话正在执行：不能交接（settings 模式不受限） */
  running: boolean;
  /** run（默认）= 确认后立即交接；settings = 停止提示条「设置」，只保存设置（到点或「立即执行」时使用） */
  mode?: 'run' | 'settings';
  /** 强制重读各账号额度：打开时调一次，之后定时再调 */
  onRefreshQuota?: () => void;
  onConfirm: (r: HandoffRequest) => Promise<void> | void;
  onClose: () => void;
}

/** 一组里用户选的值：model / effort 为空 = 取该账号的默认值（模型列表读到后跟着变） */
export interface HandoffGroupState {
  account: string;
  model?: string;
  effort?: Effort;
}
type GroupState = HandoffGroupState;

const LOW_PCT = 5;
export const HANDOFF_RUNNING_HINT = '会话正在执行，停下后再交接';

/** 某组当前生效的账号 / 模型 / 思考程度（思考程度按模型收敛） */
export function resolveGroup(
  g: GroupState,
  models: HandoffDialogProps['models'],
  memory: HandoffDialogProps['memory'],
  defaults: SessionConfig,
): HandoffChoice {
  const src = models?.[g.account] ?? NO_MODEL_SOURCE;
  const base = defaultModelConfig(g.account, memory, defaults, src);
  const model = g.model ?? base.model;
  const effort = clampEffort(g.effort ?? base.effort, effortsFor(model, src.list));
  return { account: g.account, model, ...(effort ? { effort } : {}) };
}

export function HandoffGroup({
  id,
  title,
  hint,
  value,
  accounts,
  models,
  memory,
  defaults,
  disabled,
  fromId,
  recommended,
  now,
  onChange,
  onNeedModels,
}: {
  id: string;
  title?: string;
  hint?: string;
  value: GroupState;
  accounts: HandoffAccountOption[];
  models: HandoffDialogProps['models'];
  memory: HandoffDialogProps['memory'];
  defaults: SessionConfig;
  disabled: boolean;
  fromId?: string;
  recommended?: string | null;
  now: number;
  onChange: (g: GroupState) => void;
  onNeedModels?: (account: string) => void;
}) {
  const acc = accounts.find((a) => a.id === value.account) ?? null;
  const src = models?.[value.account] ?? NO_MODEL_SOURCE;
  const loading = !!models?.[value.account]?.loading;
  const eff = resolveGroup(value, models, memory, defaults);
  useEffect(() => {
    onNeedModels?.(value.account);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.account]);
  const modelOptions = useMemo(() => modelOptionList(src, eff.model), [src, eff.model]);
  const effortOptions = effortOptionList(eff.model, src);
  const remain = remainPct(acc?.quota, now);
  const low = remain !== null && remain < LOW_PCT;
  const prefix = title ?? '';
  return (
    <fieldset className="cz-handoff__group" disabled={disabled}>
      {title && <legend className="cz-handoff__legend">{title}</legend>}
      {hint && <p className="cz-handoff__hint">{hint}</p>}
      <div className="cz-handoff__field cz-handoff__field--wide">
        <span className="cz-handoff__label">账号</span>
        <Select
          id={`${id}-account`}
          size="sm"
          className="cz-handoff__acct"
          aria-label={`${prefix}账号`}
          value={value.account}
          disabled={disabled}
          options={accounts.map((a) => ({ value: a.id, label: a.label, disabled: a.disabled && a.id !== value.account }))}
          onValueChange={(v) => onChange({ account: v })}
          renderValue={() => (acc ? <AccountAvailRow compact label={acc.label} avail={accountAvail(acc, now)} note={acc.note} current={!!fromId && acc.id === fromId} now={now} /> : null)}
          renderOption={(o) => {
            const a = accounts.find((x) => x.id === o.value)!;
            return <AccountAvailRow label={a.label} avail={accountAvail(a, now)} note={a.note} current={!!fromId && a.id === fromId} recommended={a.id === recommended} now={now} />;
          }}
        />
      </div>
      <div className="cz-handoff__cfg">
        <div className="cz-handoff__field">
          <span className="cz-handoff__label">模型</span>
          <Select
            size="sm"
            aria-label={`${prefix}模型`}
            value={eff.model}
            disabled={disabled || loading}
            options={modelOptions.map((o) => ({ value: o.id, label: o.label }))}
            onValueChange={(model) => onChange({ account: value.account, model, effort: clampEffortFor(eff.effort ?? 'medium', model, src) })}
          />
        </div>
        {effortOptions.length > 0 && (
          <div className="cz-handoff__field">
            <span className="cz-handoff__label">思考程度</span>
            <Select
              size="sm"
              aria-label={`${prefix}思考程度`}
              value={eff.effort ?? ''}
              disabled={disabled || loading}
              options={effortOptions.map((e) => ({ value: e.id, label: e.label }))}
              onValueChange={(v) => onChange({ account: value.account, model: eff.model, effort: v as Effort })}
            />
          </div>
        )}
      </div>
      {low && (
        <p className="cz-handoff__warn" role="alert">
          <Icon name="alert" size={14} />
          <span>{lowText(acc!.label, lowestWindow(acc!.quota, now), remain!, now)}</span>
        </p>
      )}
    </fieldset>
  );
}
const Group = HandoffGroup;

export function HandoffDialog({ from, accounts, pref, session, models, memory, defaults, onNeedModels, running: runningProp, mode = 'run', onRefreshQuota, onConfirm, onClose }: HandoffDialogProps) {
  const settings = mode === 'settings';
  const running = settings ? false : runningProp;
  const now = useLiveQuota(onRefreshQuota);
  const recommended = useMemo(() => recommendAccount(accounts, from.id, now), [accounts, from.id, now]);
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  useFocusTrap(panelRef);
  const close = () => requestClose(onClose);

  // 记忆里的账号被停用 / 未登录时落回原账号，再不行取第一个可用账号
  const usable = (id: string) => accounts.some((a) => a.id === id && !a.disabled);
  const fallback = usable(from.id) ? from.id : accounts.find((a) => !a.disabled)?.id ?? from.id;
  const [state, setState] = useState<{ organize: GroupState; target: GroupState }>(() => {
    const d = handoffDefaults({ from: from.id, pref, session, memory, defaults, models });
    const fix = (c: HandoffChoice): GroupState => (usable(c.account) ? { account: c.account, model: c.model, effort: c.effort } : { account: fallback });
    return { organize: fix(d.organize), target: fix(d.target) };
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  const confirm = async () => {
    if (busy || running) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm({
        organize: resolveGroup(state.organize, models, memory, defaults),
        target: resolveGroup(state.target, models, memory, defaults),
      });
      requestClose(onClose);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return createPortal(
    <div ref={scrimRef} className="cz-acct-dlg__scrim cz-modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) close(); }}>
      <div ref={panelRef} className="cz-acct-dlg cz-handoff cz-modal" role="dialog" aria-modal="true" aria-labelledby="cz-handoff-title">
        <div className="cz-handoff__head">
          <div id="cz-handoff-title" className="cz-acct-dlg__title">{settings ? '整理到新会话执行 · 设置' : '交给新会话'}</div>
          <p className="cz-handoff__desc">
            {settings
              ? '到点或点「立即执行」时，先用整理用的模型把未完成的工作写成交接说明，再交给新会话继续。'
              : '先用整理用的模型把未完成的工作写成交接说明，再交给新会话继续。'}
          </p>
          <p className="cz-handoff__from"><span className="cz-handoff__from-cap">当前会话</span><span className="cz-handoff__from-name">{from.label}</span></p>
        </div>

        <Group
          id="cz-handoff-organize"
          title="整理用"
          hint="读本会话、写交接说明"
          value={state.organize}
          accounts={accounts}
          models={models}
          memory={memory}
          defaults={defaults}
          disabled={busy}
          fromId={from.id}
          recommended={recommended}
          now={now}
          onChange={(g) => setState((s) => ({ ...s, organize: g }))}
          onNeedModels={onNeedModels}
        />
        <Group
          id="cz-handoff-target"
          title="新会话用"
          hint="接手交接说明继续做"
          value={state.target}
          accounts={accounts}
          models={models}
          memory={memory}
          defaults={defaults}
          disabled={busy}
          fromId={from.id}
          recommended={recommended}
          now={now}
          onChange={(g) => setState((s) => ({ ...s, target: g }))}
          onNeedModels={onNeedModels}
        />

        {running && (
          <p className="cz-handoff__running" role="status">
            <span className="cz-handoff__pulse" aria-hidden="true" />
            {HANDOFF_RUNNING_HINT}
          </p>
        )}
        {error && <p className="cz-acct-dlg__text cz-acct-dlg__text--error">{error}</p>}

        <div className="cz-acct-dlg__btns">
          <Button variant="ghost" onClick={close} disabled={busy}>取消</Button>
          <Button variant="primary" onClick={() => void confirm()} disabled={running} loading={busy}>{settings ? '保存' : '交给新会话'}</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
