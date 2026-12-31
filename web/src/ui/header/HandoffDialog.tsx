// 手动交接和到点交接设置共用一张表单。来源只读，模型目录和额度只跟随新会话的选择。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Effort, HandoffChoice, HandoffPref, SessionConfig } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, Dialog, Select, type DialogHandle } from '../kit';
import type { EngineId } from '../../core/api';
import { fitMainEffort, initialEffort, mainEffortOptions, usesAccountCatalog, usesDynamicCatalog } from '../../core/effort';
import { ENGINE_NAME } from '../../core/engineNames';
import { DraftEnginePicker, type EngineCatalog } from '../composer/DraftEnginePicker';
import { defaultModelConfig, useLiveQuota, type AccountModelSource } from './SwitchAccountDialog';
import { accountAvail, recommendAccount, type AvailQuota } from './accountAvail';
import { AccountAvailRow } from './AccountAvailRow';
import { handoffDefaults } from './handoffDefaults';
import { NO_MODEL_SOURCE, effortSelectHint, effortSelectLabel, modelOptionList } from './modelPick';
import './HandoffDialog.css';

export interface HandoffAccountOption {
  id: string;
  label: string;
  /** undefined = 还在读；null = 没有额度信息（API Key 账号、Pi 等） */
  quota?: AvailQuota | null;
  disabled?: boolean;
  note?: string;
}

export interface HandoffTargetSource {
  /** null = 账号列表还在读 */
  accounts: HandoffAccountOption[] | null;
  models?: Record<string, AccountModelSource | undefined>;
  memory?: Record<string, SessionConfig>;
  defaults: SessionConfig;
  onNeedModels?: (account: string) => void;
  onRefreshQuota?: () => void;
}

export interface HandoffDialogProps extends HandoffTargetSource {
  sourceEngine?: EngineId;
  /** 其它引擎的可选数据；不传时使用原引擎，不展示引擎切换。 */
  targets?: Partial<Record<EngineId, HandoffTargetSource>>;
  engines?: EngineCatalog;
  /** id 是来源账号（偏好键），label 是只读的来源会话名。 */
  from: { id: string; label: string };
  accounts: HandoffAccountOption[];
  pref?: HandoffPref | null;
  /** 同账号的动态目录未读时，可作为新会话模型的回退值。 */
  session?: Partial<SessionConfig> | null;
  running: boolean;
  delegatesRunning?: number | null;
  mode?: 'run' | 'settings';
  onConfirm: (r: HandoffPref) => Promise<void> | void;
  onClose: () => void;
}

/** 换账号时清空模型和档位，之后按该账号的目录和记忆解析。 */
type TargetSelection = { engine: EngineId; account: string; model?: string; effort?: Effort };
const NO_TARGET: HandoffTargetSource = { accounts: null, defaults: { model: '', effort: 'medium' } };

function defaultAccount(list: HandoffTargetSource['accounts'], current?: string) {
  if (!list) return '';
  if (current && list.some(a => a.id === current && !a.disabled)) return current;
  return recommendAccount(list, null) ?? list.find(a => !a.disabled)?.id ?? '';
}

/** 展示、校验和提交共用同一个解析结果。 */
function resolveTarget(choice: TargetSelection, { models, memory, defaults }: HandoffTargetSource): HandoffChoice {
  const { engine, account } = choice;
  const src = models?.[account] ?? NO_MODEL_SOURCE;
  // Pi 目录未知时只沿用该账号的实际选择，不从全局占位配置补模型或档位。
  if (usesDynamicCatalog(engine) && !Array.isArray(src.list)) {
    const known = choice.model ? choice : memory?.[account];
    return { account, model: known?.model ?? '', ...(known?.effort ? { effort: known.effort } : {}) };
  }
  // 非账号目录按精确 ID 校验，回落时优先目录默认项。
  const list = !usesAccountCatalog(engine) && src.list?.length
    ? [...src.list].sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault))
    : undefined;
  const base = defaultModelConfig(account, memory, defaults, list ? { ...src, list } : src, engine);
  const useBase = !choice.model || (list && !list.some(m => m.value === choice.model));
  let model = useBase ? base.model : choice.model!;
  if (useBase && list && !list.some(m => m.value === model)) model = list[0]!.value;
  const effort = fitMainEffort(engine, useBase ? base.effort : choice.effort ?? base.effort, model, src.list);
  return { account, model, ...(effort ? { effort } : {}) };
}

