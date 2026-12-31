// 用户技能只来自当前执行环境的两处共享目录。CLI 配置和插件目录不是加载根。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isSessionUuid } from './engine/shared/pathIds.js';
import { localShared } from './capabilities/skills.js';
import { checked, descendant, guardedBytes } from './capabilities/files.js';
import { frontmatterDescription, splitFrontmatter } from './capabilities/frontmatter.js';
export { frontmatterDescription, splitFrontmatter };

export interface DiskSkill {
  name: string;
  source: 'userSettings' | 'projectSettings' | 'plugin';
  dir: string;
  removable: boolean;
}

/** 内置插件仍由受信的宿主指定。这里不枚举已安装的第三方插件。 */
export function builtinSkills(pluginDir: string) {
  const root = path.join(pluginDir, 'skills');
  try {
    return fs.readdirSync(root, { withFileTypes: true }).flatMap(e => {
      if (!e.isDirectory() || !/^[a-z0-9][a-z0-9_-]*$/i.test(e.name)) return [];
      const dir = path.join(root, e.name);
      return fs.existsSync(path.join(dir, 'SKILL.md')) ? [{ name: 'cosyee:' + e.name, dir }] : [];
    });
  } catch { return []; }
}

export function listDiskSkills(_configDir: string, cwd: string | null): DiskSkill[] {
  return localShared(cwd, _configDir === '').map(({ name, range, dir }) => ({
    name, source: range === 'global' ? 'userSettings' : 'projectSettings', dir, removable: true,
  }));
}

/** 只给主动的管理扫描提供当前已登录 Claude 账号的同步源目录。 */
export function syncedSkillRoot(configDir: string, claudeJsonFile: string): string | null {
  try {
    const json = JSON.parse(guardedBytes(claudeJsonFile, 16 * 1024 * 1024).toString('utf8'));
    const org = json?.oauthAccount?.organizationUuid;
    const acc = json?.oauthAccount?.accountUuid;
    if (!isSessionUuid(org) || !isSessionUuid(acc)) return null;
    return path.join(configDir, 'skills', 'synced', org + '_' + acc);
  } catch { return null; }
}

/** 只读原生诊断，禁止合入发现索引、正文和编辑入口。 */
export function listSyncedSkills(configDir: string, claudeJsonFile: string) {
  const root = syncedSkillRoot(configDir, claudeJsonFile);
  const out = new Map<string, string>();
  if (root) {
    try {
      checked(root, 'dir');
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const dir = path.join(root, e.name);
        try {
          checked(dir, 'dir');
          checked(path.join(dir, 'SKILL.md'), 'file');
          out.set('anthropic-skills:' + e.name, dir);
        } catch { /* 忽略损坏项 */ }
      }
    } catch { /* 无可读目录 */ }
  }
  return out;
}

/** 仅经用户明确操作移出共享根。备份与目标同卷，失败不复制后删除。 */
export function removeDiskSkill(name: string, configDir: string, cwd: string | null, _legacyBackupRoot?: string): string {
  const hit = listDiskSkills(configDir, cwd).find(s => s.name === name);
  if (!hit?.removable) throw new Error('找不到可移除的共享技能，或名称有冲突');
  const parent = path.dirname(path.dirname(hit.dir));
  const backups = descendant(parent, ['.cosyee-removed'], true)!;
  const dest = path.join(backups, randomUUID() + '-' + hit.name);
  checked(hit.dir, 'dir');
  checked(path.join(hit.dir, 'SKILL.md'), 'file');
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Error('备份路径已被占用');
  fs.renameSync(hit.dir, dest);
  return dest;
}

/**
 * 读磁盘上的 SKILL.md（技能面板兜底展示）：只服务 listDiskSkills 扫描到的 skill，名字不在其中返回 null，
 * 路径不由外部输入拼接，因此无法穿越。返回的正文已去掉 frontmatter。
 */
export function readSkillContent(
  name: string,
  configDir: string,
  cwd: string | null,
): { name: string; description?: string; body: string; dir: string } | null {
  const hit = listDiskSkills(configDir, cwd).find((s) => s.name === name);
  if (!hit) return null;
  let text: string;
  try {
    text = guardedBytes(path.join(hit.dir, 'SKILL.md'), 512 * 1024).toString('utf8');
  } catch {
    return null;
  }
  const { head, body } = splitFrontmatter(text);
  const description = frontmatterDescription(head);
  return { name, ...(description ? { description } : {}), body, dir: hit.dir };
}

/** 读一个 .md 文件 frontmatter 里的 description（SKILL.md / 智能体定义通用）；读不到为 undefined */
export function fileDescription(file: string): string | undefined {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 512 * 1024) return undefined;
    return frontmatterDescription(splitFrontmatter(fs.readFileSync(file, 'utf8')).head);
  } catch {
    return undefined;
  }
}

/** 某个 skill 目录下 SKILL.md 的 description */
export const skillDescription = (dir: string): string | undefined => fileDescription(path.join(dir, 'SKILL.md'));

/** 智能体定义：frontmatter 的 name（没有就用文件名）与 description */
function scanAgentsDir(root: string, prefix: string, out: Map<string, string>): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.name.endsWith('.md') || e.name.startsWith('.')) continue;
    const file = path.join(root, e.name);
    let head: string;
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      head = splitFrontmatter(fs.readFileSync(file, 'utf8')).head;
    } catch {
      continue;
    }
    const desc = frontmatterDescription(head);
    if (!desc) continue;
    const m = /^name\s*:\s*(.+)$/m.exec(head);
    const raw = (m?.[1] ?? e.name.slice(0, -3)).trim().replace(/^(["'])(.*)\1$/, '$2');
    const name = prefix + raw;
    if (raw && !out.has(name)) out.set(name, desc);
  }
}

/**
 * 磁盘上自定义智能体的描述（名字 → description）：项目级（<cwd>/.claude/agents）优先于用户级，再加已安装插件里的。
 * 已关闭的智能体不在 init 里，靠它也能显示说明。
 */
export function listDiskAgentDescriptions(configDir: string, cwd: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (cwd) scanAgentsDir(path.join(cwd, '.claude', 'agents'), '', out);
  if (!configDir) return out;
  scanAgentsDir(path.join(configDir, 'agents'), '', out);
  let json: { plugins?: Record<string, { installPath?: unknown }[]> } = {};
  try {
    json = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  } catch { /* 没装插件 */ }
  for (const [key, installs] of Object.entries(json.plugins ?? {})) {
    const plugin = key.split('@')[0] ?? '';
    if (!plugin || !Array.isArray(installs)) continue;
    for (const inst of installs) if (typeof inst?.installPath === 'string') scanAgentsDir(path.join(inst.installPath, 'agents'), `${plugin}:`, out);
  }
  return out;
}
