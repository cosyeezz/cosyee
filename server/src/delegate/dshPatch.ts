// dsh 的 profile 覆盖层（--patch <file>）：Cosyee 每次起进程前写到账号目录，按条目 id 禁用插件 / 改配置。
// 格式与 profiles/<profile>/cordis.patch.yml 相同：顶层 YAML 数组，每项 { id, name?, config?, disabled? }。
import fs from 'node:fs';
import path from 'node:path';
import { tunedDenyList } from '@cosyee/shared';
import { codeBuddyBuiltinModels } from '../codebuddy/native/codebuddy/models.js';
import { DELEGATE_NATIVE_COMPACT_RATIO, nativeCompactTokens } from './compact.js';
import { getDelegateTuning } from './tuning.js';

export const DSH_PATCH_FILE = 'cosyee.patch.yml';
/** 按需压缩临时覆盖层默认文件名（独立于 cosyee.patch.yml，避免污染常驻进程配置） */
export const DSH_COMPACT_PATCH_FILE = 'cosyee.compact.patch.yml';
/** 文本模式（翻译 / 邮件整理）专用覆盖层：禁用全部工具插件，独立于 cosyee.patch.yml，不影响委派 */
export const DSH_TEXT_ONLY_PATCH_FILE = 'cosyee.text-only.patch.yml';

/** 文本模式禁用的全部工具与交互插件（dsh 0.2.2-rc.5 实测名单） */
export const DSH_TEXT_ONLY_DISABLED_PLUGINS: readonly string[] = [
  'tool-plugin-manager',
  'user-questions',
  'tool-working-directory',
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-fs',
  'tool-fs-search',
  'tool-skill',
  'goal',
  'tool-goal',
  'plan-mode',
  'subagent',
  'agent-team',
  'tool-agent-team',
  'subagent-spawn-in-process',
  'subagent-fork-in-process',
  'tool-subagent-control',
  'tool-subagent',
  'tool-subagent-fork',
  'ptc-runtime',
  'workflow-ptc',
  'tool-workflow',
  'tool-todo',
  'tool-web',
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
  'mcp-resources',
  'tool-executor-ptc',
];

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
/** dsh 内置目录外模型的默认上下文窗口（dsh-llm-deepseek 的 defaultContextWindow） */
export const DSH_DEFAULT_CONTEXT_WINDOW = 1_000_000;
/** dsh 官方模型预留输出与压缩 headroom（用于估算触发上限） */
export const DSH_RESERVED_OUTPUT = 256_000;
export const DSH_COMPACT_HEADROOM = 65_536;

/** 按 compaction-basic 的触发公式计算实际触发 token 数 */
export function dshCompactTriggerTokens(
  thresholdRatio: number,
  window = DSH_CONTEXT_WINDOW,
  reservedOutput = DSH_RESERVED_OUTPUT,
  headroom = DSH_COMPACT_HEADROOM,
): number {
  return Math.floor(Math.min(window * thresholdRatio, window - reservedOutput - headroom));
}

/**
 * 原生自动压缩仅作宿主压缩失败时的兜底，目标尽量接近窗口 90%（DELEGATE_NATIVE_COMPACT_RATIO）：
 *   触发点 = floor(min(W × thresholdRatio, W − reservedOutput − headroom))
 * - 官方 1M 模型（W=1_048_576, reservedOutput=256_000, headroom=65_536）：
 *   W × 0.9 = 943_718 > W − 256_000 − 65_536 = 727_040，受公式上限约束，实际触发在 727_040（约 69.3%，远高于 19 万宿主阈值）；
 * - 目录外默认模型（W=1_000_000）：实际触发在 678_464（约 67.8%，同样远高于 19 万）；
 * - 预留输出更小的模型则按 90% 触发。
 */
export const DSH_COMPACT_THRESHOLD_RATIO = DELEGATE_NATIVE_COMPACT_RATIO;
/**
 * 兜底压缩保留比例沿用插件默认 0.16（< 0.9）：
 * 官方 1M 模型保留 floor((1_048_576 − 256_000) × 0.16) = 126_812 tokens（约占 72.7 万触发点的 17.4%，且低于 19 万宿主阈值）。
 */
export const DSH_COMPACT_RETAIN_RATIO = 0.16;

/** 按需压缩允许触发的最小当前上下文用量（过小会话扣除系统提示词与摘要后难以下降，直接跳过） */
export const DSH_COMPACT_MIN_TOKENS = 6_000;

export interface DshCompactRatios {
  thresholdRatio: number;
  retainRatio: number;
}

const floor6 = (n: number): number => Math.floor(n * 1e6) / 1e6;
const ceil6 = (n: number): number => Math.ceil(n * 1e6) / 1e6;

/** dsh-llm-deepseek config.ts 的 catalogModel 条目结构 */
export interface DshCatalogModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  inputModalities: readonly ('text' | 'image')[];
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

/**
 * 解析当前 dsh 配置下实际生效的模型上下文窗口 W：
 * - 显式提供正数 window 时优先使用；
 * - baseUrl 指向本机 CodeBuddy 网关时，从网关模型目录取对应模型（或首位默认模型）的 contextWindow；
 * - 其余（官方直连或普通自定义中转）沿用 DSH_CONTEXT_WINDOW。
 */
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

