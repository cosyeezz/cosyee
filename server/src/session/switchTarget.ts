import { isDeepStrictEqual } from 'node:util';
import {
  ACCOUNT_KIND_ENGINE, MAIN_ENGINES, isMainEngineId, supportsVm,
  type AccountKind, type AccountPlace, type CliModel, type MainEngineId, type ManagedAccountView,
  type OptionalCap, type Route, type SessionConfig,
} from '@cosyee/shared';
import type { AccountDatabase, AccountKey, AccountRecord } from '../accounts/database.js';
import { kindOfRecord } from '../accounts/record-kind.js';
import { ADAPTER_DECLARATIONS } from '../engine/adapters/declarations.js';
import type { RouteResolver, VmHost } from '../engine/contract.js';
import {
  findEngineConfigModel, supportedModelEfforts, validateEngineConfig, validateModelChange, type EngineConfigModel,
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
  accounts: Pick<AccountDatabase, 'resolveMovedToResult'>;
  status(row: Readonly<AccountRecord>): Pick<ManagedAccountView, 'loggedIn'> & {
    loggingIn: boolean;
    /** 由账号侧排除桥接等不可绑定的投影。 */
    bindable: boolean;
  };
  occupation(key: AccountKey): 'idle' | 'session' | 'exclusive';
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
  const result = accounts.resolveMovedToResult(key);
  return result.ok ? result.record : result.reason;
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
  const { engine } = target;
  // 预检只持有来源引擎、位置和能力，不能据此证明账号、模型及原生身份连续。
  const mode = 'new-native';
  const supported = ADAPTER_DECLARATIONS[engine].optional;
  const losses = ADAPTER_DECLARATIONS[source.engine].optional
    .filter(cap => source.using.includes(cap) && !supported.includes(cap))
    .map(capability => ({ capability }));
  return { ok: true, mode, target, losses, needsTrial: true };
}

/** 确认后仍用原请求解析迁移链，另传服务端保存的预检目标，不把终点提前写回来源绑定。 */
export function checkSwitchTarget(request: SwitchTargetRequest, ports: SwitchTargetPorts, expected?: Target): Result {
  return resolveTarget(request, ports, expected, false);
}

/** 仅同号重建：default 是日志的未指定标记，不是要求目录支持的档位。 */
export function checkRebuildTarget(request: Omit<SwitchTargetRequest, 'effort'> & { effort?: string },
  ports: SwitchTargetPorts, expected?: Target): Result {
  const { effort = 'default' } = request;
  return resolveTarget({ ...request, effort }, ports, expected, effort === 'default');
}

function resolveTarget(request: SwitchTargetRequest, ports: SwitchTargetPorts, expected: Target | undefined, modelOnly: boolean): Result {
  const { engine, account } = request;
  if (!isMainEngineId(engine) || MAIN_ENGINES[engine].family !== account.family) return fail('account-type');
  try {
    const row = resolveAccount(account, ports.accounts);
    if (typeof row === 'string') return fail(row);
    if (ACCOUNT_KIND_ENGINE[kindOfRecord(row)] !== engine) return fail('account-type');
    if (row.disabled) return fail('account-disabled');
    const state = ports.status(row);
    if (!state.bindable) return fail('account-unbindable');
    if (state.loggingIn) return fail('login-in-progress');
    if (ports.occupation({ family: row.family, id: row.id }) === 'exclusive') return fail('occupied');
    const route = resolveRoute(engine, row, ports);
    if (typeof route === 'string') return fail(route);
    if (!state.loggedIn) return fail('not-logged-in');
    return checkModel(request, ports, row, route, expected, modelOnly);
  } catch {
    return fail('account-unavailable');
  }
}

function checkModel(request: SwitchTargetRequest, ports: SwitchTargetPorts, row: AccountRecord, route: Route,
  expected: Target | undefined, modelOnly: boolean): Result {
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
    if (modelOnly) validateModelChange(engine, model, [meta]);
    else validateEngineConfig(engine, { model, effort }, [meta]);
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
