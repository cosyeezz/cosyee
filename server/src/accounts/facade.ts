import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_KINDS,
  ACCOUNT_KIND_ENGINE,
  familyOfKind, familyForGroup, isDelegateAccountGroup,
  type AccountDedupeResult, type ApiModelListing, type ApiModelMap, type PreviewApiModelsInput,
  type LocalImportStatus, type ManageModelMapOptions, type ModelMapQuery,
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
  type Route,
  type RouteChangeOptions,
  type RouteChangeResult,
  type StartLoginInput,
} from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import { HttpError, ACCOUNT_ID_RE, ROUTE_ACCOUNT_RE } from '../workspaces.js';
import { AccountRefusal } from './refusal.js';
import { verifyDirectoryPlace } from './isolated.js';
import { requireAccount, writeGroup, writeMaxRuns, writeShown, type UpdateLimit } from './manageMutations.js';
import { AccountBusyFault } from './types.js';
import { groupOf, present } from './account-snapshot.js';
import { kindOfRecord as resolveKind, recordAuthClass } from './record-kind.js';
import type { VmLifecycle } from '../vm/lifecycle.js';
import { createDefaultAdapters, type DefaultAdaptersDeps } from './adapters/index.js';
import type { AccountDatabase, AccountRecord, DisplayGroup } from './database.js';
import {
  AccountLockPool,
  DEFAULT_CLEANUP_TIMEOUT_MS,
  getLoginInProgressInfo,
  LoginFlowManager, requireLoginRoute, loginVm, type LoginVm,
  sanitizeLoginMessage,
  LoginInProgressFault,
  withNetworkBindingRollback,
  type DuplicateMatch,
  type NetworkBindingOps,
  type RawNetworkBinding,
  type ReplaceCheckResult,
  type ReplaceCheckTarget,
  type VmBoundRoute,
} from './loginFlow.js';
import type { RouteResolver } from './route.js';
import type { AccountAdapter } from './types.js';
import type { FlowOutcome, GuestLoginServices } from './guestLogin.js';

export { AccountBusyFault, getLoginInProgressInfo, LoginInProgressFault, withNetworkBindingRollback };
export type { NetworkBindingOps, RawNetworkBinding, VmBoundRoute };

import type { NetworkRouteCheckResult } from './loginTargets.js';
export type { NetworkRouteCheckResult };

export interface ManagementSources {
  dedupe(family: AccountFamily): Promise<AccountDedupeResult>;
  modelMapOptions(query: ModelMapQuery, signal?: AbortSignal): Promise<ManageModelMapOptions>;
  saveGroupModelMap(tag: string, models: ApiModelMap | null): Promise<void>;
  previewApiModels(input: PreviewApiModelsInput, signal?: AbortSignal): Promise<ApiModelListing>;
  localImports(kind: AccountKind): LocalImportStatus[];
}

