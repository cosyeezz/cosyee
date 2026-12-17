// 邮件聚合模块（mail）前后端共用的接口类型。
// 多个 IMAP 账号（应用密码 / 授权码，或 Outlook 的 OAuth2 设备码登录）聚合只读阅读；
// 凭据只在服务端加密落盘，接口永不返回密码 / token。
// 后台定时增量同步到本地 SQLite 缓存，并由配置的模型整理（分类 / 摘要 / 验证码等），重要邮件推送浮窗通知。
import type { DelegateBackendId, SubagentRoute } from './protocol.ts';


/** 认证方式：password = 应用密码 / 授权码；oauth-ms = 微软 OAuth2（XOAUTH2，设备码登录） */
export type MailAuthType = 'password' | 'oauth-ms';

/** 邮箱凭据查看字段白名单 */
export type MailRevealField = 'webPassword' | 'recoveryCodes';

/** 邮箱凭据填入浏览器字段白名单 */
export type MailFillField = 'webPassword' | 'otp';

/** 对外的账号信息（不含密码） */
export interface MailAccount {
  id: string;
  label: string;
  email: string;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  /** 账号色，#rrggbb */
  color: string;
  mailbox: string;
  createdAt: number;
  /** 缺省按 password 处理（旧数据） */
  authType?: MailAuthType;
  /** OAuth 账号的 refresh token 失效，需要重新登录 */
  needsReauth?: boolean;
  /** 是否已保存网页登录密码 */
  hasWebPassword: boolean;
  /** 是否已保存恢复码 */
  hasRecoveryCodes: boolean;
  /** 网页登录页地址 */
  webLoginUrl?: string;
  /** 网页登录用户名（明文），为空时默认使用邮箱地址。 */
  webUsername?: string;
  profile?: string;
  /** 关联的 2FA 条目 id */
  otpItemId?: string;
  /** 辅助邮箱列表 */
  auxEmails?: string[];
  /** 恢复邮箱 */
  recoveryEmail?: string;
  /** 是否开启浏览器保持登录 */
  keepLogin?: boolean;
}

/** 新增 / 测试账号的输入；更新时 password / webPassword / recoveryCodes 留空表示不改，null 表示清除 */
export interface MailAccountInput {
  label?: string;
  email: string;
  host: string;
  port: number;
  secure: boolean;
  /** 留空时用 email */
  user?: string;
  /** IMAP 应用密码 / 授权码 */
  password?: string;
  color?: string;
  /** 缺省 password；oauth-ms 时不需要 password，凭据由 OAuth 登录任务写入 */
  authType?: MailAuthType;
  /** oauth-ms 新建账号时：设备码登录成功后的任务 id（服务端据此取出 refresh token） */
  oauthJobId?: string;
  /** 网页登录密码：缺省或空串表示不改，null 表示清除 */
  webPassword?: string | null;
  /** 恢复码：缺省或空串表示不改，null 表示清除 */
  recoveryCodes?: string | null;
  /** 网页登录页地址 */
  webLoginUrl?: string;
  /** 网页登录用户名（明文），为空时默认使用邮箱地址。更新时缺省不改，空串或 null 清除。 */
  webUsername?: string | null;
  profile?: string | null;
  /** 关联的 2FA 条目 id；null 或空串表示清除 */
  otpItemId?: string | null;
  /** 辅助邮箱列表 */
  auxEmails?: string[];
  /** 恢复邮箱 */
  recoveryEmail?: string;
  /** 是否开启浏览器保持登录 */
  keepLogin?: boolean;
}

/** 接入指引的一步；带 url 时前端显示「打开」「复制」 */
export interface MailGuideStep {
  text: string;
  url?: string;
}

export interface MailPreset {
  id: 'gmail' | 'qq' | '163' | 'outlook' | 'icloud' | 'custom';
  name: string;
  host: string;
  port: number;
  secure: boolean;
  /** 匹配的邮箱后缀（不含 @），用于按邮箱自动选预设 */
  domains: string[];
  /** 提示说明，例如应用密码获取方式、已知限制 */
  note?: string;
  /** 获取应用密码 / 授权码的帮助链接 */
  helpUrl?: string;
  /** 网页登录页默认地址 */
  webLoginUrl?: string;
  /** 缺省 password */
  authType?: MailAuthType;
  /** 分步接入指引 */
  guide?: MailGuideStep[];
}

