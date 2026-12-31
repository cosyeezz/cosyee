import { EngineFault, fault, type DriverContext, type DriverProcess } from '../../contract.js';

export type Json = Record<string, any>;
export type Cli = NonNullable<DriverContext['cli']>;
export type Family = 'pi' | 'codebuddy' | 'dsh' | 'kirocli';

export function cliError(raw: unknown, code = 'ENGINE_UNAVAILABLE'): EngineFault {
  if (raw instanceof EngineFault) return raw;
  const data = (raw as Json)?.data;
  const message = [String((raw as Json)?.message ?? raw), data?.message, data?.code].join(' ');
  if (/\b(?:your prompt was flagged as potentially violating our usage policy|content_policy_violation)\b/i.test(message))
    return fault('PROMPT_POLICY_REJECTED', '模型服务因使用政策拒绝了本次请求，请调整请求内容后再发送');
  const retryAt = data?.retryAt ?? (raw as Json)?.retryAt;
  const retry = Number.isFinite(retryAt) && retryAt > 0 ? { retryAt } : {};
  // 网关可能只返回英文错误，或同时带 HTTP 429；并发占满不等同于额度耗尽。
  if (/\b(?:concurrency[ _-]limit[ _-](?:exceeded|reached)|too many concurrent requests|concurrency_limited)\b|并发(?:请求)?(?:数)?(?:已达上限|超限)/i.test(`${message} ${(raw as Json)?.code ?? ''}`))
    return fault('CONCURRENCY_LIMITED', '当前账号并发请求已达上限，请稍后重试', { retryable: true, ...retry });
  if (/401|unauth|authentication|auth_required|not logged in|invalid.grant|invalid api key|no API key for provider route|sign in to deepseek|account_(?:sign_in_required|token_invalid|token_expired)|accessdeniedexception|(?:access.?token|api key).{0,10}expired|未登录|登录失效/i.test(message))
    return fault('AUTH_REQUIRED', '登录已失效，请重新登录');
  if (/quota|6004|14018|额度|billing|usage limit|insufficient.(?:credit|balance|funds)/i.test(message)) {
    const m = message.match(/(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC\+8/);
    const reset = m && Date.parse(m[1] + 'T' + m[2] + '+08:00');
    return fault('QUOTA_EXCEEDED', '当前账号或模型额度已用完', reset ? { retryAt: reset } : retry);
  }
  if (/429|rate.limit|too many requests/i.test(message)) return fault('RATE_LIMITED', '请求过于频繁', { retryable: true, ...retry });
  if (/AlreadyOwned|already in use/i.test(message)) return fault('CONFLICT', '会话正在由其他进程写入');
  return fault(code, code === 'MODEL_UNAVAILABLE' ? '无法选择指定模型' : '引擎命令失败，请检查 CLI 版本和账号状态');
}

// Pi 1.12 的 RPC 返回原句，手动压缩结束事件另加固定前缀。只匹配完整消息。
export function piCompactError(raw: unknown): EngineFault | undefined {
  if (raw === 'Nothing to compact (session too small)' || raw === 'Compaction failed: Nothing to compact (session too small)')
    return fault('ENGINE_UNAVAILABLE', '当前没有可压缩的历史内容');
  if (raw === 'Already compacted' || raw === 'Compaction failed: Already compacted')
    return fault('ENGINE_UNAVAILABLE', '当前历史已压缩，无需重复压缩');
}

const RPC_REQUEST_MS = 30_000;
// 新增的单步收尾等待上限沿用 RPC 默认请求时长，不限制整个关闭流程。
const CLOSE_STEP_MS = RPC_REQUEST_MS;

/** 只限制等待，不追加信号或重试 stop。超时后仍以原进程的 exited 为准。 */
export async function bounded<T>(work: Promise<T>, ms = CLOSE_STEP_MS) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fault('TIMEOUT', '等待 CLI 收尾超时')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

interface Pending {
  resolve(value: Json): void;
  reject(error: EngineFault): void;
  timer: NodeJS.Timeout;
  extend?: () => void;
  piCompact?: boolean;
}

/** ACP 与 Pi 都按行传 JSON。反向请求不能卡住 stdout 的读取。 */
export class Rpc {
  private seq = 0;
  private pending = new Map<string, Pending>();
  private buffer = '';
  private dead = false;
  private ended = false;
  get confirmed() { return this.ended; }
  private stopping?: Promise<void>;
  private failure?: EngineFault;
  event?: (value: Json) => void;
  reverse?: (method: string, params: Json) => Promise<unknown>;
  onExit?: (error: EngineFault) => void;

  constructor(readonly process: DriverProcess, private readonly pi = false) {
    const child = process.child;
    const failed = () => this.fail(fault('ENGINE_UNAVAILABLE', 'CLI 通信中断'));
    const stderr = (b: Buffer) => {
      if (this.dead) return;
      const e = cliError(String(b));
      if (e.code === 'AUTH_REQUIRED') this.failure = e;
    };
    const stdout = (chunk: string) => {
      if (this.dead) return;
      this.buffer += chunk;
      let start = 0;
      for (;;) {
        const end = this.buffer.indexOf('\n', start);
        if (end < 0) break;
        const line = this.buffer.slice(start, end);
        start = end + 1;
        if (line.length > 16 * 1024 * 1024) return failed();
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && typeof msg === 'object' && !this.dead) {
          try { this.receive(msg); } catch { return failed(); }
        }
      }
      this.buffer = this.buffer.slice(start);
      if (this.buffer.length > 16 * 1024 * 1024) failed();
    };
    child.on('error', failed);
    child.stdin?.on('error', failed);
    child.stderr?.on('error', failed).on('data', stderr);
    child.stdout?.on('error', failed).setEncoding('utf8').on('data', stdout);
    void process.exited.then(() => {
      this.ended = true;
      child.off('error', failed);
      child.stdin?.off('error', failed);
      child.stderr?.off('error', failed).off('data', stderr);
      child.stdout?.off('error', failed).off('data', stdout);
      failed();
    }, failed);
  }

  check() {
    if (this.dead) throw this.failure;
  }

  private receive(m: Json) {
    if (this.pi && m.type === 'extension_ui_request') {
      if (m.id == null) return;
      this.write({ type: 'extension_ui_response', id: m.id, cancelled: true });
    } else if (!this.pi && m.method && m.id != null) {
      void this.answer(m);
    } else if (this.pi ? m.type === 'response' : !m.method && m.id != null) {
      const id = String(m.id);
      const p = this.pending.get(id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(id);
      if (m.error || m.success === false) p.reject((p.piCompact ? piCompactError(m.error) : undefined) ?? cliError(m.error));
      else p.resolve((this.pi ? m.data : m.result) ?? {});
    } else {
      if (this.pi && m.type === 'compaction_start' && m.reason !== 'manual') {
        for (const p of this.pending.values()) p.extend?.();
      }
      this.event?.(m);
    }
  }

  private async answer({ id, method, params }: Json) {
    const reply: Json = { jsonrpc: '2.0', id };
    try {
      const result = await this.reverse?.(method, params ?? {});
      if (result === undefined) reply.error = { code: -32601, message: 'Method not found' };
      else reply.result = result;
    } catch {
      reply.error = { code: -32000, message: 'Request failed' };
    }
    if (!this.dead) {
      try { this.write(reply); } catch { this.fail(cliError('')); }
    }
  }

  private fail(e: EngineFault) {
    if (this.dead) return;
    this.dead = true;
    this.buffer = '';
    this.failure ??= e;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.failure);
    }
    this.pending.clear();
    const notify = this.onExit;
    this.onExit = this.event = this.reverse = undefined;
    notify?.(this.failure);
  }

  private write(m: Json) {
    const input = this.process.child.stdin;
    if (!input?.writable || this.dead) throw fault('SESSION_CLOSED', 'CLI 已退出');
    if (input.writableLength > 16 * 1024 * 1024) throw fault('TRANSPORT_LOST', 'CLI 输入积压');
    input.write(JSON.stringify(m) + '\n');
  }

  notify(method: string, params: Json) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  request(method: string, params: Json = {}, ms = RPC_REQUEST_MS, messageId?: string, preflightMs?: number) {
    const id = String(++this.seq) + (messageId ? ':' + messageId : '');
    const result = new Promise<Json>((resolve, reject) => {
      const arm = (delay: number) => setTimeout(() => {
        this.pending.delete(id);
        reject(fault('TIMEOUT', '等待 CLI 响应超时'));
      }, delay);
      const timer = arm(ms);
      // Pi 的 prompt 回执晚于开轮前压缩。只展期一次，重复的压缩事件不能无限续期。
      const extend = this.pi && method === 'prompt' && preflightMs && preflightMs > ms ? () => {
        clearTimeout(timer);
        this.pending.set(id, { resolve, reject, timer: arm(preflightMs) });
      } : undefined;
      this.pending.set(id, { resolve, reject, timer, extend, piCompact: this.pi && method === 'compact' });
    });
    try {
      this.write(this.pi ? { type: method, id, ...params } : { jsonrpc: '2.0', id, method, params });
    } catch (e) {
      clearTimeout(this.pending.get(id)?.timer);
      this.pending.delete(id);
      throw cliError(e);
    }
    return result;
  }

  stop(gracefulPi = false) {
    this.onExit = this.event = undefined;
    this.fail(fault('SESSION_CLOSED', '会话已关闭'));
    return this.stopping ??= Promise.resolve().then(async () => {
      // EOF 只给正常完成的 Pi；超时、信号或非零退出仍走整树停止。
      if (gracefulPi && this.pi && !this.ended && this.process.child.stdin?.writable) {
        this.process.child.stdin.end();
        const exit = await bounded(this.process.exited, 150).catch(() => undefined);
        if (exit?.code === 0 && !exit.signal) return;
      }
      await bounded(this.process.stop());
      await bounded(this.process.exited);
    });
  }
}

export function spawnRpc(ctx: DriverContext, cli: Cli, args: string[], cwd: string,
  env: Record<string, string | undefined>, pi = false) {
  try {
    return new Rpc(ctx.spawn(cli.command, [...cli.args ?? [], ...args], { cwd, env }), pi);
  } catch (e) { throw cliError(e); }
}
