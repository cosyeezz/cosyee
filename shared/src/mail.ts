// 邮件聚合模块（mail）前后端共用的接口类型。
// 多个 IMAP 账号（应用密码 / 授权码）聚合只读阅读；凭据只在服务端加密落盘，接口永不返回密码。

/** 代理：auto = 环境变量 / 系统代理；none = 直连；其他为自定义 http:// 或 socks5:// 地址 */
export type MailProxy = 'auto' | 'none' | string;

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
}

export interface MailAttachment {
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
}

export interface MailTestResult {
  ok: boolean;
  /** 失败时的错误原文 */
  message?: string;
}
