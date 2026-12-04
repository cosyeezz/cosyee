// CodeBuddy 网关对外复制用的「共享 key」与内网访问开关。
// - key 是本地随机串（cbk_ 前缀），存 ~/.cosyee/codebuddy-gateway/share-key.json（0600），只经本机接口给桌面客户端
// - 内网访问开关存 tailnet-access.json；没设置过视为关（和 kiro 不同：这是新功能，默认只有本机能用）
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../kiro/sanitize.js';
import { cosyeeHome } from '../paths.js';

export const SHARE_KEY_FILE = 'share-key.json';
export const ACCESS_FILE = 'tailnet-access.json';
export const KEY_PREFIX = 'cbk_';

export function gatewayDataDir(): string {
  return path.join(cosyeeHome(), 'codebuddy-gateway');
}

export function newGatewayKey(): string {
  return KEY_PREFIX + randomBytes(24).toString('hex');
}

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** 定长比较（先哈希成等长再比） */
export function keyEquals(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export class GatewayKeyStore {
  private cached: string | null = null;

  constructor(private readonly dataDir: () => string = gatewayDataDir) {}

  private file(): string {
    return path.join(this.dataDir(), SHARE_KEY_FILE);
  }

  private read(): string | null {
    try {
      const k = asRecord(JSON.parse(fs.readFileSync(this.file(), 'utf8'))).key;
      return typeof k === 'string' && k.startsWith(KEY_PREFIX) && k.length >= 20 ? k : null;
    } catch {
      return null;
    }
  }

  private write(key: string): void {
    writeFileAtomic(this.file(), JSON.stringify({ key }, null, 2) + '\n', 0o600);
    this.cached = key;
  }

  /** 取 key 明文：没有就生成（同步，所以不需要串行） */
  get(): string {
    if (this.cached) return this.cached;
    const cur = this.read();
    if (cur) return (this.cached = cur);
    const key = newGatewayKey();
    this.write(key);
    return key;
  }

  /** 换一把新的，旧 key 立即失效 */
  rotate(): string {
    const key = newGatewayKey();
    this.write(key);
    return key;
  }

  /** 校验请求带来的 key；还没生成过 key 时一律不通过 */
  matches(candidate: string): boolean {
    const cur = this.cached ?? this.read();
    if (!cur) return false;
    this.cached = cur;
    return keyEquals(candidate, cur);
  }

  private accessFile(): string {
    return path.join(this.dataDir(), ACCESS_FILE);
  }

  enabled(): boolean {
    try {
      return asRecord(JSON.parse(fs.readFileSync(this.accessFile(), 'utf8'))).enabled === true;
    } catch {
      return false;
    }
  }

  setEnabled(on: boolean): void {
    writeFileAtomic(this.accessFile(), JSON.stringify({ enabled: on }, null, 2) + '\n', 0o600);
  }
}
