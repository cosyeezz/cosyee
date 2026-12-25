// Codex CLI 多账号的环境变量与额外参数：集中在这里，登录、探测与运行都只走这里。
// 账号隔离靠 CODEX_HOME（每个添加的账号一个目录，里面放 auth.json / config / sessions）。
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv } from '../cli/process.js';

/** 不能带进 codex 子进程的 Cosyee 内部变量（含 token / 本机服务地址）；前缀匹配，忽略大小写 */
const COSYEE_SENSITIVE = /^COSYEE_(?:AGENT_TOKEN|API_URL|HOST|PORT|WEB_PORT|HOME|ACCOUNTS_DIR|[A-Z_]*ACCOUNTS_DIR|DEFS|TERM_[A-Z_]*|TERMINAL_CWD|KIRO_RS|SNIPPET|PICKER_PS)$|^COSYEE_[A-Z_]*(?:TOKEN|SECRET|KEY|PASSWORD)$/i;

/**
 * 添加的账号必须从环境里抹掉的变量：认证 / 路由变量会盖过账号自己的登录态；
 * PI_CODING_AGENT_DIR 指向 Pi 的账号目录，Codex 用不到，不让它看到别的引擎的凭据位置。
 */
const ACCOUNT_STRIPPED = ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'PI_CODING_AGENT_DIR'] as const;

function deleteEnvIgnoreCase(env: NodeJS.ProcessEnv, name: string): void {
  const upper = name.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === upper) delete env[k];
  }
}

/**
 * 运行 / 探测 / 登录 codex 用的环境变量：
 * - 先 cleanEnv（去 CLAUDE_CODE_* / CLAUDECODE），再清 Cosyee 内部变量（token、本机服务地址等）。
 * - dir 为 null（宿主环境，只用于版本探测这类与账号无关的调用）：其余保持宿主环境（含宿主自己的 CODEX_HOME / OPENAI_* ）。
 * - dir 非空（任一委派账号，含默认账号）：删除 ACCOUNT_STRIPPED 里的变量（忽略大小写），
 *   并设 CODEX_HOME=<dir 的绝对路径>，不让宿主的密钥泄漏给别的账号。
 */
export function codexAccountEnv(dir: string | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanEnv(base);
  for (const k of Object.keys(env)) {
    if (COSYEE_SENSITIVE.test(k)) delete env[k];
  }
  if (dir !== null) {
    for (const k of ACCOUNT_STRIPPED) deleteEnvIgnoreCase(env, k);
    env.CODEX_HOME = path.resolve(dir);
  }
  return env;
}

/**
 * 运行 / 探测 / 登录 codex 的额外全局参数：
 * - dir 为 null：空数组
 * - dir 非空：登录凭据强制写文件（不用系统钥匙串，否则多个账号会互相覆盖）
 */
export function codexAccountArgs(dir: string | null): string[] {
  if (dir === null) return [];
  return ['-c', 'cli_auth_credentials_store="file"'];
}

/** 账号目录首次生成的最小配置：不设模型，不带插件 / skill / MCP */
const MINIMAL_CONFIG_TOML = `# 委派专用的 CODEX_HOME。首次自动生成，已存在时不会覆盖。
cli_auth_credentials_store = "file"
`;

/** CODEX_HOME 必须预先存在（codex 不会替我们创建）；目录权限 0700（Unix）。缺 config.toml 时写一份最小的 */
export function ensureCodexHome(dir: string): void {
  const home = path.resolve(dir);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(path.join(home, 'config.toml'), MINIMAL_CONFIG_TOML, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e;
  }
}
