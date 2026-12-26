import type {
  AccountFamily,
  AccountKey,
  AccountLoginPrompt,
  AccountTestResult,
  AccountUsage,
  CliModel,
  DelegateAccountGroup,
} from '@cosyee/shared';
import { ROUTE_HOST_ONLY_ENGINES, type AccountPlace, type Route } from './route.js';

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

export function familyOfKind(kind: AccountKind): AccountFamily {
  return ACCOUNT_KIND_FAMILY[kind];
}

/** 从 7b 唯一常量 ROUTE_HOST_ONLY_ENGINES 推导该类型可用位置与不可用原因 */
export function resolveSupportedPlaces(
  kind: AccountKind,
  hostOnlyEngines: ReadonlySet<string> = ROUTE_HOST_ONLY_ENGINES,
): { places: readonly AccountPlace[]; vmUnavailableReason?: string } {
  const engine = ACCOUNT_KIND_ENGINE[kind];
  if (hostOnlyEngines.has(engine)) {
    return {
      places: ['host'],
      vmUnavailableReason: '该类型暂不支持在虚拟机中运行，目前只能在本机使用',
    };
  }
  return { places: ['host', 'vm'] };
}

export interface AccountLoginMethodSpec {
  id: string;
  label: string;
  places: readonly AccountPlace[];
  needsAuthCode?: boolean;
  needsApiKey?: boolean;
}

export interface AccountActionSpec {
  name: string;
  label: string;
  places?: readonly AccountPlace[];
}

export interface AccountCapabilities {
  kind: AccountKind;
  family: AccountFamily;
  places: readonly AccountPlace[];
  vmUnavailableReason?: string;
  loginMethods: readonly AccountLoginMethodSpec[];
  needsAuthCode: boolean;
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
  /** 登录地址：只返回给发起登录的界面连接，绝不进日志或全局广播 */
  url?: string | null;
  userCode?: string | null;
  needsAuthCode?: boolean;
  prompt?: AccountLoginPrompt | null;
  progress?: string | null;
  method?: string | null;
}

export interface LoginDuplicateInfo {
  existingAccountId: string;
  existingPlace: AccountPlace;
  /** 仅允许展示邮箱提示，不得含其他账号信息；绝不写入日志 */
  emailHint?: string | null;
  message: string;
}

/** 返回给发起登录界面的流程视图 */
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
  waiting?: LoginWaitingPayload;
  duplicate?: LoginDuplicateInfo;
  error?: string | null;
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
  hasWaitingPrompt: boolean;
  hasDuplicate: boolean;
  error?: string | null;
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
  | { status: 'login-started'; flow: LoginFlowView };

export interface AdapterLoginContext {
  flowId: string;
  kind: AccountKind;
  route: Route;
  mode: 'add' | 'relogin' | 'relocate';
  /** 新账号或换位置时，门面已分配好带暂存标记的最终目录 */
  dir: string;
  /** 新账号时门面分配的账号 ID；重登时为原账号 ID */
  accountId: string;
  label?: string;
  method?: string;
  apiKey?: string;
  baseUrl?: string;
  provider?: string;
  extra?: Record<string, unknown>;
  signal: AbortSignal;
  /** 更新 waiting 展示（如网址、设备码、问题） */
  onWaiting(payload: LoginWaitingPayload): void;
}

export interface AdapterLoginOutcome {
  /** 登录成功后的最终目录（新账号通常与 ctx.dir 相同） */
  dir: string;
  /** 用于跨位置查重的身份哈希；部分自定义接口取不到时返回 null */
  identityHash: string | null;
  /** 仅用于 duplicate 提示的邮箱（可选，绝不写日志） */
  emailHint?: string | null;
  /** 建议显示名 */
  label?: string;
  /** 写入账号库时由适配器提供的附加写入操作（例如 api 配置、观测等） */
  commitAccount: (opts: {
    id: string;
    dir: string;
    place: AccountPlace;
    label: string;
    identityHash: string | null;
    /** 若是替换另一处重复账号，门面会在同一事务里把旧行软移除并迁属性 */
    replaceFrom?: AccountKey;
  }) => void;
}

export interface AdapterLoginHandle {
  /** 等待登录协议完成或失败 */
  done: Promise<AdapterLoginOutcome>;
  submitCode?(code: string): Promise<void> | void;
  submitAnswer?(value: unknown): Promise<void> | void;
  cancel(reason?: string): Promise<void> | void;
  /** 清理端口转发、子进程等资源（幂等） */
  cleanup?(): Promise<void> | void;
}

export interface AdapterInspection {
  loggedIn: boolean;
  identityHash: string | null;
  emailHint?: string | null;
}

export interface AccountAdapter {
  readonly kind: AccountKind;
  readonly family: AccountFamily;
  capabilities(hostOnlyEngines?: ReadonlySet<string>): AccountCapabilities;
  /** 返回该类型在指定位置下的账号根目录 */
  rootDir(place: AccountPlace): string;
  /** 判断现有账号记录是否属于本适配器（用于区分 claude / api / kiro） */
  ownsRecord(record: { family: AccountFamily; api?: { kind: string } }): boolean;
  /** 读取目录登录有效性与身份（不写库、不弹窗口） */
  inspectDir(dir: string, place: AccountPlace, accountId?: string): Promise<AdapterInspection>;
  /** 启动登录协议（新账号已在 ctx.dir 建好带标记目录） */
  beginLogin(ctx: AdapterLoginContext): Promise<AdapterLoginHandle>;
  /** 连通性测试 */
  test?(accountId: string, opts?: { signal?: AbortSignal }): Promise<AccountTestResult>;
  /** 留给 8c 的原始额度入口，不定义颜色和窗口分类 */
  fetchRawQuota?(accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }): Promise<RawQuotaResult>;
  /** 拉取或列出模型 */
  models?(accountId: string, opts?: { fresh?: boolean }): Promise<CliModel[]>;
  /** 类型特有动作（只接受 capabilities().actions 里声明过的名字） */
  runAction?(accountId: string, action: string, payload?: unknown): Promise<unknown>;
}
