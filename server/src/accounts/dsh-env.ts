// DeepSeek Harness 多账号的环境变量与启动参数：登录、探测与运行都只走这里。
// 账号隔离靠 DSH_HOME（每个账号一个目录：.credentials.yaml / profiles / sessions），
// DSH_AGENTS_HOME 也指进去，不读用户全局的 ~/.agents（技能 / 记忆）。
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv } from '../cli/process.js';

/** 不能带进子进程的 Cosyee 内部变量（同 codex-env） */
const COSYEE_SENSITIVE = /^COSYEE_(?:AGENT_TOKEN|API_URL|HOST|PORT|WEB_PORT|HOME|ACCOUNTS_DIR|[A-Z_]*ACCOUNTS_DIR|DEFS|TERM_[A-Z_]*|TERMINAL_CWD|KIRO_RS|SNIPPET|PICKER_PS|DSH)$|^COSYEE_[A-Z_]*(?:TOKEN|SECRET|KEY|PASSWORD)$/i;

/** 宿主环境里会盖过账号自己凭据 / 配置的变量：DSH_*（含 DSH_HOME、DSH_PROFILE…）与 DEEPSEEK_*（API Key、Base URL） */
const STRIPPED = /^(?:DSH_|DEEPSEEK_)/i;

/**
 * 运行 / 探测 dsh 用的环境变量：
 * - cleanEnv（去 CLAUDE_CODE_*）、去 Cosyee 内部变量、去宿主的 DSH_* / DEEPSEEK_*；
 * - DSH_HOME / DSH_AGENTS_HOME 指向账号目录；关遥测；权限模式一律完全访问（子代理不做工具权限拦截，只读只靠提示词）。
 */
export function dshAccountEnv(dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanEnv(base);
  for (const k of Object.keys(env)) {
    if (COSYEE_SENSITIVE.test(k) || STRIPPED.test(k)) delete env[k];
  }
  const home = path.resolve(dir);
  env.DSH_HOME = home;
  env.DSH_AGENTS_HOME = path.join(home, 'agents');
  env.DSH_TELEMETRY_DISABLED = '1';
  env.DSH_PERMISSION_MODE = 'danger-full-access';
  return env;
}

/** DSH_HOME 预先建好（0700），连同 agents 目录 */
export function ensureDshHome(dir: string): void {
  const home = path.resolve(dir);
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true, mode: 0o700 });
}
