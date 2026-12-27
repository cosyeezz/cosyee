import fs from 'node:fs';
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

/** 异步读某个配置目录的 .claude.json（不阻塞事件循环） */
export async function readClaudeJsonAsync(dir: string | null = activeConfigDir()): Promise<Record<string, unknown> | null> {
  try {
    const j = JSON.parse(await fs.promises.readFile(claudeJsonPath(dir), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
