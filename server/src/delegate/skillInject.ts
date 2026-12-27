// 传给委派子代理的 skill：按名解析主代理自己的 skill，检查依赖的 MCP，正文附在新会话首条消息末尾。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { availableMcpNames, readMainMcpServers } from './mcpSync.js';
import { renderSkillBlock, TASK_SKILL_NOTE, type MentionedSkill } from '../engine/shared/skillMention.js';
import { readSkillContent, splitFrontmatter } from '../skillsDisk.js';
import { parsePackSkill, readPackSkill } from '../pack/subSkill.js';
import { stripEvolveFooter } from '../evolve/skill.js';
import { userAssetsRoot } from '../evolve/userAssets.js';
import { helloWrapperPath } from '../hello/skill.js';

/** 内置插件目录里的 skill 名带这个前缀 */
const BUILTIN_PREFIX = 'cosyee:';
const BUILTIN_SHORT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const BANG_RE = /(^|\s)!`([^`\r\n]+)`/g;
const BANG_TIMEOUT_MS = 5000;

let gitBashSyncCache: string | null | undefined;

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 同步查找 Windows 上的 Git Bash（逻辑同 exec.ts 的 findGitBash，避免误用 WSL 的 System32\bash.exe） */
function findGitBashSync(): string | null {
  if (gitBashSyncCache !== undefined) return gitBashSyncCache;
  const env = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (env && isFile(env)) return (gitBashSyncCache = env);
  const gits: string[] = [];
  try {
    const r = spawnSync('where', ['git'], { windowsHide: true, timeout: 3000, encoding: 'utf8' });
    if (!r.error && r.status === 0 && r.stdout) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const t = line.trim();
        if (t) gits.push(t);
      }
    }
  } catch { /* ignore */ }
  const candidates = gits.flatMap((g) => {
    const root = path.resolve(path.dirname(g), '..');
    return [path.join(root, 'bin', 'bash.exe'), path.join(root, 'usr', 'bin', 'bash.exe')];
  });
  for (const base of [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
  ]) {
    if (base) candidates.push(path.join(base, 'Git', 'bin', 'bash.exe'));
  }
  gitBashSyncCache = candidates.find(isFile) ?? null;
  return gitBashSyncCache;
}

/** 简单命令行分词（供 Windows 找不到 Git Bash 时退回直接用 node 执行） */
function splitCmdArgs(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function runBangCommand(cmd: string, cwd: string, timeout: number): string {
  const formatOut = (r: { error?: Error; status: number | null; stdout?: string | null }): string => {
    if (r.error || r.status !== 0) return '';
    return (r.stdout ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  };
  try {
    if (cmd.startsWith('node "')) {
      return formatOut(spawnSync('node', splitCmdArgs(cmd).slice(1), { cwd, encoding: 'utf8', timeout, windowsHide: true }));
    }
    if (process.platform === 'win32') {
      const bash = findGitBashSync();
      if (bash) {
        return formatOut(spawnSync(bash, ['--noprofile', '--norc', '-c', cmd], { cwd, encoding: 'utf8', timeout, windowsHide: true }));
      }
      const tokens = splitCmdArgs(cmd);
      const exe = tokens[0];
      if (!exe) return '';
      const mjs =
        (exe.endsWith('.mjs') || exe.endsWith('.js')) && isFile(exe)
          ? exe
          : isFile(`${exe}.mjs`)
            ? `${exe}.mjs`
            : path.join(path.dirname(exe), 'cosyee-hello.mjs');
      if (!isFile(mjs)) return '';
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
      if (!env.COSYEE_USER_ASSETS_ROOT) {
        const assets = userAssetsRoot();
        if (assets) env.COSYEE_USER_ASSETS_ROOT = assets;
      }
      return formatOut(spawnSync(process.execPath, [mjs, ...tokens.slice(1)], { cwd, env, encoding: 'utf8', timeout, windowsHide: true }));
    }
    return formatOut(spawnSync('/bin/sh', ['-c', cmd], { cwd, encoding: 'utf8', timeout, windowsHide: true }));
  } catch {
    return '';
  }
}

/**
 * 展开正文里匹配 allow 的 !`…` 命令（仅行首或空白后的 !`…`）：
 * 在 o.cwd 下执行，超时 5s，失败或超时替换为空字符串；不匹配 allow 的原样保留。
 */
export function expandBangLines(body: string, o: { cwd: string; allow: RegExp; timeoutMs?: number }): string {
  if (!body.includes('!`')) return body;
  const timeout = o.timeoutMs ?? BANG_TIMEOUT_MS;
  return body.replace(BANG_RE, (match, lead: string, rawCmd: string) => {
    const cmd = rawCmd.trim();
    if (!cmd || !o.allow.test(cmd)) return match;
    return `${lead}${runBangCommand(cmd, o.cwd, timeout)}`;
  });
}

function helloAllowRegex(pluginDir: string): RegExp {
  const wrapper = helloWrapperPath(pluginDir).replace(/\\/g, '/');
  const escaped = wrapper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:node "${escaped}\\.mjs"|${escaped}|'${escaped}')(?:\\s|$)`);
}

function readBuiltinSkill(name: string, pluginDir: string, cwd: string): MentionedSkill | null {
  const short = name.slice(BUILTIN_PREFIX.length);
  if (!pluginDir || !BUILTIN_SHORT_RE.test(short)) return null;
  const dir = path.resolve(pluginDir, 'skills', short);
  try {
    const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    // 只去旧版通用「问题记录」页脚；纳入成长的「上报」页脚保留（只读子代理也要按它上报）
    let body = stripEvolveFooter(splitFrontmatter(text).body, { legacyOnly: true });
    if (cwd) {
      body = expandBangLines(body, { cwd, allow: helloAllowRegex(pluginDir) });
    }
    return { name, body, dir };
  } catch {
    return null;
  }
}

/**
 * 按名解析 skill：`cosyee:<短名>` 读内置插件目录；其它名字只认两处共享根。
 * 名字开头的 / 忽略，重复的只取一次
 */
export function resolveDelegateSkills(
  names: string[],
  o: { configDir: string; cwd: string; pluginDir: string; authorize?: (name: string, cwd: string) => string | undefined },
): { skills: MentionedSkill[]; unknown: string[]; unavailable?: string[] } {
  const skills: MentionedSkill[] = [];
  const unavailable: string[] = [];
  const unknown: string[] = [];
  const unique = new Set(names.map((n) => n.trim().replace(/^\//, '')).filter(Boolean));
  for (const name of unique) {
    let version: string | undefined;
    if (o.authorize) {
      try {
        version = o.authorize(name, o.cwd);
      } catch { /* 授权异常按拒绝处理，不透出异常详情。 */ }
      if (!version) {
        // 保留 unknown 契约；未授权时不探测技能是否存在。
        unknown.push(name);
        unavailable.push(name);
        continue;
      }
    }
    let hit: MentionedSkill | null;
    if (name.startsWith(BUILTIN_PREFIX)) {
      hit = readBuiltinSkill(name, o.pluginDir, o.authorize ? '' : o.cwd);
    } else if (parsePackSkill(name)) {
      hit = readPackSkill(name, o.pluginDir);
    } else {
      const s = readSkillContent(name, o.configDir, o.cwd || null);
      hit = s ? { name: s.name, body: s.body, dir: path.resolve(s.dir) } : null;
    }
    if (hit) skills.push(version ? {...hit, capabilityVersion:version} : hit);
    else unknown.push(name);
  }
  return { skills, unknown, ...(unavailable.length ? { unavailable } : {}) };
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