export interface MailAddress {
  name: string;
  address: string;
}

/** 列表项。id = `${accountId}:${uidValidity}:${uid}` */
export interface MailSummary {
  id: string;
  accountId: string;
  subject: string;
  from: MailAddress | null;
  /** 毫秒时间戳 */
  date: number;
  seen: boolean;
  flagged: boolean;
  size: number;
  hasAttachments: boolean;
  /** 正文开头一小段纯文本（同步时取，可能为空） */
  snippet?: string;
  /** 模型整理结果；还没整理时缺省 */
  ai?: MailAiInfo;
  /** 最近一次整理失败原因 */
  aiError?: string;
  /** 尚无整理结果时，本地规则提取的验证码 */
  localCodes?: MailCode[];
}

/** 模型给邮件的分类。promo / spam 默认隐藏，归入「已过滤」 */
export type MailCategory =
  | 'important'
  | 'code'
  | 'bill'
  | 'subscription'
  | 'social'
  | 'notification'
  | 'promo'
  | 'spam';

/** 左栏智能分类筛选：all = 全部（不含已过滤）；filtered = promo + spam */
export type MailCategoryFilter = 'all' | 'important' | 'code' | 'bill' | 'subscription' | 'filtered';

export interface MailCode {
  /** 验证码原文 */
  value: string;
  /** 用途说明，例如「GitHub 登录验证码」 */
  label?: string;
}

export interface MailFact {
  /** 例如「金额」「到期日」「订单号」 */
  label: string;
  value: string;
}

export interface MailAiInfo {
  category: MailCategory;
  /** 一句话摘要 */
  summary: string;
  /** 0-3，越大越重要 */
  importance: number;
  codes: MailCode[];
  facts: MailFact[];
}

export interface MailListError {
  accountId: string;
  message: string;
}

export interface MailSyncResponse {
  ok: true;
  /** 旧版即时应答不含结果 */
  results?: { accountId: string; added: number; error?: string }[];
}

export interface MailListResponse {
  items: MailSummary[];
  total: number;
  /** 各账号是否还能「加载更多」（已拉窗口小于邮箱总数且未到上限） */
  hasMore: boolean;
  /** 各账号收件箱未读数（来自 STATUS，取不到时缺省） */
  unread: Record<string, number>;
  errors: MailListError[];
  /** 左栏智能分类计数（来自本地缓存；all 不含已过滤） */
  counts?: Partial<Record<MailCategoryFilter, number>>;
  /** 各账号最近一次同步完成时间（毫秒） */
  syncedAt?: Record<string, number>;
  /** 本地已归档邮件数（供侧栏「已归档（N）」展示） */
  archivedCount?: number;
}

export interface MailAttachment {
  /** 下载序号：GET /api/mail/messages/:id/attachments/:index */
  index?: number;
  filename: string;
  size: number;
  contentType: string;
}

export interface MailMessage {
  id: string;
  accountId: string;
  subject: string;
  from: MailAddress | null;
  to: MailAddress[];
  cc: MailAddress[];
  date: number;
  seen: boolean;
  /** 已把 cid 内嵌图转成 data URI；没有 HTML 正文时为空串 */
  html: string;
  text: string;
  attachments: MailAttachment[];
  ai?: MailAiInfo;
  /** 最近一次整理失败原因 */
  aiError?: string;
  /** 尚无整理结果时，本地规则提取的验证码 */
  localCodes?: MailCode[];
}

export interface MailTestResult {
  ok: boolean;
  /** 失败时的错误原文 */
  message?: string;
}

// ───────────── 通知 ─────────────

export type MailNoticeKind = 'code' | 'bill' | 'subscription' | 'important';

