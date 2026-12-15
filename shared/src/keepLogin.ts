// 内置浏览器登录态保持与自动续期（keep-login）的前后端共用类型。
// 服务端只存条目元数据与检测结果，绝不持久化 cookie 值或页面正文。

import type { SocialPlatform } from './protocol';

export type KeepLoginSource = 'mail' | 'manual' | 'social';

export type KeepLoginResult = 'ok' | 'logged_out' | 'risk' | 'error';

export interface KeepLoginCookieInfo {
  name: string;
  domain: string;
  expiresAt: number | null;
  httpOnly: boolean;
}

export interface KeepLoginLoginRequest { id: string }
export interface KeepLoginLoginResult { ok: boolean; step: string; message: string }

export interface KeepLoginCredentialCandidate {
  id: string;
  title: string;
  username?: string;
  hasPassword: boolean;
  hasOtp: boolean;
  kind: 'login' | 'otp' | 'mail';
}

export interface KeepLoginItem {
  /** 用户自定义显示名，同步不覆盖 */
  alias?: string;
  /** 按站点 + 浏览器身份独立的备注（仅列表接口返回，不污染其他站点或全局身份名） */
  profileNote?: string;
  account?: string;
  loginCookie?: string;
  vaultItemId?: string;
  otpItemId?: string;
  siteLabel?: string;
  detectedCookie?: string;
  cookies?: KeepLoginCookieInfo[];
  expiryKind?: 'cookie' | 'session';
  renewState?: 'extended' | 'unchanged';
  lastRefreshAt?: number;
  deferredSince?: number;
  id: string;
  /** 浏览器身份 id，默认 'default' */
  profile: string;
  /** 展示名称（邮箱地址或站点名） */
  name: string;
  /** 定期访问的目标地址（http/https） */
  url: string;
  /** 期望停留的主机名（支持子域匹配，如 mail.google.com） */
  expectHost: string;
  /** 额外的登录页主机名（落到这些 host 时判定为已掉线） */
  logoutHosts: string[];
  /** 检查间隔（小时），默认 24 */
  intervalHours: number;
  /** 是否启用定期检查 */
  enabled: boolean;
  /** 来源：mail = 邮箱账号自动同步，manual = 浏览器面板手动添加，social = 社交站点固定条目 */
  source: KeepLoginSource;
  /** source === 'mail' 时对应的邮箱账号 id */
  mailAccountId?: string;
  /** source === 'social' 时对应的社交站点（固定条目，不可删除） */
  platform?: SocialPlatform;
  /** 仅列表接口返回：社交站点当前是否已登录（null = 读不到） */
  socialLoggedIn?: boolean | null;
  /** 仅列表接口返回：社交站点冷却截止时间（ms），没在冷却 = null */
  cooldownUntil?: number | null;
  /** 最近一次完成检查的时间戳（ms）；因条件跳过时不更新 */
  lastCheckAt?: number;
  /** 最近一次有效检查的结果；error 不覆盖之前的 ok/logged_out */
  lastResult?: KeepLoginResult;
  /** 最近一次访问的最终 URL */
  finalUrl?: string;
  /** 最近一次访问的页面标题 */
  title?: string;
  /** 登录 cookie 到期时间（ms） */
  cookieExpiresAt?: number;
  /** 最近一次错误信息（超时、导航失败或风控原因） */
  error?: string;
  /** 同一次掉线已广播提醒的时间戳（ms），用于去重 */
  notifiedAt?: number;
  /** 风控退避截止时间戳（ms），未到不跑 */
  backoffUntil?: number;
  /** 下次计划检查时间戳（ms，含 0–2h 随机抖动） */
  nextDueAt?: number;
}

/** 新增或更新登录态保持条目的输入 */
export interface KeepLoginInput {
  /** 用户自定义显示名，同步不覆盖 */
  alias?: string;
  account?: string;
  loginCookie?: string;
  vaultItemId?: string;
  otpItemId?: string;
  id?: string;
  profile?: string;
  name?: string;
  url: string;
  expectHost?: string;
  logoutHosts?: string[];
  intervalHours?: number;
  enabled?: boolean;
  source?: KeepLoginSource;
  mailAccountId?: string;
}

/** 从邮箱账号列表同步 keep-login 条目时用到的最小字段集 */
export interface KeepLoginMailSyncAccount {
  id: string;
  email: string;
  webLoginUrl?: string;
  keepLogin?: boolean;
  profile?: string;
}

export interface KeepLoginGroup {
  id: string;
  name: string;
  sites: string[];
}
