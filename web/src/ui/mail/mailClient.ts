import type {
  KeepLoginItem,
  MailAccount,
  MailAccountInput,
  MailAliasInput,
  MailAliasPatch,
  MailRoutingAlias,
  MailRoutingOverview,
  MailArchivedListResponse,
  MailBatchRequest,
  MailBatchResult,
  MailCategoryFilter,
  MailDigestDetail,
  MailDigestKind,
  MailDigestSummary,
  MailFillField,
  MailListResponse,
  MailSyncResponse,
  MailMessage,
  MailOAuthJob,
  MailOAuthStart,
  MailPreset,
  MailRevealField,
  MailSettings,
  MailSettingsPatch,
  MailTestResult,
  ServerMsg,
} from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { openInPanel } from '../browser/links';

export interface MailListQuery {
  account?: string;
  category?: MailCategoryFilter;
  q?: string;
  offset?: number;
  limit?: number;
  refresh?: boolean;
  more?: boolean;
}

export interface MailClient {
  accounts(): Promise<MailAccount[]>;
  presets(): Promise<MailPreset[]>;
  add(input: MailAccountInput): Promise<MailAccount>;
  update(id: string, input: Partial<MailAccountInput>): Promise<MailAccount>;
  remove(id: string): Promise<unknown>;
  test(input: MailAccountInput & { id?: string }): Promise<MailTestResult>;
  list(o: MailListQuery): Promise<MailListResponse>;
  message(id: string): Promise<MailMessage>;
  setSeen(id: string, seen: boolean): Promise<unknown>;
  /** 清掉失败记录并重新投递模型整理；完成后服务端推 mail.synced */
  retriage(id: string): Promise<unknown>;
  sync(account?: string, signal?: AbortSignal): Promise<MailSyncResponse>;
  settings(): Promise<MailSettings>;
  saveSettings(patch: MailSettingsPatch): Promise<MailSettings>;
  batch(input: MailBatchRequest): Promise<MailBatchResult>;
  archivedList(o?: { account?: string; limit?: number; offset?: number }): Promise<MailArchivedListResponse>;
  digests(o?: { limit?: number; offset?: number }): Promise<MailDigestSummary[]>;
  digest(id: string): Promise<MailDigestDetail>;
  digestRun(kind?: MailDigestKind): Promise<MailDigestDetail>;
  oauthStart(input: { email: string; accountId?: string }): Promise<MailOAuthStart>;
  oauthJob(jobId: string): Promise<MailOAuthJob>;
  attachment(id: string, index: number, download?: boolean, signal?: AbortSignal): Promise<Blob>;
  /** 查看加密凭据（按需调用，不预取） */
  reveal(id: string, field: MailRevealField): Promise<{ value: string }>;
  /** 填入内置浏览器当前焦点输入框 */
  fill(id: string, field: MailFillField, profile?: string): Promise<{ ok: true; host: string }>;
  /** 读取关联 2FA 条目当前动态码 */
  twoFaCode(id: string): Promise<{ code: string; remaining: number; period: number }>;
  /** 列出可关联的 2FA 条目（仅元数据） */
  twoFaEntries(): Promise<Array<{ id: string; issuer: string; account: string }>>;
  /** 读取保持登录条目列表 */
  keepLoginList(profile?: string): Promise<{ items: KeepLoginItem[] }>;
  /** 在内置浏览器中打开登录页 */
  openLoginPage(url: string, profile?: string): Promise<void>;
  /** 订阅服务端推送（mail.synced / browser.login.changed 等）；返回取消函数 */
  subscribe(l: (m: ServerMsg) => void): () => void;
  /** 自定义域名邮箱转发（Cloudflare Email Routing） */
  routingOverview(): Promise<MailRoutingOverview>;
  routingSaveToken(token: string): Promise<MailRoutingOverview>;
  routingClearToken(): Promise<{ ok: true }>;
  routingSetDomainDefault(zoneId: string, email: string): Promise<{ ok: true }>;
  routingCreateAlias(zoneId: string, input: MailAliasInput): Promise<MailRoutingAlias>;
  routingUpdateAlias(zoneId: string, ruleId: string, patch: MailAliasPatch): Promise<MailRoutingAlias>;
  routingDeleteAlias(zoneId: string, ruleId: string): Promise<{ ok: true }>;
}

export const defaultClient: MailClient = {
  accounts: () => api.mailAccounts(),
  presets: () => api.mailPresets(),
  add: (i) => api.mailAddAccount(i),
  update: (id, i) => api.mailUpdateAccount(id, i),
  remove: (id) => api.mailRemoveAccount(id),
  test: (i) => api.mailTestAccount(i),
  list: (o) => api.mailList(o),
  message: (id) => api.mailMessage(id),
  setSeen: (id, seen) => api.mailSetSeen(id, seen),
  retriage: (id) => api.mailRetriage(id),
  sync: (account, signal) => api.mailSync(account, signal),
  settings: () => api.mailSettings(),
  saveSettings: (p) => api.mailSaveSettings(p),
  batch: (i) => api.mailBatch(i),
  archivedList: (o) => api.mailArchivedList(o),
  digests: (o) => api.mailDigests(o),
  digest: (id) => api.mailDigest(id),
  digestRun: (kind) => api.mailDigestRun(kind),
  oauthStart: (i) => api.mailOAuthStart(i),
  oauthJob: (id) => api.mailOAuthJob(id),
  attachment: api.mailAttachment,
  reveal: (id, field) => api.mailReveal(id, field),
  fill: (id, field, profile) => api.mailFill(id, field, profile),
  twoFaCode: (id) => api.twoFaCode(id),
  twoFaEntries: () =>
    api.twoFaData().then((d) => d.entries.map((e) => ({ id: e.id, issuer: e.issuer, account: e.account }))),
  keepLoginList: (profile) => api.keepLoginList(profile),
  openLoginPage: async (url, profile) => {
    if (!openInPanel(url, profile)) await api.browserOpen(profile || 'default', url);
  },
  subscribe: (l) => socket.on(l),
  routingOverview: () => api.mailRoutingOverview(),
  routingSaveToken: (token) => api.mailRoutingSaveToken(token),
  routingClearToken: () => api.mailRoutingClearToken(),
  routingSetDomainDefault: (zoneId, email) => api.mailRoutingSetDomainDefault(zoneId, email),
  routingCreateAlias: (zoneId, input) => api.mailRoutingCreateAlias(zoneId, input),
  routingUpdateAlias: (zoneId, ruleId, patch) => api.mailRoutingUpdateAlias(zoneId, ruleId, patch),
  routingDeleteAlias: (zoneId, ruleId) => api.mailRoutingDeleteAlias(zoneId, ruleId),
};
export type View = 'inbox' | 'digests' | 'archived' | 'accounts' | 'settings';
