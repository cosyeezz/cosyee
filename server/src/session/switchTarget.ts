import { isDeepStrictEqual } from 'node:util';
import {
  ACCOUNT_KIND_CONTINUITY, ACCOUNT_KIND_ENGINE, MAIN_ENGINES, isMainEngineId, supportsVm,
  type AccountKind, type AccountPlace, type CliModel, type MainEngineId, type ManagedAccountView,
  type OptionalCap, type Route, type SessionConfig,
} from '@cosyee/shared';
import type { AccountDatabase, AccountKey, AccountRecord } from '../accounts/database.js';
import { kindOfRecord } from '../accounts/record-kind.js';
import { ADAPTER_DECLARATIONS } from '../engine/adapters/declarations.js';
import type { RouteResolver, VmHost } from '../engine/contract.js';
import {
  findEngineConfigModel, supportedModelEfforts, validateEngineConfig, type EngineConfigModel,
} from '../engine/validate.js';

type CachedModel = EngineConfigModel & Pick<CliModel, 'resolvedModel'>;
type CachedModels = readonly (string | CachedModel)[];

export interface SwitchTargetRequest extends Pick<SessionConfig, 'model' | 'effort'> {
  source: { engine: MainEngineId; place: AccountPlace; using: readonly OptionalCap[] };
  engine: MainEngineId;
  account: AccountKey;
}

/** 两次检查都只读快照；不能接会刷新目录的 models、探测虚拟机的 status 或申请占用的接口。 */
export interface SwitchTargetPorts {
  accounts: Pick<AccountDatabase, 'get' | 'resolveMovedTo'>;
  status(row: Readonly<AccountRecord>): Pick<ManagedAccountView, 'loggedIn'> & {
    loggingIn: boolean;
    /** 由账号侧排除桥接等不可绑定的投影。 */
    bindable: boolean;
  };
  occupied(key: AccountKey): boolean;
  routeOf: RouteResolver['routeOf'];
  vmStatus: NonNullable<VmHost['knownStatus']>;
  models(engine: MainEngineId, accountId: string): CachedModels | undefined;
}

interface Target {
  engine: MainEngineId;
  account: AccountKey;
  kind: AccountKind;
  generation: number;
  route: Route;
  model: string;
  resolvedModel: string | null;
  effort: SessionConfig['effort'];
  efforts: string[] | null;
  defaultEffort: string | null;
  unsupportedEfforts: string[];
}

type Failure =
  | 'account-missing' | 'account-unavailable' | 'account-disabled' | 'account-type'
  | 'account-unbindable' | 'login-in-progress' | 'not-logged-in' | 'occupied'
  | 'migration-cycle' | 'migration-broken' | 'place-missing' | 'route-changed'
  | 'vm-unsupported' | 'vm-stopped' | 'vm-unavailable' | 'network-unavailable'
  | 'models-unavailable' | 'model-missing' | 'efforts-unavailable' | 'effort-invalid' | 'target-changed';

type Result = { ok: false; reason: Failure } | {
  ok: true;
  mode: 'account' | 'resume' | 'new-native';
  target: Target;
  needsTrial: true;
  losses: { capability: OptionalCap }[];
};

function fail(reason: Failure): Result {
  return { ok: false, reason };
}

function resolveAccount(key: AccountKey, accounts: SwitchTargetPorts['accounts']): AccountRecord | Failure {
  if (!key.id.trim()) return 'account-missing';
  try {
    return accounts.resolveMovedTo(key);
  } catch (error) {
    // 数据库在同一个读事务中查完整条链，目前只抛普通 Error。
    if (!(error instanceof Error)) return 'account-unavailable';
    if (error.message.startsWith('账号迁移链成环:')) return 'migration-cycle';
    if (error.message.startsWith('账号已移除或隐藏且无迁移目标:')) return 'migration-broken';
    if (error.message.startsWith('账号迁移目标不存在:')) {
      return accounts.get(key) ? 'migration-broken' : 'account-missing';
    }
    return 'account-unavailable';
  }
}

