// 工具包管理包入口 skill（cosyee:toolkit）：生成命令行包装脚本与 skills/toolkit/SKILL.md。
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { ensurePackPlugin } from '../pack/cli.js';

export const TOOLKIT_SKILL_NAME = 'toolkit';
export const TOOLKIT_FULL_SKILL = `${PLUGIN_NAME}:${TOOLKIT_SKILL_NAME}`;

export interface ToolkitPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  platform?: NodeJS.Platform;
  agentApiFile?: string | null;
  nodePath?: string;
  isElectron?: boolean;
}

export function ensureToolkitPlugin(o: ToolkitPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const posix = (p: string) => (platform === 'win32' ? p.replace(/\\/g, '/') : p);
  const browser = posix(path.join(o.pluginDir, 'bin', 'cosyee-browser'));
  return ensurePackPlugin({
    pluginDir: o.pluginDir,
    pack: TOOLKIT_SKILL_NAME,
    assetDir: 'toolkit',
    vars: {
      SKILL_NAME: TOOLKIT_SKILL_NAME,
      // 子技能（如 tailnet/）随入口一起渲染在 skills/toolkit/ 下
      TOOLKIT_DIR: posix(path.join(o.pluginDir, 'skills', TOOLKIT_SKILL_NAME)),
      // 「网络」页的设置文件（tailnet/watch.ts）；pluginDir 固定为 <数据目录>/claude-plugin
      NET_CONFIG: posix(path.join(path.dirname(o.pluginDir), 'tailnet', 'network.json')),
      // 同一插件目录下的内置浏览器包装脚本与面板快捷键
      BROWSER_W: agentCommand({ mjs: browser + '.mjs', fallback: shq(browser) }),
      BROWSER_KEY: platform === 'darwin' ? '⇧⌘P' : 'Ctrl+Shift+P',
    },
    evolveFooter: o.evolveFooter,
    platform: o.platform,
    agentApiFile: o.agentApiFile,
    nodePath: o.nodePath,
    isElectron: o.isElectron,
  });
}
