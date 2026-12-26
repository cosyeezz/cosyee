// 账号管理页与账号门面共享的纯类型与无环境依赖常量（不依赖 Node 或具体宿主实现）。
import type {
  AccountFamily,
  AccountLoginPrompt,
  AccountUsage,
  ApiModelMap,
  ApiAuthType,
  ModelMapOptions,
  DelegateAccountGroup,
} from './protocol.ts';

import type { AccountMutationResult, AccountDisplayGroupRequest } from './accountSnapshot.ts';

export type ManageReceipt<T> = Pick<AccountMutationResult, 'revision' | 'delta' | 'deltas'> & { value: T };
export type ManageGroupInput = Exclude<AccountDisplayGroupRequest, { op: 'set' }>;
export interface LocalImportStatus { method: string; available: boolean; added: boolean; reason?: string }
export interface PreviewApiModelsInput { id?: string; baseUrl?: string; apiKey?: string; authType?: ApiAuthType; place?: AccountPlace }
export type ModelMapQuery = { kind: AccountKind; id: string } | { tag: string };
export interface GroupModelMapOptions { tag: string; models: ApiModelMap | null; members: number; options: string[] }
export type ManageModelMapOptions = ModelMapOptions | GroupModelMapOptions;
export interface GroupModelMapInput { tag: string; models: ApiModelMap | null }
export interface ManageModelsView { range: 'auto' | 'specified'; models: string[] }

export type AccountPlace = 'host' | 'vm';

/** 账号现在的运行位置和出口。unset 表示还没选网络，不能当成直连 */
export type Route =
  | { place: 'host' }
  | { place: 'vm'; via: 'direct' }
  | { place: 'vm'; via: 'node'; nodeId: string }
  | { place: 'vm'; via: 'unset' };

/** 账号对外类型。api 与 kiro 对外独立，内部同属 claude 存储族 */
export type AccountKind =
  | 'claude'
  | 'api'
  | 'kiro'
  | 'agy'
  | 'codex'
  | 'pi'
  | 'codebuddy'
  | 'dsh';

export const ACCOUNT_KINDS: readonly AccountKind[] = [
  'claude',
  'api',
  'kiro',
  'agy',
  'codex',
  'pi',
  'codebuddy',
  'dsh',
];

export function isAccountKind(value: unknown): value is AccountKind {
  return typeof value === 'string' && (ACCOUNT_KINDS as readonly string[]).includes(value);
}

/** 唯一的对外类型 → 存储族映射（api、kiro 均归 claude 管理器） */
export const ACCOUNT_KIND_FAMILY: Readonly<Record<AccountKind, AccountFamily>> = {
  claude: 'claude',
  api: 'claude',
  kiro: 'claude',
  agy: 'agy',
  codex: 'codex',
  pi: 'pi',
  codebuddy: 'codebuddy',
  dsh: 'dsh',
};

/** 对外类型 → 7b 引擎名映射，用于读取 ROUTE_HOST_ONLY_ENGINES */
export const ACCOUNT_KIND_ENGINE: Readonly<Record<AccountKind, string>> = {
  claude: 'claude',
  api: 'claude',
  kiro: 'kirocli',
  agy: 'agy',
  codex: 'codex',
  pi: 'pi',
  codebuddy: 'codebuddy',
  dsh: 'dsh',
};

/** 换运行位置后旧会话怎么接着聊：native 接原生历史，notes 用整理好的说明接着聊（细节会少） */
export const ACCOUNT_KIND_CONTINUITY: Readonly<Record<AccountKind, 'native' | 'notes'>> = {
  claude: 'native',
  api: 'native',
  kiro: 'notes',
  agy: 'notes',
  codex: 'notes',
  pi: 'notes',
  codebuddy: 'notes',
  dsh: 'notes',
};

export function familyOfKind(kind: AccountKind): AccountFamily {
  return ACCOUNT_KIND_FAMILY[kind];
}

export interface AccountLoginFieldSpec {
  name: string;
  label: string;
  type: 'text' | 'secret' | 'url' | 'select' | 'json';
  required: boolean;
  placeholder?: string;
  options?: readonly { value: string; label: string }[];
  places?: readonly AccountPlace[];
  defaultValue?: string;
  hint?: string;
  advanced?: boolean;
}

export interface AccountLoginMethodSpec {
  id: string;
  label: string;
  places: readonly AccountPlace[];
  fields: readonly AccountLoginFieldSpec[];
  authCode: 'none' | 'optional' | 'required';
  description?: string;
  disabledReason?: Partial<Record<'add' | 'relogin' | 'relocate', string>>;
  needsApiKey?: boolean;
}

/** 类型特有动作参数契约（按动作名强类型约束） */
export type AccountActionPayloadMap = {
  'reset-probe': void;
  'reset-probe-enabled': { enabled: boolean };
  'api-tag': { tag: string | null };
  'model-map': { models: ApiModelMap | null };
  'service-status': void;
  'service-start': void;
  'service-stop': void;
  'manage-models': { mode: 'auto' } | { mode: 'list'; models: string[] };
  'models-view': { preview?: boolean };
  'create-main': { label?: string };
};

export type AccountActionName = keyof AccountActionPayloadMap;

export interface AccountActionSpec {
  name: AccountActionName;
  label: string;
  places?: readonly AccountPlace[];
}

export interface AccountCapabilities {
  kind: AccountKind;
  family: AccountFamily;
  places: readonly AccountPlace[];
  vmUnavailableReason?: string;
  /** 本机默认账号（id='default'）是否支持换位置隐藏与迁回恢复 */
  canMoveLocalDefault: boolean;
  loginMethods: readonly AccountLoginMethodSpec[];
  supportsQuota: boolean;
  supportsRelogin: boolean;
  supportsTest: boolean;
  supportsModels: boolean;
  actions: readonly AccountActionSpec[];
}

