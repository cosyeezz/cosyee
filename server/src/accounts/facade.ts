import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type {
  AccountFamily,
  AccountKey,
  AccountPurgeRequest,
  AccountRef,
  AccountTestResult,
  AccountUsage,
  CliModel,
  DelegateAccountGroup,
} from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import type { VmLease, VmLifecycle } from '../vm/lifecycle.js';
import { isInstallRequiredError } from '../vm/vm.js';
import { createDefaultAdapters, type DefaultAdaptersDeps } from './adapters/index.js';
import type { AccountChange, AccountDatabase, AccountRecord, DisplayGroup } from './database.js';
import { LoginFlowManager, type DuplicateMatch } from './loginFlow.js';
import { ROUTE_HOST_ONLY_ENGINES, type AccountPlace, type Route, type RouteResolver } from './route.js';
import {
  ACCOUNT_KINDS,
  ACCOUNT_KIND_ENGINE,
  familyOfKind,
  type AccountAdapter,
  type AccountCapabilities,
  type AccountKind,
  type AccountRemovalCheck,
  type LoginFlowEvent,
  type LoginFlowView,
  type ManagedAccountView,
  type RawQuotaResult,
  type RouteChangeResult,
  type StartLoginInput,
} from './types.js';

export type NetworkRouteCheckResult =
  | { ok: true }
  | { ok: false; reason: string; code?: 'node-down' | 'unset' | 'config-broken' };

export interface AccountFacadeDeps {
  db: AccountDatabase;
  adapters?: Partial<Record<AccountKind, AccountAdapter>>;
  adapterDeps?: DefaultAdaptersDeps;
  /** 7b 的唯一位置解析入口；未传时仅从数据库 place 推导 */
  routeResolver?: RouteResolver;
  /** 虚拟机生命周期（用于登录、换位置时检查目标目录） */
  vmLifecycle?: VmLifecycle;
  /** 只能本机运行的引擎名单，默认取 7b 的 ROUTE_HOST_ONLY_ENGINES */
  hostOnlyEngines?: ReadonlySet<string>;
  /** 检查账号当前占用情况（用于移除前检查、重复替换与换位置前检查） */
  checkUsage?: (key: AccountKey, record: AccountRecord) => AccountUsage;
  /** 彻底清理账号目录（通常对接 AccountService.purge） */
  purgeAccount?: (req: AccountPurgeRequest) => Promise<void>;
  /** 校验虚拟机出口是否就绪（节点在线与否）；未传时默认仅拦截 via === 'unset' */
  checkRoute?: (route: Route, signal: AbortSignal) => Promise<NetworkRouteCheckResult> | NetworkRouteCheckResult;
  /** 持久化账号在虚拟机里的出口绑定（direct / node） */
  setNetworkBinding?: (ref: AccountRef, route: Route) => Promise<void> | void;
  /** 推送给所有客户端的登录流程变化（已脱敏，不含 url/授权码/密钥/邮箱） */
  onLoginEvent?: (event: LoginFlowEvent) => void;
  /** 本机标识，用于构造 AccountRef，默认 'local' */
  machineId?: string;
  /** 登录超时毫秒数，默认 10 分钟 */
  loginTimeoutMs?: number;
  /** 日志回调（禁止写入邮箱、授权码、密钥、登录地址） */
  log?: (message: string) => void;
}

