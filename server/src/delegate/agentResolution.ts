import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HELLO_FULL_SKILL } from '../hello/skill.js';
import type { MentionedSkill } from '../engine/shared/skillMention.js';
import { BUILTIN_AGENTS, type DelegateAgent, resolveAgent } from './agents.js';
import { AUTO_HELLO_AGENTS } from './format.js';
import type { DelegateCtx } from './jobTypes.js';
import { missingMcp, resolveDelegateSkills, syncedMcpNames } from './skillInject.js';

export interface SkillOptions {
  /** 内置插件目录（解析内置 skill 用）；不传用 setDelegatePluginDir 设的进程默认值 */
  pluginDir?: () => string;
  /** 查询指定 skill 在用户设置里是否处于启用状态（非 off）；不传默认启用 */
  isSkillEnabled?: (name: string) => boolean;
  /** Local capability owner issues a metadata version, rechecked just before the first actual send. */
  authorizeSkill?: (name: string, cwd: string) => string | undefined;
}

function isExistingFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function gitOutSync(args: string[], cwd: string): string | null {
  try {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (r.error || r.status !== 0) return null;
    const out = (r.stdout || '').trim();
    return out || null;
  } catch {
    return null;
  }
}

const HELLO_INDEX_CACHE_MAX = 256;
const HELLO_INDEX_CACHE_TTL_MS = 60_000;
const helloIndexCache = new Map<string, { at: number; value: boolean }>();

/** 任务 cwd（或所属 git 主仓库根 / worktree 根）下是否存在 docs/hello/index.md（带短 TTL 缓存，避免每次同步 spawn git） */
function hasHelloIndex(cwd: string): boolean {
  if (!cwd) return false;
  if (isExistingFile(path.join(cwd, 'docs', 'hello', 'index.md'))) return true;
  const now = Date.now();
  const hit = helloIndexCache.get(cwd);
  if (hit && now - hit.at < HELLO_INDEX_CACHE_TTL_MS) {
    helloIndexCache.delete(cwd);
    helloIndexCache.set(cwd, hit);
    return hit.value;
  }
  let value = false;
  if (fs.existsSync(cwd)) {
    const commonRaw =
      gitOutSync(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd) ??
      gitOutSync(['rev-parse', '--git-common-dir'], cwd);
    if (commonRaw) {
      const mainRoot = path.dirname(path.resolve(cwd, commonRaw));
      if (isExistingFile(path.join(mainRoot, 'docs', 'hello', 'index.md'))) value = true;
    }
    if (!value) {
      const topLevel = gitOutSync(['rev-parse', '--show-toplevel'], cwd);
      if (topLevel && isExistingFile(path.join(topLevel, 'docs', 'hello', 'index.md'))) value = true;
    }
  }
  helloIndexCache.delete(cwd);
  helloIndexCache.set(cwd, { at: now, value });
  if (helloIndexCache.size > HELLO_INDEX_CACHE_MAX) {
    const oldest = helloIndexCache.keys().next().value;
    if (oldest !== undefined) helloIndexCache.delete(oldest);
  }
  return value;
}

let defaultPluginDir: (() => string) | undefined;

/** 服务启动时设置进程内所有任务表默认使用的内置插件目录 */
export function setDelegatePluginDir(fn: (() => string) | undefined): void {
  defaultPluginDir = fn;
}

export const DEFAULT_AGENT = BUILTIN_AGENTS.find((a) => a.name === 'general-purpose') ?? BUILTIN_AGENTS[0]!;

export function placeholderAgent(name: string): DelegateAgent {
  const b = BUILTIN_AGENTS.find((a) => a.name === name);
  if (b) return b;
  return { name, description: '', prompt: '', source: 'userSettings', omitClaudeMd: false, omitGitStatus: false };
}

export function resolveRecordedAgent(ctx: DelegateCtx, name: string | undefined): DelegateAgent {
  if (name) {
    const r = resolveAgent(ctx.agents, name);
    if (!('error' in r)) return r;
    return placeholderAgent(name);
  }
  return DEFAULT_AGENT;
}

/**
 * 解析要带给子代理的 skill（调用参数 + 智能体定义，合并去重）；有找不到的名字或缺依赖的 MCP 时返回错误。
 * noAuto：不自动追加项目知识 skill（delegate 的 no_auto_skills，供回放评测做对照；重启恢复时 skillNames 已含当初的追加）
 */
export function resolveSkills(o: SkillOptions, ctx: DelegateCtx, agent: DelegateAgent, requested: string[], noAuto = false): MentionedSkill[] | { error: string } {
  const names = [...requested, ...(agent.skills ?? [])];
  if (o.authorizeSkill && (agent.remote || (ctx.route?.(agent.name)?.backend.id ?? ctx.backend.id) === 'remote')) {
    return names.length ? { error: '未确认远端技能目录与权限，无法发送本机技能' } : [];
  }
  const autoHello =
    !noAuto &&
    AUTO_HELLO_AGENTS.has(agent.name) &&
    (o.isSkillEnabled ? o.isSkillEnabled(HELLO_FULL_SKILL) : true) &&
    !names.some((n) => n.trim().replace(/^\//, '') === HELLO_FULL_SKILL) &&
    hasHelloIndex(ctx.cwd);
  if (autoHello) names.push(HELLO_FULL_SKILL);
  if (names.length === 0) return [];
  const pluginDir = o.pluginDir ?? defaultPluginDir;
  const { skills, unknown, unavailable } = resolveDelegateSkills(names, {
    authorize: o.authorizeSkill,
    configDir: ctx.agents.configDir,
    cwd: ctx.cwd,
    // 取目录会重新生成内置插件：用到内置 skill 时才取
    pluginDir: names.some((n) => n.includes('cosyee:')) ? (pluginDir?.() ?? '') : '',
  });
  if (unavailable?.length) return { error: '委派技能不可用，未启动委派。' };
  const realUnknown = autoHello ? unknown.filter((n) => n !== HELLO_FULL_SKILL) : unknown;
  if (realUnknown.length) {
    return { error: `Unknown skill(s): ${realUnknown.join(', ')}. Pass the exact names of skills available to you; the delegate was not started.` };
  }
  if (missingMcp(skills, new Set()).length === 0) return skills;
  const backendId = ctx.route?.(agent.name)?.backend.id ?? ctx.backend.id;
  const missing = missingMcp(skills, syncedMcpNames({ cwd: ctx.cwd, accountDir: ctx.account?.dir ?? null, backendId }));
  if (missing.length) {
    const users = skills.filter((s) => missingMcp([s], new Set()).some((n) => missing.includes(n))).map((s) => s.name);
    return {
      error: `Skill(s) ${users.join(', ')} need MCP server(s) the delegate does not have: ${missing.join(', ')}. The delegate was not started.`,
    };
  }
  return skills;
}
