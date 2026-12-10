// 基于通用加密存储 VaultService 的邮箱账号存储实现（mail.account，proxy 存本机 localFields）
import crypto from 'node:crypto';
import type { VaultRecordView, VaultService } from '../vault/index.js';
import { HttpError } from '../workspaces.js';
import { MAIL_COLOR_PALETTE, type MailAccountStore } from './store.js';
import type { MailAccount, MailAccountInput, ResolvedMailAccount } from './types.js';

export const VAULT_CAT_MAIL_ACCOUNT = 'mail.account';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function generateId(): string {
  return crypto.randomBytes(6).toString('base64url');
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function viewToAccount(v: VaultRecordView): MailAccount {
  const f = v.fields;
  const email = typeof f.email === 'string' ? f.email : '';
  const proxyRaw = v.localFields.proxy;
  const proxy = typeof proxyRaw === 'string' && proxyRaw.trim() ? proxyRaw.trim() : 'auto';
  return {
    id: v.id,
    label: typeof f.label === 'string' && f.label ? f.label : email,
    email,
    host: typeof f.host === 'string' ? f.host : '',
    port: typeof f.port === 'number' && Number.isInteger(f.port) ? f.port : 993,
    secure: f.secure !== false,
    user: typeof f.user === 'string' && f.user ? f.user : email,
    color: typeof f.color === 'string' && HEX_COLOR_RE.test(f.color) ? f.color : MAIL_COLOR_PALETTE[0]!,
    proxy,
    mailbox: typeof f.mailbox === 'string' && f.mailbox ? f.mailbox : 'INBOX',
    createdAt: typeof f.createdAt === 'number' && Number.isFinite(f.createdAt) ? f.createdAt : 0,
  };
}

function viewToResolved(v: VaultRecordView): ResolvedMailAccount {
  const acc = viewToAccount(v);
  const password = typeof v.fields.password === 'string' ? v.fields.password : '';
  return { ...acc, password };
}

export class VaultMailStore implements MailAccountStore {
  constructor(private readonly vault: VaultService) {}

  private pickColor(existingCount: number): string {
    return MAIL_COLOR_PALETTE[existingCount % MAIL_COLOR_PALETTE.length]!;
  }

  /** 对外账号列表（不含密码与密文） */
  list(): MailAccount[] {
    return this.vault
      .list(VAULT_CAT_MAIL_ACCOUNT)
      .map(viewToAccount)
      .sort((a, b) => a.createdAt - b.createdAt || cmpStr(a.id, b.id));
  }

  /** 读取单个对外账号 */
  get(id: string): MailAccount | null {
    const v = this.vault.get(VAULT_CAT_MAIL_ACCOUNT, id);
    return v ? viewToAccount(v) : null;
  }

  /** 读取单个已解密密码的账号（仅服务端内部使用） */
  getResolved(id: string): ResolvedMailAccount | null {
    const v = this.vault.get(VAULT_CAT_MAIL_ACCOUNT, id);
    return v ? viewToResolved(v) : null;
  }

  /** 读取所有已解密密码的账号（仅服务端内部使用） */
  listResolved(): ResolvedMailAccount[] {
    return this.vault
      .list(VAULT_CAT_MAIL_ACCOUNT)
      .map(viewToResolved)
      .sort((a, b) => a.createdAt - b.createdAt || cmpStr(a.id, b.id));
  }

  /** 新增账号（密码存 vault 普通字段，由 vault 加密；proxy 存本机 localFields） */
  async create(input: MailAccountInput): Promise<MailAccount> {
    const email = input.email?.trim() ?? '';
    const host = input.host?.trim() ?? '';
    const port = Number(input.port);
    const password = input.password ?? '';
    if (!email) throw new HttpError(400, '缺少邮箱地址');
    if (!host) throw new HttpError(400, '缺少 IMAP 服务器地址');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '端口号无效');
    if (!password) throw new HttpError(400, '缺少密码或授权码');

    const existing = this.vault.list(VAULT_CAT_MAIL_ACCOUNT);
    const rawColor = input.color?.trim() ?? '';
    const color = HEX_COLOR_RE.test(rawColor) ? rawColor : this.pickColor(existing.length);

    const id = generateId();
    const proxy = input.proxy?.trim() || 'auto';
    const view = this.vault.put(
      VAULT_CAT_MAIL_ACCOUNT,
      id,
      {
        label: input.label?.trim() || email,
        email,
        host,
        port,
        secure: Boolean(input.secure),
        user: input.user?.trim() || email,
        color,
        mailbox: 'INBOX',
        createdAt: Date.now(),
        password,
      },
      { localFields: { proxy } },
    );
    return viewToAccount(view);
  }

  /** 部分更新账号；password 留空或未传时保持原密码不变 */
  async update(id: string, patch: Partial<MailAccountInput>): Promise<MailAccount> {
    const curView = this.vault.get(VAULT_CAT_MAIL_ACCOUNT, id);
    if (!curView) throw new HttpError(404, '未找到该邮箱账号');
    const cur = viewToResolved(curView);

    const nextEmail = patch.email !== undefined ? patch.email.trim() : cur.email;
    const nextHost = patch.host !== undefined ? patch.host.trim() : cur.host;
    const nextPort = patch.port !== undefined ? Number(patch.port) : cur.port;
    if (!nextEmail) throw new HttpError(400, '邮箱地址不能为空');
    if (!nextHost) throw new HttpError(400, 'IMAP 服务器地址不能为空');
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) throw new HttpError(400, '端口号无效');

    const nextColor =
      patch.color !== undefined && HEX_COLOR_RE.test(patch.color.trim())
        ? patch.color.trim()
        : cur.color;

    const nextPassword = typeof patch.password === 'string' && patch.password.length > 0 ? patch.password : cur.password;
    const nextProxy = patch.proxy !== undefined ? patch.proxy.trim() || 'auto' : cur.proxy;

    const view = this.vault.put(
      VAULT_CAT_MAIL_ACCOUNT,
      id,
      {
        label: patch.label !== undefined ? patch.label.trim() || nextEmail : cur.label,
        email: nextEmail,
        host: nextHost,
        port: nextPort,
        secure: patch.secure !== undefined ? Boolean(patch.secure) : cur.secure,
        user: patch.user !== undefined ? patch.user.trim() || nextEmail : cur.user,
        color: nextColor,
        mailbox: cur.mailbox,
        createdAt: cur.createdAt,
        password: nextPassword,
      },
      { localFields: { proxy: nextProxy } },
    );
    return viewToAccount(view);
  }

  /** 删除账号 */
  async remove(id: string): Promise<boolean> {
    const existing = this.vault.get(VAULT_CAT_MAIL_ACCOUNT, id);
    if (!existing) return false;
    this.vault.delete(VAULT_CAT_MAIL_ACCOUNT, id);
    return true;
  }
}
