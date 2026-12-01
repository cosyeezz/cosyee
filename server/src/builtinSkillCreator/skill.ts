// 内置 builtin-skill-creator skill（cosyee:builtin-skill-creator）：在共享本地插件目录里生成
//   skills/builtin-skill-creator/SKILL.md               流程（正文见 ./assets/SKILL.md）
//   skills/builtin-skill-creator/references/*.md        登记清单、模板、写作约束
//   skills/builtin-skill-creator/scripts/scaffold.mjs   生成新内置 skill 骨架（只新建不覆盖）
// 每次启动会话时调用，内容没变不重写。
import path from 'node:path';
import { PLUGIN_NAME } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir } from '../skillAssets.js';

export const BUILTIN_SKILL_CREATOR_SKILL_NAME = 'builtin-skill-creator';
export const BUILTIN_SKILL_CREATOR_FULL_SKILL = `${PLUGIN_NAME}:${BUILTIN_SKILL_CREATOR_SKILL_NAME}`;

export interface BuiltinSkillCreatorPluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

/** 写进文档里的路径：Windows 上换成正斜杠 */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** 包装为 node "<路径>" 调用形式（只给开发本应用的人用，源码环境必有 node） */
const nodeCmd = (scriptPath: string, platform: NodeJS.Platform): string =>
  `node "${posixPath(scriptPath, platform).replace(/"/g, '\\"')}"`;

function builtinSkillCreatorVars(scriptsDir: string, platform: NodeJS.Platform): Record<string, string> {
  return {
    SKILL_NAME: BUILTIN_SKILL_CREATOR_SKILL_NAME,
    SCAFFOLD_CMD: nodeCmd(path.join(scriptsDir, 'scaffold.mjs'), platform),
  };
}

/** 渲染 SKILL.md 正文（测试用） */
export function builtinSkillCreatorSkillMarkdown(
  scriptsDir = '/path/to/scripts',
  platform: NodeJS.Platform = process.platform,
): string {
  return fillTemplate(readSkillAsset('builtinSkillCreator'), builtinSkillCreatorVars(scriptsDir, platform));
}

/** 生成（或刷新）builtin-skill-creator skill 到共享插件目录 */
export function ensureBuiltinSkillCreatorPlugin(o: BuiltinSkillCreatorPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const target = path.join(o.pluginDir, 'skills', BUILTIN_SKILL_CREATOR_SKILL_NAME);
  renderSkillDir({
    dir: 'builtinSkillCreator',
    target,
    vars: builtinSkillCreatorVars(path.join(target, 'scripts'), platform),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
