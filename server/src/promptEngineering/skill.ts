// 内置 prompt-engineering skill（cosyee:prompt-engineering）：在共享本地插件目录里生成
//   skills/prompt-engineering/SKILL.md   用法说明（正文见 ./assets/SKILL.md）
// 每次启动会话时调用，内容没变不重写。
import path from 'node:path';
import { PLUGIN_NAME } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir } from '../skillAssets.js';

export const PROMPT_ENGINEERING_SKILL_NAME = 'prompt-engineering';
export const PROMPT_ENGINEERING_FULL_SKILL = `${PLUGIN_NAME}:${PROMPT_ENGINEERING_SKILL_NAME}`;

export interface PromptEngineeringPluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

function promptEngineeringVars(): Record<string, string> {
  return { SKILL_NAME: PROMPT_ENGINEERING_SKILL_NAME };
}

/** 渲染 SKILL.md 正文（测试用） */
export function promptEngineeringSkillMarkdown(): string {
  return fillTemplate(readSkillAsset('promptEngineering'), promptEngineeringVars());
}

/** 生成（或刷新）prompt-engineering skill 到共享插件目录 */
export function ensurePromptEngineeringPlugin(o: PromptEngineeringPluginOptions): string {
  renderSkillDir({
    dir: 'promptEngineering',
    target: path.join(o.pluginDir, 'skills', PROMPT_ENGINEERING_SKILL_NAME),
    vars: promptEngineeringVars(),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
