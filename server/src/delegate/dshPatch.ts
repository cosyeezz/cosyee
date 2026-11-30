// dsh 的 profile 覆盖层（--patch <file>）：Cosyee 每次起进程前写到账号目录，按条目 id 禁用插件 / 改配置。
// 格式与 profiles/<profile>/cordis.patch.yml 相同：顶层 YAML 数组，每项 { id, name?, config?, disabled? }。
import fs from 'node:fs';
import path from 'node:path';
import { tunedDenyList } from '@cosyee/shared';
import { DELEGATE_AUTO_COMPACT_TOKENS } from './compact.js';
import { getDelegateTuning } from './tuning.js';

export const DSH_PATCH_FILE = 'cosyee.patch.yml';

/**
 * 委派时必须禁用的插件：
 * - 子代理 / 团队 / 工作流：委派任务本身就是子代理，不许再往下分派（DELEGATE_ROLE_INSTRUCTIONS 同理）；
 * - session-log-deepseek：会把会话内容上传到 DeepSeek（日志里能看到 delivery-accepted），委派不该外发；
 * - 遥测（otel）：DSH_TELEMETRY_DISABLED 之外再兜一层；
 * - goal / plan-mode / user-questions：都要人在终端里交互，无头委派用不上，开着只会卡住等回答；
 * - skill / skill-filesystem / tool-skill / tool-todo：委派不加载 CLI 自带 skill，也不用 todo 工具。
 */
export const DSH_DISABLED_PLUGINS: readonly string[] = [
  'subagent',
  'agent-team',
  'tool-agent-team',
  'subagent-spawn-in-process',
  'subagent-fork-in-process',
  'tool-subagent-control',
  'tool-subagent',
  'tool-subagent-fork',
  'workflow-ptc',
  'tool-workflow',
  'session-log-deepseek',
  'session-telemetry-otel',
  'otel',
  'goal',
  'tool-goal',
  'goal-round-driver',
  'command-goal',
  'plan-mode',
  'user-questions',
  'skill',
  'skill-filesystem',
  'tool-skill',
  'tool-todo',
];

/** API Key 路由插件（自定义 Base URL 写到它的 config.baseURL） */
export const DSH_API_KEY_LLM = { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key' } as const;

/**
 * 上下文自动压缩插件。acp profile 的 dsh-base 层插入了它但没给 config（0.2.2-rc.5 核实），patch 按 id 整块写 config。
 * 插件没有直接的 token 阈值，只有比例（config 是扁平结构，多写不认识的键插件会报错）：
 *   触发点 = floor(min(窗口 × thresholdRatio, 窗口 − 预留输出 − headroomTokens))，默认 thresholdRatio 0.8；
 *   压缩时原样保留的最近内容 = floor((窗口 − 预留输出) × retainRatio)，默认 0.16，要求 retainRatio < thresholdRatio。
 */
export const DSH_COMPACTION = { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' } as const;

/** dsh 内置目录里官方模型的上下文窗口（dsh-llm-deepseek 的 OFFICIAL_CONTEXT_WINDOW） */
export const DSH_CONTEXT_WINDOW = 1_048_576;

/** 向上取到 6 位小数，保证 floor(窗口 × 比例) 不会比目标触发点少 1 */
const ceil6 = (n: number): number => Math.ceil(n * 1e6) / 1e6;

export const DSH_COMPACT_THRESHOLD_RATIO = ceil6(DELEGATE_AUTO_COMPACT_TOKENS / DSH_CONTEXT_WINDOW);
/**
 * 保留比例跟着触发点按默认的 0.16 / 0.8 缩小：只降 thresholdRatio 的话，默认 0.16 要原样保留约 16.7 万，
 * 压完离 19 万很近，会反复压缩
 */
export const DSH_COMPACT_RETAIN_RATIO = ceil6(DSH_COMPACT_THRESHOLD_RATIO * (0.16 / 0.8));

const q = (s: string): string => JSON.stringify(s);

/** 生成覆盖层 YAML；baseUrl 为 null 时不改路由 */
export function renderDshPatch(o: { baseUrl?: string | null } = {}): string {
  const lines = ['# Cosyee 生成，每次启动 dsh 前覆盖；不要手改。'];
  if (o.baseUrl) {
    lines.push(`- id: ${DSH_API_KEY_LLM.id}`, `  name: ${q(DSH_API_KEY_LLM.name)}`, '  config:', `    baseURL: ${q(o.baseUrl)}`);
  }
  lines.push(
    `- id: ${DSH_COMPACTION.id}`,
    `  name: ${q(DSH_COMPACTION.name)}`,
    '  config:',
    `    thresholdRatio: ${DSH_COMPACT_THRESHOLD_RATIO}`,
    `    retainRatio: ${DSH_COMPACT_RETAIN_RATIO}`,
  );
  for (const id of tunedDenyList(DSH_DISABLED_PLUGINS, 'dsh', getDelegateTuning())) lines.push(`- id: ${id}`, '  disabled: true');
  return lines.join('\n') + '\n';
}

/** 写覆盖层到账号目录，返回绝对路径；内容没变不重写 */
export function writeDshPatch(dir: string, o: { baseUrl?: string | null } = {}): string {
  const p = path.join(path.resolve(dir), DSH_PATCH_FILE);
  const text = renderDshPatch(o);
  try {
    if (fs.readFileSync(p, 'utf8') === text) return p;
  } catch { /* 不存在 */ }
  fs.writeFileSync(p, text, { mode: 0o600 });
  return p;
}
