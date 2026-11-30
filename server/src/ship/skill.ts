// 内置 ship skill（cosyee:ship）：在 Cosyee 的本地插件目录（claude --plugin-dir，与内置浏览器、2FA 共用）里生成
//   skills/ship/SKILL.md          用法说明（中文，写死本机脚本的绝对路径）
//   skills/ship/scripts/ship.py   拉取合并 / push / 触发流水线脚本（正文见 ./assets/scripts/ship.py）
// 每次启动 claude 进程时调用，内容没变不重写。
import path from 'node:path';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir } from '../skillAssets.js';

export const SHIP_SKILL_NAME = 'ship';
export const SHIP_FULL_SKILL = `${PLUGIN_NAME}:${SHIP_SKILL_NAME}`;

export interface ShipPluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

/** 写进文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

function shipSkillVars(script: string): Record<string, string> {
  return {
    SKILL_NAME: SHIP_SKILL_NAME,
    S: `python ${shq(script)}`,
  };
}

/** SKILL.md：script 是 ship.py 的绝对路径（正斜杠） */
export function shipSkillMarkdown(script: string): string {
  return fillTemplate(readSkillAsset('ship'), shipSkillVars(script));
}

/** 生成（或刷新）ship skill 到共享插件目录 */
export function ensureShipPlugin(o: ShipPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const dir = path.join(o.pluginDir, 'skills', SHIP_SKILL_NAME);
  const script = path.join(dir, 'scripts', 'ship.py');
  renderSkillDir({
    dir: 'ship',
    target: dir,
    vars: shipSkillVars(posixPath(script, platform)),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
