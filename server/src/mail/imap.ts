// IMAP 连接池、代理解析、预设配置、消息 ID 编解码与正文解析辅助
import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import type { ParsedMail } from 'mailparser';
import { defaultProxyUrl } from '../android/service.js';
import { readSystemProxy } from '../android/sysproxy.js';
import type {
  ImapClientFactory,
  ImapClientLike,
  MailAddress,
  MailPreset,
  MailProxy,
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
    note: '需开启两步验证后在 https://myaccount.google.com/apppasswords 生成应用密码；Google Workspace 账号可能被管理员禁用 IMAP/应用密码',
    helpUrl: 'https://myaccount.google.com/apppasswords',
  },
  {
    id: 'qq',
    name: 'QQ 邮箱',
    host: 'imap.qq.com',
    port: 993,
    secure: true,
    domains: ['qq.com', 'foxmail.com'],
    note: '在 QQ 邮箱设置 → 账户 → 开启 IMAP 服务后生成授权码',
  },
  {
    id: '163',
    name: '163 邮箱',
    host: 'imap.163.com',
    port: 993,
    secure: true,
    domains: ['163.com'],
    note: '在网易邮箱设置 → POP3/SMTP/IMAP 中开启 IMAP 并生成客户端授权密码',
  },
  {
    id: 'outlook',
    name: 'Outlook / Hotmail',
    host: 'outlook.office365.com',
    port: 993,
    secure: true,
    domains: ['outlook.com', 'hotmail.com', 'live.com'],
    note: '个人 Outlook.com 已停用基本认证，可能不支持',
  },
  {
    id: 'custom',
    name: '自定义 IMAP',
    host: '',
    port: 993,
    secure: true,
    domains: [],
  },
];

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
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

/** 提取 IMAP / 代理 / 网络错误原文（同时保留 responseText 与 message） */
export function formatImapError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err ?? '未知错误');
  const e = err as {
    message?: unknown;
    responseText?: unknown;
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
  if (e._err && typeof e._err === 'object') {
    push(e._err.message);
  }
  return parts.join(' — ') || String(err);
}

/** 解析邮箱账号的代理设置 */
export async function resolveMailProxy(
  proxy: MailProxy,
  deps?: { env?: NodeJS.ProcessEnv; readSystemProxy?: () => Promise<string | null> },
): Promise<string | undefined> {
  const raw = (proxy ?? 'auto').trim();
  if (!raw || raw === 'none') return undefined;
  if (raw === 'auto') {
    const env = deps?.env ?? process.env;
    const sys = await (deps?.readSystemProxy ? deps.readSystemProxy() : readSystemProxy(process.platform));
    return defaultProxyUrl(env, sys) ?? undefined;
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

  return html.replace(/(["'=])cid:([^"'\s>)]+)/gi, (full, prefix: string, cid: string) => {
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

export interface ImapPoolOptions {
  factory?: ImapClientFactory;
  idleTimeoutMs?: number;
  resolveProxy?: (proxy: MailProxy) => Promise<string | undefined>;
}

interface PoolEntry {
  client: ImapClientLike;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const defaultFactory: ImapClientFactory = (opts) => new ImapFlow(opts) as unknown as ImapClientLike;

/** 每账号懒连接 IMAP 池：空闲自动断开、断线自动重连、同账号通过 getMailboxLock 串行 */
export class ImapPool {
  private readonly factory: ImapClientFactory;
  private readonly idleTimeoutMs: number;
  private readonly resolveProxyFn: (proxy: MailProxy) => Promise<string | undefined>;
  private readonly entries = new Map<string, PoolEntry>();
  private readonly connecting = new Map<string, Promise<PoolEntry>>();

  constructor(opts: ImapPoolOptions = {}) {
    this.factory = opts.factory ?? defaultFactory;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.resolveProxyFn = opts.resolveProxy ?? ((p) => resolveMailProxy(p));
  }

  private async buildOptions(
    account: Pick<ResolvedMailAccount, 'host' | 'port' | 'secure' | 'user' | 'password' | 'proxy'>,
    extra?: Partial<ImapFlowOptions>,
  ): Promise<ImapFlowOptions> {
    const proxy = await this.resolveProxyFn(account.proxy);
    const opts: ImapFlowOptions = {
      host: account.host,
      port: account.port,
      secure: account.secure,
      auth: {
        user: account.user,
        pass: account.password,
      },
      logger: false,
      clientInfo: {
        name: 'Cosyee',
        version: '1.0.0',
      },
      ...extra,
    };
    if (proxy) opts.proxy = proxy;
    return opts;
  }

  private resetIdleTimer(accountId: string, entry: PoolEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    if (this.idleTimeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      void this.closeAccount(accountId);
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private async getConnectedEntry(account: ResolvedMailAccount): Promise<PoolEntry> {
    const existing = this.entries.get(account.id);
    if (existing && existing.client.usable) {
      this.resetIdleTimer(account.id, existing);
      return existing;
    }
    if (existing) {
      this.dropEntry(account.id, existing);
    }

    const inflight = this.connecting.get(account.id);
    if (inflight) return inflight;

    const promise = (async (): Promise<PoolEntry> => {
      const opts = await this.buildOptions(account);
      const client = this.factory(opts);
      // 防止底层的未捕获 error 事件导致进程崩溃
      client.on?.('error', () => {});
      client.on?.('close', () => {
        const cur = this.entries.get(account.id);
        if (cur && cur.client === client) {
          this.dropEntry(account.id, cur);
        }
      });
      await client.connect();
      const entry: PoolEntry = { client, idleTimer: null };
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
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.entries.get(accountId) === entry) {
      this.entries.delete(accountId);
    }
  }

  /** 在该账号的邮箱锁内串行执行操作 */
  async withMailboxLock<T>(
    account: ResolvedMailAccount,
    fn: (client: ImapClientLike, mailbox: { exists: number; uidValidity: string }) => Promise<T>,
  ): Promise<T> {
    const entry = await this.getConnectedEntry(account);
    const mailboxPath = account.mailbox || 'INBOX';
    let lock: { release(): void } | null = null;
    try {
      lock = await entry.client.getMailboxLock(mailboxPath);
      const mb = entry.client.mailbox;
      const exists = mb && typeof mb.exists === 'number' ? mb.exists : 0;
      const uidValidity = mb && mb.uidValidity !== undefined ? String(mb.uidValidity) : '0';
      return await fn(entry.client, { exists, uidValidity });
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
    account: Pick<ResolvedMailAccount, 'host' | 'port' | 'secure' | 'user' | 'password' | 'proxy'> & {
      mailbox?: string;
    },
  ): Promise<MailTestResult> {
    let client: ImapClientLike | null = null;
    try {
      const opts = await this.buildOptions(account, { connectionTimeout: TEST_CONNECT_TIMEOUT_MS });
      client = this.factory(opts);
      client.on?.('error', () => {});
      await client.connect();
      await client.status(account.mailbox || 'INBOX', { messages: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, message: formatImapError(err) };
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
