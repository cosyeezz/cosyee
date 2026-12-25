// 定位 claude 可执行文件、构造 Claude 专用环境变量与私有设置文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyApiEnv, apiSettingsEnv, isVmKiro, readApiConfig, stripApiEnv, type ApiConfig } from '../accounts/api-config.js';
import { isIsolatedDir } from '../accounts/isolated.js';
import { cachedBinLookup, cleanEnv, isFile } from '../cli/process.js';
import { fault } from '../engine/contract.js';
import { activeConfigDir, cosyeeHome } from '../paths.js';
import { proxyEnvValues } from '../proxy/env.js';
import { getProxyRuntime } from '../proxy/runtime.js';

const isWin = process.platform === 'win32';

type BeforeClaudeEnvHook = (dir: string) => void;
type ClaudeApiResolver = (accountId: string, dir: string | null) => ApiConfig | null;
const envHooks: { value: BeforeClaudeEnvHook }[] = [];
const apiResolvers: { value: ClaudeApiResolver }[] = [];

// 同一个函数也可由不同宿主注册。只移除本次注册，不恢复已经停掉的宿主。
function register<T>(stack: { value: T }[], value: T | null): () => void {
  if (value === null) {
    stack.length = 0;
    return () => {};
  }
  const entry = { value };
  stack.push(entry);
  return () => {
    const index = stack.indexOf(entry);
    if (index >= 0) stack.splice(index, 1);
  };
}

export function setClaudeApiResolver(resolver: ClaudeApiResolver | null): () => void {
  return register(apiResolvers, resolver);
}

// 主账号目录按 id 创建。独立调用只读凭据，宿主解析失败绝不再读文件兜底。
function apiForDir(dir: string | null | undefined): ApiConfig | null {
  if (!dir) return null;
  const resolveApi = apiResolvers.at(-1)?.value;
  if (!resolveApi) return readApiConfig(dir);
  try {
    return resolveApi(path.basename(dir), dir);
  } catch {
    throw new Error('Claude 账号配置不可用');
  }
}

/** 启动 claude 构造环境变量前的钩子（供 server.ts 注册 Kiro 代理按需拉起；默认无操作，测试不意外启进程） */
export function setBeforeClaudeEnv(hook: BeforeClaudeEnvHook | null): () => void {
  return register(envHooks, hook);
}

/** Claude CLI 的凭据存储目录变量：登录凭据（.credentials.json / macOS 钥匙串条目）、刷新锁 .oauth_refresh.lock 都按它定位，缺省跟随 CLAUDE_CONFIG_DIR */
export const CRED_STORAGE_ENV = 'CLAUDE_SECURESTORAGE_CONFIG_DIR';

function envGet(env: NodeJS.ProcessEnv, name: string): string | undefined {
  for (const [k, v] of Object.entries(env)) if (k.toUpperCase() === name) return v;
  return undefined;
}

function envDel(env: NodeJS.ProcessEnv, name: string): void {
  for (const k of Object.keys(env)) if (k.toUpperCase() === name) delete env[k];
}

/**
 * 某个账号的主代理进程实际使用的凭据存储目录，作为子代理进程 CLAUDE_SECURESTORAGE_CONFIG_DIR 的值，
 * 让两边读写同一份凭据、共用同一把刷新锁（各持一份 refresh token 会互相把对方的令牌轮换作废）。
 * - 添加的账号：账号目录；
 * - 默认账号：沿用外部环境里的 CLAUDE_SECURESTORAGE_CONFIG_DIR / CLAUDE_CONFIG_DIR；都没有时为 ~/.claude，
 *   macOS 用空串（CLI 据此派生不带后缀的钥匙串服务名「Claude Code-credentials」，与默认登录一致）。
 */
export function credStorageDirFor(
  mainDir: string | null,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (mainDir) return mainDir;
  const sec = envGet(base, CRED_STORAGE_ENV);
  if (sec !== undefined) return sec;
  const cfg = envGet(base, 'CLAUDE_CONFIG_DIR');
  if (cfg) return cfg;
  return platform === 'darwin' ? '' : path.join(os.homedir(), '.claude');
}

/**
 * 启动 claude 用的环境：cleanEnv + 当前账号的 CLAUDE_CONFIG_DIR（默认账号不改，沿用外部环境）。
 * API 账号再注入它的 API Key / Base URL（覆盖外部环境里的同名变量）；
 * Kiro 账号在读取配置前先触发钩子确保本地代理已启动并完成端口同步。
 * apiDir：API / Kiro 配置的读取目录，默认同 dir；子代理空间传入主代理账号目录（CLAUDE_CONFIG_DIR 仍指向子代理空间）。
 * credDir：凭据存储目录（CLAUDE_SECURESTORAGE_CONFIG_DIR）；子代理空间传入 credStorageDirFor(主代理账号目录)，
 * 不传则添加的账号用自己的目录（去掉外部继承的值，免得各账号串用同一份凭据），默认账号沿用外部环境。
 */
const VM_KIRO_ONLY = '这个账号只能用于 Kiro';

