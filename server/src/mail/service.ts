// 邮件聚合核心服务：账号管理、本地 SQLite 缓存与分页、后台增量同步、AI 整理与通知、正文解析与已读标记
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MAIL_SETTINGS } from '@cosyee/shared';
import { simpleParser, type AddressObject } from 'mailparser';
import type { ClaudeTranslateDeps } from '../translate/claudeRunner.js';
import { formatHlc, type VaultService } from '../vault/index.js';
import { isDeepStrictEqual } from 'node:util';
import { copyMailSettings, HttpError, sanitizeMailSettings } from '../workspaces.js';
import { MailAi, type MailAiOptions } from './ai.js';
import { MailCache, matchesCategory } from './cache.js';
import { MailDigest } from './digest.js';
import {
  ImapPool,
  MAIL_PRESETS,
  decodeMessageId,
  encodeMessageId,
  formatImapError,
  hasAttachments,
  inlineCidImages,
  toMailAddress,
  type ImapPoolOptions,
} from './imap.js';
import { MsOAuthManager } from './oauth.js';
import { MailStore, type MailAccountStore } from './store.js';
import { MailSync, type MailSyncResult } from './sync.js';
import { VAULT_TYPE_MAIL, VaultMailStore } from './vaultStore.js';
import type {
  ImapClientLike,
  MailAccount,
  MailAccountInput,
  MailAccountTestInput,
  MailAddress,
  MailArchivedListResponse,
  MailAttachment,
  MailAttachmentDownload,
  MailBatchRequest,
  MailBatchResult,
  MailDigestDetail,
  MailDigestEvent,
  MailDigestKind,
  MailDigestSummary,
  MailListError,
  MailListQuery,
  MailListResponse,
  MailMessage,
  MailNotice,
  MailOAuthJob,
  MailOAuthStart,
  MailPreset,
  MailRevealField,
  MailSettings,
  MailSettingsPatch,
  MailSummary,
  MailTestResult,
  ResolvedMailAccount,
} from './types.js';

export const MAIL_CACHE_TTL_MS = 60_000;
export const MAIL_DEFAULT_WINDOW = 50;
export const MAIL_WINDOW_STEP = 50;
export const MAIL_MAX_WINDOW = 500;
const MAIL_SEARCH_LIMIT = 50;

interface AccountCache {
  fetchedAt: number;
  window: number;
  totalExists: number;
  uidValidity: string;
  unseen?: number;
  items: MailSummary[];
}

export interface MailServiceOptions extends ImapPoolOptions {
  dataDir: string;
  now?: () => number;
  /** 可选通用加密存储 VaultService；启用后自动迁移并切换至 vault 后端 */
  vault?: VaultService;
  /** 可选微软 OAuth 自定义 clientId / tenant 覆盖（从邮件设置读取） */
  getMsOverride?: () => { clientId?: string; tenant?: string } | null | undefined;
  /** 可选自定义 fetch（测试注入） */
  fetchFn?: typeof globalThis.fetch;
  /** 可选设备码轮询等待函数（测试注入） */
  oauthPollDelayMs?: (intervalSec: number) => number;
  /** 可选外部注入 SQLite 缓存（传 null 强制退回内存缓存） */
  cache?: MailCache | null;
  /** 可选外部注入后台同步器 */
  sync?: MailSync | null;
  /** 可选外部注入 AI 整理器 */
  ai?: MailAi | null;
  /** 可选外部注入定期整理器 */
  digest?: MailDigest | null;
  /** 模型整理依赖（未显式传 ai 时用于自动构造 MailAi） */
  aiDeps?: ClaudeTranslateDeps;
  aiFactory?: MailAiOptions['factory'];
  aiQuota?: MailAiOptions['quota'];
  aiAccountKind?: MailAiOptions['accountKind'];
  /** 读写全局设置（state.json 的 mail 字段） */
  getSettings?: () => MailSettings;
  setSettings?: (patch: MailSettingsPatch) => MailSettings;
  /** 账号同步完成回调（用于 WS 广播 mail.synced） */
  onSynced?: (accountId: string, added: number) => void;
  /** 新通知回调（用于 WS 广播 mail.notify） */
  onNotice?: (notice: MailNotice) => void;
  /** 通知列表变更回调（用于 WS 广播 mail.notices） */
  onNoticesChanged?: () => void;
  /** 定期整理生成回调（用于 WS 广播 mail.digest） */
  onDigest?: (digest: MailDigestEvent) => void;
  /** 禁用持久化 SQLite 缓存（退回纯内存行为） */
  disableCache?: boolean;
}

function parseAddressList(obj: AddressObject | AddressObject[] | undefined): MailAddress[] {
  if (!obj) return [];
  const list = Array.isArray(obj) ? obj : [obj];
  const out: MailAddress[] = [];
  for (const item of list) {
    if (!Array.isArray(item.value)) continue;
    for (const v of item.value) {
      const addr = toMailAddress(v);
      if (addr) out.push(addr);
    }
  }
  return out;
}