export interface AccountFacade {
  /** 查询某类型或全部类型的账号能力 */
  capabilities(): Record<AccountKind, AccountCapabilities>;
  capabilities(kind: AccountKind): AccountCapabilities;
  /** 列出未移除的账号，可按类型过滤 */
  list(kind?: AccountKind): ManagedAccountView[];
  /** 按账号 ID（或 family + id）查询单个未移除账号 */
  get(accountId: string, kind?: AccountKind): ManagedAccountView | null;
  /** 停用或启用账号 */
  setDisabled(accountId: string, disabled: boolean, kind?: AccountKind): ManagedAccountView;
  /** 移除前占用检查（返回是否可移除及占用详情） */
  previewRemove(accountId: string, kind?: AccountKind): AccountRemovalCheck;
  /** 软移除账号（先做占用检查，在用时拒绝） */
  remove(accountId: string, kind?: AccountKind): void;
  /** 彻底清理已移除账号的目录 */
  purge(req: AccountPurgeRequest): Promise<void>;
  /** 连通性测试 */
  test(accountId: string, opts?: { kind?: AccountKind; signal?: AbortSignal }): Promise<AccountTestResult>;
  /** 留给 8c 的原始额度入口，不定义颜色和窗口分类 */
  fetchRawQuota(accountId: string, opts?: { kind?: AccountKind; refresh?: boolean; signal?: AbortSignal }): Promise<RawQuotaResult>;
  /** 列出模型 */
  models(accountId: string, opts?: { kind?: AccountKind; fresh?: boolean }): Promise<CliModel[]>;
  /** 修改标签 */
  setLabel(accountId: string, label: string, kind?: AccountKind): ManagedAccountView;
  /** 管理显示分组 */
  displayGroups(): DisplayGroup[];
  setDisplayGroup(accountId: string, displayGroup: string | null, kind?: AccountKind): ManagedAccountView;
  /** 切换默认账号 */
  setActive(kind: AccountKind, accountId: string | null): void;
  /** 切换委派组默认账号 */
  setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): void;
  /** 执行适配器声明的类型特有动作（拒绝未声明的动作名） */
  runAction(accountId: string, action: string, opts?: { kind?: AccountKind; payload?: unknown }): Promise<unknown>;
  /** 登录流程管理（提交 3 实现） */
  startLogin(input: StartLoginInput): LoginFlowView;
  listLogins(): LoginFlowView[];
  getLogin(flowId: string): LoginFlowView | null;
  submitLoginCode(flowId: string, code: string): Promise<LoginFlowView>;
  submitLoginAnswer(flowId: string, value: unknown): Promise<LoginFlowView>;
  confirmInstallVm(flowId: string): Promise<LoginFlowView>;
  retryLogin(flowId: string): Promise<LoginFlowView>;
  updateLoginRoute(flowId: string, route: Route): Promise<LoginFlowView>;
  resolveDuplicate(flowId: string, choice: 'use-new' | 'discard'): Promise<LoginFlowView>;
  cancelLogin(flowId: string, reason?: string): Promise<LoginFlowView>;
  /** 换位置与改出口（提交 4 实现） */
  setRoute(accountId: string, targetRoute: Route, kind?: AccountKind): Promise<RouteChangeResult>;
  /** 当前正在登录中的暂存目录集合 */
  activeStagingDirs(): Set<string>;
  /** 停止门面并清理所有进行中的登录流程 */
  dispose(): Promise<void>;
}

const DEFAULT_MACHINE = 'local';

function emptyUsage(isDefault: boolean, delegateDefault: DelegateAccountGroup[]): AccountUsage {
  return {
    running: 0,
    boundSessions: 0,
    isDefault,
    delegateDefault,
  };
}

function defaultLoggedIn(row: AccountRecord): boolean {
  if (row.api?.kind === 'api') return true;
  return row.observation?.login.status === 'loggedIn';
}

