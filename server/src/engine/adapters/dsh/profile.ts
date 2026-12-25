import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLockedTool, type DelegateTuningPolicy, type EngineContextUsage, type ToolPolicy } from '@cosyee/shared';
import { codeBuddyBuiltinModels } from '../../../codebuddy/native/codebuddy/models.js';
import { DELEGATE_NATIVE_COMPACT_RATIO, nativeCompactTokens } from '../../../delegate/compact.js';
import { fault, type DriverContext } from '../../contract.js';
import { bridgeTool } from '../acp/policy.js';
import type { Cli } from '../acp/rpc.js';
import { pluginEntries, type PluginOptions } from './plugin.js';

export const NODE_RANGE = '^24.22.3 || >=26.13.1';

/** dsh 内置目录里官方模型的上下文窗口（dsh-llm-deepseek 的 OFFICIAL_CONTEXT_WINDOW） */
export const DSH_CONTEXT_WINDOW = 1_048_576;
/** dsh 内置目录外模型的默认上下文窗口（dsh-llm-deepseek 的 defaultContextWindow） */
export const DSH_DEFAULT_CONTEXT_WINDOW = 1_000_000;
/** dsh 官方模型预留输出与压缩 headroom（用于估算触发上限） */
export const DSH_RESERVED_OUTPUT = 256_000;
export const DSH_COMPACT_HEADROOM = 65_536;
export const DSH_COMPACT_THRESHOLD_RATIO = DELEGATE_NATIVE_COMPACT_RATIO;
export const DSH_COMPACT_RETAIN_RATIO = 0.16;
export const DSH_COMPACT_MIN_TOKENS = 6_000;

export interface DshCompactRatios {
  thresholdRatio: number;
  retainRatio: number;
}

/** dsh-llm-deepseek config.ts 的 catalogModel 条目结构 */
export interface DshCatalogModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  inputModalities: readonly ('text' | 'image')[];
}

const floor6 = (n: number): number => Math.floor(n * 1e6) / 1e6;
const ceil6 = (n: number): number => Math.ceil(n * 1e6) / 1e6;

/** 按 compaction-basic 的触发公式计算实际触发 token 数 */
export function dshCompactTriggerTokens(
  thresholdRatio: number,
  window = DSH_CONTEXT_WINDOW,
  reservedOutput = DSH_RESERVED_OUTPUT,
  headroom = DSH_COMPACT_HEADROOM,
): number {
  return Math.floor(Math.min(window * thresholdRatio, window - reservedOutput - headroom));
}

/** 判断 baseURL 是否指向本机 Cosyee 内置 CodeBuddy 网关（127.0.0.1 / localhost 且路径以 /codebuddy 开头） */
export function isLocalCodeBuddyGatewayUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') return false;
  return u.pathname === '/codebuddy' || u.pathname.startsWith('/codebuddy/');
}

/**
 * 本机 CodeBuddy 网关暴露给 dsh 的模型目录（取自 codeBuddyBuiltinModels）：
 * 只取 DeepSeek 型号，且与 dsh 内置顺序一致把 deepseek-v4.1-flash 放首位作为默认模型。
 */
export function dshCodeBuddyGatewayModels(): DshCatalogModel[] {
  const all = codeBuddyBuiltinModels();
  const deepseek = all.filter((m) => m.id.toLowerCase().startsWith('deepseek-'));
  const picked = deepseek.length > 0 ? deepseek : all;
  const sorted = [...picked].sort((a, b) => {
    const aFlash = a.id === 'deepseek-v4.1-flash' ? 0 : 1;
    const bFlash = b.id === 'deepseek-v4.1-flash' ? 0 : 1;
    return aFlash - bFlash;
  });
  return sorted.map((m) => {
    const modalities = m.input.filter((x): x is 'text' | 'image' => x === 'text' || x === 'image');
    return {
      id: m.id,
      name: m.name,
      contextWindow: m.contextWindow ?? DSH_DEFAULT_CONTEXT_WINDOW,
      maxTokens: m.maxOutputTokens ?? DSH_RESERVED_OUTPUT,
      inputModalities: modalities.length > 0 ? modalities : ['text'],
    };
  });
}

