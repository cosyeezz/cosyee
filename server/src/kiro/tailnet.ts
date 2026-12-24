// tailnet 内其它设备访问本机 kiro.rs 用的专用客户端 Key：
// - 不分组（能用全部凭据），与各账号的 Key、系统 Key（id=0）都分开，可以单独轮换
// - 明文只在创建 / 轮换时返回一次，存在服务数据目录的 tailnet-key.json（0600），只经本机接口给桌面客户端
// - 文件里的 id 在服务里已经不存在（服务数据被重置、在管理页面里删掉了）时重新创建
// - 另有内网访问开关（tailnet-access.json），客户端「仅本机 / Tailscale 内网」切换用
import fs from 'node:fs';
import path from 'node:path';
import type { KiroProxyManager } from './proxy.js';
import { adminErrorMessage } from './proxy.js';
import { writeFileAtomic } from './sanitize.js';
import { HttpError } from '../workspaces.js';

export const TAILNET_KEY_FILE = 'tailnet-key.json';
/** 内网访问开关（{ enabled }），关掉后 /kiro/ 转发一律 404，Key 保留 */
export const TAILNET_ACCESS_FILE = 'tailnet-access.json';
const KEY_NAME = 'cosyee tailnet';

interface StoredKey {
  id: number;
  key: string;
}

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export class KiroTailnetKey {
  /** 创建 / 轮换串行，避免并发时建出两把 Key */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly proxy: Pick<KiroProxyManager, 'request'>,
    private readonly dataDir: () => string,
    /** 虚拟机模式不用本机服务，也不改它的持久开关 */
    private readonly disabled?: string,
  ) {}

  private file(): string {
    return path.join(this.dataDir(), TAILNET_KEY_FILE);
  }

  private read(): StoredKey | null {
    try {
      const j = asRecord(JSON.parse(fs.readFileSync(this.file(), 'utf8')));
      return isId(j.id) && typeof j.key === 'string' && j.key ? { id: j.id, key: j.key } : null;
    } catch {
      return null;
    }
  }

  private write(k: StoredKey): void {
    writeFileAtomic(this.file(), JSON.stringify(k, null, 2) + '\n', 0o600);
  }

  private accessFile(): string {
    return path.join(this.dataDir(), TAILNET_ACCESS_FILE);
  }

  /** 内网访问开关：没设置过视为开（保持旧版行为：Tailscale 模式下 /kiro/ 一直可用） */
  enabled(): boolean {
    try {
      return asRecord(JSON.parse(fs.readFileSync(this.accessFile(), 'utf8'))).enabled !== false;
    } catch {
      return true;
    }
  }

  setEnabled(on: boolean): void {
    if (this.disabled) throw new HttpError(409, this.disabled);
    writeFileAtomic(this.accessFile(), JSON.stringify({ enabled: on }, null, 2) + '\n', 0o600);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** 服务里是否还有这个 id 的 Key（列表里的 Key 是打码的，只能按 id 对） */
  private async exists(id: number): Promise<boolean> {
    const r = await this.proxy.request('GET', '/client-keys');
    if (!r.ok) throw new Error(adminErrorMessage(r, `读取客户端 Key 列表失败（HTTP ${r.status}）`));
    const keys = asRecord(r.json).keys;
    return Array.isArray(keys) && keys.some((k) => asRecord(k).id === id);
  }

  private async create(): Promise<StoredKey> {
    const r = await this.proxy.request('POST', '/client-keys', {
      name: KEY_NAME,
      description: 'Cosyee 生成：tailnet 内其它设备访问本机 kiro.rs 用',
    });
    const j = asRecord(r.json);
    if (!r.ok) throw new Error(adminErrorMessage(r, `创建客户端 Key 失败（HTTP ${r.status}）`));
    if (!isId(j.id) || typeof j.key !== 'string' || !j.key) throw new Error('kiro.rs 服务返回的客户端 Key 无效');
    const k = { id: j.id, key: j.key };
    this.write(k);
    return k;
  }

  /** 取 Key 明文：没有或已失效就新建一把 */
  get(): Promise<string> {
    return this.serial(async () => {
      const cur = this.read();
      if (cur && (await this.exists(cur.id))) return cur.key;
      return (await this.create()).key;
    });
  }

  /** 换一把新的：旧明文立即失效 */
  rotate(): Promise<string> {
    return this.serial(async () => {
      const cur = this.read();
      if (!cur) return (await this.create()).key;
      const r = await this.proxy.request('POST', `/client-keys/${cur.id}/rotate`);
      if (r.status === 404) return (await this.create()).key;
      const j = asRecord(r.json);
      if (!r.ok) throw new Error(adminErrorMessage(r, `轮换客户端 Key 失败（HTTP ${r.status}）`));
      if (typeof j.key !== 'string' || !j.key) throw new Error('kiro.rs 服务返回的客户端 Key 无效');
      const k = { id: cur.id, key: j.key };
      this.write(k);
      return k.key;
    });
  }
}
