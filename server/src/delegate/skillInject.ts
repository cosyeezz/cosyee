// 传给委派子代理的 skill：按名解析主代理自己的 skill，检查依赖的 MCP，正文附在新会话首条消息末尾。
import fs from 'node:fs';
import path from 'node:path';
import { claudeJsonPath, pathKey } from '../paths.js';
import { renderSkillBlock, TASK_SKILL_NOTE, type MentionedSkill } from '../skillMention.js';
import { readSkillContent, splitFrontmatter } from '../skillsDisk.js';

/** 内置插件目录里的 skill 名带这个前缀 */
const BUILTIN_PREFIX = 'cosyee:';
const BUILTIN_SHORT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function readBuiltinSkill(name: string, pluginDir: string): MentionedSkill | null {
  const short = name.slice(BUILTIN_PREFIX.length);
  if (!pluginDir || !BUILTIN_SHORT_RE.test(short)) return null;
  const dir = path.resolve(pluginDir, 'skills', short);
  try {
    const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    return { name, body: splitFrontmatter(text).body, dir };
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

type Obj = Record<string, unknown>;

const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});

function readJson(file: string): Obj {
  try {
    return asObj(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

/**
 * 同步给子代理的 MCP server 名（写成工具名里的形式）。
 * TODO: 占位实现——这里返回的是主代理已配置的 MCP server（账号 .claude.json 的顶层与当前项目 mcpServers、
 * 项目的 .mcp.json，去掉项目里停用的），并不代表已经同步给了子代理；插件与云端连接器提供的不在内。
 * MCP 同步实现后换成实际同步的名单
 */
export function syncedMcpNames(o: { cwd: string; accountDir: string | null }): Set<string> {
  let json = readJson(claudeJsonPath(o.accountDir));
  // 添加的账号自己没有时从默认账号的配置兜底（与子代理配置空间的同步规则一致）
  const base = o.accountDir ? readJson(claudeJsonPath(null)) : {};
  json = { mcpServers: json.mcpServers ?? base.mcpServers, projects: json.projects ?? base.projects };
  const key = pathKey(o.cwd);
  const project = asObj(Object.entries(asObj(json.projects)).find(([p]) => pathKey(p) === key)?.[1]);
  const disabled = new Set(
    [project.disabledMcpServers, project.disabledMcpjsonServers].flatMap((v) => (Array.isArray(v) ? v : [])),
  );
  const names = [json.mcpServers, project.mcpServers, readJson(path.join(o.cwd, '.mcp.json')).mcpServers].flatMap((v) =>
    Object.keys(asObj(v)),
  );
  return new Set(names.filter((n) => !disabled.has(n)).map((n) => n.replace(/[^A-Za-z0-9_-]/g, '_')));
}
