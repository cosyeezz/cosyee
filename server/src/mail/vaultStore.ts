// 基于通用加密存储 VaultService（第二版类型模型）的邮箱账号存储实现：
// 条目类型 mail；label -> f.title；email/host/port/secure/user/mailbox -> p['mail.*']；
// password -> secrets['mail.password']（🔒字段级加密，仅 IMAP 登录时通过 revealParam 读取）；
import crypto from 'node:crypto';
import { hlcMs, type VaultItemView, type VaultService } from '../vault/index.js';
import { HttpError } from '../workspaces.js';
import { MAIL_COLOR_PALETTE, normalizeAuxEmails, type MailAccountStore } from './store.js';
import type { MailAccount, MailAccountInput, MailAuthType, MailRevealField, ResolvedMailAccount } from './types.js';

export const VAULT_TYPE_MAIL = 'mail';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function generateId(): string {
  return crypto.randomBytes(6).toString('base64url');
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasSecretParam(val: unknown): boolean {
  return Boolean(val && typeof val === 'object' && (val as { has?: unknown }).has === true);
}

function normalizeOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function parseAuxEmailsParam(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) return normalizeAuxEmails(raw);
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return normalizeAuxEmails(parsed);
  } catch {
    return undefined;
  }
}

function viewToAccount(v: VaultItemView): MailAccount {
  const p = v.params;
  const u = v.ui;
  const email = typeof p['mail.address'] === 'string' ? p['mail.address'] : '';
  const portRaw = p['mail.port'];
  const port = typeof portRaw === 'number' && Number.isInteger(portRaw) ? portRaw : 993;
  const secureRaw = p['mail.secure'];
  const secure = secureRaw !== false && secureRaw !== 0;
  const colorRaw = u.color;
  const createdRaw = u.createdAt;
  const createdAt =
    typeof createdRaw === 'number' && Number.isFinite(createdRaw)
      ? createdRaw
      : hlcMs(v.createdHlc);
  const authType: MailAuthType = p['mail.authType'] === 'oauth-ms' ? 'oauth-ms' : 'password';
  const needsReauth = p['mail.needsReauth'] === true || p['mail.needsReauth'] === 1;
  const hasWebPassword = hasSecretParam(p['mail.webPassword']);
  const hasRecoveryCodes = hasSecretParam(p['mail.recoveryCodes']);
  const webLoginUrl = normalizeOptionalString(p['mail.webLoginUrl']);
  const webUsername = normalizeOptionalString(p['mail.webUsername']);
  const profile = normalizeOptionalString(p['mail.profile']);
  const otpItemId = normalizeOptionalString(p['mail.otpItemId']);
  const auxEmails = parseAuxEmailsParam(p['mail.auxEmails']);
  const recoveryEmail = normalizeOptionalString(p['mail.recoveryEmail']);
  const keepLoginRaw = p['mail.keepLogin'];
  const keepLogin =
    keepLoginRaw === true || keepLoginRaw === 1
      ? true
      : keepLoginRaw === false || keepLoginRaw === 0
        ? false
        : undefined;
  return {
    id: v.id,
    label: v.title || email,
    email,
    host: typeof p['mail.host'] === 'string' ? p['mail.host'] : '',
    port,
    secure,
    user: typeof p['mail.user'] === 'string' && p['mail.user'] ? p['mail.user'] : email,
    color: typeof colorRaw === 'string' && HEX_COLOR_RE.test(colorRaw) ? colorRaw : MAIL_COLOR_PALETTE[0]!,
    mailbox: typeof p['mail.mailbox'] === 'string' && p['mail.mailbox'] ? p['mail.mailbox'] : 'INBOX',
    createdAt,
    authType,
    needsReauth,
    hasWebPassword,
    hasRecoveryCodes,
    ...(webLoginUrl ? { webLoginUrl } : {}),
    ...(webUsername ? { webUsername } : {}),
    ...(profile ? { profile } : {}),
    ...(otpItemId ? { otpItemId } : {}),
    ...(auxEmails ? { auxEmails } : {}),
    ...(recoveryEmail ? { recoveryEmail } : {}),
    ...(keepLogin !== undefined ? { keepLogin } : {}),
  };
}

export class VaultMailStore implements MailAccountStore {
  constructor(private readonly vault: VaultService) {}

  private pickColor(existingCount: number): string {
    return MAIL_COLOR_PALETTE[existingCount % MAIL_COLOR_PALETTE.length]!;
  }

  private viewToResolved(v: VaultItemView): ResolvedMailAccount {
    const acc = viewToAccount(v);
    const password = this.vault.revealParam(v.id, 'mail.password') ?? '';
    const refreshToken = this.vault.revealParam(v.id, 'mail.refreshToken') ?? undefined;
    return { ...acc, password, ...(refreshToken ? { refreshToken } : {}) };
  }

