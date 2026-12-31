// 账号管理页的唯一数据访问接口；真实实现与预览页共用。
import type {
  AccountActionName, AccountDisplayGroup, AccountDisplayGroupRequest, AccountDedupeResult,
  AccountFamily, AccountPlace, AccountRow, ApiAuthType, ApiModelListing, ApiModelMap, CliModel, ModelMapOptions,
  RemovedAccount, VmCliStatus, VmEngineId, VmPolicy, VmPolicyView,
  AccountActionPayloadMap,
  AccountCapabilities,
  AccountKind,
  AccountRemovalCheck,
  AccountTestResult,
  DelegateAccountGroup,
  LoginFlowEvent,
  LoginFlowSummary,
  LoginFlowView,
  LoginInProgressInfo,
  ManagedAccountView,
  Route,
  RouteChangeOptions,
  RouteChangeResult,
  StartLoginInput,
  TopologyChange,
} from '@cosyee/shared';
import type { AccountDisplayMeta, ManageEnvironment } from './types';

import { walletAmounts } from '../sidebar/walletAmounts';

/** 真实客户端与快照预览共用投影，金额不参与百分比窗口计算。 */
export function accountDisplayMeta(row: AccountRow): AccountDisplayMeta {
  const wallet = walletAmounts(row.unifiedQuota);
  return { row, ...accountDisplayName(row), plan: row.plan,
    ...(wallet ? { summary: { kind: 'money' as const, text: wallet.amounts.join(' · '), low: wallet.low } } : {}),
    quotaWindows: row.unifiedQuota.windows.flatMap(w => w.kind === 'balance' || w.unavailableReason || (w.usedPercent == null && w.value) ? [] : [
      { key: w.key, label: w.label, usedPercent: w.usedPercent, reported: w.severity, rejected: w.rejected, resetsAt: w.resetsAt },
    ]) };
}

export function accountDisplayName(row: {
  id: string; label: string; name?: string | null; nickname?: string | null; email?: string | null;
}) {
  const title = row.name || row.nickname || row.email || row.label || row.id;
  return { title, note: row.label !== title ? row.label : undefined };
}

/** 同一账号已有登录流程时抛出的结构化错误，供界面直接接回原流程 */
export class LoginInProgressError extends Error {
  readonly code = 'login-in-progress';
  readonly info: LoginInProgressInfo;

  constructor(info: LoginInProgressInfo) {
    super(info.message);
    this.name = 'LoginInProgressError';
    this.info = info;
  }
}

/** 从服务端或假实现抛出的错误中识别 LoginInProgressInfo */
export function extractLoginInProgress(error: unknown): LoginInProgressInfo | null {
  if (error instanceof LoginInProgressError) return error.info;
  if (error && typeof error === 'object') {
    const candidate = 'info' in error
      ? (error as { info?: unknown }).info
      : 'body' in error
        ? (error as { body?: unknown }).body
        : error;
    if (
      candidate
      && typeof candidate === 'object'
      && (candidate as { code?: unknown }).code === 'login-in-progress'
      && typeof (candidate as { flowId?: unknown }).flowId === 'string'
    ) {
      const info = candidate as LoginInProgressInfo;
      return {
        code: 'login-in-progress',
        flowId: info.flowId,
        message: typeof info.message === 'string' ? info.message : '这个账号正在登录中',
      };
    }
  }
  return null;
}

