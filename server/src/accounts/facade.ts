import fs from 'node:fs';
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
  type RawQuotaResult,
  type Route,
  type RouteChangeOptions,
  type RouteChangeResult,
  type StartLoginInput,
} from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import { HttpError, ACCOUNT_ID_RE, ROUTE_ACCOUNT_RE } from '../workspaces.js';
import { AccountRefusal } from './refusal.js';
import { isIsolatedDir } from './isolated.js';
import { requireAccount, writeGroup, writeMaxRuns, writeShown, type UpdateLimit } from './manageMutations.js';
import { AccountBusyFault } from './types.js';
import { groupOf } from './account-snapshot.js';
import { kindOfRecord as resolveKind } from './record-kind.js';
import type { VmLease, VmLifecycle } from '../vm/lifecycle.js';
import { isInstallRequiredError } from '../vm/vm.js';
import { createDefaultAdapters, type DefaultAdaptersDeps } from './adapters/index.js';
import type { AccountChange, AccountDatabase, AccountRecord, DisplayGroup } from './database.js';
import {
  AccountLockPool,
  DEFAULT_CLEANUP_TIMEOUT_MS,
  getLoginInProgressInfo,
  LoginFlowManager,
  sanitizeLoginMessage,
  LoginInProgressFault,
  sanitizeErrorForThrow,
  waitWithTimeout,
  withNetworkBindingRollback,
  type DuplicateMatch,
  type NetworkBindingOps,
  type RawNetworkBinding,
  type ReplaceCheckResult,
  type ReplaceCheckTarget,
  type VmBoundRoute,
} from './loginFlow.js';
import { ROUTE_HOST_ONLY_ENGINES, type RouteResolver } from './route.js';
import type { AccountAdapter } from './types.js';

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
  loginTargets: import('./loginTargets.js').LoginTargets;
  management: ManagementSources;
  updateLimit: UpdateLimit;
  db: AccountDatabase;
  /** 7b 的唯一位置解析入口（必填） */
  routeResolver: RouteResolver;
  /** 虚拟机生命周期（必填，用于登录、换位置时检查目标目录） */
  vmLifecycle: VmLifecycle | Pick<VmLifecycle, 'acquire' | 'start' | 'status'>;
  /** 只能本机运行的引擎名单，默认取 7b 的 ROUTE_HOST_ONLY_ENGINES */
  hostOnlyEngines?: ReadonlySet<string>;
  /** 检查账号当前占用情况（必填，用于停用、移除、重复替换与换位置前检查） */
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
  confirmInitialPlace(accountId: string, place: AccountPlace, kind: AccountKind): void;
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
  remove(accountId: string, kind?: AccountKind): Promise<void>;
  /** 彻底清理已移除账号的目录 */
  purge(req: AccountPurgeRequest, kind?: AccountKind): Promise<void>;
  /** 连通性测试 */
  test(accountId: string, opts?: { kind?: AccountKind; signal?: AbortSignal }): Promise<AccountTestResult>;
  /** 留给 8c 的原始额度入口，不定义颜色和窗口分类 */
  fetchRawQuota(accountId: string, opts?: { kind?: AccountKind; refresh?: boolean; signal?: AbortSignal }): Promise<RawQuotaResult>;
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
  /** 停止门面并清理所有进行中的登录流程（幂等） */
  dispose(): Promise<void>;
}

const DEFAULT_MACHINE = 'local';

type TransitionVerifyResult =
  | { status: 'ok'; snap: ReturnType<AccountDatabase['snapshot']>; row: AccountRecord }
  | { status: 'busy'; reason: string }
  | { status: 'changed'; reason: string };

interface TransitionVerifySpec {
  key: AccountKey;
  role: 'active' | 'restorable';
  expectedPlace: AccountPlace;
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
  const hostOnly = deps.hostOnlyEngines ?? ROUTE_HOST_ONLY_ENGINES;
  const machineId = deps.machineId ?? DEFAULT_MACHINE;
  const cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const accountLocks = new AccountLockPool();
  const inFlightRouteChanges = new Set<Promise<unknown>>();
  const activeRelocateLeases = new Set<VmLease>();
  const disposeAbort = new AbortController();
  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const adapters: Record<AccountKind, AccountAdapter> = deps.adapterDeps
    ? { ...createDefaultAdapters(deps.adapterDeps), ...(deps.adapters ?? {}) }
    : { ...deps.adapters };

