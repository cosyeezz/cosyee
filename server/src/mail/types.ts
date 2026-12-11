// 邮件聚合模块内部类型与公共类型再导出
import type { ImapFlowOptions } from 'imapflow';
import type {
  MailAccount,
  MailAccountInput,
  MailAddress,
  MailAiConfig,
  MailAiInfo,
  MailAiRoute,
  MailArchivedItem,
  MailArchivedListResponse,
  MailAttachment,
  MailAuthType,
  MailBatchAction,
  MailBatchFilter,
  MailBatchRequest,
  MailBatchResult,
  MailCategory,
  MailCategoryFilter,
  MailCode,
  MailDigestConfig,
  MailDigestContent,
  MailDigestDetail,
  MailDigestEntry,
  MailDigestEvent,
  MailDigestFrequency,
  MailDigestGroup,
  MailDigestGroupItem,
  MailDigestHighlight,
  MailDigestKind,
  MailDigestStats,
  MailDigestStatus,
  MailDigestSummary,
  MailFact,
  MailFillField,
  MailGuideStep,
  MailListError,
  MailListResponse,
  MailMessage,
  MailNotice,
  MailNoticeKind,
  MailOAuthJob,
  MailOAuthStart,
  MailPreset,
  MailProxy,
  MailRevealField,
  MailSettings,
  MailSettingsPatch,
  MailSummary,
  MailTestResult,
} from '@cosyee/shared';

export type {
  MailAccount,
  MailAccountInput,
  MailAddress,
  MailAiConfig,
  MailAiInfo,
  MailAiRoute,
  MailArchivedItem,
  MailArchivedListResponse,
  MailAttachment,
  MailAuthType,
  MailBatchAction,
  MailBatchFilter,
  MailBatchRequest,
  MailBatchResult,
  MailCategory,
  MailCategoryFilter,
  MailCode,
  MailDigestConfig,
  MailDigestContent,
  MailDigestDetail,
  MailDigestEntry,
  MailDigestEvent,
  MailDigestFrequency,
  MailDigestGroup,
  MailDigestGroupItem,
  MailDigestHighlight,
  MailDigestKind,
  MailDigestStats,
  MailDigestStatus,
  MailDigestSummary,
  MailFact,
  MailFillField,
  MailGuideStep,
  MailListError,
  MailListResponse,
  MailMessage,
  MailNotice,
  MailNoticeKind,
  MailOAuthJob,
  MailOAuthStart,
  MailPreset,
  MailProxy,
  MailRevealField,
  MailSettings,
  MailSettingsPatch,
  MailSummary,
  MailTestResult,
};

/** AES-256-GCM 加密后的密码密文（各字段均为标准 Base64） */
export interface EncryptedSecret {
  iv: string;
  tag: string;
  data: string;
}

/** 落盘的邮箱账号记录（密码 / refresh token / 网页凭据仅以密文存放） */
export interface StoredMailAccount extends MailAccount {
  secret?: EncryptedSecret;
  refreshTokenSecret?: EncryptedSecret;
  /** 加密后的 JSON：{ password?, recoveryCodes? } */
  webSecret?: EncryptedSecret;
}

/** 运行时已解密凭据的账号对象（仅在服务端内存使用，永不对外返回） */
export interface ResolvedMailAccount extends MailAccount {
  password: string;
  refreshToken?: string;
}

/** 附件下载结果 */
export interface MailAttachmentDownload {
  filename: string;
  contentType: string;
  content: Buffer;
}

/** 解析后的邮件 id：`${accountId}:${uidValidity}:${uid}` */
export interface ParsedMailId {
  accountId: string;
  uidValidity: string;
  uid: number;
}

/** 列表查询参数 */
export interface MailListQuery {
  account?: string;
  category?: MailCategoryFilter;
  q?: string;
  offset?: number;
  limit?: number;
  before?: number;
  refresh?: boolean;
  more?: boolean;
}

/** 测试账号连接的输入：带 id 且 password 留空时，复用已存密码 */
export interface MailAccountTestInput extends MailAccountInput {
  id?: string;
}

/** ImapFlow 最小客户端接口（便于单测注入假实现） */
export interface ImapClientLike {
  usable: boolean;
  capabilities?: Map<string, boolean | number>;
  mailbox: { exists?: number; uidValidity?: bigint | number; uidNext?: number; highestModseq?: bigint | number | string } | false;
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  getMailboxLock(path: string, options?: { readOnly?: boolean }): Promise<{ release(): void }>;
  status(
    path: string,
    query: { messages?: boolean; unseen?: boolean; uidValidity?: boolean; uidNext?: boolean; highestModseq?: boolean },
  ): Promise<{ messages?: number; unseen?: number; uidValidity?: bigint | number; uidNext?: number; highestModseq?: bigint | number }>;
  fetch(range: string | number[], query: Record<string, unknown>, options?: { uid?: boolean; changedSince?: bigint }): AsyncIterable<any>;
  fetchOne(seq: string | number, query: Record<string, unknown>, options?: { uid?: boolean }): Promise<any>;
  search(query: Record<string, unknown>, options?: { uid?: boolean }): Promise<number[] | false>;
  messageFlagsAdd(range: string | number | number[], flags: string[], options?: { uid?: boolean }): Promise<boolean>;
  messageFlagsRemove(range: string | number | number[], flags: string[], options?: { uid?: boolean }): Promise<boolean>;
  on?(event: string, listener: (...args: any[]) => void): any;
}

export type ImapClientFactory = (opts: ImapFlowOptions) => ImapClientLike;
