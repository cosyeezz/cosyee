// 视频功能用的外部进程工具（ffmpeg / ffprobe / yt-dlp）：不走 shell、隐藏窗口、按行回调、超时与取消时杀进程树。

import { spawn, type ChildProcess } from 'node:child_process';
import { killTree } from '../cli/process.js';

/** 单路输出最多保留的字符数（超出部分只走 onLine，不进结果） */
const CAPTURE_MAX = 4 * 1024 * 1024;

export interface RunProcessOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** 超时毫秒；到时杀进程树，结果 timedOut=true */
  timeoutMs?: number;
  onLine?: (stream: 'stdout' | 'stderr', line: string) => void;
  /** 原样拿 stdout 字节（如 ffmpeg 输出 PCM）；提供后 stdout 不再按文本累积 */
  onStdoutData?: (chunk: Buffer) => void;
}

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export class ProcCancelled extends Error {
  constructor() {
    super('操作已取消');
    this.name = 'ProcCancelled';
  }
}

export function runProcess(cmd: string, args: string[], o: RunProcessOpts = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) {
      reject(new ProcCancelled());
      return;
    }
    let proc: ChildProcess;
    try {
      proc = spawn(cmd, args, {
        cwd: o.cwd,
        env: o.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (e) {
      reject(e);
      return;
    }

    let stdout = '';
    let stderr = '';
    const bufs = { stdout: '', stderr: '' };
    let timedOut = false;
    let settled = false;

    const push = (stream: 'stdout' | 'stderr', chunk: string) => {
      if (stream === 'stdout') {
        if (stdout.length < CAPTURE_MAX) stdout += chunk;
      } else if (stderr.length < CAPTURE_MAX) stderr += chunk;
      if (!o.onLine) return;
      bufs[stream] += chunk;
      // ffmpeg 的进度用 \r 刷新同一行，也当作分行
      const parts = bufs[stream].split(/\r\n|\r|\n/);
      bufs[stream] = parts.pop() ?? '';
      for (const l of parts) if (l) o.onLine(stream, l);
    };

    if (o.onStdoutData) proc.stdout?.on('data', (d: Buffer) => o.onStdoutData!(d));
    else proc.stdout?.on('data', (d: Buffer) => push('stdout', d.toString('utf8')));
    proc.stderr?.on('data', (d: Buffer) => push('stderr', d.toString('utf8')));

    const kill = () => {
      if (proc.pid) killTree(proc.pid);
      else try { proc.kill(); } catch { /* 忽略 */ }
    };
    const onAbort = () => kill();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = o.timeoutMs && o.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; kill(); }, o.timeoutMs)
      : null;

    const done = () => {
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
    };
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      done();
      reject(err);
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      done();
      for (const s of ['stdout', 'stderr'] as const) if (bufs[s]) o.onLine?.(s, bufs[s]);
      if (o.signal?.aborted) {
        reject(new ProcCancelled());
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}
