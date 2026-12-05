// 可优化的内置对象清单与文件路径映射（白名单）。
// 明确排除 cosyee:evolve（及 evolve 目录）与校验器本身，避免自我放权；
// evolve 自身与自装 skill（skill:user:<name>）只作为 list / 评估对象（isEvaluableTarget），不在这份 apply 白名单里。
import fs from 'node:fs';
import path from 'node:path';
import { evolveTargetLabel, type EvolveTarget } from '@cosyee/shared';
import type { SkillTokenBudget } from './budget.js';
import { baseClaudeHome } from '../paths.js';
import { listDiskSkills } from '../skillsDisk.js';
import { helloFiles, listMdFiles, memoryDirs, workspaceByKey } from './roots.js';
import { userAssetFiles, userAssetsRoot } from './userAssets.js';

/** 内置 skill 名（cosyee:<name> 中的 <name>）→ assets 目录名；不含 evolve */
export const SKILL_DIR_BY_NAME: Readonly<Record<string, string>> = {
  browser: 'browser',
  social: 'social',
  video: 'video',
  offices: 'offices',
  toolkit: 'toolkit',
  ship: 'ship',
  '2fa': 'twofa',
  'delegate-probe': 'delegateProbe',
  'builtin-skill-creator': 'builtinSkillCreator',
  'ui-design': 'uiDesign',
  sketch: 'sketchSkill',
  hello: 'hello',
};

/**
 * 内置 skill 的 token 上限（SKILL.md 正文 / 单个 reference / reference 合计，计数见 budget.ts skillTokenUsage）。
 * 取值为登记时的实测值向上取整到 10，只能往下调；/evolve 应用改动时按 skill 汇总校验。
 */
export const SKILL_TOKEN_BUDGETS: Readonly<Record<string, SkillTokenBudget>> = {
  browser: { body: 2690, refEach: 510, refTotal: 630 },
  social: { body: 1980, refEach: 1560, refTotal: 7080 },
  video: { body: 1700, refEach: 780, refTotal: 1160 },
  offices: { body: 1640, refEach: 0, refTotal: 0 },
  toolkit: { body: 1160, refEach: 0, refTotal: 0 },
  ship: { body: 1710, refEach: 0, refTotal: 0 },
  '2fa': { body: 1350, refEach: 0, refTotal: 0 },
  'delegate-probe': { body: 1580, refEach: 0, refTotal: 0 },
  'builtin-skill-creator': { body: 790, refEach: 720, refTotal: 1840 },
  'ui-design': { body: 2690, refEach: 2950, refTotal: 14360 },
  sketch: { body: 2000, refEach: 0, refTotal: 0 },
  hello: { body: 930, refEach: 0, refTotal: 0 },
};

/** assets 目录名 → 内置 skill 名 */
export const SKILL_NAME_BY_DIR: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SKILL_DIR_BY_NAME).map(([name, dir]) => [dir, name]),
);

export const BUILTIN_AGENT_NAMES = ['Explore', 'Plan', 'general-purpose', 'research', 'verify', 'implement', 'ui-review'] as const;
export type BuiltinAgentTargetName = (typeof BUILTIN_AGENT_NAMES)[number];

export const OWN_TOOL_NAMES = [
  'delegate',
  'delegate_send',
  'delegate_stop',
  'delegate_result',
  'delegate_agents',
  'request_compaction',
] as const;
export type OwnToolName = (typeof OWN_TOOL_NAMES)[number];

const DELEGATE_GUIDANCE_FILES: readonly string[] = [
  'delegate/prompts/guidance.md',
  'delegate/prompts/role.md',
  'delegate/prompts/system-notes.md',
];
const DELEGATE_PROGRESS_FILES: readonly string[] = ['delegate/prompts/progress.md'];
const DELEGATE_TOOLS_FILES: readonly string[] = ['delegate/tools.json'];
const DELEGATE_CONFIG_FILES: readonly string[] = ['delegate/config.json'];

const BUILTIN_AGENT_SET: ReadonlySet<string> = new Set(BUILTIN_AGENT_NAMES);
const OWN_TOOL_SET: ReadonlySet<string> = new Set(OWN_TOOL_NAMES);

export interface BuiltinTargetInfo {
  target: EvolveTarget;
  label: string;
  files: string[];
}

