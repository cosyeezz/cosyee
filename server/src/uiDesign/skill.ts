// 内置 ui-design skill（cosyee:ui-design）：在共享本地插件目录里生成
//   skills/ui-design/SKILL.md            用法说明（正文见 ./assets/SKILL.md）
//   skills/ui-design/scripts/*.mjs       零依赖 Node 脚本（入口 ui.mjs）
//   bin/cosyee-ui                POSIX sh 包装，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行入口
// 每次启动会话时调用，内容没变不重写。
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const UI_DESIGN_SKILL_NAME = 'ui-design';
export const UI_DESIGN_FULL_SKILL = `${PLUGIN_NAME}:${UI_DESIGN_SKILL_NAME}`;
/** 包装命令名（bin/ 下） */
export const UI_DESIGN_CMD = `${PLUGIN_NAME}-ui`;

export interface UiDesignPluginOptions {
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
export function uiDesignWrapperScript(opts: { nodeBin: string; cliScript: string; isElectron: boolean }): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '';
  return `#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
${electronLine}exec ${shq(opts.nodeBin)} ${shq(opts.cliScript)} "$@"
`;
}

function uiDesignVars(wrapper: string): Record<string, string> {
  return { SKILL_NAME: UI_DESIGN_SKILL_NAME, UI: shq(wrapper) };
}

/** 渲染 SKILL.md 正文（测试用） */
export function uiDesignSkillMarkdown(wrapper = '/path/to/bin/cosyee-ui'): string {
  return fillTemplate(readSkillAsset('uiDesign'), uiDesignVars(wrapper));
}

/** 生成（或刷新）ui-design skill 与包装命令到共享插件目录 */
export function ensureUiDesignPlugin(o: UiDesignPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);
  const target = path.join(o.pluginDir, 'skills', UI_DESIGN_SKILL_NAME);
  const entry = path.join(target, 'scripts', 'ui.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', UI_DESIGN_CMD);

  // 清理旧版独立内置 sketch skill（仅当存在本应用渲染标记 .rendered.json 时删除）
  const legacySketchDir = path.join(o.pluginDir, 'skills', 'sketch');
  if (fs.existsSync(path.join(legacySketchDir, '.rendered.json'))) {
    fs.rmSync(legacySketchDir, { recursive: true, force: true });
    fs.rmSync(path.join(o.pluginDir, 'bin', `${PLUGIN_NAME}-sketch`), { force: true });
  }

  renderSkillDir({
    dir: 'uiDesign',
    target,
    vars: uiDesignVars(posixPath(wrapper, platform)),
    footer: o.evolveFooter,
  });
  writeIfChanged(
    wrapper,
    uiDesignWrapperScript({ nodeBin, cliScript: posixPath(entry, platform), isElectron }),
    0o755,
  );
  return o.pluginDir;
}
