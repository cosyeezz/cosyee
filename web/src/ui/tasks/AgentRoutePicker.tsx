// 智能体任务的运行配置：账号类型 → 具体账号 → 模型 → 思考等级。
// 账号选项和目录都来自主窗口；表单只在展开模型 / 强度菜单时请求相应账号。
import { useEffect } from 'react';
import {
  backendForGroup, delegatePolicy, scheduledViaSession,
  isDelegateBackendId,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type DelegateEffort,
  type ScheduleTaskPayload,
  type SubagentRoute,
} from '@cosyee/shared';
import { BrandIcon } from '../icons/BrandIcon';
import { Select, type SelectOption } from '../kit';
import type { ModelSources } from '../context/ModelRoutePicker';
import {
  Pick as RoutePick,
  brandOf,
  buildGroupMenuItems,
  buildRouteControls,
  groupMeta,
  normalizeRouteStepEffort,
  resolveGroupDefaultAccount,
} from '../context/routeControls';

type AgentPayload = Extract<ScheduleTaskPayload, { kind: 'agent' }>;

interface AgentRoutePickerProps {
  value: AgentPayload;
  onChange: (next: AgentPayload) => void;
  modelSources: ModelSources | null;
  newTask: boolean;
}

export function AgentRoutePicker({ value, onChange, modelSources, newTask }: AgentRoutePickerProps) {
  const { accounts = [], defaultAccounts, claudeModels, delegateModels, onLoadClaude, onLoadDelegate } = modelSources ?? {};
  // 同名账号可能属于不同后端。已绑定的账号缺失时，不借用其它账号推断分组或读取目录。
  const match = accounts.find((a) => a.backend === value.backend && (!value.account || a.id === value.account));
  const knownBackend = isDelegateBackendId(value.backend) ? value.backend : undefined;
  const group: DelegateAccountGroup = match?.group ?? knownBackend ?? 'claude';
  const backend: DelegateBackendId = backendForGroup(group);
  const target = match && !value.account ? resolveGroupDefaultAccount(group, accounts, defaultAccounts) : match;
  const missing = !!value.account && !target;

  // 仅新建时补默认绑定；旧任务若未指定账号，目录按当前默认预览，保存仍由运行时选账号。
  useEffect(() => {
    if (newTask && !value.account && target) onChange({ ...value, account: target.id });
  }, [newTask, value, target, onChange]);

  const route: SubagentRoute = { backend, group, model: value.model ?? null, effort: (value.effort ?? null) as DelegateEffort | null };
  // Codex：只按本任务目标账号的实际能力校正，不能拿其它默认账号的目录覆盖绑定值。
  useEffect(() => {
    if (delegatePolicy(backend).effort !== 'extended' || !target || !value.effort || (newTask && !value.account)) return;
    const effort = normalizeRouteStepEffort(route, accounts, { [group]: target.id }, delegateModels);
    if (effort !== value.effort) onChange({ ...value, effort: effort ?? undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, value, accounts, target, delegateModels, newTask, onChange]);

  const groupItems = buildGroupMenuItems({
    accounts,
    defaultAccounts,
    currentRoute: missing || !knownBackend ? null : route,
    onSelect: (g) => {
      if (g === group && target) return;
      const acc = resolveGroupDefaultAccount(g, accounts, defaultAccounts);
      if (!acc) return;
      onChange({
        ...value, backend: acc.backend, account: acc.id, model: undefined, effort: undefined,
        readOnly: scheduledViaSession(acc.backend) ? undefined : value.readOnly,
      });
    },
  });

  const controls = buildRouteControls({
    route,
    defaultAccountId: target?.id,
    onChangeRoute: (next) => onChange({ ...value, model: next.model ?? undefined, effort: (next.effort ?? undefined) as DelegateEffort | undefined }),
    claudeModels,
    onLoadClaudeModels: onLoadClaude,
    delegateModels,
    onLoadDelegateModels: onLoadDelegate,
  });

  const modelItems = controls.modelItems.map((m) =>
    'key' in m && m.key === 'cm:follow' ? { ...m, label: '账号默认', note: '使用该账号的默认模型' } : m,
  );
  const effortItems = controls.effortItems.map((m) => {
    if (!('key' in m)) return m;
    if (m.key === 'ce:follow') return { ...m, label: '不思考', note: '关闭思考，最快、省额度' };
    if (m.key === 'default' && delegatePolicy(backend).effort !== 'extended') return { ...m, label: '最低', note: '用该类型最低的思考强度' };
    return m;
  });

  const accountOptions: SelectOption[] = accounts
    .filter((a) => a.group === group && a.backend === value.backend)
    .map((a) => ({ value: a.id, label: a.id === defaultAccounts?.[group] ? `${a.label}（默认）` : a.label }));
  if (missing && value.account) {
    const label = `${value.account}（${modelSources ? '不可用' : '暂不可用，待确认'}）`;
    accountOptions.unshift({ value: value.account, label, disabled: true });
  }
  if (modelSources && !accounts.length && newTask && !value.account) {
    return <p className="cz-tasks-form__hint">没有可用的账号。先在账号管理里登录一个账号再来创建智能体任务。</p>;
  }

  return (
    <div className="cz-tasks-route">
      <label className="cz-tasks-route__cell">
        <span className="cz-tasks-form__label">账号类型</span>
        <RoutePick
          name="账号类型"
          label={!knownBackend ? `${value.backend}（不可用）` : missing && backend === 'claude' ? 'Claude（类型待确认）' : groupMeta(group).label}
          icon={knownBackend && <BrandIcon kind={brandOf(group)} size={14} />}
          items={groupItems}
          minWidth={240}
        />
      </label>
      <label className="cz-tasks-route__cell">
        <span className="cz-tasks-form__label">账号</span>
        <Select
          size="sm"
          value={value.account ?? ''}
          options={accountOptions}
          placeholder={!modelSources ? '加载中…' : target ? '跟随默认账号' : '无可用账号'}
          aria-label="账号"
          onValueChange={(id) => {
            if (id !== value.account && accountOptions.some((a) => a.value === id && !a.disabled)) {
              onChange({ ...value, account: id, model: undefined, effort: undefined });
            }
          }}
        />
      </label>
      <label className="cz-tasks-route__cell">
        <span className="cz-tasks-form__label">模型</span>
        <RoutePick
          key={target ? 'available' : 'unavailable'}
          name="模型"
          label={value.model ? controls.modelLabel : '账号默认'}
          items={modelItems}
          onOpen={controls.onOpenModel}
          disabled={!target}
        />
      </label>
      {(controls.showEffort || value.effort) && (
        <label className="cz-tasks-route__cell">
          <span className="cz-tasks-form__label">思考等级</span>
          <RoutePick
            key={target && controls.showEffort ? 'available' : 'unavailable'}
            name="思考等级"
            label={value.effort ? controls.effortText : scheduledViaSession(backend) ? '不思考' : delegatePolicy(backend).effort === 'extended' ? '默认' : '最低'}
            items={effortItems}
            onOpen={controls.onOpenEffort}
            disabled={!target || !controls.showEffort}
            effort
          />
        </label>
      )}
    </div>
  );
}