export type LoginFlowStatus =
  | 'need-vm'
  | 'installing'
  | 'install-failed'
  | 'restart'
  | 'preparing'
  | 'node-down'
  | 'waiting'
  | 'duplicate'
  | 'done'
  | 'failed';

export interface LoginWaitingPayload {
  input: 'none' | 'code' | 'callback';
  openIn: { profile: string } | null;
  /** 登录地址：只返回给发起登录的界面连接，绝不进日志、列表或全局广播 */
  url?: string | null;
  userCode?: string | null;
  authCode: AccountLoginMethodSpec['authCode'];
  prompt?: AccountLoginPrompt | null;
  progress?: string | null;
  method?: string | null;
}

export interface LoginDuplicateInfo {
  existingAccountId: string;
  existingPlace: AccountPlace;
  /** 仅允许展示邮箱提示，不得含其他账号信息；绝不写入日志、列表或广播 */
  emailHint?: string | null;
  message: string;
}

/** 返回给发起登录界面的完整流程视图（仅 getLogin/操作返回值携带敏感提示字段） */
export interface LoginFlowView {
  flowId: string;
  kind: AccountKind;
  family: AccountFamily;
  route: Route;
  mode: 'add' | 'relogin' | 'relocate';
  /** 重登或换位置时的目标/原账号 ID；新账号成功前为 null */
  targetAccountId: string | null;
  /** 成功后写入的账号 ID */
  accountId: string | null;
  status: LoginFlowStatus;
  /** 已取消或超时，正在等登录进程退出；此时不能续接，账号仍被占用 */
  stopping: boolean;
  install?: { percent: number | null; text?: string };
  waiting?: LoginWaitingPayload;
  duplicate?: LoginDuplicateInfo;
  error?: string | null;
  /** 非致命告警（例如写库成功后清理暂存标记失败） */
  warning?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 只有发起界面可取得完整视图，其他界面取消后只返回状态。 */
export type CancelLoginResult = LoginFlowView | Pick<LoginFlowView, 'status'>;

/** 脱敏流程摘要（供列表查询使用，不含 url、userCode、prompt、emailHint） */
export interface LoginFlowSummary {
  mine: boolean;
  flowId: string;
  kind: AccountKind;
  family: AccountFamily;
  route: Route;
  mode: 'add' | 'relogin' | 'relocate';
  targetAccountId: string | null;
  accountId: string | null;
  status: LoginFlowStatus;
  /** 已取消或超时，正在等登录进程退出；此时不能续接，账号仍被占用 */
  stopping: boolean;
  hasWaitingPrompt: boolean;
  hasDuplicate: boolean;
  error?: string | null;
  warning?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 推送给所有客户端的流程变化事件（严格脱敏：不含 url、授权码、密钥、邮箱） */
export interface LoginFlowEvent {
  flowId: string;
  kind: AccountKind;
  family: AccountFamily;
  route: Route;
  mode: 'add' | 'relogin' | 'relocate';
  accountId: string | null;
  status: LoginFlowStatus;
  /** 已取消或超时，正在等登录进程退出；此时不能续接，账号仍被占用 */
  stopping: boolean;
  hasWaitingPrompt: boolean;
  hasDuplicate: boolean;
  error?: string | null;
  warning?: string | null;
  updatedAt: number;
}

export interface StartLoginInput {
  kind: AccountKind;
  route: Route;
  accountId?: string;
  label?: string;
  method?: string;
  /** API Key / 自定义接口登录参数（绝不进日志） */
  apiKey?: string;
  baseUrl?: string;
  provider?: string;
  extra?: Record<string, unknown>;
}

export interface ManagedAccountView {
  id: string;
  family: AccountFamily;
  kind: AccountKind;
  label: string;
  place: AccountPlace | null;
  route: Route | null;
  routeProblem?: string | null;
  disabled: boolean;
  loggedIn: boolean;
  isDefault: boolean;
  delegateDefaults: DelegateAccountGroup[];
  displayGroup: string | null;
  maxRuns: number | null;
  shown: boolean;
  movedTo: string | null;
  capabilities: AccountCapabilities;
  reloginProblem: string | null;
}

export interface AccountRemovalCheck {
  canRemove: boolean;
  reasons: string[];
  usage: AccountUsage;
}

/** 8c 额度服务的原始数据入口，不定义颜色与窗口分类 */
export interface RawQuotaResult {
  kind: AccountKind;
  accountId: string;
  sampledAt: number;
  raw: unknown;
}

export type RouteChangeResult =
  | { status: 'updated'; accountId: string; route: Route }
  | { status: 'restored'; accountId: string; previousAccountId: string; route: Route }
  | { status: 'login-started'; flow: LoginFlowView }
  /** 目标处已有同一账号：什么都还没改，等用户选“改用那一个”（带 onDuplicate 再调一次）或取消 */
  | { status: 'duplicate'; existingAccountId: string; existingPlace: AccountPlace };

export interface RouteChangeOptions {
  onDuplicate?: 'use-existing';
  /** 仅在需要重新登录时使用，密钥必须由用户重新输入。 */
  login?: Pick<StartLoginInput, 'method' | 'apiKey' | 'extra' | 'provider' | 'baseUrl'>;
}

/** 同一账号已有登录流程时的拒绝内容，界面据此直接接回那个流程 */
export interface LoginInProgressInfo {
  code: 'login-in-progress';
  flowId: string;
  message: string;
}
