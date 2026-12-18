// 智能体任务的运行配置：账号类型 → 具体账号 → 模型 → 思考等级。
// 账号类型 / 模型 / 思考等级的下拉照搬邮件整理的写法（routeControls 的 Pick + buildGroupMenuItems + buildRouteControls），
// 多一步「具体账号」：payload.account 存账号 id（默认取该类型的默认委派账号），backend 由账号类型决定。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  backendForGroup,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type DelegateEffort,
  type ScheduleTaskPayload,
  type SubagentRoute,
} from '@cosyee/shared';
import { useSubagents } from '../../app/useSubagents';
import { api } from '../../core/api';
import { BrandIcon } from '../icons/BrandIcon';
import { Select } from '../kit';
import {
  Pick as RoutePick,
  brandOf,
  buildGroupMenuItems,
  buildRouteControls,
  delegateCacheKey,
  groupMeta,
  normalizeRouteStepEffort,
  type ClaudeAccountModels,
  type DelegateModelsEntry,
} from '../context/routeControls';

type AgentPayload = Extract<ScheduleTaskPayload, { kind: 'agent' }>;

const noopFlash = () => {};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function AgentRoutePicker({ value, onChange }: { value: AgentPayload; onChange: (next: AgentPayload) => void }) {
  const { subagents } = useSubagents(noopFlash);
  const accounts = useMemo(() => subagents?.accounts ?? [], [subagents]);
  const defaultAccounts = subagents?.defaultAccounts;

  const group: DelegateAccountGroup = useMemo(() => {
    const hit = accounts.find((a) => a.id === value.account);
    if (hit) return hit.group;
    return (accounts.find((a) => a.backend === value.backend)?.group ?? (value.backend as DelegateAccountGroup)) || 'claude';
  }, [accounts, value.account, value.backend]);

  // 账号列表到了、还没选具体账号：补上该类型的默认账号
  useEffect(() => {
    if (value.account || !accounts.length) return;
    const def = defaultAccounts?.[group] ?? accounts.find((a) => a.group === group)?.id;
    if (def) onChange({ ...value, account: def, backend: backendForGroup(group) });
  }, [accounts, defaultAccounts, group, value, onChange]);

  const aliveRef = useRef(true);
  useEffect(() => () => { aliveRef.current = false; }, []);

  const [claudeModels, setClaudeModels] = useState<Record<string, ClaudeAccountModels>>({});
  const claudeLoaded = useRef(new Set<string>());
  const loadClaudeModels = useCallback((accountId: string, refresh: boolean) => {
    if (!refresh && claudeLoaded.current.has(accountId)) return;
    claudeLoaded.current.add(accountId);
    setClaudeModels((p) => ({ ...p, [accountId]: { list: p[accountId]?.list ?? null, map: p[accountId]?.map ?? null, loading: true } }));
    api.cliModels({ account: accountId, refresh })
      .then((r) => {
        if (aliveRef.current) setClaudeModels((p) => ({ ...p, [accountId]: { list: r?.models ?? null, map: p[accountId]?.map ?? null, loading: false } }));
      })
      .catch(() => {
        claudeLoaded.current.delete(accountId);
        if (aliveRef.current) setClaudeModels((p) => ({ ...p, [accountId]: { list: p[accountId]?.list ?? null, map: p[accountId]?.map ?? null, loading: false } }));
      });
  }, []);

  const [delegateModels, setDelegateModels] = useState<Record<string, DelegateModelsEntry>>({});
  const delegateLoaded = useRef(new Set<string>());
  const loadDelegateModels = useCallback((backend: DelegateBackendId, accountId: string, refresh: boolean) => {
    const key = delegateCacheKey(backend, accountId);
    if (!refresh && delegateLoaded.current.has(key)) return;
    delegateLoaded.current.add(key);
    setDelegateModels((p) => ({ ...p, [key]: { list: p[key]?.list ?? null, error: null, loading: true } }));
    api.delegateModels({ backend, account: accountId, refresh })
      .then((list) => { if (aliveRef.current) setDelegateModels((p) => ({ ...p, [key]: { list, error: null, loading: false } })); })
      .catch((e) => {
        delegateLoaded.current.delete(key);
        if (aliveRef.current) setDelegateModels((p) => ({ ...p, [key]: { list: p[key]?.list ?? null, error: errText(e), loading: false } }));
      });
  }, []);

  const backend = backendForGroup(group);
  useEffect(() => {
    if (!value.account) return;
    if (backend === 'claude') loadClaudeModels(value.account, false);
    else loadDelegateModels(backend, value.account, false);
  }, [backend, value.account, loadClaudeModels, loadDelegateModels]);

  const route: SubagentRoute = { backend, group, model: value.model ?? null, effort: (value.effort ?? null) as DelegateEffort | null };
  // Codex：模型列表刷新 / 换账号后，不再被模型支持的强度回默认
  useEffect(() => {
    if (backend !== 'codex' || !value.effort) return;
    const effort = normalizeRouteStepEffort(route, accounts, defaultAccounts, delegateModels);
    if (effort !== (value.effort ?? null)) onChange({ ...value, effort: effort ?? undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, value, accounts, defaultAccounts, delegateModels]);

  const groupItems = buildGroupMenuItems({
    accounts,
    defaultAccounts,
    currentRoute: route,
    onSelect: (g: DelegateAccountGroup) => {
      if (g === group) return;
      const acc = defaultAccounts?.[g] ?? accounts.find((a) => a.group === g)?.id;
      onChange({ ...value, backend: backendForGroup(g), account: acc, model: undefined, effort: undefined, readOnly: backendForGroup(g) === 'claude' ? undefined : value.readOnly });
    },
  });

  const controls = buildRouteControls({
    route,
    defaultAccountId: value.account,
    onChangeRoute: (next) => onChange({ ...value, model: next.model ?? undefined, effort: (next.effort ?? undefined) as DelegateEffort | undefined }),
    claudeModels,
    onLoadClaudeModels: loadClaudeModels,
    delegateModels,
    onLoadDelegateModels: loadDelegateModels,
  });

  const modelItems = controls.modelItems.map((m) =>
    'key' in m && m.key === 'cm:follow' ? { ...m, label: '账号默认', note: '使用该账号的默认模型' } : m,
  );
  const effortItems = controls.effortItems.map((m) => {
    if (!('key' in m)) return m;
    if (m.key === 'ce:follow') return { ...m, label: '不思考', note: '关闭思考，最快、省额度' };
    if (m.key === 'default' && backend !== 'codex') return { ...m, label: '最低', note: '用该类型最低的思考强度' };
    return m;
  });

  const accountOptions = accounts
    .filter((a) => a.group === group)
    .map((a) => ({ value: a.id, label: a.id === defaultAccounts?.[group] ? `${a.label}（默认）` : a.label }));

  if (subagents && !accounts.length) {
    return <p className="cz-tasks-form__hint">没有可用的账号。先在账号管理里登录一个账号再来创建智能体任务。</p>;
  }

  return (
    <div className="cz-tasks-route">
      <label className="cz-tasks-route__cell">
        <span className="cz-tasks-form__label">账号类型</span>
        <RoutePick
          name="账号类型"
          label={groupMeta(group).label}
          icon={<BrandIcon kind={brandOf(group)} size={14} />}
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
          placeholder={subagents ? '无可用账号' : '加载中…'}
          aria-label="账号"
          onValueChange={(id) => onChange({ ...value, account: id, model: undefined, effort: undefined })}
        />
      </label>
      <label className="cz-tasks-route__cell">
        <span className="cz-tasks-form__label">模型</span>
        <RoutePick name="模型" label={value.model ? controls.modelLabel : '账号默认'} items={modelItems} onOpen={controls.onOpenModel} />
      </label>
      {controls.showEffort && (
        <label className="cz-tasks-route__cell">
          <span className="cz-tasks-form__label">思考等级</span>
          <RoutePick
            name="思考等级"
            label={value.effort ? controls.effortText : backend === 'claude' ? '不思考' : backend === 'codex' ? '默认' : '最低'}
            items={effortItems}
            onOpen={controls.onOpenEffort}
            effort
          />
        </label>
      )}
    </div>
  );
}