function resolveRoute(engine: MainEngineId, row: AccountRecord, ports: SwitchTargetPorts): Route | Failure {
  if (!row.place) return 'place-missing';
  if (row.place === 'vm' && !supportsVm(engine)) return 'vm-unsupported';
  let route: Route;
  try {
    route = ports.routeOf({ machine: 'local', type: engine, accountId: row.id });
  } catch {
    return row.place === 'vm' ? 'network-unavailable' : 'account-unavailable';
  }
  if (route.place !== row.place) return 'route-changed';
  if (route.place === 'host') return route;
  if (route.via === 'unset') return 'network-unavailable';
  try {
    const vm = ports.vmStatus();
    if (vm?.state === 'stopped') return 'vm-stopped';
    if (vm?.state !== 'running') return 'vm-unavailable';
  } catch {
    return 'vm-unavailable';
  }
  return route;
}

function describeSwitch(source: SwitchTargetRequest['source'], target: Target): Result {
  const { engine, route, kind } = target;
  const mode = source.engine !== engine ? 'new-native'
    : source.place === route.place ? 'account'
    : ACCOUNT_KIND_CONTINUITY[kind] === 'native' ? 'resume' : 'new-native';
  const supported = ADAPTER_DECLARATIONS[engine].optional;
  const losses = ADAPTER_DECLARATIONS[source.engine].optional
    .filter(cap => source.using.includes(cap) && !supported.includes(cap))
    .map(capability => ({ capability }));
  return { ok: true, mode, target, losses, needsTrial: true };
}

/** 确认后仍用原请求解析迁移链，另传服务端保存的预检目标，不把终点提前写回来源绑定。 */
export function checkSwitchTarget(request: SwitchTargetRequest, ports: SwitchTargetPorts, expected?: Target): Result {
  const { engine, account } = request;
  if (!isMainEngineId(engine) || MAIN_ENGINES[engine].family !== account.family) return fail('account-type');
  try {
    const row = resolveAccount(account, ports.accounts);
    if (typeof row === 'string') return fail(row);
    if (row.family !== account.family || ACCOUNT_KIND_ENGINE[kindOfRecord(row)] !== engine) return fail('account-type');
    if (row.disabled) return fail('account-disabled');
    const state = ports.status(row);
    if (!state.bindable) return fail('account-unbindable');
    if (state.loggingIn) return fail('login-in-progress');
    if (ports.occupied({ family: row.family, id: row.id })) return fail('occupied');
    const route = resolveRoute(engine, row, ports);
    if (typeof route === 'string') return fail(route);
    if (!state.loggedIn) return fail('not-logged-in');
    return checkModel(request, ports, row, route, expected);
  } catch {
    return fail('account-unavailable');
  }
}

function checkModel(request: SwitchTargetRequest, ports: SwitchTargetPorts, row: AccountRecord, route: Route, expected?: Target): Result {
  const { engine, model, effort } = request;
  let models: CachedModels | undefined;
  try {
    models = ports.models(engine, row.id);
  } catch {
    return fail('models-unavailable');
  }
  if (!models?.length) return fail('models-unavailable');
  const meta: CachedModel | undefined = findEngineConfigModel(models, model);
  if (!meta || !model.trim()) return fail('model-missing');
  const efforts = supportedModelEfforts(meta);
  if (!efforts && effort !== 'default') return fail('efforts-unavailable');
  try {
    validateEngineConfig(engine, { model, effort }, [meta]);
  } catch (error) {
    return fail(error instanceof Error && error.message.startsWith('model ') ? 'model-missing' : 'effort-invalid');
  }
  if (effort !== 'default' && efforts && !efforts.includes(effort)) {
    if (meta.efforts?.length !== 0 || effort !== 'none' || meta.unsupportedEfforts?.includes(effort)) {
      return fail('effort-invalid');
    }
    // 空表只接受引擎规定的占位值。能用 default 时，none 是显式档位，不能冒充关闭占位。
    try {
      validateEngineConfig(engine, { model, effort: 'default' }, [meta]);
      return fail('effort-invalid');
    } catch { /* 已通过上面的 none 校验，且不能用 default。 */ }
  }
  const target: Target = {
    engine, account: { family: row.family, id: row.id }, kind: kindOfRecord(row), generation: row.generation,
    route: { ...route }, model, resolvedModel: meta.resolvedModel ?? null, effort, efforts,
    defaultEffort: meta.defaultEffort ?? null,
    unsupportedEfforts: [...(meta.unsupportedEfforts ?? [])],
  };
  if (expected && !isDeepStrictEqual(target, expected)) return fail('target-changed');
  return describeSwitch(request.source, target);
}
