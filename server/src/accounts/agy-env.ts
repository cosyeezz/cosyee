// Antigravity CLI（agy）多账号的环境变量与额外参数：集中在这里，登录与运行都只走这里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tunedAllowList } from '@cosyee/shared';
import { cleanEnv } from '../claude/bin.js';
import { getDelegateTuning } from '../delegate/tuning.js';

export const AGY_DELEGATE_AGENT_NAME = 'delegate';

export const AGY_DELEGATE_AGENT_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'search_web',
] as const;

/** 子代理定义文件内容：工具表 = 默认 ∪ 覆盖放开的 − 覆盖禁用的 */
export function agyDelegateAgentContent(): string {
  return [
    '---',
    `name: ${AGY_DELEGATE_AGENT_NAME}`,
    'description: General-purpose delegated task agent.',
    `tools: [${tunedAllowList(AGY_DELEGATE_AGENT_TOOLS, 'agy', getDelegateTuning()).join(', ')}]`,
    '---',
    '',
    'Execute the assigned task directly using the available tools.',
    '',
  ].join('\n');
}

/**
 * 账号对应的 agy `--gemini-dir` 目录：
 * - dir 为 null（agy 默认目录）：~/.gemini
 * - dir 非空（<root>/<id>）：<root>（与 agyAccountArgs 里 --gemini-dir 一致）
 */
export function agyGeminiDir(dir: string | null): string {
  if (dir === null) return path.join(os.homedir(), '.gemini');
  return path.dirname(path.resolve(dir));
}

/**
 * 确保 `<geminiDir>/config/agents/delegate.md` 存在且内容最新（仅声明委派所需工具）。
 * 内容一致时不重写；写失败不影响启动。
 */
export function ensureAgyDelegateAgent(geminiDir: string): void {
  const dir = path.join(geminiDir, 'config', 'agents');
  const file = path.join(dir, `${AGY_DELEGATE_AGENT_NAME}.md`);
  const content = agyDelegateAgentContent();
  try {
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (fs.readFileSync(file, 'utf8') === content) return;
    } catch { /* 文件不存在或不可读：继续创建/覆写 */ }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  } catch { /* 写不了就算了：不影响进程启动 */ }
}

/** 删除环境变量（忽略大小写，适配 Windows） */
function deleteEnvIgnoreCase(env: NodeJS.ProcessEnv, name: string): void {
  const upper = name.toUpperCase();
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === upper) delete env[k];
  }
}

/**
 * 运行 agy 用的环境变量：
 * - dir 为 null（不接账号管理时，agy 自己的默认目录）：只 cleanEnv
 * - dir 非空（Cosyee 里登录的账号）：cleanEnv + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1（不改 USERPROFILE/HOME）
 */
export function agyAccountEnv(dir: string | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanEnv(base);
  if (dir !== null) {
    deleteEnvIgnoreCase(env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE');
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return env;
}

/**
 * 运行 / 登录 agy 的额外 CLI 参数：
 * - dir 为 null（agy 自己的默认目录）：空数组
 * - dir 非空（<root>/<id>）：['--gemini-dir', <root>, '--app-data-dir', <id>]
 */
export function agyAccountArgs(dir: string | null): string[] {
  if (dir === null) return [];
  const abs = path.resolve(dir);
  return ['--gemini-dir', path.dirname(abs), '--app-data-dir', path.basename(abs)];
}

/**
 * 登录 agy 用的环境变量：在 agyAccountEnv 基础上加 SSH_CONNECTION，
 * 让 `agy acp --login` 不弹本机浏览器，只输出登录链接等待粘贴授权码。运行时不要设。
 */
export function agyLoginEnv(dir: string | null, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = agyAccountEnv(dir, base);
  deleteEnvIgnoreCase(env, 'SSH_CONNECTION');
  env.SSH_CONNECTION = '127.0.0.1 54321 127.0.0.1 22';
  return env;
}
