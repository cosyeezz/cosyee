import { createInterface } from 'node:readline';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { isProtocolIncompatible, RPC_METHOD_NOT_FOUND } from '../../../../delegate/codexProtocol.js';
import { EngineFault, fault, type DriverAccount, type DriverContext, type DriverProcess } from '../../../contract.js';

function cleanProtocolDetail(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\S+@\S+/g, '<email>')
    .replace(/\b(?:sk|cbk|ghp|gho|Bearer)[-_A-Za-z0-9.]+/gi, '<secret>')
    .split(/\r?\n/)[0]!
    .trim()
    .slice(0, 120);
}

// 按需压缩、提示注入与线程注销属于可选能力，不支持不应导致整个 Codex 池被标记为协议不兼容。
const OPTIONAL_RPC_METHODS = new Set(['thread/compact/start', 'thread/inject_items', 'thread/unsubscribe']);

export type Json = Record<string, any>;
export type Cli = NonNullable<DriverContext['cli']>;

export function cancelled(signal?: AbortSignal) {
  return signal?.reason instanceof EngineFault ? signal.reason : fault('CANCELLED', '启动已取消');
}

export function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw cancelled(signal);
}

/** 只按账号 site.env/unset 构造；VM 分支登录不读取 Server process.env。 */
export function siteEnv(account: DriverAccount): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of account.unset ?? []) env[key] = undefined;
  return Object.assign(env, account.env);
}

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
  if (/no rollout found|thread not found/i.test(reason)) return fault('SESSION_NOT_FOUND', '找不到这个会话的原生记录，请新建会话');
  if (/model|MODEL_UNAVAILABLE/i.test(reason)) return fault('MODEL_UNAVAILABLE', '当前模型不可用');
  if (/active writer|already in use/i.test(reason)) return fault('CONFLICT', '会话已有写入者');
  if (error?.code === -32601) return fault('UNSUPPORTED', 'CLI 不支持该操作');
  if (error?.code === -32602) return fault('INVALID_ARGUMENT', 'CLI 拒绝了请求参数');
  return fault('ENGINE_UNAVAILABLE', '引擎请求失败', retry);
}

export interface Listener {
  update(method: string, params: Json): void;
  request(method: string, params: Json): Promise<Json>;
  gone(error: EngineFault, wasReported?: (reason: unknown) => boolean): void | Promise<void>;
}

export class Rpc {
  private id = 0;
  private pending = new Map<number, (msg?: Json, error?: EngineFault) => void>();
  private stopTask?: Promise<void>;
  private dead = false;
  private exited = false;
  private stderrTail = '';
  private dropStderr?: () => void;
  private reported?: (reason: unknown) => boolean;
  private readonly pooled: boolean;
  readonly listeners = new Map<string, Listener>();
  readonly proc: DriverProcess;
  onGlobal?: (method: string, params: Json) => void;
  onLateResult?: (result: Json) => void;
  onProtocolError?: (detail: string) => string | void;

