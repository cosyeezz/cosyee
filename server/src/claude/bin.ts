// 定位 claude 可执行文件、构造干净的环境变量、生成 spawn 参数。
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyApiEnv, apiSettingsEnv, isVmKiro, readApiConfig, stripApiEnv, type ApiConfig } from '../accounts/api-config.js';
import { isIsolatedDir } from '../accounts/isolated.js';
import { fault } from '../engine/contract.js';
import { activeConfigDir, cosyeeHome } from '../paths.js';
import { proxyEnvValues, withProxyChildEnv } from '../proxy/env.js';
import { getProxyRuntime, onProxyRuntimeChange } from '../proxy/runtime.js';

const isWin = process.platform === 'win32';

/** 继承当前环境，但删除所有 CLAUDE_CODE_* 与 CLAUDECODE（避免被外层 Claude Code 会话的设置影响）；代理生效时叠加代理变量。 */
export function cleanEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    const key = k.toUpperCase();
    if (key.startsWith('CLAUDE_CODE_') || key === 'CLAUDECODE') continue;
    env[k] = v;
  }
  // 代理生效时：HTTPS_PROXY 等指向网关，另加 TZ / JAVA_TOOL_OPTIONS / GIT_SSH_COMMAND（只进子进程）
  return withProxyChildEnv(env);
}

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

/** 已启动的 CLI 及其 Bash 子进程无法热更新环境。只在旧环境可能绕过新策略或网关换端口时回收。 */
export function watchProxyChild(proc: ChildProcess, stop?: () => void): void {
  const pid = proc.pid;
  if (!pid) return;
  const initial = getProxyRuntime();
  const unsubscribe = onProxyRuntimeChange(next => {
    if (next.mode === 'off') return;
    if (initial.mode !== 'off' && initial.gatewayPort === next.gatewayPort &&
        initial.directDomains.every(d => next.directDomains.includes(d)) &&
        initial.directCidrs.every(c => next.directCidrs.includes(c))) return;
    unsubscribe();
    if (proc.exitCode != null || proc.signalCode != null) return;
    console.info(`[proxy] 代理策略变化，回收旧环境进程 pid=${pid}`);
    try {
      if (stop) stop();
      else killTreeSync(pid);
    } finally {
      // taskkill 失败时仍用 Node 持有的进程句柄终止 CLI，不按旧 PID 再找进程。
      if (process.platform === 'win32' && proc instanceof ChildProcess && proc.spawnfile) proc.kill('SIGKILL');
    }
  });
  proc.once('exit', unsubscribe);
  proc.once('close', unsubscribe);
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

export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

const BIN_LOOKUP_TTL_MS = 5_000;
const BIN_LOOKUP_MAX = 32;
interface BinLookupEntry {
  at: number;
  value: unknown;
  files: Array<{ path: string; mtimeMs: number; size: number }>;
}
const binLookupCaches = new Map<string, Map<string, BinLookupEntry>>();

function statSignature(paths: readonly string[]): Array<{ path: string; mtimeMs: number; size: number }> | null {
  const out: Array<{ path: string; mtimeMs: number; size: number }> = [];
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) return null;
      out.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      return null;
    }
  }
  return out;
}

