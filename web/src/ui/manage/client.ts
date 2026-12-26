// 账号管理页的唯一数据访问接口；只引用 @cosyee/shared 类型，真实实现由第二段接入。
import type {
  AccountActionName,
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

/** 同一账号已有登录流程时抛出的结构化错误，供界面直接接回原流程 */
export class LoginInProgressError extends Error {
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
  /** 账号列表 */
  listAccounts(kind?: AccountKind): Promise<ManagedAccountView[]>;
  /** 能力声明列表 */
  getCapabilities(kind?: AccountKind): Promise<AccountCapabilities[]>;
  /** 账号列表行可选展示补充（套餐/额度摘要等，留待 8c 对接） */
  getAccountDisplayMeta?(accountId: string): AccountDisplayMeta | undefined;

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
  cancelLogin(flowId: string): Promise<LoginFlowView | null>;
  subscribeLoginEvents(listener: (event: LoginFlowEvent) => void): () => void;

  /** 换位置与账号维护 */
  setRoute(accountId: string, route: Route, options?: RouteChangeOptions): Promise<RouteChangeResult>;
  previewRemove(accountId: string): Promise<AccountRemovalCheck>;
  removeAccount(accountId: string): Promise<void>;
  setDisabled(accountId: string, disabled: boolean): Promise<void>;
  setLabel(accountId: string, label: string): Promise<void>;
  setDisplayGroup(accountId: string, group: string | null): Promise<void>;
  setActive(kind: AccountKind, accountId: string | null): Promise<void>;
  setDelegateDefault(group: DelegateAccountGroup, accountId: string | null): Promise<void>;
  testAccount(accountId: string): Promise<AccountTestResult>;
  runAction<A extends AccountActionName>(
    accountId: string,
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
  openVm(): void;
  /** 订阅账号/节点/虚拟机状态变更，触发页面刷新 */
  subscribeState(listener: () => void): () => void;
}