function TargetFields({ target, engine, source, current, busy, onChange }: {
  target: HandoffChoice;
  engine: EngineId;
  source: HandoffTargetSource;
  current?: string;
  busy: boolean;
  onChange: (choice: TargetSelection) => void;
}) {
  const { accounts, models, onNeedModels, onRefreshQuota } = source;
  const { account, model, effort } = target;
  const now = useLiveQuota(onRefreshQuota);
  const acc = accounts?.find(a => a.id === account && !a.disabled);
  const src = models?.[account] ?? NO_MODEL_SOURCE;
  const loading = !!models?.[account]?.loading;
  const dynamic = usesDynamicCatalog(engine);
  const missing = !usesAccountCatalog(engine) && !Array.isArray(src.list);
  const empty = !usesAccountCatalog(engine) && src.list?.length === 0;
  const modelOptions = useMemo(() => missing || empty ? [] : modelOptionList(src, model, engine), [missing, empty, src, model, engine]);
  const efforts = missing || empty ? [] : mainEffortOptions(engine, model, src.list, 'select');

  if (!accounts) return <p className="cz-handoff__note" role="status">正在读取账号…</p>;
  if (!acc) return (
    <p className="cz-handoff__warn" role="alert">
      <Icon name="alert" size={14} />
      <span>没有可用的 {ENGINE_NAME[engine]} 账号，先在账号管理里登录或启用一个。</span>
    </p>
  );
  const recommended = recommendAccount(accounts, current, now);
  const avail = accountAvail(acc, now);
  const { remain, bottleneck } = avail;
  return (
    <>
      <div className="cz-handoff__field">
        <span className="cz-handoff__label">账号</span>
        <Select
          aria-label="新会话用账号"
          className="cz-handoff__acct"
          contentClassName="cz-handoff__accounts"
          value={account}
          disabled={busy}
          options={accounts.map(a => ({ value: a.id, label: a.label, disabled: a.disabled }))}
          onValueChange={account => onChange({ engine, account })}
          renderValue={() => <AccountAvailRow compact label={acc.label} avail={avail} note={acc.note} current={account === current} now={now} />}
          renderOption={o => {
            const a = accounts.find(x => x.id === o.value)!;
            return <AccountAvailRow label={a.label} avail={accountAvail(a, now)} note={a.note} current={a.id === current} recommended={a.id === recommended} now={now} />;
          }}
        />
        {remain !== null && remain < 5 && (
          <p className="cz-handoff__warn" role="alert">
            <Icon name="alert" size={14} />
            <span>{bottleneck ? `${bottleneck.label} ` : ''}额度{remain > 0 ? `仅剩 ${remain}%` : '已用尽'}，建议更换账号。</span>
          </p>
        )}
      </div>
      <div className="cz-handoff__field">
        <span className="cz-handoff__label">模型</span>
        {empty || (missing && !onNeedModels && (dynamic || !model)) ? (
          <p className="cz-handoff__note" role="status">{empty ? '该账号暂无可用模型' : '正在加载模型…'}</p>
        ) : (
          <Select
            aria-label="新会话用模型"
            contentClassName="cz-handoff__models"
            value={missing ? '' : model}
            placeholder={model || (loading ? '正在加载模型…' : '选择模型')}
            disabled={busy || loading || (missing && !onNeedModels)}
            onOpenChange={open => { if (open) onNeedModels?.(account); }}
            options={missing ? [{ value: 'loading', label: '正在加载模型…', disabled: true }] : modelOptions.map(o => ({
              value: o.id,
              label: o.label,
              ...(dynamic && o.description && o.description !== o.label ? { title: o.description } : {}),
            }))}
            onValueChange={model => onChange({ engine, account, model, effort: fitMainEffort(engine, effort ?? initialEffort(engine), model, src.list) })}
            renderOption={o => {
              const desc = !dynamic && modelOptions.find(x => x.id === o.value)?.description;
              return <span>{desc ? `${o.label} · ${desc}` : o.label}</span>;
            }}
          />
        )}
        {missing && !model && !loading && onNeedModels && (
          <p className="cz-handoff__note" role="status">请展开模型列表并选择模型。</p>
        )}
      </div>
      {efforts.length > 0 && (
        <div className="cz-handoff__field">
          <span className="cz-handoff__label">思考程度</span>
          <Select
            aria-label="新会话用思考程度"
            value={effort ?? ''}
            disabled={busy || loading}
            options={efforts.map(e => ({
              value: e.id,
              label: dynamic
                ? effortSelectLabel(e)
                : e.disabled
                  ? `${e.label}（${e.reason ?? '暂不支持'}）`
                  : e.description && e.description !== e.label ? `${e.label} · ${e.description}` : e.label,
              ...(dynamic ? { title: effortSelectHint(e) } : {}),
              disabled: e.disabled,
            }))}
            onValueChange={v => onChange({ engine, account, model, effort: v as Effort })}
            renderOption={dynamic ? o => <span>{o.label}</span> : undefined}
          />
        </div>
      )}
    </>
  );
}

