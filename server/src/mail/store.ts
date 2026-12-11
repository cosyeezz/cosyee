// 邮箱账号持久化存储：本地随机 256-bit 密钥 + accounts.json（密码以 AES-256-GCM 密文保存）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../workspaces.js';
import { decodeKey, decryptString, encodeKey, encryptString, generateKey } from './crypto.js';
import type { MailAccount, MailAccountInput, MailAuthType, ResolvedMailAccount, StoredMailAccount } from './types.js';

/** 默认账号颜色调色板 */
export const MAIL_COLOR_PALETTE: readonly string[] = [
  '#4f86f7',
  '#e5534b',
  '#3fb950',
  '#d29922',
  '#a371f7',
  '#db61a2',
  '#2da44e',
  '#f78166',
];

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

let atomicSeq = 0;

/** 原子写文件（临时文件 + rename，非 Windows 设 0600 权限） */
async function writeFileAtomic(file: string, content: string): Promise<void> {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(dir, 0o700).catch(() => {});
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.${++atomicSeq}.tmp`;
  await fs.promises.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.promises.chmod(tmp, 0o600).catch(() => {});
  }
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(tmp, file);
      return;
    } catch (e) {
      if (i >= 5) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, 30 * (i + 1)));
    }
  }
}

function stripSecret(rec: StoredMailAccount): MailAccount {
  return {
    id: rec.id,
    label: rec.label,
    email: rec.email,
    host: rec.host,
    port: rec.port,
    secure: rec.secure,
    user: rec.user,
    color: rec.color,
    proxy: rec.proxy,
    mailbox: rec.mailbox,
    createdAt: rec.createdAt,
    authType: rec.authType === 'oauth-ms' ? 'oauth-ms' : 'password',
    needsReauth: Boolean(rec.needsReauth),
  };
}

function generateId(): string {
  return crypto.randomBytes(6).toString('base64url');
}

/** 邮箱账号存储接口：旧实现为 MailStore（accounts.json + 本机密钥），新实现为 VaultMailStore（加密 vault） */
export interface MailAccountStore {
  list(): MailAccount[];
  get(id: string): MailAccount | null;
  getResolved(id: string): ResolvedMailAccount | null;
  listResolved(): ResolvedMailAccount[];
  create(input: MailAccountInput, extra?: { refreshToken?: string }): Promise<MailAccount>;
  update(id: string, patch: Partial<MailAccountInput>): Promise<MailAccount>;
  setRefreshToken(id: string, refreshToken: string): Promise<MailAccount | null>;
  setNeedsReauth(id: string, needsReauth: boolean): Promise<void>;
  remove(id: string): Promise<boolean>;
}

export class MailStore implements MailAccountStore {
  private readonly dir: string;
  private readonly keyFile: string;
  private readonly accountsFile: string;
  private key: Buffer | null = null;
  private accounts: StoredMailAccount[] | null = null;

  constructor(dataDir: string) {
    this.dir = dataDir;
    this.keyFile = path.join(dataDir, 'key');
    this.accountsFile = path.join(dataDir, 'accounts.json');
  }

  private ensureKeySync(): Buffer {
    if (this.key) return this.key;
    if (fs.existsSync(this.keyFile)) {
      const raw = fs.readFileSync(this.keyFile, 'utf8');
      this.key = decodeKey(raw);
      return this.key;
    }
    const key = generateKey();
    fs.mkdirSync(this.dir, { recursive: true });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.dir, 0o700);
      } catch {
        /* 忽略权限设置失败 */
      }
    }
    fs.writeFileSync(this.keyFile, `${encodeKey(key)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.keyFile, 0o600);
      } catch {
        /* 忽略 */
      }
    }
    this.key = key;
    return key;
  }

  private loadAccounts(): StoredMailAccount[] {
    if (this.accounts) return this.accounts;
    if (!fs.existsSync(this.accountsFile)) {
      this.accounts = [];
      return this.accounts;
    }
    try {
      const raw = fs.readFileSync(this.accountsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.accounts = parsed as StoredMailAccount[];
        return this.accounts;
      }
    } catch {
      /* 文件损坏时视为无账号，避免启动崩溃 */
    }
    this.accounts = [];
    return this.accounts;
  }

  private async saveAccounts(list: StoredMailAccount[]): Promise<void> {
    this.accounts = list;
    await writeFileAtomic(this.accountsFile, JSON.stringify(list, null, 2) + '\n');
  }

  private pickColor(existing: readonly StoredMailAccount[]): string {
    return MAIL_COLOR_PALETTE[existing.length % MAIL_COLOR_PALETTE.length]!;
  }

  /** 对外账号列表（不含密码与密文） */
  list(): MailAccount[] {
    return this.loadAccounts().map(stripSecret);
  }

  /** 读取单个对外账号 */
  get(id: string): MailAccount | null {
    const rec = this.loadAccounts().find((a) => a.id === id);
    return rec ? stripSecret(rec) : null;
  }

  /** 读取单个已解密凭据的账号（仅服务端内部使用） */
  getResolved(id: string): ResolvedMailAccount | null {
    const rec = this.loadAccounts().find((a) => a.id === id);
    if (!rec) return null;
    const key = this.ensureKeySync();
    return {
      ...stripSecret(rec),
      password: rec.secret ? decryptString(rec.secret, key) : '',
      ...(rec.refreshTokenSecret ? { refreshToken: decryptString(rec.refreshTokenSecret, key) } : {}),
    };
  }

  /** 读取所有已解密凭据的账号（仅服务端内部使用） */
  listResolved(): ResolvedMailAccount[] {
    const list = this.loadAccounts();
    if (list.length === 0) return [];
    const key = this.ensureKeySync();
    return list.map((rec) => ({
      ...stripSecret(rec),
      password: rec.secret ? decryptString(rec.secret, key) : '',
      ...(rec.refreshTokenSecret ? { refreshToken: decryptString(rec.refreshTokenSecret, key) } : {}),
    }));
  }

  /** 新增账号并加密落盘 */
  async create(input: MailAccountInput, extra?: { refreshToken?: string }): Promise<MailAccount> {
    const email = input.email?.trim() ?? '';
    const host = input.host?.trim() ?? '';
    const port = Number(input.port);
    const authType: MailAuthType = input.authType === 'oauth-ms' ? 'oauth-ms' : 'password';
    const password = input.password ?? '';
    if (!email) throw new HttpError(400, '缺少邮箱地址');
    if (!host) throw new HttpError(400, '缺少 IMAP 服务器地址');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, '端口号无效');
    if (authType !== 'oauth-ms' && !password) throw new HttpError(400, '缺少密码或授权码');

    const key = this.ensureKeySync();
    const list = [...this.loadAccounts()];
    const rawColor = input.color?.trim() ?? '';
    const color = HEX_COLOR_RE.test(rawColor) ? rawColor : this.pickColor(list);

    const record: StoredMailAccount = {
      id: generateId(),
      label: input.label?.trim() || email,
      email,
      host,
      port,
      secure: Boolean(input.secure),
      user: input.user?.trim() || email,
      color,
      proxy: input.proxy?.trim() || 'auto',
      mailbox: 'INBOX',
      createdAt: Date.now(),
      authType,
      needsReauth: false,
      ...(password ? { secret: encryptString(password, key) } : {}),
      ...(extra?.refreshToken ? { refreshTokenSecret: encryptString(extra.refreshToken, key) } : {}),
    };
    list.push(record);
    await this.saveAccounts(list);
    return stripSecret(record);
  }

  /** 部分更新账号；password 留空或未传时保持原密码不变 */
  async update(id: string, patch: Partial<MailAccountInput>): Promise<MailAccount> {
    const list = [...this.loadAccounts()];
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) throw new HttpError(404, '未找到该邮箱账号');

    const cur = list[idx]!;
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

    let nextSecret = cur.secret;
    if (typeof patch.password === 'string' && patch.password.length > 0) {
      const key = this.ensureKeySync();
      nextSecret = encryptString(patch.password, key);
    }

    const nextAuthType: MailAuthType =
      patch.authType === 'oauth-ms'
        ? 'oauth-ms'
        : patch.authType === 'password'
          ? 'password'
          : cur.authType === 'oauth-ms'
            ? 'oauth-ms'
            : 'password';

    const updated: StoredMailAccount = {
      ...cur,
      label: patch.label !== undefined ? patch.label.trim() || nextEmail : cur.label,
      email: nextEmail,
      host: nextHost,
      port: nextPort,
      secure: patch.secure !== undefined ? Boolean(patch.secure) : cur.secure,
      user: patch.user !== undefined ? patch.user.trim() || nextEmail : cur.user,
      color: nextColor,
      proxy: patch.proxy !== undefined ? patch.proxy.trim() || 'auto' : cur.proxy,
      authType: nextAuthType,
      ...(nextSecret ? { secret: nextSecret } : {}),
    };
    list[idx] = updated;
    await this.saveAccounts(list);
    return stripSecret(updated);
  }

  /** 更新 OAuth refresh token 并清除 needsReauth 标记 */
  async setRefreshToken(id: string, refreshToken: string): Promise<MailAccount | null> {
    const list = [...this.loadAccounts()];
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const key = this.ensureKeySync();
    const cur = list[idx]!;
    const updated: StoredMailAccount = {
      ...cur,
      authType: 'oauth-ms',
      needsReauth: false,
      refreshTokenSecret: encryptString(refreshToken, key),
    };
    list[idx] = updated;
    await this.saveAccounts(list);
    return stripSecret(updated);
  }

  /** 更新账号的 needsReauth 状态 */
  async setNeedsReauth(id: string, needsReauth: boolean): Promise<void> {
    const list = [...this.loadAccounts()];
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return;
    const cur = list[idx]!;
    if (Boolean(cur.needsReauth) === needsReauth) return;
    list[idx] = { ...cur, needsReauth };
    await this.saveAccounts(list);
  }

  /** 删除账号 */
  async remove(id: string): Promise<boolean> {
    const list = this.loadAccounts();
    const next = list.filter((a) => a.id !== id);
    if (next.length === list.length) return false;
    await this.saveAccounts(next);
    return true;
  }
}
