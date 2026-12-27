import { useEffect, useRef, useState } from 'react';
import type { OptionalCap } from '@cosyee/shared';
import { ENGINE_NAME } from '../../core/engineNames';
import { Icon } from '../icons/Icon';
import { Button, Dialog, Select, type DialogHandle } from '../kit';
import { sameSwitchChoice, switchEngineChoices, type SwitchEngineChoice, type SwitchEngineInput } from './switchEngineChoices';
import './SwitchAccountDialog.css';
import './HandoffDialog.css';
import './SwitchEngineDialog.css';

const failureText = {
  'account-missing': '找不到目标账号', 'account-unavailable': '目标账号不可用', 'account-disabled': '目标账号已停用',
  'account-type': '账号与目标引擎不匹配', 'account-unbindable': '此账号不能用于会话', 'login-in-progress': '账号正在登录',
  'not-logged-in': '目标账号尚未登录', occupied: '目标账号正在使用中',
  'migration-cycle': '账号迁移记录异常', 'migration-broken': '找不到迁移后的账号',
  'place-missing': '请先设置账号位置', 'route-changed': '账号位置已变更，请重新选择',
  'vm-unsupported': '目标引擎不支持虚拟机', 'vm-stopped': '虚拟机未启动', 'vm-unavailable': '虚拟机不可用',
  'network-unavailable': '网络不可用', 'models-unavailable': '无法读取模型列表', 'model-missing': '找不到所选模型',
  'efforts-unavailable': '无法读取思考程度', 'effort-invalid': '模型不支持所选思考程度', 'target-changed': '目标已变更，请重新确认',
};
const capabilityText: Record<OptionalCap, string> = {
  steer: '插话', rewind: '回退', fork: '分叉', compact: '压缩', images: '图片', ask: '提问', plan: '计划模式',
  effort: '思考强度', quota: '额度', login: '登录', subagents: '子代理', background: '后台任务',
};

export type SwitchEnginePreflight = { target: SwitchEngineChoice } & (
  | { ok: false; reason: keyof typeof failureText }
  | { ok: true; losses: readonly { capability: OptionalCap }[] });

const progress = {
  waiting: '等待当前回合结束…',
  organizing: '正在整理说明…',
  checking: '正在检查目标引擎能否启动…',
  switching: '正在切换引擎…',
};

export type SwitchEngineState =
  | { phase: 'ready' | keyof typeof progress }
  | { phase: 'failed'; reason: string; attempt: number }
  | { phase: 'done'; summary: string };

export interface SwitchEngineDialogProps extends SwitchEngineInput {
  value: Partial<SwitchEngineChoice>;
  state: SwitchEngineState;
  /** 携带请求发出时的完整选择，不能用响应到达时的选择补填。 */
  preflight: SwitchEnginePreflight | null;
  onChange(value: Partial<SwitchEngineChoice>): void;
  /** 上层接收后回传进行中或失败状态；关闭窗口不取消操作。 */
  onConfirm(choice: SwitchEngineChoice): void;
  onCancel(): void;
  onClose(): void;
}

type Choices = ReturnType<typeof switchEngineChoices>;
const keyOf = (a?: SwitchEngineChoice['account']) => a ? `${a.place}:${a.id}` : '';

function AccountField({ label, options, selected, onPick }: {
  label: string;
  options: Choices['accounts'];
  selected: Choices['account'];
  onPick(account: SwitchEngineChoice['account']): void;
}) {
  const missing = selected && !options.some(o => keyOf(o.account) === keyOf(selected));
  return (
    <div className="cz-handoff__field">
      <span className="cz-handoff__label">{label}</span>
      <Select aria-label={label} size="sm" value={keyOf(selected)} placeholder={missing ? `${selected.id}（已不可用）` : '选择账号'} disabled={!options.length}
        options={options.map(o => ({ value: keyOf(o.account), disabled: !!o.reason,
          label: o.reason ? `${o.label}（${o.reason}）` : o.label }))}
        onValueChange={key => {
          const item = options.find(o => keyOf(o.account) === key);
          if (item && !item.reason) onPick(item.account);
        }} />
    </div>
  );
}

