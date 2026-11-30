// 工具包管理包入口 skill（cosyee:toolkit）：生成命令行包装脚本与 skills/toolkit/SKILL.md。
import { PLUGIN_NAME } from '../browser/skill.js';
import { ensurePackPlugin } from '../pack/cli.js';

export const TOOLKIT_SKILL_NAME = 'toolkit';
export const TOOLKIT_FULL_SKILL = `${PLUGIN_NAME}:${TOOLKIT_SKILL_NAME}`;

export interface ToolkitPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  platform?: NodeJS.Platform;
  nodePath?: string;
  isElectron?: boolean;
}

export function ensureToolkitPlugin(o: ToolkitPluginOptions): string {
  return ensurePackPlugin({
    pluginDir: o.pluginDir,
    pack: TOOLKIT_SKILL_NAME,
    assetDir: 'toolkit',
    vars: {
      SKILL_NAME: TOOLKIT_SKILL_NAME,
    },
    evolveFooter: o.evolveFooter,
    platform: o.platform,
    nodePath: o.nodePath,
    isElectron: o.isElectron,
  });
}