  /** 对外账号列表（不含密码与密文） */
  list(): MailAccount[] {
    return this.vault
      .listItems({ type: VAULT_TYPE_MAIL })
      .map(viewToAccount)
      .sort((a, b) => a.createdAt - b.createdAt || cmpStr(a.id, b.id));
  }

  /** 读取单个对外账号 */
  get(id: string): MailAccount | null {
    const v = this.vault.getItem(id);
    if (!v || !v.types.includes(VAULT_TYPE_MAIL)) return null;
    return viewToAccount(v);
  }

  /** 读取单个已解密密码的账号（仅服务端内部 IMAP 登录使用） */
  getResolved(id: string): ResolvedMailAccount | null {
    const v = this.vault.getItem(id);
    if (!v || !v.types.includes(VAULT_TYPE_MAIL)) return null;
    return this.viewToResolved(v);
  }

  /** 读取所有已解密密码的账号（仅服务端内部使用） */
  listResolved(): ResolvedMailAccount[] {
    return this.vault
      .listItems({ type: VAULT_TYPE_MAIL })
      .map((v) => this.viewToResolved(v))
      .sort((a, b) => a.createdAt - b.createdAt || cmpStr(a.id, b.id));
  }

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

    const existing = this.vault.listItems({ type: VAULT_TYPE_MAIL });
    const rawColor = input.color?.trim() ?? '';
    const color = HEX_COLOR_RE.test(rawColor) ? rawColor : this.pickColor(existing.length);

    const id = generateId();
    const secrets: Record<string, string | null> = {};
    if (password) secrets['mail.password'] = password;
    if (extra?.refreshToken) secrets['mail.refreshToken'] = extra.refreshToken;
    if (typeof input.webPassword === 'string' && input.webPassword.length > 0) {
      secrets['mail.webPassword'] = input.webPassword;
    }
    if (typeof input.recoveryCodes === 'string' && input.recoveryCodes.length > 0) {
      secrets['mail.recoveryCodes'] = input.recoveryCodes;
    }
    const webLoginUrl = normalizeOptionalString(input.webLoginUrl);
    const webUsername = normalizeOptionalString(input.webUsername);
    const profile = normalizeOptionalString(input.profile);
    const otpItemId = normalizeOptionalString(input.otpItemId);
    const auxEmails = normalizeAuxEmails(input.auxEmails);
    const recoveryEmail = normalizeOptionalString(input.recoveryEmail);
    const params: Record<string, unknown> = {
      'mail.address': email,
      'mail.host': host,
      'mail.port': port,
      'mail.secure': Boolean(input.secure),
      'mail.user': input.user?.trim() || email,
      'mail.mailbox': 'INBOX',
      'mail.authType': authType,
      'mail.needsReauth': false,
    };
    if (webLoginUrl) params['mail.webLoginUrl'] = webLoginUrl;
    if (webUsername) params['mail.webUsername'] = webUsername;
    if (profile) params['mail.profile'] = profile;
    if (otpItemId) params['mail.otpItemId'] = otpItemId;
    if (auxEmails) params['mail.auxEmails'] = JSON.stringify(auxEmails);
    if (recoveryEmail) params['mail.recoveryEmail'] = recoveryEmail;
    if (input.keepLogin !== undefined) params['mail.keepLogin'] = Boolean(input.keepLogin);

