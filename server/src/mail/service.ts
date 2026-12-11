// 邮件聚合核心服务：账号管理、聚合列表缓存与分页、搜索、正文解析与已读标记
import fs from 'node:fs';
import path from 'node:path';
import { simpleParser, type AddressObject } from 'mailparser';
import { formatHlc, type VaultService } from '../vault/index.js';
import { HttpError } from '../workspaces.js';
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
import { MailStore, type MailAccountStore } from './store.js';
import { VAULT_TYPE_MAIL, VaultMailStore } from './vaultStore.js';
import type {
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
  private readonly dataDir: string;
  private readonly legacyStore: MailStore;
  private _store: MailAccountStore;
  private readonly vault: VaultService | null;
  private readonly pool: ImapPool;
  private readonly now: () => number;
  private readonly caches = new Map<string, AccountCache>();
  private unsubVaultEnabled: (() => void) | null = null;
  private unsubVaultChange: (() => void) | null = null;
  private migrationPromise: Promise<void> | null = null;

  constructor(opts: MailServiceOptions) {
    this.dataDir = opts.dataDir;
    this.legacyStore = new MailStore(opts.dataDir);
    this._store = this.legacyStore;
    this.vault = opts.vault ?? null;
    this.pool = new ImapPool({
      factory: opts.factory,
      idleTimeoutMs: opts.idleTimeoutMs,
      resolveProxy: opts.resolveProxy,
    });
    this.now = opts.now ?? (() => Date.now());

    if (this.vault) {
      this.unsubVaultEnabled = this.vault.onEnabled(() => this.onVaultEnabled());
      this.unsubVaultChange = this.vault.onChange((kind, ids, origin) => {
        if (kind !== 'item' || origin !== 'remote') return;
        for (const id of ids) {
          this.caches.delete(id);
          void this.pool.closeAccount(id).catch(() => {});
        }
      });
    }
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
        vault.putItem(
          acc.id,
          {
            f: { title: acc.label || acc.email },
            t: { [VAULT_TYPE_MAIL]: 1 },
            p: {
              'mail.address': acc.email,
              'mail.host': acc.host,
              'mail.port': acc.port,
              'mail.secure': acc.secure,
              'mail.user': acc.user,
              'mail.mailbox': acc.mailbox,
            },
            u: {
              color: acc.color,
              createdAt: acc.createdAt,
            },
          },
          {
            ...(acc.password ? { secrets: { 'mail.password': acc.password } } : {}),
            local: { proxy: acc.proxy },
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
    return MAIL_PRESETS.map((p) => ({ ...p, domains: [...p.domains] }));
  }

  /** 对外账号列表（不含密码） */
  listAccounts(): MailAccount[] {
    return this.store.list();
  }

  /** 测试连接（不保存；带 id 且 password 留空时使用已存密码） */
  async testAccount(input: MailAccountTestInput): Promise<MailTestResult> {
    let existing: ResolvedMailAccount | null = null;
    if (typeof input.id === 'string' && input.id.trim()) {
      existing = this.store.getResolved(input.id.trim());
      if (!existing) throw new HttpError(404, '未找到该邮箱账号');
    }

    const email = (input.email ?? existing?.email ?? '').trim();
    const host = (input.host ?? existing?.host ?? '').trim();
    const port = input.port !== undefined ? Number(input.port) : (existing?.port ?? 993);
    const secure = input.secure !== undefined ? Boolean(input.secure) : (existing?.secure ?? true);
    const user = (input.user?.trim() || existing?.user || email).trim();
    const password = input.password && input.password.length > 0 ? input.password : (existing?.password ?? '');
    const proxy = input.proxy?.trim() || existing?.proxy || 'auto';

    if (!host) throw new HttpError(400, '缺少 IMAP 服务器地址');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '端口号无效');
    if (!user) throw new HttpError(400, '缺少用户名或邮箱地址');
    if (!password) throw new HttpError(400, '缺少密码或授权码');

    return this.pool.testConnection({ host, port, secure, user, password, proxy });
  }

  /** 新增账号：先测试连通，通过才保存 */
  async createAccount(input: MailAccountInput): Promise<MailAccount> {
    const email = input.email?.trim() ?? '';
    const host = input.host?.trim() ?? '';
    const port = Number(input.port);
    const password = input.password ?? '';
    if (!email) throw new HttpError(400, '缺少邮箱地址');
    if (!host) throw new HttpError(400, '缺少 IMAP 服务器地址');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '端口号无效');
    if (!password) throw new HttpError(400, '缺少密码或授权码');

    const user = input.user?.trim() || email;
    const proxy = input.proxy?.trim() || 'auto';
    const testRes = await this.pool.testConnection({
      host,
      port,
      secure: Boolean(input.secure),
      user,
      password,
      proxy,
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
    const nextProxy = patch.proxy !== undefined ? patch.proxy.trim() || 'auto' : existing.proxy;
    const passwordChanged = typeof patch.password === 'string' && patch.password.length > 0;
    const nextPassword = passwordChanged ? patch.password! : existing.password;

    const connChanged =
      passwordChanged ||
      nextHost !== existing.host ||
      nextPort !== existing.port ||
      nextSecure !== existing.secure ||
      nextUser !== existing.user ||
      nextProxy !== existing.proxy;

    if (connChanged) {
      const testRes = await this.pool.testConnection({
        host: nextHost,
        port: nextPort,
        secure: nextSecure,
        user: nextUser,
        password: nextPassword,
        proxy: nextProxy,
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

  /** 读取单封邮件正文（同时标为已读） */
  async readMessage(rawId: string): Promise<MailMessage> {
    const parsed = decodeMessageId(rawId);
    if (!parsed) throw new HttpError(400, '邮件 id 格式无效');
    const account = this.store.getResolved(parsed.accountId);
    if (!account) throw new HttpError(404, '未找到该邮箱账号');

    return this.pool.withMailboxLock(account, async (client, mb) => {
      if (mb.uidValidity !== parsed.uidValidity) {
        this.caches.delete(account.id);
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
        .map((a) => ({
          filename: a.filename || 'attachment',
          size: typeof a.size === 'number' ? a.size : (a.content?.length ?? 0),
          contentType: a.contentType || 'application/octet-stream',
        }));

      const fromList = parseAddressList(mail.from);
      return {
        id: rawId,
        accountId: account.id,
        subject: typeof mail.subject === 'string' ? mail.subject : '',
        from: fromList[0] ?? null,
        to: parseAddressList(mail.to),
        cc: parseAddressList(mail.cc),
        date: toTimestamp(mail.date) || toTimestamp(fetched.internalDate),
        seen: true,
        html,
        text,
        attachments,
      };
    });
  }

  /** 手动标记已读 / 未读 */
  async setSeen(rawId: string, seen: boolean): Promise<void> {
    const parsed = decodeMessageId(rawId);
    if (!parsed) throw new HttpError(400, '邮件 id 格式无效');
    const account = this.store.getResolved(parsed.accountId);
    if (!account) throw new HttpError(404, '未找到该邮箱账号');

    await this.pool.withMailboxLock(account, async (client, mb) => {
      if (mb.uidValidity !== parsed.uidValidity) {
        this.caches.delete(account.id);
        throw new HttpError(404, '邮件已失效（邮箱 UIDVALIDITY 已变更）');
      }
      if (seen) {
        await client.messageFlagsAdd(parsed.uid, ['\\Seen'], { uid: true });
      } else {
        await client.messageFlagsRemove(parsed.uid, ['\\Seen'], { uid: true });
      }
      this.updateCacheSeen(account.id, rawId, seen);
    });
  }

  /** 关闭所有 IMAP 连接 */
  async stop(): Promise<void> {
    this.unsubVaultEnabled?.();
    this.unsubVaultEnabled = null;
    this.unsubVaultChange?.();
    this.unsubVaultChange = null;
    await this.pool.closeAll();
  }
}