  constructor(private ctx: DriverContext, cli: Cli, args: string[], cwd: string, env: NodeJS.ProcessEnv,
    readonly acp = false, own?: (rpc: Rpc) => void) {
    this.proc = ctx.spawn(cli.command, [...cli.args ?? [], ...args], { cwd, env });
    this.pooled = !!own;
    const { child } = this.proc;
    const fail = () => this.fail();
    // 即使构造因缺少管道而失败，退出观察和进程归属也不能丢。
    const stderr = (chunk: Buffer | string) => {
      if (!this.dead) this.stderrTail = (this.stderrTail + String(chunk)).slice(-512);
    };
    this.dropStderr = () => child.stderr?.off('data', stderr);
    void this.proc.exited.then(() => {
      this.exited = true;
      fail();
    }, reason => {
      if (this.pooled && !this.stopTask) this.reportStop('Codex 进程退出未确认', reason);
      fail();
    });
    own?.(this);
    child.on('error', fail);
    child.stdin?.on('error', fail);
    child.stderr?.on('data', stderr);
    if (!child.stdout || !child.stdin) {
      void this.cleanup('标准流不可用');
      throw fault('ENGINE_UNAVAILABLE', 'CLI 标准流不可用');
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      try { this.receive(JSON.parse(line)); } catch { /* 部分 CLI 在协议外输出诊断 */ }
    });
    lines.on('error', fail);
  }

  get closed() { return this.dead || !!this.stopTask; }

  private async report(message: string) {
    try { await this.ctx.log('error', message); } catch { /* 日志通道自身也可能已关闭 */ }
  }

  private reportStop(message: string, cause: unknown) {
    if (this.reported) return;
    this.reported = reason => Object.is(reason, cause);
    void this.report(message);
  }

  private async disconnect(listener: Listener, error: EngineFault) {
    // 退出与会话关闭可能拒绝同一个原因。只在该 RPC 内比较，不把原错写入日志。
    try { await listener.gone(error, reason => this.reported?.(reason) ?? false); }
    catch { await this.report('引擎进程断开监听回调失败'); }
  }

  private fail() {
    if (this.dead) return;
    this.dead = true;
    this.dropStderr?.();
    const incompatible = this.stderrTail && isProtocolIncompatible(this.stderrTail)
      ? this.onProtocolError?.(cleanProtocolDetail(this.stderrTail))
      : undefined;
    const message = this.exited ? '引擎进程已退出' : '引擎进程连接已关闭';
    const error = incompatible
      ? fault('ENGINE_UNAVAILABLE', incompatible)
      : fault('ENGINE_UNAVAILABLE', message, { retryable: true });
    if (this.pooled) {
      this.onGlobal = undefined;
      this.onLateResult = undefined;
      this.onProtocolError = undefined;
    }
    for (const listener of this.listeners.values()) void this.disconnect(listener, error);
    this.listeners.clear();
    for (const finish of this.pending.values()) finish(undefined, error);
  }

  stop() {
    // 主动停止后不再需要 stderr 诊断；底层 stop 可能同步抛错，要先摘。
    this.dropStderr?.();
    if (!this.pooled) return this.stopTask ??= this.proc.stop({ graceMs: 250 }).finally(() => this.fail());
    // 先缓存再调用底层，含同步抛错、回调重入在内都只发起一次。等待方仍取得原拒绝。
    return this.stopTask ??= Promise.resolve().then(async () => {
      try {
        if (!this.exited) await this.proc.stop({ graceMs: 250 });
        if (!this.exited) throw fault('ENGINE_UNAVAILABLE', 'Codex 进程退出未确认');
      } finally { this.fail(); }
    });
  }

  // 只有发起停止的后台路径负责上报。并发清理和显式 release 都复用同一任务。
  async cleanup(reason: '标准流不可用' | '空闲回收' | '迟到线程注销' | '启动撤回' | '配置退役') {
    const first = !this.stopTask;
    try { await this.stop(); }
    catch (error) {
      if (first) this.reportStop((this.pooled ? 'Codex' : 'CLI') + ' 进程停止失败（' + reason + '）', error);
    }
  }

  private write(msg: Json) {
    if (this.closed || !this.proc.child.stdin?.writable) throw fault('SESSION_CLOSED', '引擎进程已关闭');
    this.proc.child.stdin.write(JSON.stringify(this.acp ? { jsonrpc: '2.0', ...msg } : msg) + '\n');
  }

  notify(method: string, params: Json) {
    this.write({ method, params });
  }

  call(method: string, params: Json, timeout = 30_000,
    onSettle?: (msg?: Json, error?: EngineFault) => void, signal?: AbortSignal): Promise<Json> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => finish(undefined, fault('TIMEOUT', '引擎请求超时', { retryable: true })), timeout) : undefined;
      const abort = () => finish(undefined, cancelled(signal));
      const finish = (msg?: Json, error?: EngineFault) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        let failure = error;
        if (!failure && msg?.error) {
          const rawMsg = String(msg.error?.message ?? '');
          if (!OPTIONAL_RPC_METHODS.has(method) && (msg.error?.code === RPC_METHOD_NOT_FOUND || isProtocolIncompatible(rawMsg))) {
            const incompatible = this.onProtocolError?.(cleanProtocolDetail(rawMsg || 'method not found'));
            if (incompatible) failure = fault('ENGINE_UNAVAILABLE', incompatible);
          }
        }
        try {
          onSettle?.(msg, error);
        } catch (e) {
          failure ??= msg?.error ? rpcError(msg.error) : fault('INTERNAL', '引擎响应处理失败', { cause: e });
        }
        if (failure || msg?.error) reject(failure ?? rpcError(msg!.error));
        else resolve(msg?.result ?? {});
      };
      this.pending.set(id, finish);
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      try { this.write({ id, method, params }); }
      catch (e) { finish(undefined, e as EngineFault); }
    });
  }

  private receive(msg: Json) {
    const { id, method, params = {} } = msg;
    if (!method) {
      const finish = this.pending.get(id);
      if (finish) finish(msg);
      else if (!this.closed && msg.result && Number.isSafeInteger(id) && id > 0 && id <= this.id) {
        this.onLateResult?.(msg.result);
      }
      return;
    }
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

export interface Waiter<T> {
  resolve(value: T): void;
  reject(error: unknown): void;
}

// 只向共享任务登记一个可移除的等待者，取消后不在挂起的 Promise 上留下回调。
export function waitFor<T>(waiting: Set<Waiter<T>>, signal?: AbortSignal, onReject?: () => void) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => waiter.reject(cancelled(signal));
    const detach = () => {
      waiting.delete(waiter);
      signal?.removeEventListener('abort', abort);
    };
    const waiter: Waiter<T> = {
      resolve(value) { detach(); resolve(value); },
      reject(error) { detach(); onReject?.(); reject(error); },
    };
    waiting.add(waiter);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

// FIFO 容量与运行时的会话消息队列分开。空闲后按最后释放时间回收。
export class Slots {
  private busy = 0;
  private waiting = new Set<Waiter<void>>();
  constructor(private max: number) {}

  async take(signal?: AbortSignal) {
    if (this.busy >= this.max) await waitFor(this.waiting, signal);
    else this.busy++;
    let released = false;
    const give = () => {
      if (released) return;
      released = true;
      const next = this.waiting.values().next().value;
      if (next) next.resolve();
      else this.busy--;
    };
    // 前一个租户已让出槽位，但排队者还没从 await 返回。
    if (signal?.aborted) { give(); throw cancelled(signal); }
    return give;
  }

  cancel() {
    for (const waiter of this.waiting) waiter.reject(fault('CANCELLED', '账号正在释放'));
  }

  get empty() { return !this.busy; }
}