export function SwitchEngineDialog(props: SwitchEngineDialogProps) {
  const { from, value, state, preflight: result, onChange, onConfirm, onCancel, onClose } = props;
  const dialog = useRef<DialogHandle>(null);
  const sent = useRef(false);
  const [pending, setPending] = useState(false);
  const { phase } = state;
  const failedAttempt = state.phase === 'failed' ? state.attempt : undefined;
  const complete = state.phase === 'done' && !!state.summary.trim();
  useEffect(() => {
    sent.current = false;
    setPending(false);
    if (complete) dialog.current?.leave();
  }, [phase, complete, failedAttempt]);

  const c = switchEngineChoices(props, value);
  const preflight = result?.target && c.choice && sameSwitchChoice(result.target, c.choice) ? result : null;
  const reason = c.reason ?? (!preflight ? '正在检查目标账号…' : !preflight.ok ? failureText[preflight.reason] : undefined);
  const failure = state.phase === 'failed' && Object.hasOwn(failureText, state.reason)
    ? failureText[state.reason as keyof typeof failureText] : state.phase === 'failed' ? state.reason : '';
  const editing = phase === 'ready' || phase === 'failed';
  const cancelable = phase === 'waiting' || phase === 'organizing' || phase === 'checking';
  const change = (next: Partial<SwitchEngineChoice>) => {
    const resolved = switchEngineChoices(props, next);
    onChange(resolved.choice ?? next);
  };
  const cancel = () => {
    if (sent.current || !cancelable) return;
    sent.current = true;
    setPending(true);
    onCancel();
  };
  const confirm = () => {
    if (sent.current || !editing || !preflight?.ok || !c.choice) return;
    sent.current = true;
    setPending(true);
    onConfirm(c.choice);
  };

  return (
    <Dialog ref={dialog} title="更换引擎" size="lg" dismiss="outside" className="cz-switch-engine" onClose={onClose}
      footer={({ close }) => editing ? <>
        <Button onClick={close}>取消</Button>
        <Button variant="primary" onClick={confirm} disabled={!c.choice || !preflight?.ok || pending}>
          {phase === 'failed' ? '重试' : '确认更换'}
        </Button>
      </> : <>
        {phase !== 'done' && <Button disabled={!cancelable || pending} onClick={cancel}>取消切换</Button>}
        <Button onClick={close}>关闭</Button>
      </>}>
      <div className="cz-swacct__route">
        <span className="cz-swacct__from">{ENGINE_NAME[from.engine]}</span>
        <Icon name="arrow-right" size={14} className="cz-swacct__arrow" />
        <span className="cz-swacct__to">{ENGINE_NAME[c.engine] ?? c.engine}</span>
      </div>
      {editing ? <>
        <p className="cz-handoff__desc">会先整理一份说明，之前的细节会变少；会话编号和历史保留。</p>
        <div className="cz-handoff__cfg">
          <div className="cz-handoff__field">
            <span className="cz-handoff__label">目标引擎</span>
            <Select aria-label="目标引擎" size="sm" value={c.engine} placeholder={`${c.engine}（已不可用）`}
              options={c.engines.map(e => ({ value: e.id, disabled: !!e.reason,
                label: e.reason ? `${e.label}（${e.reason}）` : e.label }))}
              onValueChange={engine => change({ engine, organize: c.organize })} />
          </div>
          <AccountField label="目标账号" options={c.accounts} selected={c.account}
            onPick={account => change({ engine: c.engine, account, organize: c.organize })} />
          <div className="cz-handoff__field">
            <span className="cz-handoff__label">模型</span>
            <Select aria-label="模型" size="sm" value={c.model} disabled={!c.models.length} placeholder={c.model ? `${c.model}（已不可用）` : '选择模型'}
              options={c.models.map(m => ({ value: m.id, label: m.label, title: m.description }))}
              onValueChange={model => change({ ...value, model })} />
          </div>
          {(!!c.efforts.length || c.invalidEffort) && <div className="cz-handoff__field">
            <span className="cz-handoff__label">思考程度</span>
            <Select aria-label="思考程度" size="sm" value={c.effort} disabled={!c.efforts.length}
              placeholder={`${c.effort || '空值'}（已不可用）`}
              options={c.efforts.map(e => ({ value: e.id, label: e.label }))}
              onValueChange={effort => change({ ...value, effort })} />
          </div>}
        </div>
        <AccountField label="整理说明的账号" options={c.organizers} selected={c.organize}
          onPick={organize => change({ ...value, organize })} />
        {preflight?.ok && !!preflight.losses.length && <p className="cz-handoff__warn"><Icon name="alert" size={15} />
          目标引擎不支持：{preflight.losses.map(item => capabilityText[item.capability]).join('、')}</p>}
        {reason && reason !== failure && <p className="cz-handoff__desc" role="status">{reason}</p>}
        {state.phase === 'failed' && <p className="cz-handoff__err" role="alert">
          切换失败，仍在原引擎。{failure}。可以重试或更换整理账号。
        </p>}
      </> : phase === 'done' ? !complete && <p role="alert" className="cz-handoff__err">缺少整理说明，无法确认切换结果。</p>
        : <p role="status" className="cz-handoff__running"><span className="cz-handoff__pulse" aria-hidden />{progress[phase]}</p>}
    </Dialog>
  );
}
