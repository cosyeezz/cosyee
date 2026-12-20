// 「交给新会话」确认框：先用「整理用」的账号 / 模型把未完成的工作写成交接说明，再交给「新会话用」的账号 / 模型继续。
// 两组各有账号（写明能不能用与各窗口剩余，打开期间定时刷新额度）、模型、思考程度下拉；模型按账号取，默认值规则见 handoffDefaults。
// 「新会话用」可切换引擎类型（Claude / Agy / Pi / Codex），账号 / 模型 / 思考程度跟着换成该类型的；「整理用」始终是原会话类型。
// 有活跃委派时可先请求收尾；其它阻塞原因和提交错误显示在框内。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Effort, HandoffChoice, HandoffPref, SessionConfig } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, Dialog, Select, type DialogHandle } from '../kit';
import type { EngineId } from '../../core/api';
import { modelAvailable } from '../../app/useDraftModelMemory';
import { DraftEnginePicker, ENGINE_ITEMS } from '../composer/DraftEnginePicker';
import { defaultModelConfig, lowText, useLiveQuota, type AccountModelSource } from './SwitchAccountDialog';
import { accountAvail, recommendAccount, type AvailQuota } from './accountAvail';
import { AccountAvailRow } from './AccountAvailRow';
import { handoffDefaults } from './handoffDefaults';
import {
  NO_MODEL_SOURCE, clampEffortFor, effortOptionList, effortSelectHint, effortSelectLabel, modelOptionList,
} from './modelPick';
import './HandoffDialog.css';

export interface HandoffAccountOption {
  id: string;
  label: string;
  /** undefined = 还在读；null = 没有额度信息（API Key 账号、Pi 等）；非 Claude 引擎传统一的额度窗口 */
  quota?: AvailQuota | null;
  disabled?: boolean;
  /** 不可选的原因（未登录等） */
  note?: string;
}

export interface HandoffRequest {
  organize: HandoffChoice;
  target: HandoffChoice;
}

/** 「新会话用」某个引擎类型的可选数据 */
export interface HandoffTargetSource {
  /** null = 账号列表还在读 */
  accounts: HandoffAccountOption[] | null;
  models?: Record<string, AccountModelSource | undefined>;
  memory?: Record<string, SessionConfig> | undefined;
  defaults: SessionConfig;
  onNeedModels?: (account: string) => void;
  onRefreshQuota?: () => void;
}

