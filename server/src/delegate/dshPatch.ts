// dsh 的 profile 覆盖层（--patch <file>）：Cosyee 每次起进程前写到账号目录，按条目 id 禁用插件 / 改配置。
// 格式与 profiles/<profile>/cordis.patch.yml 相同：顶层 YAML 数组，每项 { id, name?, config?, disabled? }。
import fs from 'node:fs';
import path from 'node:path';

export const DSH_PATCH_FILE = 'cosyee.patch.yml';

/**
 * 委派时必须禁用的插件：
 * - 子代理 / 团队 / 工作流：委派任务本身就是子代理，不许再往下分派（DELEGATE_ROLE_INSTRUCTIONS 同理）；
 * - session-log-deepseek：会把会话内容上传到 DeepSeek（日志里能看到 delivery-accepted），委派不该外发；
 * - 遥测（otel）：DSH_TELEMETRY_DISABLED 之外再兜一层；
 * - goal / plan-mode / user-questions：都要人在终端里交互，无头委派用不上，开着只会卡住等回答。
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
];

/** API Key 路由插件（自定义 Base URL 写到它的 config.baseURL） */
export const DSH_API_KEY_LLM = { id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key' } as const;

const q = (s: string): string => JSON.stringify(s);

/** 生成覆盖层 YAML；baseUrl 为 null 时不改路由 */
export function renderDshPatch(o: { baseUrl?: string | null } = {}): string {
  const lines = ['# Cosyee 生成，每次启动 dsh 前覆盖；不要手改。'];
  if (o.baseUrl) {
    lines.push(`- id: ${DSH_API_KEY_LLM.id}`, `  name: ${q(DSH_API_KEY_LLM.name)}`, '  config:', `    baseURL: ${q(o.baseUrl)}`);
  }
  for (const id of DSH_DISABLED_PLUGINS) lines.push(`- id: ${id}`, '  disabled: true');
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