export function createAccountFacade(deps: AccountFacadeDeps): AccountFacade {
  const hostOnly = deps.hostOnlyEngines ?? ROUTE_HOST_ONLY_ENGINES;
  const machineId = deps.machineId ?? DEFAULT_MACHINE;
  const baseAdapters = createDefaultAdapters(deps.adapterDeps);
  const adapters: Record<AccountKind, AccountAdapter> = {
    ...baseAdapters,
    ...(deps.adapters ?? {}),
  };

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
      const row = snap.accounts.find(a => a.removedAt === null && a.family === family && a.id === accountId);
      if (!row || !adapterOfKind(kind).ownsRecord(row)) {
        throw fault('ACCOUNT_NOT_FOUND', `账号不存在: ${accountId}`);
      }
      return { row, kind };
    }
    const matches = snap.accounts.filter(a => a.removedAt === null && a.id === accountId);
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
    if (deps.routeResolver) {
      try {
        return { route: deps.routeResolver.routeOf(accountRefOf(kind, row.id)), problem: null };
      } catch (err) {
        const message = err instanceof EngineFault ? err.message : '无法解析运行位置';
        return { route: null, problem: message };
      }
    }
    if (row.place === 'host') return { route: { place: 'host' }, problem: null };
    if (row.place === 'vm') return { route: { place: 'vm', via: 'unset' }, problem: null };
    return { route: null, problem: '账号尚未设置运行位置' };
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
    const isDefault = snap.active[row.family] === row.id;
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
    if (deps.checkUsage) {
      return deps.checkUsage({ family: row.family, id: row.id }, row);
    }
    const snap = deps.db.snapshot();
    return emptyUsage(snap.active[row.family] === row.id, delegateGroupsOf(snap, row));
  }

  function checkRemoval(row: AccountRecord): AccountRemovalCheck {
    const usage = computeUsage(row);
    const reasons: string[] = [];
    if (usage.running > 0) {
      reasons.push(`有 ${usage.running} 个正在执行的会话或任务`);
    }
    if (usage.boundSessions > 0) {
      reasons.push(`有 ${usage.boundSessions} 个会话绑定了该账号`);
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
      if (row.removedAt !== null) continue;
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
    deps.db.write([{ op: 'patch', key: { family: row.family, id: row.id }, patch: { disabled } }]);
    const updated = findActiveRecord(accountId, resolvedKind);
    return toView(deps.db.snapshot(), updated.row, resolvedKind);
  }

  function previewRemove(accountId: string, kind?: AccountKind): AccountRemovalCheck {
    const { row } = findActiveRecord(accountId, kind);
    return checkRemoval(row);
  }

  function remove(accountId: string, kind?: AccountKind): void {
    const { row } = findActiveRecord(accountId, kind);
    const check = checkRemoval(row);
    if (!check.canRemove) {
      throw fault('CONFLICT', `账号正在使用，无法移除：${check.reasons.join('；')}`);
    }
    deps.db.write([{ op: 'remove', key: { family: row.family, id: row.id }, at: Date.now() }]);
  }

  async function purge(req: AccountPurgeRequest): Promise<void> {
    if (!deps.purgeAccount) {
      throw fault('UNSUPPORTED', '彻底清理能力尚未装配');
    }
    return deps.purgeAccount(req);
  }

  async function test(accountId: string, opts?: { kind?: AccountKind; signal?: AbortSignal }): Promise<AccountTestResult> {
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    const adapter = adapterOfKind(kind);
    if (!adapter.test) {
      throw fault('UNSUPPORTED', `该账号类型暂不支持连通性测试`);
    }
    return adapter.test(row.id, opts?.signal ? { signal: opts.signal } : undefined);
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
    const adapter = adapterOfKind(kind);
    if (!adapter.models) {
      throw fault('UNSUPPORTED', `该账号类型不支持模型列表查询`);
    }
    return adapter.models(row.id, opts?.fresh !== undefined ? { fresh: opts.fresh } : undefined);
  }

  function setLabel(accountId: string, label: string, kind?: AccountKind): ManagedAccountView {
    const { row, kind: resolvedKind } = findActiveRecord(accountId, kind);
    deps.db.write([{ op: 'patch', key: { family: row.family, id: row.id }, patch: { label } }]);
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

  function setActive(kind: AccountKind, accountId: string | null): void {
    const family: AccountFamily = familyOfKind(kind);
    if (accountId !== null) {
      findActiveRecord(accountId, kind);
    }
    deps.db.write([{ op: 'active', family, id: accountId }]);
  }

  function setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): void {
    deps.db.write([{ op: 'delegate', group, id: accountId }]);
  }

  async function runAction(
    accountId: string,
    action: string,
    opts?: { kind?: AccountKind; payload?: unknown },
  ): Promise<unknown> {
    const { row, kind } = findActiveRecord(accountId, opts?.kind);
    const adapter = adapterOfKind(kind);
    const caps = adapter.capabilities(hostOnly);
    const declared = caps.actions.some(spec => spec.name === action);
    if (!declared || !adapter.runAction) {
      throw fault('UNSUPPORTED', `账号类型 ${kind} 未声明动作 ${action}`);
    }
    return adapter.runAction(row.id, action, opts?.payload);
  }

  function assertCanReplaceAccount(key: AccountKey): void {
    const snap = deps.db.snapshot();
    const row = snap.accounts.find(a => a.removedAt === null && a.family === key.family && a.id === key.id);
    if (!row) return;
    const check = checkRemoval(row);
    if (!check.canRemove) {
      throw fault('CONFLICT', `原账号正在使用，无法替换：${check.reasons.join('；')}`);
    }
  }

  function findDuplicateInOtherPlace(kind: AccountKind, place: AccountPlace, identityHash: string): DuplicateMatch | null {
    const adapter = adapterOfKind(kind);
    const snap = deps.db.snapshot();
    for (const row of snap.accounts) {
      if (row.removedAt !== null) continue;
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

  const loginManager = new LoginFlowManager({
    db: deps.db,
    getAdapter: adapterOfKind,
    hostOnlyEngines: hostOnly,
    vmLifecycle: deps.vmLifecycle,
    checkRoute: deps.checkRoute,
    setNetworkBinding: deps.setNetworkBinding,
    findDuplicate: findDuplicateInOtherPlace,
    assertCanReplace: assertCanReplaceAccount,
    commitOutcome: ({ accountId, dir, place, label, outcome, replaceFrom }) => {
      outcome.commitAccount({
        id: accountId,
        dir,
        place,
        label,
        identityHash: outcome.identityHash,
        ...(replaceFrom ? { replaceFrom } : {}),
      });
    },
    onEvent: deps.onLoginEvent,
    machineId,
    timeoutMs: deps.loginTimeoutMs,
    log: deps.log,
  });

  function startLogin(input: StartLoginInput): LoginFlowView {
    if (input.accountId) {
      const { row } = findActiveRecord(input.accountId, input.kind);
      const existingPlace: AccountPlace = row.place ?? 'host';
      if (existingPlace !== input.route.place) {
        throw fault('CONFLICT', '重登必须保持在原位置，跨位置请使用换位置接口');
      }
      return loginManager.start(input, {
        mode: 'relogin',
        targetAccountId: row.id,
        existingDir: row.dir,
      });
    }
    return loginManager.start(input, { mode: 'add' });
  }

  async function setRoute(
    accountId: string,
    targetRoute: Route,
    kind?: AccountKind,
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
      if (deps.setNetworkBinding) {
        await deps.setNetworkBinding(accountRefOf(resolvedKind, row.id), targetRoute);
      }
      return { status: 'updated', accountId: row.id, route: { ...targetRoute } };
    }

    // 同在本机无需变更
    if (currentPlace === 'host' && targetRoute.place === 'host') {
      return { status: 'updated', accountId: row.id, route: { place: 'host' } };
    }

    // 2. 跨位置（本机 ↔ 虚拟机）：先走移除同款占用检查
    const check = checkRemoval(row);
    if (!check.canRemove) {
      throw fault('CONFLICT', `账号正在使用，无法换位置：${check.reasons.join('；')}`);
    }

    // 3. 查目标处是否已有同类型同身份的已软移除账号且目录仍在
    if (row.identityHash) {
      const candidates = deps.db
        .byIdentityAll(row.family, row.identityHash)
        .filter(
          c =>
            c.removedAt !== null &&
            c.id !== row.id &&
            c.id !== 'default' &&
            adapter.ownsRecord(c) &&
            (c.place ?? 'host') === targetRoute.place &&
            Boolean(c.dir) &&
            fs.existsSync(c.dir!),
        );

      if (candidates.length > 0) {
        let lease: VmLease | null = null;
        let skipRestoreForVmInstall = false;
        if (targetRoute.place === 'vm') {
          if (!deps.vmLifecycle) {
            throw fault('ENGINE_UNAVAILABLE', '虚拟机服务未配置，无法换到虚拟机');
          }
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

        if (!skipRestoreForVmInstall) {
          try {
            for (const candidate of candidates) {
              const info = await adapter.inspectDir(candidate.dir!, targetRoute.place, candidate.id);
              const identityMatches = !info.identityHash || info.identityHash === row.identityHash;
              if (info.loggedIn && identityMatches) {
                const now = Date.now();
                const changes: AccountChange[] = [
                  {
                    op: 'restore',
                    key: { family: candidate.family, id: candidate.id },
                    place: targetRoute.place,
                    label: row.label,
                  },
                  {
                    op: 'replaceMoved',
                    from: { family: row.family, id: row.id },
                    to: { family: candidate.family, id: candidate.id },
                    at: now,
                  },
                ];
                deps.db.write(changes);
                if (targetRoute.place === 'vm' && deps.setNetworkBinding) {
                  await deps.setNetworkBinding(accountRefOf(resolvedKind, candidate.id), targetRoute);
                }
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
      }
    }

    // 4. 目标处无可用旧目录或旧登录已失效：走登录流程
    const flow = loginManager.start(
      {
        kind: resolvedKind,
        route: { ...targetRoute },
        label: row.label,
      },
      {
        mode: 'relocate',
        targetAccountId: row.id,
      },
    );
    return { status: 'login-started', flow };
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

export type {
  AccountAdapter,
  AccountCapabilities,
  AccountKind,
  AccountRemovalCheck,
  LoginFlowEvent,
  LoginFlowView,
  ManagedAccountView,
  RawQuotaResult,
  RouteChangeResult,
  StartLoginInput,
} from './types.js';
export type { AccountPlace, Route, RouteResolver } from './route.js';
export type { VmLifecycle } from '../vm/lifecycle.js';
