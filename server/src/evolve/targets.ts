// 可优化的内置对象清单与文件路径映射（白名单）。
// 明确排除 cosyee:evolve（及 evolve 目录）与校验器本身，避免自我放权。
import fs from 'node:fs';
import path from 'node:path';
import { evolveTargetLabel, type EvolveTarget } from '@cosyee/shared';
import type { ToolDef } from '../delegate/schemaOverride.js';
import { userAssetFiles, userAssetsRoot } from './userAssets.js';

/** 内置 skill 名（cosyee:<name> 中的 <name>）→ assets 目录名；不含 evolve */
export const SKILL_DIR_BY_NAME: Readonly<Record<string, string>> = {
  browser: 'browser',
  video: 'video',
  offices: 'offices',
  toolkit: 'toolkit',
  ship: 'ship',
  '2fa': 'twofa',
  'delegate-probe': 'delegateProbe',
  'builtin-skill-creator': 'builtinSkillCreator',
  'ui-design': 'uiDesign',
};

/** assets 目录名 → 内置 skill 名 */
export const SKILL_NAME_BY_DIR: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SKILL_DIR_BY_NAME).map(([name, dir]) => [dir, name]),
);

export const BUILTIN_AGENT_NAMES = ['Explore', 'Plan', 'general-purpose', 'research', 'verify', 'implement', 'ui-build', 'ui-review'] as const;
export type BuiltinAgentTargetName = (typeof BUILTIN_AGENT_NAMES)[number];

export const OWN_TOOL_NAMES = [
  'delegate',
  'delegate_send',
  'delegate_stop',
  'delegate_result',
  'delegate_agents',
  'request_compaction',
  'report_issue',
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

/** report_issue 工具的出厂定义（延迟加载，不带 ALWAYS_LOAD；供 schema 校验与 MCP 注册共用） */
export const REPORT_ISSUE_TOOL: ToolDef = {
  name: 'report_issue',
  description:
    'Record a recurring or severe issue with a built-in skill, delegate agent, delegate guidance, own MCP tool, or delegate config so it can be reviewed and improved later.',
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description:
          'Built-in target: skill:cosyee:<name>, agent:<name>, delegate:guidance, delegate:progress, tool:<name>, or config:delegate',
      },
      kind: {
        type: 'string',
        enum: [
          'slow_call',
          'stuck',
          'repeat_cmd',
          'retry_loop',
          'redelegated',
          'orphan',
          'long_context',
          'long_job',
          'invalid_override',
          'verify_mismatch',
          'doc_mismatch',
          'over_restrictive',
          'other',
        ],
        description: 'Category of the issue',
      },
      title: {
        type: 'string',
        description: 'Short summary of the problem (max 200 chars)',
      },
      suggestion: {
        type: 'string',
        description: 'Optional concrete suggestion for improving the prompt, doc, schema, or config',
      },
      severe: {
        type: 'boolean',
        description: 'True if severe (wrong result delivered, secret/brand leak, read-only agent wrote files, etc.)',
      },
      evidence_note: {
        type: 'string',
        description: 'Optional factual note or reproduction details (max 500 chars)',
      },
    },
    required: ['target', 'kind', 'title'],
  },
};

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
    if (!isSafeAssetPath(f)) return false;
    return !isBinaryFile(path.join(root, ...f.split('/')));
  });
}

/** 拒绝任何以 evolve 为目标的名字 */
const isEvolveTargetName = (t: string): boolean => /^skill:.*evolve/i.test(t);

export function isBuiltinTarget(t: string): t is EvolveTarget {
  if (!t || isEvolveTargetName(t)) return false;
  if (t.startsWith('skill:cosyee:')) {
    const name = t.slice('skill:cosyee:'.length);
    return Object.hasOwn(SKILL_DIR_BY_NAME, name);
  }
  if (t.startsWith('agent:')) {
    return BUILTIN_AGENT_SET.has(t.slice('agent:'.length));
  }
  if (t === 'delegate:guidance' || t === 'delegate:progress' || t === 'config:delegate') return true;
  if (t.startsWith('tool:')) {
    return OWN_TOOL_SET.has(t.slice('tool:'.length));
  }
  return false;
}

export function targetLabel(t: EvolveTarget): string {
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
  return [];
}

/** 根据相对 assets 根目录的路径反查所属内置对象；不在白名单或为 evolve / 二进制文件时返回 null */
export function targetOfFile(file: string): EvolveTarget | null {
  if (!isSafeAssetPath(file)) return null;
  const slash = file.indexOf('/');
  const dir = file.slice(0, slash);
  if (dir === 'evolve') return null;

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
  return out;
}