/** 重要邮件通知（网页浮窗）。GET /api/mail/notices 返回最近 ≤10 条（过期验证码不返回） */
export interface MailNotice {
  id: string;
  /** 对应邮件 id，点击跳转 */
  messageId: string;
  accountId: string;
  kind: MailNoticeKind;
  /** 发件人显示名 */
  from: string;
  /** 一句话摘要（无 AI 时用主题） */
  title: string;
  /** 验证码（kind=code 时） */
  code?: string;
  createdAt: number;
  /** 验证码到期时间（收到后 15 分钟）；过期后前端置灰不可复制 */
  expiresAt?: number;
  read: boolean;
}

export const MAIL_NOTICE_LIMIT = 10;
export const MAIL_CODE_TTL_MS = 15 * 60_000;

// ───────────── 设置 ─────────────

/** 邮件模型整理允许使用的后端（不包含 remote；前端过滤和服务端校验共用） */
export const MAIL_AI_BACKENDS: readonly DelegateBackendId[] = [
  'claude',
  'codex',
  'agy',
  'codebuddy',
  'dsh',
  'pi',
  'kirocli',
];

/** 邮件模型整理路线（支持全部允许的委派后端与思考等级） */
export type MailAiRoute = Pick<SubagentRoute, 'backend' | 'group' | 'model' | 'effort'>;

/** 邮件模型整理配置。route null = 自动（claude → api → kiro 组，haiku，不开思考） */
export interface MailAiConfig {
  enabled: boolean;
  route: MailAiRoute | null;
}

/** 定期整理频率 */
export type MailDigestFrequency = 'off' | 'daily' | 'weekly';

/** 定期整理类型 */
export type MailDigestKind = 'daily' | 'weekly';

/** 邮件定期整理配置（按北京时间排期）。route null = 自动（Haiku，不开思考） */
export interface MailDigestConfig {
  frequency: MailDigestFrequency;
  /** 北京时间小时（0-23），默认 8 */
  hour: number;
  /** 分钟（0-59），默认 0 */
  minute: number;
  /** 每周几（0=周一 .. 6=周日），默认 0 */
  weekday: number;
  route: MailAiRoute | null;
}

export const MAIL_SYNC_CHOICES = [0, 1, 5, 15, 30] as const;

/**
 * 邮件设置（邮件面板 → 设置）。GET/POST /api/mail/settings。
 * 存在 state.json 的 mail 字段。
 */
export interface MailSettings {
  /** 后台同步间隔（分钟），0 = 关闭；默认 5 */
  syncMinutes: number;
  /** 默认加载远程图片（默认开） */
  remoteImages: boolean;
  ai: MailAiConfig;
  digest: MailDigestConfig;
  /** 微软 OAuth 自定义应用（工作 / 学校邮箱）；空 = 用 Cosyee 统一应用 */
  msClientId: string;
  /** 空 = consumers */
  msTenant: string;
}

/** 更新邮件设置的部分补丁（支持 ai / digest 嵌套局部更新） */
export type MailSettingsPatch = Partial<Omit<MailSettings, 'ai' | 'digest'>> & {
  ai?: Partial<MailAiConfig>;
  digest?: Partial<MailDigestConfig>;
};

export const DEFAULT_MAIL_SETTINGS: MailSettings = {
  syncMinutes: 5,
  remoteImages: true,
  ai: { enabled: true, route: null },
  digest: { frequency: 'off', hour: 8, minute: 0, weekday: 0, route: null },
  msClientId: '',
  msTenant: '',
};

// ───────────── 微软 OAuth 设备码登录 ─────────────

/** POST /api/mail/oauth/start { email, accountId? } 的返回 */
export interface MailOAuthStart {
  jobId: string;
  /** 让用户打开的验证网址（微软不支持 verification_uri_complete，网址和用户码分开显示） */
  verificationUri: string;
  userCode: string;
  /** 秒 */
  expiresIn: number;
}

/** GET /api/mail/oauth/:jobId */
export interface MailOAuthJob {
  status: 'pending' | 'done' | 'error';
  /** error 时的原因 */
  message?: string;
  /** 重新授权已有账号成功时返回该账号 */
  account?: MailAccount;
}

