import type {
  AccountRef, CapabilityDecl, EngineAccountInfo, EngineDescriptor, EngineModel, EngineType,
} from '@cosyee/shared';
import { Button, Row, SegmentedControl, Select, Stack, Text } from '../ui/kit';
import { canUse, EngineIdentity } from './EngineDisplay';
import { useEngineAccounts, useEngineModels } from './queries';

interface EnginePickerProps {
  engines: readonly EngineDescriptor[];
  value?: EngineType;
  onChange: (type: EngineType) => void;
  compact?: boolean;
  label?: string;
}

/** 同一机器的一份目录。保留未安装的引擎及原因，不替用户选择别的引擎。 */
export function EnginePicker({ engines, value, onChange, compact, label = '会话引擎' }: EnginePickerProps) {
  const byType = new Map(engines.map((engine) => [engine.type, engine]));
  if (!compact && engines.length >= 2 && engines.length <= 5 &&
    engines.every((e) => e.available && e.label.length <= 10) && (!value || byType.has(value))) {
    return (
      <SegmentedControl
        size="sm" aria-label={label} value={value ?? ''} onChange={onChange}
        items={engines.map((engine) => ({ value: engine.type, label: <EngineIdentity engine={engine} /> }))}
      />
    );
  }
  const selected = value ? byType.get(value) : undefined;
  return (
    <Select
      aria-label={label} size="sm" value={value ?? ''} onValueChange={onChange} disabled={!engines.length}
      options={engines.map((e) => ({ value: e.type, label: e.label, disabled: !e.available }))}
      renderValue={() => value
        ? <EngineIdentity engine={selected} fallback={value} />
        : engines.length ? '选择引擎' : '暂无引擎'}
      renderOption={(option) => {
        const engine = byType.get(option.value)!;
        return (
          <span className="engine-option">
            <EngineIdentity engine={engine} />
            {!engine.available && <span>{engine.reason || '暂不可用'}</span>}
          </span>
        );
      }}
    />
  );
}

const accountState = {
  'auth-required': '需登录', disabled: '已停用', unknown: '状态未知', ready: '',
};

/** 账号身份由机器、引擎类型和账号 id 共同决定，不能只按 accountId 匹配。 */
export function accountKey(ref: AccountRef) {
  return `acct:${JSON.stringify([ref.machine, ref.type, ref.accountId])}`;
}

export function EngineAccountPicker({ accounts, value, onChange }: {
  accounts: EngineAccountInfo[];
  value?: AccountRef;
  onChange: (account?: AccountRef) => void;
}) {
  // 默认选择是独立选项，不把服务端推荐的账号固化成显式选择。
  const options = accounts.map(({ ref, label, state, group, isDefault }) => ({
    value: accountKey(ref),
    label: [label, group, isDefault && '默认', accountState[state]].filter(Boolean).join(' · '),
    disabled: state !== 'ready',
  }));
  return (
    <Select
      aria-label="执行账号" value={value ? accountKey(value) : 'default'} placeholder="原账号不可用"
      options={[{ value: 'default', label: '按引擎默认规则选择' }, ...options]}
      onValueChange={(next) => onChange(
        next === 'default' ? undefined : accounts.find((a) => accountKey(a.ref) === next)?.ref,
      )}
    />
  );
}

export interface ModelSelection {
  model?: string;
  effort?: string | null;
}

interface ModelPickerProps {
  capabilities: readonly CapabilityDecl[];
  models: EngineModel[];
  value: ModelSelection;
  onChange: (value: ModelSelection) => void;
  disabled?: boolean;
}

export function selectedModel(models: EngineModel[], id?: string) {
  return id ? models.find((m) => m.id === id) : models.find((m) => m.isDefault);
}

function modelChange(models: EngineModel[], id: string, effort?: string | null): ModelSelection {
  const next = models.find((m) => m.id === id);
  if (typeof effort === 'string' && next?.efforts.includes(effort)) return { model: id, effort };
  return effort === undefined ? { model: id } : { model: id, effort: null };
}

