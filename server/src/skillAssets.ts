// 内置 skill 资源目录定位、模板渲染与插件目录同步。
// 支持双布局：打包后 <bundle 目录>/skill-assets/<dir>/，源码运行 server/src/<dir>/assets/。
// 每次渲染都直接从磁盘读取，不做内存缓存，以支持源码模式下编辑即生效。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_NAME = '.rendered.json';

/** 源码模式下的仓库根目录：设置后优先读仓库里的 assets（从源码编译出的服务包也能编辑即生效） */
let sourceRepoRoot: string | null = null;
export function setSourceRepo(root: string | null): void {
  sourceRepoRoot = root;
}

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** 是 Cosyee 源码仓库：有 .git 和内置 skill 的源码 assets */
export function isSourceRepo(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.git')) && isFile(path.join(dir, 'server', 'src', 'evolve', 'assets', 'SKILL.md'));
}

/** 从 from 往上找源码仓库（从源码编译出的服务包在 <仓库>/server/dist/cosyee-server/ 下）；最多找 4 层，找不到返回 null */
export function findSourceRepo(from: string): string | null {
  let dir = path.resolve(from);
  for (let i = 0; i < 5; i++) {
    if (isSourceRepo(dir)) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** 当前设置的源码仓库根目录；安装版为 null */
export function getSourceRepo(): string | null {
  return sourceRepoRoot;
}

/** 定位某个内置 skill 的出厂 assets 目录（源码模式先仓库，再打包布局，再源码布局）；找不到返回 null */
export function factoryDir(dir: string): string | null {
  const candidates = [
    ...(sourceRepoRoot ? [path.join(sourceRepoRoot, 'server', 'src', dir, 'assets')] : []),
    path.join(HERE, 'skill-assets', dir),
    path.join(HERE, dir, 'assets'),
    path.resolve(HERE, '..', 'src', dir, 'assets'),
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch {
      /* 不存在 */
    }
  }
  return null;
}

/** 用户目录资源层（evolve/userAssets.ts 的 setUserAssetsRoot 注入，避免循环 import） */
let userResolver: ((dir: string) => string | null) | null = null;
export function setAssetResolver(fn: ((dir: string) => string | null) | null): void {
  userResolver = fn;
}

/** 运行时读取用的 assets 目录：设置了用户根目录时先同步出厂版本再返回用户目录，否则就是出厂目录 */
export function assetDir(dir: string): string | null {
  return userResolver ? userResolver(dir) : factoryDir(dir);
}

/** 读取某个 skill assets 下的文本文件（统一 LF 换行），不存在时抛错 */
export function readSkillAsset(dir: string, relPath = 'SKILL.md'): string {
  const root = assetDir(dir);
  if (!root) throw new Error(`找不到 skill 资源目录: ${dir}`);
  const full = path.join(root, relPath);
  return fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
}

/**
 * 替换模板中的 {{NAME}} 占位符（NAME 为大写字母、数字、下划线）。
 * strict（SKILL.md 用）：替换后仍残留任何 {{ 就抛错；非 strict（脚本、参考文档）：只检查残留的 {{大写名}}，
 * 允许脚本里正常出现的 {{（如 Python f-string、模板语法）。
 */
export function fillTemplate(text: string, vars: Record<string, string>, strict = true): string {
  const out = text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key]!;
    return match;
  });
  const leftover = strict ? out.indexOf('{{') : out.search(/\{\{[A-Z0-9_]+\}\}/);
  if (leftover !== -1) {
    const snippet = out.slice(leftover, leftover + 32).replace(/\r?\n/g, ' ');
    throw new Error(`模板中存在未替换的占位符: ${snippet}`);
  }
  return out;
}

