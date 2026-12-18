import { EngineFault, fault, type DriverContext, type DriverProcess } from '../../contract.js';

export type Json = Record<string, any>;
export type Cli = NonNullable<DriverContext['cli']>;
export type Family = 'pi' | 'codebuddy' | 'dsh' | 'kirocli';

export function cliError(raw: unknown, code = 'ENGINE_UNAVAILABLE'): EngineFault {
  if (raw instanceof EngineFault) return raw;
  const data = (raw as Json)?.data;
  const message = [String((raw as Json)?.message ?? raw), data?.message, data?.code].join(' ');
  const retryAt = data?.retryAt ?? (raw as Json)?.retryAt;
  const retry = Number.isFinite(retryAt) && retryAt > 0 ? { retryAt } : {};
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

interface Pending {
  resolve(value: Json): void;
  reject(error: EngineFault): void;
  timer: NodeJS.Timeout;
}

/** ACP 与 Pi 都按行传 JSON。反向请求不能卡住 stdout 的读取。 */
export class Rpc {
  private seq = 0;
  private pending = new Map<string, Pending>();
  private buffer = '';
  private dead = false;
  private stopping?: Promise<void>;
  private failure?: EngineFault;
  event?: (value: Json) => void;
  reverse?: (method: string, params: Json) => Promise<unknown>;
  onExit?: (error: EngineFault) => void;

  constructor(readonly process: DriverProcess, private readonly pi = false) {
    const child = process.child;
    const failed = () => this.fail(fault('ENGINE_UNAVAILABLE', 'CLI 通信中断'));
    child.on('error', failed);
    child.stdin?.on('error', failed);
    child.stderr?.on('error', failed).on('data', b => {
      const e = cliError(String(b));
      if (e.code === 'AUTH_REQUIRED') this.failure = e;
    });
    child.stdout?.on('error', failed).setEncoding('utf8').on('data', (chunk: string) => {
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
    });
    void process.exited.then(failed, failed);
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
      if (m.error || m.success === false) p.reject(cliError(m.error));
      else p.resolve((this.pi ? m.data : m.result) ?? {});
    } else this.event?.(m);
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
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.failure ?? e);
    }
    this.pending.clear();
    this.onExit?.(this.failure ?? e);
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

  request(method: string, params: Json = {}, ms = 30_000, messageId?: string) {
    const id = String(++this.seq) + (messageId ? ':' + messageId : '');
    const result = new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(fault('TIMEOUT', '等待 CLI 响应超时'));
      }, ms);
      this.pending.set(id, { resolve, reject, timer });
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

  stop() {
    this.onExit = this.event = undefined;
    this.fail(fault('SESSION_CLOSED', '会话已关闭'));
    return this.stopping ??= this.process.stop().then(async () => { await this.process.exited; });
  }
}

export function spawnRpc(ctx: DriverContext, cli: Cli, args: string[], cwd: string,
  env: Record<string, string | undefined>, pi = false) {
  try {
    return new Rpc(ctx.spawn(cli.command, [...cli.args ?? [], ...args], { cwd, env }), pi);
  } catch (e) { throw cliError(e); }
}