/**
 * 按当前上下文用量 U 与模型窗口 W 计算临时压缩覆盖层的两个比例：
 * - thresholdRatio 取 0.85 × U / W（向下取 6 位小数，上限不超过兜底比例），确保触发点略低于当前用量 U
 *   （即使目录外模型 W=1_000_000，触发点也约 0.81 × U < U），同时留出足够余量避免压缩后仍高于阈值；
 * - retainRatio 取 0.15 × U / W（保留尾部约 (W − reservedOutput)/W × 15% ≈ 11%–15% 的当前用量），
 *   严格小于 thresholdRatio 且足够小，避免 selectCompactableRange 返回 null 静默跳过。
 * - 用量未知、非正或小于 DSH_COMPACT_MIN_TOKENS 时返回 null（由调用方返回 ok:false）。
 */
export function computeDshCompactRatios(usedTokens: number | undefined, window = DSH_CONTEXT_WINDOW): DshCompactRatios | null {
  if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens) || usedTokens < DSH_COMPACT_MIN_TOKENS) return null;
  if (!Number.isFinite(window) || window <= 0) return null;
  const thresholdRatio = floor6(Math.min(DSH_COMPACT_THRESHOLD_RATIO, (usedTokens * 0.85) / window));
  const retainRatio = floor6(Math.min(DSH_COMPACT_RETAIN_RATIO, (usedTokens * 0.15) / window));
  if (!(thresholdRatio > 0 && retainRatio > 0 && retainRatio < thresholdRatio && thresholdRatio < 1)) return null;
  return { thresholdRatio, retainRatio };
}

const q = (s: string): string => JSON.stringify(s);

/** 生成覆盖层 YAML；baseUrl 为 null 时不改路由；指向本机 CodeBuddy 网关时补 models 与 defaultContextWindow */
export function renderDshPatch(o: { baseUrl?: string | null } = {}): string {
  const lines = ['# Cosyee 生成，每次启动 dsh 前覆盖；不要手改。'];
  const isGateway = isLocalCodeBuddyGatewayUrl(o.baseUrl);
  const gatewayModels = isGateway ? dshCodeBuddyGatewayModels() : null;
  const effectiveWindow = isGateway
    ? (gatewayModels?.[0]?.contextWindow ?? DSH_DEFAULT_CONTEXT_WINDOW)
    : DSH_CONTEXT_WINDOW;
  if (o.baseUrl) {
    lines.push(`- id: ${DSH_API_KEY_LLM.id}`, `  name: ${q(DSH_API_KEY_LLM.name)}`, '  config:', `    baseURL: ${q(o.baseUrl)}`);
    if (gatewayModels && gatewayModels.length > 0) {
      lines.push(`    defaultContextWindow: ${effectiveWindow}`, '    models:');
      for (const m of gatewayModels) {
        lines.push(
          `      - id: ${q(m.id)}`,
          `        name: ${q(m.name)}`,
          `        contextWindow: ${m.contextWindow}`,
          `        maxTokens: ${m.maxTokens}`,
          `        inputModalities: [${m.inputModalities.map(q).join(', ')}]`,
        );
      }
    }
  }
  const nativeRatios = dshNativeCompactRatios(effectiveWindow);
  lines.push(
    `- id: ${DSH_COMPACTION.id}`,
    `  name: ${q(DSH_COMPACTION.name)}`,
    '  config:',
    `    thresholdRatio: ${nativeRatios.thresholdRatio}`,
    `    retainRatio: ${nativeRatios.retainRatio}`,
  );
  for (const id of tunedDenyList(DSH_DISABLED_PLUGINS, 'dsh', getDelegateTuning())) lines.push(`- id: ${id}`, '  disabled: true');
  return lines.join('\n') + '\n';
}

/** 生成按需压缩临时覆盖层 YAML：dsh 叠加 --patch 时整块替换 config，必须同时写 thresholdRatio 和 retainRatio */
export function renderDshCompactPatch(ratios: DshCompactRatios): string {
  return [
    '# Cosyee 临时压缩覆盖层，用完即删；不要手改。',
    `- id: ${DSH_COMPACTION.id}`,
    `  name: ${q(DSH_COMPACTION.name)}`,
    '  config:',
    `    thresholdRatio: ${ratios.thresholdRatio}`,
    `    retainRatio: ${ratios.retainRatio}`,
  ].join('\n') + '\n';
}

/** 写按需压缩临时覆盖层到账号目录（另用文件名，绝不覆盖 cosyee.patch.yml），返回绝对路径 */
export function writeDshCompactPatch(dir: string, ratios: DshCompactRatios, o: { tag?: string } = {}): string {
  const safeTag = o.tag ? o.tag.replace(/[^\w-]/g, '').slice(0, 48) : '';
  const name = safeTag ? `cosyee.compact.${safeTag}.patch.yml` : DSH_COMPACT_PATCH_FILE;
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const p = path.join(resolved, name);
  fs.writeFileSync(p, renderDshCompactPatch(ratios), { mode: 0o600 });
  return p;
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

/** 生成文本模式（翻译 / 邮件整理）覆盖层 YAML：禁用全部工具插件 */
export function renderDshTextOnlyPatch(): string {
  const lines = ['# Cosyee 文本模式覆盖层，禁用全部工具插件；不要手改。'];
  for (const id of DSH_TEXT_ONLY_DISABLED_PLUGINS) lines.push(`- id: ${id}`, '  disabled: true');
  return lines.join('\n') + '\n';
}

/** 写文本模式覆盖层到账号目录（独立文件 cosyee.text-only.patch.yml），返回绝对路径；内容没变不重写 */
export function writeDshTextOnlyPatch(dir: string): string {
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const p = path.join(resolved, DSH_TEXT_ONLY_PATCH_FILE);
  const text = renderDshTextOnlyPatch();
  try {
    if (fs.readFileSync(p, 'utf8') === text) return p;
  } catch { /* 不存在 */ }
  fs.writeFileSync(p, text, { mode: 0o600 });
  return p;
}