  const bindingOps: NetworkBindingOps = {
    readNetworkBinding: deps.readNetworkBinding,
    setNetworkBinding: deps.setNetworkBinding,
    clearNetworkBinding: deps.clearNetworkBinding,
    log: deps.log,
  };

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
    const caps = adapter.capabilities(hostOnly);
    const { route, problem } = resolveRouteForRow(row, kind);
    const delegateDefaults = delegateGroupsOf(snap, row);
    const reloginProblem = adapter.reloginProblem(row.id);
    const isDefault = isDefaultRow(snap, row);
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
      reloginProblem: reloginProblem === null ? null : sanitizeLoginMessage(reloginProblem, '暂时无法重新登录'),
    };
  }

  function computeUsage(row: AccountRecord): AccountUsage {
    return deps.checkUsage({ family: row.family, id: row.id }, row);
  }

  function checkRemoval(row: AccountRecord, opts?: { excludeFlowId?: string; excludeLockOwner?: string }): AccountRemovalCheck {
    const usage = computeUsage(row);
    const reasons: string[] = [];
    // 只有真正运行中的会话/任务和进行中的登录/换位置流程或绑定占用阻止移除与换位置；boundSessions 仅在 usage 中返回给界面确认，不阻止
    if (usage.running > 0) {
      reasons.push(`有 ${usage.running} 个正在执行的会话或任务`);
    }
    const activeFlowId = loginManager.activeFlowIdForAccount(row.family, row.id, opts?.excludeFlowId);
    if (activeFlowId) {
      reasons.push(`正在进行登录或换位置流程（${activeFlowId}）`);
    }
    if (accountLocks.isLocked({ family: row.family, id: row.id }, opts?.excludeLockOwner)) {
      reasons.push('正在换位置或切换网络出口');
    }
    return {
      canRemove: reasons.length === 0,
      reasons,
      usage,
    };
  }

  /**
   * 统一的账号流转核对函数（换位置、恢复旧登录、重复替换、虚拟机改出口共用这一处实现）：
   * 核对账号存在性、可见/可恢复角色、位置、身份、默认账号可移动性以及运行/登录占用，明确区分 busy 与 changed。
   */
  function verifyAccountForTransition(spec: TransitionVerifySpec): TransitionVerifyResult {
    const snap = deps.db.snapshot(spec.role === 'restorable');
    const row = snap.accounts.find(a => a.family === spec.key.family && a.id === spec.key.id);
    if (!row) {
      return { status: 'changed', reason: '账号已不存在或已被移除' };
    }
    if (spec.expectedKind && !adapterOfKind(spec.expectedKind).ownsRecord(row)) {
      return { status: 'changed', reason: '账号类型已变化' };
    }

    if (spec.role === 'active') {
      if (!isVisibleActiveRow(row)) {
        return { status: 'changed', reason: '账号已被移除、隐藏或换走' };
      }
    } else {
      const kind = spec.expectedKind ?? resolveKind(row);
      const caps = adapterOfKind(kind).capabilities(hostOnly);
      if (row.id === 'default') {
        if (!(caps.canMoveLocalDefault && row.removedAt === null && row.hiddenIdentity !== undefined)) {
          return { status: 'changed', reason: '目标位置的本机默认账号状态已变化，无法恢复' };
        }
      } else if (!(row.removedAt !== null && Boolean(row.dir) && fs.existsSync(row.dir!))) {
        return { status: 'changed', reason: '目标位置的旧账号已被恢复或目录已清理，无法恢复' };
      }
    }

    const actualPlace: AccountPlace = row.place ?? 'host';
    if (actualPlace !== spec.expectedPlace) {
      return { status: 'changed', reason: '账号所在位置已变更' };
    }

    if (spec.expectedIdentity !== undefined) {
      const actualIdentity = row.identityHash || (spec.role === 'restorable' ? row.hiddenIdentity : null) || null;
      const stillUnset = spec.allowUnsetIdentity === true && actualIdentity === null;
      if (!stillUnset && actualIdentity !== (spec.expectedIdentity || null)) {
        return { status: 'changed', reason: '账号身份已变更' };
      }
    }

    if (spec.requireMovableDefault && row.id === 'default') {
      const kind = spec.expectedKind ?? resolveKind(row);
      if (!adapterOfKind(kind).capabilities(hostOnly).canMoveLocalDefault) {
        return { status: 'changed', reason: '该类型的本机默认账号不支持替换或换位置' };
      }
    }

    const shouldCheckOccupancy = spec.checkOccupancy ?? (spec.role === 'active');
    if (shouldCheckOccupancy) {
      const check = checkRemoval(row, {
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
      const login = loginManager.activeFlowIdForAccount(row.family, row.id);
      if (login) throw new LoginInProgressFault(login, '正在登录，无法停用');
      let check: AccountRemovalCheck;
      try { check = checkRemoval(row); }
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

  function previewRemove(accountId: string, kind?: AccountKind): AccountRemovalCheck {
    const { row } = findActiveRecord(accountId, kind);
    return checkRemoval(row);
  }

  async function remove(accountId: string, kind?: AccountKind): Promise<void> {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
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
    const caps = adapter.capabilities(hostOnly);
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
      role: 'active',
      expectedPlace: target.expectedPlace,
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
    vmLifecycle: deps.vmLifecycle,
    loginTargets: deps.loginTargets,
    checkRoute: deps.checkRoute,
    readNetworkBinding: deps.readNetworkBinding,
    setNetworkBinding: deps.setNetworkBinding,
    clearNetworkBinding: deps.clearNetworkBinding,
    findDuplicate: findDuplicateInOtherPlace,
    findDuplicateAtTarget: findDuplicateAtTargetPlace,
    checkReplace: checkReplaceTarget,
    accountLocks,
    commitOutcome: ({ accountId, dir, place, label, outcome, replaces }) => {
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
        place,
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
    if (input.kind === 'api' && input.accountId === 'default') throw new HttpError(400, '默认账号不能改为 API 账号');
    if (input.accountId) {
      const { row } = findActiveRecord(input.accountId, input.kind);
      if (accountLocks.isLocked({ family: row.family, id: row.id })) {
        throw new AccountBusyFault('该账号正在换位置或切换网络出口，请稍后再重登');
      }
      const existingPlace: AccountPlace = row.place ?? 'host';
      if (existingPlace !== input.route.place) {
        throw fault('CONFLICT', '重登必须保持在原位置，跨位置请使用换位置接口');
      }
      const adapter = adapterOfKind(input.kind);
      const problem = input.kind === 'api' && adapter.reloginProblem(row.id);
      if (problem) throw new AccountRefusal(problem);
      const existingDir = resolveAccountDir(adapter, row);
      return loginManager.start(input, {
        mode: 'relogin',
        expectedIdentityHash: row.identityHash ?? null,
        targetAccountId: row.id,
        existingDir,
      });
    }
    return loginManager.start(input, { mode: 'add' });
  }

  function setRoute(
    accountId: string,
    targetRoute: Route,
    kind?: AccountKind,
    opts?: RouteChangeOptions,
  ): Promise<RouteChangeResult> {
    const task = runSetRoute(accountId, targetRoute, kind, opts).catch((err: unknown) => {
      throw sanitizeErrorForThrow(err, '切换运行位置或网络出口失败');
    });
    inFlightRouteChanges.add(task);
    void task.then(
      () => { inFlightRouteChanges.delete(task); },
      () => { inFlightRouteChanges.delete(task); },
    );
    return task;
  }

  async function runSetRoute(
    accountId: string,
    targetRoute: Route,
    kind?: AccountKind,
    opts?: RouteChangeOptions,
  ): Promise<RouteChangeResult> {
    assertNotDisposed();
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    const adapter = adapterOfKind(resolvedKind);
    const caps = adapter.capabilities(hostOnly);
    if (!caps.places.includes(targetRoute.place)) {
      throw fault('UNSUPPORTED', caps.vmUnavailableReason ?? `该账号类型不支持在 ${targetRoute.place} 运行`);
    }

    const currentPlace: AccountPlace = row.place ?? 'host';
    const originKey: AccountKey = { family: row.family, id: row.id };
    const lockOwnerId = `route:${randomUUID()}`;

    // 1. 同在虚拟机内切换直连 / 节点：走统一账号占用 + 统一绑定读写与回滚，允许运行中会话改出口
    if (currentPlace === 'vm' && targetRoute.place === 'vm') {
      if (targetRoute.via === 'unset') {
        throw fault('CONFLICT', '必须明确选择节点或直连出口');
      }
      const activeFlowId = loginManager.activeFlowIdForAccount(row.family, row.id);
      if (activeFlowId) {
        throw new LoginInProgressFault(activeFlowId, `账号正在进行登录或换位置流程（${activeFlowId}），无法改出口`);
      }

      accountLocks.acquireOrThrow(lockOwnerId, [originKey], '该账号正在切换网络出口或换位置，请勿重复操作');
      try {
        const verifyStillInVm = () => {
          requireTransitionOk({
            key: originKey,
            role: 'active',
            expectedPlace: 'vm',
            expectedKind: resolvedKind,
            checkOccupancy: false,
            excludeLockOwner: lockOwnerId,
          });
        };
        await withNetworkBindingRollback(
          bindingOps,
          accountRefOf(resolvedKind, row.id),
          targetRoute,
          verifyStillInVm,
          verifyStillInVm,
        );
        return { status: 'updated', accountId: row.id, route: { ...targetRoute } };
      } finally {
        accountLocks.release(lockOwnerId);
      }
    }

    // 同在本机：若数据库里 place 仍为空（旧记录），写回 'host'
    if (currentPlace === 'host' && targetRoute.place === 'host') {
      accountLocks.acquireOrThrow(lockOwnerId, [originKey], '该账号正在换位置或切换网络出口，请勿重复操作');
      try {
        if (row.place === undefined) {
          deps.db.setPlace(originKey, 'host');
        }
        return { status: 'updated', accountId: row.id, route: { place: 'host' } };
      } finally {
        accountLocks.release(lockOwnerId);
      }
    }

    const problem = resolvedKind === 'api' && adapter.reloginProblem(row.id);
    if (problem) throw new AccountRefusal(problem);
    // 本机默认账号跨位置前先校验类型是否支持隐藏/迁移
    if (row.id === 'default' && !caps.canMoveLocalDefault) {
      throw fault('UNSUPPORTED', '该类型的本机默认账号不支持移除或换位置');
    }

    // 2. 跨位置（本机 ↔ 虚拟机）：先走统一账号占用与流转核对
    accountLocks.acquireOrThrow(lockOwnerId, [originKey], '该账号正在换位置或切换网络出口，请勿重复操作');
    try {
      const initialOrigin = requireTransitionOk({
        key: originKey,
        role: 'active',
        expectedPlace: currentPlace,
        expectedIdentity: row.identityHash ?? null,
        expectedKind: resolvedKind,
        requireMovableDefault: true,
        checkOccupancy: true,
        excludeLockOwner: lockOwnerId,
      });

      // 3. 先查目标处是否已有同类型同身份的可见活跃账号（未移除、未隐藏）
      if (initialOrigin.row.identityHash) {
        const snap = initialOrigin.snap;
        const existingAtTarget = snap.accounts.find(
          c =>
            isVisibleActiveRow(c)
            && c.id !== row.id
            && adapter.ownsRecord(c)
            && c.identityHash === initialOrigin.row.identityHash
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
          const targetKey: AccountKey = { family: existingAtTarget.family, id: existingAtTarget.id };
          accountLocks.acquireOrThrow(
            lockOwnerId,
            [originKey, targetKey],
            '目标位置的已有账号正在换位置或切换网络出口，请稍后重试',
          );
          const verifyUseExisting = () => {
            const freshOrigin = requireTransitionOk({
              key: originKey,
              role: 'active',
              expectedPlace: currentPlace,
              expectedIdentity: initialOrigin.row.identityHash ?? null,
              expectedKind: resolvedKind,
              requireMovableDefault: true,
              checkOccupancy: true,
              excludeLockOwner: lockOwnerId,
            });
            const freshTarget = requireTransitionOk({
              key: targetKey,
              role: 'active',
              expectedPlace: targetRoute.place,
              expectedIdentity: freshOrigin.row.identityHash ?? initialOrigin.row.identityHash ?? null,
              expectedKind: resolvedKind,
              checkOccupancy: false,
              excludeLockOwner: lockOwnerId,
            });
            if (
              freshTarget.row.disabled
              && (isDefaultRow(freshOrigin.snap, freshOrigin.row) || delegateGroupsOf(freshOrigin.snap, freshOrigin.row).length > 0)
            ) {
              throw fault(
                'CONFLICT',
                '目标位置的已有账号已停用，当前默认账号不能直接切换到已停用账号，请先启用目标账号或先切换默认账号',
              );
            }
            return { freshOrigin, freshTarget };
          };

          await withNetworkBindingRollback(
            bindingOps,
            targetRoute.place === 'vm' ? accountRefOf(resolvedKind, existingAtTarget.id) : null,
            targetRoute,
            verifyUseExisting,
            () => {
              const { freshOrigin } = verifyUseExisting();
              const changes: AccountChange[] = [
                {
                  op: 'replaceMoved',
                  from: { family: row.family, id: row.id },
                  to: { family: existingAtTarget.family, id: existingAtTarget.id },
                  at: Date.now(),
                  ...(row.id === 'default' && freshOrigin.row.identityHash
                    ? { hideIdentity: freshOrigin.row.identityHash }
                    : {}),
                },
              ];
              deps.db.write(changes);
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
      let latestOriginRow = initialOrigin.row;
      if (initialOrigin.row.identityHash) {
        const candidates = deps.db
          .byIdentityAll(row.family, initialOrigin.row.identityHash)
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
          // 恢复旧登录路上统一核对闭包：每次 await 后同时核对原账号和候选账号，任一变化即拒绝，不检查目录也不转新登录
          const recheckOriginAndCandidates = (
            targetCandidates: readonly AccountRecord[] = candidates,
          ): { snap: ReturnType<AccountDatabase['snapshot']>; row: AccountRecord } => {
            const freshOrigin = requireTransitionOk({
              key: originKey,
              role: 'active',
              expectedPlace: currentPlace,
              expectedIdentity: initialOrigin.row.identityHash,
              expectedKind: resolvedKind,
              requireMovableDefault: true,
              checkOccupancy: true,
              excludeLockOwner: lockOwnerId,
            });
            for (const cand of targetCandidates) {
              requireTransitionOk({
                key: { family: cand.family, id: cand.id },
                role: 'restorable',
                expectedPlace: targetRoute.place,
                expectedIdentity: freshOrigin.row.identityHash ?? initialOrigin.row.identityHash,
                expectedKind: resolvedKind,
                checkOccupancy: false,
                excludeLockOwner: lockOwnerId,
              });
            }
            latestOriginRow = freshOrigin.row;
            return freshOrigin;
          };

          let lease: VmLease | null = null;
          let skipRestoreForVmInstall = false;
          try {
            if (targetRoute.place === 'vm') {
              try {
                const acquired = await deps.vmLifecycle.acquire(
                  { kind: 'login', id: `relocate_inspect_${randomUUID().slice(0, 8)}` },
                  { start: true, signal: disposeAbort.signal },
                );
                if (disposed) {
                  try { acquired.release(); } catch { /* 幂等 */ }
                  assertNotDisposed();
                }
                lease = acquired;
                activeRelocateLeases.add(acquired);
              } catch (err) {
                if (disposed) assertNotDisposed();
                if (isInstallRequiredError(err)) {
                  // 虚拟机尚未安装：交给登录流程处理 need-vm → installing
                  skipRestoreForVmInstall = true;
                } else {
                  throw err;
                }
              }
              recheckOriginAndCandidates();
            }

            if (!skipRestoreForVmInstall) {
              for (const candidate of candidates) {
                assertNotDisposed();
                const inspectPath = resolveAccountDir(adapter, candidate);
                const info = await adapter.inspectDir(inspectPath, targetRoute.place, candidate.id);
                const latestOrigin = recheckOriginAndCandidates();

                const originIdentity = latestOrigin.row.identityHash;
                const identityMatches = Boolean(originIdentity) && (!info.identityHash || info.identityHash === originIdentity);
                if (info.loggedIn && identityMatches) {
                  const candidateKey: AccountKey = { family: candidate.family, id: candidate.id };
                  accountLocks.acquireOrThrow(
                    lockOwnerId,
                    [originKey, candidateKey],
                    '目标位置的候选账号正在换位置或切换网络出口，请稍后重试',
                  );
                  const verifyRestore = () => recheckOriginAndCandidates([candidate]);

                  const ref = accountRefOf(resolvedKind, candidate.id);
                  const restore = (permit?: import('./loginTargets.js').CommitPermit) => withNetworkBindingRollback(
                    bindingOps,
                    ref,
                    targetRoute,
                    verifyRestore,
                    () => {
                      const freshOrigin = verifyRestore();
                      const changes: AccountChange[] = [
                        {
                          op: 'restore',
                          key: { family: candidate.family, id: candidate.id },
                          place: targetRoute.place,
                          ...(candidate.id !== 'default' ? { label: freshOrigin.row.label } : {}),
                        },
                        {
                          op: 'replaceMoved',
                          from: { family: row.family, id: row.id },
                          to: { family: candidate.family, id: candidate.id },
                          at: Date.now(),
                          ...(row.id === 'default' && freshOrigin.row.identityHash
                            ? { hideIdentity: freshOrigin.row.identityHash }
                            : {}),
                        },
                      ];
                      deps.db.write(changes);
                    },
                    permit,
                  );
                  if (targetRoute.place === 'vm') await deps.loginTargets.committing(ref, restore);
                  else await restore();
                  deps.log?.(`[account-facade] relocate-restored kind=${resolvedKind} from=${row.id} to=${candidate.id} place=${targetRoute.place}`);
                  return {
                    status: 'restored',
                    accountId: candidate.id,
                    previousAccountId: row.id,
                    route: { ...targetRoute },
                  };
                }
              }
            }
          } finally {
            if (lease) {
              activeRelocateLeases.delete(lease);
              try { lease.release(); } catch { /* 幂等 */ }
            }
          }
        }
      }

      // 5. 目标处无可用旧目录或旧登录已失效：走登录流程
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
          originPlace: currentPlace,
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
    if (!disposeAbort.signal.aborted) {
      disposeAbort.abort();
    }
    disposePromise = (async () => {
      await Promise.allSettled([
        loginManager.dispose(),
        waitWithTimeout(Promise.allSettled([...inFlightRouteChanges]), cleanupTimeoutMs).then(res => {
          if (!res.settled) {
            deps.log?.('[account-facade] dispose-route-change-timeout');
          }
        }),
      ]);
      for (const lease of [...activeRelocateLeases]) {
        try { lease.release(); } catch { /* 幂等 */ }
        activeRelocateLeases.delete(lease);
      }
    })();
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
      if (place !== (isIsolatedDir(row.dir, ACCOUNT_KIND_ENGINE[kind]) ? 'vm' : 'host')) throw new HttpError(400, '账号目录与运行位置不符');
      if (!deps.db.seedPlaces([{ key: { family: row.family, id }, place }])) throw fault('CONFLICT', '账号位置已变化');
    },
    createDisplayGroup: (family, name) => writeGroup(deps.db, { op: 'create', family, name }),
    renameDisplayGroup: (family, groupId, name) => writeGroup(deps.db, { op: 'rename', family, groupId, name }),
    deleteDisplayGroup: (family, groupId) => writeGroup(deps.db, { op: 'delete', family, groupId }),
    dedupe: family => deps.management.dedupe(family),
    localImports: kind => deps.management.localImports(kind),
    modelMapOptions(query, signal) {
      if ('kind' in query) {
        findActiveRecord(query.id, query.kind);
        if (!adapters[query.kind].capabilities(hostOnly).actions.some(a => a.name === 'model-map')) throw fault('UNSUPPORTED', '不支持模型映射');
      }
      return deps.management.modelMapOptions(query, signal);
    },
    saveGroupModelMap: (tag, models) => deps.management.saveGroupModelMap(tag, models),
    previewApiModels(input, signal) {
      if (input.id === 'default') throw new HttpError(400, '默认账号不能使用此接口');
      if (input.id) findActiveRecord(input.id, 'api');
      return deps.management.previewApiModels(input, signal);
    },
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
    resolveDuplicate: async (flowId, choice) => {
      assertNotDisposed();
      return loginManager.resolveDuplicate(flowId, choice);
    },
    cancelLogin: (flowId, reason) => loginManager.cancel(flowId, reason),
    setRoute,
    activeStagingDirs: () => loginManager.activeStagingDirs(),
    dispose,
  };
}
