import { useEffect } from 'react';
import { backendForGroup, type DelegateAccountGroup, type DelegateBackendId, type SubagentRoute } from '@cosyee/shared';
import type { useRouteModelSources } from './useRouteModelSources';
import { BrandIcon } from '../icons/BrandIcon';
import type { MenuEntry } from '../menus/Menu';
import {
  Pick as RoutePick,
  brandOf,
  buildGroupMenuItems,
  buildRouteControls,
  groupMeta,
  resolveGroupDefaultAccountId,
} from './routeControls';

type ModelRoute = Pick<SubagentRoute, 'backend' | 'group' | 'model' | 'effort'>;

export interface RoutePickerProps extends ReturnType<typeof useRouteModelSources> {
  prefix: string;
  autoLabel?: string;
  route: ModelRoute | null;
  disabled: boolean;
  filterBackend?: (b: DelegateBackendId) => boolean;
  onChange: (next: ModelRoute | null) => void;
}

export function ModelRoutePicker({
  filterBackend,
  autoLabel,
  prefix,
  route,
  disabled,
  accounts,
  defaultAccounts,
  claudeModels,
  delegateModels,
  onLoadClaude: onLoadClaudeModels,
  onLoadDelegate: onLoadDelegateModels,
  onChange,
}: RoutePickerProps) {
  const defaultAccountId = route
    ? resolveGroupDefaultAccountId(route.group, accounts, defaultAccounts)
    : undefined;
  const backend = route?.backend;

  useEffect(() => {
    if (!backend || !defaultAccountId) return;
    if (backend === 'claude') onLoadClaudeModels(defaultAccountId, false);
    else onLoadDelegateModels(backend, defaultAccountId, false);
  }, [backend, defaultAccountId, onLoadClaudeModels, onLoadDelegateModels]);

  const groupItems: MenuEntry[] = [
    {
      key: 'auto',
      label: autoLabel ?? '自动（Haiku，省额度）',
      note: autoLabel ? undefined : '自动选用可用的 Claude / API / Kiro 账号与 Haiku，不开思考',
      checked: route === null,
      onSelect: () => {
        if (route !== null) onChange(null);
      },
    },
    { kind: 'sep', key: 'sep-auto' },
    ...buildGroupMenuItems({
      accounts,
      defaultAccounts,
      currentRoute: route,
      filterGroup: (g) => filterBackend?.(backendForGroup(g)) ?? true,
      onSelect: (group: DelegateAccountGroup) => {
        if (route?.group === group) return;
        onChange({ backend: backendForGroup(group), group, model: null, effort: null });
      },
    }),
  ];

  const controls = route
    ? buildRouteControls({
        route,
        defaultAccountId,
        onChangeRoute: ({ backend, group, model, effort }) => onChange({ backend, group, model, effort }),
        claudeModels,
        onLoadClaudeModels,
        delegateModels,
        onLoadDelegateModels,
      })
    : null;

  const modelItems = controls?.modelItems.map((m) =>
    'key' in m && m.key === 'cm:follow' ? { ...m, label: '默认', note: '使用该账号的默认模型' } : m,
  ) ?? [];
  const modelLabel = controls ? (route?.model ? controls.modelLabel : '默认') : '';

  const effortItems = controls?.effortItems.map((m) => {
    if (!('key' in m)) return m;
    if (m.key === 'ce:follow') return { ...m, label: '不思考', note: '关闭思考，最快、省额度（默认）' };
    if (m.key === 'default') return { ...m, label: '最低', note: '用该类型最低的思考强度，最快、省额度（默认）' };
    return m;
  }) ?? [];
  const effortLabel = controls ? (route?.effort ? controls.effortText : backend === 'claude' ? '不思考' : '最低') : '';

  const groupLabel = route ? groupMeta(route.group).label : autoLabel ?? '自动（Haiku，省额度）';
  const groupIcon = route ? <BrandIcon kind={brandOf(route.group)} size={14} /> : undefined;

  return (
    <>
      <div className="cz-sub__field is-full">
        <span className="cz-sub__field-label">账号类型</span>
        <RoutePick
          name={`${prefix}账号类型`}
          label={groupLabel}
          icon={groupIcon}
          items={groupItems}
          minWidth={240}
          disabled={disabled}
        />
      </div>
      {controls && (
        <div className="cz-sub__fields">
          <div className={`cz-sub__field${controls.showEffort ? '' : ' is-full'}`}>
            <span className="cz-sub__field-label">模型</span>
            <RoutePick
              name={`${prefix}模型`}
              label={modelLabel}
              items={modelItems}
              onOpen={controls.onOpenModel}
              disabled={disabled}
            />
          </div>
          {controls.showEffort && (
            <div className="cz-sub__field">
              <span className="cz-sub__field-label">思考等级</span>
              <RoutePick
                name={`${prefix}思考等级`}
                label={effortLabel}
                items={effortItems}
                onOpen={controls.onOpenEffort}
                effort
                disabled={disabled}
              />
            </div>
          )}
        </div>
      )}
    </>
  );
}
