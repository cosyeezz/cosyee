// IMAP 连接池、代理解析、预设配置、消息 ID 编解码与正文解析辅助
import { proxyPending, waitProxyReady, isProxyLoopback, gatewayUrl } from '../proxy/runtime.js';
import { scheduler } from '../scheduler/index.js';
import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import type { ParsedMail } from 'mailparser';
import type {
  ImapClientFactory,
  ImapClientLike,
  MailAddress,
  MailPreset,
  MailTestResult,
  ParsedMailId,
  ResolvedMailAccount,
} from './types.js';

/** 常见邮箱 IMAP 预设 */
export const MAIL_PRESETS: readonly MailPreset[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    domains: ['gmail.com', 'googlemail.com'],
    authType: 'password',
    note: '需开启两步验证后生成 16 位应用密码；Google Workspace 账号可能被管理员禁用 IMAP/应用密码',
    helpUrl: 'https://myaccount.google.com/apppasswords',
    webLoginUrl: 'https://mail.google.com/',
    guide: [
      { text: '开启两步验证', url: 'https://myaccount.google.com/signinoptions/two-step-verification' },
      { text: '生成应用密码', url: 'https://myaccount.google.com/apppasswords' },
      { text: '把 16 位应用密码填进来（不要带空格）' },
      { text: 'IMAP 在 Gmail 中默认开启，如果被关了，去「设置 → 转发和 POP/IMAP」打开' },
    ],
  },
  {
    id: 'qq',
    name: 'QQ 邮箱',
    host: 'imap.qq.com',
    port: 993,
    secure: true,
    domains: ['qq.com', 'foxmail.com'],
    authType: 'password',
    note: '在 QQ 邮箱设置 → 账号与安全（或「账户」）→ 开启 IMAP/SMTP 服务后生成授权码',
    helpUrl: 'https://mail.qq.com/',
    webLoginUrl: 'https://mail.qq.com/',
    guide: [
      { text: '登录 QQ 邮箱网页版', url: 'https://mail.qq.com/' },
      { text: '设置 → 账号与安全（或「账户」）→ 开启 IMAP/SMTP 服务' },
      { text: '按提示发短信，获取授权码' },
      { text: '把授权码填进来' },
    ],
  },
  {
    id: '163',
    name: '163 邮箱',
    host: 'imap.163.com',
    port: 993,
    secure: true,
    domains: ['163.com'],
    authType: 'password',
    note: '在网易邮箱设置 → POP3/SMTP/IMAP 中开启 IMAP/SMTP 服务并获取授权码',
    helpUrl: 'https://mail.163.com/',
    webLoginUrl: 'https://mail.163.com/',
    guide: [
      { text: '登录网易 163 邮箱网页版', url: 'https://mail.163.com/' },
      { text: '设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务' },
      { text: '获取并填写授权码' },
    ],
  },
  {
    id: 'outlook',
    name: 'Outlook / Hotmail',
    host: 'outlook.office365.com',
    port: 993,
    secure: true,
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.cn'],
    authType: 'oauth-ms',
    note: '使用微软账号 OAuth2 设备码登录，需先在 Outlook 网页版开启 IMAP',
    helpUrl: 'https://outlook.live.com/mail/0/options/mail/forwarding',
    webLoginUrl: 'https://outlook.live.com/mail/',
    guide: [
      {
        text: '在网页版打开「转发和 IMAP」，开启「允许设备和应用使用 IMAP」',
        url: 'https://outlook.live.com/mail/0/options/mail/forwarding',
      },
      {
        text: '点下方「用微软账号登录」，再按提示打开验证页并输入代码',
      },
    ],
  },
  {
    id: 'icloud',
    name: 'iCloud',
    host: 'imap.mail.me.com',
    port: 993,
    secure: true,
    domains: ['icloud.com', 'me.com', 'mac.com'],
    authType: 'password',
    helpUrl: 'https://account.apple.com/',
    webLoginUrl: 'https://www.icloud.com/mail/',
    guide: [
      {
        text: '登录 Apple 账户，在「登录与安全」→「App 专用密码」中生成密码',
        url: 'https://account.apple.com/',
      },
      { text: 'IMAP 用户名填写完整邮箱地址' },
      { text: '密码填写刚生成的 App 专用密码，请勿填写 Apple ID 密码' },
    ],
  },
  {
    id: 'custom',
    name: '自定义 IMAP',
    host: '',
    port: 993,
    secure: true,
    domains: [],
    authType: 'password',
    guide: [
      { text: '在邮箱服务商的设置里开启 IMAP' },
      { text: '填写 IMAP 服务器、端口（一般为 993 SSL）以及应用密码或授权码' },
    ],
  },
];

