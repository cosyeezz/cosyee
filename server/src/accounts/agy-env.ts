// Antigravity CLI（agy）多账号的环境变量与额外参数：集中在这里，登录与运行都只走这里。
import os from 'node:os';
import path from 'node:path';
import { cleanEnv } from '../cli/process.js';
import { HttpError } from '../workspaces.js';
import { isIsolatedDir } from './isolated.js';

/** 本机启动 agy 都要从这里取环境变量和参数，独立账号在这里统一拦住 */
function assertHostAccount(dir: string | null): void {
  if (isIsolatedDir(dir, 'agy')) throw new HttpError(409, '这个账号只能在虚拟机里使用');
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
  assertHostAccount(dir);
  const env = cleanEnv(base);
  deleteEnvIgnoreCase(env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE');
  if (dir !== null) {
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
  assertHostAccount(dir);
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
