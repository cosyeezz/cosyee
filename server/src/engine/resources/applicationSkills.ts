import { createHash } from 'node:crypto';
import { beginSpan } from '../../observability/host.js';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_SKILLS, skillBase, type EngineSkillInfo, type SkillMode } from '@cosyee/shared';
import type { ResourceRequest } from '../contract.js';
import { readText, type Json, type ResourceWatch } from './files.js';
import { localShared } from '../../capabilities/skills.js';
import { frontmatterDescription, splitFrontmatter } from '../../capabilities/frontmatter.js';

const manual = new Set(['cosyee:2fa', 'cosyee:delegate-probe', 'cosyee:builtin-skill-creator', 'cosyee:engine-onboarding']);
const overlap: Record<string, string[]> = {
  'cosyee:offices': ['docx', 'pdf', 'pptx', 'xlsx', 'markitdown', 'mineru'],
  'cosyee:toolkit': ['find-docs', 'context7', 'tailscale-direct', 'android-mirror'],
  'cosyee:browser': ['agent-browser'],
  'cosyee:ui-design': ['interaction-motion', 'impeccable', 'frontend-design'],
  'cosyee:evolve': ['skill-creator'],
};
const unavailable = new Set([
  'built-in-browser', 'chrome-browser', 'computer-use', 'import-memory', 'docs', 'google-workspace',
  'morning', 'setup-writing-style', 'artifact-emulator',
]);

const validName = /^[A-Za-z0-9._:@+/-]{1,200}$/;
const maxBytes = 2 * 1024 * 1024;

// 与 pack/subSkill.ts 同步。旧读取器经 skillsDisk 引入 workspaces，且同步读盘。
export const packIds = ['offices', 'toolkit'];

export function parsePackSkill(id: string) {
  const match = /^\/?([a-z]+):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/.exec(id.trim());
  if (!match || !packIds.includes(match[1])) return null;
  return { pack: match[1], sub: match[2] };
}

interface DiskSkill {
  name: string;
  dir: string;
  source: EngineSkillInfo['source'];
  description?: string;
  digest: string;
}

export interface SkillSettings {
  overrides?: Record<string, SkillMode>;
  /** undefined 表示尚未采集过，[] 表示采集过、当时没有外部 Skill。 */
  seen?: readonly string[];
  seedSeen?(names: string[]): void;
}

export interface SkillRoots {
  pluginDir: string;
  configDir: string;
}

function split(text: string) {
  const { head, body } = splitFrontmatter(text);
  return { body, description: frontmatterDescription(head) };
}

export async function scanSkills(r: ResourceRequest, roots: SkillRoots, _json: Json, watch: ResourceWatch) {
  const found = new Map<string, DiskSkill>();
  const root = path.join(roots.pluginDir, 'skills');
  watch.track(path.join(root, '*'));
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const builtin = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && validName.test(e.name));
  for (let i = 0; i < builtin.length; i += 8) {
    await Promise.all(builtin.slice(i, i + 8).map(async entry => {
      const name = 'cosyee:' + entry.name;
      const dir = path.join(root, entry.name);
      const file = path.join(dir, 'SKILL.md');
      watch.track(file);
      const text = await readText(file, maxBytes);
      if (text === undefined) return;
      const digest = createHash('sha256').update(text).digest('hex');
      found.set(name, { name, source: 'cosyee', dir, digest, description: split(text).description });
    }));
  }
  // 根目录不可用时不回落到 CLI 配置目录。项目、全局重名不通过裸名称选一项。
  watch.track(path.join(os.homedir(), '.agents', 'skills', '*'));
  if (r.cwd) watch.track(path.join(r.cwd, '.agents', 'skills', '*'), r.cwd);
  for (const s of localShared(r.cwd)) {
    watch.track(path.join(s.dir, 'SKILL.md'), s.range === 'project' ? r.cwd : undefined);
    found.set(s.name, { name: s.name, source: s.range === 'global' ? 'user' : 'project',
      dir: s.dir, digest: s.version, description: s.description });
  }
  return [...found.values()].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
}

function override(settings: SkillSettings['overrides'], id: string) {
  if (!settings) return;
  if (Object.hasOwn(settings, id)) return settings[id];
  const base = skillBase(id);
  if (Object.hasOwn(settings, base)) return settings[base];
}

export function configuredMode(
  id: string, settings: SkillSettings, defaults: SkillSettings['overrides'], r: ResourceRequest,
) {
  return override(r.policy?.skills, id)
    ?? (r.ephemeral ? 'off' : override(defaults, id) ?? override(settings.overrides, id));
}

export function resolveSkills(
  disk: DiskSkill[], settings: SkillSettings, defaults: SkillSettings['overrides'], r: ResourceRequest,
) {

  const hidden = new Set<string>();
  for (const [builtin, names] of Object.entries(overlap)) {
    if (configuredMode(builtin, settings, defaults, r) !== 'off') for (const name of names) hidden.add(name);
  }

  return disk.map(({ dir, digest, ...skill }) => {
    const id = skill.name;
    const base = skillBase(id);
    let mode = configuredMode(id, settings, defaults, r);
    if (skill.source === 'cosyee') {
      mode ??= manual.has(id) ? 'user-invocable-only' : BUILTIN_SKILLS.includes(id) ? 'on' : 'off';
    } else if (hidden.has(base) || (id.startsWith('anthropic-skills:') && unavailable.has(base))) {
      mode = 'off';
    } else if (base === 'agent-browser') {
      mode ??= 'off';
    } else {
      mode ??= 'user-invocable-only';
    }
    return { info: { id, ...skill, mode }, dir, digest };
  });
}

export function seedSkills(disk: DiskSkill[], settings: SkillSettings) {
  const names = new Set(Object.keys(settings.overrides ?? {}));
  for (const skill of disk) if (skill.source !== 'cosyee') names.add(skill.name);
  return [...names].filter(name => !name.startsWith('cosyee:'));
}

export async function readBody(dir: string) {
  const loaded = beginSpan('skill.load');
  const text = await readText(path.join(dir, 'SKILL.md'), maxBytes);
  loaded?.(text === undefined ? 'missing' : 'ok');
  return text === undefined ? undefined : split(text).body;
}
