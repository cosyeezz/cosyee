import {
  ACCOUNT_KIND_ENGINE, supportsVm,
  type AccountActionName,
  type AccountActionPayloadMap,
  type AccountCapabilities,
  type AccountFamily,
  type AccountKey,
  type AccountKind,
  type AccountPlace,
  type AccountTestResult,
  type CliModel,
  type LoginWaitingPayload,
  type RawQuotaResult,
  type Route,
} from '@cosyee/shared';
import { EngineFault, type AccountSite, type Placement } from '../engine/contract.js';
import type { ActiveLogin } from './loginTargets.js';

/** 账号被占用的唯一错误，一律可稍后重试。 */
export class AccountBusyFault extends EngineFault {
  constructor(message: string) {
    super({ code: 'CONFLICT', message, retryable: true });
  }
}

export function resolveSupportedPlaces(
  kind: AccountKind,
): { places: readonly AccountPlace[]; vmUnavailableReason?: string } {
  const engine = ACCOUNT_KIND_ENGINE[kind];
  if (!supportsVm(engine)) {
    return {
      places: ['host'],
      vmUnavailableReason: '该类型暂不支持在虚拟机中运行，目前只能在本机使用',
    };
  }
  return { places: ['host', 'vm'] };
}

export interface AdapterLoginContext {
  flowId: string;
  kind: AccountKind;
  route: Route;
  mode: 'add' | 'relogin' | 'relocate';
  /** 换位置时的原账号，accountId 是新暂存编号。 */
  originAccountId?: string;
  /** 新账号或换位置时，门面已分配好带暂存标记的最终目录 */
  dir: string;
  /** 门面登记的客体写入目录；暂存重登时 dir 仍是原账号目录。 */
  vmLogin?: { dir: string; browser: VmLoginExecution['browser'] };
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
  onWaiting(payload: Omit<LoginWaitingPayload, 'openIn' | 'input'> & { input?: LoginWaitingPayload['input'] }): void;
}

export interface AdapterLoginOutcome {
  /** 只读同类候选自己的登记值或凭据，不联网、不读快照、不写库。 */
  sameIdentity(accountId: string): boolean;
  /** 登录成功后的最终目录（新账号通常与 ctx.dir 相同） */
  dir: string;
  /** 用于跨位置查重的身份哈希；部分自定义接口取不到时返回 null */
  identityHash: string | null;
  /** 重登的新旧身份是否可比；任一侧为密钥凭据时为 false。 */
  canCompareIdentity: boolean;
  /** 老账号未登记身份时，从换入前的凭据读取。 */
  previousIdentityHash?: string | null;
  /** 仅用于 duplicate 提示的邮箱（可选，绝不写日志） */
  emailHint?: string | null;
  /**
   * 重登要换入新凭据时提供：异步备好新旧文件并换入，再同步调用一次 commit 写库；
   * commit 抛错必须把旧凭据恢复原样后原样抛出。新账号直接登录在最终目录，不提供。
   */
  swapCredentials?(commit: () => void): Promise<void>;
  /** 同步提交之后刷新缓存和通知；失败不得回滚已提交的凭据或账号行。 */
  afterCommit?(): void;
  /** 建议显示名 */
  label?: string;
  /**
   * 写入账号库时由适配器提供的附加写入操作（例如 api 配置、观测等）。
   * 若管理器合并到了既有账号，可返回实际写入的账号 ID，门面 done 会优先使用该 ID。
   */
  commitAccount: (opts: {
    id: string;
    dir: string;
    place: AccountPlace;
    label: string;
    identityHash: string | null;
    /** 需在同一事务中软移除/隐藏并迁到新账号的旧账号列表（无则空数组；换位置遇重复账号时原账号排第一） */
    replaces: Array<{ key: AccountKey; hideIdentity?: string }>;
  }) => string | void;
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

export interface LoginSiteServices {
  loginSite(id: string, dir: string): Promise<AccountSite>;
  loginProfile(id: string, placement: Pick<Placement, 'spawn'>): Promise<Record<string, unknown> | null>;
}

export interface VmLoginExecution {
  readonly stageRelogin?: boolean;
  readonly browser: 'vm' | 'host' | 'none';
  readonly command: string;
  readonly port: number | null | 'dynamic';
  site(target: ActiveLogin, sites: LoginSiteServices): Promise<AccountSite> | AccountSite;
  args(site: AccountSite, input: readonly string[]): readonly string[];
  profile?(id: string, sites: LoginSiteServices, placement: Pick<Placement, 'spawn'>): Promise<Record<string, unknown> | null>;
}

export interface AccountAdapter {
  readonly kind: AccountKind;
  /** 只写配置的子账号显式声明不启动命令。 */
  vmLogin(method: string | undefined): VmLoginExecution | null;
  readonly family: AccountFamily;
  capabilities(): AccountCapabilities;
  /** 返回该类型在指定位置下的账号根目录 */
  rootDir(place: AccountPlace): string;
  /** 返回本机默认账号（id='default'）的真实目录；不支持本机默认账号的类型必须抛错 */
  defaultAccountDir(): string;
  /** 判断现有账号记录是否属于本适配器（用于区分 claude / api / kiro） */
  ownsRecord(record: { family: AccountFamily; api?: { kind: string } }): boolean;
  /** 读取目录登录有效性与身份（不写库、不弹窗口） */
  inspectDir(dir: string, place: AccountPlace, accountId?: string): Promise<AdapterInspection>;
  reloginProblem(accountId: string): string | null;
  /** 只检查流程之外的目录引用和占用，不能把登录自身算进去。 */
  isDirProtected(accountId: string): boolean;
  /** 启动登录协议（新账号已在 ctx.dir 建好带标记目录） */
  beginLogin(ctx: AdapterLoginContext): Promise<AdapterLoginHandle>;
  /** 委托原管理器执行移除（软移除、清理缓存、隐藏本机默认账号等） */
  remove(accountId: string): Promise<void> | void;
  /** 委托原管理器切换默认账号 */
  setActive(accountId: string | null): Promise<void> | void;
  /** 委托原管理器修改账号标签 */
  setLabel(accountId: string, label: string): Promise<void> | void;
  /** 连通性测试 */
  test(accountId: string, opts?: { signal?: AbortSignal }): Promise<AccountTestResult>;
  /** 留给 8c 的原始额度入口，不定义颜色和窗口分类（supportsQuota 为 false 的类型不提供） */
  fetchRawQuota?(accountId: string, opts: { refresh?: boolean; signal?: AbortSignal }): Promise<RawQuotaResult>;
  /** 拉取或列出模型 */
  models(accountId: string, opts?: { fresh?: boolean; signal?: AbortSignal }): Promise<CliModel[]>;
  /** 类型特有动作（只接受 capabilities().actions 里声明过的名字） */
  runAction<A extends AccountActionName>(
    accountId: string,
    action: A,
    payload: AccountActionPayloadMap[A],
    signal?: AbortSignal,
  ): Promise<unknown>;
}
