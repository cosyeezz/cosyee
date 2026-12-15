// 浏览器登录态统一判定与站点规则的前后端共用类型。
// 服务端只存脱敏判定摘要与结构化规则，绝不读取或持久化凭据、Cookie 值或页面正文。

export type KeepLoginStatus = 'in' | 'out' | 'unknown' | 'mismatch' | 'error';

export type KeepLoginRuleSource = 'user' | 'builtin' | 'generic';

export type KeepLoginAction =
  | 'open'
  | 'confirm'
  | 'verifyId'
  | 'map'
  | 'ruleHistory'
  | 'rulePropose'
  | 'ruleRollback';

export interface KeepLoginCheckRecord {
  at: number;
  status: KeepLoginStatus;
  reason: string;
  actual?: string;
  ruleSource: KeepLoginRuleSource;
  ruleVersion: string;
  manual?: boolean;
}

export interface KeepLoginConflictDetail {
  account: string;
  profile: string;
  device: string;
}

export interface KeepLoginItem {
  id: string;
  vaultItemId: string;
  rowId: string;
  siteId: string;
  url: string;
  account: string;
  profile: string;
  logicalId: string;
  name: string;
  conflict: boolean;
  conflictDetails?: KeepLoginConflictDetail[];
  paused: boolean;
  revision: string;
  status: KeepLoginStatus;
  reason: string;
  actual?: string;
  verifiedId?: string;
  candidateUserId?: string;
  attemptAt?: number;
  confirmedAt?: number;
  manual?: boolean;
  cooldownUntil?: number;
  nextAt?: number;
  nextReason?: string;
  evidenceSource?: string;
  ruleSource: KeepLoginRuleSource;
  ruleVersion: string;
  ruleForked?: boolean;
  history?: KeepLoginCheckRecord[];
}

/** 新增或部分更新账号登录态绑定的输入 */
export interface KeepLoginInput {
  id?: string;
  url?: string;
  account?: string;
  profile?: string;
  localOnly?: boolean;
  paused?: boolean;
  verifiedId?: string;
  name?: string;
}

export interface KeepLoginGroup {
  id: string;
  name: string;
  sites: string[];
}

export type KeepLoginAccountMatchMode = 'exact' | 'verified_id_first';

export interface KeepLoginRuleSpec {
  /** 允许的站点域名范围（须在已登记站点内） */
  hosts: string[];
  /** 明确的登录页域名 */
  loggedOutHosts?: string[];
  /** 标题中表明需要登录的模式 */
  loggedOutTitlePatterns?: string[];
  /** 正文中表明明确退出的模式 */
  loggedOutTextPatterns?: string[];
  /** 正文/控件中表明已登录的可见标志 */
  loggedInTextPatterns?: string[];
  /** 命中后强制判为未确认的模式 */
  uncertainTextPatterns?: string[];
  /** 账号比对方式 */
  accountMatch?: KeepLoginAccountMatchMode;
  /** 从脱敏证据提取当前账号的正则（1 个捕获组，禁止硬编码特定邮箱或身份） */
  accountPattern?: string;
}

export type KeepLoginSampleBranch = 'match' | 'mismatch' | 'logged_out' | 'missing_evidence';

export interface KeepLoginRuleSample {
  id?: string;
  branch: KeepLoginSampleBranch;
  simulated?: boolean;
  expected: KeepLoginStatus;
  account: string;
  verifiedId?: string;
  evidence: {
    finalUrl: string;
    title: string;
    text: string;
    status: number | null;
    complete?: boolean;
    signedIn?: boolean;
    account?: string;
    userId?: string;
  };
}

export interface KeepLoginRuleCaseResult {
  branch: KeepLoginSampleBranch;
  simulated: boolean;
  expected: KeepLoginStatus;
  before: KeepLoginStatus;
  after: KeepLoginStatus;
  passed: boolean;
  reason: string;
}

export interface KeepLoginRuleValidation {
  ok: boolean;
  autoSaved: boolean;
  gaps: string[];
  cases: KeepLoginRuleCaseResult[];
}

export interface KeepLoginRuleVersion {
  id: string;
  parent: string;
  mergedParents?: string[];
  siteId: string;
  formatVersion: number;
  summary: string;
  createdAt: number;
  source: 'user' | 'rollback' | 'merge';
  rule: KeepLoginRuleSpec | null;
  validation?: Pick<KeepLoginRuleValidation, 'ok' | 'gaps'>;
  rollbackOf?: string;
}

export interface KeepLoginRuleHistoryResponse {
  siteId: string;
  fallbackSource: 'generic' | 'builtin';
  draft?: { summary: string };
  active: {
    source: KeepLoginRuleSource;
    version: string;
    spec: KeepLoginRuleSpec;
    forked: boolean;
    error?: string;
  };
  heads: KeepLoginRuleVersion[];
  versions: KeepLoginRuleVersion[];
  context: {
    siteId: string;
    profile: string;
    status: KeepLoginStatus;
    reason: string;
    notice: string;
  };
}

export interface KeepLoginRuleProposeResponse {
  ok: boolean;
  autoSaved: boolean;
  summary: string;
  validation: KeepLoginRuleValidation;
  version?: KeepLoginRuleVersion;
  draft?: { summary: string };
}