function assertNotIsolated(dir: string | null | undefined): void {
  // 独立目录账号属于虚拟机隔离模式，无论是否关闭虚拟机模式都禁止本机读凭据或拉起钩子。
  if (isIsolatedDir(dir, 'claude')) {
    throw fault('ACCOUNT_UNAVAILABLE', '这个账号只能在虚拟机里使用');
  }
}

export function claudeEnv(
  dir: string | null = activeConfigDir(),
  apiDir: string | null = dir,
  credDir?: string,
): NodeJS.ProcessEnv {
  assertNotIsolated(dir);
  assertNotIsolated(apiDir);
  assertNotIsolated(credDir);
  const env = cleanEnv();
  // 关闭 Claude CLI 原生终端/会话标题生成，由宿主辅助模型统一负责
  env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';
  if (dir) {
    envDel(env, 'CLAUDE_CONFIG_DIR');
    env.CLAUDE_CONFIG_DIR = dir;
    envDel(env, CRED_STORAGE_ENV);
  }
  if (credDir !== undefined) {
    envDel(env, CRED_STORAGE_ENV);
    env[CRED_STORAGE_ENV] = credDir;
  }
  if (apiDir) {
    const api0 = apiForDir(apiDir);
    if (api0?.kiro && isVmKiro(api0.kiro)) throw fault('ACCOUNT_UNAVAILABLE', VM_KIRO_ONLY);
    const beforeClaudeEnvHook = envHooks.at(-1)?.value;
    const hooked = !!beforeClaudeEnvHook && !!(api0?.kiro || api0?.codebuddy);
    if (hooked) beforeClaudeEnvHook?.(apiDir);
    const api = hooked ? apiForDir(apiDir) : api0;
    if (api?.kiro && isVmKiro(api.kiro)) throw fault('ACCOUNT_UNAVAILABLE', VM_KIRO_ONLY);
    if (api) applyApiEnv(env, api);
    // 添加的订阅账号：外部环境里的 ANTHROPIC_API_KEY / BASE_URL 会盖过它自己的登录，清掉
    else if (dir) stripApiEnv(env);
  }
  return env;
}

/**
 * --settings 的 env 优先于共享 settings.json。代理开启时所有账号都要带上网关及直连范围。
 * 在 claudeEnv(dir) 之后调用：Kiro 账号那时已完成端口同步。
 */
export function apiFlagEnv(dir: string | null | undefined, withProxy = true): Record<string, string> | null {
  assertNotIsolated(dir);
  const api = apiForDir(dir);
  const proxy = withProxy ? proxyEnvValues(getProxyRuntime()) : null;
  return api || proxy ? { ...(api && apiSettingsEnv(api)), ...proxy } : null;
}

function runDir(): string {
  return path.join(cosyeeHome(), 'run');
}

/** 把含密钥的 settings 写进私有文件（目录 0700、文件 0600），返回路径，供 --settings 使用；同名覆盖 */
export function writePrivateSettings(name: string, settings: Record<string, unknown>): string {
  const dir = runDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepStalePrivateSettings(dir);
  const file = path.join(dir, `${name}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    removePrivateSettings(tmp);
    throw e;
  }
  return file;
}

let swept = false;
const STALE_PRIVATE_MS = 24 * 3600_000;

/**
 * 每个进程第一次写时清一次上次崩溃 / 被强杀留下的一次性文件（委派、拉模型列表用的，含密钥）：
 * 只清 delegate-* / models-* 与写到一半的 .tmp，且超过一天没动过的（不会是正在用的）
 */
function sweepStalePrivateSettings(dir: string): void {
  if (swept) return;
  swept = true;
  try {
    const now = Date.now();
    for (const n of fs.readdirSync(dir)) {
      if (!/^(?:delegate-|models-)/.test(n) && !n.endsWith('.tmp')) continue;
      const f = path.join(dir, n);
      try {
        if (now - fs.statSync(f).mtimeMs > STALE_PRIVATE_MS) fs.rmSync(f, { force: true });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** 删掉 writePrivateSettings 写的文件（不存在就算了） */
export function removePrivateSettings(file: string | null | undefined): void {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch { /* ignore */ }
}

/** 找 claude：COSYEE_CLAUDE > PATH > ~/.local/bin。找不到返回 null。 */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.COSYEE_CLAUDE;
  if (override) return override;
  const home = os.homedir();
  const key = `${env.PATH ?? env.Path ?? ''}\0${home}`;
  return cachedBinLookup('claude', key, (p) => p, () => {
    const names = isWin ? ['claude.exe', 'claude.cmd', 'claude.bat'] : ['claude'];
    const dirs = (env.PATH ?? env.Path ?? '')
      .split(path.delimiter)
      .map((d) => (isWin ? d.trim().replace(/^"|"$/g, '') : d.trim()))
      .filter(Boolean);
    dirs.push(path.join(home, '.local', 'bin'));
    for (const d of dirs) {
      for (const n of names) {
        const p = path.join(d, n);
        if (isFile(p)) return p;
      }
    }
    return null;
  });
}

/** 找 claude：COSYEE_CLAUDE > PATH > ~/.local/bin。找不到返回 'claude'（让 spawn 报 ENOENT）。 */
export function resolveClaude(env: NodeJS.ProcessEnv = process.env): string {
  return findClaude(env) ?? 'claude';
}
