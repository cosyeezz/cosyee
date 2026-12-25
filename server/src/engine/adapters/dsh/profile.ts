import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLockedTool, type DelegateTuningPolicy, type EngineContextUsage, type ToolPolicy } from '@cosyee/shared';
import { fault, type DriverContext } from '../../contract.js';
import { bridgeTool } from '../acp/policy.js';
import type { Cli } from '../acp/rpc.js';
import { pluginEntries, type PluginOptions } from './plugin.js';

export const NODE_RANGE = '^24.22.3 || >=26.13.1';

export function supportsNode(version: string) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!parts) return false;
  const [, major, minor, patch] = parts.map(Number);
  return major === 24 && (minor > 22 || minor === 22 && patch >= 3) ||
    major === 26 && (minor > 13 || minor === 13 && patch >= 1) || major > 26;
}

/** 宿主定位器交 Node + bin.js，安装工具给 dsh 可执行文件时检查其 shebang 使用的 PATH Node。 */
export async function checkNode(ctx: DriverContext, cli: Cli) {
  const node = /(?:^|[\\/])node(?:\.exe)?$/i.test(cli.command) ? cli.command : 'node';
  let version = '';
  const fail = () => fault('ENGINE_UNAVAILABLE', 'DeepSeek Harness 需要 Node.js ' + NODE_RANGE +
    (/^v?\d+\.\d+\.\d+$/.test(version.trim()) ? '，检测到 ' + version.trim() : '，无法确认兼容版本'));
  try {
    if (node === process.execPath) version = process.versions.node;
    else {
      const proc = ctx.spawn(node, ['--version']);
      proc.child.stdout?.on('data', b => { if (version.length < 64) version += String(b); });
      proc.child.on('error', () => {});
      const timer = setTimeout(() => void proc.stop().catch(() => {}), 5000);
      try { if ((await proc.exited).code !== 0) throw fail(); }
      finally { clearTimeout(timer); }
    }
  } catch { throw fail(); }
  if (!supportsNode(version)) throw fail();
}

export const DSH_DISABLED_PLUGINS = [
  'subagent', 'agent-team', 'tool-agent-team', 'subagent-spawn-in-process', 'subagent-fork-in-process',
  'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'workflow-ptc', 'tool-workflow',
  'session-log-deepseek', 'session-telemetry-otel', 'otel', 'goal', 'tool-goal', 'goal-round-driver',
  'command-goal', 'plan-mode', 'user-questions', 'skill', 'skill-filesystem', 'tool-skill', 'tool-todo',
] as const;
const EXTRA_ALWAYS_DISABLED = ['upstream-skills'] as const;
const groups: Record<string, string[]> = {
  shell: ['tool-bash', 'tool-pwsh'], task: ['tool-jobs'], web: ['tool-web', 'web', 'web-search-deepseek',
    'web-deepseek-api', 'web-fetch-http'], read: ['tool-fs', 'tool-fs-search', 'tool-working-directory'],
  other: ['tool-plugin-manager', 'ptc-runtime', 'mcp-resources', 'tool-executor-ptc'],
};

/** tuningView 默认禁用插件里可放开的非底线项；原生子代理/团队/工作流、无人值守 plan-mode/user-questions 与非 tuningView 项不可放开 */
const TUNABLE_PLUGINS = new Set([
  'session-log-deepseek', 'session-telemetry-otel', 'otel',
  'goal', 'tool-goal', 'goal-round-driver', 'command-goal',
  'skill', 'skill-filesystem', 'tool-skill', 'tool-todo',
]);

export const DSH_LOCKED_DISABLED_PLUGINS: readonly string[] = DSH_DISABLED_PLUGINS.filter(
  id => !TUNABLE_PLUGINS.has(id) || isLockedTool(id, 'dsh'),
);

export function dshEffectiveDisabledPlugins(tuning?: DelegateTuningPolicy): string[] {
  const allow = new Set((tuning?.allow ?? []).filter(id => TUNABLE_PLUGINS.has(id) && !isLockedTool(id, 'dsh')));
  const base = DSH_DISABLED_PLUGINS.filter(id => !allow.has(id));
  const extra = (tuning?.deny ?? []).filter(id => !bridgeTool(id) && !isLockedTool(id, 'dsh'));
  return [...new Set([...base, ...extra])];
}

