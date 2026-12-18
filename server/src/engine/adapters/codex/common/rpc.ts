import { createInterface } from 'node:readline';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { EngineFault, fault, type DriverAccount, type DriverContext, type DriverProcess } from '../../../contract.js';

export type Json = Record<string, any>;
export type Cli = NonNullable<DriverContext['cli']>;

export function childEnv(account: DriverAccount): Record<string, string | undefined> {
  const unset = new Set((account.unset ?? []).map(k => k.toUpperCase()));
  const env: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (/^(?:CLAUDECODE|CLAUDE_CODE_.*|COSYEE_.*|.*_(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN))$/i.test(k) || unset.has(k.toUpperCase())) env[k] = undefined;
  }
  for (const k of account.unset ?? []) env[k] = undefined;
  return { ...env, ...account.env };
}

export async function locate(ctx: DriverContext, name: 'agy' | 'codex', host?: Cli): Promise<Cli> {
  const configured = ctx.cli ?? host;
  if (configured) return configured;
  const bin = process.env['COSYEE_' + name.toUpperCase()];
  const exe = name + (ctx.platform === 'win32' ? '.exe' : '');
  const home = process.env.USERPROFILE || process.env.HOME;
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), home && path.join(home, '.local', 'bin')];
  for (const candidate of bin ? [bin] : dirs.filter(Boolean).map(d => path.join(d!.replace(/^"|"$/g, ''), exe))) {
    try {
      await access(candidate);
      return { command: candidate };
    } catch { /* 继续查 PATH */ }
  }
  throw fault('ENGINE_UNAVAILABLE', '未找到 ' + name + ' 可执行文件');
}

export function rpcError(error: Json): EngineFault {
  // 原始错误可能含登录信息、URL 或用户输入，不透传。
  const reason = String(error?.message ?? '') + ' ' + JSON.stringify(error?.codexErrorInfo ?? '');
  const retryAt = Number(error?.retryAt);
  const retry = { retryable: true, ...(retryAt > 0 ? { retryAt } : {}) };
  if (/usageLimitExceeded|quota|QUOTA_EXCEEDED/i.test(reason)) return fault('QUOTA_EXCEEDED', '账号额度已用完', retry);
  if (/rate.?limit|tooManyRequests|429/i.test(reason)) return fault('RATE_LIMITED', '请求过于频繁', retry);
  if (/unauthorized|not logged in|authentication|AUTH_REQUIRED|401/i.test(reason)) return fault('AUTH_REQUIRED', '账号需要重新登录');
  if (/model|MODEL_UNAVAILABLE/i.test(reason)) return fault('MODEL_UNAVAILABLE', '当前模型不可用');
  if (/active writer|already in use/i.test(reason)) return fault('CONFLICT', '会话已有写入者');
  if (error?.code === -32601) return fault('UNSUPPORTED', 'CLI 不支持该操作');
  if (error?.code === -32602) return fault('INVALID_ARGUMENT', 'CLI 拒绝了请求参数');
  return fault('ENGINE_UNAVAILABLE', '引擎请求失败', retry);
}

export interface Listener {
  update(method: string, params: Json): void;
  request(method: string, params: Json): Promise<Json>;
  gone(error: EngineFault): void;
}

export class Rpc {
  private id = 0;
  private pending = new Map<number, (msg?: Json, error?: EngineFault) => void>();
  private stopTask?: Promise<void>;
  private dead = false;
  readonly listeners = new Map<string, Listener>();
  readonly proc: DriverProcess;
  onGlobal?: (method: string, params: Json) => void;

  constructor(ctx: DriverContext, cli: Cli, args: string[], cwd: string, env: NodeJS.ProcessEnv, readonly acp = false) {
    this.proc = ctx.spawn(cli.command, [...cli.args ?? [], ...args], { cwd, env });
    const { child } = this.proc;
    const fail = () => this.fail();
    child.on('error', fail);
    child.stdin?.on('error', fail);
    child.stderr?.resume();
    if (!child.stdout || !child.stdin) {
      void this.stop();
      throw fault('ENGINE_UNAVAILABLE', 'CLI 标准流不可用');
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      try { this.receive(JSON.parse(line)); } catch { /* 部分 CLI 在协议外输出诊断 */ }
    });
    lines.on('error', fail);
    this.proc.exited.then(fail, fail);
  }

  get closed() { return this.dead || !!this.stopTask; }

  private fail() {
    if (this.dead) return;
    this.dead = true;
    const error = fault('ENGINE_UNAVAILABLE', '引擎进程已退出', { retryable: true });
    for (const listener of this.listeners.values()) listener.gone(error);
    this.listeners.clear();
    for (const finish of this.pending.values()) finish(undefined, error);
  }

  stop() {
    return this.stopTask ??= this.proc.stop({ graceMs: 250 }).finally(() => this.fail());
  }

  private write(msg: Json) {
    if (this.closed || !this.proc.child.stdin?.writable) throw fault('SESSION_CLOSED', '引擎进程已关闭');
    this.proc.child.stdin.write(JSON.stringify(this.acp ? { jsonrpc: '2.0', ...msg } : msg) + '\n');
  }

  notify(method: string, params: Json) {
    this.write({ method, params });
  }

  call(method: string, params: Json, timeout = 30_000,
    onSettle?: (msg?: Json, error?: EngineFault) => void): Promise<Json> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => finish(undefined, fault('TIMEOUT', '引擎请求超时', { retryable: true })), timeout) : undefined;
      const finish = (msg?: Json, error?: EngineFault) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        let failure = error;
        try {
          onSettle?.(msg, error);
        } catch (e) {
          failure ??= msg?.error ? rpcError(msg.error) : fault('INTERNAL', '引擎响应处理失败', { cause: e });
        }
        if (failure || msg?.error) reject(failure ?? rpcError(msg!.error));
        else resolve(msg?.result ?? {});
      };
      this.pending.set(id, finish);
      try { this.write({ id, method, params }); }
      catch (e) { finish(undefined, e as EngineFault); }
    });
  }

  private receive(msg: Json) {
    const { id, method, params = {} } = msg;
    if (!method) return this.pending.get(id)?.(msg);
    const key = params.threadId ?? params.thread?.id ?? params.sessionId ?? params.conversationId;
    const listener = this.listeners.get(key) ?? (this.acp && !key ? this.listeners.values().next().value : undefined);
    if (id == null) {
      this.onGlobal?.(method, params);
      listener?.update(method, params);
      return;
    }
    const unknown = { id, error: { code: -32601, message: 'Unsupported request' } };
    if (!listener) return this.write(unknown);
    void listener.request(method, params).then(result => this.write({ id, result }), () => this.write(unknown)).catch(() => {});
  }
}

// FIFO 容量与运行时的会话消息队列分开。空闲后按最后释放时间回收。
export class Slots {
  private busy = 0;
  private waiting: { resolve: () => void; reject: (e: EngineFault) => void }[] = [];
  constructor(private max: number) {}

  async take() {
    if (this.busy >= this.max) {
      await new Promise<void>((resolve, reject) => this.waiting.push({ resolve, reject }));
    } else this.busy++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next.resolve();
      else this.busy--;
    };
  }

  cancel() {
    for (const w of this.waiting.splice(0)) w.reject(fault('CANCELLED', '账号正在释放'));
  }

  get empty() { return !this.busy; }
}
