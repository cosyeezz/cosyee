// 通用外部命令执行、版本号比较、日志脱敏、响应限量读取、npm 查找与官方安装脚本命令构造。
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isFile, killTree, spawnSpec } from './process.js';

const LOG_LINE_MAX_CHARS = 2000;
const OUTPUT_CAPTURE_MAX = 64 * 1024;

const STRICT_SEMVER_RE = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;

export interface CliCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CliCommandOpts {
  versionBackend?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

export type CliCommandRunner = (cmd: string, args: string[], opts: CliCommandOpts) => Promise<CliCommandResult>;

export interface CliFileStat {
  mtimeMs: number;
  size: number;
}

// ───────────── 版本号与文本 ─────────────

/** 严格校验版本号形如 x.y.z */
export function isStrictSemver(v: string): boolean {
  return STRICT_SEMVER_RE.test(v);
}

/** 语义化版本比较（a > b 返回 1，相等返回 0，a < b 返回 -1）；非法输入按 0 处理 */
export function compareSemver(a: string, b: string): number {
  const ma = STRICT_SEMVER_RE.exec(a.trim());
  const mb = STRICT_SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

/** 本机版本去掉预发布 / 构建后缀（如 0.144.6-alpha.1）后是否低于 latest；任一缺失或不是 x.y.z 都算否 */
export function hasNewerRelease(current: string | null, latest: string | null): boolean {
  const base = current ? current.split(/[-+]/)[0]! : null;
  return Boolean(base && latest && isStrictSemver(base) && compareSemver(latest, base) > 0);
}

/** 去掉 ANSI / OSC 转义序列与回车符 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

/** 清理单行日志：去 ANSI、遮掉令牌 / Bearer / 密钥 / 邮箱，限制长度 */
export function sanitizeLogLine(raw: string): string {
  let s = stripAnsi(raw);
  // Bearer 令牌
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  // JWT
  s = s.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]');
  // Google OAuth access / refresh token
  s = s.replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, '[REDACTED]');
  s = s.replace(/\b1\/\/[A-Za-z0-9._-]{20,}/g, '[REDACTED]');
  // OpenAI API Key（sk-... / sk-proj-... / sk-svcacct-... / sk-admin-...）
  s = s.replace(/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED]');
  // URL 查询参数中的敏感字段
  s = s.replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|key|secret|code)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
  // 键值对形式的 token / secret / key / authorization
  s = s.replace(
    /\b((?:access|refresh|id|auth|api|session|oauth)?[_-]?(?:token|secret|key|password|authorization))\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1$2[REDACTED]',
  );
  // 邮箱
  s = s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
  if (s.length > LOG_LINE_MAX_CHARS) s = s.slice(0, LOG_LINE_MAX_CHARS) + '…';
  return s;
}

export function lastNonEmptyLine(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = sanitizeLogLine(lines[i]!).trim();
    if (cleaned) return cleaned;
  }
  return null;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ───────────── 文件、进程与网络 ─────────────

export function defaultStatFile(filePath: string): CliFileStat | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/** 执行外部命令（关闭 stdin、隐藏窗口、不启用 shell，Windows 下自动处理 .cmd/.bat） */
export async function defaultRunCommand(cmd: string, args: string[], opts: CliCommandOpts): Promise<CliCommandResult> {
  if (proxyPending()) await waitProxyReady();
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
    const spec = spawnSpec(cmd, args);
    let proc: ChildProcess;
    try {
      assertProxyReady();
      proc = spawn(spec.command, spec.args, {
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: spec.verbatim,
      });
    } catch (e) {
      reject(e);
      return;
    }

    if (proc.pid && opts.versionBackend) {
      recordChild(proc.pid, 'cli-version', formatSpawnCmd(spec.command, spec.args), { backend: opts.versionBackend, direct: false });
    }
    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';

    const pushChunk = (chunk: string, isErr: boolean) => {
      if (isErr) {
        if (stderr.length < OUTPUT_CAPTURE_MAX) stderr += chunk;
        errBuf += chunk;
        const parts = errBuf.split(/\r?\n/);
        errBuf = parts.pop() ?? '';
        for (const l of parts) opts.onLine?.(l);
      } else {
        if (stdout.length < OUTPUT_CAPTURE_MAX) stdout += chunk;
        outBuf += chunk;
        const parts = outBuf.split(/\r?\n/);
        outBuf = parts.pop() ?? '';
        for (const l of parts) opts.onLine?.(l);
      }
    };

    proc.stdout?.on('data', (d: Buffer | string) => pushChunk(d.toString('utf8'), false));
    proc.stderr?.on('data', (d: Buffer | string) => pushChunk(d.toString('utf8'), true));

    const onAbort = () => {
      if (proc.pid) killTree(proc.pid);
      else try { proc.kill(); } catch { /* 忽略 */ }
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    proc.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    proc.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (outBuf) opts.onLine?.(outBuf);
      if (errBuf) opts.onLine?.(errBuf);
      if (opts.signal?.aborted) {
        reject(new Error('操作已超时或取消'));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = res.headers?.get?.('content-length');
  if (lenHeader) {
    const n = Number(lenHeader);
    if (Number.isFinite(n) && n > maxBytes) throw new Error('响应体积超出限制');
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('响应体积超出限制');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('响应体积超出限制');
  return text;
}

/**
 * 在 PATH 里找 npm，返回绝对路径；找不到时再看当前 node 所在目录（官方安装包 npm 与 node 放在一起）。
 * 必须用绝对路径启动：Windows 上以带引号的裸名 `"npm.cmd"` 经 cmd.exe 启动时，
 * 批处理里的 %~dp0 会被解析成当前工作目录，npm.cmd 就会去 cwd\node_modules\npm 找 npm-cli.js 而崩溃。
 */
export function defaultFindNpm(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .map((d) => (platform === 'win32' ? d.trim().replace(/^"|"$/g, '') : d.trim()))
    .filter((d) => d && path.isAbsolute(d));
  dirs.push(path.dirname(process.execPath));
  const names = platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm'];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}

/** 运行官方安装脚本的命令（Windows 走 PowerShell，其它平台走 bash）；地址必须是写死的常量 */
export function officialScriptCommand(platform: NodeJS.Platform, ps1Url: string, shUrl: string): { cmd: string; args: string[] } {
  if (platform === 'win32') {
    return {
      cmd: 'powershell.exe',
      args: [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `& ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing -Uri '${ps1Url}')))`,
      ],
    };
  }
  return { cmd: 'bash', args: ['-c', `set -o pipefail; curl -fsSL '${shUrl}' | bash`] };
}
