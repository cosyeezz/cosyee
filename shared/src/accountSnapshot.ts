import { familyOfKind, isAccountKind, type AccountKind } from './manage.ts';
import type {
  AccountApiInfo, AccountEntry, AccountFamily, AccountKiroInfo, AccountLastTest, AccountList,
  AccountModelMapInfo, AgyAccountEntry, ApiModelMap, CodeBuddyAccountEntry,
  CodeBuddyAccountList, CodexAccountEntry,
  DelegateAccountGroup, DshAccountEntry, KIROCLI_NOT_INSTALLED, PiAccountEntry, ResetProbeLastRun,
  ResetProbeStatus,
} from './protocol.ts';

/** 展示只读投影，不作运行时认证依据。按白名单逐层构造，不能直接展开旧列表、存储或探测结果。
 * 所有时间为 Unix 毫秒；只传展示文本，不传路径、身份指纹、凭据片段、登录链接、原始响应或错误。 */
export interface AccountKey {
  family: AccountFamily;
  id: string;
}

export interface AccountLoginState {
  /** 未知不等于已退出；invalid 表示已确认失效。只有 loggedIn 才可能是候选。 */
  status: 'unknown' | 'loggedOut' | 'invalid' | 'loggedIn';
  /** 最近一次成功登录，不用刷新、检查或打开面板的时间代替。旧数据未知为 null。 */
  lastLoginAt: number | null;
  checkedAt: number | null;
  expiresAt: number | null;
}

/** fetchedAt 只随成功采样推进。过期、刷新失败或窗口已到重置点时，旧值仅供标注展示，
 * 不推算已恢复；多窗口仍按各自 resetsAt / resetAt 判断。不可查询不等于余额为零。 */
export type AccountQuota = {
  checkedAt: number | null;
  /** 最近一次完整查询的采样时间；缺失或 null 表示从未完成完整查询。 */
  fullAt?: number | null;
  /** 完整查询失败后保留，直到下一次完整成功。 */
  fullFailureAt?: number;
  /** 原址已变，历史窗口只供展示。 */
  bindingLost?: true;
} & (
  | { status: 'unknown' | 'unavailable' | 'failed'; fetchedAt: null }
  | { status: 'ok' | 'expired' | 'resetPending' | 'failed'; fetchedAt: number }
);

export const QUOTA_SAMPLE_TTL_MS = 15 * 60_000;

/** 可参与换号建议的截止时间；局部事件不能证明完整查询成功。积分没有局部更新。 */
export function quotaAdviceUntil(sample: AccountQuota, credits = false): number | null {
  if (sample.bindingLost || (sample.status !== 'ok' && sample.status !== 'resetPending')) return null;
  const full = credits ? sample.fetchedAt : sample.fullAt;
  if (full == null || (sample.fullFailureAt ?? -1) >= full) return null;
  return full + QUOTA_SAMPLE_TTL_MS;
}

type LastTest = Pick<AccountLastTest, 'ok' | 'ms' | 'model' | 'at'>;
type Probe = Pick<ResetProbeStatus, 'enabled' | 'state' | 'window' | 'nextAt' | 'checks'> & {
  lastTest?: LastTest;
  lastRun?: Pick<ResetProbeLastRun, 'at' | 'ok' | 'window' | 'resetsAt'>;
};

/** Claude 族的 API / Kiro 分区仍由 api / kiro 区分。origin 只含协议、主机和端口，官方地址为 null。 */
type ClaudeRow = Pick<AccountEntry, 'name' | 'subscribedAt' | 'apiTag'> & {
  family: 'claude';
  api?: Pick<AccountApiInfo, 'authType' | 'followsGroup' | 'models'> & { origin: string | null };
  kiro?: Pick<AccountKiroInfo, 'method' | 'email' | 'proxy' | 'credential' | 'lastCredential' | 'models' | 'modelsCustom' | 'kirocli' | 'kirocliDelegateDefault' | 'vm'> & {
    /** 只传固定展示文案；可用性未知时与 kirocli 一并省略。额度用完时仍可标记为可用。 */
    kirocliReason?:
      | typeof KIROCLI_NOT_INSTALLED
      | '旧版独立端口账号：重新登录后才能用于 Kiro CLI'
      | 'Kiro 账号凭据缺失'
      | 'Kiro 账号凭据已停用'
      | '本月额度已用完'
      | '还没有登录';
  };
  codebuddy?: { accountId: string; loggedIn: boolean };
  modelMap?: Pick<AccountModelMapInfo, 'custom' | 'autoUpdates' | 'source' | 'followsGroup'>;
  resetProbe?: Probe;
  quota: AccountQuota;
};

