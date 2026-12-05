// 「交给新会话」确认框：先用「整理用」的账号 / 模型把未完成的工作写成交接说明，再交给「新会话用」的账号 / 模型继续。
// 两组各有账号（带剩余额度）、模型、思考程度下拉；模型按账号取，默认值规则见 handoffDefaults。
// 会话正在执行时不能交接（主按钮灰掉并提示），错误显示在框内。
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clampEffort, effortsFor, type Effort, type HandoffChoice, type HandoffPref, type SessionConfig, type UsageInfo } from '@cosyee/shared';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { Icon } from '../icons/Icon';
import { Button } from '../kit';
import { defaultModelConfig, lowText, lowestWindow, remainPct, type AccountModelSource } from './SwitchAccountDialog';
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
  /** 会话正在执行：不能交接 */
  running: boolean;
  onConfirm: (r: HandoffRequest) => Promise<void> | void;
  onClose: () => void;
}

/** 一组里用户选的值：model / effort 为空 = 取该账号的默认值（模型列表读到后跟着变） */
interface GroupState {
  account: string;
  model?: string;
  effort?: Effort;
}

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

function optionText(a: HandoffAccountOption): string {
  if (a.disabled) return `${a.label}（${a.note ?? '不可用'}）`;
  if (a.quota === undefined) return a.label;
  const r = remainPct(a.quota);
  return r === null ? `${a.label} · 无额度信息` : `${a.label} · 余 ${r}%`;
}

function Group({
  id,
  title,
  hint,
  value,
  accounts,
  models,
  memory,
  defaults,
  disabled,
  onChange,
  onNeedModels,
}: {
  id: string;
  title: string;
  hint: string;
  value: GroupState;
  accounts: HandoffAccountOption[];
  models: HandoffDialogProps['models'];
  memory: HandoffDialogProps['memory'];
  defaults: SessionConfig;
  disabled: boolean;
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
  const remain = remainPct(acc?.quota);
  const low = remain !== null && remain < LOW_PCT;
  return (
    <fieldset className="cz-handoff__group" disabled={disabled}>
      <legend className="cz-handoff__legend">{title}</legend>
      <p className="cz-handoff__hint">{hint}</p>
      <label className="cz-handoff__field cz-handoff__field--wide">
        <span className="cz-handoff__label">账号</span>
        <select
          id={`${id}-account`}
          className="ui-select ui-select--sm"
          aria-label={`${title}账号`}
          value={value.account}
          onChange={(e) => onChange({ account: e.target.value })}
        >
          {accounts.map((a) => (
            <option key={a.id} value={a.id} disabled={a.disabled && a.id !== value.account}>{optionText(a)}</option>
          ))}
        </select>
      </label>
      <div className="cz-handoff__cfg">
        <label className="cz-handoff__field">
          <span className="cz-handoff__label">模型</span>
          <select
            className="ui-select ui-select--sm"
            aria-label={`${title}模型`}
            value={eff.model}
            disabled={loading}
            onChange={(e) => {
              const model = e.target.value;
              onChange({ account: value.account, model, effort: clampEffortFor(eff.effort ?? 'medium', model, src) });
            }}
          >
            {modelOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </label>
        {effortOptions.length > 0 && (
          <label className="cz-handoff__field">
            <span className="cz-handoff__label">思考程度</span>
            <select
              className="ui-select ui-select--sm"
              aria-label={`${title}思考程度`}
              value={eff.effort ?? ''}
              disabled={loading}
              onChange={(e) => onChange({ account: value.account, model: eff.model, effort: e.target.value as Effort })}
            >
              {effortOptions.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
            </select>
          </label>
        )}
      </div>
      {low && (
        <p className="cz-handoff__warn" role="alert">
          <Icon name="alert" size={14} />
          <span>{lowText(acc!.label, lowestWindow(acc!.quota), remain!)}</span>
        </p>
      )}
    </fieldset>
  );
}

export function HandoffDialog({ from, accounts, pref, session, models, memory, defaults, onNeedModels, running, onConfirm, onClose }: HandoffDialogProps) {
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
      if (e.key === 'Escape' && !busy) {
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
          <div id="cz-handoff-title" className="cz-acct-dlg__title">交给新会话</div>
          <p className="cz-handoff__desc">先用整理用的模型把未完成的工作写成交接说明，再交给新会话继续。</p>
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
          <Button variant="primary" onClick={() => void confirm()} disabled={running} loading={busy}>交给新会话</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