export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const TEST_CONNECT_TIMEOUT_MS = 20_000;

/** 拼装消息 id：`${accountId}:${uidValidity}:${uid}` */
export function encodeMessageId(accountId: string, uidValidity: bigint | number | string, uid: number): string {
  return `${accountId}:${String(uidValidity)}:${uid}`;
}

/** 解析消息 id；格式非法时返回 null */
export function decodeMessageId(raw: string): ParsedMailId | null {
  const parts = raw.split(':');
  if (parts.length !== 3) return null;
  const [accountId, uidValidity, uidRaw] = parts;
  if (!accountId || !/^\d+$/.test(uidValidity!) || !/^\d+$/.test(uidRaw!)) return null;
  const uid = Number(uidRaw);
  if (!Number.isSafeInteger(uid) || uid <= 0) return null;
  return { accountId, uidValidity: uidValidity!, uid };
}

/** 提取 IMAP / 代理 / 网络错误原文（同时保留 response、responseText 与 message） */
export function formatImapError(err: unknown, opts?: { isOAuth?: boolean }): string {
  if (!err || typeof err !== 'object') return String(err ?? '未知错误');
  const e = err as {
    message?: unknown;
    responseText?: unknown;
    response?: unknown;
    _err?: { message?: unknown };
  };
  const parts: string[] = [];
  const push = (v: unknown) => {
    if (typeof v !== 'string') return;
    const s = v.trim();
    if (s && !parts.includes(s)) parts.push(s);
  };
  push(e.message);
  push(e.responseText);
  push(e.response);
  if (e._err && typeof e._err === 'object') {
    push(e._err.message);
  }
  const raw = parts.join(' — ') || String(err);
  if (/user is authenticated but not connected/i.test(raw)) {
    return '已登录但未开启 IMAP：请在 Outlook.com → 设置 → 邮件 → 转发和 IMAP 中开启“允许设备和应用使用 IMAP”';
  }
  if (opts?.isOAuth && /authenticate\s+failed/i.test(raw)) {
    return 'Outlook 授权已失效，请在账号设置里重新登录';
  }
  return raw;
}

/** 判断 IMAP bodyStructure 是否包含附件 */
export function hasAttachments(structure: unknown): boolean {
  if (!structure || typeof structure !== 'object') return false;
  const node = structure as {
    type?: string;
    disposition?: string;
    dispositionParameters?: Record<string, string>;
    parameters?: Record<string, string>;
    id?: string;
    childNodes?: unknown[];
  };

  const disp = typeof node.disposition === 'string' ? node.disposition.toLowerCase() : '';
  if (disp === 'attachment') return true;

  const hasName = Boolean(node.dispositionParameters?.filename || node.parameters?.name);
  const type = typeof node.type === 'string' ? node.type.toLowerCase() : '';
  // 非 text/* 且非 multipart/*，带文件名且不是带 Content-ID 的内嵌资源
  if (hasName && !type.startsWith('text/') && !type.startsWith('multipart/') && !(disp === 'inline' && node.id)) {
    return true;
  }

  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      if (hasAttachments(child)) return true;
    }
  }
  return false;
}