/** 内容不同才写（原子写入 + 权限设置；Windows 不 chmod） */
export function writeIfChanged(file: string, content: string | Buffer, mode: number): void {
  try {
    const same = Buffer.isBuffer(content)
      ? fs.readFileSync(file).equals(content)
      : fs.readFileSync(file, 'utf8') === content;
    if (same) {
      if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o777) !== mode) {
        fs.chmodSync(file, mode);
      }
      return;
    }
  } catch {
    /* 不存在：写入 */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

export interface ProjectSectionConfig {
  /** hello 的 node 命令或旧版 sh 路径 */
  wrapper: string;
  /** 内置 skill 短名（如 browser / 2fa / ui-design） */
  skill: string;
}

const PROJECT_SECTION_EXCLUDED_DIRS = new Set(['evolve', 'hello']);
let defaultProjectSection: { wrapper: string; skillOfDir?: (dir: string) => string | null } | null = null;

/** 设置 renderSkillDir 默认使用的项目分节命令（server.ts 渲染前设置，自动排除 evolve / hello） */
export function setProjectSectionWrapper(
  wrapper: string | null,
  skillOfDir?: (dir: string) => string | null,
): void {
  defaultProjectSection = wrapper ? { wrapper, skillOfDir } : null;
}

export interface RenderSkillDirOptions {
  /** skill 源码目录名（如 browser / video / ship / twofa / evolve） */
  dir: string;
  /** 渲染目标目录（如 <pluginDir>/skills/<skillName>） */
  target: string;
  /** 模板变量 */
  vars?: Record<string, string>;
  /** 追加到 SKILL.md 末尾的页脚（纳入成长的 skill 的「上报」一节）；其中的模板变量按 vars 替换 */
  footer?: string;
  /** 可选覆盖 assets 源目录（测试用） */
  sourceDir?: string;
  /** 为 SKILL.md 注入当前项目分节（allowed-tools 与 !`... section <skill>`）；传 null 可显式禁用默认注入 */
  projectSection?: ProjectSectionConfig | null;
}

/** 目录下全部文件的相对路径（正斜杠），跳过渲染清单 */
export function collectFiles(root: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === MANIFEST_NAME) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function isBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function readManifest(manifestPath: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { files?: unknown };
    if (Array.isArray(raw.files)) {
      return raw.files.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    /* 不存在或损坏 */
  }
  return [];
}

/** 从 dir 起向上删除空目录，到 stopAt 为止（不删 stopAt） */
export function removeEmptyParents(dir: string, stopAt: string): void {
  const root = path.resolve(stopAt);
  let cur = path.resolve(dir);
  while (cur !== root && cur.startsWith(root + path.sep)) {
    try {
      if (fs.readdirSync(cur).length > 0) break;
      fs.rmdirSync(cur);
    } catch {
      break;
    }
    cur = path.dirname(cur);
  }
}

function resolveProjectSection(opts: RenderSkillDirOptions): ProjectSectionConfig | null {
  if (opts.projectSection) return opts.projectSection;
  if (opts.projectSection === null || !defaultProjectSection) return null;
  if (PROJECT_SECTION_EXCLUDED_DIRS.has(opts.dir)) return null;
  const skill = defaultProjectSection.skillOfDir
    ? defaultProjectSection.skillOfDir(opts.dir)
    : path.basename(opts.target);
  if (!skill || PROJECT_SECTION_EXCLUDED_DIRS.has(skill)) return null;
  return { wrapper: defaultProjectSection.wrapper, skill };
}

function quoteShellArgIfNeeded(s: string): string {
  return /[\s'"\\$`]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s;
}

function mergeAllowedTools(text: string, rule: string): string {
  const fmMatch = /^---\n([\s\S]*?)\n---(?=\n|$)/.exec(text);
  if (!fmMatch) return text;
  const lines = fmMatch[1]!.split('\n');
  const idx = lines.findIndex((line) => /^allowed-tools\s*:/.test(line));
  if (idx === -1) {
    lines.push(`allowed-tools: ${rule}`);
  } else {
    const line = lines[idx]!;
    const colonIdx = line.indexOf(':');
    const rest = line.slice(colonIdx + 1).trim();
    if (rest) {
      const isBracket = rest.startsWith('[') && rest.endsWith(']');
      const inner = isBracket ? rest.slice(1, -1) : rest;
      const items = inner
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!items.includes(rule)) items.push(rule);
      lines[idx] = isBracket
        ? `allowed-tools: [${items.join(', ')}]`
        : `allowed-tools: ${items.join(', ')}`;
    } else {
      let lastItemIdx = -1;
      let indent = '  ';
      const existing: string[] = [];
      for (let j = idx + 1; j < lines.length; j++) {
        const cur = lines[j]!;
        if (!cur.trim() || cur.trim().startsWith('#')) continue;
        const m = /^(\s*)-\s+(.+)$/.exec(cur);
        if (!m) break;
        indent = m[1] || '  ';
        existing.push(m[2]!.trim());
        lastItemIdx = j;
      }
      if (lastItemIdx === -1) {
        lines[idx] = `allowed-tools: ${rule}`;
      } else if (!existing.includes(rule)) {
        lines.splice(lastItemIdx + 1, 0, `${indent}- ${rule}`);
      }
    }
  }
  const updatedFm = `---\n${lines.join('\n')}\n---`;
  return updatedFm + text.slice(fmMatch[0].length);
}

function applyProjectSection(text: string, ps: ProjectSectionConfig): string {
  const command = ps.wrapper.startsWith('node "') ? ps.wrapper : quoteShellArgIfNeeded(ps.wrapper);
  const rule = `Bash(${command} section *)`;
  const withTools = mergeAllowedTools(text, rule);
  const bangLine = `!\`${command} section ${ps.skill}\``;
  return withTools.replace(/\n*$/, '\n\n') + bangLine + '\n';
}

/**
 * 递归将 assets 目录渲染到 target：
 * - 文本文件替换 {{NAME}} 占位符（统一 LF），跳过 projects/ 子目录，SKILL.md 按需注入 projectSection 并追加 footer
 * - scripts/ 下（含子目录里的 scripts/）的文件权限 0755，其余 0644
 * - 用 .rendered.json 清单跟踪已渲染文件，删除 assets 中已移除的旧文件（不碰清单外的其他文件）
 */
export function renderSkillDir(opts: RenderSkillDirOptions): void {
  const srcRoot = opts.sourceDir ?? assetDir(opts.dir);
  if (!srcRoot) throw new Error(`找不到 skill 资源目录: ${opts.dir}`);

  const vars = opts.vars ?? {};
  const projectSection = resolveProjectSection(opts);
  const relFiles = collectFiles(srcRoot)
    .filter((rel) => !rel.startsWith('projects/'))
    .sort();
  const nextSet = new Set(relFiles);
  const manifestPath = path.join(opts.target, MANIFEST_NAME);
  const prevFiles = readManifest(manifestPath);

  for (const rel of relFiles) {
    const srcFile = path.join(srcRoot, ...rel.split('/'));
    const dstFile = path.join(opts.target, ...rel.split('/'));
    // 顶层和子目录（子技能）里的 scripts/ 都给执行位
    const mode = /(^|\/)scripts\//.test(rel) ? 0o755 : 0o644;
    const buf = fs.readFileSync(srcFile);
    if (isBinary(buf)) {
      writeIfChanged(dstFile, buf, mode);
      continue;
    }
    let text = fillTemplate(buf.toString('utf8').replace(/\r\n/g, '\n'), vars, rel === 'SKILL.md');
    if (rel === 'SKILL.md' && projectSection) {
      text = applyProjectSection(text, projectSection);
    }
    if (rel === 'SKILL.md' && opts.footer && opts.footer.trim()) {
      // 页脚与正文用同一套模板变量（如 {{W}} 换成该 skill 自己的包装脚本）
      const footer = fillTemplate(opts.footer.replace(/\r\n/g, '\n'), vars, false);
      text = text.replace(/\n*$/, '\n\n') + footer.replace(/^\n+/, '').replace(/\n*$/, '\n');
    }
    writeIfChanged(dstFile, text, mode);
  }

  // 删除上次渲染过但本次已不存在的文件（只删清单里的，不碰其他文件）
  const resolvedTarget = path.resolve(opts.target);
  for (const oldRel of prevFiles) {
    if (nextSet.has(oldRel)) continue;
    const full = path.resolve(opts.target, ...oldRel.split('/'));
    if (!full.startsWith(resolvedTarget + path.sep)) continue;
    fs.rmSync(full, { force: true });
    removeEmptyParents(path.dirname(full), resolvedTarget);
  }

  writeIfChanged(manifestPath, JSON.stringify({ files: relFiles }, null, 2) + '\n', 0o644);
}
