// WorkBuddy 每日签到：对外契约与内部类型定义。

export type CheckinAccountState =
  | 'checked'
  | 'unchecked'
  | 'signing'
  | 'failed'
  | 'expired'
  | 'unavailable';

export interface CheckinActivity {
  active: boolean;
  themeName: string;
  season: number;
  endTime: string;
  dailyCredit: number;
}

export interface CheckinAccountEntry {
  id: string;
  nickname: string;
  auto: boolean;
  state: CheckinAccountState;
  streakDays: number;
  todayCredit: number;
  totalCredits: number;
  weekProgress: boolean[];
  error?: string;
  checkedAt?: number;
  /** 剩余积分（两位小数）；未查到时缺省 */
  balance?: number;
  balanceAt?: number;
  planName?: string;
  /** 今日 / 昨日积分变化（两位小数，可为负） */
  balanceToday?: number;
  balanceYesterday?: number;
}

export interface CheckinNextRun {
  accountId: string;
  at: number;
}

export interface CheckinOverview {
  activity: CheckinActivity | null;
  accounts: CheckinAccountEntry[];
  nextRun: CheckinNextRun | null;
  todayCredit: number;
  totalCredits: number;
  refreshedAt: number | null;
  balance: number | null;
  balanceToday: number | null;
  balanceYesterday: number | null;
}

/** 上游 CodeBuddy 账号列表的精简只读视图 */
export interface CheckinAccountSource {
  id: string;
  place?: 'host' | 'vm';
  dir: string;
  guestBinding?: string;
  loggedIn?: boolean;
  label?: string;
  nickname?: string | null;
}

/** 签到服务依赖（支持测试注入时间、随机源、fetch、sleep） */
export interface CheckinServiceDeps {
  listAccounts: () => CheckinAccountSource[];
  /** 不能从本机替这个账号联网的原因；没给就不限制。有原因时不查询也不签到 */
  hostBlocked?(id: string): string | undefined;
  /** 按 ID 复核请求发起时的位置，避免重新枚举全部账号。 */
  placeOf?(id: string): CheckinAccountSource['place'] | null;
  vmRunning?(id: string): boolean;
  vmFetch?(id: string, url: string, init?: RequestInit): Promise<Response>;
  onVmChange?(cb: () => void): (() => void) | undefined;
  /** 当前可用账号的代次；返回 undefined 时不读写余额。未注入时保持独立模式。 */
  balanceGeneration?(id: string): number | undefined;
  readBalance?(id: string, generation: number | undefined): import('@cosyee/shared').CodeBuddyCredits | null;
  observeBalance?(id: string, generation: number | undefined, at: number, value?: import('@cosyee/shared').CodeBuddyCredits, binding?: string): boolean;
  /** 持久化文件路径，默认 ~/.cosyee/checkin.json */
  file?: string;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  requestTimeoutMs?: number;
  statusThrottleMs?: number;
}