    const view = this.vault.putItem(
      id,
      {
        f: { title: input.label?.trim() || email },
        t: { [VAULT_TYPE_MAIL]: 1 },
        p: params,
        u: {
          color,
          createdAt: Date.now(),
        },
      },
      {
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      },
    );
    return viewToAccount(view);
  }

  /** 部分更新账号；password 留空或未传时保持原密码不变 */
  async update(id: string, patch: Partial<MailAccountInput>): Promise<MailAccount> {
    const curView = this.vault.getItem(id);
    if (!curView || !curView.types.includes(VAULT_TYPE_MAIL)) {
      throw new HttpError(404, '未找到该邮箱账号');
    }
    const cur = viewToAccount(curView);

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

    const secrets: Record<string, string | null> = {};
    if (typeof patch.password === 'string' && patch.password.length > 0) {
      secrets['mail.password'] = patch.password;
    }
    if (patch.webPassword === null) {
      secrets['mail.webPassword'] = null;
    } else if (typeof patch.webPassword === 'string' && patch.webPassword.length > 0) {
      secrets['mail.webPassword'] = patch.webPassword;
    }
    if (patch.recoveryCodes === null) {
      secrets['mail.recoveryCodes'] = null;
    } else if (typeof patch.recoveryCodes === 'string' && patch.recoveryCodes.length > 0) {
      secrets['mail.recoveryCodes'] = patch.recoveryCodes;
    }

    const nextAuthType: MailAuthType =
      patch.authType === 'oauth-ms'
        ? 'oauth-ms'
        : patch.authType === 'password'
          ? 'password'
          : (cur.authType ?? 'password');

    const params: Record<string, unknown> = {
      'mail.address': nextEmail,
      'mail.host': nextHost,
      'mail.port': nextPort,
      'mail.secure': patch.secure !== undefined ? Boolean(patch.secure) : cur.secure,
      'mail.user': patch.user !== undefined ? patch.user.trim() || nextEmail : cur.user,
      'mail.mailbox': cur.mailbox,
      'mail.authType': nextAuthType,
      'mail.needsReauth': Boolean(cur.needsReauth),
    };
    if (patch.webLoginUrl !== undefined) {
      params['mail.webLoginUrl'] = normalizeOptionalString(patch.webLoginUrl) ?? null;
    }
    if (patch.webUsername !== undefined) {
      params['mail.webUsername'] = normalizeOptionalString(patch.webUsername) ?? null;
    }
    if (patch.profile !== undefined) params['mail.profile'] = normalizeOptionalString(patch.profile) ?? null;
    if (patch.otpItemId !== undefined) {
      params['mail.otpItemId'] = normalizeOptionalString(patch.otpItemId) ?? null;
    }
    if (patch.auxEmails !== undefined) {
      const nextAux = normalizeAuxEmails(patch.auxEmails);
      params['mail.auxEmails'] = nextAux ? JSON.stringify(nextAux) : null;
    }
    if (patch.recoveryEmail !== undefined) {
      params['mail.recoveryEmail'] = normalizeOptionalString(patch.recoveryEmail) ?? null;
    }
    if (patch.keepLogin !== undefined) {
      params['mail.keepLogin'] = Boolean(patch.keepLogin);
    }

    const view = this.vault.putItem(
      id,
      {
        f: { title: patch.label !== undefined ? patch.label.trim() || nextEmail : cur.label },
        t: { [VAULT_TYPE_MAIL]: 1 },
        p: params,
        u: {
          color: nextColor,
          createdAt: cur.createdAt,
        },
      },
      {
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      },
    );
    return viewToAccount(view);
  }

  /** 更新 OAuth refresh token 并清除 needsReauth 标记 */
  async setRefreshToken(id: string, refreshToken: string): Promise<MailAccount | null> {
    const curView = this.vault.getItem(id);
    if (!curView || !curView.types.includes(VAULT_TYPE_MAIL)) return null;
    const cur = viewToAccount(curView);
    const view = this.vault.putItem(
      id,
      {
        f: { title: cur.label },
        t: { [VAULT_TYPE_MAIL]: 1 },
        p: {
          'mail.address': cur.email,
          'mail.host': cur.host,
          'mail.port': cur.port,
          'mail.secure': cur.secure,
          'mail.user': cur.user,
          ...(cur.webUsername ? { 'mail.webUsername': cur.webUsername } : {}),
          'mail.mailbox': cur.mailbox,
          'mail.authType': 'oauth-ms',
          'mail.needsReauth': false,
        },
        u: {
          color: cur.color,
          createdAt: cur.createdAt,
        },
      },
      {
        secrets: { 'mail.refreshToken': refreshToken },
      },
    );
    return viewToAccount(view);
  }

  /** 更新账号的 needsReauth 状态 */
  async setNeedsReauth(id: string, needsReauth: boolean): Promise<void> {
    const curView = this.vault.getItem(id);
    if (!curView || !curView.types.includes(VAULT_TYPE_MAIL)) return;
    const cur = viewToAccount(curView);
    if (Boolean(cur.needsReauth) === needsReauth) return;
    this.vault.putItem(
      id,
      {
        f: { title: cur.label },
        t: { [VAULT_TYPE_MAIL]: 1 },
        p: {
          'mail.address': cur.email,
          'mail.host': cur.host,
          'mail.port': cur.port,
          'mail.secure': cur.secure,
          'mail.user': cur.user,
          ...(cur.webUsername ? { 'mail.webUsername': cur.webUsername } : {}),
          'mail.mailbox': cur.mailbox,
          'mail.authType': cur.authType ?? 'password',
          'mail.needsReauth': needsReauth,
        },
        u: {
          color: cur.color,
          createdAt: cur.createdAt,
        },
      },
      {
      },
    );
  }

  /** 解密读取单个网页凭据字段（仅服务端 session-only 接口使用） */
  async revealField(id: string, field: MailRevealField): Promise<string | null> {
    const existing = this.vault.getItem(id);
    if (!existing || !existing.types.includes(VAULT_TYPE_MAIL)) return null;
    const key = field === 'webPassword' ? 'mail.webPassword' : 'mail.recoveryCodes';
    const val = this.vault.revealParam(id, key);
    return typeof val === 'string' && val.length > 0 ? val : null;
  }

  /** 删除账号 */
  async remove(id: string): Promise<boolean> {
    const existing = this.vault.getItem(id);
    if (!existing || !existing.types.includes(VAULT_TYPE_MAIL)) return false;
    this.vault.deleteItem(id);
    return true;
  }
}
