// 邮件聚合模块（mail）前后端共用的接口类型。
// 多个 IMAP 账号（应用密码 / 授权码，或 Outlook 的 OAuth2 设备码登录）聚合只读阅读；
// 凭据只在服务端加密落盘，接口永不返回密码 / token。
// 后台定时增量同步到本地 SQLite 缓存，并由配置的模型整理（分类 / 摘要 / 验证码等），重要邮件推送浮窗通知。
import type { DelegateBackendId, SubagentRoute } from './protocol.ts';

/** 代理：auto = 环境变量 / 系统代理；none = 直连；其他为自定义 http:// 或 socks5:// 地址 */
export type MailProxy = 'auto' | 'none' | string;

/** 认证方式：password = 应用密码 / 授权码；oauth-ms = 微软 OAuth2（XOAUTH2，设备码登录） */
export type MailAuthType = 'password' | 'oauth-ms';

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
  proxy: MailProxy;
  mailbox: string;
  createdAt: number;
  /** 缺省按 password 处理（旧数据） */
  authType?: MailAuthType;
  /** OAuth 账号的 refresh token 失效，需要重新登录 */
  needsReauth?: boolean;
}

/** 新增 / 测试账号的输入；更新时 password 留空表示不改 */
export interface MailAccountInput {
  label?: string;
  email: string;
  host: string;
  port: number;
  secure: boolean;
  /** 留空时用 email */
  user?: string;
  password?: string;
  color?: string;
  proxy?: MailProxy;
  /** 缺省 password；oauth-ms 时不需要 password，凭据由 OAuth 登录任务写入 */
  authType?: MailAuthType;
  /** oauth-ms 新建账号时：设备码登录成功后的任务 id（服务端据此取出 refresh token） */
  oauthJobId?: string;
}

/** 接入指引的一步；带 url 时前端显示「打开」「复制」 */
export interface MailGuideStep {
  text: string;
  url?: string;
}

export interface MailPreset {
  id: 'gmail' | 'qq' | '163' | 'outlook' | 'custom';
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
  /** 微软 OAuth 自定义应用（工作 / 学校邮箱）；空 = 用 Cosyee 统一应用 */
  msClientId: string;
  /** 空 = consumers */
  msTenant: string;
}

export const DEFAULT_MAIL_SETTINGS: MailSettings = {
  syncMinutes: 5,
  remoteImages: true,
  ai: { enabled: true, route: null },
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
