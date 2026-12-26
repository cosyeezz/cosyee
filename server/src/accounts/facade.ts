import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_KINDS,
  ACCOUNT_KIND_ENGINE,
  familyOfKind,
  type AccountActionName,
  type AccountActionPayloadMap,
  type AccountCapabilities,
  type AccountFamily,
  type AccountKey,
  type AccountKind,
  type AccountPlace,
  type AccountPurgeRequest,
  type AccountRef,
  type AccountRemovalCheck,
  type AccountTestResult,
  type AccountUsage,
  type CliModel,
  type DelegateAccountGroup,
  type LoginFlowEvent,
  type LoginFlowSummary,
  type LoginFlowView,
  type ManagedAccountView,
  type RawQuotaResult,
  type Route,
  type RouteChangeOptions,
  type RouteChangeResult,
  type StartLoginInput,
} from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import type { VmLease, VmLifecycle } from '../vm/lifecycle.js';
import { isInstallRequiredError } from '../vm/vm.js';
import { createDefaultAdapters, type DefaultAdaptersDeps } from './adapters/index.js';
import type { AccountChange, AccountDatabase, AccountRecord, DisplayGroup } from './database.js';
import {
  getLoginInProgressInfo,
  LoginFlowManager,
  LoginInProgressFault,
  type DuplicateMatch,
} from './loginFlow.js';
import { ROUTE_HOST_ONLY_ENGINES, type RouteResolver } from './route.js';
import type { AccountAdapter } from './types.js';

export { getLoginInProgressInfo, LoginInProgressFault };

export type NetworkRouteCheckResult =
  | { ok: true }
  | { ok: false; reason: string; code?: 'node-down' | 'unset' | 'config-broken' };

export interface AccountFacadeBaseDeps {
  db: AccountDatabase;
  /** 7b 的唯一位置解析入口（必填） */
  routeResolver: RouteResolver;
  /** 虚拟机生命周期（必填，用于登录、换位置时检查目标目录） */
  vmLifecycle: VmLifecycle;
  /** 只能本机运行的引擎名单，默认取 7b 的 ROUTE_HOST_ONLY_ENGINES */
  hostOnlyEngines?: ReadonlySet<string>;
  /** 检查账号当前占用情况（必填，用于停用、移除、重复替换与换位置前检查） */
  checkUsage: (key: AccountKey, record: AccountRecord) => AccountUsage;
  /** 停用/启用引起委派默认变更后的通知回调（必填，对应 http.ts 旧逻辑） */
  onDelegateDefaultChanged: (family: AccountFamily) => void;
  /** 彻底清理账号目录（必填，对接 AccountService.purge） */
  purgeAccount: (req: AccountPurgeRequest) => Promise<void>;
  /** 校验虚拟机出口是否就绪（必填，节点在线与否） */
  checkRoute: (route: Route, signal: AbortSignal) => Promise<NetworkRouteCheckResult> | NetworkRouteCheckResult;
  /** 持久化账号在虚拟机里的出口绑定（必填，direct / node） */
  setNetworkBinding: (ref: AccountRef, route: Route) => Promise<void> | void;
  /** 清除账号在虚拟机里的出口绑定（必填，用于写库失败时回滚） */
  clearNetworkBinding: (ref: AccountRef) => Promise<void> | void;
  /** 推送给所有客户端的登录流程变化（已脱敏，不含 url/授权码/密钥/邮箱） */
  onLoginEvent?: (event: LoginFlowEvent) => void;
  /** 本机标识，用于构造 AccountRef，默认 'local' */
  machineId?: string;
  /** 登录超时毫秒数，默认 10 分钟 */
  loginTimeoutMs?: number;
  /** 取消/关闭时等待清理的超时毫秒数，默认 5 秒 */
  cleanupTimeoutMs?: number;
  /** 日志回调（禁止写入邮箱、授权码、密钥、登录地址） */
  log?: (message: string) => void;
}

export type AccountFacadeDeps = AccountFacadeBaseDeps & (
  | { adapters: Record<AccountKind, AccountAdapter>; adapterDeps?: never }
  | { adapterDeps: DefaultAdaptersDeps; adapters?: Partial<Record<AccountKind, AccountAdapter>> }
);