export function EngineModelPicker({ capabilities, models, value, onChange, disabled }: ModelPickerProps) {
  const model = selectedModel(models, value.model);
  const effort = value.effort;
  const showEffort = model && canUse(capabilities, 'effort', model);
  const details = [
    model?.contextWindow != null && `上下文 ${model.contextWindow.toLocaleString('zh-CN')}`,
    model && canUse(capabilities, 'images', model) && '支持图片',
    model?.note,
  ].filter(Boolean);
  return (
    <Stack gap="1" className="engine-wrap">
      <Row gap="2" className="engine-models">
        <Select
          aria-label="模型" value={model?.id ?? ''} disabled={disabled || !models.length}
          placeholder={value.model ? `${value.model}（不可用）` : models.length ? '选择模型' : '暂无可用模型'}
          options={models.map((m) => ({ value: m.id, label: m.label }))}
          onValueChange={(id) => onChange(modelChange(models, id, effort))}
        />
        {showEffort && (
          <Select
            aria-label="思考强度" value={effort == null ? 'default' : `level:${effort}`} disabled={disabled}
            placeholder={effort ? `${effort}（不可用）` : undefined}
            options={[
              { value: 'default', label: model.defaultEffort ? `默认 · ${model.defaultEffort}` : '默认强度' },
              ...model.efforts.map((level) => ({ value: `level:${level}`, label: level })),
            ]}
            onValueChange={(next) => onChange({ model: model.id, effort: next === 'default' ? null : next.slice(6) })}
          />
        )}
      </Row>
      {details.length > 0 && <Text variant="caption" tone="muted">{details.join(' · ')}</Text>}
    </Stack>
  );
}

export function LoadFailure({ message, retry }: { message: string; retry: () => void }) {
  return (
    <Row gap="2" role="alert" className="engine-wrap">
      <Text variant="caption">{message}</Text>
      <Button size="sm" onClick={retry}>重试</Button>
    </Row>
  );
}

export interface EngineSelection extends ModelSelection {
  type: EngineType;
  account?: AccountRef;
}

/** 新建或交接用的受控选择器。切引擎 / 账号时清除下一级选择。 */
export function EngineSetup({ engines, value, onChange }: {
  engines: readonly EngineDescriptor[];
  value: EngineSelection;
  onChange: (selection: EngineSelection) => void;
}) {
  const engine = engines.find((e) => e.type === value.type);
  const caps = engine?.capabilities ?? [];
  const type = engine?.available ? engine.type : undefined;
  const accounts = useEngineAccounts(canUse(caps, 'accounts') ? type : undefined, engine?.machine);
  const ref = value.account;
  const refKey = ref ? accountKey(ref) : undefined;
  const accountReady = !ref || (ref.type === type && ref.machine === engine?.machine &&
    accounts.data?.some((a) => accountKey(a.ref) === refKey && a.state === 'ready'));
  const models = useEngineModels(canUse(caps, 'models') && accountReady ? type : undefined, engine?.machine, ref?.accountId);

  return (
    <Stack gap="2" className="engine-wrap">
      <EnginePicker engines={engines} value={value.type} compact onChange={(next) => onChange({ type: next })} />
      {!type && <Text variant="caption">{engine?.reason || '引擎不可用'}</Text>}
      {accounts.error && <LoadFailure message={accounts.error} retry={accounts.reload} />}
      {accounts.loading && <Text variant="caption">正在读取账号…</Text>}
      {accounts.data && (
        <EngineAccountPicker
          accounts={accounts.data} value={ref}
          onChange={(account) => onChange({ type: value.type, account })}
        />
      )}
      {models.error && <LoadFailure message={models.error} retry={models.reload} />}
      {models.loading && <Text variant="caption">正在读取模型…</Text>}
      {models.data && (
        <EngineModelPicker
          capabilities={caps} models={models.data} value={value}
          onChange={(next) => onChange({ type: value.type, account: ref, ...next })}
        />
      )}
    </Stack>
  );
}
