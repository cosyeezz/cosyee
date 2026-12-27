// 管理包的子 skill 按名读取：`<包>:<子skill>`（如 offices:xlsx）→ <插件目录>/packs/<包>/<子skill>/SKILL.md。
// 子 skill 不在 skills/ 下，模型和 / 菜单都看不到；句中写 /offices:xlsx 或委派时点名才把正文附上。
import fs from 'node:fs';
import path from 'node:path';
import type { MentionedSkill } from '../engine/shared/skillMention.js';
import { splitFrontmatter } from '../skillsDisk.js';

export const PACK_IDS = ['offices', 'toolkit'] as const;
const SUB_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** `offices:xlsx` → { pack, sub }；不是管理包子 skill 的名字返回 null */
export function parsePackSkill(name: string): { pack: string; sub: string } | null {
  const m = /^([a-z]+):(.+)$/.exec(name.trim().replace(/^\//, ''));
  if (!m || !(PACK_IDS as readonly string[]).includes(m[1]!) || !SUB_RE.test(m[2]!)) return null;
  return { pack: m[1]!, sub: m[2]! };
}

/** 读子 skill 正文；没下载或名字不对返回 null */
export function readPackSkill(name: string, pluginDir: string | null | undefined): MentionedSkill | null {
  const p = parsePackSkill(name);
  if (!p || !pluginDir) return null;
  const dir = path.resolve(pluginDir, 'packs', p.pack, p.sub);
  try {
    const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    return { name: `${p.pack}:${p.sub}`, body: splitFrontmatter(text).body, dir };
  } catch {
    return null;
  }
}
