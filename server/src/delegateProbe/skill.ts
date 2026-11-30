// 内置 delegate-probe skill（cosyee:delegate-probe）：在共享本地插件目录里生成
//   skills/delegate-probe/SKILL.md          用法说明与流程（脚本路径写死为本机绝对路径）
//   skills/delegate-probe/scripts/lib.mjs   共享工具、API 调用与纯函数解析/对比
//   skills/delegate-probe/scripts/probe.mjs 抓取单个后端首请求并输出摘要 JSON
//   skills/delegate-probe/scripts/diff.mjs  对比/保存基线（~/.cosyee/delegate-probe/<backend>.json）
//   skills/delegate-probe/scripts/tuning.mjs 读写覆盖与记录探测版本
import path from 'node:path';
import { PLUGIN_NAME } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir } from '../skillAssets.js';

export const DELEGATE_PROBE_SKILL_NAME = 'delegate-probe';
export const DELEGATE_PROBE_FULL_SKILL = `${PLUGIN_NAME}:${DELEGATE_PROBE_SKILL_NAME}`;

export interface DelegateProbePluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

/** 写进文档里的路径：Windows 上换成正斜杠 */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** 包装为 node "<路径>" 调用形式 */
const nodeCmd = (scriptPath: string, platform: NodeJS.Platform): string =>
  `node "${posixPath(scriptPath, platform).replace(/"/g, '\\"')}"`;

function delegateProbeVars(scriptsDir: string, platform: NodeJS.Platform): Record<string, string> {
  return {
    SKILL_NAME: DELEGATE_PROBE_SKILL_NAME,
    PROBE_CMD: nodeCmd(path.join(scriptsDir, 'probe.mjs'), platform),
    DIFF_CMD: nodeCmd(path.join(scriptsDir, 'diff.mjs'), platform),
    TUNING_CMD: nodeCmd(path.join(scriptsDir, 'tuning.mjs'), platform),
  };
}

/** 渲染 SKILL.md 正文（测试用） */
export function delegateProbeSkillMarkdown(scriptsDir: string, platform: NodeJS.Platform = process.platform): string {
  return fillTemplate(readSkillAsset('delegateProbe'), delegateProbeVars(scriptsDir, platform));
}

/** 生成（或刷新）delegate-probe skill 到共享插件目录 */
export function ensureDelegateProbePlugin(o: DelegateProbePluginOptions): string {
  const platform = o.platform ?? process.platform;
  const dir = path.join(o.pluginDir, 'skills', DELEGATE_PROBE_SKILL_NAME);
  const scriptsDir = path.join(dir, 'scripts');
  renderSkillDir({
    dir: 'delegateProbe',
    target: dir,
    vars: delegateProbeVars(scriptsDir, platform),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
