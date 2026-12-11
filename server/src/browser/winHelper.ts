// Windows 窗口助手：常驻 PowerShell（win-window.ps1），通过 stdin/stdout 每行一个 ASCII JSON 通信。
// 每个 Chrome PID 对应一个助手进程；支持 manage / hide / front / state / exclude / quit 与 minimized / mainClosed / revealedClosed / stoleFocus 事件。
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CMD_TIMEOUT_MS = 10_000;

export interface WinWindowInfo {
  hwnd: number;
  className: string;
  title: string;
  left: number;
  top: number;
  width: number;
  height: number;
  alpha: number;
  exStyle: number;
  iconic: boolean;
  excluded: boolean;
}

export interface WinManageResult {
  pid: number;
  mainHwnd: number;
  hideFailures: number[];
}

export interface WinHideResult {
  hideFailures: number[];
  fgHwnd: number;
  elapsedMs: number;
}

export interface WinFrontResult {
  hwnd: number;
  fgHwnd: number;
  foregroundOk: boolean;
  attempts: Array<{ method: string; foregroundOk: boolean; elapsedMs: number }>;
  elapsedMs: number;
}

export interface WinFrontOptions {
  allowExcluded?: boolean;
}

export interface WinStateResult {
  pid: number;
  mode: 'background' | 'foreground';
  mainHwnd: number;
  revealedHwnd?: number;
  fgHwnd: number;
  windows: WinWindowInfo[];
  showEvents: Array<Record<string, unknown>>;
}

export type WinHelperEvent =
  | { event: 'minimized'; pid: number; hwnd: number }
  | { event: 'mainClosed'; pid: number; hwnd: number }
  | { event: 'revealedClosed'; pid: number; hwnd: number }
  | { event: 'stoleFocus'; pid: number; hwnd: number; previous: number; foreground: number; restored: boolean; elapsedMs: number };

export interface WindowHelperLike {
  manage(pid: number): Promise<WinManageResult>;
  hide(pid?: number): Promise<WinHideResult>;
  front(pid?: number, hwnd?: number, opts?: WinFrontOptions): Promise<WinFrontResult>;
  state(pid?: number): Promise<WinStateResult>;
  exclude(hwnd: number, pid?: number): Promise<{ hwnd: number }>;
  include?(hwnd: number, pid?: number): Promise<{ hwnd: number }>;
  quit(): Promise<void>;
  onEvent(cb: (ev: WinHelperEvent) => void): () => void;
  dispose(): void;
}

export function findWinWindowScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.COSYEE_WIN_WINDOW_PS1,
    path.join(here, 'win-window.ps1'),
    path.resolve(here, '../../src/browser/win-window.ps1'),
    path.resolve(process.cwd(), 'server/src/browser/win-window.ps1'),
    path.resolve(process.cwd(), 'src/browser/win-window.ps1'),
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error('win-window.ps1 not found (set COSYEE_WIN_WINDOW_PS1 or copy it next to server.mjs)');
}

function powershellExe(): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  if (root) {
    const p = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (existsSync(p)) return p;
  }
  return 'powershell.exe';
}

export type HelperSpawner = (scriptPath: string) => ChildProcess;