export interface AccountFacade {
  /** 查询某类型或全部类型的账号能力 */
  capabilities(): Record<AccountKind, AccountCapabilities>;
  capabilities(kind: AccountKind): AccountCapabilities;
  /** 列出未移除且未隐藏的账号，可按类型过滤 */
  list(kind?: AccountKind): ManagedAccountView[];
  /** 按账号 ID（或 kind + id）查询单个未移除且未隐藏的账号 */
  get(accountId: string, kind?: AccountKind): ManagedAccountView | null;
  /** 停用或启用账号（当前默认账号不可停用，停用后触发委派默认变更通知） */
  setDisabled(accountId: string, disabled: boolean, kind?: AccountKind): ManagedAccountView;
  /** 移除前占用检查（返回是否可移除及占用详情；boundSessions 仅展示不阻止） */
  previewRemove(accountId: string, kind?: AccountKind): AccountRemovalCheck;
  /** 软移除账号（先做占用检查，再委托适配器调用原管理器移除） */
  remove(accountId: string, kind?: AccountKind): Promise<void>;
  /** 彻底清理已移除账号的目录 */
  purge(req: AccountPurgeRequest): Promise<void>;
  /** 连通性测试 */
  test(accountId: string, opts?: { kind?: AccountKind; signal?: AbortSignal }): Promise<AccountTestResult>;
  /** 留给 8c 的原始额度入口，不定义颜色和窗口分类 */
  fetchRawQuota(accountId: string, opts?: { kind?: AccountKind; refresh?: boolean; signal?: AbortSignal }): Promise<RawQuotaResult>;
  /** 列出模型 */
  models(accountId: string, opts?: { kind?: AccountKind; fresh?: boolean }): Promise<CliModel[]>;
  /** 修改标签（委托适配器调用原管理器） */
  setLabel(accountId: string, label: string, kind?: AccountKind): Promise<ManagedAccountView>;
  /** 管理显示分组 */
  displayGroups(): DisplayGroup[];
  setDisplayGroup(accountId: string, displayGroup: string | null, kind?: AccountKind): ManagedAccountView;
  /** 切换默认账号（委托适配器调用原管理器） */
  setActive(kind: AccountKind, accountId: string | null): Promise<void>;
  /** 切换委派组默认账号 */
  setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): void;
  /** 执行适配器声明的类型特有动作（强类型参数，拒绝未声明的动作名） */
  runAction<A extends AccountActionName>(
    accountId: string,
    action: A,
    ...rest: AccountActionPayloadMap[A] extends void
      ? [opts?: { kind?: AccountKind; payload?: void }]
      : [opts: { kind?: AccountKind; payload: AccountActionPayloadMap[A] }]
  ): Promise<unknown>;
  /** 登录流程管理 */
  startLogin(input: StartLoginInput): LoginFlowView;
  /** 列表仅返回脱敏摘要（不含 url、userCode、prompt、emailHint） */
  listLogins(): LoginFlowSummary[];
  /** 单条查询返回完整视图 */
  getLogin(flowId: string): LoginFlowView | null;
  submitLoginCode(flowId: string, code: string): Promise<LoginFlowView>;
  submitLoginAnswer(flowId: string, value: unknown): Promise<LoginFlowView>;
  confirmInstallVm(flowId: string): Promise<LoginFlowView>;
  retryLogin(flowId: string): Promise<LoginFlowView>;
  updateLoginRoute(flowId: string, route: Route): Promise<LoginFlowView>;
  resolveDuplicate(flowId: string, choice: 'use-new' | 'discard'): Promise<LoginFlowView>;
  cancelLogin(flowId: string, reason?: string): Promise<LoginFlowView>;
  /** 换位置与改出口 */
  setRoute(
    accountId: string,
    targetRoute: Route,
    kind?: AccountKind,
    opts?: RouteChangeOptions,
  ): Promise<RouteChangeResult>;
  /** 当前正在登录中的暂存目录集合 */
  activeStagingDirs(): Set<string>;
  /** 停止门面并清理所有进行中的登录流程 */
  dispose(): Promise<void>;
}

const DEFAULT_MACHINE = 'local';

function defaultLoggedIn(row: AccountRecord): boolean {
  if (row.api?.kind === 'api') return true;
  return row.observation?.login.status === 'loggedIn';
}

function isVisibleActiveRow(row: AccountRecord): boolean {
  return row.removedAt === null && row.hiddenIdentity === undefined;
}

