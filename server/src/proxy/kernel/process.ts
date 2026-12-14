// 内核常驻进程：单例、就绪探测（全部本地入站端口可连）、崩溃退避重启（1s→30s，最多 5 次，稳定 15s 后重置）、killSync。
// 配置不落盘：mihomo 经环境变量 CLASH_CONFIG_STRING（base64），Xray 经 stdin（run -format json -c stdin:）。
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { killTree, killTreeSync } from '../../claude/bin.js';
import { proxyDir } from '../settings.js';
import type { KernelKind } from './subscription.js';

const READY_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 150;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const STABLE_RESET_MS = 15_000;
const AUTO_RESTART_MAX = 5;
const TAIL_MAX = 4096;

const PROXY_ENV = /^(https?_proxy|all_proxy|no_proxy|ftp_proxy|clash_config_string)$/i;

export interface KernelLaunch {
  bin: string;
  /** 生成好的配置（mihomo 为 YAML，Xray 为 JSON） */
  config: string;
  /** 入站端口：全部可连即就绪 */
  ports: number[];
}

export interface KernelProcState {
  running: boolean;
  pid: number | null;
  error?: string;
}

/** 内核子进程的环境：去掉代理变量，避免内核自己的出网（如 mihomo 拉 geo 数据）绕回网关形成环路 */
export function kernelEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!PROXY_ENV.test(k)) out[k] = v;
  return out;
}

export function kernelArgs(kind: KernelKind, runDir: string): string[] {
  return kind === 'mihomo' ? ['-d', runDir] : ['run', '-format', 'json', '-c', 'stdin:'];
}

/** 分配 n 个空闲本地端口 */
export async function freePorts(n: number): Promise<number[]> {
  const servers: net.Server[] = [];
  try {
    const ports: number[] = [];
    for (let i = 0; i < n; i++) {
      const s = net.createServer();
      servers.push(s);
      await new Promise<void>((resolve, reject) => {
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => resolve());
      });
      ports.push((s.address() as net.AddressInfo).port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }
}

function portOpen(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('error', () => done(false));
    s.once('connect', () => done(true));
  });
}

export class KernelProcess {
  private proc: ChildProcess | null = null;
  private launch: KernelLaunch | null = null;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private portsReady = false;

  get ready(): boolean {
    return this.alive() && this.portsReady;
  }

  private startedAt = 0;
  private failures = 0;
  private tail = '';
  private error: string | undefined;
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly kind: KernelKind,
    private readonly opts: { runDir?: () => string; spawnFn?: typeof spawn; onExit?: () => void; onReady?: () => void } = {},
  ) {}

  private runDir(): string {
    return this.opts.runDir?.() ?? path.join(proxyDir(), 'run', this.kind);
  }

  state(): KernelProcState {
    return { running: this.alive(), pid: this.alive() ? (this.proc?.pid ?? null) : null, ...(this.error ? { error: this.error } : {}) };
  }

  pid(): number | null {
    return this.alive() ? (this.proc?.pid ?? null) : null;
  }

  private alive(): boolean {
    const p = this.proc;
    return !!p && p.exitCode === null && p.signalCode === null && !this.stopping;
  }

  /** 以新配置（重新）启动；配置相同且在跑则不动 */
  async start(launch: KernelLaunch): Promise<void> {
    if (this.alive() && this.launch && this.launch.config === launch.config && this.launch.bin === launch.bin) return;
    if (this.starting) await this.starting.catch(() => undefined);
    this.starting = this.doStart(launch).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(launch: KernelLaunch): Promise<void> {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    await this.stop();
    this.stopping = false;
    this.launch = launch;
    this.error = undefined;
    this.tail = '';
    const runDir = this.runDir();
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const env = kernelEnv();
    if (this.kind === 'mihomo') env.CLASH_CONFIG_STRING = Buffer.from(launch.config).toString('base64');
    const proc = (this.opts.spawnFn ?? spawn)(launch.bin, kernelArgs(this.kind, runDir), { cwd: runDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.portsReady = false;
    this.proc = proc;
    this.startedAt = Date.now();
    if (proc.pid) console.info(`[proxy] ${this.kind} 启动 pid=${proc.pid}`);
    const onData = (b: Buffer) => {
      this.tail = (this.tail + b.toString('utf8')).slice(-TAIL_MAX);
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.stdin?.on('error', () => undefined);
    if (this.kind === 'xray') proc.stdin?.end(launch.config);
    else proc.stdin?.end();
    proc.once('error', (e) => {
      this.error = `内核启动失败：${e.message}`;
    });
    proc.once('close', (code, signal) => this.onClose(proc, code, signal));
    await this.waitReady(proc, launch.ports);
  }

  private async waitReady(proc: ChildProcess, ports: number[]): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.proc !== proc || proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(this.error ?? `内核启动后立即退出：${lastLines(this.tail)}`);
      }
      const ok = await Promise.all(ports.map((p) => portOpen(p)));
      if (ok.every(Boolean) && this.proc === proc) {
        this.portsReady = true;
        console.info(`[proxy] ${this.kind} 就绪耗时 ${Date.now() - this.startedAt}ms`);
        this.opts.onReady?.();
        return;
      }
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    this.error = '内核启动超时（入站端口未就绪）';
    throw new Error(this.error);
  }

  private onClose(proc: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.proc !== proc) return;
    const intentional = this.stopping;
    this.proc = null;
    if (intentional) return;
    const lived = Date.now() - this.startedAt;
    this.error = `内核异常退出（${signal ? `信号 ${signal}` : `退出码 ${code}`}）${this.tail ? `：${lastLines(this.tail)}` : ''}`;
    console.warn(`[proxy] ${this.kind} ${this.error}`);
    this.opts.onExit?.();
    this.failures = lived >= STABLE_RESET_MS ? 1 : this.failures + 1;
    if (this.failures > AUTO_RESTART_MAX || !this.launch) return;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, this.failures - 1));
    const launch = this.launch;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start(launch).catch(() => undefined);
    }, delay);
    this.restartTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const p = this.proc;
    if (!p) return;
    this.stopping = true;
    if (p.exitCode === null && p.signalCode === null) {
      const closed = new Promise<void>((r) => p.once('close', () => r()));
      if (p.pid) killTree(p.pid);
      else p.kill();
      await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
    }
    this.proc = null;
  }

  /** 关停并忘掉配置（模式切走 / 没有节点时） */
  async shutdown(): Promise<void> {
    this.launch = null;
    this.failures = 0;
    this.error = undefined;
    await this.stop();
  }

  killSync(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const p = this.proc;
    this.stopping = true;
    if (p && p.exitCode === null && p.signalCode === null) {
      if (p.pid) killTreeSync(p.pid);
      else p.kill();
    }
    this.proc = null;
  }
}

function lastLines(s: string): string {
  return s.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 400);
}