/** 一次 upsert 替换一整行。active、delegateDefault 是当前生效值，isDefault 仅指本机默认账号。
 * disabled 仍留在管理面板，不进入候选；showInQuota 是展示偏好，不覆盖停用状态。 */
export type AccountRow = AccountKey & {
  place: import('./manage.js').AccountPlace | null;
  unifiedQuota: import('./quota.ts').UnifiedQuotaSnapshot;
  label: string;
  plan: string | null;
  login: AccountLoginState;
  active: boolean;
  isDefault: boolean;
  delegateDefault: boolean;
  disabled: boolean;
  showInQuota: boolean;
  maxRuns: number;
  running?: number;
  displayGroupId: string | null;
  lastTest?: LastTest;
} & (
  | ClaudeRow
  | (Pick<AgyAccountEntry, 'email'> & { family: 'agy'; quota: AccountQuota; resetProbe?: Probe })
  | (Pick<CodexAccountEntry, 'email' | 'authMode' | 'planType'> & {
      family: 'codex'; quota: AccountQuota; resetProbe?: Probe;
    })
  | (Pick<CodeBuddyAccountEntry, 'nickname' | 'source'> & {
      family: 'codebuddy';
      /** 被动观测与主动查询积分独立计时，刷新积分不能刷新观测时间。 */
      quota: AccountQuota;
      credits: AccountQuota;
    })
  | (Pick<DshAccountEntry, 'email' | 'authMode'> & {
      family: 'dsh'; origin: string | null; quota: AccountQuota;
    })
  | (Pick<PiAccountEntry, 'email' | 'provider' | 'providerName' | 'authType'> & {
      family: 'pi'; quota: { status: 'unavailable'; checkedAt: null; fetchedAt: null; fullAt?: never };
    })
);

/** 只供清理面板，不参与任何选择、默认值、额度或分组。 */
export interface RemovedAccount extends AccountKey {
  kind: AccountKind;
  label: string;
  removedAt: number;
}

/** 族级信息不含账号列表和登录进度。 */
export type AccountFamilyStates = Record<AccountFamily, {
  installed: boolean;
  duplicates: number;
}> & {
  claude: Pick<AccountList, 'duplicateKinds'> & { subagent?: { claude: string } };
  codebuddy: Pick<CodeBuddyAccountList, 'localImport'>;
};

/** 组 id 仅在 family 内唯一；纯展示，不改变 apiTag、模型映射、委派分组或认证。 */
export interface AccountDisplayGroup {
  family: AccountFamily;
  groupId: string;
  name: string;
}

/** GET /api/accounts/snapshot。revision 为持久化的全局非负安全整数，重启不回退。 */
export interface AccountSnapshot {
  revision: number;
  rows: AccountRow[];
  removed: RemovedAccount[];
  families: AccountFamilyStates;
  displayGroups: AccountDisplayGroup[];
  apiGroups: Record<string, { models: ApiModelMap }>;
  /** 用户指定的委派默认值；按 familyForGroup 解释 id，未指定时看行上的生效标记。 */
  delegateDefaults: Partial<Record<DelegateAccountGroup, string>>;
}

/** 一次持久化提交一帧，revision > baseRevision。旧帧忽略；baseRevision 与本地不符时重取快照。
 * 同帧原子应用，仅发变化的行（含关联行，如原/新默认）。同一集合的增删键不重叠。
 * 软移除 = removals + removedUpserts；彻底清理 = removedRemovals。可选字段缺省表示不变。 */
export interface AccountDelta {
  baseRevision: number;
  revision: number;
  upserts: AccountRow[];
  removals: AccountKey[];
  removedUpserts?: RemovedAccount[];
  removedRemovals?: AccountKey[];
  /** 按族替换元信息，不替换该族账号。 */
  families?: Partial<AccountFamilyStates>;
  displayGroupUpserts?: AccountDisplayGroup[];
  displayGroupRemovals?: Pick<AccountDisplayGroup, 'family' | 'groupId'>[];
  /** 按键更新，null 清除该键。 */
  apiGroups?: Record<string, { models: ApiModelMap } | null>;
  delegateDefaults?: Partial<Record<DelegateAccountGroup, string | null>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return false;
  }
  return true;
}

