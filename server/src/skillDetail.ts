// 读取与保存 skill 的 SKILL.md 全文与元信息（供 GET /api/skills/detail 与 POST /api/skills/save 复用）。
import crypto, { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { skillBase, type ContextSkill, type SkillDetail, type SkillMode, type SkillSaveResult } from '@cosyee/shared';
import { isSafeAssetPath, SKILL_DIR_BY_NAME } from './evolve/targets.js';
import { factoryText, syncUserAssets, userAssetsRoot } from './evolve/userAssets.js';
import { readPackSkill } from './pack/subSkill.js';
import { cosyeeHome } from './paths.js';
import { factoryDir } from './skillAssets.js';
import { type DiskSkill, frontmatterDescription, listDiskSkills, listSyncedSkills, splitFrontmatter } from './skillsDisk.js';
import { HttpError } from './workspaces.js';

const MAX_SKILL_BYTES = 512 * 1024;

/** 乐观锁冲突：保存时的 baseHash 与磁盘当前内容不一致（HTTP 409） */
export class SkillConflictError extends HttpError {
  constructor(message: string, readonly hash: string) {
    super(409, message);
    this.name = 'SkillConflictError';
  }
}

export const READONLY_REASONS = {
  plugin: '插件提供的 skill，更新插件时会被覆盖',
  synced: '云端同步的 skill 只读',
  pack: '由管理包提供，只读',
  cliBuiltin: 'Claude Code 自带 skill，内容在 CLI 程序内，无法查看或编辑',
  evolve: '内置自我优化 skill，不可编辑',
} as const;

export interface ReadSkillDetailOptions {
  name: string;
  configDir: string;
  cwd: string | null;
  claudeJsonFile: string;
  pluginDir?: string | null;
  /** 覆盖用户数据目录（含 assets 子目录）；缺省取 userAssetsRoot() 或 cosyeeHome() */
  dataHome?: string | null;
  /** 预先扫描好的磁盘 skill；缺省按 configDir + cwd 扫描 */
  diskSkills?: readonly DiskSkill[] | null;
  /** 预先扫描好的云端同步 skill；缺省按 configDir + claudeJsonFile 扫描 */
  syncedSkills?: ReadonlyMap<string, string> | null;
  /** 生效的 skill 模式表（来自 Manager.skillModes） */
  modes?: Readonly<Record<string, SkillMode>> | null;
  /** 来自会话 contextCache 的对应条目（用于对齐 source / mode / tokens 及识别 CLI 自带） */
  contextSkill?: ContextSkill | null;
  /** 来自会话 system/init 的 skill 列表（用于识别 CLI 自带） */
  initSkills?: readonly string[] | null;
  /** 被托管隐藏的原因（来自 Manager.managedHiddenReason） */
  hiddenReason?: string | null;
}

/** 计算 SKILL.md 全文的 sha256 hex 前 16 位 */
export function hashSkillRaw(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

/** 解析 frontmatter 顶层键值（支持单行带引号与 > / | 多行块） */
export function parseFrontmatter(head: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!head) return out;
  const lines = head.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const rest = m[2]!.trim();
    if (/^[>|][+-]?$/.test(rest)) {
      const parts: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const next = lines[j]!;
        if (next.trim() && !/^\s/.test(next)) break;
        parts.push(next.trim());
      }
      const joined = (rest.startsWith('>') ? parts.join(' ') : parts.join('\n')).trim();
      out[key] = joined;
      i = j - 1;
      continue;
    }
    out[key] = rest.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  }
  return out;
}

