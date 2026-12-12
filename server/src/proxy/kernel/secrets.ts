// 订阅敏感数据（订阅链接、订阅正文——内含节点密码 / UUID）的存放：vault 启用时放 vault（字段级加密），否则存本地文件（仅当前用户可读）。
// vault 首次启用时把本地文件里的订阅迁进 vault，迁移后删除本地文件（照邮件的迁移做法）。
import fs from 'node:fs';
import path from 'node:path';
import type { VaultService } from '../../vault/index.js';
import { proxyDir } from '../settings.js';

export interface SubscriptionSecret {
  /** 订阅链接；直接粘贴内容的订阅没有 */
  url?: string;
  /** 订阅正文（最近一次拉取或粘贴的原文） */
  body?: string;
}

export interface SecretBackend {
  readonly kind: 'vault' | 'file';
  get(id: string): SubscriptionSecret | null;
  put(id: string, name: string, v: SubscriptionSecret): void;
  delete(id: string): void;
  ids(): string[];
}

export const VAULT_TYPE_PROXY_SUB = 'proxy-subscription';
const VAULT_ID_PREFIX = 'proxy-sub-';

export class FileSecretBackend implements SecretBackend {
  readonly kind = 'file' as const;
  constructor(readonly file: string = path.join(proxyDir(), 'subscriptions.json')) {}

  private read(): Record<string, SubscriptionSecret> {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      return j && typeof j === 'object' ? (j as Record<string, SubscriptionSecret>) : {};
    } catch {
      return {};
    }
  }

  private write(all: Record<string, SubscriptionSecret>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get(id: string): SubscriptionSecret | null {
    return this.read()[id] ?? null;
  }

  put(id: string, _name: string, v: SubscriptionSecret): void {
    const all = this.read();
    all[id] = { ...(v.url ? { url: v.url } : {}), ...(v.body ? { body: v.body } : {}) };
    this.write(all);
  }

  delete(id: string): void {
    const all = this.read();
    if (!(id in all)) return;
    delete all[id];
    this.write(all);
  }

  ids(): string[] {
    return Object.keys(this.read());
  }

  /** 迁移完成后删除本地文件 */
  remove(): void {
    fs.rmSync(this.file, { force: true });
  }
}

type VaultLike = Pick<VaultService, 'getItem' | 'putItem' | 'deleteItem' | 'listItems' | 'revealParam'>;

export class VaultSecretBackend implements SecretBackend {
  readonly kind = 'vault' as const;
  constructor(private readonly vault: VaultLike) {}

  get(id: string): SubscriptionSecret | null {
    const vid = VAULT_ID_PREFIX + id;
    const item = this.vault.getItem(vid);
    if (!item || !item.types.includes(VAULT_TYPE_PROXY_SUB)) return null;
    const url = this.vault.revealParam(vid, 'proxy.url') ?? undefined;
    const body = this.vault.revealParam(vid, 'proxy.body') ?? undefined;
    return { ...(url ? { url } : {}), ...(body ? { body } : {}) };
  }

  put(id: string, name: string, v: SubscriptionSecret): void {
    this.vault.putItem(
      VAULT_ID_PREFIX + id,
      { f: { title: `代理订阅 · ${name}` }, t: { [VAULT_TYPE_PROXY_SUB]: 1 }, p: { 'proxy.subId': id } },
      { secrets: { 'proxy.url': v.url ?? null, 'proxy.body': v.body ?? null } },
    );
  }

  delete(id: string): void {
    const vid = VAULT_ID_PREFIX + id;
    if (this.vault.getItem(vid)) this.vault.deleteItem(vid);
  }

  ids(): string[] {
    return this.vault
      .listItems({ type: VAULT_TYPE_PROXY_SUB })
      .map((v) => (typeof v.params['proxy.subId'] === 'string' ? (v.params['proxy.subId'] as string) : ''))
      .filter(Boolean);
  }
}

type VaultHost = VaultLike & Pick<VaultService, 'isEnabled' | 'onEnabled'>;

/** 按 vault 状态切换后端；vault 首次启用时迁移本地文件 */
export class SubscriptionSecrets {
  private backend: SecretBackend;
  private readonly file: FileSecretBackend;
  private vault: VaultHost | null = null;
  private onSwitched?: () => void;

  constructor(file?: FileSecretBackend) {
    this.file = file ?? new FileSecretBackend();
    this.backend = this.file;
  }

  /** vault 在代理服务之后创建，创建后再挂上；已启用则立即迁移 */
  attachVault(vault: VaultHost, onSwitched?: () => void): void {
    this.vault = vault;
    this.onSwitched = onSwitched;
    vault.onEnabled(() => this.migrate());
  }

  get kind(): 'vault' | 'file' {
    return this.backend.kind;
  }

  get(id: string): SubscriptionSecret | null {
    return this.backend.get(id);
  }

  put(id: string, name: string, v: SubscriptionSecret): void {
    this.backend.put(id, name, v);
  }

  delete(id: string): void {
    this.backend.delete(id);
  }

  migrate(): void {
    const vault = this.vault;
    if (!vault || !vault.isEnabled() || this.backend.kind === 'vault') return;
    const target = new VaultSecretBackend(vault);
    const ids = this.file.ids();
    for (const id of ids) {
      const v = this.file.get(id);
      if (v && !target.get(id)) target.put(id, id, v);
    }
    this.backend = target;
    if (ids.length) {
      this.file.remove();
      console.log(`[proxy] 已把 ${ids.length} 条代理订阅迁入 vault`);
    }
    this.onSwitched?.();
  }
}