export interface AccountFacadeBaseDeps extends NetworkBindingOps {
  guest?: GuestLoginServices;
  forVm?: (id: string) => LoginVm;
  forceRemove?(ref: AccountRef): Promise<void>;
  loginTargets: import('./loginTargets.js').LoginTargets;
  management: ManagementSources;
  updateLimit: UpdateLimit;
  db: AccountDatabase;
  /** 7b 的唯一位置解析入口（必填） */
  routeResolver: RouteResolver;
  /** 虚拟机生命周期（必填，用于登录、换位置时检查目标目录） */
  vmLifecycle: VmLifecycle | Pick<VmLifecycle, 'acquire' | 'start' | 'status'>;
  /** 检查账号当前占用情况（必填，用于停用、移除与换位置前检查） */
  checkUsage: (key: AccountKey, record: AccountRecord) => AccountUsage;
  /** 停用/启用引起委派默认变更后的通知回调（必填，对应 http.ts 旧逻辑） */
  onDelegateDefaultChanged: (group: DelegateAccountGroup) => void;
  /** 彻底清理账号目录（必填，对接 AccountService.purge） */
  purgeAccount: (req: AccountPurgeRequest) => Promise<void>;
  /** 校验虚拟机出口是否就绪（必填，节点在线与否） */
  checkRoute: (route: Route, signal: AbortSignal) => Promise<NetworkRouteCheckResult> | NetworkRouteCheckResult;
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

export interface AccountFacade extends ManagementSources {
  setShown(accountId: string, shown: boolean, kind: AccountKind): void;
  setMaxRuns(accountId: string, maxRuns: number | null, kind: AccountKind): void;
  confirmInitialPlace(accountId: string, place: AccountPlace, kind: AccountKind): void | Promise<void>;
  createDisplayGroup(family: AccountFamily, name: string): void;
  renameDisplayGroup(family: AccountFamily, groupId: string, name: string): void;
  deleteDisplayGroup(family: AccountFamily, groupId: string): void;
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
  remove(accountId: string, kind?: AccountKind, force?: boolean): Promise<void>;
  /** 彻底清理已移除账号的目录 */
  purge(req: AccountPurgeRequest, kind?: AccountKind): Promise<void>;
  /** 连通性测试 */
  test(accountId: string, opts?: { kind?: AccountKind; signal?: AbortSignal }): Promise<AccountTestResult>;
  /** 列出模型 */
  models(accountId: string, opts?: { kind?: AccountKind; fresh?: boolean; signal?: AbortSignal }): Promise<CliModel[]>;
  /** 修改标签（委托适配器调用原管理器） */
  setLabel(accountId: string, label: string, kind?: AccountKind): Promise<ManagedAccountView>;
  /** 管理显示分组 */
  displayGroups(): DisplayGroup[];
  setDisplayGroup(accountId: string, displayGroup: string | null, kind?: AccountKind): ManagedAccountView;
  /** 切换默认账号（委托适配器调用原管理器） */
  setActive(kind: AccountKind, accountId: string | null): Promise<void>;
  /** 切换委派组默认账号 */
  setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): { ok: true; group: DelegateAccountGroup; accountId: string | null; defaultAccounts: Partial<Record<DelegateAccountGroup, string>> };
  /** 执行适配器声明的类型特有动作（强类型参数，拒绝未声明的动作名） */
  runAction<A extends AccountActionName>(
    accountId: string,
    action: A,
    ...rest: AccountActionPayloadMap[A] extends void
      ? [opts?: { kind?: AccountKind; payload?: void }]
      : [opts: { kind?: AccountKind; payload: AccountActionPayloadMap[A]; signal?: AbortSignal }]
  ): Promise<unknown>;
  /** 登录流程管理 */
  startLogin(input: StartLoginInput): LoginFlowView;
  /** 列表仅返回脱敏摘要（不含 url、userCode、prompt、emailHint） */
  listLogins(): Omit<LoginFlowSummary, 'mine'>[];
  /** 单条查询返回完整视图 */
  getLogin(flowId: string): LoginFlowView | null;
  submitLoginCode(flowId: string, code: string): Promise<LoginFlowView>;
  submitLoginAnswer(flowId: string, value: unknown): Promise<LoginFlowView>;
  confirmInstallVm(flowId: string): Promise<LoginFlowView>;
  retryLogin(flowId: string): Promise<LoginFlowView>;
  updateLoginRoute(flowId: string, route: Route): Promise<LoginFlowView>;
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
  /** 停止门面并清理所有进行中的登录流程（幂等） */
  dispose(): Promise<void>;
}

const DEFAULT_MACHINE = 'local';

// 路由解析器将绑定节点为空、节点已不存在都映射为 unset；读取失败不能视作删除。
function lineDeleted(route: Extract<Route, { place: 'vm' }>): boolean {
  return route.via === 'unset' || (route.via === 'node' && !route.nodeId);
}

type TransitionVerifyResult =
  | { status: 'ok'; snap: ReturnType<AccountDatabase['snapshot']>; row: AccountRecord }
  | { status: 'busy'; reason: string }
  | { status: 'changed'; reason: string };

interface TransitionVerifySpec {
  key: AccountKey;
  expectedPlace: AccountPlace | undefined;
  expectedVmId?: string;
  legacyGeneration?: number;
  /** 不传表示不核对；null 表示当初没有身份，现在有了就算已变化 */
  expectedIdentity?: string | null;
  allowUnsetIdentity?: boolean;
  expectedKind?: AccountKind;
  excludeFlowId?: string;
  excludeLockOwner?: string;
  requireMovableDefault?: boolean;
  checkOccupancy?: boolean;
}