export function createAccountFacade(deps: AccountFacadeDeps): AccountFacade {
  const hostOnly = deps.hostOnlyEngines ?? ROUTE_HOST_ONLY_ENGINES;
  const machineId = deps.machineId ?? DEFAULT_MACHINE;
  const activeRouteChanges = new Set<string>();
  const adapters: Record<AccountKind, AccountAdapter> = deps.adapterDeps
    ? { ...createDefaultAdapters(deps.adapterDeps), ...(deps.adapters ?? {}) }
    : { ...deps.adapters };

  function adapterOfKind(kind: AccountKind): AccountAdapter {
    const adapter = adapters[kind];
    if (!adapter) {
      throw fault('UNSUPPORTED', `不支持的账号类型: ${String(kind)}`);
    }
    return adapter;
  }

  function resolveKind(row: AccountRecord): AccountKind {
    for (const kind of ACCOUNT_KINDS) {
      if (adapters[kind].ownsRecord(row)) return kind;
    }
    throw fault('INTERNAL', `无法识别账号类型: ${row.family}/${row.id}`);
  }

  function findActiveRecord(accountId: string, kind?: AccountKind): { row: AccountRecord; kind: AccountKind } {
    const snap = deps.db.snapshot();
    if (kind) {
      const family = familyOfKind(kind);
      const row = snap.accounts.find(a => isVisibleActiveRow(a) && a.family === family && a.id === accountId);
      if (!row || !adapterOfKind(kind).ownsRecord(row)) {
        throw fault('ACCOUNT_NOT_FOUND', `账号不存在: ${accountId}`);
      }
      return { row, kind };
    }
    const matches = snap.accounts.filter(a => isVisibleActiveRow(a) && a.id === accountId);
    if (matches.length === 0) {
      throw fault('ACCOUNT_NOT_FOUND', `账号不存在: ${accountId}`);
    }
    if (matches.length > 1) {
      throw fault('CONFLICT', `存在多个同名账号 ${accountId}，请指定账号类型`);
    }
    const row = matches[0]!;
    return { row, kind: resolveKind(row) };
  }

  function accountRefOf(kind: AccountKind, accountId: string): AccountRef {
    return {
      machine: machineId,
      type: ACCOUNT_KIND_ENGINE[kind] as AccountRef['type'],
      accountId,
    };
  }

  function resolveRouteForRow(row: AccountRecord, kind: AccountKind): { route: Route | null; problem: string | null } {
    try {
      return { route: deps.routeResolver.routeOf(accountRefOf(kind, row.id)), problem: null };
    } catch (err) {
      const message = err instanceof EngineFault ? err.message : '无法解析运行位置';
      return { route: null, problem: message };
    }
  }

  function resolveAccountDir(adapter: AccountAdapter, row: AccountRecord): string {
    if (row.id === 'default') {
      return adapter.defaultAccountDir();
    }
    if (!row.dir) {
      throw fault('INTERNAL', `账号 ${row.id} 缺少目录路径，无法操作`);
    }
    return row.dir;
  }

  function isDefaultRow(snap: ReturnType<AccountDatabase['snapshot']>, row: AccountRecord): boolean {
    const activeId = snap.active[row.family];
    return activeId === row.id || (activeId === null && row.id === 'default');
  }

  function delegateGroupsOf(snap: ReturnType<AccountDatabase['snapshot']>, row: AccountRecord): DelegateAccountGroup[] {
    const groups: DelegateAccountGroup[] = [];
    for (const [group, id] of Object.entries(snap.delegateDefaults ?? {})) {
      if (id === row.id) {
        groups.push(group as DelegateAccountGroup);
      }
    }
    return groups;
  }

  function toView(snap: ReturnType<AccountDatabase['snapshot']>, row: AccountRecord, kind: AccountKind): ManagedAccountView {
    const adapter = adapterOfKind(kind);
    const caps = adapter.capabilities(hostOnly);
    const { route, problem } = resolveRouteForRow(row, kind);
    const delegateDefaults = delegateGroupsOf(snap, row);
    const activeId = snap.active[row.family];
    const isDefault = activeId === row.id || (activeId === null && row.id === 'default');
    return {
      id: row.id,
      family: row.family,
      kind,
      label: row.label,
      place: row.place ?? null,
      route,
      routeProblem: problem,
      disabled: row.disabled,
      loggedIn: defaultLoggedIn(row),
      isDefault,
      delegateDefaults,
      displayGroup: row.displayGroup ?? null,
      maxRuns: row.maxRuns ?? null,
      shown: row.shown,
      movedTo: row.movedTo ?? null,
      capabilities: caps,
    };
  }

  function computeUsage(row: AccountRecord): AccountUsage {
    return deps.checkUsage({ family: row.family, id: row.id }, row);
  }

  function checkRemoval(row: AccountRecord, opts?: { excludeFlowId?: string }): AccountRemovalCheck {
    const usage = computeUsage(row);
    const reasons: string[] = [];
    // 只有真正运行中的会话/任务和进行中的登录/换位置流程阻止移除与换位置；boundSessions 仅在 usage 中返回给界面确认，不阻止
    if (usage.running > 0) {
      reasons.push(`有 ${usage.running} 个正在执行的会话或任务`);
    }
    const activeFlowId = loginManager.activeFlowIdForAccount(row.family, row.id, opts?.excludeFlowId);
    if (activeFlowId) {
      reasons.push(`正在进行登录或换位置流程（${activeFlowId}）`);
    }
    return {
      canRemove: reasons.length === 0,
      reasons,
      usage,
    };
  }

  function capabilities(): Record<AccountKind, AccountCapabilities>;
  function capabilities(kind: AccountKind): AccountCapabilities;
  function capabilities(kind?: AccountKind): Record<AccountKind, AccountCapabilities> | AccountCapabilities {
    if (kind !== undefined) {
      return adapterOfKind(kind).capabilities(hostOnly);
    }
    const all = {} as Record<AccountKind, AccountCapabilities>;
    for (const k of ACCOUNT_KINDS) {
      all[k] = adapters[k].capabilities(hostOnly);
    }
    return all;
  }

  function list(kind?: AccountKind): ManagedAccountView[] {
    const snap = deps.db.snapshot();
    const out: ManagedAccountView[] = [];
    for (const row of snap.accounts) {
      if (!isVisibleActiveRow(row)) continue;
      if (kind !== undefined) {
        if (adapterOfKind(kind).ownsRecord(row)) {
          out.push(toView(snap, row, kind));
        }
      } else {
        out.push(toView(snap, row, resolveKind(row)));
      }
    }
    return out;
  }

  function get(accountId: string, kind?: AccountKind): ManagedAccountView | null {
    try {
      const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
      return toView(deps.db.snapshot(), row, resolvedKind);
    } catch (err) {
      if (err instanceof EngineFault && err.code === 'ACCOUNT_NOT_FOUND') return null;
      throw err;
    }
  }

  function setDisabled(accountId: string, disabled: boolean, kind?: AccountKind): ManagedAccountView {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    if (disabled && !row.disabled) {
      const usage = computeUsage(row);
      if (usage.isDefault) {
        throw fault('CONFLICT', '这是当前账号，先切换到其他账号再停用');
      }
    }
    deps.db.write([{ op: 'patch', key: { family: row.family, id: row.id }, patch: { disabled } }]);
    try {
      deps.onDelegateDefaultChanged(row.family);
    } catch {
      /* 数据库已提交，通知回调异常不影响本次结果 */
    }
    const updated = findActiveRecord(accountId, resolvedKind);
    return toView(deps.db.snapshot(), updated.row, resolvedKind);
  }

  function previewRemove(accountId: string, kind?: AccountKind): AccountRemovalCheck {
    const { row } = findActiveRecord(accountId, kind);
    return checkRemoval(row);
  }

  async function remove(accountId: string, kind?: AccountKind): Promise<void> {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    const check = checkRemoval(row);
    if (!check.canRemove) {
      throw fault('CONFLICT', `账号正在使用，无法移除：${check.reasons.join('；')}`);
    }
    await adapterOfKind(resolvedKind).remove(row.id);
  }

  async function purge(req: AccountPurgeRequest): Promise<void> {
    return deps.purgeAccount(req);
  }

  async function test(accountId: string, opts?: { kind?: AccountKind; signal?: AbortSignal }): Promise<AccountTestResult> {
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    return adapterOfKind(kind).test(row.id, opts?.signal ? { signal: opts.signal } : undefined);
  }

  async function fetchRawQuota(
    accountId: string,
    opts?: { kind?: AccountKind; refresh?: boolean; signal?: AbortSignal },
  ): Promise<RawQuotaResult> {
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    const adapter = adapterOfKind(kind);
    if (!adapter.fetchRawQuota) {
      throw fault('UNSUPPORTED', `该账号类型不支持额度查询`);
    }
    return adapter.fetchRawQuota(row.id, { refresh: opts?.refresh, signal: opts?.signal });
  }

  async function models(accountId: string, opts?: { kind?: AccountKind; fresh?: boolean }): Promise<CliModel[]> {
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    return adapterOfKind(kind).models(row.id, opts?.fresh !== undefined ? { fresh: opts.fresh } : undefined);
  }

  async function setLabel(accountId: string, label: string, kind?: AccountKind): Promise<ManagedAccountView> {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    await adapterOfKind(resolvedKind).setLabel(row.id, label);
    const updated = findActiveRecord(accountId, resolvedKind);
    return toView(deps.db.snapshot(), updated.row, resolvedKind);
  }

  function displayGroups(): DisplayGroup[] {
    return deps.db.snapshot().displayGroups;
  }

  function setDisplayGroup(accountId: string, displayGroup: string | null, kind?: AccountKind): ManagedAccountView {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    deps.db.write([{ op: 'patch', key: { family: row.family, id: row.id }, patch: { displayGroup } }]);
    const updated = findActiveRecord(accountId, resolvedKind);
    return toView(deps.db.snapshot(), updated.row, resolvedKind);
  }

  async function setActive(kind: AccountKind, accountId: string | null): Promise<void> {
    if (accountId !== null) {
      findActiveRecord(accountId, kind);
    }
    await adapterOfKind(kind).setActive(accountId);
  }

  function setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): void {
    deps.db.write([{ op: 'delegate', group, id: accountId }]);
  }

  async function runAction<A extends AccountActionName>(
    accountId: string,
    action: A,
    ...rest: AccountActionPayloadMap[A] extends void
      ? [opts?: { kind?: AccountKind; payload?: void }]
      : [opts: { kind?: AccountKind; payload: AccountActionPayloadMap[A] }]
  ): Promise<unknown> {
    const opts = rest[0];
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    const adapter = adapterOfKind(kind);
    const caps = adapter.capabilities(hostOnly);
    const declared = caps.actions.some(spec => spec.name === action);
    if (!declared) {
      throw fault('UNSUPPORTED', `账号类型 ${kind} 未声明动作 ${action}`);
    }
    return adapter.runAction(row.id, action, opts?.payload as AccountActionPayloadMap[A]);
  }

  function assertCanReplaceAccount(key: AccountKey, opts?: { excludeFlowId?: string }): void {
    const snap = deps.db.snapshot();
    const row = snap.accounts.find(a => isVisibleActiveRow(a) && a.family === key.family && a.id === key.id);
    if (!row) {
      throw fault('CONFLICT', `待替换的账号 ${key.id} 已不存在或已被移除`);
    }
    if (row.id === 'default') {
      const kind = resolveKind(row);
      const caps = adapterOfKind(kind).capabilities(hostOnly);
      if (!caps.canMoveLocalDefault) {
        throw fault('UNSUPPORTED', '该类型的本机默认账号不支持替换或换位置');
      }
    }
    const check = checkRemoval(row, opts);
    if (!check.canRemove) {
      throw fault('CONFLICT', `原账号正在使用，无法替换：${check.reasons.join('；')}`);
    }
  }

  function findDuplicateInOtherPlace(kind: AccountKind, place: AccountPlace, identityHash: string): DuplicateMatch | null {
    const adapter = adapterOfKind(kind);
    const snap = deps.db.snapshot();
    for (const row of snap.accounts) {
      if (!isVisibleActiveRow(row)) continue;
      if (!adapter.ownsRecord(row)) continue;
      if (row.identityHash !== identityHash) continue;
      const existingPlace: AccountPlace = row.place ?? 'host';
      if (existingPlace !== place) {
        return {
          existingAccountId: row.id,
          existingFamily: row.family,
          existingPlace,
          emailHint: null,
        };
      }
    }
    return null;
  }

  function findDuplicateAtTargetPlace(
    kind: AccountKind,
    place: AccountPlace,
    identityHash: string,
    excludeAccountId?: string,
  ): DuplicateMatch | null {
    const adapter = adapterOfKind(kind);
    const snap = deps.db.snapshot();
    for (const row of snap.accounts) {
      if (!isVisibleActiveRow(row)) continue;
      if (excludeAccountId && row.id === excludeAccountId) continue;
      if (!adapter.ownsRecord(row)) continue;
      if (row.identityHash !== identityHash) continue;
      const existingPlace: AccountPlace = row.place ?? 'host';
      if (existingPlace === place) {
        return {
          existingAccountId: row.id,
          existingFamily: row.family,
          existingPlace,
          emailHint: null,
        };
      }
    }
    return null;
  }

  const loginManager = new LoginFlowManager({
    db: deps.db,
    getAdapter: adapterOfKind,
    hostOnlyEngines: hostOnly,
    routeResolver: deps.routeResolver,
    vmLifecycle: deps.vmLifecycle,
    checkRoute: deps.checkRoute,
    setNetworkBinding: deps.setNetworkBinding,
    clearNetworkBinding: deps.clearNetworkBinding,
    findDuplicate: findDuplicateInOtherPlace,
    findDuplicateAtTarget: findDuplicateAtTargetPlace,
    assertCanReplace: assertCanReplaceAccount,
    commitOutcome: ({ accountId, dir, place, label, outcome, replaces }) => {
      const snap = deps.db.snapshot();
      const replaceEntries = replaces.map(key => {
        if (key.id !== 'default') return { key };
        const oldRow = snap.accounts.find(a => a.family === key.family && a.id === 'default');
        const hideIdentity = oldRow?.identityHash ?? outcome.identityHash ?? undefined;
        return hideIdentity ? { key, hideIdentity } : { key };
      });
      return outcome.commitAccount({
        id: accountId,
        dir,
        place,
        label,
        identityHash: outcome.identityHash,
        replaces: replaceEntries,
      });
    },
    onEvent: deps.onLoginEvent,
    machineId,
    timeoutMs: deps.loginTimeoutMs,
    cleanupTimeoutMs: deps.cleanupTimeoutMs,
    log: deps.log,
  });

  function startLogin(input: StartLoginInput): LoginFlowView {
    if (input.accountId) {
      const { row } = findActiveRecord(input.accountId, input.kind);
      const existingPlace: AccountPlace = row.place ?? 'host';
      if (existingPlace !== input.route.place) {
        throw fault('CONFLICT', '重登必须保持在原位置，跨位置请使用换位置接口');
      }
      const existingDir = resolveAccountDir(adapterOfKind(input.kind), row);
      return loginManager.start(input, {
        mode: 'relogin',
        targetAccountId: row.id,
        existingDir,
      });
    }
    return loginManager.start(input, { mode: 'add' });
  }

  async function writeWithNetworkRollback(
    ref: AccountRef | null,
    targetRoute: Route,
    changes: AccountChange[],
    beforeWrite?: () => void,
  ): Promise<void> {
    let prevRoute: Route | null = null;
    let bindingWritten = false;
    if (ref && targetRoute.place === 'vm') {
      try {
        prevRoute = deps.routeResolver.routeOf(ref);
      } catch {
        prevRoute = null;
      }
      await deps.setNetworkBinding(ref, targetRoute);
      bindingWritten = true;
    }
    try {
      beforeWrite?.();
      deps.db.write(changes);
    } catch (err) {
      if (bindingWritten && ref) {
        try {
          if (prevRoute && prevRoute.place === 'vm' && prevRoute.via !== 'unset') {
            await deps.setNetworkBinding(ref, prevRoute);
          } else {
            await deps.clearNetworkBinding(ref);
          }
        } catch {
          deps.log?.(`[account-facade] rollback-network-binding-failed account=${ref.accountId}`);
        }
      }
      throw err;
    }
  }

  /** 异步等待（如启 VM、检查目录、写网络绑定）后重新核对原账号仍可换位置 */
  function recheckOriginForRelocate(
    family: AccountFamily,
    id: string,
    expectedPlace: AccountPlace,
  ): { snap: ReturnType<AccountDatabase['snapshot']>; row: AccountRecord } {
    const snap = deps.db.snapshot();
    const fresh = snap.accounts.find(a => isVisibleActiveRow(a) && a.family === family && a.id === id);
    if (!fresh) {
      throw fault('CONFLICT', '原账号已被移除、隐藏或换走，无法继续换位置');
    }
    if ((fresh.place ?? 'host') !== expectedPlace) {
      throw fault('CONFLICT', '原账号位置已变更，无法继续换位置');
    }
    const check = checkRemoval(fresh);
    if (!check.canRemove) {
      throw fault('CONFLICT', `原账号状态已变化，无法换位置：${check.reasons.join('；')}`);
    }
    return { snap, row: fresh };
  }

  async function setRoute(
    accountId: string,
    targetRoute: Route,
    kind?: AccountKind,
    opts?: RouteChangeOptions,
  ): Promise<RouteChangeResult> {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    const adapter = adapterOfKind(resolvedKind);
    const caps = adapter.capabilities(hostOnly);
    if (!caps.places.includes(targetRoute.place)) {
      throw fault('UNSUPPORTED', caps.vmUnavailableReason ?? `该账号类型不支持在 ${targetRoute.place} 运行`);
    }

    const currentPlace: AccountPlace = row.place ?? 'host';

    // 1. 同在虚拟机内切换直连 / 节点：只改网络绑定，不重登
    if (currentPlace === 'vm' && targetRoute.place === 'vm') {
      if (targetRoute.via === 'unset') {
        throw fault('CONFLICT', '必须明确选择节点或直连出口');
      }
      const check = checkRemoval(row);
      if (!check.canRemove && loginManager.activeFlowIdForAccount(row.family, row.id)) {
        throw fault('CONFLICT', `账号正在使用，无法改出口：${check.reasons.join('；')}`);
      }
      await deps.setNetworkBinding(accountRefOf(resolvedKind, row.id), targetRoute);
      return { status: 'updated', accountId: row.id, route: { ...targetRoute } };
    }

    // 同在本机：若数据库里 place 仍为空（旧记录），写回 'host'
    if (currentPlace === 'host' && targetRoute.place === 'host') {
      if (row.place === undefined) {
        deps.db.setPlace({ family: row.family, id: row.id }, 'host');
      }
      return { status: 'updated', accountId: row.id, route: { place: 'host' } };
    }

    // 本机默认账号跨位置前先校验类型是否支持隐藏/迁移
    if (row.id === 'default' && !caps.canMoveLocalDefault) {
      throw fault('UNSUPPORTED', '该类型的本机默认账号不支持移除或换位置');
    }

    // 2. 跨位置（本机 ↔ 虚拟机）：先走移除同款占用检查（含进行中登录检查）与同账号并发换位置互斥
    const routeChangeKey = `${row.family}:${row.id}`;
    if (activeRouteChanges.has(routeChangeKey)) {
      throw fault('CONFLICT', '该账号正在换位置，请勿重复操作');
    }
    const check = checkRemoval(row);
    if (!check.canRemove) {
      throw fault('CONFLICT', `账号正在使用，无法换位置：${check.reasons.join('；')}`);
    }

    activeRouteChanges.add(routeChangeKey);
    try {
      // 3. 先查目标处是否已有同类型同身份的可见活跃账号（未移除、未隐藏）
      if (row.identityHash) {
        const snap = deps.db.snapshot();
        const existingAtTarget = snap.accounts.find(
          c =>
            isVisibleActiveRow(c)
            && c.id !== row.id
            && adapter.ownsRecord(c)
            && c.identityHash === row.identityHash
            && (c.place ?? 'host') === targetRoute.place,
        );
        if (existingAtTarget) {
          if (opts?.onDuplicate !== 'use-existing') {
            return {
              status: 'duplicate',
              existingAccountId: existingAtTarget.id,
              existingPlace: targetRoute.place,
            };
          }
          if (existingAtTarget.disabled && (isDefaultRow(snap, row) || delegateGroupsOf(snap, row).length > 0)) {
            throw fault(
              'CONFLICT',
              '目标位置的已有账号已停用，当前默认账号不能直接切换到已停用账号，请先启用目标账号或先切换默认账号',
            );
          }
          const now = Date.now();
          const changes: AccountChange[] = [
            {
              op: 'replaceMoved',
              from: { family: row.family, id: row.id },
              to: { family: existingAtTarget.family, id: existingAtTarget.id },
              at: now,
              ...(row.id === 'default' && row.identityHash ? { hideIdentity: row.identityHash } : {}),
            },
          ];
          await writeWithNetworkRollback(
            targetRoute.place === 'vm' ? accountRefOf(resolvedKind, existingAtTarget.id) : null,
            targetRoute,
            changes,
            () => {
              const { snap: freshSnap, row: freshOrigin } = recheckOriginForRelocate(row.family, row.id, currentPlace);
              const freshTarget = freshSnap.accounts.find(
                c => isVisibleActiveRow(c) && c.family === existingAtTarget.family && c.id === existingAtTarget.id,
              );
              if (!freshTarget || (freshTarget.place ?? 'host') !== targetRoute.place) {
                throw fault('CONFLICT', '目标位置的已有账号状态已变化，请重试');
              }
              if (freshTarget.disabled && (isDefaultRow(freshSnap, freshOrigin) || delegateGroupsOf(freshSnap, freshOrigin).length > 0)) {
                throw fault(
                  'CONFLICT',
                  '目标位置的已有账号已停用，当前默认账号不能直接切换到已停用账号，请先启用目标账号或先切换默认账号',
                );
              }
            },
          );
          deps.log?.(`[account-facade] relocate-use-existing kind=${resolvedKind} from=${row.id} to=${existingAtTarget.id} place=${targetRoute.place}`);
          return {
            status: 'restored',
            accountId: existingAtTarget.id,
            previousAccountId: row.id,
            route: { ...targetRoute },
          };
        }
      }

      // 4. 查目标处是否已有同类型同身份的已软移除账号或已隐藏本机默认账号且目录仍在
      if (row.identityHash) {
        const candidates = deps.db
          .byIdentityAll(row.family, row.identityHash)
          .filter(c => {
            if (c.id === row.id) return false;
            if (!adapter.ownsRecord(c)) return false;
            if ((c.place ?? 'host') !== targetRoute.place) return false;
            if (c.id === 'default') {
              return caps.canMoveLocalDefault && c.removedAt === null && c.hiddenIdentity !== undefined;
            }
            return c.removedAt !== null && Boolean(c.dir) && fs.existsSync(c.dir!);
          });

        if (candidates.length > 0) {
          let lease: VmLease | null = null;
          let skipRestoreForVmInstall = false;
          if (targetRoute.place === 'vm') {
            try {
              lease = await deps.vmLifecycle.acquire(
                { kind: 'login', id: `relocate_inspect_${randomUUID().slice(0, 8)}` },
                { start: true },
              );
            } catch (err) {
              if (isInstallRequiredError(err)) {
                // 虚拟机尚未安装：交给登录流程处理 need-vm → installing
                skipRestoreForVmInstall = true;
              } else {
                throw err;
              }
            }
          }

          let inspectedAsync = false;
          if (!skipRestoreForVmInstall) {
            try {
              for (const candidate of candidates) {
                const inspectPath = resolveAccountDir(adapter, candidate);
                inspectedAsync = true;
                const info = await adapter.inspectDir(inspectPath, targetRoute.place, candidate.id);
                const identityMatches = !info.identityHash || info.identityHash === row.identityHash;
                if (info.loggedIn && identityMatches) {
                  const verifyRestoreStillValid = (): void => {
                    recheckOriginForRelocate(row.family, row.id, currentPlace);
                    const freshCandidate = deps.db
                      .snapshot(true)
                      .accounts.find(a => a.family === candidate.family && a.id === candidate.id);
                    if (!freshCandidate || (freshCandidate.place ?? 'host') !== targetRoute.place) {
                      throw fault('CONFLICT', '目标位置的旧账号状态已变化，无法恢复');
                    }
                    if (candidate.id === 'default') {
                      if (!(caps.canMoveLocalDefault && freshCandidate.removedAt === null && freshCandidate.hiddenIdentity !== undefined)) {
                        throw fault('CONFLICT', '目标位置的本机默认账号状态已变化，无法恢复');
                      }
                    } else if (!(freshCandidate.removedAt !== null && Boolean(freshCandidate.dir) && fs.existsSync(freshCandidate.dir!))) {
                      throw fault('CONFLICT', '目标位置的旧账号已被恢复或目录已清理，无法恢复');
                    }
                  };
                  // 写网络绑定之前先重查一次：若已失效，直接拒绝且不写绑定、不写库
                  verifyRestoreStillValid();
                  const now = Date.now();
                  const changes: AccountChange[] = [
                    {
                      op: 'restore',
                      key: { family: candidate.family, id: candidate.id },
                      place: targetRoute.place,
                      ...(candidate.id !== 'default' ? { label: row.label } : {}),
                    },
                    {
                      op: 'replaceMoved',
                      from: { family: row.family, id: row.id },
                      to: { family: candidate.family, id: candidate.id },
                      at: now,
                      ...(row.id === 'default' && row.identityHash ? { hideIdentity: row.identityHash } : {}),
                    },
                  ];
                  await writeWithNetworkRollback(
                    targetRoute.place === 'vm' ? accountRefOf(resolvedKind, candidate.id) : null,
                    targetRoute,
                    changes,
                    // 写网络绑定之后、写库之前再重查一次：不通过时自动撤回网络绑定
                    verifyRestoreStillValid,
                  );
                  deps.log?.(`[account-facade] relocate-restored kind=${resolvedKind} from=${row.id} to=${candidate.id} place=${targetRoute.place}`);
                  return {
                    status: 'restored',
                    accountId: candidate.id,
                    previousAccountId: row.id,
                    route: { ...targetRoute },
                  };
                }
              }
            } finally {
              lease?.release();
            }
          }
          if (inspectedAsync || targetRoute.place === 'vm') {
            // 等完 VM 启动或检查目录后准备落到新登录前，也要再确认原账号仍有效
            recheckOriginForRelocate(row.family, row.id, currentPlace);
          }
        }
      }

      // 5. 目标处无可用旧目录或旧登录已失效：走登录流程
      const flow = loginManager.start(
        {
          kind: resolvedKind,
          route: { ...targetRoute },
          label: row.label,
        },
        {
          mode: 'relocate',
          targetAccountId: row.id,
          expectedIdentityHash: row.identityHash ?? null,
        },
      );
      return { status: 'login-started', flow };
    } finally {
      activeRouteChanges.delete(routeChangeKey);
    }
  }

  return {
    capabilities,
    list,
    get,
    setDisabled,
    previewRemove,
    remove,
    purge,
    test,
    fetchRawQuota,
    models,
    setLabel,
    displayGroups,
    setDisplayGroup,
    setActive,
    setDelegateDefault,
    runAction,
    startLogin,
    listLogins: () => loginManager.list(),
    getLogin: flowId => loginManager.get(flowId),
    submitLoginCode: (flowId, code) => loginManager.submitCode(flowId, code),
    submitLoginAnswer: (flowId, value) => loginManager.submitAnswer(flowId, value),
    confirmInstallVm: flowId => loginManager.confirmInstallVm(flowId),
    retryLogin: flowId => loginManager.retry(flowId),
    updateLoginRoute: (flowId, route) => loginManager.updateRoute(flowId, route),
    resolveDuplicate: (flowId, choice) => loginManager.resolveDuplicate(flowId, choice),
    cancelLogin: (flowId, reason) => loginManager.cancel(flowId, reason),
    setRoute,
    activeStagingDirs: () => loginManager.activeStagingDirs(),
    dispose: () => loginManager.dispose(),
  };
}
