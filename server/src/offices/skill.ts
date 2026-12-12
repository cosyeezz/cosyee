// 办公管理包入口 skill（cosyee:offices）：生成命令行包装脚本与 skills/offices/SKILL.md。
import path from 'node:path';
import { PLUGIN_NAME } from '../browser/skill.js';
import { ensurePackPlugin } from '../pack/cli.js';

export const OFFICES_SKILL_NAME = 'offices';
export const OFFICES_FULL_SKILL = `${PLUGIN_NAME}:${OFFICES_SKILL_NAME}`;

export interface OfficesPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 办公管理包数据目录（<数据目录>/offices），传给模板变量 PACK_HOME */
  root: string;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  platform?: NodeJS.Platform;
  agentApiFile?: string | null;
  nodePath?: string;
  isElectron?: boolean;
}

const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

export function ensureOfficesPlugin(o: OfficesPluginOptions): string {
  const platform = o.platform ?? process.platform;
  return ensurePackPlugin({
    pluginDir: o.pluginDir,
    pack: OFFICES_SKILL_NAME,
    assetDir: 'offices',
    vars: {
      SKILL_NAME: OFFICES_SKILL_NAME,
      PACK_HOME: posixPath(path.resolve(o.root), platform),
    },
    evolveFooter: o.evolveFooter,
    platform,
    agentApiFile: o.agentApiFile,
    nodePath: o.nodePath,
    isElectron: o.isElectron,
  });
}
