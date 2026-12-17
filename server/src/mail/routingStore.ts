// 自定义域名邮箱转发（Cloudflare Email Routing）的本地敏感配置：
// API Token 与各域名默认转发邮箱（仅用于新建别名预填）。
// vault 启用时存 vault（Token 字段级加密），否则存本地 0600 文件（照 proxy/kernel/secrets.ts 的降级模式）。
import fs from 'node:fs';
import path from 'node:path';
import type { VaultService } from '../vault/index.js';
import { cosyeeHome } from '../paths.js';

export interface MailRoutingStored {
  apiToken: string;
  defaults: Record<string, string>;
}

export interface MailRoutingStore {
  get(): Promise<MailRoutingStored>;
  setToken(token: string): Promise<void>;
  clearToken(): Promise<void>;
  setDefault(zoneId: string, email: string): Promise<void>;
}

export const VAULT_TYPE_MAIL_ROUTING = 'mail-routing';
const VAULT_ID = 'mail-routing';
const SECRET_KEY = 'mail.routing.apiToken';
const DEFAULTS_KEY = 'mail.routing.defaults';

type VaultLike = Pick<VaultService, 'getItem' | 'putItem' | 'revealParam'>;
export type RoutingVaultHost = VaultLike & Pick<VaultService, 'isEnabled' | 'onEnabled'>;

function emptyStored(): MailRoutingStored {
  return { apiToken: '', defaults: {} };
}

function normalizeDefaults(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key && typeof value === 'string') out[key] = value;
  }
  return out;
}

function normalizeStored(raw: unknown): MailRoutingStored {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStored();
  const obj = raw as Record<string, unknown>;
  return {
    apiToken: typeof obj.apiToken === 'string' ? obj.apiToken : '',
    defaults: normalizeDefaults(obj.defaults),
  };
}

function parseDefaults(raw: unknown): Record<string, string> {
  if (typeof raw === 'string') {
    try {
      return normalizeDefaults(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return normalizeDefaults(raw);
}

/** 默认存储文件：`<cosyeeHome>/mail/routing.json`（与 MailService 默认数据目录一致） */
export function defaultRoutingFile(): string {
  return path.join(cosyeeHome(), 'mail', 'routing.json');
}

export class RoutingStore implements MailRoutingStore {
  private readonly file: string;
  private vaultHost: RoutingVaultHost | null = null;
  private vaultReady = false;

  constructor(opts: { file?: string; vault?: RoutingVaultHost } = {}) {
    this.file = opts.file ?? defaultRoutingFile();
    if (opts.vault) this.attachVault(opts.vault);
  }

  /** vault 创建后挂上；已启用则立即把本地文件迁入 vault，之后启用时自动迁移 */
  attachVault(vault: RoutingVaultHost): void {
    this.vaultHost = vault;
    if (vault.isEnabled()) this.migrateToVault();
    vault.onEnabled(() => {
      this.vaultReady = false;
      this.migrateToVault();
    });
  }

  private isVaultActive(): boolean {
    const vault = this.vaultHost;
    if (!vault || !vault.isEnabled()) return false;
    if (!this.vaultReady) this.migrateToVault();
    return true;
  }

  private migrateToVault(): void {
    if (this.vaultReady) return;
    const vault = this.vaultHost;
    if (!vault || !vault.isEnabled()) return;
    this.vaultReady = true;
    try {
      const fromFile = this.readFile();
      const hasFileData = Boolean(fromFile.apiToken) || Object.keys(fromFile.defaults).length > 0;
      if (!hasFileData) return;
      const existing = this.readVault();
      const merged: MailRoutingStored = {
        apiToken: existing.apiToken || fromFile.apiToken,
        defaults: { ...fromFile.defaults, ...existing.defaults },
      };
      this.writeVault(merged);
      try {
        fs.rmSync(this.file, { force: true });
      } catch {
        // 本地文件删除失败不影响 vault 使用
      }
    } catch (e) {
      this.vaultReady = false;
      throw e;
    }
  }

  private readFile(): MailRoutingStored {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      return normalizeStored(raw);
    } catch {
      return emptyStored();
    }
  }

  private writeFile(value: MailRoutingStored): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  private readVault(): MailRoutingStored {
    const vault = this.vaultHost!;
    const item = vault.getItem(VAULT_ID);
    if (!item || !item.types.includes(VAULT_TYPE_MAIL_ROUTING)) return emptyStored();
    const apiToken = vault.revealParam(VAULT_ID, SECRET_KEY) ?? '';
    return {
      apiToken,
      defaults: parseDefaults(item.params[DEFAULTS_KEY]),
    };
  }

  private writeVault(value: MailRoutingStored): void {
    const vault = this.vaultHost!;
    const defaults = Object.keys(value.defaults).length ? JSON.stringify(value.defaults) : null;
    vault.putItem(
      VAULT_ID,
      {
        f: { title: '邮箱转发 · Cloudflare' },
        t: { [VAULT_TYPE_MAIL_ROUTING]: 1 },
        p: { [DEFAULTS_KEY]: defaults },
      },
      { secrets: { [SECRET_KEY]: value.apiToken || null } },
    );
  }

  private readCurrent(): MailRoutingStored {
    return this.isVaultActive() ? this.readVault() : this.readFile();
  }

  private writeCurrent(value: MailRoutingStored): void {
    if (this.isVaultActive()) this.writeVault(value);
    else this.writeFile(value);
  }

  async get(): Promise<MailRoutingStored> {
    return this.readCurrent();
  }

  async setToken(token: string): Promise<void> {
    const current = this.readCurrent();
    this.writeCurrent({ ...current, apiToken: token });
  }

  clearToken(): Promise<void> {
    const current = this.readCurrent();
    this.writeCurrent({ ...current, apiToken: '' });
    return Promise.resolve();
  }

  setDefault(zoneId: string, email: string): Promise<void> {
    const current = this.readCurrent();
    const defaults = { ...current.defaults };
    if (email) defaults[zoneId] = email;
    else delete defaults[zoneId];
    this.writeCurrent({ ...current, defaults });
    return Promise.resolve();
  }
}

export function createRoutingStore(opts: { file?: string; vault?: RoutingVaultHost } = {}): RoutingStore {
  return new RoutingStore(opts);
}

let defaultStore: RoutingStore | null = null;

export function getDefaultRoutingStore(): RoutingStore {
  if (!defaultStore) defaultStore = new RoutingStore();
  return defaultStore;
}

export function attachMailRoutingVault(vault: RoutingVaultHost): void {
  getDefaultRoutingStore().attachVault(vault);
}

export async function get(): Promise<MailRoutingStored> {
  return getDefaultRoutingStore().get();
}

export async function setToken(token: string): Promise<void> {
  return getDefaultRoutingStore().setToken(token);
}

export async function clearToken(): Promise<void> {
  return getDefaultRoutingStore().clearToken();
}

export async function setDefault(zoneId: string, email: string): Promise<void> {
  return getDefaultRoutingStore().setDefault(zoneId, email);
}
