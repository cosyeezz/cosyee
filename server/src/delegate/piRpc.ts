// 一个 `pi --mode rpc` 进程：stdin 写 JSON 行命令，stdout 读 JSON 行（命令响应 + 事件）。
// 每次委派 / 读模型列表起一个，用完杀进程树（Windows 上关 stdin 让它自己退出偶尔会崩溃退出，所以不靠 stdin EOF）。
import { assertProxyReady } from '../proxy/runtime.js';
import { redactSecrets } from './jsonRpc.js';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { killTree } from '../claude/bin.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface PiRpcSpec {
  meta?: { backend: string; direct: boolean };
  command: string;
  args: string[];
  verbatim: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface PiRpcOptions {
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
  /** 每条非响应的 JSON 行（事件） */
  onEvent?: (ev: Obj) => void;
}

export interface PiRpcResponse {
  success: boolean;
  data?: unknown;
  error?: string;
}

/** stderr 只留最后这么多字，进程异常退出时拼进错误 */
const STDERR_TAIL = 4000;
/** stdout 单行上限（防止异常输出撑爆内存） */
const MAX_LINE = 32 * 1024 * 1024;

export class PiRpcProcess {
  private readonly child: ChildProcess;
  private readonly kill: (pid: number) => void;
  private readonly onEvent: ((ev: Obj) => void) | undefined;
  private buf = '';
  private stderr = '';
  private readonly pending = new Map<string, { resolve: (r: PiRpcResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout | null; extend?: () => void }>();
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private killed = false;
  private ended: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(spec: PiRpcSpec, o: PiRpcOptions = {}) {
    const spawn = o.spawn ?? nodeSpawn;
    this.kill = o.kill ?? killTree;
    this.onEvent = o.onEvent;
    assertProxyReady();
    this.child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
    });
    if (this.child.pid) recordChild(this.child.pid, 'pi', formatSpawnCmd(spec.command, spec.args), spec.meta);
    this.exited = new Promise((resolve) => {
      let done = false;
      const failPending = () => {
        const err = new Error(this.exitMessage());
        for (const p of this.pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
      };
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (done) return;
        done = true;
        this.exitInfo = { code, signal };
        failPending();
        resolve(this.exitInfo);
      };
      let spawned = this.child.pid !== undefined;
      this.child.once('spawn', () => { spawned = true; });
      this.child.once('exit', (code, signal) => {
        this.ended = { code, signal };
        failPending();
      });
      this.child.once('close', finish);
      this.child.on('error', () => {
        if (!spawned && this.child.pid === undefined) return finish(null, null);
        failPending();
      });
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (d: string) => this.onData(d));
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (d: string) => {
      this.stderr = (this.stderr + d).slice(-STDERR_TAIL);
    });
    this.child.stdin?.on('error', () => { /* 进程已退出 */ });
  }

  get pid(): number | undefined {
    return this.ended || !this.alive ? undefined : this.child.pid;
  }

  get alive(): boolean {
    return this.exitInfo === null;
  }

  /** stderr 的最后一段（去掉空白） */
  stderrTail(): string {
    return this.stderr.trim();
  }

  exitMessage(): string {
    const tail = redactSecrets(this.stderrTail()).split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 500);
    const code = this.ended?.code ?? this.ended?.signal ?? this.exitInfo?.code ?? this.exitInfo?.signal ?? '?';
    return tail ? `Pi 进程退出（${code}）：${tail}` : `Pi 进程意外退出（${code}）`;
  }

  private onData(d: string): void {
    // 已经要杀掉了：管道里剩下的事件不再往外送（免得落到下一轮 / 回退重跑的结果里）
    if (this.killed) return;
    this.buf += d;
    if (this.buf.length > MAX_LINE && this.buf.indexOf('\n') < 0) this.buf = '';
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let v: unknown;
      try {
        v = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObj(v)) continue;
      if (v.type === 'response' && typeof v.id === 'string' && this.pending.has(v.id)) {
        const p = this.pending.get(v.id)!;
        this.pending.delete(v.id);
        if (p.timer) clearTimeout(p.timer);
        p.resolve({ success: v.success === true, data: v.data, ...(typeof v.error === 'string' ? { error: v.error } : {}) });
        continue;
      }
      if (v.type === 'compaction_start' && v.reason !== 'manual') {
        for (const p of this.pending.values()) p.extend?.();
      }
      if (v.type === 'extension_ui_request' && typeof v.id === 'string') {
        // 无人值守：扩展要的确认 / 选择一律取消（正常运行已禁用扩展，不应出现）
        this.write({ type: 'extension_ui_response', id: v.id, cancelled: true });
        continue;
      }
      try {
        this.onEvent?.(v);
      } catch { /* 回调出错不影响读取 */ }
    }
  }

  /** 写一条命令（不等响应） */
  write(cmd: Obj): void {
    if (this.ended || !this.alive) return;
    try {
      this.child.stdin?.write(`${JSON.stringify(cmd)}\n`);
    } catch { /* ignore */ }
  }

  /** 发命令并等响应；timeoutMs = 0 不超时 */
  request(type: string, params: Obj = {}, timeoutMs = 30_000, preflightMs?: number): Promise<PiRpcResponse> {
    if (this.ended || !this.alive) return Promise.reject(new Error(this.exitMessage()));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const arm = (ms: number) => setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`Pi 没有响应 ${type}（${Math.round(ms / 1000)} 秒）`));
      }, ms).unref();
      const timer = timeoutMs > 0 ? arm(timeoutMs) : null;
      const extend = timer && type === 'prompt' && preflightMs && preflightMs > timeoutMs ? () => {
        clearTimeout(timer);
        this.pending.set(id, { resolve, reject, timer: arm(preflightMs) });
      } : undefined;
      this.pending.set(id, { resolve, reject, timer, extend });
      this.write({ ...params, id, type });
    });
  }

  /** 再杀一次（不管之前杀过没有）：上次没杀掉时用 */
  forceKill(): void {
    this.killed = true;
    const pid = this.child.pid;
    if (pid && !this.ended && this.alive) {
      try {
        this.kill(pid);
      } catch { /* ignore */ }
    }
  }

  /** 杀进程树（幂等） */
  dispose(): void {
    if (this.killed) return;
    this.killed = true;
    const pid = this.child.pid;
    if (pid && !this.ended && this.alive) {
      try {
        this.kill(pid);
      } catch { /* ignore */ }
    }
  }
}
