// 传给委派子代理的 skill：按名解析主代理自己的 skill，检查依赖的 MCP，正文附在新会话首条消息末尾。
import fs from 'node:fs';
import path from 'node:path';
import { availableMcpNames, readMainMcpServers } from './mcpSync.js';
import { renderSkillBlock, TASK_SKILL_NOTE, type MentionedSkill } from '../skillMention.js';
import { readSkillContent, splitFrontmatter } from '../skillsDisk.js';
import { parsePackSkill, readPackSkill } from '../pack/subSkill.js';
import { stripEvolveFooter } from '../evolve/skill.js';

/** 内置插件目录里的 skill 名带这个前缀 */
const BUILTIN_PREFIX = 'cosyee:';
const BUILTIN_SHORT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function readBuiltinSkill(name: string, pluginDir: string): MentionedSkill | null {
  const short = name.slice(BUILTIN_PREFIX.length);
  if (!pluginDir || !BUILTIN_SHORT_RE.test(short)) return null;
  const dir = path.resolve(pluginDir, 'skills', short);
  try {
    const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    return { name, body: stripEvolveFooter(splitFrontmatter(text).body), dir };
  } catch {
    return null;
  }
}

/**
 * 按名解析 skill：`cosyee:<短名>` 读内置插件目录；其它名字只认磁盘扫描结果（用户级、项目级、已启用插件）。
 * 名字开头的 / 忽略，重复的只取一次
 */
export function resolveDelegateSkills(
  names: string[],
  o: { configDir: string; cwd: string; pluginDir: string },
): { skills: MentionedSkill[]; unknown: string[] } {
  const skills: MentionedSkill[] = [];
  const unknown: string[] = [];
  const unique = new Set(names.map((n) => n.trim().replace(/^\//, '')).filter(Boolean));
  for (const name of unique) {
    let hit: MentionedSkill | null;
    if (name.startsWith(BUILTIN_PREFIX)) {
      hit = readBuiltinSkill(name, o.pluginDir);
    } else if (parsePackSkill(name)) {
      hit = readPackSkill(name, o.pluginDir);
    } else {
      const s = readSkillContent(name, o.configDir, o.cwd || null);
      hit = s ? { name: s.name, body: s.body, dir: path.resolve(s.dir) } : null;
    }
    if (hit) skills.push(hit);
    else unknown.push(name);
  }
  return { skills, unknown };
}

/** skill 正文里用到、但不在 available 里的 MCP server 名（去重，按出现顺序） */
export function missingMcp(skills: MentionedSkill[], available: Set<string>): string[] {
  const out = new Set<string>();
  for (const s of skills) {
    // server 名取到第一个 __ 为止（后面的工具名里也可能带 __）
    for (const m of s.body.matchAll(/mcp__([A-Za-z0-9_-]+?)__/g)) {
      if (!available.has(m[1]!)) out.add(m[1]!);
    }
  }
  return [...out];
}

/** 把 skill 正文接在任务正文后面（格式同主会话句中引用 skill，说明换成随任务提供） */
export function injectSkills(text: string, skills: MentionedSkill[]): string {
  if (skills.length === 0) return text;
  return `${text}

${renderSkillBlock(skills, TASK_SKILL_NOTE)}`;
}

/**
 * 子代理能用的 MCP server 名（写成工具名里的形式）：主代理已配置、且目标后端能接收的（见 mcpSync）。
 * backendId 不传 = 不按后端过滤
 */
export function syncedMcpNames(o: { cwd: string; accountDir: string | null; backendId?: string }): Set<string> {
  return availableMcpNames(readMainMcpServers(o), o.backendId);
}