function defaultSpawner(scriptPath: string): ChildProcess {
  return spawn(
    powershellExe(),
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
}

interface PendingCmd {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class WindowHelper implements WindowHelperLike {
  private child: ChildProcess | null = null;
  private managedPid: number | null = null;
  private manageQueue: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private pending = new Map<number, PendingCmd>();
  private eventListeners = new Set<(ev: WinHelperEvent) => void>();
  private buf = '';
  private stderrTail = '';

  constructor(private readonly opts: { scriptPath?: string; spawner?: HelperSpawner; timeoutMs?: number } = {}) {}

  private ensureProcess(): ChildProcess {
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;
    const script = this.opts.scriptPath ?? findWinWindowScript();
    const spawner = this.opts.spawner ?? defaultSpawner;
    const child = spawner(script);
    this.child = child;
    this.buf = '';
    this.stderrTail = '';

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.child !== child) return;
      this.buf += String(chunk);
      let idx: number;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (line) this.handleLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-1000);
    });

    const onEnd = (reason: string): void => {
      if (this.child !== child) return;
      this.child = null;
      this.managedPid = null;
      const err = new Error(this.stderrTail.trim() ? `${reason}: ${this.stderrTail.trim()}` : reason);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    };

    child.on('error', (e) => onEnd(`窗口助手启动失败: ${e.message}`));
    child.on('exit', (code) => onEnd(`窗口助手已退出 (code=${code ?? 'null'})`));
    return child;
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg.event === 'string') {
      const ev = msg as unknown as WinHelperEvent;
      for (const cb of [...this.eventListeners]) {
        try {
          cb(ev);
        } catch { /* ignore */ }
      }
      return;
    }
    const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
    if (!Number.isFinite(id)) return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (msg.ok === true) p.resolve(msg);
    else p.reject(new Error(typeof msg.error === 'string' ? msg.error : '窗口助手命令失败'));
  }

  private sendCmd<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const child = this.ensureProcess();
    if (!child.stdin || child.stdin.destroyed) {
      return Promise.reject(new Error('窗口助手 stdin 不可用'));
    }
    const id = this.nextId++;
    const timeoutMs = this.opts.timeoutMs ?? CMD_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`窗口助手命令超时: ${cmd}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (data: Record<string, unknown>) => void,
        reject,
        timer,
      });
      const payload = JSON.stringify({ id, cmd, ...args }) + '\n';
      child.stdin!.write(payload, 'ascii', (err) => {
        if (!err) return;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(err);
      });
    });
  }

  manage(pid: number): Promise<WinManageResult> {
    const run = this.manageQueue.then(() => this.doManage(pid), () => this.doManage(pid));
    this.manageQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async doManage(pid: number): Promise<WinManageResult> {
    if (this.managedPid !== null && this.managedPid !== pid) {
      await this.quit().catch(() => {});
    }
    try {
      const res = await this.sendCmd<WinManageResult>('manage', { pid });
      this.managedPid = pid;
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/one Chrome pid per helper/i.test(msg)) {
        // 助手残留了旧 PID 状态：销毁旧助手进程后拉新助手重试一次
        this.dispose();
        const res = await this.sendCmd<WinManageResult>('manage', { pid });
        this.managedPid = pid;
        return res;
      }
      throw err;
    }
  }

  hide(pid?: number): Promise<WinHideResult> {
    return this.sendCmd<WinHideResult>('hide', pid !== undefined ? { pid } : {});
  }

  front(pid?: number, hwnd?: number, opts?: WinFrontOptions): Promise<WinFrontResult> {
    const args: Record<string, unknown> = {};
    if (pid !== undefined) args.pid = pid;
    if (hwnd !== undefined) args.hwnd = hwnd;
    if (opts?.allowExcluded) args.allowExcluded = true;
    return this.sendCmd<WinFrontResult>('front', args);
  }

  state(pid?: number): Promise<WinStateResult> {
    return this.sendCmd<WinStateResult>('state', pid !== undefined ? { pid } : {});
  }

  exclude(hwnd: number, pid?: number): Promise<{ hwnd: number }> {
    const args: Record<string, unknown> = { hwnd };
    if (pid !== undefined) args.pid = pid;
    return this.sendCmd<{ hwnd: number }>('exclude', args);
  }

  include(hwnd: number, pid?: number): Promise<{ hwnd: number }> {
    const args: Record<string, unknown> = { hwnd };
    if (pid !== undefined) args.pid = pid;
    return this.sendCmd<{ hwnd: number }>('include', args);
  }

  async quit(): Promise<void> {
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      this.child = null;
      this.managedPid = null;
      return;
    }
    try {
      await this.sendCmd('quit');
    } catch { /* ignore */ }
    this.dispose();
  }

  onEvent(cb: (ev: WinHelperEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => {
      this.eventListeners.delete(cb);
    };
  }

  dispose(): void {
    const c = this.child;
    this.child = null;
    this.managedPid = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('窗口助手已销毁'));
    }
    this.pending.clear();
    if (c) {
      try {
        c.stdin?.end();
      } catch { /* ignore */ }
      if (!c.killed && c.exitCode === null) {
        try {
          c.kill();
        } catch { /* ignore */ }
      }
    }
  }
}