/** 将邮件 HTML 中的 cid: 内嵌图替换为 data URI */
export function inlineCidImages(html: string, attachments: ParsedMail['attachments'] | undefined): string {
  if (!html || !attachments || attachments.length === 0) return html;
  const byCid = new Map<string, string>();
  for (const att of attachments) {
    const rawCid = att.cid || att.contentId;
    if (!rawCid || !att.content) continue;
    const key = rawCid.replace(/^<|>$/g, '').trim().toLowerCase();
    if (!key) continue;
    const mime = att.contentType || 'application/octet-stream';
    byCid.set(key, `data:${mime};base64,${att.content.toString('base64')}`);
  }
  if (byCid.size === 0) return html;

  return html.replace(/(["'=]|url\(\s*)cid:(<[^"'\s>)]+>|[^"'\s>)]+)/gi, (full, prefix: string, cid: string) => {
    const cleaned = decodeURIComponentSafe(cid).replace(/^<|>$/g, '').trim().toLowerCase();
    const dataUri = byCid.get(cleaned);
    return dataUri ? `${prefix}${dataUri}` : full;
  });
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 规范化单条发件人/收件人地址 */
export function toMailAddress(raw: { name?: string; address?: string } | undefined | null): MailAddress | null {
  if (!raw) return null;
  const address = typeof raw.address === 'string' ? raw.address.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!address && !name) return null;
  return { name, address };
}

