// 每日签到数据类型（与后端 /api/checkin 接口契约一致）。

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

export interface CheckinAccount {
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
  balance?: number;
  balanceAt?: number;
  planName?: string;
  balanceToday?: number;
  balanceYesterday?: number;
}

export interface CheckinNextRun {
  accountId: string;
  at: number;
}

export interface CheckinOverview {
  activity: CheckinActivity | null;
  accounts: CheckinAccount[];
  nextRun: CheckinNextRun | null;
  todayCredit: number;
  totalCredits: number;
  refreshedAt: number | null;
  balance?: number | null;
  balanceToday?: number | null;
  balanceYesterday?: number | null;
}

/** 是否存在今日未签的自动签到账号（用于顶栏/工具箱图标上的警告色圆点） */
export function hasPendingAutoCheckin(overview: CheckinOverview | null | undefined): boolean {
  if (!overview || !Array.isArray(overview.accounts)) return false;
  return overview.accounts.some(
    (a) => a.auto && (a.state === 'unchecked' || a.state === 'failed'),
  );
}