export function hasRemovedAccountKind(row: unknown): boolean {
  return isRecord(row) && isAccountKind(row.kind) && familyOfKind(row.kind) === row.family;
}

/** 校验帧外层和清理所需的账号类型，其余字段由各自的严格投影生成。兼容跨多个版本的单帧。 */
export function isAccountDeltaEnvelope(raw: unknown): raw is AccountDelta {
  if (!isRecord(raw)) return false;
  for (const key of Reflect.ownKeys(raw)) {
    const field = Object.getOwnPropertyDescriptor(raw, key);
    if (!field?.enumerable || !('value' in field)) return false;
    switch (key) {
      case 'baseRevision': case 'revision':
        if (!Number.isSafeInteger(field.value) || field.value < 0) return false;
        break;
      case 'upserts': case 'removals': case 'removedUpserts': case 'removedRemovals':
      case 'displayGroupUpserts': case 'displayGroupRemovals':
        if (!isDenseArray(field.value)) return false;
        if (key === 'removedUpserts' && !field.value.every(hasRemovedAccountKind)) return false;
        break;
      case 'families': case 'apiGroups': case 'delegateDefaults':
        if (!isRecord(field.value)) return false;
        break;
      default:
        return false;
    }
  }
  return Object.hasOwn(raw, 'baseRevision') && Object.hasOwn(raw, 'revision') &&
    Object.hasOwn(raw, 'upserts') && Object.hasOwn(raw, 'removals') &&
    typeof raw.baseRevision === 'number' && typeof raw.revision === 'number' && raw.revision > raw.baseRevision;
}

/** HTTP 历史链只接受逐版提交的完整原帧；未指定 since 时仍须校验首帧和末版本。 */
export function isAccountDeltaChain(raw: unknown, revision: number, since?: number): raw is AccountDelta[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 128) return false;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
      (since !== undefined && (!Number.isSafeInteger(since) || since < 0))) return false;
  let base = since;
  for (let i = 0; i < raw.length; i++) {
    if (!Object.hasOwn(raw, i)) return false;
    const frame: unknown = raw[i];
    if (!isAccountDeltaEnvelope(frame) || frame.revision !== frame.baseRevision + 1 ||
        (base !== undefined && frame.baseRevision !== base)) return false;
    base = frame.revision;
  }
  return base === revision;
}

/** POST /api/accounts/refresh：仅刷新目标。 */
export type AccountRefreshRequest = AccountKey;

/** POST /api/accounts/display-group。创建由服务端分配 groupId；删除时同帧清空所属行的展示组。 */
export type AccountDisplayGroupRequest =
  | { op: 'create'; family: AccountFamily; name: string }
  | ({ op: 'rename' } & AccountDisplayGroup)
  | { op: 'delete'; family: AccountFamily; groupId: string }
  | ({ op: 'set'; groupId: string | null } & AccountKey);

/** POST /api/accounts/purge：独立二次确认。服务端必须复核仍为已软移除的目标，拒绝 force。 */
export interface AccountPurgeRequest extends AccountKey {
  confirm: 'purge';
  force?: never;
}

/** 上述三个 POST 的成功响应。无变更时 delta 为 null，不生成空提交；单帧仍用 delta。 */
export interface AccountMutationResult {
  revision: number;
  delta: AccountDelta | null;
  /** 仅当从 since 到 revision 有完整连续的 2–128 帧时，按提交顺序返回原帧，delta 为 null。
   * 缺帧、损坏、超限或服务停止后的写入回退沿用原约定，不以末帧代替整个区间。 */
  deltas?: AccountDelta[];
  /** 仅 refresh 未能更新时返回 false（暂停、退避、采样失败或取消）。先应用有效增量再提示，
   * 保留失败观察的 checkedAt 和上次成功的 fetchedAt。旧响应可省略此字段。 */
  refreshed?: false;
  refreshError?: 'vm_not_running';
}

/** 保留 ServerMsg 的 t 路由键。HTTP 和 WS 同一提交的 delta 按 revision 去重。 */
export interface AccountDeltaMessage {
  t: 'accounts.delta';
  delta: AccountDelta;
}