export interface HandoffDialogProps {
  /** 原会话的引擎类型（「整理用」只能用它） */
  sourceEngine?: EngineId;
  /** 「新会话用」其它引擎类型的数据；给了才显示类型切换（原类型用 accounts / models / memory / defaults） */
  targets?: Partial<Record<EngineId, HandoffTargetSource>>;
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
  /** 展开模型下拉时读取对应组当前账号的模型列表 */
  onNeedModels?: (account: string) => void;
  /** 主轮执行中且没有活跃委派时不能交接（settings 模式不受限） */
  running: boolean;
  /** null 表示侧栏未订阅的忙碌会话，只能说明可能会请求收尾 */
  delegatesRunning?: number | null;
  /** 即使有活跃委派也需要先处理的状态 */
  blocker?: keyof typeof BLOCKING_HINTS;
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
const NO_TARGET: HandoffTargetSource = { accounts: null, defaults: { model: '', effort: 'medium' } };
const engineLabel = (e: EngineId) => ENGINE_ITEMS.find((x) => x.value === e)?.label ?? e;
export const HANDOFF_RUNNING_HINT = '会话正在执行，停下后再交接';
const BLOCKING_HINTS = {
  handoff: '本会话正在交接，请勿重复提交',
  compressing: '会话正在压缩，完成后再交接',
  switching: '正在切换账号，完成后再交接',
  background: '还有其他后台任务在运行，结束后再交接',
  queued: '还有排队消息，处理完后再交接',
};

/** 某组当前生效的账号 / 模型 / 思考程度（思考程度按模型收敛） */
export function resolveGroup(
  g: GroupState,
  models: HandoffDialogProps['models'],
  memory: HandoffDialogProps['memory'],
  defaults: SessionConfig,
  engine?: EngineId,
): HandoffChoice {
  const src = models?.[g.account] ?? NO_MODEL_SOURCE;
  const base = defaultModelConfig(g.account, memory, defaults, src, engine);
  // Pi 目录未知时只沿用本组或该账号的记忆，不从全局占位配置补模型或档位。
  if (engine === 'pi' && !Array.isArray(src.list)) {
    const known = g.model ? g : memory?.[g.account];
    return { account: g.account, model: known?.model ?? '', ...(known?.effort ? { effort: known.effort } : {}) };
  }
  // 初值为空或 Pi 模型已移除时，模型和强度一起回落。
  const useBase = !g.model || (engine === 'pi' && modelAvailable(g.model, src, engine) === false);
  const model = useBase ? base.model : g.model!;
  const effort = clampEffortFor(useBase ? base.effort : g.effort ?? base.effort, model, src, engine);
  return { account: g.account, model, ...(effort ? { effort } : {}) };
}

export function HandoffGroup({
  id,
  title,
  hint,
  head,
  notice,
  value,
  accounts,
  models,
  memory,
  defaults,
  engine,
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
  /** 放在提示语下面、账号上面（「新会话用」的类型切换） */
  head?: ReactNode;
  /** 给了就不显示账号 / 模型选择，只显示这句（账号还在读、该类型没有可用账号） */
  notice?: { tone: 'muted' | 'warn'; text: string } | null;
  value: GroupState;
  accounts: HandoffAccountOption[];
  models: HandoffDialogProps['models'];
  memory: HandoffDialogProps['memory'];
  defaults: SessionConfig;
  engine?: EngineId;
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
  const eff = resolveGroup(value, models, memory, defaults, engine);
  const pi = engine === 'pi';
  const dynamic = !!engine && engine !== 'claude';
  const missing = dynamic && !Array.isArray(src.list);
  const empty = dynamic && src.list?.length === 0;
  const modelOptions = useMemo(() => missing || empty ? [] : modelOptionList(src, eff.model, engine), [missing, empty, src, eff.model, engine]);
  const effortOptions = missing || empty ? [] : effortOptionList(eff.model, src, engine);
  const avail = acc ? accountAvail(acc, now) : null;
  const remain = avail?.remain ?? null;
  const low = remain !== null && remain < LOW_PCT;
  const prefix = title ?? '';
  return (
    <fieldset className="cz-handoff__group" disabled={disabled}>
      {title && <legend className="cz-handoff__legend">{title}</legend>}
      {hint && <p className="cz-handoff__hint">{hint}</p>}
      {head}
      {notice ? (
        notice.tone === 'warn' ? (
          <p className="cz-handoff__warn" role="alert">
            <Icon name="alert" size={14} />
            <span>{notice.text}</span>
          </p>
        ) : (
          <p className="cz-handoff__note" role="status">{notice.text}</p>
        )
      ) : (<>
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
        {empty || (missing && !onNeedModels && (pi || !eff.model)) ? (
          <p className="cz-handoff__note" role="status">{empty ? '该账号暂无可用模型' : '正在加载模型…'}</p>
        ) : (<>
          <div className="cz-handoff__field">
            <span className="cz-handoff__label">模型</span>
            <Select
              size="sm"
              aria-label={`${prefix}模型`}
              value={missing ? '' : eff.model}
              placeholder={eff.model || (loading ? '正在加载模型…' : '选择模型')}
              disabled={disabled || !acc || acc.disabled || loading || (missing && !onNeedModels)}
              onOpenChange={(open) => { if (open && value.account) onNeedModels?.(value.account); }}
              options={missing ? [{ value: 'loading', label: '正在加载模型…', disabled: true }] : modelOptions.map((o) => ({
                value: o.id,
                label: o.label,
                ...(pi && o.description && o.description !== o.label ? { title: o.description } : {}),
              }))}
              onValueChange={(model) => onChange({ account: value.account, model, effort: clampEffortFor((eff.effort ?? (engine === 'codex' ? 'default' : 'medium')) as Effort, model, src, engine) })}
              renderOption={(o) => {
                const desc = modelOptions.find((x) => x.id === o.value)?.description;
                if (pi) return <span>{o.label}</span>;
                return desc ? <span>{o.label} · {desc}</span> : <span>{o.label}</span>;
              }}
            />
            {missing && !eff.model && !loading && onNeedModels && (
              <p className="cz-handoff__note" role="status">请展开模型列表并选择模型。</p>
            )}
          </div>
          {effortOptions.length > 0 && (
            <div className="cz-handoff__field">
              <span className="cz-handoff__label">思考程度</span>
              <Select
                size="sm"
                aria-label={`${prefix}思考程度`}
                value={eff.effort ?? ''}
                disabled={disabled || loading}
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
                onValueChange={(v) => onChange({ account: value.account, model: eff.model, effort: v as Effort })}
                renderOption={pi ? (o) => {
                  return <span>{o.label}</span>;
                } : undefined}
              />
            </div>
          )}
        </>)}
      </div>
      {low && (
        <p className="cz-handoff__warn" role="alert">
          <Icon name="alert" size={14} />
          <span>{lowText(acc!.label, avail!.bottleneck, remain!, now)}</span>
        </p>
      )}
      </>)}
    </fieldset>
  );
}
const Group = HandoffGroup;

export function HandoffDialog({ from, accounts, pref, session, models, memory, defaults, onNeedModels, running, delegatesRunning = 0, blocker, mode = 'run', onRefreshQuota, onConfirm, onClose, sourceEngine = 'claude', targets }: HandoffDialogProps) {
  const settings = mode === 'settings';
  const reason = settings ? null : blocker ? BLOCKING_HINTS[blocker]
    : running && delegatesRunning === 0 ? HANDOFF_RUNNING_HINT : null;
  const wrapHint = delegatesRunning === null ? '如有子代理在工作，将先请它们收尾'
    : delegatesRunning > 0 ? `将请 ${delegatesRunning} 个子代理先收尾` : null;
  const submitting = useRef(false);
  const dialogRef = useRef<DialogHandle>(null);

  // 「新会话用」的引擎类型：记忆里有就用记忆的（没给其它类型的数据时只能是原类型）
  const [init] = useState(() => handoffDefaults({ engine: sourceEngine, from: from.id, pref, session, memory, defaults, models }));
  const [targetEngine, setTargetEngine] = useState<EngineId>(() => (targets ? init.target.engine ?? sourceEngine : sourceEngine));
  const same = targetEngine === sourceEngine;
  const own: HandoffTargetSource = { accounts, models, memory, defaults, onNeedModels, onRefreshQuota };
  const tgt = same ? own : targets?.[targetEngine] ?? NO_TARGET;
  const tgtAccounts = tgt.accounts;

  const now = useLiveQuota(() => {
    onRefreshQuota?.();
    if (!same) tgt.onRefreshQuota?.();
  });
  useEffect(() => {
    if (!same) tgt.onRefreshQuota?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetEngine]);
  const recommended = useMemo(() => recommendAccount(accounts, from.id, now), [accounts, from.id, now]);
  const tgtRecommended = useMemo(
    () => (same ? recommended : recommendAccount(tgtAccounts ?? [], null, now)),
    [same, recommended, tgtAccounts, now],
  );

  // 记忆里的账号被停用 / 未登录时落回原账号，再不行取第一个可用账号
  const usableIn = (list: HandoffAccountOption[] | null, id: string) => !!list?.some((a) => a.id === id && !a.disabled);
  const fallback = usableIn(accounts, from.id) ? from.id : accounts.find((a) => !a.disabled)?.id ?? from.id;
  // 某类型默认选哪个账号：原类型优先原账号，其它类型取额度最多的，再不行第一个可用账号；列表没读到 / 没有可用账号为空
  const pickAccount = (e: EngineId, list: HandoffAccountOption[] | null): string => {
    if (!list) return '';
    if (e === sourceEngine && usableIn(list, from.id)) return from.id;
    return recommendAccount(list, null, Date.now()) ?? list.find((a) => !a.disabled)?.id ?? '';
  };
  const [state, setState] = useState<{ organize: GroupState; target: GroupState }>(() => {
    const fix = (c: HandoffChoice, list: HandoffAccountOption[] | null, alt: string): GroupState =>
      usableIn(list, c.account) ? { account: c.account, model: c.model, effort: c.effort } : { account: alt };
    const t = init.target;
    return {
      organize: fix(init.organize, accounts, fallback),
      target: same
        ? fix(t, accounts, fallback)
        : tgtAccounts ? fix(t, tgtAccounts, pickAccount(targetEngine, tgtAccounts)) : { account: t.account, model: t.model, effort: t.effort },
    };
  });
  // 目标类型的账号列表读到后，选中的账号在里面不可用（换了类型 / 记忆失效）就换成该类型的默认账号
  useEffect(() => {
    if (!tgtAccounts || usableIn(tgtAccounts, state.target.account)) return;
    const account = pickAccount(targetEngine, tgtAccounts);
    if (account !== state.target.account) setState((s) => ({ ...s, target: { account } }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tgtAccounts, targetEngine, state.target.account]);
  const switchEngine = (e: EngineId) => {
    if (e === targetEngine) return;
    setTargetEngine(e);
    const list = e === sourceEngine ? accounts : targets?.[e]?.accounts ?? null;
    setState((s) => ({ ...s, target: { account: pickAccount(e, list) } }));
  };

  const tgtUsable = !!tgtAccounts?.some((a) => !a.disabled);
  const notice: { tone: 'muted' | 'warn'; text: string } | null = !tgtAccounts
    ? { tone: 'muted', text: '正在读取账号…' }
    : !tgtUsable
      ? { tone: 'warn', text: `没有可用的 ${engineLabel(targetEngine)} 账号，先在账号管理里登录或启用一个。` }
      : null;
  // 交接必须有两个实际模型。目录未知可沿用已有值，明确为空则不能提交。
  const modelBlocked = (engine: EngineId, source: HandoffTargetSource, group: GroupState) => {
    const list = source.models?.[group.account]?.list;
    if (engine !== 'claude' && list?.length === 0) return true;
    if (engine === 'pi' && !list && !source.onNeedModels) return true;
    return !(group.model || resolveGroup(group, source.models, source.memory, source.defaults, engine).model).trim();
  };
  const blocked = !!reason || !!notice || !usableIn(accounts, state.organize.account) || !usableIn(tgtAccounts, state.target.account)
    || modelBlocked(sourceEngine, own, state.organize) || modelBlocked(targetEngine, tgt, state.target);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    if (submitting.current || blocked) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const target = resolveGroup(state.target, tgt.models, tgt.memory, tgt.defaults, targetEngine);
      await onConfirm({
        organize: resolveGroup(state.organize, models, memory, defaults, sourceEngine),
        target: targets ? { ...target, engine: targetEngine } : target,
      });
      dialogRef.current?.leave();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog
      ref={dialogRef}
      title={settings ? '整理到新会话执行 · 设置' : '交给新会话'}
      size="lg"
      dismiss="outside"
      busy={busy}
      className="cz-handoff"
      onClose={onClose}
      footer={({ close }) => (
        <>
          <Button onClick={close} disabled={busy}>取消</Button>
          <Button variant="primary" onClick={() => void confirm()} disabled={blocked} loading={busy}>
            {settings ? '保存' : '交给新会话'}
          </Button>
        </>
      )}
    >
      <div className="cz-handoff__head">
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
        hint={targets ? `读本会话、写交接说明（只能用 ${engineLabel(sourceEngine)} 账号）` : '读本会话、写交接说明'}
        value={state.organize}
        accounts={accounts}
        models={models}
        memory={memory}
        defaults={defaults}
        engine={sourceEngine}
        disabled={busy}
        fromId={from.id}
        recommended={recommended}
        now={now}
        onChange={(g) => setState((s) => ({ ...s, organize: g }))}
        onNeedModels={onNeedModels}
      />
      <Group
        key={targetEngine}
        id="cz-handoff-target"
        title="新会话用"
        hint="接手交接说明继续做"
        head={targets && (
          <div className="cz-handoff__field">
            <span className="cz-handoff__label">类型</span>
            <div className="cz-handoff__engine">
              <DraftEnginePicker value={targetEngine} onChange={switchEngine} />
            </div>
          </div>
        )}
        notice={notice}
        value={state.target}
        accounts={tgtAccounts ?? []}
        models={tgt.models}
        memory={tgt.memory}
        defaults={tgt.defaults}
        engine={targetEngine}
        disabled={busy}
        fromId={same ? from.id : undefined}
        recommended={tgtRecommended}
        now={now}
        onChange={(g) => setState((s) => ({ ...s, target: g }))}
        onNeedModels={state.target.account ? tgt.onNeedModels : undefined}
      />

      {!settings && (reason || wrapHint) && (
        <p className="cz-handoff__running" role="status">
          <span className="cz-handoff__pulse" aria-hidden="true" />
          {reason ?? `${wrapHint}，最多等待 2 分钟。已发出的收尾消息无法撤回。`}
        </p>
      )}
      {error && <p className="cz-handoff__err" role="alert">{error}</p>}
    </Dialog>
  );
}
