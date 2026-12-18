import { useEffect } from 'react';
import {
  backendForGroup,
  type ApiModelMap,
  type CliModel,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type SubagentRoute,
} from '@cosyee/shared';
import type { useRouteModelSources } from './useRouteModelSources';
import { BrandIcon } from '../icons/BrandIcon';
import type { MenuEntry } from '../menus/Menu';
import {
  Pick as RoutePick,
  RouteCards,
  brandOf,
  buildGroupMenuItems,
  buildRouteControls,
  groupMeta,
  normalizeRouteStepEffort,
  resolveGroupDefaultAccountId,
} from './routeControls';

export type ModelRoute = Pick<SubagentRoute, 'backend' | 'group' | 'model' | 'effort'>;

type ModelSources = ReturnType<typeof useRouteModelSources>;

interface BaseRoutePickerProps extends Pick<ModelSources, 'accounts'>, Partial<Omit<ModelSources, 'accounts'>> {
  prefix: string;
  autoLabel?: string;
  autoNote?: string;
  disabled: boolean;
  filterBackend?: (b: DelegateBackendId) => boolean;
  fallbackModelList?: readonly CliModel[] | null;
  fallbackModelMap?: ApiModelMap | null;
}

export interface SingleRoutePickerProps extends BaseRoutePickerProps {
  allowFallbacks?: false;
  route: ModelRoute | null;
  onChange: (next: ModelRoute | null) => void;
}

export interface ChainRoutePickerProps extends BaseRoutePickerProps {
  allowFallbacks: true;
  route: SubagentRoute | null;
  onChange: (next: SubagentRoute | null) => void;
}

export type RoutePickerProps = SingleRoutePickerProps | ChainRoutePickerProps;

export function ModelRoutePicker(props: ChainRoutePickerProps): JSX.Element;
export function ModelRoutePicker(props: SingleRoutePickerProps): JSX.Element;
export function ModelRoutePicker({
  allowFallbacks,
  filterBackend,
  autoLabel,
  autoNote,
  prefix,
  route,
  disabled,
  accounts,
  defaultAccounts,
  claudeModels,
  delegateModels,
  onLoadClaude: onLoadClaudeModels,
  onLoadDelegate: onLoadDelegateModels,
  fallbackModelList,
  fallbackModelMap,
  onChange,
}: RoutePickerProps) {
  const fallbacks = allowFallbacks && route && 'fallbacks' in route ? route.fallbacks : undefined;
  const groupsKey = route ? [route.group, ...(fallbacks ?? []).map((f) => f.group)].join(',') : '';

  useEffect(() => {
    if (!groupsKey) return;
    for (const g of groupsKey.split(',') as DelegateAccountGroup[]) {
      const accId = resolveGroupDefaultAccountId(g, accounts, defaultAccounts);
      if (!accId) continue;
      const b = backendForGroup(g);
      if (b === 'claude') onLoadClaudeModels?.(accId, false);
      else onLoadDelegateModels?.(b, accId, false);
    }
  }, [groupsKey, accounts, defaultAccounts, onLoadClaudeModels, onLoadDelegateModels]);

  const emit = (next: SubagentRoute | null) => {
    if (allowFallbacks) {
      (onChange as (v: SubagentRoute | null) => void)(next);
    } else {
      (onChange as (v: ModelRoute | null) => void)(
        next ? { backend: next.backend, group: next.group, model: next.model, effort: next.effort } : null,
      );
    }
  };
  // Codex 路线：模型列表刷新 / 换默认账号后，不再被模型支持的强度回默认 null
  useEffect(() => {
    if (allowFallbacks || !route || route.backend !== 'codex' || route.effort === null) return;
    const effort = normalizeRouteStepEffort(route, accounts, defaultAccounts, delegateModels);
    if (effort !== route.effort) emit({ ...route, effort });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowFallbacks, route, accounts, defaultAccounts, delegateModels]);

  if (allowFallbacks && route) {
    return (
      <RouteCards
        label={prefix}
        mainPrefix={prefix}
        route={route}
        accounts={accounts}
        defaultAccounts={defaultAccounts}
        onChange={emit}
        followDefault={{
          label: autoLabel ?? '未开启',
          note: autoNote,
          onSelect: () => emit(null),
        }}
        filterBackend={filterBackend}
        standalone
        disabled={disabled}
        initialOpenMain
        effortFieldLabel="思考等级"
        claudeModels={claudeModels}
        onLoadClaudeModels={onLoadClaudeModels}
        delegateModels={delegateModels}
        onLoadDelegateModels={onLoadDelegateModels}
        fallbackModelList={fallbackModelList}
        fallbackModelMap={fallbackModelMap}
      />
    );
  }

  const defaultAccountId = route
    ? resolveGroupDefaultAccountId(route.group, accounts, defaultAccounts)
    : undefined;

  const groupItems: MenuEntry[] = [
    {
      key: 'auto',
      label: autoLabel ?? '自动（Haiku，省额度）',
      note: autoNote ?? (autoLabel ? undefined : '自动选用可用的 Claude / API / Kiro 账号与 Haiku，不开思考'),
      checked: route === null,
      onSelect: () => {
        if (route !== null) emit(null);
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
        emit({ backend: backendForGroup(group), group, model: null, effort: null });
      },
    }),
  ];

  const controls = route
    ? buildRouteControls({
        route,
        defaultAccountId,
        standalone: true,
        onChangeRoute: ({ backend, group, model, effort }) => emit({ backend, group, model, effort }),
        claudeModels,
        onLoadClaudeModels,
        delegateModels,
        onLoadDelegateModels,
        fallbackModelList,
        fallbackModelMap,
      })
    : null;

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
              label={controls.modelLabel}
              items={controls.modelItems}
              onOpen={controls.onOpenModel}
              disabled={disabled}
            />
          </div>
          {controls.showEffort && (
            <div className="cz-sub__field">
              <span className="cz-sub__field-label">思考等级</span>
              <RoutePick
                name={`${prefix}思考等级`}
                label={controls.effortText}
                items={controls.effortItems}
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