/** WS 推送：mail.synced 同步完成；mail.notify 新通知 */
export interface MailSyncedEvent {
  accountId: string;
  added: number;
}

// ───────────── 本地归档 & 批量操作 ─────────────

/** 本地归档墓碑快照条目（GET /api/mail/archived） */
export interface MailArchivedItem {
  id: string;
  accountId: string;
  uidValidity: string;
  uid: number;
  archivedAt: number;
  subject: string;
  from: MailAddress | null;
  date: number;
}

export interface MailArchivedListResponse {
  items: MailArchivedItem[];
  total: number;
}

export type MailBatchAction = 'archive' | 'seen' | 'unseen' | 'unarchive';

export interface MailBatchFilter {
  category?: MailCategoryFilter;
  accountId?: string;
  fromAddr?: string;
  /** 毫秒时间戳，匹配 date < before */
  before?: number;
  q?: string;
}

export interface MailBatchRequest {
  action: MailBatchAction;
  ids?: string[];
  filter?: MailBatchFilter;
  dryRun?: boolean;
}

export interface MailBatchResult {
  matched: number;
  done: number;
  errors: MailListError[];
}

// ───────────── 定期整理（Digest） ─────────────

export type MailDigestStatus = 'ready' | 'empty' | 'error';

export interface MailDigestHighlight {
  text: string;
  messageIds: string[];
}

export interface MailDigestGroupItem {
  messageId: string;
  line: string;
}

export interface MailDigestGroup {
  title: string;
  items: MailDigestGroupItem[];
}

export interface MailDigestStats {
  total: number;
  included: number;
  filtered: number;
  byCategory?: Partial<Record<MailCategory, number>>;
}

export interface MailDigestContent {
  overview: string;
  highlights: MailDigestHighlight[];
  groups: MailDigestGroup[];
  stats: MailDigestStats;
}

export interface MailDigestSummary {
  id: string;
  kind: MailDigestKind;
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  createdAt: number;
  status: MailDigestStatus;
  title: string;
  overview: string;
  model: string | null;
  error: string | null;
  messageCount: number;
}

export interface MailDigestEntry {
  ord: number;
  messageId: string;
  accountId: string;
  subject: string;
  from: MailAddress | null;
  date: number;
  category: MailCategory | null;
  importance: number;
  summary: string;
  /** 实时按 archived_messages 墓碑判断 */
  archived: boolean;
}

export interface MailDigestDetail extends MailDigestSummary {
  content: MailDigestContent | null;
  entries: MailDigestEntry[];
}

export interface MailDigestEvent {
  id: string;
  title: string;
  kind: MailDigestKind;
}

// ───────────── 自定义域名邮箱转发（Cloudflare Email Routing） ─────────────

/** Cloudflare Email Routing 已验证的目的邮箱 */
export interface MailRoutingDestination {
  email: string;
  verified: boolean;
}

/** 域名下的一个转发别名（对应一条 literal 规则，不含 catch-all） */
export interface MailRoutingAlias {
  id: string;
  prefix: string;
  address: string;
  to: string[];
  enabled: boolean;
  /** Cloudflare 规则名称，存标签，可空 */
  tag: string;
}

/** 一个 Cloudflare 域名及其转发配置 */
export interface MailRoutingDomain {
  zoneId: string;
  accountId: string;
  name: string;
  enabled: boolean;
  status: string;
  errors: string[];
  /** 本地设置的默认转发目标，用于新建别名预填 */
  defaultTo: string;
  destinations: MailRoutingDestination[];
  aliases: MailRoutingAlias[];
}

/** GET /api/mail/routing 的返回；永不包含 API Token */
export interface MailRoutingOverview {
  configured: boolean;
  tokenValid: boolean;
  error?: string;
  domains: MailRoutingDomain[];
}

export interface MailAliasInput {
  prefix: string;
  to: string;
  tag?: string;
}

export interface MailAliasPatch {
  enabled?: boolean;
  to?: string;
  tag?: string;
}
