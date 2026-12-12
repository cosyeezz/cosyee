// 社交站点检索 skill（cosyee:social）：渲染 skills/social/SKILL.md 与各站点 references；浏览器操作复用 browser 的包装脚本。
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { shq } from '../browser/skill.js';
import { renderSkillDir } from '../skillAssets.js';

export const SKILL_NAME = 'social';

export interface SocialPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  platform?: NodeJS.Platform;
}

/** 生成（或刷新）social skill，返回插件目录 */
export function ensureSocialPlugin(o: SocialPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const posix = (p: string) => (platform === 'win32' ? p.replace(/\\/g, '/') : p);
  const browser = posix(path.join(o.pluginDir, 'bin', 'cosyee-browser'));
  renderSkillDir({
    dir: 'social',
    target: path.join(o.pluginDir, 'skills', SKILL_NAME),
    vars: { SKILL_NAME, W: agentCommand({ mjs: browser + '.mjs', fallback: shq(browser) }) },
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