function signatureMatches(files: readonly { path: string; mtimeMs: number; size: number }[]): boolean {
  for (const f of files) {
    try {
      const st = fs.statSync(f.path);
      if (!st.isFile() || st.mtimeMs !== f.mtimeMs || st.size !== f.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 正向命中缓存（5 秒 TTL + 目标文件 mtime/size 校验）：避免每次请求重复扫描 Windows PATH 的几十个目录。
 * - 只缓存「找到的文件」，不缓存 null（新安装立即生效）；
 * - 命中时校验受检文件（可执行文件及可选 package.json）的 mtime+size，文件被删改立即回退完整扫描。
 */
export function cachedBinLookup<T>(
  scope: string,
  key: string,
  checkPath: (v: T) => string | readonly string[],
  compute: () => T | null,
): T | null {
  let bucket = binLookupCaches.get(scope);
  if (!bucket) {
    bucket = new Map();
    binLookupCaches.set(scope, bucket);
  }
  const now = Date.now();
  const hit = bucket.get(key);
  if (hit && now - hit.at < BIN_LOOKUP_TTL_MS && signatureMatches(hit.files)) {
    return hit.value as T;
  }
  const val = compute();
  if (val !== null) {
    const rawPaths = checkPath(val);
    const list = typeof rawPaths === 'string' ? [rawPaths] : rawPaths;
    const files = statSignature(list);
    if (files) {
      bucket.delete(key);
      bucket.set(key, { at: now, value: val, files });
      if (bucket.size > BIN_LOOKUP_MAX) {
        const oldest = bucket.keys().next().value;
        if (oldest !== undefined) bucket.delete(oldest);
      }
    }
  } else if (hit) {
    bucket.delete(key);
  }
  return val;
}

/** 清理可执行文件定位缓存（测试用） */
export function clearBinLookupCache(): void {
  binLookupCaches.clear();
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

export interface SpawnSpec {
  command: string;
  args: string[];
  /** Windows 下 .cmd 包装时需要原样传递命令行 */
  verbatim: boolean;
}

const CMD_META = /([()\][%!^"`<>&|;,*?])/g;

/**
 * 为 Windows `cmd.exe /d /s /c` + `.cmd/.bat` 的 `%*` 二次展开安全转义单个参数：
 * 先按 Win32 CRT（CommandLineToArgvW）规则处理反斜杠与双引号并加外层引号，
 * 再对 cmd.exe 元字符做两轮 `^` 转义（防引号逃逸、命令注入与 `%VAR%` 展开）。
 */
function quoteForCmd(a: string): string {
  let s = a.replace(/(\\*)"/g, '$1$1\\"');
  s = '"' + s.replace(/(\\*)$/, '$1$1') + '"';
  s = s.replace(CMD_META, '^$1');
  s = s.replace(CMD_META, '^$1');
  return s;
}

/** 生成 spawn 的命令与参数；Windows 的 .cmd/.bat 需要经 cmd.exe /d /s /c 包装。 */
export function spawnSpec(claudePath: string, args: string[]): SpawnSpec {
  if (isWin && /\.(cmd|bat)$/i.test(claudePath)) {
    const cmd = `"${claudePath.replace(/"/g, '')}"`;
    const line = [cmd, ...args.map(quoteForCmd)].join(' ');
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { command: claudePath, args, verbatim: false };
}

/** 杀进程树（Windows 用 taskkill /T，其它平台 SIGKILL）；失败忽略。返回值在终止命令执行完后兑现。 */
export function killTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      try {
        const proc = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
        proc.once('exit', () => resolve());
        proc.once('error', () => resolve());
      } catch { resolve(); }
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch { /* ignore */ }
  return Promise.resolve();
}

/** 同步版（进程退出钩子里用）。 */
export function killTreeSync(pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } catch { /* ignore */ }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch { /* ignore */ }
  }
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  cmd: string;
  /** 进程启动时间（epoch 毫秒）；取不到时缺省 */
  startedAt?: number;
}

/** 解析 Windows `Get-CimInstance Win32_Process | Select ProcessId,ParentProcessId,CommandLine | ConvertTo-Json` 输出 */
export function parseWinProcessJson(raw: string): ProcessInfo[] {
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  const out: ProcessInfo[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const pid = Number(rec.ProcessId);
    const ppid = Number(rec.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    const cmd = typeof rec.CommandLine === 'string' ? rec.CommandLine.trim() : '';
    const started = Number(rec.StartMs);
    out.push({ pid, ppid, cmd, ...(rec.StartMs != null && Number.isFinite(started) && started > 0 ? { startedAt: started } : {}) });
  }
  return out;
}

/** ps 的 etime 格式 [[dd-]hh:]mm:ss → 毫秒；不是该格式返回 null */
export function parseEtime(s: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
  if (!m) return null;
  const n = (x: string | undefined) => Number(x ?? 0);
  return (((n(m[1]) * 24 + n(m[2])) * 60 + n(m[3])) * 60 + n(m[4])) * 1000;
}

/** 解析类 Unix `ps -A -o pid=,ppid=,etime=,command=` 输出（也兼容不带 etime 的格式） */
export function parsePsOutput(raw: string, now = Date.now()): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    let cmd = (m[3] ?? '').trim();
    let startedAt: number | undefined;
    const sp = /^(\S+)(?:\s+(.*))?$/.exec(cmd);
    const elapsed = sp ? parseEtime(sp[1]!) : null;
    if (sp && elapsed !== null) {
      startedAt = now - elapsed;
      cmd = (sp[2] ?? '').trim();
    }
    out.push({ pid, ppid, cmd, ...(startedAt !== undefined ? { startedAt } : {}) });
  }
  return out;
}

/** 在进程快照里从 rootPid 往下递归收集全部子孙进程（不含 rootPid 本身，防环） */
export function collectDescendants(rootPid: number, procs: readonly ProcessInfo[]): ProcessInfo[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const children = new Map<number, ProcessInfo[]>();
  for (const p of procs) {
    let list = children.get(p.ppid);
    if (!list) children.set(p.ppid, (list = []));
    list.push(p);
  }
  const visited = new Set<number>([rootPid]);
  const out: ProcessInfo[] = [];
  const queue: number[] = [rootPid];
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]!;
    const kids = children.get(cur);
    if (!kids) continue;
    for (const k of kids) {
      if (visited.has(k.pid)) continue;
      visited.add(k.pid);
      out.push(k);
      queue.push(k.pid);
    }
  }
  return out;
}

function execStdout(cmd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    let child: ReturnType<typeof spawn>;
    const finish = (v: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(v);
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch { /* ignore */ }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? out : null));
  });
}

/** 取当前系统全部进程快照；失败或超时返回空数组 */
export async function listProcesses(timeoutMs = 8000): Promise<ProcessInfo[]> {
  if (process.platform === 'win32') {
    const script =
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,' +
      "@{n='StartMs';e={ if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } }} | ConvertTo-Json -Compress";
    const raw = await execStdout('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], timeoutMs);
    return raw ? parseWinProcessJson(raw) : [];
  }
  const raw = await execStdout('ps', ['-A', '-o', 'pid=,ppid=,etime=,command='], timeoutMs);
  return raw ? parsePsOutput(raw) : [];
}

/** 收集指定 pid 的全部子孙进程（不含 pid 本身）；失败或超时返回空数组 */
export async function listDescendants(pid: number, timeoutMs = 8000): Promise<ProcessInfo[]> {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  const procs = await listProcesses(timeoutMs);
  return collectDescendants(pid, procs);
}
