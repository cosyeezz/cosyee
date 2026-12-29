import fs from 'node:fs';
import crypto from 'node:crypto';
import { activeConfigDir, claudeJsonPath } from './paths.js';

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/** 'pro' / 'max' / 'claude_max_5x' 等 -> 'Pro' / 'Max'；未知返回 null。 */
export function planLabel(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const s = raw.trim().toLowerCase().replace(/^claude[_-]/, '');
  const word = s.split(/[_\-\s]/)[0] ?? '';
  return word ? capitalize(word) : null;
}

/** 从 ~/.claude.json 的 oauthAccount 取显示名；含 '@' 的（像邮箱）不用。 */
export function nameFromOauth(oauth: unknown): string | null {
  if (!oauth || typeof oauth !== 'object') return null;
  const o = oauth as Record<string, unknown>;
  for (const k of ['displayName', 'fullName']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim() && !v.includes('@')) return v.trim();
  }
  return null;
}

/** 读某个配置目录的 .claude.json（dir 为 null = 默认账号），读不到返回 null */
export function readClaudeJson(dir: string | null = activeConfigDir()): Record<string, unknown> | null {
  try {
    const j = JSON.parse(fs.readFileSync(claudeJsonPath(dir), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type LocalIdentity = { uuid: string | null; emailHash: string | null };

export function oauthIdentity(oauth: unknown): LocalIdentity {
  if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) return { uuid: null, emailHash: null };
  const uuid = 'accountUuid' in oauth && typeof oauth.accountUuid === 'string' ? oauth.accountUuid.trim().toLowerCase() : '';
  const email = ('emailAddress' in oauth ? oauth.emailAddress : null) ?? ('email' in oauth ? oauth.email : null);
  const norm = typeof email === 'string' ? email.trim().toLowerCase() : '';
  return { uuid: uuid || null, emailHash: norm ? crypto.createHash('sha256').update(norm).digest('hex') : null };
}

/** 只在本地比较可信身份，显示名不能解除隐藏。 */
export function localHash(info: LocalIdentity): string | null {
  return info.uuid ? crypto.createHash('sha256').update('uuid:' + info.uuid).digest('hex') : info.emailHash;
}

export function stableIdentityFile(st: fs.BigIntStats) {
  const cutoff = BigInt(Date.now() - 2000) * 1_000_000n;
  return !!st.ino && !!st.ctimeNs && st.mtimeNs <= cutoff && st.ctimeNs <= cutoff;
}

export function fileStatStamp(file: string): string {
  try {
    const st = fs.statSync(file, { bigint: true });
    if (!stableIdentityFile(st)) return 'unstable';
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}:${st.dev}`;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'ENOENT' : `ERR:${code ?? 'unknown'}`;
  }
}

// 只缓存身份，不保留项目记录。凭据续期不影响公开身份缓存。
const identities = new Map<string, { stamp: string; hash: string }>();
export function claudeIdentityHash(dir: string | null): string | undefined {
  const file = claudeJsonPath(dir);
  const stamp = fileStatStamp(file);
  const cached = identities.get(file);
  if (cached && cached.stamp === stamp) return cached.hash;
  identities.delete(file);
  if (stamp === 'ENOENT' || stamp.startsWith('ERR:')) return;
  const hash = localHash(oauthIdentity(readClaudeJson(dir)?.oauthAccount));
  if (!hash) return;
  if (stamp === 'unstable' || fileStatStamp(file) !== stamp) return hash;
  if (identities.size >= 512) identities.delete(identities.keys().next().value!);
  identities.set(file, { stamp, hash });
  return hash;
}

/** 异步读某个配置目录的 .claude.json（不阻塞事件循环） */
export async function readClaudeJsonAsync(dir: string | null = activeConfigDir()): Promise<Record<string, unknown> | null> {
  try {
    const j = JSON.parse(await fs.promises.readFile(claudeJsonPath(dir), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