/** 构造邮件附件下载响应的 Content-Disposition（forceDownload 时强制 attachment，否则非 SVG 图片 inline，HTML/SVG 强制 attachment 防 XSS，文件名按 RFC 5987 编码） */
export function mailAttachmentDisposition(
  filename: string,
  contentType: string,
  opts?: { forceDownload?: boolean },
): string {
  const mime = (contentType || 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
  const isHtml = mime === 'text/html' || mime === 'application/xhtml+xml';
  const isSvg = mime === 'image/svg+xml' || mime.includes('svg');
  const isInlineImage = mime.startsWith('image/') && !isSvg && !isHtml;
  const mode = !opts?.forceDownload && isInlineImage ? 'inline' : 'attachment';

  const raw = filename || 'attachment';
  const fallback = raw.replace(/[^\x20-\x7e]|["\\%]/g, '_') || 'attachment';
  const wellFormed = raw.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  const encoded = encodeURIComponent(wellFormed).replace(
    /['()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${mode}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export interface ImapPoolOptions {
  factory?: ImapClientFactory;
  idleTimeoutMs?: number;
  resolveAccessToken?: (account: ResolvedMailAccount) => Promise<{ accessToken: string; expiresAt: number }>;
  now?: () => number;
}

const IMAP_IDLE_JOB = 'mail.imap.idle';

interface PoolEntry {
  client: ImapClientLike;
  tokenExpiresAt?: number;
}

const TOKEN_RECONNECT_BUFFER_MS = 5 * 60_000;
const defaultFactory: ImapClientFactory = (opts) => new ImapFlow(opts) as unknown as ImapClientLike;

type ImapBuildAccount = Pick<ResolvedMailAccount, 'host' | 'port' | 'secure' | 'user' | 'password' | 'authType'> & {
  id?: string;
  refreshToken?: string;
  accessToken?: string;
};

/** 每账号懒连接 IMAP 池：空闲自动断开、断线自动重连、同账号通过 getMailboxLock 串行 */
export class ImapPool {
  private readonly factory: ImapClientFactory;
  private idleTimeoutMs: number;
  private readonly resolveAccessTokenFn?: (account: ResolvedMailAccount) => Promise<{ accessToken: string; expiresAt: number }>;
  private readonly now: () => number;
  private readonly entries = new Map<string, PoolEntry>();
  private readonly connecting = new Map<string, Promise<PoolEntry>>();

  constructor(opts: ImapPoolOptions = {}) {
    this.factory = opts.factory ?? defaultFactory;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.resolveAccessTokenFn = opts.resolveAccessToken;
    this.now = opts.now ?? (() => Date.now());
  }

  /** 动态调整空闲断开时间（同步间隔变更时由 MailSync 调用） */
  setIdleTimeoutMs(ms: number): void {
    this.idleTimeoutMs = Math.max(DEFAULT_IDLE_TIMEOUT_MS, ms);
    for (const [accountId, entry] of this.entries) {
      this.resetIdleTimer(accountId, entry);
    }
  }

  getIdleTimeoutMs(): number {
    return this.idleTimeoutMs;
  }

  private async buildOptions(
    account: ImapBuildAccount,
    extra?: Partial<ImapFlowOptions>,
  ): Promise<{ opts: ImapFlowOptions; tokenExpiresAt?: number }> {
    if (proxyPending()) await waitProxyReady({ host: account.host });
    const proxy = isProxyLoopback(account.host) ? null : gatewayUrl();
    let auth: ImapFlowOptions['auth'];
    let tokenExpiresAt: number | undefined;
    if (account.authType === 'oauth-ms') {
      let accessToken = account.accessToken;
      if (!accessToken) {
        if (!this.resolveAccessTokenFn || !account.id) {
          throw new Error('缺少 OAuth 访问令牌');
        }
        const resolved = await this.resolveAccessTokenFn(account as ResolvedMailAccount);
        accessToken = resolved.accessToken;
        tokenExpiresAt = resolved.expiresAt;
      }
      auth = {
        user: account.user,
        accessToken,
      };
    } else {
      auth = {
        user: account.user,
        pass: account.password,
      };
    }
    const opts: ImapFlowOptions = {
      host: account.host,
      port: account.port,
      secure: account.secure,
      auth,
      logger: false,
      clientInfo: {
        name: 'Cosyee',
        version: '1.0.0',
      },
      ...extra,
    };
    if (proxy) opts.proxy = proxy;
    return { opts, tokenExpiresAt };
  }

  private resetIdleTimer(accountId: string, entry: PoolEntry): void {
    scheduler.unregister(`${IMAP_IDLE_JOB}:${accountId}`);
    if (this.idleTimeoutMs <= 0) return;
    scheduler.upsertKeyed({
      id: IMAP_IDLE_JOB,
      owner: `imap:${accountId}`,
      title: '关闭空闲 IMAP 连接',
      group: 'mail',
      lane: 'network',
      cost: 'low',
      schedule: { kind: 'once', at: Date.now() + this.idleTimeoutMs },
      run: () => {
        if (this.entries.get(accountId) === entry) return this.closeAccount(accountId);
      },
    }, accountId);
  }

  private async getConnectedEntry(account: ResolvedMailAccount): Promise<PoolEntry> {
    const existing = this.entries.get(account.id);
    const tokenExpiring =
      existing?.tokenExpiresAt !== undefined && this.now() >= existing.tokenExpiresAt - TOKEN_RECONNECT_BUFFER_MS;
    if (existing && existing.client.usable && !tokenExpiring) {
      this.resetIdleTimer(account.id, existing);
      return existing;
    }
    if (existing) {
      if (tokenExpiring) {
        await this.closeAccount(account.id);
      } else {
        this.dropEntry(account.id, existing);
      }
    }

    const inflight = this.connecting.get(account.id);
    if (inflight) return inflight;

    const promise = (async (): Promise<PoolEntry> => {
      const { opts, tokenExpiresAt } = await this.buildOptions(account);
      const client = this.factory(opts);
      // 防止底层的未捕获 error 事件导致进程崩溃
      client.on?.('error', () => {});
      client.on?.('close', () => {
        const cur = this.entries.get(account.id);
        if (cur && cur.client === client) {
          this.dropEntry(account.id, cur);
        }
      });
      try {
        await client.connect();
      } catch (err) {
        if (account.authType === 'oauth-ms') {
          throw new Error(formatImapError(err, { isOAuth: true }));
        }
        throw err;
      }
      const entry: PoolEntry = { client, tokenExpiresAt };
      this.entries.set(account.id, entry);
      this.resetIdleTimer(account.id, entry);
      return entry;
    })();

    this.connecting.set(account.id, promise);
    try {
      return await promise;
    } finally {
      if (this.connecting.get(account.id) === promise) {
        this.connecting.delete(account.id);
      }
    }
  }

  private dropEntry(accountId: string, entry: PoolEntry): void {
    if (this.entries.get(accountId) === entry) {
      scheduler.unregister(`${IMAP_IDLE_JOB}:${accountId}`);
      this.entries.delete(accountId);
    }
  }

  /** 在该账号的邮箱锁内串行执行操作 */
  async withMailboxLock<T>(
    account: ResolvedMailAccount,
    fn: (
      client: ImapClientLike,
      mailbox: { exists: number; uidValidity: string; uidNext?: number; highestModseq?: string },
    ) => Promise<T>,
    reselect = false,
  ): Promise<T> {
    const entry = await this.getConnectedEntry(account);
    const mailboxPath = account.mailbox || 'INBOX';
    let lock: { release(): void } | null = null;
    try {
      const previous = entry.client.mailbox;
      lock = await entry.client.getMailboxLock(mailboxPath);
      let mb = entry.client.mailbox;
      if (reselect) {
        // 同名邮箱的锁会复用旧快照。mailboxOpen 即使同名也会发送 SELECT。
        const client = entry.client as ImapClientLike & Partial<Pick<ImapFlow, 'mailboxOpen'>>;
        if (client.mailboxOpen) {
          mb = await client.mailboxOpen(mailboxPath);
        } else if (mb === previous) {
          // 仅支持加锁时直接返回新快照的简化客户端。
          throw new Error('无法重新选择邮箱，请重试');
        }
        if (!mb || !mb.uidValidity || typeof mb.exists !== 'number') {
          throw new Error('无法核实邮箱状态，请重试');
        }
      }
      const exists = mb && typeof mb.exists === 'number' ? mb.exists : 0;
      const uidValidity = mb && mb.uidValidity !== undefined ? String(mb.uidValidity) : '0';
      const uidNext = mb && typeof mb.uidNext === 'number' ? mb.uidNext : undefined;
      const highestModseq = mb && mb.highestModseq !== undefined ? String(mb.highestModseq) : undefined;
      return await fn(entry.client, { exists, uidValidity, uidNext, highestModseq });
    } catch (err) {
      if (!entry.client.usable) {
        this.dropEntry(account.id, entry);
      }
      throw err;
    } finally {
      lock?.release();
      if (this.entries.get(account.id) === entry) {
        this.resetIdleTimer(account.id, entry);
      }
    }
  }

  /** 测试连接并校验 INBOX 可访问（不入池，测完立即退出） */
  async testConnection(
    account: ImapBuildAccount & {
      mailbox?: string;
    },
  ): Promise<MailTestResult> {
    let client: ImapClientLike | null = null;
    try {
      const { opts } = await this.buildOptions(account, { connectionTimeout: TEST_CONNECT_TIMEOUT_MS });
      client = this.factory(opts);
      client.on?.('error', () => {});
      await client.connect();
      await client.status(account.mailbox || 'INBOX', { messages: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, message: formatImapError(err, { isOAuth: account.authType === 'oauth-ms' }) };
    } finally {
      if (client) {
        try {
          await client.logout();
        } catch {
          try {
            client.close();
          } catch {
            /* 忽略 */
          }
        }
      }
    }
  }

  /** 关闭单个账号的缓存连接 */
  async closeAccount(accountId: string): Promise<void> {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    this.dropEntry(accountId, entry);
    try {
      await entry.client.logout();
    } catch {
      try {
        entry.client.close();
      } catch {
        /* 忽略 */
      }
    }
  }

  /** 关闭所有连接（服务退出时调用） */
  async closeAll(): Promise<void> {
    const ids = [...this.entries.keys()];
    await Promise.all(ids.map((id) => this.closeAccount(id)));
  }
}