function isBinaryFile(fullPath: string): boolean {
  try {
    const fd = fs.openSync(fullPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(8000);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0) return true;
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** 路径必须为 <dir>/<rel>，不含反斜杠、盘符、空段或以点开头的段（过滤 . / .. / .factory / .rendered.json） */
export function isSafeAssetPath(file: string): boolean {
  if (!file || /[\\:]/.test(file)) return false;
  const parts = file.split('/');
  return parts.length >= 2 && parts.every((p) => p.length > 0 && !p.startsWith('.'));
}

function skillTextFiles(dir: string): string[] {
  const root = userAssetsRoot();
  if (!root) return [];
  return userAssetFiles(dir).filter((f) => {
    if (f === 'hello/global.md' || !isSafeAssetPath(f)) return false;
    return !isBinaryFile(path.join(root, ...f.split('/')));
  });
}

/** 拒绝任何以 evolve 为目标的名字 */
const isEvolveTargetName = (t: string): boolean => /^skill:.*evolve/i.test(t);

// ---- 评估对象：evolve 自身与自装 skill ----

export const EVOLVE_TARGET = 'skill:cosyee:evolve';
const EVOLVE_DIR = 'evolve';
export const USER_SKILL_PREFIX = 'skill:user:';
/** 自装 skill 文件在 evolve 文件路径里的前缀：`@userskill/<name>/<rel>` */
export const USER_SKILL_FILE_PREFIX = '@userskill/';

let userSkillConfigDir: (() => string) | null = null;

/** 测试用：指定自装 skill 所在的 Claude 配置目录；传 null 恢复默认（baseClaudeHome） */
export function setUserSkillConfigDir(fn: (() => string) | null): void {
  userSkillConfigDir = fn;
}

/**
 * 自装 skill：<配置目录>/skills/<name>/SKILL.md（skillsDisk 的 userSettings 来源）。
 * 第三方插件 skill 来自 plugins/installed_plugins.json 的 installPath（source = 'plugin'，名字带 `插件名:` 前缀），
 * cosyee 自己的 skill 在 cosyee 插件目录里，不在配置目录的 skills/ 下；两者都不会出现在这里。
 * 项目级 skill（<cwd>/.claude/skills）与云端同步 skill 也不算。
 */
export function listUserSkills(): { name: string; dir: string }[] {
  const configDir = userSkillConfigDir ? userSkillConfigDir() : baseClaudeHome();
  return listDiskSkills(configDir, null)
    .filter((s) => s.source === 'userSettings')
    .map((s) => ({ name: s.name, dir: s.dir }));
}

export function userSkillDir(name: string): string | null {
  return listUserSkills().find((s) => s.name === name)?.dir ?? null;
}

/** `skill:user:<name>` → name；不是自装 skill 对象 id 返回 null */
export function userSkillName(t: string): string | null {
  return t.startsWith(USER_SKILL_PREFIX) && t.length > USER_SKILL_PREFIX.length ? t.slice(USER_SKILL_PREFIX.length) : null;
}

/** 可 list / 评估的对象：全部内置对象 + evolve 自身 + 已装的自装 skill */
export function isEvaluableTarget(t: string): boolean {
  if (isBuiltinTarget(t) || t === EVOLVE_TARGET) return true;
  const name = userSkillName(t);
  return name !== null && userSkillDir(name) !== null;
}

/** 评估对象的文件列表（evolve 自身与自装 skill 的文件只用于读取，apply 不接受 evolve） */
export function evaluableTargetFiles(t: string): string[] {
  if (t === EVOLVE_TARGET) return skillTextFiles(EVOLVE_DIR);
  const name = userSkillName(t);
  if (name !== null) {
    const dir = userSkillDir(name);
    return dir ? listMdFiles(dir).map((rel) => `${USER_SKILL_FILE_PREFIX}${name}/${rel}`) : [];
  }
  return targetFiles(t);
}

/** 评估对象列表（自装 skill 与 evolve 自身；内置对象见 builtinTargets） */
export function evaluableExtraTargets(): BuiltinTargetInfo[] {
  const out: BuiltinTargetInfo[] = [{ target: EVOLVE_TARGET, label: evolveTargetLabel(EVOLVE_TARGET), files: evaluableTargetFiles(EVOLVE_TARGET) }];
  for (const s of listUserSkills()) {
    const target: EvolveTarget = `${USER_SKILL_PREFIX}${s.name}`;
    out.push({ target, label: `自装技能: ${s.name}`, files: evaluableTargetFiles(target) });
  }
  return out;
}

export function isBuiltinTarget(t: string): t is EvolveTarget {
  if (!t || isEvolveTargetName(t)) return false;
  if (t.startsWith('skill:cosyee:')) {
    const name = t.slice('skill:cosyee:'.length);
    return Object.hasOwn(SKILL_DIR_BY_NAME, name);
  }
  if (t.startsWith('agent:')) {
    return BUILTIN_AGENT_SET.has(t.slice('agent:'.length));
  }
  if (t === 'delegate:guidance' || t === 'delegate:progress' || t === 'config:delegate' || t === 'global:injection') {
    return true;
  }
  if (t.startsWith('tool:')) {
    return OWN_TOOL_SET.has(t.slice('tool:'.length));
  }
  if (t.startsWith('hello:')) {
    return workspaceByKey(t.slice('hello:'.length)) !== null;
  }
  if (t.startsWith('memory:')) {
    return workspaceByKey(t.slice('memory:'.length)) !== null;
  }
  return false;
}

export function targetLabel(t: EvolveTarget): string {
  if (t.startsWith('hello:')) {
    const ws = workspaceByKey(t.slice('hello:'.length));
    return evolveTargetLabel(t, ws?.name);
  }
  if (t.startsWith('memory:')) {
    const ws = workspaceByKey(t.slice('memory:'.length));
    return evolveTargetLabel(t, ws?.name);
  }
  return evolveTargetLabel(t);
}

export function targetFiles(t: string): string[] {
  if (!isBuiltinTarget(t)) return [];
  if (t.startsWith('skill:cosyee:')) {
    const dir = SKILL_DIR_BY_NAME[t.slice('skill:cosyee:'.length)];
    return dir ? skillTextFiles(dir) : [];
  }
  if (t.startsWith('agent:')) {
    return [`delegate/prompts/agents/${t.slice('agent:'.length)}.md`];
  }
  if (t === 'delegate:guidance') return [...DELEGATE_GUIDANCE_FILES];
  if (t === 'delegate:progress') return [...DELEGATE_PROGRESS_FILES];
  if (t.startsWith('tool:')) return [...DELEGATE_TOOLS_FILES];
  if (t === 'config:delegate') return [...DELEGATE_CONFIG_FILES];
  if (t === 'global:injection') return ['hello/global.md'];
  if (t.startsWith('hello:')) {
    const wsKey = t.slice('hello:'.length);
    const ws = workspaceByKey(wsKey);
    if (!ws) return [];
    return helloFiles(ws.path).map((rel) => `@hello/${wsKey}/${rel}`);
  }
  if (t.startsWith('memory:')) {
    const wsKey = t.slice('memory:'.length);
    const ws = workspaceByKey(wsKey);
    if (!ws) return [];
    const out: string[] = [];
    for (const { acct, dir, wsKey: dirWsKey } of memoryDirs(ws.path)) {
      for (const rel of listMdFiles(dir)) {
        out.push(`@memory/${dirWsKey}/${acct}/${rel}`);
      }
    }
    return out;
  }
  return [];
}

/** 根据相对 assets 根目录的路径反查所属内置对象；不在白名单或为 evolve / 二进制文件时返回 null */
export function targetOfFile(file: string, opts: { includeEvolve?: boolean } = {}): EvolveTarget | null {
  if (!isSafeAssetPath(file)) return null;
  if (file === 'hello/global.md') return 'global:injection';
  const slash = file.indexOf('/');
  const dir = file.slice(0, slash);
  // evolve 自身只在读取（list / 评估）路径放行，apply 路径一律排除
  if (dir === EVOLVE_DIR) return opts.includeEvolve ? EVOLVE_TARGET : null;

  if (Object.hasOwn(SKILL_NAME_BY_DIR, dir)) {
    const root = userAssetsRoot();
    if (root && isBinaryFile(path.join(root, ...file.split('/')))) return null;
    return `skill:cosyee:${SKILL_NAME_BY_DIR[dir]!}`;
  }

  if (dir === 'delegate') {
    if (DELEGATE_GUIDANCE_FILES.includes(file)) return 'delegate:guidance';
    if (DELEGATE_PROGRESS_FILES.includes(file)) return 'delegate:progress';
    if (DELEGATE_TOOLS_FILES.includes(file)) return 'tool:delegate';
    if (DELEGATE_CONFIG_FILES.includes(file)) return 'config:delegate';
    const m = /^delegate\/prompts\/agents\/([^/]+)\.md$/.exec(file);
    if (m && BUILTIN_AGENT_SET.has(m[1]!)) return `agent:${m[1]!}`;
    return null;
  }

  return null;
}

export function builtinTargets(): BuiltinTargetInfo[] {
  const out: BuiltinTargetInfo[] = [];
  for (const name of Object.keys(SKILL_DIR_BY_NAME)) {
    const target: EvolveTarget = `skill:cosyee:${name}`;
    out.push({ target, label: targetLabel(target), files: targetFiles(target) });
  }
  for (const name of BUILTIN_AGENT_NAMES) {
    const target: EvolveTarget = `agent:${name}`;
    out.push({ target, label: targetLabel(target), files: targetFiles(target) });
  }
  for (const target of ['delegate:guidance', 'delegate:progress'] as const) {
    out.push({ target, label: targetLabel(target), files: targetFiles(target) });
  }
  for (const name of OWN_TOOL_NAMES) {
    const target: EvolveTarget = `tool:${name}`;
    out.push({ target, label: targetLabel(target), files: targetFiles(target) });
  }
  out.push({ target: 'config:delegate', label: targetLabel('config:delegate'), files: targetFiles('config:delegate') });
  out.push({ target: 'global:injection', label: targetLabel('global:injection'), files: targetFiles('global:injection') });
  return out;
}
