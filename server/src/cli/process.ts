// 通用子进程工具：构造干净环境变量、代理环境回收监听、可执行文件查找缓存、spawn 参数包装、杀进程树与进程快照。
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { withProxyChildEnv } from '../proxy/env.js';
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
export function spawnSpec(execPath: string, args: string[]): SpawnSpec {
  if (isWin && /\.(cmd|bat)$/i.test(execPath)) {
    const cmd = `"${execPath.replace(/"/g, '')}"`;
    const line = [cmd, ...args.map(quoteForCmd)].join(' ');
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { command: execPath, args, verbatim: false };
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

/** 终止自己启动的 CLI。Windows 上 .cmd / npx 只是包装进程，单杀它会留下真正干活的子进程。 */
export function killChild(proc: ChildProcess): void {
  // 退出后编号可能已分给别的进程；退出事件到达前 Node 一直握着句柄，编号不会被重用
  // 后代可能还占着管道；退出后关掉自己这一端，等 close 的调用方才能结束
  const drop = () => { for (const pipe of proc.stdio ?? []) pipe?.destroy(); };
  if (proc.exitCode !== null || proc.signalCode !== null) return drop();
  proc.once('exit', drop);
  if (proc.pid) void killTree(proc.pid);
  else try { proc.kill('SIGKILL'); } catch { /* 没起来 */ }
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
