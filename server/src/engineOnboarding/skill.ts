// 内置 engine-onboarding skill（cosyee:engine-onboarding）：在共享本地插件目录里生成
//   skills/engine-onboarding/SKILL.md   用法说明（正文见 ./assets/SKILL.md）
// 每次启动会话时调用，内容没变不重写。
import path from 'node:path';
import { PLUGIN_NAME } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir } from '../skillAssets.js';

export const ENGINE_ONBOARDING_SKILL_NAME = 'engine-onboarding';
export const ENGINE_ONBOARDING_FULL_SKILL = `${PLUGIN_NAME}:${ENGINE_ONBOARDING_SKILL_NAME}`;

export interface EngineOnboardingPluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

function engineOnboardingVars(pluginDir: string): Record<string, string> {
  return {
    SKILL_NAME: ENGINE_ONBOARDING_SKILL_NAME,
    TOOLKIT: `node "${path.join(pluginDir, 'bin', 'cosyee-toolkit.mjs').replaceAll('\\', '/')}"`,
  };
}

/** 渲染 SKILL.md 正文（测试用） */
export function engineOnboardingSkillMarkdown(): string {
  return fillTemplate(readSkillAsset('engineOnboarding'), engineOnboardingVars('.'));
}

/** 生成（或刷新）engine-onboarding skill 到共享插件目录 */
export function ensureEngineOnboardingPlugin(o: EngineOnboardingPluginOptions): string {
  renderSkillDir({
    dir: 'engineOnboarding',
    target: path.join(o.pluginDir, 'skills', ENGINE_ONBOARDING_SKILL_NAME),
    vars: engineOnboardingVars(o.pluginDir),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
