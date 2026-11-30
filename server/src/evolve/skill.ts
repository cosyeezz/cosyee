// 内置 skill 源码模式自我优化（cosyee:skill-evolve）：
//   - 仅源码模式（opts.version === undefined）生成 skills/skill-evolve/SKILL.md，服务模式下若存在则删掉
//   - 为参与名单里的内置 skill 生成末尾「复盘」段落（仅渲染时追加，不写入源码 assets）
//   - 监听 5 个 skill 的源码 assets 目录，改动后去抖重渲染
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_NAME } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const EVOLVE_SKILL_NAME = 'skill-evolve';
export const EVOLVE_FULL_SKILL = `${PLUGIN_NAME}:${EVOLVE_SKILL_NAME}`;

/** 默认参与自我优化的内置 skill 名单 */
export const DEFAULT_EVOLVE_SKILLS: readonly string[] = [
  'cosyee:browser',
  'cosyee:video',
  'cosyee:offices',
  'cosyee:toolkit',
  'cosyee:ship',
  'cosyee:2fa',
  'cosyee:skill-evolve',
];

/** 内置 skill 全名 → server/src 下的源码目录名 */
export const EVOLVE_SKILL_DIRS: Readonly<Record<string, string>> = {
  'cosyee:browser': 'browser',
  'cosyee:video': 'video',
  'cosyee:offices': 'offices',
  'cosyee:toolkit': 'toolkit',
  'cosyee:ship': 'ship',
  'cosyee:2fa': 'twofa',
  'cosyee:delegate-probe': 'delegateProbe',
  'cosyee:skill-evolve': 'evolve',
};

export interface EvolvePluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 源码仓库根目录；为 null 表示服务模式，若存在 skills/skill-evolve/ 则删除 */
  repoRoot: string | null;
  /** 当前参与自我优化的 skill 全名列表 */
  skills?: readonly string[];
  platform?: NodeJS.Platform;
}

export interface EvolveFooterOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 源码仓库根目录 */
  repoRoot: string;
  /** 本 skill 对应的 server/src 子目录名（如 browser / video / ship / twofa / evolve） */
  skillDir: string;
  platform?: NodeJS.Platform;
}

/** 写进文档里的路径：Windows 上换成正斜杠 */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** 某个 skill 的源码 assets 目录绝对路径 */
export function skillAssetsSourceDir(repoRoot: string, dir: string): string {
  return path.join(repoRoot, 'server', 'src', dir, 'assets');
}

function buildSkillDirTable(repoRoot: string, platform: NodeJS.Platform): string {
  const header = ['| 技能名 | 源码 assets 目录 | 对应 TS 目录 |', '|---|---|---|'];
  const rows = Object.entries(EVOLVE_SKILL_DIRS).map(([fullName, dir]) => {
    const assetsPath = posixPath(skillAssetsSourceDir(repoRoot, dir), platform);
    const tsPath = posixPath(path.join(repoRoot, 'server', 'src', dir), platform);
    return `| \`${fullName}\` | \`${assetsPath}\` | \`${tsPath}\` |`;
  });
  return [...header, ...rows].join('\n');
}

function evolveSkillVars(repoRoot: string, platform: NodeJS.Platform): Record<string, string> {
  return {
    SKILL_NAME: EVOLVE_SKILL_NAME,
    SKILL_DIR_TABLE: buildSkillDirTable(repoRoot, platform),
  };
}

/** 生成附加在参与优化的 skill 的 SKILL.md 末尾的复盘段落（仅源码模式使用） */
export function evolveFooter(o: EvolveFooterOptions): string {
  const platform = o.platform ?? process.platform;
  const evolveDoc = posixPath(path.join(o.pluginDir, 'skills', EVOLVE_SKILL_NAME, 'SKILL.md'), platform);
  const srcAssets = posixPath(skillAssetsSourceDir(o.repoRoot, o.skillDir), platform);
  return [
    '## 复盘与自我优化',
    '',
    `在执行过程中发现问题，或本次任务结束前，按 \`${EVOLVE_FULL_SKILL}\` 的规则复盘本技能（规则文件：\`${evolveDoc}\`）。`,
    `有值得沉淀的通用改进时，直接修改源码目录 \`${srcAssets}\`；没有则无需修改。`,
  ].join('\n');
}

/** 渲染 skill-evolve 的 SKILL.md 正文 */
export function evolveSkillMarkdown(repoRoot: string, platform: NodeJS.Platform = process.platform): string {
  return fillTemplate(readSkillAsset('evolve'), evolveSkillVars(repoRoot, platform));
}

/** 生成（源码模式）或清理（服务模式）skill-evolve 插件目录 */
export function ensureEvolvePlugin(o: EvolvePluginOptions): string {
  const target = path.join(o.pluginDir, 'skills', EVOLVE_SKILL_NAME);
  if (!o.repoRoot) {
    fs.rmSync(target, { recursive: true, force: true });
    return o.pluginDir;
  }

  const platform = o.platform ?? process.platform;
  const manifestPath = path.join(o.pluginDir, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    writeIfChanged(
      manifestPath,
      JSON.stringify({ name: PLUGIN_NAME, description: '内置工具', version: '1.0.0' }, null, 2) + '\n',
      0o644,
    );
  }

  const active = o.skills ?? DEFAULT_EVOLVE_SKILLS;
  const footer = active.includes(EVOLVE_FULL_SKILL)
    ? evolveFooter({ pluginDir: o.pluginDir, repoRoot: o.repoRoot, skillDir: 'evolve', platform })
    : undefined;

  renderSkillDir({
    dir: 'evolve',
    target,
    vars: evolveSkillVars(o.repoRoot, platform),
    footer,
  });
  return o.pluginDir;
}

/**
 * 源码模式下递归监听全部内置 skill 的 assets 目录，去抖后回调重新渲染。
 * 返回清理函数（服务关闭时调用）。
 */
export function watchSkillAssets(
  repoRoot: string,
  onChange: () => void,
  debounceMs = 200,
): () => void {
  const watchers: fs.FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      try {
        onChange();
      } catch (e) {
        console.error('重新渲染内置 skill 插件失败', e);
      }
    }, debounceMs);
    timer.unref?.();
  };

  for (const dir of new Set(Object.values(EVOLVE_SKILL_DIRS))) {
    const assetsPath = skillAssetsSourceDir(repoRoot, dir);
    if (!fs.existsSync(assetsPath)) continue;
    try {
      const w = fs.watch(assetsPath, { recursive: true }, () => schedule());
      w.on('error', () => {
        /* 忽略监听错误（如目录被临时重建） */
      });
      w.unref?.();
      watchers.push(w);
    } catch {
      /* 不支持递归监听或目录不可读时跳过 */
    }
  }

  return () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        /* 忽略关闭错误 */
      }
    }
  };
}