function defaultLoggedIn(row: AccountRecord): boolean {
  if (row.api?.kind === 'api') return true;
  return row.observation?.login.status === 'loggedIn';
}

function isVisibleActiveRow(row: AccountRecord): boolean {
  return row.removedAt === null && row.hiddenIdentity === undefined;
}

export function createAccountFacade(deps: AccountFacadeDeps): AccountFacade {
  const machineId = deps.machineId ?? DEFAULT_MACHINE;
  const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const accountLocks = new AccountLockPool();
  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const adapters: Record<AccountKind, AccountAdapter> = deps.adapterDeps
    ? { ...createDefaultAdapters(deps.adapterDeps), ...(deps.adapters ?? {}) }
    : { ...deps.adapters };

  function atTarget(row: AccountRecord, route: Route): boolean {
    return row.place === route.place && (route.place === 'host' || row.vmId === route.vmId);
  }

  function assertNotDisposed(): void {
    if (disposed) {
      throw fault('CONFLICT', '账号服务正在关闭，无法执行该操作');
    }
  }

  function adapterOfKind(kind: AccountKind): AccountAdapter {
    const adapter = adapters[kind];
    if (!adapter) {
      throw fault('UNSUPPORTED', `不支持的账号类型: ${String(kind)}`);
    }
    return adapter;
  }

  function findActiveRecord(accountId: string, kind?: AccountKind): { row: AccountRecord; kind: AccountKind } {
    const snap = deps.db.snapshot();
    if (kind) {
      const family = familyOfKind(kind);
      const row = snap.accounts.find(a => a.family === family && a.id === accountId);
      if (!row || !isVisibleActiveRow(row) || !adapterOfKind(kind).ownsRecord(row)) {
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
    const group = groupOf(row);
    const groups: DelegateAccountGroup[] = snap.delegateDefaults?.[group] === row.id ? [group] : [];
    if (group === 'kiro' && snap.delegateDefaults?.kirocli === row.id) groups.push('kirocli');
    return groups;
  }

  function toView(snap: ReturnType<AccountDatabase['snapshot']>, row: AccountRecord, kind: AccountKind): ManagedAccountView {
    const adapter = adapterOfKind(kind);
    const caps = adapter.capabilities();
    const { route, problem } = resolveRouteForRow(row, kind);
    const delegateDefaults = delegateGroupsOf(snap, row);
    const reloginProblem = adapter.reloginProblem(row.id);
    const isDefault = isDefaultRow(snap, row);
    return {
      id: row.id, authClass: recordAuthClass(kind, row),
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
      reloginProblem: reloginProblem === null ? null : sanitizeLoginMessage(reloginProblem, '暂时无法重新登录'),
    };
  }

  function computeUsage(row: AccountRecord): AccountUsage {
    return deps.checkUsage({ family: row.family, id: row.id }, row);
  }

  function checkOccupancy(row: AccountRecord, opts?: { excludeFlowId?: string; excludeLockOwner?: string }): AccountRemovalCheck {
    const usage = computeUsage(row);
    const reasons: string[] = [];
    // 只有真正运行中的会话/任务和进行中的登录或配置写入阻止移除与重登；boundSessions 仅在 usage 中返回给界面确认，不阻止
    if (usage.running > 0) {
      reasons.push(`有 ${usage.running} 个正在执行的会话或任务`);
    }
    const activeFlowId = loginManager.activeFlowIdForAccount(row.family, row.id, opts?.excludeFlowId);
    if (activeFlowId) {
      reasons.push(`正在登录（${activeFlowId}）`);
    }
    if (accountLocks.isLocked({ family: row.family, id: row.id }, opts?.excludeLockOwner)) {
      reasons.push('正在保存账号配置');
    }
    return {
      canRemove: reasons.length === 0,
      reasons,
      usage,
    };
  }

  function verifyAccountForTransition(spec: TransitionVerifySpec): TransitionVerifyResult {
    const snap = deps.db.snapshot();
    const row = snap.accounts.find(a => a.family === spec.key.family && a.id === spec.key.id);
    if (!row) {
      return { status: 'changed', reason: '账号已不存在或已被移除' };
    }
    if (spec.expectedKind && !adapterOfKind(spec.expectedKind).ownsRecord(row)) {
      return { status: 'changed', reason: '账号类型已变化' };
    }
    if (!isVisibleActiveRow(row)) return { status: 'changed', reason: '账号已被移除、隐藏或换走' };

    const unassigned = !row.place || (row.place === 'vm' && !row.vmId);
    if (row.place !== spec.expectedPlace || (row.place === 'vm' && row.vmId !== spec.expectedVmId)
      || (unassigned ? row.generation !== spec.legacyGeneration : spec.legacyGeneration !== undefined)) {
      return { status: 'changed', reason: '账号所在位置已变更' };
    }

    if (spec.expectedIdentity !== undefined) {
      const actualIdentity = row.identityHash ?? null;
      const stillUnset = spec.allowUnsetIdentity === true && actualIdentity === null;
      if (!stillUnset && actualIdentity !== (spec.expectedIdentity || null)) {
        return { status: 'changed', reason: '账号身份已变更' };
      }
    }

    if (spec.requireMovableDefault && row.id === 'default') {
      const kind = spec.expectedKind ?? resolveKind(row);
      if (!adapterOfKind(kind).capabilities().canMoveLocalDefault) {
        return { status: 'changed', reason: '该类型的本机默认账号不支持替换或换位置' };
      }
    }

    const shouldCheckOccupancy = spec.checkOccupancy ?? true;
    if (shouldCheckOccupancy) {
      const check = checkOccupancy(row, {
        ...(spec.excludeFlowId ? { excludeFlowId: spec.excludeFlowId } : {}),
        ...(spec.excludeLockOwner ? { excludeLockOwner: spec.excludeLockOwner } : {}),
      });
      if (!check.canRemove) {
        return { status: 'busy', reason: `账号正在使用，无法替换或换位置：${check.reasons.join('；')}` };
      }
    }

    return { status: 'ok', snap, row };
  }

  function requireTransitionOk(spec: TransitionVerifySpec): { snap: ReturnType<AccountDatabase['snapshot']>; row: AccountRecord } {
    assertNotDisposed();
    const res = verifyAccountForTransition(spec);
    if (res.status !== 'ok') {
      throw res.status === 'busy'
        ? new AccountBusyFault(res.reason)
        : fault('CONFLICT', res.reason, { retryable: false });
    }
    return { snap: res.snap, row: res.row };
  }

  function capabilities(): Record<AccountKind, AccountCapabilities>;
  function capabilities(kind: AccountKind): AccountCapabilities;
  function capabilities(kind?: AccountKind): Record<AccountKind, AccountCapabilities> | AccountCapabilities {
    if (kind !== undefined) {
      return adapterOfKind(kind).capabilities();
    }
    const all = {} as Record<AccountKind, AccountCapabilities>;
    for (const k of ACCOUNT_KINDS) {
      all[k] = adapters[k].capabilities();
    }
    return all;
  }

  function list(kind?: AccountKind): ManagedAccountView[] {
    const snap = deps.db.snapshot();
    const out: ManagedAccountView[] = [];
    for (const row of snap.accounts) {
      if (!isVisibleActiveRow(row) || !present(row)) continue;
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
      const login = loginManager.activeFlowIdForAccount(row.family, row.id);
      if (login) throw new LoginInProgressFault(login, '正在登录，无法停用');
      let check: AccountRemovalCheck;
      try { check = checkOccupancy(row); }
      catch { throw new AccountBusyFault('无法确认当前账号，请刷新后重试'); }
      if (!check.canRemove || check.usage.running !== 0 || typeof check.usage.isDefault !== 'boolean') {
        throw new AccountBusyFault('无法确认账号空闲，请刷新后重试');
      }
      if (check.usage.isDefault) {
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

  function checkRemoval(row: AccountRecord): AccountRemovalCheck {
    const check = checkOccupancy(row);
    if (row.family === 'codebuddy' && deps.db.byCodeBuddyReference(row.id).length) {
      check.reasons.push('请先移除使用此 CodeBuddy 账号的主账号');
      check.canRemove = false;
    }
    return check;
  }

  function previewRemove(accountId: string, kind?: AccountKind): AccountRemovalCheck {
    const { row } = findActiveRecord(accountId, kind);
    return checkRemoval(row);
  }

  async function remove(accountId: string, kind?: AccountKind, force?: boolean): Promise<void> {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    if (force === true) {
      if (!deps.forceRemove) throw fault('UNSUPPORTED', '当前服务不支持强制移除账号');
      return deps.forceRemove(accountRefOf(resolvedKind, row.id));
    }
    const login = loginManager.activeFlowIdForAccount(row.family, row.id);
    if (login) throw new LoginInProgressFault(login, `正在登录（${login}），无法移除`);
    const check = checkRemoval(row);
    if (!check.canRemove) {
      throw new AccountBusyFault(`账号正在使用，无法移除：${check.reasons.join('；')}`);
    }
    await adapterOfKind(resolvedKind).remove(row.id);
  }

  async function purge(req: AccountPurgeRequest, kind?: AccountKind): Promise<void> {
    if (req.confirm !== 'purge') throw new HttpError(400, '清理账号需要明确确认');
    const row = deps.db.get(req);
    if (!row || (kind && !adapterOfKind(kind).ownsRecord(row))) throw fault('ACCOUNT_NOT_FOUND', '账号不存在');
    if (row.removedAt === null) throw fault('CONFLICT', '只能清理已移除的账号');
    try { await deps.purgeAccount(req); }
    catch { throw new AccountBusyFault('账号暂不可清理'); }
  }

  async function test(accountId: string, opts?: { kind?: AccountKind; signal?: AbortSignal }): Promise<AccountTestResult> {
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    return adapterOfKind(kind).test(row.id, opts?.signal ? { signal: opts.signal } : undefined);
  }

  async function models(accountId: string, opts?: { kind?: AccountKind; fresh?: boolean; signal?: AbortSignal }): Promise<CliModel[]> {
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    return adapterOfKind(kind).models(row.id, { fresh: opts?.fresh, signal: opts?.signal });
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
    writeGroup(deps.db, { op: 'set', family: row.family, id: row.id, groupId: displayGroup });
    const updated = findActiveRecord(accountId, resolvedKind);
    return toView(deps.db.snapshot(), updated.row, resolvedKind);
  }

  async function setActive(kind: AccountKind, accountId: string | null): Promise<void> {
    if (accountId !== null) {
      findActiveRecord(accountId, kind);
    }
    await adapterOfKind(kind).setActive(accountId);
  }

  function setDelegateDefault(group: DelegateAccountGroup, accountId: string | null) {
    if (!isDelegateAccountGroup(group)) throw new HttpError(400, 'group 不合法');
    if (accountId === '') accountId = null;
    if (accountId !== null) {
      if (!ROUTE_ACCOUNT_RE.test(accountId)) throw new HttpError(400, 'accountId 不合法');
      if (!ACCOUNT_ID_RE.test(accountId)) throw new HttpError(404, '账号不存在或不属于该类型');
      const row = requireAccount(deps.db, { family: familyForGroup(group), id: accountId });
      const expected = groupOf(row);
      if (expected !== group && !(expected === 'kiro' && group === ACCOUNT_KIND_ENGINE.kiro)) throw new HttpError(404, '账号不存在或不属于该类型');
      if (row.disabled) throw new HttpError(400, '账号已停用');
    }
    deps.db.write([{ op: 'delegate', group, id: accountId }]);
    try { deps.onDelegateDefaultChanged(group); } catch { /* 已提交 */ }
    return { ok: true as const, group, accountId, defaultAccounts: deps.db.snapshot().delegateDefaults ?? {} };
  }

  async function runAction<A extends AccountActionName>(
    accountId: string,
    action: A,
    ...rest: AccountActionPayloadMap[A] extends void
      ? [opts?: { kind?: AccountKind; payload?: void }]
      : [opts: { kind?: AccountKind; payload: AccountActionPayloadMap[A]; signal?: AbortSignal }]
  ): Promise<unknown> {
    const opts = rest[0];
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    const adapter = adapterOfKind(kind);
    const caps = adapter.capabilities();
    const declared = caps.actions.some(spec => spec.name === action);
    if (!declared) {
      throw fault('UNSUPPORTED', `账号类型 ${kind} 未声明动作 ${action}`);
    }
    return adapter.runAction(row.id, action, opts?.payload as AccountActionPayloadMap[A], opts && 'signal' in opts ? opts.signal : undefined);
  }

  function checkReplaceTarget(target: ReplaceCheckTarget): ReplaceCheckResult {
    if (disposed) {
      return { status: 'changed', reason: '账号服务正在关闭，无法执行该操作' };
    }
    const res = verifyAccountForTransition({
      key: target.key,
      expectedPlace: target.expectedPlace, expectedVmId: target.expectedVmId,
      legacyGeneration: target.legacyGeneration,
      expectedIdentity: target.expectedIdentity,
      allowUnsetIdentity: target.allowUnsetIdentity,
      expectedKind: target.expectedKind,
      excludeFlowId: target.excludeFlowId,
      excludeLockOwner: target.excludeLockOwner,
      requireMovableDefault: true,
      checkOccupancy: true,
    });
    if (res.status === 'ok') return { status: 'ok' };
    return res;
  }

  function findDuplicate(kind: AccountKind, outcome: FlowOutcome, exclude: readonly string[]): DuplicateMatch | null {
    if (!outcome.identityHash) return null;
    const adapter = adapterOfKind(kind);
    for (const row of deps.db.snapshot().accounts) {
      if (!isVisibleActiveRow(row) || !adapter.ownsRecord(row) || exclude.includes(row.id)) continue;
      if (recordAuthClass(kind, row) === 'api') continue;
      if (row.guest || (kind === 'claude' || kind === 'kiro') && row.place === 'vm' ? row.identityHash !== outcome.identityHash : !outcome.sameIdentity(row.id)) continue;
      return { family: row.family, accountId: row.id, label: row.label, route: resolveRouteForRow(row, kind).route };
    }
    const pending = kind !== 'api' && deps.db.pendingIdentity(kind, outcome.identityHash);
    if (pending) throw fault('CONFLICT', pending);
    return null;
  }

  function assertReloginRoute(kind: AccountKind, id: string, route: Route) {
    const { row } = findActiveRecord(id, kind);
    if (atTarget(row, route)) {
      if (route.place === 'host') return;
      const { route: original, problem } = resolveRouteForRow(row, kind);
      if (problem && /^线路已(?:删除|过期)/.test(problem)) return;
      if (original?.place === 'vm' && (lineDeleted(original) || (original.via === route.via &&
        (original.via !== 'node' || (route.via === 'node' && original.nodeId === route.nodeId))))) return;
    }
    throw fault('ACCOUNT_ROUTE_FIXED', '重新登录必须沿用原位置和线路');
  }

  const loginManager = new LoginFlowManager({
    db: deps.db, guest: deps.guest,
    getAdapter: adapterOfKind,
    forVm: deps.forVm, vmLifecycle: deps.vmLifecycle,
    loginTargets: deps.loginTargets,
    checkRoute: deps.checkRoute,
    readNetworkBinding: deps.readNetworkBinding,
    setNetworkBinding: deps.setNetworkBinding,
    clearNetworkBinding: deps.clearNetworkBinding,
    findDuplicate,
    checkReplace: checkReplaceTarget, assertReloginRoute,
    accountLocks,
    commitOutcome: ({ accountId, dir, place, vmId, directoryPlace, label, outcome, replaces }) => {
      assertNotDisposed();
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
        place, vmId, directoryPlace,
        label,
        identityHash: outcome.identityHash,
        replaces: replaceEntries,
      });
    },
    onEvent: deps.onLoginEvent,
    machineId,
    timeoutMs: deps.loginTimeoutMs,
    cleanupTimeoutMs,
    log: deps.log,
  });

  function startLogin(input: StartLoginInput): LoginFlowView {
    assertNotDisposed();
    requireLoginRoute(input.route);
    if (input.kind === 'api' && input.accountId === 'default') throw new HttpError(400, '默认账号不能改为 API 账号');
    if (input.accountId) {
      const { row } = findActiveRecord(input.accountId, input.kind);
      const login = loginManager.activeFlowIdForAccount(row.family, row.id);
      if (login) throw new LoginInProgressFault(login, '该账号正在登录，请稍后重试');
      const check = checkOccupancy(row);
      if (!check.canRemove) throw new AccountBusyFault(`账号正在使用，无法重登：${check.reasons.join('；')}`);
      assertReloginRoute(input.kind, row.id, input.route);
      const adapter = adapterOfKind(input.kind);
      const problem = input.kind === 'api' && row.place !== 'vm' && adapter.reloginProblem(row.id);
      if (problem) throw new AccountRefusal(problem);
      const existingDir = row.guest ? null : resolveAccountDir(adapter, row);
      return loginManager.start(input, {
        mode: 'relogin',
        expectedGeneration: row.generation,
        expectedIdentityHash: row.identityHash ?? null,
        targetAccountId: row.id,
        existingDir,
      });
    }
    return loginManager.start(input, { mode: 'add' });
  }

  async function confirmHost(row: AccountRecord, kind: AccountKind): Promise<void> {
    const key = { family: row.family, id: row.id };
    const owner = `route:${randomUUID()}`;
    accountLocks.acquireOrThrow(owner, [key], '账号正在保存配置，请稍后重试');
    try {
      const check = () => requireTransitionOk({
        key, expectedPlace: undefined, legacyGeneration: row.generation,
        expectedKind: kind, expectedIdentity: row.identityHash ?? null, excludeLockOwner: owner,
      }).row;
      const adapter = adapterOfKind(kind);
      const dir = resolveAccountDir(adapter, check());
      const verified = await verifyDirectoryPlace(kind, dir);
      const current = check();
      if (verified !== 'host' || resolveAccountDir(adapter, current) !== dir
        || (current.id !== 'default' && current.directoryPlace !== 'host')) {
        throw new HttpError(400, '无法核验本机目录，请恢复目录后重试，或在本机新增账号并重新登录');
      }
      if (!deps.db.seedPlaces([{ key, place: 'host' }])) throw fault('CONFLICT', '账号位置已变化');
    } finally {
      accountLocks.release(owner);
    }
  }

  async function setRoute(
    accountId: string,
    targetRoute: Route,
    kind?: AccountKind,
    opts?: RouteChangeOptions,
  ): Promise<RouteChangeResult> {
    assertNotDisposed();
    let active: ReturnType<typeof findActiveRecord>;
    try { active = findActiveRecord(accountId, kind); }
    catch (err) {
      if (err instanceof EngineFault || err instanceof HttpError) throw err;
      throw fault('INTERNAL', sanitizeLoginMessage(err, '读取账号失败'));
    }
    const { row, kind: resolvedKind } = active;
    if (row.place === 'host' || row.vmId) throw fault('ACCOUNT_ROUTE_FIXED', '账号位置和线路已固定');
    requireLoginRoute(targetRoute);
    const adapter = adapterOfKind(resolvedKind);
    const caps = adapter.capabilities();
    if (!caps.places.includes(targetRoute.place)) {
      throw fault('UNSUPPORTED', caps.vmUnavailableReason ?? `该账号类型不支持在 ${targetRoute.place} 运行`);
    }

    const currentPlace = row.place;
    if (!currentPlace && targetRoute.place === 'host' && (row.id === 'default' || row.directoryPlace === 'host')) {
      await confirmHost(row, resolvedKind);
      return { status: 'updated', accountId: row.id, route: { place: 'host' } };
    }
    const originKey = { family: row.family, id: row.id };
    if (targetRoute.place === 'vm') loginVm(deps, targetRoute);
    const lockOwnerId = `route:${randomUUID()}`;

    const problem = resolvedKind === 'api' && adapter.reloginProblem(row.id);
    if (problem) throw new AccountRefusal(problem);
    // 本机默认账号跨位置前先校验类型是否支持隐藏/迁移
    if (row.id === 'default' && !caps.canMoveLocalDefault) {
      throw fault('UNSUPPORTED', '该类型的本机默认账号不支持移除或换位置，请在目标位置新增账号并重新登录');
    }

    accountLocks.acquireOrThrow(lockOwnerId, [originKey], '该账号正在保存配置，请勿重复操作');
    try {
      const initialOrigin = requireTransitionOk({
        key: originKey,
        expectedPlace: currentPlace, expectedVmId: row.vmId,
        legacyGeneration: row.generation,
        expectedIdentity: row.identityHash ?? null,
        expectedKind: resolvedKind,
        requireMovableDefault: true,
        checkOccupancy: true,
        excludeLockOwner: lockOwnerId,
      });

      const latestOriginRow = initialOrigin.row;
      assertNotDisposed();
      const flow = loginManager.start(
        {
          kind: resolvedKind,
          route: { ...targetRoute },
          label: latestOriginRow.label,
          method: opts?.login?.method, apiKey: opts?.login?.apiKey, extra: opts?.login?.extra,
          provider: opts?.login?.provider, baseUrl: opts?.login?.baseUrl,
        },
        {
          mode: 'relocate',
          targetAccountId: latestOriginRow.id,
          originPlace: currentPlace, originVmId: row.vmId, expectedGeneration: row.generation,
          expectedIdentityHash: latestOriginRow.identityHash ?? null,
        },
      );
      return { status: 'login-started', flow };
    } finally {
      accountLocks.release(lockOwnerId);
    }
  }

  function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = loginManager.dispose();
    return disposePromise;
  }

  return {
    capabilities,
    list,
    get,
    setDisabled,
    setShown(id, shown, kind) {
      const { row } = findActiveRecord(id, kind);
      writeShown(deps.db, { family: row.family, id }, shown, deps.onDelegateDefaultChanged);
    },
    setMaxRuns(id, maxRuns, kind) {
      const { row } = findActiveRecord(id, kind);
      writeMaxRuns(deps.db, { family: row.family, id }, maxRuns, deps.updateLimit, deps.onDelegateDefaultChanged);
    },
    confirmInitialPlace(id, place, kind) {
      const { row } = findActiveRecord(id, kind);
      if (row.place) throw fault('CONFLICT', '账号已选择运行位置');
      if (place === 'vm') throw new HttpError(400, '虚拟机账号必须指定实例和出口并重新登录');
      return confirmHost(row, kind);
    },
    createDisplayGroup: (family, name) => writeGroup(deps.db, { op: 'create', family, name }),
    renameDisplayGroup: (family, groupId, name) => writeGroup(deps.db, { op: 'rename', family, groupId, name }),
    deleteDisplayGroup: (family, groupId) => writeGroup(deps.db, { op: 'delete', family, groupId }),
    dedupe: family => deps.management.dedupe(family),
    localImports: kind => deps.management.localImports(kind),
    modelMapOptions(query, signal) {
      if ('kind' in query) {
        findActiveRecord(query.id, query.kind);
        if (!adapters[query.kind].capabilities().actions.some(a => a.name === 'model-map')) throw fault('UNSUPPORTED', '不支持模型映射');
      }
      return deps.management.modelMapOptions(query, signal);
    },
    saveGroupModelMap: (tag, models) => deps.management.saveGroupModelMap(tag, models),
    previewApiModels(input, signal) {
      if (input.id === 'default') throw new HttpError(400, '默认账号不能使用此接口');
      const place = input.id ? findActiveRecord(input.id, 'api').row.place : input.place;
      if (place !== 'host' || input.place === 'vm') throw fault('CONFLICT', '仅已选择本机直连的账号可预览模型');
      return deps.management.previewApiModels(input, signal);
    },
    previewRemove,
    remove,
    purge,
    test,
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
    submitLoginCode: async (flowId, code) => {
      assertNotDisposed();
      return loginManager.submitCode(flowId, code);
    },
    submitLoginAnswer: async (flowId, value) => {
      assertNotDisposed();
      return loginManager.submitAnswer(flowId, value);
    },
    confirmInstallVm: async flowId => {
      assertNotDisposed();
      return loginManager.confirmInstallVm(flowId);
    },
    retryLogin: async flowId => {
      assertNotDisposed();
      return loginManager.retry(flowId);
    },
    updateLoginRoute: async (flowId, route) => {
      assertNotDisposed();
      return loginManager.updateRoute(flowId, route);
    },
    cancelLogin: (flowId, reason) => loginManager.cancel(flowId, reason),
    setRoute,
    activeStagingDirs: () => loginManager.activeStagingDirs(),
    dispose,
  };
}