/** 解析当前 dsh 配置下实际生效的模型上下文窗口 W */
export function dshEffectiveContextWindow(o: { baseUrl?: string | null; model?: string | null; window?: number | null } = {}): number {
  if (typeof o.window === 'number' && Number.isFinite(o.window) && o.window > 0) return o.window;
  if (isLocalCodeBuddyGatewayUrl(o.baseUrl)) {
    const models = dshCodeBuddyGatewayModels();
    if (o.model) {
      const want = o.model.trim().toLowerCase();
      const hit = models.find((m) => m.id.toLowerCase() === want || m.name.toLowerCase() === want);
      if (hit) return hit.contextWindow;
    }
    if (models[0]) return models[0].contextWindow;
    return DSH_DEFAULT_CONTEXT_WINDOW;
  }
  return DSH_CONTEXT_WINDOW;
}

/** 按实际生效模型窗口计算原生兜底压缩比例（目标约 90%，且不低于宿主阈值） */
export function dshNativeCompactRatios(window = DSH_CONTEXT_WINDOW): DshCompactRatios {
  const w = Number.isFinite(window) && window > 0 ? window : DSH_CONTEXT_WINDOW;
  const targetTokens = nativeCompactTokens(w);
  const thresholdRatio = Math.min(0.95, Math.max(DSH_COMPACT_THRESHOLD_RATIO, ceil6(targetTokens / w)));
  const retainRatio = Math.min(DSH_COMPACT_RETAIN_RATIO, floor6(thresholdRatio * 0.2));
  return { thresholdRatio, retainRatio };
}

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
  'upstream-skills',
] as const;
const groups: Record<string, string[]> = {
  shell: ['tool-bash', 'tool-pwsh'], task: ['tool-jobs'], web: ['tool-web', 'web', 'web-search-deepseek',
    'web-deepseek-api', 'web-fetch-http'], read: ['tool-fs', 'tool-fs-search', 'tool-working-directory'],
  other: ['tool-plugin-manager', 'ptc-runtime', 'mcp-resources', 'tool-executor-ptc'],
};

/** tuningView 默认禁用插件里可放开的非底线项；原生子代理/团队/工作流、无人值守 plan-mode/user-questions 与 upstream-skills 不可放开 */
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
  const result = new Set(dshEffectiveDisabledPlugins(tuning));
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
  const baseUrl = meta.method === 'apiKey' && typeof meta.baseUrl === 'string' && meta.baseUrl ? meta.baseUrl : null;
  const plugins: object[] = [];
  if (baseUrl) {
    if (isLocalCodeBuddyGatewayUrl(baseUrl)) {
      const models = dshCodeBuddyGatewayModels();
      const defaultContextWindow = models[0]?.contextWindow ?? DSH_DEFAULT_CONTEXT_WINDOW;
      plugins.push({
        id: 'llm-deepseek',
        name: '@deepseek-ai/dsh-llm-deepseek-api-key',
        config: { baseURL: baseUrl, defaultContextWindow, models },
      });
    } else {
      plugins.push({ id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { baseURL: baseUrl } });
    }
  }
  const compaction = (thresholdRatio: number, retainRatio: number) => ({
    id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio, retainRatio },
  });
  const nativeRatios = dshNativeCompactRatios(dshEffectiveContextWindow({ baseUrl }));
  plugins.push(compaction(nativeRatios.thresholdRatio, nativeRatios.retainRatio), ...disabledPlugins(policy, tuning).map(id => ({ id, disabled: true })));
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
    const used = compact.usedTokens;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < DSH_COMPACT_MIN_TOKENS) {
      throw fault('INVALID_ARGUMENT', 'dsh 上下文不足以触发压缩');
    }
    const window = dshEffectiveContextWindow({ baseUrl, window: compact.windowTokens });
    const thresholdRatio = floor6(Math.min(DSH_COMPACT_THRESHOLD_RATIO, used * 0.85 / window));
    const retainRatio = floor6(Math.min(DSH_COMPACT_RETAIN_RATIO, used * 0.15 / window));
    if (!(thresholdRatio > 0 && retainRatio > 0 && retainRatio < thresholdRatio && thresholdRatio < 1)) {
      throw fault('INVALID_ARGUMENT', 'dsh 上下文不足以触发压缩');
    }
    await write('cosyee.compact.' + randomUUID() + '.patch.yml', [compaction(thresholdRatio, retainRatio)]);
  }
  return args;
}
