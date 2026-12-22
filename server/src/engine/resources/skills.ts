import { createHash } from 'node:crypto';
import { beginSpan } from '../../observability/host.js';
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { BUILTIN_SKILLS, skillBase, type EngineSkillInfo, type SkillMode } from '@cosyee/shared';
import type { ResourceRequest } from '../contract.js';
import { object, readJson, readText, type Json, type ResourceWatch } from './files.js';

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
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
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
  const src = text.replace(/^\uFEFF/, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
  if (!match) return { body: src };
  const lines = match[1].split(/\r?\n/);
  const i = lines.findIndex(l => /^description\s*:/.test(l));
  const first = lines[i]?.replace(/^description\s*:\s*/, '').trim();
  let description = first?.replace(/^(["'])(.*)\1$/, '$2').trim();
  if (first && /^[>|][+-]?$/.test(first)) {
    const parts = [];
    for (const line of lines.slice(i + 1)) {
      if (line.trim() && !/^\s/.test(line)) break;
      parts.push(line.trim());
    }
    description = parts.join(first.startsWith('>') ? ' ' : '\n').trim();
  }
  return { body: src.slice(match[0].length).replace(/^\r?\n/, ''), description: description || undefined };
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

export async function scanSkills(r: ResourceRequest, roots: SkillRoots, json: Json, watch: ResourceWatch) {
  const found = new Map<string, DiskSkill>();
  const project = r.cwd && r.paths ? await realpath(r.cwd).catch(() => null) : null;
  async function scan(root: string, source: DiskSkill['source'], prefix = '') {
    const cwd = source === 'project' ? r.cwd : undefined;
    watch.track(path.join(root, '*'), cwd);
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const candidates = entries.filter(e => !e.name.startsWith('.') && validName.test(e.name)
      && (e.isDirectory() || e.isSymbolicLink()));
    // 大量已安装 Skill 时限制同时打开的文件数。按固定顺序合并，避免 I/O 时序影响 revision。
    for (let i = 0; i < candidates.length; i += 8) {
      const batch = await Promise.all(candidates.slice(i, i + 8).map(async entry => {
        const name = prefix + entry.name;
        if (found.has(name) || !validName.test(name) || (source !== 'cosyee' && name.startsWith('cosyee:'))) return;
        const dir = path.join(root, entry.name);
        const file = path.join(dir, 'SKILL.md');
        // 项目中的链接不能为沙箱申请额外挂载宿主上的任意目录。
        if (source === 'project' && r.paths) {
          const target = await realpath(file).catch(() => null);
          if (!target || !project || !inside(project, target)) return;
        }
        watch.track(file, cwd);
        const text = await readText(file, maxBytes);
        if (text === undefined) return;
        const digest = createHash('sha256').update(text).digest('hex');
        return { name, source, dir, digest, description: split(text).description };
      }));
      for (const skill of batch) if (skill) found.set(skill.name, skill);
    }
  }
  await scan(path.join(roots.pluginDir, 'skills'), 'cosyee', 'cosyee:');
  if (r.cwd) await scan(path.join(r.cwd, '.claude', 'skills'), 'project');
  await scan(path.join(roots.configDir, 'skills'), 'user');
  const manifest = path.join(roots.configDir, 'plugins', 'installed_plugins.json');
  watch.track(manifest);
  const plugins = object((await readJson(manifest)).plugins);
  for (const [key, installs] of Object.entries(plugins)) {
    const plugin = key.split('@')[0];
    if (!plugin || plugin === 'cosyee' || !Array.isArray(installs)) continue;
    for (const install of installs) {
      const { installPath } = object(install);
      if (typeof installPath === 'string' && path.isAbsolute(installPath)) {
        await scan(path.join(installPath, 'skills'), 'plugin', plugin + ':');
      }
    }
  }
  const { organizationUuid: org, accountUuid: account } = object(json.oauthAccount);
  if (typeof org === 'string' && typeof account === 'string' && uuid.test(org) && uuid.test(account)) {
    await scan(path.join(roots.configDir, 'skills', 'synced', org + '_' + account), 'plugin', 'anthropic-skills:');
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
  const seen = new Set(settings.seen);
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
      mode ??= settings.seen && !seen.has(id) ? 'user-invocable-only' : 'on';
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
