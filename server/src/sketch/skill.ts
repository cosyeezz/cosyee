// 内置 sketch skill（cosyee:sketch）：在共享本地插件目录里生成
//   skills/sketch/SKILL.md            用法说明（正文见 ./assets/SKILL.md）
//   skills/sketch/scripts/*.mjs       零依赖 Node 脚本（入口 sketch.mjs）
//   bin/cosyee-sketch                POSIX sh 包装，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行入口
// 每次启动会话时调用，内容没变不重写。
import path from 'node:path';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const SKETCH_SKILL_NAME = 'sketch';
export const SKETCH_FULL_SKILL = `${PLUGIN_NAME}:${SKETCH_SKILL_NAME}`;
/** 包装命令名（bin/ 下） */
export const SKETCH_CMD = `${PLUGIN_NAME}-sketch`;

export interface SketchPluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** POSIX sh 包装脚本 */
export function sketchWrapperScript(opts: { nodeBin: string; cliScript: string; isElectron: boolean }): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '';
  return `#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
${electronLine}exec ${shq(opts.nodeBin)} ${shq(opts.cliScript)} "$@"
`;
}

function sketchVars(wrapper: string): Record<string, string> {
  return { SKILL_NAME: SKETCH_SKILL_NAME, SKETCH: shq(wrapper) };
}

/** 渲染 SKILL.md 正文（测试用） */
export function sketchSkillMarkdown(wrapper = '/path/to/bin/cosyee-sketch'): string {
  return fillTemplate(readSkillAsset('sketch'), sketchVars(wrapper));
}

/** 生成（或刷新）sketch skill 与包装命令到共享插件目录 */
export function ensureSketchPlugin(o: SketchPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);
  const target = path.join(o.pluginDir, 'skills', SKETCH_SKILL_NAME);
  const entry = path.join(target, 'scripts', 'sketch.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', SKETCH_CMD);
  renderSkillDir({
    dir: 'sketch',
    target,
    vars: sketchVars(posixPath(wrapper, platform)),
    footer: o.evolveFooter,
  });
  // 复用 uiDesign 的零依赖 CDP 浏览器驱动，不假设用户启用了 ui-design
  writeIfChanged(path.join(target, 'scripts', 'lib.mjs'), readSkillAsset('uiDesign', 'scripts/lib.mjs'), 0o755);
  writeIfChanged(
    wrapper,
    sketchWrapperScript({ nodeBin, cliScript: posixPath(entry, platform), isElectron }),
    0o755,
  );
  return o.pluginDir;
}
