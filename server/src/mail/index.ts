// 邮件聚合模块入口导出
export { MailService, MAIL_CACHE_TTL_MS, MAIL_DEFAULT_WINDOW, MAIL_MAX_WINDOW, MAIL_WINDOW_STEP, type MailServiceOptions } from './service.js';
export { MailStore, MAIL_COLOR_PALETTE, type MailAccountStore } from './store.js';
export { VAULT_CAT_MAIL_ACCOUNT, VaultMailStore } from './vaultStore.js';
export {
  ImapPool,
  MAIL_PRESETS,
  decodeMessageId,
  encodeMessageId,
  formatImapError,
  hasAttachments,
  inlineCidImages,
  resolveMailProxy,
  type ImapPoolOptions,
} from './imap.js';
export { decryptString, encryptString, decodeKey, encodeKey, generateKey, GCM_TAG_BYTES, IV_BYTES, KEY_BYTES } from './crypto.js';
export { ensureMailPlugin, mailCliSource, mailSkillMarkdown, mailWrapperScript, MAIL_FULL_SKILL, MAIL_SKILL_NAME, type MailPluginOptions } from './skill.js';
export type {
  EncryptedSecret,
  ImapClientFactory,
  ImapClientLike,
  MailAccount,
  MailAccountInput,
  MailAccountTestInput,
  MailAddress,
  MailAttachment,
  MailListError,
  MailListQuery,
  MailListResponse,
  MailMessage,
  MailPreset,
  MailProxy,
  MailSummary,
  MailTestResult,
  ParsedMailId,
  ResolvedMailAccount,
  StoredMailAccount,
} from './types.js';