function readFileIfExists(file: string): string | null {
  try {
    if (!fs.statSync(file).isFile()) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

interface ResolvedSkill {
  raw: string;
  source: string;
  dir: string | null;
  path: string | null;
  writable: boolean;
  readonlyReason?: string;
  customized?: boolean;
  /** 可编辑内置 skill 对应的 assets 子目录名（如 browser） */
  builtinAssetDir?: string;
  /** 内置 skill 的出厂原文（用于保存后判定 customized） */
  factoryRaw?: string | null;
}

const normalizeLf = (t: string): string => t.replace(/\r\n/g, '\n');

function resolveBuiltinSkill(name: string, assetsRoot: string, contextSkill?: ContextSkill | null): ResolvedSkill | null {
  if (!name.startsWith('cosyee:')) return null;
  const short = name.slice('cosyee:'.length);
  const source = contextSkill?.source ?? 'plugin';
  if (Object.hasOwn(SKILL_DIR_BY_NAME, short)) {
    const assetSubdir = SKILL_DIR_BY_NAME[short]!;
    const userDir = path.join(assetsRoot, assetSubdir);
    const userPath = path.join(userDir, 'SKILL.md');
    const userRaw = readFileIfExists(userPath);
    const builtInDir = factoryDir(assetSubdir);
    const builtInPath = builtInDir ? path.join(builtInDir, 'SKILL.md') : null;
    const builtInRaw = builtInPath ? readFileIfExists(builtInPath) : null;
    if (userRaw !== null) {
      // 启动时出厂文件会同步成用户副本，副本存在不代表改过：与出厂原文比较（统一 LF）
      const customized = builtInRaw === null || normalizeLf(userRaw) !== normalizeLf(builtInRaw);
      return {
        raw: userRaw,
        source,
        dir: userDir,
        path: userPath,
        writable: true,
        customized,
        builtinAssetDir: assetSubdir,
        factoryRaw: builtInRaw,
      };
    }
    if (builtInRaw !== null && builtInDir && builtInPath) {
      return {
        raw: builtInRaw,
        source,
        dir: builtInDir,
        path: builtInPath,
        writable: true,
        customized: false,
        builtinAssetDir: assetSubdir,
        factoryRaw: builtInRaw,
      };
    }
    return null;
  }
  if (short === 'evolve') {
    const builtInDir = factoryDir('evolve');
    const builtInPath = builtInDir ? path.join(builtInDir, 'SKILL.md') : null;
    const builtInRaw = builtInPath ? readFileIfExists(builtInPath) : null;
    if (builtInRaw !== null && builtInDir && builtInPath) {
      return {
        raw: builtInRaw,
        source,
        dir: builtInDir,
        path: builtInPath,
        writable: false,
        readonlyReason: READONLY_REASONS.evolve,
      };
    }
  }
  return null;
}

/** 技能面板缺少历史正文时，沿用详情页的内置名称表与用户副本优先级。 */
export function readBuiltinSkillContent(name: string) {
  const skill = resolveBuiltinSkill(name, userAssetsRoot() ?? path.join(cosyeeHome(), 'assets'));
  if (!skill?.dir) return null;
  const { head, body } = splitFrontmatter(skill.raw);
  const description = frontmatterDescription(head);
  return { name, dir: skill.dir, body, ...(description ? { description } : {}) };
}

function resolveSkillSource(opts: ReadSkillDetailOptions): ResolvedSkill | null {
  const assetsRoot = opts.dataHome
    ? path.join(opts.dataHome, 'assets')
    : (userAssetsRoot() ?? path.join(cosyeeHome(), 'assets'));

  // 1. 内置 cosyee:*
  if (opts.name.startsWith('cosyee:')) {
    const builtin = resolveBuiltinSkill(opts.name, assetsRoot, opts.contextSkill);
    if (builtin) return builtin;
  }

  // 2. 磁盘 skill（项目级 > 用户级 > 已安装插件）
  const disk = opts.diskSkills ?? listDiskSkills(opts.configDir, opts.cwd);
  const diskHit = disk.find((s) => s.name === opts.name);
  if (diskHit) {
    const filePath = path.join(diskHit.dir, 'SKILL.md');
    const raw = readFileIfExists(filePath);
    if (raw !== null) {
      const isEditableDisk = diskHit.source === 'userSettings' || diskHit.source === 'projectSettings';
      return {
        raw,
        source: opts.contextSkill?.source ?? diskHit.source,
        dir: diskHit.dir,
        path: filePath,
        writable: isEditableDisk,
        ...(isEditableDisk ? {} : { readonlyReason: READONLY_REASONS.plugin }),
      };
    }
  }

  // 3. 云端同步 skill
  const synced = opts.syncedSkills ?? listSyncedSkills(opts.configDir, opts.claudeJsonFile);
  const syncedDir = synced.get(opts.name);
  if (syncedDir) {
    const filePath = path.join(syncedDir, 'SKILL.md');
    const raw = readFileIfExists(filePath);
    if (raw !== null) {
      return {
        raw,
        source: opts.contextSkill?.source ?? 'syncedSkills',
        dir: syncedDir,
        path: filePath,
        writable: false,
        readonlyReason: READONLY_REASONS.synced,
      };
    }
  }

  // 4. 管理包子 skill（如 offices:xlsx）
  const packHit = readPackSkill(opts.name, opts.pluginDir);
  if (packHit) {
    const filePath = path.join(packHit.dir, 'SKILL.md');
    const raw = readFileIfExists(filePath);
    if (raw !== null) {
      return {
        raw,
        source: opts.contextSkill?.source ?? 'plugin',
        dir: packHit.dir,
        path: filePath,
        writable: false,
        readonlyReason: READONLY_REASONS.pack,
      };
    }
  }

  // 5. CLI 自带 skill（磁盘找不到，但出现在会话上下文或 system/init）
  if (opts.contextSkill || opts.initSkills?.includes(opts.name)) {
    return {
      raw: '',
      source: opts.contextSkill?.source ?? (opts.name.includes(':') ? 'plugin' : 'bundled'),
      dir: null,
      path: null,
      writable: false,
      readonlyReason: READONLY_REASONS.cliBuiltin,
    };
  }

  return null;
}

/** 读取 skill 的 SKILL.md 全文与元信息；不存在返回 null */
export function readSkillDetail(opts: ReadSkillDetailOptions): SkillDetail | null {
  const resolved = resolveSkillSource(opts);
  if (!resolved) return null;

  let writable = resolved.writable;
  let readonlyReason = resolved.readonlyReason;
  if (opts.hiddenReason) {
    writable = false;
    readonlyReason = opts.hiddenReason;
  }

  const mode: SkillMode =
    opts.modes?.[opts.name] ??
    opts.contextSkill?.mode ??
    opts.modes?.[skillBase(opts.name)] ??
    'on';
  const tokens = mode === 'on' && opts.contextSkill ? opts.contextSkill.tokens : null;

  const { head, body } = resolved.raw ? splitFrontmatter(resolved.raw) : { head: '', body: '' };
  const frontmatter = head ? parseFrontmatter(head) : {};

  return {
    name: opts.name,
    raw: resolved.raw,
    frontmatter,
    body,
    source: resolved.source,
    dir: resolved.dir,
    path: resolved.path,
    writable,
    ...(!writable && readonlyReason ? { readonlyReason } : {}),
    mode,
    tokens,
    hash: hashSkillRaw(resolved.raw),
    ...(resolved.customized !== undefined ? { customized: resolved.customized } : {}),
  };
}

function writeAtomic(file: string, content: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export interface SaveSkillDetailOptions extends ReadSkillDetailOptions {
  raw?: string;
  baseHash?: string;
  reset?: boolean;
}

/** 校验并原子保存（或恢复默认）skill 的 SKILL.md；冲突抛 SkillConflictError(409)，其余错误抛 HttpError */
export function saveSkillDetail(opts: SaveSkillDetailOptions): SkillSaveResult {
  const resolved = resolveSkillSource(opts);
  if (!resolved) throw new HttpError(404, '找不到这个 skill');
  if (opts.hiddenReason) throw new HttpError(403, opts.hiddenReason);
  if (!resolved.writable) throw new HttpError(403, resolved.readonlyReason ?? '该 skill 为只读，无法保存');

  const assetsRoot = opts.dataHome
    ? path.join(opts.dataHome, 'assets')
    : (userAssetsRoot() ?? path.join(cosyeeHome(), 'assets'));

  let targetPath: string;
  if (resolved.builtinAssetDir) {
    const rel = `${resolved.builtinAssetDir}/SKILL.md`;
    if (!isSafeAssetPath(rel)) throw new HttpError(400, '非法的内置资源路径');
    targetPath = path.join(assetsRoot, resolved.builtinAssetDir, 'SKILL.md');
  } else {
    if (!resolved.path) throw new HttpError(403, resolved.readonlyReason ?? '该 skill 无可写文件路径');
    targetPath = resolved.path;
  }

  if (opts.reset) {
    if (!resolved.builtinAssetDir) throw new HttpError(400, '只有内置 skill 支持恢复默认');
    const rel = `${resolved.builtinAssetDir}/SKILL.md`;
    const original = factoryText(rel);
    if (original === null) throw new HttpError(404, '找不到内置 skill 的出厂原文');
    writeAtomic(targetPath, original, 0o644);
    const activeRoot = userAssetsRoot();
    if (activeRoot && path.resolve(activeRoot) === path.resolve(assetsRoot)) {
      syncUserAssets(resolved.builtinAssetDir);
    }
    return { hash: hashSkillRaw(original), customized: false };
  }

  if (typeof opts.raw !== 'string') throw new HttpError(400, '缺少 raw');
  if (Buffer.byteLength(opts.raw, 'utf8') > MAX_SKILL_BYTES) {
    throw new HttpError(400, `SKILL.md 内容超过上限（${Math.round(MAX_SKILL_BYTES / 1024)}KB）`);
  }
  const { head } = splitFrontmatter(opts.raw);
  if (!head) throw new HttpError(400, 'SKILL.md 必须以 frontmatter（---）开头');
  const fm = parseFrontmatter(head);
  if (!fm.name?.trim() || !fm.description?.trim()) {
    throw new HttpError(400, 'frontmatter 必须包含非空的 name 与 description');
  }

  const currentHash = hashSkillRaw(resolved.raw);
  if (typeof opts.baseHash !== 'string' || opts.baseHash !== currentHash) {
    throw new SkillConflictError('SKILL.md 已被修改，请刷新后重试', currentHash);
  }

  writeAtomic(targetPath, opts.raw, 0o644);
  const hash = hashSkillRaw(opts.raw);
  if (resolved.builtinAssetDir) {
    const customized = resolved.factoryRaw == null || normalizeLf(opts.raw) !== normalizeLf(resolved.factoryRaw);
    return { hash, customized };
  }
  return { hash };
}