export interface ManageClient {
  listLocations?(): Promise<{ id: string; name: string }[]>;
  /** 账号列表 */
  listAccounts(kind?: AccountKind): Promise<ManagedAccountView[]>;
  /** 能力声明列表 */
  getCapabilities(kind?: AccountKind): Promise<AccountCapabilities[]>;
  getAccountDisplayMeta?(kind: AccountKind, accountId: string): AccountDisplayMeta | undefined;
  removed(): RemovedAccount[];
  refresh(kind: AccountKind, id: string): Promise<void>;
  localImports(kind: AccountKind): Promise<{ method: string; available: boolean; added: boolean; reason?: string }[]>;
  setShown(kind: AccountKind, id: string, shown: boolean): Promise<void>;
  setMaxRuns(kind: AccountKind, id: string, maxRuns: number | null): Promise<void>;
  confirmInitialPlace(kind: AccountKind, id: string, place: AccountPlace): Promise<void>;
  purge(kind: AccountKind, id: string): Promise<void>;
  dedupe(family: AccountFamily): Promise<AccountDedupeResult>;
  groups(): Promise<AccountDisplayGroup[]>;
  changeGroup(change: Exclude<AccountDisplayGroupRequest, { op: 'set' }>): Promise<void>;
  models(kind: AccountKind, id: string, refresh: boolean): Promise<CliModel[]>;
  accountModels: typeof import('../../core/api').api.accountModels;
  modelMap(kind: AccountKind, id: string): Promise<ModelMapOptions>;
  groupModelMap(tag: string): Promise<{ tag: string; models: ApiModelMap | null; members: number; options: string[] }>;
  saveGroupModelMap(tag: string, models: ApiModelMap | null): Promise<void>;
  previewApiModels(input: { id?: string; baseUrl?: string; apiKey?: string; authType?: ApiAuthType; place?: AccountPlace }): Promise<ApiModelListing>;

  /** 登录流程 */
  startLogin(input: StartLoginInput): Promise<LoginFlowView>;
  listLogins(): Promise<LoginFlowSummary[]>;
  getLogin(flowId: string): Promise<LoginFlowView | null>;
  submitLoginCode(flowId: string, code: string): Promise<LoginFlowView>;
  submitLoginAnswer(flowId: string, promptId: string, value: string): Promise<LoginFlowView>;
  confirmInstallVm(flowId: string): Promise<LoginFlowView>;
  retryLogin(flowId: string): Promise<LoginFlowView>;
  updateLoginRoute(flowId: string, route: Route): Promise<LoginFlowView>;
  resolveDuplicate(flowId: string, decision: 'use-new' | 'discard'): Promise<LoginFlowView>;
  cancelLogin(flowId: string): Promise<LoginFlowView | Pick<LoginFlowView, 'status'>>;
  subscribeLoginEvents(listener: (event: LoginFlowEvent) => void): () => void;
  onReconnect(listener: () => void): () => void;

  /** 账号维护 */
  setRoute(kind: AccountKind, accountId: string, route: Route, options?: RouteChangeOptions): Promise<RouteChangeResult>;
  previewRemove(kind: AccountKind, accountId: string): Promise<AccountRemovalCheck>;
  removeAccount(kind: AccountKind, accountId: string, force?: boolean): Promise<void>;
  setDisabled(kind: AccountKind, accountId: string, disabled: boolean): Promise<void>;
  setLabel(kind: AccountKind, accountId: string, label: string): Promise<void>;
  setDisplayGroup(kind: AccountKind, accountId: string, group: string | null): Promise<void>;
  setActive(kind: AccountKind, accountId: string | null): Promise<void>;
  setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): Promise<void>;
  testAccount(kind: AccountKind, accountId: string, signal?: AbortSignal): Promise<AccountTestResult>;
  runAction<A extends AccountActionName>(
    kind: AccountKind, accountId: string,
    action: A,
    payload: AccountActionPayloadMap[A],
  ): Promise<unknown>;

  /** 代理节点与虚拟机环境 */
  getEnvironment(): Promise<ManageEnvironment>;
  addNodes(changes: TopologyChange[]): Promise<string | null>;
  testNodes(ids: string[]): Promise<void>;
  removeNode(id: string): Promise<void>;
  refreshSubscription(id: string): Promise<void>;
  removeSubscription(id: string): Promise<void>;
  vmAction(action: 'install' | 'start' | 'stop'): Promise<void>;
  openVm?(): void;
  vmCli(type: VmEngineId, method: 'GET' | 'POST' | 'DELETE', signal?: AbortSignal): Promise<VmCliStatus>;
  vmPolicy(signal: AbortSignal): Promise<VmPolicyView>;
  saveVmPolicy(policy: VmPolicy): Promise<VmPolicyView>;
  topology?: import('../evolve/topology/topology').TopologyModel;
  /** 订阅账号/节点/虚拟机状态变更，触发页面刷新 */
  subscribeState(listener: (env?: ManageEnvironment, displayOnly?: boolean) => void): () => void;
}