function toTimestamp(d: unknown): number {
  if (d instanceof Date) {
    const t = d.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof d === 'string' || typeof d === 'number') {
    const t = new Date(d).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

function triageFields(msg?: MailSummary | null) {
  return {
    ...(msg?.ai ? { ai: msg.ai } : {}),
    ...(msg?.aiError ? { aiError: msg.aiError } : {}),
    ...(msg?.localCodes ? { localCodes: msg.localCodes } : {}),
  };
}

// 与缓存搜索的 SQLite LIKE 保持一致，只有 ASCII 字母忽略大小写。
function foldSearchText(text: string): string {
  return text.replace(/[A-Z]/g, c => c.toLowerCase());
}

function buildSummary(accountId: string, uidValidity: string, msg: any): MailSummary {
  const flags: Set<string> = msg.flags instanceof Set ? msg.flags : new Set(Array.isArray(msg.flags) ? msg.flags : []);
  const env = msg.envelope ?? {};
  const fromArr = Array.isArray(env.from) ? env.from : [];
  const date = toTimestamp(env.date) || toTimestamp(msg.internalDate);
  return {
    id: encodeMessageId(accountId, uidValidity, Number(msg.uid)),
    accountId,
    subject: typeof env.subject === 'string' ? env.subject : '',
    from: toMailAddress(fromArr[0]),
    date,
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    size: typeof msg.size === 'number' ? msg.size : 0,
    hasAttachments: hasAttachments(msg.bodyStructure),
  };
}

function isGmailAccount(account: ResolvedMailAccount, client: ImapClientLike): boolean {
  if (account.host.trim().toLowerCase() === 'imap.gmail.com') return true;
  return Boolean(client.capabilities?.has('X-GM-EXT-1'));
}

export class MailService {
  static notifyEvent(notice: MailNotice, locked: boolean) {
    return locked ? { t: 'mail.notify', count: 1 } as const : { t: 'mail.notify', notice } as const;
  }

  private readonly dataDir: string;
  private readonly legacyStore: MailStore;
  private _store: MailAccountStore;
  private readonly vault: VaultService | null;
  private readonly pool: ImapPool;
  private readonly oauth: MsOAuthManager;
  private readonly now: () => number;
  private readonly caches = new Map<string, AccountCache>();
  private readonly opts: MailServiceOptions;
  private _cache: MailCache | null = null;
  private _sync: MailSync | null = null;
  private _ai: MailAi | null = null;
  private _digest: MailDigest | null = null;
  private localSettings: MailSettings = copyMailSettings(DEFAULT_MAIL_SETTINGS);
  private unsubVaultEnabled: (() => void) | null = null;
  private unsubVaultChange: (() => void) | null = null;
  private migrationPromise: Promise<void> | null = null;

  constructor(opts: MailServiceOptions) {
    this.opts = opts;
    this.dataDir = opts.dataDir;
    this.legacyStore = new MailStore(opts.dataDir);
    this._store = this.legacyStore;
    this.vault = opts.vault ?? null;
    this.now = opts.now ?? (() => Date.now());
    this.oauth = new MsOAuthManager({
      getMsOverride:
        opts.getMsOverride ??
        (() => {
          const s = this.getSettings();
          return { clientId: s.msClientId, tenant: s.msTenant };
        }),
      fetchFn: opts.fetchFn,
      now: this.now,
      pollDelayMs: opts.oauthPollDelayMs,
      onRefreshTokenRotated: async (accountId, refreshToken) => {
        await this.store.setRefreshToken(accountId, refreshToken);
      },
      onNeedsReauth: async (accountId) => {
        await this.store.setNeedsReauth(accountId, true);
      },
    });
    this.pool = new ImapPool({
      factory: opts.factory,
      idleTimeoutMs: opts.idleTimeoutMs,
      resolveAccessToken: (acc) => this.oauth.getAccessToken(acc),
      now: this.now,
    });

    this.initCacheAndWorkers();

    if (this.vault) {
      this.unsubVaultEnabled = this.vault.onEnabled(() => this.onVaultEnabled());
      this.unsubVaultChange = this.vault.onChange((kind, ids, origin) => {
        if (kind !== 'item' || origin !== 'remote') return;
        for (const id of ids) {
          this.caches.delete(id);
          if (this._cache && !this._cache.isClosed) {
            try {
              this._cache.clearAccount(id);
            } catch { /* ignore */ }
          }
          void this.pool.closeAccount(id).catch(() => {});
        }
      });
    }
  }

  private initCacheAndWorkers(): void {
    if (this.opts.disableCache || this.opts.cache === null) {
      this._cache = null;
      this._ai = this.opts.ai ?? null;
      this._sync = this.opts.sync ?? null;
      this._digest = this.opts.digest ?? null;
      return;
    }

    if (this.opts.cache) {
      this._cache = this.opts.cache;
    } else {
      try {
        this._cache = new MailCache(path.join(this.dataDir, 'cache.db'));
      } catch (err) {
        console.warn('[mail] 打开本地缓存数据库失败，退回内存模式：', err instanceof Error ? err.message : String(err));
        this._cache = null;
      }
    }

    if (this.opts.ai !== undefined) {
      this._ai = this.opts.ai;
    } else if (this._cache && (this.opts.aiDeps || this.opts.aiFactory)) {
      this._ai = new MailAi({
        cache: this._cache,
        getConfig: () => this.getSettings().ai,
        claudeDeps: this.opts.aiDeps,
        factory: this.opts.aiFactory,
        quota: this.opts.aiQuota,
        accountKind: this.opts.aiAccountKind,
        onProcessed: (accountId) => this.opts.onSynced?.(accountId, 0),
        onNotice: this.opts.onNotice,
        now: this.now,
      });
    } else {
      this._ai = null;
    }

    if (this.opts.sync !== undefined) {
      this._sync = this.opts.sync;
    } else if (this._cache) {
      this._sync = new MailSync({
        cache: this._cache,
        pool: this.pool,
        getAccounts: () => this.store.listResolved(),
        getSettings: () => this.getSettings(),
        ai: this._ai,
        onSynced: this.opts.onSynced,
        now: this.now,
      });
    } else {
      this._sync = null;
    }

    if (this.opts.digest !== undefined) {
      this._digest = this.opts.digest;
    } else if (this._cache) {
      this._digest = new MailDigest({
        cache: this._cache,
        ai: this._ai,
        getSettings: () => this.getSettings(),
        onDigest: this.opts.onDigest,
        now: this.now,
      });
    } else {
      this._digest = null;
    }
  }

  /** 若 cache 曾被 stop() 关闭，按需重新打开（保证测试或重启后不崩） */
  private ensureCache(): MailCache | null {
    if (this.opts.disableCache || this.opts.cache === null) return null;
    if (this._cache && !this._cache.isClosed) return this._cache;
    if (this.opts.cache) return null;
    this.initCacheAndWorkers();
    return this._cache;
  }

  get cache(): MailCache | null {
    return this._cache && !this._cache.isClosed ? this._cache : null;
  }

  get sync(): MailSync | null {
    return this._sync;
  }

  get ai(): MailAi | null {
    return this._ai;
  }

  get digest(): MailDigest | null {
    return this._digest;
  }

  /** 启动后台增量同步与定期整理 */
  start(): void {
    this.ensureCache();
    this._sync?.start();
    this._digest?.start();
  }

  /** 读取邮件设置 */
  getSettings(): MailSettings {
    if (this.opts.getSettings) return this.opts.getSettings();
    return copyMailSettings(this.localSettings);
  }

  /** 更新邮件设置并立即重新排期后台同步与定期整理 */
  updateSettings(patch: MailSettingsPatch): MailSettings {
    const previous = this.getSettings().ai;
    const next = this.opts.setSettings
      ? this.opts.setSettings(patch)
      : (this.localSettings = sanitizeMailSettings(
          {
            ...this.localSettings,
            ...patch,
            ...(patch.ai ? { ai: { ...this.localSettings.ai, ...patch.ai } } : {}),
            ...(patch.digest ? { digest: { ...this.localSettings.digest, ...patch.digest } } : {}),
          },
          this.localSettings,
        ));
    if (!isDeepStrictEqual(previous, next.ai)) {
      const ids = this.ensureCache()?.resetRecentAiFailures(this.now());
      if (next.ai.enabled && ids?.length) this._ai?.enqueue(ids);
    }
    this._sync?.reschedule();
    this._digest?.reschedule();
    return next;
  }

  retriage(id: string): void {
    const parsed = decodeMessageId(id);
    if (!parsed) throw new HttpError(400, '邮件 id 格式无效');
    const cache = this.ensureCache();
    if (!cache || !this._ai) throw new HttpError(503, '邮件整理不可用');
    if (!this.getSettings().ai.enabled) throw new HttpError(409, '请先开启邮件整理');
    if (cache.isArchived(id)) throw new HttpError(410, '已归档');
    if (!this.store.getResolved(parsed.accountId) || !cache.getMessage(id)) throw new HttpError(404, '未找到邮件');
    cache.resetAi(id);
    this._ai.enqueue([id]);
  }

  /** 立即触发同步（指定 accountId 或全部账号），等待完成 */
  async syncNow(accountId?: string): Promise<void> {
    await this.syncWithResults(accountId);
  }

  async syncWithResults(accountId?: string): Promise<MailSyncResult[]> {
    this.ensureCache();
    const sync = this._sync;
    if (!sync) throw new HttpError(503, '邮件同步不可用');
    const results = await sync.syncNow(accountId);
    if (sync !== this._sync) throw new HttpError(409, '邮件同步已中断');
    if (accountId && !results.length) throw new HttpError(404, '未找到邮箱账号');
    return results;
  }

  /** 获取最近 ≤10 条未过期的通知 */
  listNotices(): MailNotice[] {
    const cache = this.ensureCache();
    if (!cache) return [];
    return cache.listNotices(this.now());
  }

  /** 标记通知已读（不传 ids 表示全部已读），并触发广播回调 */
  markNoticesRead(ids?: string[]): void {
    const cache = this.ensureCache();
    if (!cache) return;
    cache.markNoticesRead(ids);
    this.opts.onNoticesChanged?.();
  }

  get store(): MailAccountStore {
    return this._store;
  }

  /** vault 首次进入 enabled 时的迁移与切换（幂等、串行防重入） */
  private onVaultEnabled(): Promise<void> {
    if (!this.vault || !this.vault.isEnabled()) return Promise.resolve();
    if (this._store instanceof VaultMailStore) return Promise.resolve();
    if (this.migrationPromise) return this.migrationPromise;
    this.migrationPromise = this.migrateAndSwitchToVault().finally(() => {
      this.migrationPromise = null;
    });
    return this.migrationPromise;
  }

  private async migrateAndSwitchToVault(): Promise<void> {
    const vault = this.vault;
    if (!vault || !vault.isEnabled()) return;

    if (!vault.getMeta('migrated_mail')) {
      const accountsFile = path.join(this.dataDir, 'accounts.json');
      const backupFile = `${accountsFile}.pre-vault`;
      if (fs.existsSync(accountsFile) && !fs.existsSync(backupFile)) {
        try {
          fs.copyFileSync(accountsFile, backupFile);
        } catch {
          // 备份失败不阻塞切换
        }
      }

      let legacyAccounts: ResolvedMailAccount[] = [];
      try {
        legacyAccounts = this.legacyStore.listResolved();
      } catch {
        legacyAccounts = [];
      }

      const existingAll = vault.listItems({ type: VAULT_TYPE_MAIL, includeDeleted: true });
      const existingIds = new Set(existingAll.map((r) => r.id));
      const existingEmails = new Set<string>();
      for (const r of existingAll) {
        if (r.del) continue;
        const em = typeof r.params['mail.address'] === 'string' ? r.params['mail.address'].trim().toLowerCase() : '';
        if (em) existingEmails.add(em);
      }

      for (const acc of legacyAccounts) {
        if (existingIds.has(acc.id)) continue;
        const normEmail = acc.email.trim().toLowerCase();
        if (normEmail && existingEmails.has(normEmail)) continue;
        if (normEmail) existingEmails.add(normEmail);
        const ts = Number.isFinite(acc.createdAt) && acc.createdAt > 0 ? acc.createdAt : this.now();
        const secrets: Record<string, string> = {};
        if (acc.password) secrets['mail.password'] = acc.password;
        if (acc.refreshToken) secrets['mail.refreshToken'] = acc.refreshToken;
        const webPassword = await this.legacyStore.revealField(acc.id, 'webPassword');
        if (webPassword) secrets['mail.webPassword'] = webPassword;
        const recoveryCodes = await this.legacyStore.revealField(acc.id, 'recoveryCodes');
        if (recoveryCodes) secrets['mail.recoveryCodes'] = recoveryCodes;

        const p: Record<string, unknown> = {
          'mail.address': acc.email,
          'mail.host': acc.host,
          'mail.port': acc.port,
          'mail.secure': acc.secure,
          'mail.user': acc.user,
          'mail.mailbox': acc.mailbox,
          'mail.authType': acc.authType === 'oauth-ms' ? 'oauth-ms' : 'password',
          'mail.needsReauth': Boolean(acc.needsReauth),
        };
        if (acc.webLoginUrl) p['mail.webLoginUrl'] = acc.webLoginUrl;
        if (acc.webUsername) p['mail.webUsername'] = acc.webUsername;
        if (acc.profile?.trim()) p['mail.profile'] = acc.profile.trim();
        if (acc.otpItemId) p['mail.otpItemId'] = acc.otpItemId;
        if (acc.auxEmails && acc.auxEmails.length > 0) p['mail.auxEmails'] = JSON.stringify(acc.auxEmails);
        if (acc.recoveryEmail) p['mail.recoveryEmail'] = acc.recoveryEmail;
        if (acc.keepLogin !== undefined) p['mail.keepLogin'] = Boolean(acc.keepLogin);

        vault.putItem(
          acc.id,
          {
            f: { title: acc.label || acc.email },
            t: { [VAULT_TYPE_MAIL]: 1 },
            p,
            u: {
              color: acc.color,
              createdAt: acc.createdAt,
            },
          },
          {
            ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
            hlcOverride: formatHlc(ts, 0, 'legacy'),
          },
        );
      }

      vault.dedupeLocalItems();
      vault.setMeta('migrated_mail', new Date(this.now()).toISOString());
    }

    this._store = new VaultMailStore(vault);
  }

  /** 常见邮箱预设列表 */
  listPresets(): MailPreset[] {
    return MAIL_PRESETS.map((p) => ({
      ...p,
      domains: [...p.domains],
      ...(p.guide ? { guide: p.guide.map((s) => ({ ...s })) } : {}),
    }));
  }

  /** 对外账号列表（不含密码） */
  listAccounts(): MailAccount[] {
    return this.store.list();
  }

  /** 读取单个对外账号（不含密码） */
  getAccount(id: string): MailAccount | null {
    return this.store.get(id);
  }

  /** 解密读取单个账号的网页凭据字段（仅 session-only 接口调用） */
  async revealAccountField(id: string, field: MailRevealField): Promise<string | null> {
    if (field !== 'webPassword' && field !== 'recoveryCodes') {
      throw new HttpError(400, '不支持的凭据字段');
    }
    const acc = this.store.get(id);
    if (!acc) throw new HttpError(404, '未找到该邮箱账号');
    return this.store.revealField(id, field);
  }

  /** 测试连接（不保存；带 id 且 password 留空时使用已存密码） */
  async testAccount(input: MailAccountTestInput): Promise<MailTestResult> {
    let existing: ResolvedMailAccount | null = null;
    if (typeof input.id === 'string' && input.id.trim()) {
      existing = this.store.getResolved(input.id.trim());
      if (!existing) throw new HttpError(404, '未找到该邮箱账号');
    }

    const authType = input.authType ?? existing?.authType ?? 'password';
    const email = (input.email ?? existing?.email ?? '').trim();
    const host = (input.host ?? existing?.host ?? '').trim();
    const port = input.port !== undefined ? Number(input.port) : (existing?.port ?? 993);
    const secure = input.secure !== undefined ? Boolean(input.secure) : (existing?.secure ?? true);
    const user = (input.user?.trim() || existing?.user || email).trim();

    if (authType === 'oauth-ms') {
      const oauthJobId = input.oauthJobId?.trim() ?? '';
      if (!oauthJobId && !existing) {
        return { ok: false, message: '请用微软登录' };
      }
      if (!host) throw new HttpError(400, '缺少 IMAP 服务器地址');
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '端口号无效');
      if (!user) throw new HttpError(400, '缺少用户名或邮箱地址');
      if (oauthJobId) {
        const accessToken = this.oauth.peekJobAccessToken(oauthJobId);
        return this.pool.testConnection({
          host,
          port,
          secure,
          user,
          password: '',
          authType: 'oauth-ms',
          accessToken,
        });
      }
      return this.pool.testConnection({
        id: existing!.id,
        host,
        port,
        secure,
        user,
        password: '',
        authType: 'oauth-ms',
        refreshToken: existing!.refreshToken,
      });
    }

    const password = input.password && input.password.length > 0 ? input.password : (existing?.password ?? '');

    if (!host) throw new HttpError(400, '缺少 IMAP 服务器地址');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '端口号无效');
    if (!user) throw new HttpError(400, '缺少用户名或邮箱地址');
    if (!password) throw new HttpError(400, '缺少密码或授权码');
    return this.pool.testConnection({ host, port, secure, user, password });
  }

  /** 新增账号：先测试连通，通过才保存 */
  async createAccount(input: MailAccountInput): Promise<MailAccount> {
    const email = input.email?.trim() ?? '';
    const host = input.host?.trim() ?? '';
    const port = Number(input.port);
    const authType = input.authType === 'oauth-ms' ? 'oauth-ms' : 'password';
    const user = input.user?.trim() || email;

    if (!email) throw new HttpError(400, '缺少邮箱地址');
    if (!host) throw new HttpError(400, '缺少 IMAP 服务器地址');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '端口号无效');

    if (authType === 'oauth-ms') {
      const oauthJobId = input.oauthJobId?.trim() ?? '';
      if (!oauthJobId) throw new HttpError(400, '请先完成微软账号登录');
      const tokens = this.oauth.consumeJobTokens(oauthJobId);
      const testRes = await this.pool.testConnection({
        host,
        port,
        secure: Boolean(input.secure),
        user,
        password: '',
        authType: 'oauth-ms',
        accessToken: tokens.accessToken,
      });
      if (!testRes.ok) {
        throw new HttpError(400, testRes.message || 'IMAP 连接测试失败');
      }
      const created = await this.store.create({ ...input, authType: 'oauth-ms' }, { refreshToken: tokens.refreshToken });
      this.oauth.cacheAccessToken(created.id, tokens.accessToken, tokens.expiresAt);
      return created;
    }

    const password = input.password ?? '';
    if (!password) throw new HttpError(400, '缺少密码或授权码');

    const testRes = await this.pool.testConnection({
      host,
      port,
      secure: Boolean(input.secure),
      user,
      password,
    });
    if (!testRes.ok) {
      throw new HttpError(400, testRes.message || 'IMAP 连接测试失败');
    }
    return this.store.create(input);
  }

  /** 部分更新账号；改了连接参数或密码时先重新测连接 */
  async updateAccount(id: string, patch: Partial<MailAccountInput>): Promise<MailAccount> {
    const existing = this.store.getResolved(id);
    if (!existing) throw new HttpError(404, '未找到该邮箱账号');

    const nextEmail = patch.email !== undefined ? patch.email.trim() : existing.email;
    const nextHost = patch.host !== undefined ? patch.host.trim() : existing.host;
    const nextPort = patch.port !== undefined ? Number(patch.port) : existing.port;
    const nextSecure = patch.secure !== undefined ? Boolean(patch.secure) : existing.secure;
    const nextUser = patch.user !== undefined ? patch.user.trim() || nextEmail : existing.user;
    const nextAuthType = patch.authType ?? existing.authType ?? 'password';
    const passwordChanged = nextAuthType !== 'oauth-ms' && typeof patch.password === 'string' && patch.password.length > 0;
    const nextPassword = passwordChanged ? patch.password! : existing.password;

    const connChanged =
      passwordChanged ||
      nextHost !== existing.host ||
      nextPort !== existing.port ||
      nextSecure !== existing.secure ||
      nextUser !== existing.user;

    if (connChanged) {
      const testRes = await this.pool.testConnection({
        id: existing.id,
        host: nextHost,
        port: nextPort,
        secure: nextSecure,
        user: nextUser,
        password: nextPassword,
        authType: nextAuthType,
        refreshToken: existing.refreshToken,
      });
      if (!testRes.ok) {
        throw new HttpError(400, testRes.message || 'IMAP 连接测试失败');
      }
    }

    const updated = await this.store.update(id, patch);
    if (connChanged) {
      await this.pool.closeAccount(id);
      this.caches.delete(id);
    }
    return updated;
  }

  /** 删除账号 */
  async deleteAccount(id: string): Promise<void> {
    const removed = await this.store.remove(id);
    if (!removed) throw new HttpError(404, '未找到该邮箱账号');
    await this.pool.closeAccount(id);
    this.caches.delete(id);
    if (this._cache && !this._cache.isClosed) {
      this._cache.clearAccount(id);
    }
    this._sync?.reschedule();
  }

  /** 拉取或刷新单个账号的 INBOX 缓存 */
  private async fetchAccountList(
    account: ResolvedMailAccount,
    opts: { refresh: boolean; more: boolean },
  ): Promise<AccountCache> {
    const prev = this.caches.get(account.id);
    const now = this.now();
    if (prev && !opts.refresh && !opts.more && now - prev.fetchedAt < MAIL_CACHE_TTL_MS) {
      return prev;
    }

    let targetWindow = prev?.window ?? MAIL_DEFAULT_WINDOW;
    if (opts.more) {
      targetWindow = Math.min(MAIL_MAX_WINDOW, targetWindow + MAIL_WINDOW_STEP);
    }

    return this.pool.withMailboxLock(account, async (client, mb) => {
      // uidValidity 变更时清空旧缓存并重置窗口
      let effectiveWindow = targetWindow;
      if (prev && prev.uidValidity !== mb.uidValidity) {
        this.caches.delete(account.id);
        effectiveWindow = opts.more ? Math.min(MAIL_MAX_WINDOW, MAIL_DEFAULT_WINDOW + MAIL_WINDOW_STEP) : MAIL_DEFAULT_WINDOW;
      }

      const items: MailSummary[] = [];
      if (mb.exists > 0) {
        const start = Math.max(1, mb.exists - effectiveWindow + 1);
        const range = `${start}:${mb.exists}`;
        for await (const msg of client.fetch(range, {
          uid: true,
          envelope: true,
          flags: true,
          internalDate: true,
          size: true,
          bodyStructure: true,
        })) {
          items.push(buildSummary(account.id, mb.uidValidity, msg));
        }
      }

      let unseen: number | undefined;
      try {
        const st = await client.status(account.mailbox || 'INBOX', { unseen: true });
        if (typeof st.unseen === 'number') unseen = st.unseen;
      } catch {
        /* 某些服务器在选中态不支持 STATUS，忽略 */
      }

      const next: AccountCache = {
        fetchedAt: this.now(),
        window: effectiveWindow,
        totalExists: mb.exists,
        uidValidity: mb.uidValidity,
        unseen,
        items,
      };
      this.caches.set(account.id, next);
      return next;
    });
  }

  /** 在单个账号里搜索（不入缓存，取最新 50 封） */
  private async searchAccount(account: ResolvedMailAccount, q: string): Promise<{ items: MailSummary[]; unseen?: number }> {
    return this.pool.withMailboxLock(account, async (client, mb) => {
      const criteria = isGmailAccount(account, client)
        ? { gmraw: q }
        : { or: [{ subject: q }, { from: q }, { body: q }] };

      const rawUids = await client.search(criteria, { uid: true });
      const uids = Array.isArray(rawUids) ? [...rawUids].sort((a, b) => b - a).slice(0, MAIL_SEARCH_LIMIT) : [];

      const items: MailSummary[] = [];
      if (uids.length > 0) {
        for await (const msg of client.fetch(
          uids,
          {
            uid: true,
            envelope: true,
            flags: true,
            internalDate: true,
            size: true,
            bodyStructure: true,
          },
          { uid: true },
        )) {
          items.push(buildSummary(account.id, mb.uidValidity, msg));
        }
      }

      const cached = this.caches.get(account.id);
      return { items, unseen: cached?.unseen };
    });
  }

  /** 聚合收件箱列表或搜索 */
  async listMessages(query: MailListQuery = {}): Promise<MailListResponse> {
    const allAccounts = this.store.listResolved();
    const accountFilter = query.account?.trim() || '';
    const targets = accountFilter ? allAccounts.filter((a) => a.id === accountFilter) : allAccounts;

    const offset = Math.max(0, Number.isFinite(query.offset) ? Math.floor(query.offset!) : 0);
    const limit = Math.max(1, Math.min(200, Number.isFinite(query.limit) ? Math.floor(query.limit!) : 50));

    if (targets.length === 0) {
      return { items: [], total: 0, hasMore: false, unread: {}, errors: [] };
    }

    const cache = this.ensureCache();
    if (cache && this._sync) {
      return this.listMessagesFromCache(cache, this._sync, targets, query, offset, limit);
    }

    return this.listMessagesLegacy(targets, query, offset, limit);
  }

  private async listMessagesFromCache(
    cache: MailCache,
    sync: MailSync,
    targets: ResolvedMailAccount[],
    query: MailListQuery,
    offset: number,
    limit: number,
  ): Promise<MailListResponse> {
    const targetIds = targets.map((a) => a.id);
    const q = query.q?.trim() || '';
    const errors: MailListError[] = [];

    if (q) {
      // 先收齐 IMAP 命中，再同步读取本地列表和计数，避免等待期间分类发生变化。
      const remote = await Promise.all(targets.map(async (acc) => {
        try {
          return (await this.searchAccount(acc, q)).items;
        } catch (err) {
          errors.push({ accountId: acc.id, message: formatImapError(err) });
          return [];
        }
      }));
      const counts = cache.getCounts(targetIds, q);
      const needle = foldSearchText(q);
      const localRes = cache.listMessages({
        accountIds: targetIds,
        category: query.category,
        q,
        limit: 200,
        offset: 0,
      });
      const byId = new Map<string, MailSummary>();
      for (const item of localRes.items) {
        byId.set(item.id, item);
      }

      const processed = new Set(byId.keys());
      for (const items of remote) {
        for (const item of items) {
          if (processed.has(item.id) || cache.isArchived(item.id)) continue;
          processed.add(item.id);
          const cached = cache.getMessage(item.id);
          const category = cached?.ai?.category;
          const filtered = matchesCategory(category, 'filtered');
          const isCode = !filtered && (category === 'code' || !!cached?.localCodes?.length || !!cached?.ai?.codes.length);

          // 普通搜索计数沿用本地匹配口径。仅补计已缓存且只由 IMAP 命中的验证码邮件。
          if (cached && isCode) {
            const localMatch = [cached.subject, cached.from?.name, cached.from?.address, cached.snippet, cached.ai?.summary]
              .some(value => value && foldSearchText(value).includes(needle));
            if (!localMatch) {
              counts.all++;
              counts.code++;
            }
          }

          if (query.category === 'code' ? !isCode : !matchesCategory(category, query.category)) continue;
          // 与 cache.listMessages 一致，只为列表提供标记，不写回 AI 分类。
          if (cached?.localCodes?.length) {
            cached.ai = { category: 'code', codes: cached.localCodes, summary: '', facts: [], importance: 0 };
          }
          byId.set(item.id, cached ?? item);
        }
      }

      const merged = [...byId.values()].sort((a, b) => b.date - a.date);
      const paged = merged.slice(offset, offset + limit);
      const syncedAt: Record<string, number> = {};
      for (const st of cache.listSyncStates(targetIds)) {
        if (st.lastSyncAt > 0) syncedAt[st.accountId] = st.lastSyncAt;
      }
      return {
        items: paged,
        total: merged.length,
        hasMore: offset + paged.length < merged.length,
        unread: cache.getUnreadCounts(targetIds),
        errors,
        counts,
        syncedAt,
        archivedCount: cache.archivedCount(targetIds),
      };
    }

    const refresh = Boolean(query.refresh);
    const more = Boolean(query.more);

    if (refresh) {
      const results = await Promise.all(targets.map((acc) => sync.syncNow(acc.id).then((r) => r[0])));
      for (const r of results) {
        if (r?.error) errors.push({ accountId: r.accountId, message: r.error });
      }
    } else {
      // 从未同步过的账号等待首次同步
      const unsynced = targets.filter((acc) => {
        const st = cache.getSyncState(acc.id);
        return !st || !st.lastSyncAt;
      });
      if (unsynced.length > 0) {
        const results = await Promise.all(unsynced.map((acc) => sync.syncNow(acc.id).then((r) => r[0])));
        for (const r of results) {
          if (r?.error) errors.push({ accountId: r.accountId, message: r.error });
        }
      }
    }

    // 缓存分页；加载更多且缓存不够时再向 IMAP 补拉更早邮件
    let page = cache.listMessages({
      accountIds: targetIds,
      category: query.category,
      limit,
      offset,
      before: query.before,
    });

    if (more && offset + page.items.length >= page.total) {
      let fetchedAny = false;
      await Promise.all(
        targets.map(async (acc) => {
          const st = cache.getSyncState(acc.id);
          const stats = cache.getAccountMessageStats(acc.id);
          const knownCount = stats.count + cache.archivedCount(acc.id);
          if (st && st.totalExists > knownCount && st.minUid > 1) {
            try {
              const added = await sync.fetchOlder(acc);
              if (added > 0) fetchedAny = true;
            } catch (err) {
              errors.push({ accountId: acc.id, message: formatImapError(err) });
            }
          }
        }),
      );
      if (fetchedAny) {
        page = cache.listMessages({
          accountIds: targetIds,
          category: query.category,
          limit,
          offset,
          before: query.before,
        });
      }
    }

    const states = cache.listSyncStates(targetIds);
    const syncedAt: Record<string, number> = {};
    let anyAccountHasMore = false;
    for (const st of states) {
      if (st.lastSyncAt > 0) syncedAt[st.accountId] = st.lastSyncAt;
      const stats = cache.getAccountMessageStats(st.accountId);
      const knownCount = stats.count + cache.archivedCount(st.accountId);
      if (st.totalExists > knownCount && st.minUid > 1) {
        anyAccountHasMore = true;
      }
    }

    return {
      items: page.items,
      total: page.total,
      hasMore: offset + page.items.length < page.total || anyAccountHasMore,
      unread: cache.getUnreadCounts(targetIds),
      errors,
      counts: cache.getCounts(targetIds),
      syncedAt,
      archivedCount: cache.archivedCount(targetIds),
    };
  }

  private async listMessagesLegacy(
    targets: ResolvedMailAccount[],
    query: MailListQuery,
    offset: number,
    limit: number,
  ): Promise<MailListResponse> {
    const q = query.q?.trim() || '';
    const errors: MailListError[] = [];
    const unread: Record<string, number> = {};
    const merged: MailSummary[] = [];

    if (q) {
      await Promise.all(
        targets.map(async (acc) => {
          try {
            const res = await this.searchAccount(acc, q);
            merged.push(...res.items);
            if (typeof res.unseen === 'number') unread[acc.id] = res.unseen;
          } catch (err) {
            errors.push({ accountId: acc.id, message: formatImapError(err) });
          }
        }),
      );
      merged.sort((a, b) => b.date - a.date);
      const paged = merged.slice(offset, offset + limit);
      return {
        items: paged,
        total: merged.length,
        hasMore: offset + paged.length < merged.length,
        unread,
        errors,
      };
    }

    const refresh = Boolean(query.refresh);
    const more = Boolean(query.more);
    let anyAccountHasMore = false;

    await Promise.all(
      targets.map(async (acc) => {
        try {
          const cache = await this.fetchAccountList(acc, { refresh, more });
          merged.push(...cache.items);
          if (typeof cache.unseen === 'number') unread[acc.id] = cache.unseen;
          if (cache.window < cache.totalExists && cache.window < MAIL_MAX_WINDOW) {
            anyAccountHasMore = true;
          }
        } catch (err) {
          errors.push({ accountId: acc.id, message: formatImapError(err) });
        }
      }),
    );

    merged.sort((a, b) => b.date - a.date);
    const paged = merged.slice(offset, offset + limit);
    return {
      items: paged,
      total: merged.length,
      hasMore: offset + paged.length < merged.length || anyAccountHasMore,
      unread,
      errors,
    };
  }

  /** 同步更新缓存中某封邮件的已读状态与未读计数 */
  private updateCacheSeen(accountId: string, messageId: string, seen: boolean): void {
    const cache = this.caches.get(accountId);
    if (!cache) return;
    const item = cache.items.find((i) => i.id === messageId);
    if (!item || item.seen === seen) return;
    item.seen = seen;
    if (typeof cache.unseen === 'number') {
      cache.unseen = Math.max(0, cache.unseen + (seen ? -1 : 1));
    }
  }

  /** 读取单封邮件正文（命中本地 bodies 缓存直接返回；未命中时拉取并写入缓存，同时标为已读） */
  async readMessage(rawId: string): Promise<MailMessage> {
    const parsed = decodeMessageId(rawId);
    if (!parsed) throw new HttpError(400, '邮件 id 格式无效');
    const account = this.store.getResolved(parsed.accountId);
    if (!account) throw new HttpError(404, '未找到该邮箱账号');

    const cache = this.ensureCache();
    if (cache) {
      if (cache.isArchived(rawId)) {
        throw new HttpError(410, '已归档');
      }
      const st = cache.getSyncState(account.id);
      if (st?.uidValidity && st.uidValidity !== parsed.uidValidity) {
        throw new HttpError(404, '邮件已失效（邮箱 UIDVALIDITY 已变更）');
      }
      const cachedBody = cache.getBody(rawId, this.now());
      const cachedMsg = cache.getMessage(rawId);
      if (cachedBody && cachedMsg) {
        if (!cachedMsg.seen) {
          cache.setSeen(rawId, true);
          this.updateCacheSeen(account.id, rawId, true);
          void this.pool
            .withMailboxLock(account, async (client, mb) => {
              if (mb.uidValidity === parsed.uidValidity) {
                await client.messageFlagsAdd(parsed.uid, ['\\Seen'], { uid: true });
              }
            })
            .catch(() => {});
        }
        return {
          id: rawId,
          accountId: account.id,
          subject: cachedMsg.subject,
          from: cachedMsg.from,
          to: cachedBody.to,
          cc: cachedBody.cc,
          date: cachedMsg.date,
          seen: true,
          html: cachedBody.html,
          text: cachedBody.text,
          attachments: cachedBody.attachments,
          ...triageFields(cachedMsg),
        };
      }
    }

    return this.pool.withMailboxLock(account, async (client, mb) => {
      if (mb.uidValidity !== parsed.uidValidity) {
        this.caches.delete(account.id);
        if (cache && !cache.isClosed) cache.clearAccountData(account.id);
        throw new HttpError(404, '邮件已失效（邮箱 UIDVALIDITY 已变更）');
      }

      const fetched = await client.fetchOne(
        parsed.uid,
        { source: true, flags: true, internalDate: true },
        { uid: true },
      );
      if (!fetched || !fetched.source) {
        throw new HttpError(404, '未找到该邮件');
      }

      const mail = await simpleParser(fetched.source);
      const flags: Set<string> =
        fetched.flags instanceof Set ? fetched.flags : new Set(Array.isArray(fetched.flags) ? fetched.flags : []);
      if (!flags.has('\\Seen')) {
        await client.messageFlagsAdd(parsed.uid, ['\\Seen'], { uid: true });
      }
      this.updateCacheSeen(account.id, rawId, true);

      const rawHtml = typeof mail.html === 'string' ? mail.html : '';
      const html = inlineCidImages(rawHtml, mail.attachments);
      const text = typeof mail.text === 'string' ? mail.text : '';
      const attachments: MailAttachment[] = (mail.attachments ?? [])
        .filter((a) => !a.related)
        .map((a, index) => ({
          index,
          filename: a.filename || 'attachment',
          size: typeof a.size === 'number' ? a.size : (a.content?.length ?? 0),
          contentType: a.contentType || 'application/octet-stream',
        }));

      const fromList = parseAddressList(mail.from);
      const to = parseAddressList(mail.to);
      const cc = parseAddressList(mail.cc);

      let cachedMsg;
      if (cache && !cache.isClosed) {
        if (cache.isArchived(rawId)) {
          throw new HttpError(410, '已归档');
        }
        cache.putBody({
          id: rawId,
          accountId: account.id,
          html,
          text,
          to,
          cc,
          attachments,
          fetchedAt: this.now(),
        });
        cache.setSeen(rawId, true);
        cachedMsg = cache.getMessage(rawId);
      }

      return {
        id: rawId,
        accountId: account.id,
        subject: typeof mail.subject === 'string' ? mail.subject : '',
        from: fromList[0] ?? null,
        to,
        cc,
        date: toTimestamp(mail.date) || toTimestamp(fetched.internalDate),
        seen: true,
        html,
        text,
        attachments,
        ...triageFields(cachedMsg),
      };
    });
  }

  /** 手动标记已读 / 未读 */
  async setSeen(rawId: string, seen: boolean): Promise<void> {
    const parsed = decodeMessageId(rawId);
    if (!parsed) throw new HttpError(400, '邮件 id 格式无效');
    const account = this.store.getResolved(parsed.accountId);
    if (!account) throw new HttpError(404, '未找到该邮箱账号');

    const cache = this.ensureCache();
    await this.pool.withMailboxLock(account, async (client, mb) => {
      if (mb.uidValidity !== parsed.uidValidity) {
        this.caches.delete(account.id);
        if (cache && !cache.isClosed) cache.clearAccountData(account.id);
        throw new HttpError(404, '邮件已失效（邮箱 UIDVALIDITY 已变更）');
      }
      if (seen) {
        await client.messageFlagsAdd(parsed.uid, ['\\Seen'], { uid: true });
      } else {
        await client.messageFlagsRemove(parsed.uid, ['\\Seen'], { uid: true });
      }
      this.updateCacheSeen(account.id, rawId, seen);
      if (cache && !cache.isClosed) {
        cache.setSeen(rawId, seen);
      }
    });
  }

  /** 启动微软 OAuth2 设备码登录（新增账号或已有账号重新授权） */
  async startMsOAuth(input: { email?: string; accountId?: string }): Promise<MailOAuthStart> {
    const accountId = input.accountId?.trim() || undefined;
    let existing: ResolvedMailAccount | null = null;
    if (accountId) {
      existing = this.store.getResolved(accountId);
      if (!existing) throw new HttpError(404, '未找到该邮箱账号');
    }

    const email = (input.email?.trim() || existing?.email || '').trim();
    if (!email) throw new HttpError(400, '缺少邮箱地址');
    const host = existing?.host || 'outlook.office365.com';
    const port = existing?.port || 993;
    const secure = existing?.secure ?? true;
    const user = existing?.user || email;

    return this.oauth.startDeviceLogin({
      email,
      verifyImap: async (accessToken) => {
        const res = await this.pool.testConnection({
          host,
          port,
          secure,
          user,
          password: '',
          authType: 'oauth-ms',
          accessToken,
        });
        if (!res.ok) {
          throw new Error(res.message || 'IMAP 连接验证失败');
        }
      },
      onReauthSuccess: accountId
        ? async (tokens) => {
            const updated = await this.store.setRefreshToken(accountId, tokens.refreshToken);
            if (!updated) throw new HttpError(404, '未找到该邮箱账号');
            this.oauth.cacheAccessToken(accountId, tokens.accessToken, tokens.expiresAt);
            await this.pool.closeAccount(accountId);
            this.caches.delete(accountId);
            return updated;
          }
        : undefined,
    });
  }

  /** 查询微软 OAuth2 设备码登录任务状态 */
  getMsOAuthJob(jobId: string): MailOAuthJob {
    const id = jobId?.trim() ?? '';
    if (!id) throw new HttpError(400, '缺少 jobId');
    const job = this.oauth.getJob(id);
    if (!job) throw new HttpError(404, '登录任务不存在或已过期');
    return job;
  }

  /** 读取单封邮件的第 index 个附件（按非 related 附件顺序，与 readMessage 一致） */
  async getAttachment(rawId: string, index: number): Promise<MailAttachmentDownload> {
    const parsed = decodeMessageId(rawId);
    if (!parsed) throw new HttpError(400, '邮件 id 格式无效');
    if (!Number.isInteger(index) || index < 0) throw new HttpError(400, '附件序号无效');
    const account = this.store.getResolved(parsed.accountId);
    if (!account) throw new HttpError(404, '未找到该邮箱账号');

    const cache = this.ensureCache();
    if (cache && cache.isArchived(rawId)) {
      throw new HttpError(410, '已归档');
    }

    return this.pool.withMailboxLock(account, async (client, mb) => {
      if (mb.uidValidity !== parsed.uidValidity) {
        this.caches.delete(account.id);
        throw new HttpError(404, '邮件已失效（邮箱 UIDVALIDITY 已变更）');
      }
      const fetched = await client.fetchOne(parsed.uid, { source: true }, { uid: true });
      if (!fetched || !fetched.source) {
        throw new HttpError(404, '未找到该邮件');
      }
      const mail = await simpleParser(fetched.source);
      const list = (mail.attachments ?? []).filter((a) => !a.related);
      const att = list[index];
      if (!att) {
        throw new HttpError(404, '未找到该附件');
      }
      const content = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content ?? []);
      return {
        filename: att.filename || 'attachment',
        contentType: att.contentType || 'application/octet-stream',
        content,
      };
    });
  }

  // ───────────── 归档、批量操作与定期整理 ─────────────

  /** 分页列出本地已归档邮件墓碑 */
  listArchived(opts: { account?: string; limit?: number; offset?: number } = {}): MailArchivedListResponse {
    const cache = this.ensureCache();
    if (!cache) return { items: [], total: 0 };
    return cache.listArchived({
      accountId: opts.account?.trim() || undefined,
      limit: opts.limit,
      offset: opts.offset,
    });
  }

  /** 批量操作：archive / unarchive（纯本地）与 seen / unseen（按账号分组一次 IMAP 锁传 UID 数组） */
  async batchMessages(req: MailBatchRequest): Promise<MailBatchResult> {
    const action = req?.action;
    if (action !== 'archive' && action !== 'seen' && action !== 'unseen' && action !== 'unarchive') {
      throw new HttpError(400, '不支持的批量操作');
    }

    const cache = this.ensureCache();
    const hasIds = Array.isArray(req.ids);
    const hasFilter = req.filter !== undefined && req.filter !== null && typeof req.filter === 'object';
    if (!hasIds && !hasFilter) {
      throw new HttpError(400, '缺少 ids 或 filter');
    }

    let targetIds: string[];
    if (hasIds) {
      const seen = new Set<string>();
      targetIds = [];
      for (const id of req.ids!) {
        if (typeof id === 'string' && id.trim() && !seen.has(id.trim())) {
          seen.add(id.trim());
          targetIds.push(id.trim());
        }
      }
    } else if (action === 'unarchive') {
      if (!cache) {
        targetIds = [];
      } else {
        const res = cache.listArchived({
          accountId: req.filter!.accountId?.trim() || undefined,
          limit: 200,
          offset: 0,
        });
        targetIds = res.items.map((it) => it.id);
      }
    } else {
      targetIds = cache ? cache.queryMessageIds(req.filter!, { forArchive: action === 'archive' }) : [];
    }

    const matched = targetIds.length;
    if (req.dryRun || matched === 0) {
      return { matched, done: 0, errors: [] };
    }

    if (action === 'archive') {
      if (!cache) throw new HttpError(503, '本地邮件缓存未启用');
      const done = cache.archiveMessages(targetIds, this.now());
      for (const accCache of this.caches.values()) {
        const drop = new Set(targetIds);
        accCache.items = accCache.items.filter((it) => !drop.has(it.id));
      }
      this.opts.onNoticesChanged?.();
      return { matched, done, errors: [] };
    }

    if (action === 'unarchive') {
      if (!cache) throw new HttpError(503, '本地邮件缓存未启用');
      const done = cache.unarchive(targetIds);
      return { matched, done, errors: [] };
    }

    // seen / unseen：按账号分组，在单次 withMailboxLock 中批量传 UID 数组
    const seen = action === 'seen';
    const byAccount = new Map<string, Array<{ id: string; uidValidity: string; uid: number }>>();
    const errors: MailListError[] = [];
    for (const id of targetIds) {
      const parsed = decodeMessageId(id);
      if (!parsed) continue;
      let list = byAccount.get(parsed.accountId);
      if (!list) {
        list = [];
        byAccount.set(parsed.accountId, list);
      }
      list.push({ id, uidValidity: parsed.uidValidity, uid: parsed.uid });
    }

    let done = 0;
    for (const [accountId, items] of byAccount) {
      const account = this.store.getResolved(accountId);
      if (!account) {
        errors.push({ accountId, message: '未找到该邮箱账号' });
        continue;
      }
      try {
        await this.pool.withMailboxLock(account, async (client, mb) => {
          const valid = items.filter((it) => it.uidValidity === mb.uidValidity);
          if (valid.length === 0) {
            throw new Error('邮件已失效（邮箱 UIDVALIDITY 已变更）');
          }
          const uids = valid.map((it) => it.uid);
          if (seen) {
            await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
          } else {
            await client.messageFlagsRemove(uids, ['\\Seen'], { uid: true });
          }
          const validIds = valid.map((it) => it.id);
          for (const id of validIds) {
            this.updateCacheSeen(accountId, id, seen);
          }
          if (cache && !cache.isClosed) {
            cache.setSeenBatch(validIds, seen);
          }
          done += valid.length;
        });
      } catch (err) {
        errors.push({ accountId, message: formatImapError(err) });
      }
    }

    return { matched, done, errors };
  }

  /** 列出历史定期整理摘要 */
  listDigests(limit?: number, offset?: number): MailDigestSummary[] {
    const cache = this.ensureCache();
    if (!cache) return [];
    return cache.listDigests(limit, offset);
  }

  /** 获取单份定期整理详情（含实时归档状态） */
  getDigest(id: string): MailDigestDetail {
    const cache = this.ensureCache();
    if (!cache) throw new HttpError(404, '未找到该整理记录');
    const detail = cache.getDigest(id);
    if (!detail) throw new HttpError(404, '未找到该整理记录');
    return detail;
  }

  /** 手动立即触发一次定期整理 */
  async runDigestNow(kind: MailDigestKind = 'daily'): Promise<MailDigestDetail> {
    this.ensureCache();
    if (!this._digest) throw new HttpError(503, '定期整理服务未启用');
    return this._digest.runNow(kind);
  }

  /** 停止后台同步、定期整理与 AI 队列，关闭所有 IMAP 连接和本地缓存数据库 */
  async stop(): Promise<void> {
    this.unsubVaultEnabled?.();
    this.unsubVaultEnabled = null;
    this.unsubVaultChange?.();
    this.unsubVaultChange = null;
    this._digest?.stop();
    this._sync?.stop();
    this._ai?.stop();
    this.oauth.dispose();
    await this.pool.closeAll();
    if (this._cache && !this._cache.isClosed && !this.opts.cache) {
      this._cache.close();
    }
  }
}