export function HandoffDialog(props: HandoffDialogProps) {
  const { from, pref, session, models, memory, defaults, running, mode, onConfirm, onClose, sourceEngine = 'claude', targets, engines } = props;
  const settings = mode === 'settings';
  const submitting = useRef(false);
  const dialogRef = useRef<DialogHandle>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<TargetSelection>(() => {
    const { target } = handoffDefaults({ engine: sourceEngine, from: from.id, pref, session, memory, defaults, models });
    return { ...target, engine: targets ? target.engine ?? sourceEngine : sourceEngine };
  });
  const { engine } = choice;
  const same = engine === sourceEngine;
  const current = same ? from.id : undefined;
  const source = same ? props : targets?.[engine] ?? NO_TARGET;
  const { accounts } = source;
  const usable = accounts?.some(a => a.id === choice.account && !a.disabled);
  // 异步列表未到时保留记忆；确定账号失效后再回退，不能把旧模型带到另一个账号。
  useEffect(() => {
    if (!accounts || usable) return;
    const account = defaultAccount(accounts, current);
    if (account && account !== choice.account) setChoice({ engine, account });
  }, [accounts, usable, current, choice.account, engine]);
  const switchEngine = (next: EngineId) => {
    if (next === engine) return;
    const own = next === sourceEngine;
    const list = own ? props.accounts : targets?.[next]?.accounts ?? null;
    setChoice({ engine: next, account: defaultAccount(list, own ? from.id : undefined) });
  };

  const target = resolveTarget(choice, source);
  const list = source.models?.[target.account]?.list;
  // 目录未读时可沿用已有模型，明确为空时不能提交。来源引擎和账号不参与目标校验。
  const blocked = !usable || !target.model.trim() || (!usesAccountCatalog(engine) && list?.length === 0)
    || (usesDynamicCatalog(engine) && !list && !source.onNeedModels);
  const confirm = async () => {
    if (submitting.current || blocked) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await onConfirm({ target: targets ? { ...target, engine } : target });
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
      title={settings ? '交给新会话 · 设置' : '交给新会话'}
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
          {settings ? '到点或点击「立即执行」时，使用以下设置交接。' : '新会话将继续当前任务，无需等待子代理完成。'}
        </p>
        <p className="cz-handoff__from">
          <span className="cz-handoff__from-cap">当前会话</span>
          <span className="cz-handoff__from-name" title={from.label}>{from.label}</span>
        </p>
      </div>
      <fieldset className="cz-handoff__target" aria-label="新会话设置" disabled={busy}>
        {targets && (
          <div className="cz-handoff__field">
            <span className="cz-handoff__label">新会话引擎</span>
            <DraftEnginePicker className="cz-handoff__engine" size="md" value={engine} onChange={switchEngine} engines={engines} />
          </div>
        )}
        <TargetFields key={engine} target={target} engine={engine} source={source} current={current} busy={busy} onChange={setChoice} />
      </fieldset>
      {!settings && running && (
        <p className="cz-handoff__running" role="status">
          <span className="cz-handoff__pulse" aria-hidden="true" />主会话到达安全点后自动交接。
        </p>
      )}
      {error && <p className="cz-handoff__err" role="alert">{error}</p>}
    </Dialog>
  );
}
