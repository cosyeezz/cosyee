// Pi 多账号的环境变量：集中在这里，登录、探测与运行都只走这里。
// 账号隔离靠 PI_CODING_AGENT_DIR（每个添加的账号一个目录，里面放 auth.json / models.json / settings.json / sessions）。
// Pi 会优先用环境里的各家 API Key（ANTHROPIC_API_KEY、OPENAI_API_KEY…）与 PI_* 设置，宿主环境里的这些会盖过账号自己的凭据，
// 所以一律抹掉，只留账号目录。
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv } from '../cli/process.js';
import { nativeCompactTokens } from '../engine/shared/compact.js';
import { readObject, writePrivateJson } from './pi-status.js';

/** 不能带进子进程的 Cosyee 内部变量（含 token / 本机服务地址）；与 codex-env.ts 同一口径 */
const COSYEE_SENSITIVE = /^COSYEE_(?:AGENT_TOKEN|API_URL|HOST|PORT|WEB_PORT|HOME|ACCOUNTS_DIR|[A-Z_]*ACCOUNTS_DIR|DEFS|TERM_[A-Z_]*|TERMINAL_CWD|KIRO_RS|SNIPPET|PICKER_PS)$|^COSYEE_[A-Z_]*(?:TOKEN|SECRET|KEY|PASSWORD)$/i;

/** 各提供方认证 / 路由变量的前缀：宿主环境里的会盖过账号凭据 */
const PROVIDER_PREFIXES = [
  'PI_', 'ANTHROPIC_', 'OPENAI_', 'AZURE_OPENAI_', 'GEMINI_', 'GOOGLE_GEMINI_', 'GOOGLE_GENAI_', 'GOOGLE_VERTEX_', 'GOOGLE_CLOUD_',
  'LLAMA_', 'KIMI_', 'MOONSHOT_', 'ZAI_', 'XAI_', 'OPENROUTER_', 'DEEPSEEK_', 'MINIMAX_', 'COPILOT_', 'MISTRAL_', 'GROQ_',
  'CEREBRAS_', 'FIREWORKS_', 'TOGETHER_', 'NVIDIA_', 'HUGGINGFACE_', 'OPENCODE_', 'AI_GATEWAY_', 'QWEN_', 'DASHSCOPE_',
] as const;

const EXACT_STRIPPED = new Set(['AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_APPLICATION_CREDENTIALS', 'HF_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN']);

/** 这个变量会被 Pi 拿来当凭据 / 改变 Pi 行为，必须从账号环境里去掉 */
export function isPiStrippedVar(name: string): boolean {
  const k = name.toUpperCase();
  if (k.endsWith('_API_KEY')) return true;
  if (EXACT_STRIPPED.has(k)) return true;
  return PROVIDER_PREFIXES.some((p) => k.startsWith(p));
}

/**
 * 运行 / 探测 / 登录 pi 用的环境变量（只有 Cosyee 添加的账号，没有「默认账号」）：
 * - cleanEnv（去 CLAUDE_CODE_* / CLAUDECODE），清 Cosyee 内部变量；
 * - 去掉 PI_* 与各家 API Key / 认证变量；
 * - PI_CODING_AGENT_DIR = 账号目录；关掉版本检查与遥测（每次委派都起进程，不能每次联网）。
 */
export function piAccountEnv(dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanEnv(base);
  for (const k of Object.keys(env)) {
    if (COSYEE_SENSITIVE.test(k) || isPiStrippedVar(k)) delete env[k];
  }
  env.PI_CODING_AGENT_DIR = path.resolve(dir);
  env.PI_SKIP_VERSION_CHECK = '1';
  env.PI_TELEMETRY = '0';
  return env;
}

/** 账号目录与会话目录必须预先存在；权限 0700（Unix） */
export function ensurePiAgentDir(dir: string): void {
  fs.mkdirSync(path.resolve(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(path.resolve(dir), 'sessions'), { recursive: true, mode: 0o700 });
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 让 Pi 原生自动压缩作为兜底（触发点约窗口 90%，见 nativeCompactTokens）：写账号目录的 settings.json
 * （只能走配置文件，没有命令行参数 / 环境变量；项目级 .pi/settings.json 因 --no-approve 不生效）。
 * - Pi 的触发条件是 上下文 > 模型窗口 − reserveTokens，所以按模型写 compaction.modelOverrides["提供方/模型"].reserveTokens = 窗口 − 兜底触发点；
 * - 窗口不大于触发点或未知的模型用 Pi 默认：删掉它的 reserveTokens 覆盖（窗口变小后留着旧的大数值会一直压缩）；
 * - 其它键、列表外模型的覆盖、同一模型的其它字段都保留；内容没变不写盘；
 * - 现有文件读不出来（解析失败等）或结构不对就不动它；任何失败都不抛出，不能因此挡住委派。返回是否写了盘。
 */
export function ensurePiCompactionSettings(
  dir: string,
  models: readonly { provider: string; id: string; contextWindow: number | null }[],
): boolean {
  const file = path.join(dir, 'settings.json');
  try {
    const exists = fs.statSync(file, { throwIfNoEntry: false }) !== undefined;
    const settings = exists ? readObject(file) : {};
    if (!settings) return false;
    const before = JSON.stringify(settings);
    const compaction = settings.compaction ?? {};
    if (!isPlainObject(compaction)) return false;
    const overrides = compaction.modelOverrides ?? {};
    if (!isPlainObject(overrides)) return false;
    compaction.enabled = true;
    for (const m of models) {
      const key = `${m.provider}/${m.id}`;
      const entry = overrides[key];
      if (entry !== undefined && !isPlainObject(entry)) continue;
      const cw = m.contextWindow ?? 0;
      // Pi 只接受非负安全整数
      const reserve = Math.floor(cw - nativeCompactTokens(cw));
      if (reserve > 0 && Number.isSafeInteger(reserve)) {
        overrides[key] = { ...entry, reserveTokens: reserve };
      } else if (entry && 'reserveTokens' in entry) {
        delete entry.reserveTokens;
        if (!Object.keys(entry).length) delete overrides[key];
      }
    }
    if (Object.keys(overrides).length) compaction.modelOverrides = overrides;
    else delete compaction.modelOverrides;
    settings.compaction = compaction;
    if (exists && JSON.stringify(settings) === before) return false;
    writePrivateJson(file, settings);
    return true;
  } catch {
    return false;
  }
}
