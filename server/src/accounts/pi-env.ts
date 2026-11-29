// Pi 多账号的环境变量：集中在这里，登录、探测与运行都只走这里。
// 账号隔离靠 PI_CODING_AGENT_DIR（每个添加的账号一个目录，里面放 auth.json / models.json / settings.json / sessions）。
// Pi 会优先用环境里的各家 API Key（ANTHROPIC_API_KEY、OPENAI_API_KEY…）与 PI_* 设置，宿主环境里的这些会盖过账号自己的凭据，
// 所以一律抹掉，只留账号目录。
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv } from '../claude/bin.js';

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