export function disabledPlugins(policy: ToolPolicy, tuning?: DelegateTuningPolicy) {
  const result = new Set([...dshEffectiveDisabledPlugins(tuning), ...EXTRA_ALWAYS_DISABLED]);
  const unsupported = () => { throw fault('UNSUPPORTED', 'dsh 只能按插件禁用工具，无法单独隐藏指定工具'); };
  if (policy.only) {
    if (policy.only.some(id => !bridgeTool(id))) unsupported();
    for (const p of Object.values(groups).flat()) result.add(p);
  }
  for (const key of policy.disableCategories ?? []) {
    if (['ask', 'plan', 'agent'].includes(key)) continue;
    if (policy.only) continue;
    if (!Object.hasOwn(groups, key)) unsupported();
    for (const p of groups[key]) if (!isLockedTool(p, 'dsh')) result.add(p);
  }
  for (const id of policy.disable ?? []) {
    if (bridgeTool(id) || result.has(id) || isLockedTool(id, 'dsh')) continue;
    if (policy.only) continue;
    if (!Object.values(groups).flat().includes(id)) unsupported();
    result.add(id);
  }
  return [...result];
}

export async function patchArgs(home: string, dir: string, policy: ToolPolicy, system: string,
  compact?: EngineContextUsage, plugin?: PluginOptions, tuning?: DelegateTuningPolicy) {
  const meta = await readFile(path.join(home, 'cosyee-account.json'), 'utf8').then(JSON.parse).catch(e => {
    if (e.code === 'ENOENT') return {};
    throw fault('ACCOUNT_UNAVAILABLE', '无法读取 dsh 账号配置');
  });
  const plugins: object[] = [];
  if (meta.method === 'apiKey' && meta.baseUrl) {
    plugins.push({ id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { baseURL: meta.baseUrl } });
  }
  const compaction = (thresholdRatio: number, retainRatio: number) => ({
    id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio, retainRatio },
  });
  plugins.push(compaction(0.9, 0.16), ...disabledPlugins(policy, tuning).map(id => ({ id, disabled: true })));
  if (system) {
    const plugin = path.join(dir, 'cosyee.system-prompt.mjs');
    const source = [
      "export const name = 'cosyee-system-prompt';",
      "export const inject = ['systemPrompt'];",
      'export function apply(ctx) {',
      '  ctx.systemPrompt.section({',
      "    name: 'cosyee:system-prompt',",
      "    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),",
      '    text: ' + JSON.stringify(system) + ',',
      '    interpolate: false,',
      '  });',
      '}',
      '',
    ].join('\n');
    await writeFile(plugin, source, { mode: 0o600 });
    plugins.push({ insert: [{ id: 'cosyee-system-prompt', name: pathToFileURL(plugin).href }] });
  }
  if (plugin) plugins.push({ insert: await pluginEntries(dir, plugin) });
  const args = ['--profile', 'acp'];
  // JSON 也是 YAML。补丁只写在本位置的会话私有目录，避免并发会话覆盖账号配置。
  const write = async (name: string, data: object[]) => {
    const file = path.join(dir, name);
    await writeFile(file, JSON.stringify(data), { mode: 0o600 });
    args.push('--patch', file);
  };
  await write('cosyee.patch.yml', plugins);
  if (compact) {
    const used = compact.usedTokens ?? 0;
    const window = compact.windowTokens || 1_048_576;
    if (used < 6000) throw fault('INVALID_ARGUMENT', 'dsh 上下文不足以触发压缩');
    const floor = (n: number) => Math.floor(n * 1e6) / 1e6;
    await write('cosyee.compact.' + randomUUID() + '.patch.yml',
      [compaction(floor(Math.min(0.9, used * 0.85 / window)), floor(Math.min(0.16, used * 0.15 / window)))]);
  }
  return args;
}
