// CodeBuddy 网关：Cosyee 自己的 HTTP 端口上挂 /codebuddy，对外是 Anthropic Messages 协议，
// 对内用 native/ 里的上游客户端，凭据直接复用 Cosyee 已登录的 CodeBuddy 账号目录。
// - 主代理账号各有一把内部 key，绑定一个 CodeBuddy 账号；复制出去的共享 key 走全部已登录账号组成的池
// - 额度用尽（6004 / 429）时记下，换下一个账号重试；只在还没向客户端写出任何字节时重试
// - 上游 401 时重读凭据（CLI 可能刚刷新过）再试一次
// - token 只在内存里用，日志和错误文案都不带
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AnthropicMessageCollector,
  AnthropicRequestError,
  AnthropicSseWriter,
  anthropicError,
  estimateTokens,
  failureFromEvents,
  toNative,
  type FailureInfo,
} from './anthropic.js';
import { createRefresh, ensureFresh, type GatewayCredential } from './credentials.js';
import type { GatewayKeyStore } from './keys.js';
import { fetchCodeBuddyCatalog } from './native/codebuddy/catalog.js';
import { createCodeBuddyClient } from './native/codebuddy/client.js';
import { createCodeBuddyIdentityScope } from './native/codebuddy/ids.js';
import { codeBuddyBuiltinModels } from '../engine/shared/gatewayModels.js';
import type { NativeModel, NativeStreamEvent } from './native/contracts.js';

export const GATEWAY_PREFIX = '/codebuddy';
const BODY_LIMIT = 32 * 1024 * 1024;
/** 额度用尽但没拿到恢复时间时，先避开这么久 */
const EXHAUSTED_DEFAULT_MS = 60 * 60_000;
const CATALOG_TTL_MS = 60 * 60_000;
/** 单次请求（含流式输出）最长时间 */
const STREAM_TIMEOUT_MS = 30 * 60_000;

export interface GatewayAccount {
  id: string;
  place?: 'host' | 'vm';
  dir: string;
  label?: string;
}

export interface CodeBuddyGatewayDeps {
  listAccounts(): GatewayAccount[];
  /** true 已登录、false 已退出、null 不确定（照常尝试） */
  loggedIn(id: string): boolean | null;
  /** 核对来源绑定，独立于令牌是否过期。uid 仅用于核对刚取得的凭据。 */
  verifySource?(id: string, uid?: string): boolean;
  /** 主代理账号的内部 key → 绑定的 CodeBuddy 账号 id；不认识返回 null */
  resolveMainKey(key: string): string | null;
  shareKey: GatewayKeyStore;
  /** 测试注入 */
  client?: ReturnType<typeof createCodeBuddyClient>;
  credential?: (dir: string, signal: AbortSignal) => Promise<GatewayCredential>;
  catalog?: (access: string, signal: AbortSignal) => Promise<NativeModel[]>;
  log?: (line: string) => void;
}

type Caller = { kind: 'share' } | { kind: 'main'; accountId: string };

function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
}

export function requestKey(req: IncomingMessage): string {
  const x = header(req, 'x-api-key').trim();
  if (x) return x;
  const m = /^Bearer\s+(\S+)$/i.exec(header(req, 'authorization').trim());
  return m ? m[1]! : '';
}

function sendAnthropic(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    'cache-control': 'no-store',
  });
  res.end(s);
}

function sendError(res: ServerResponse, status: number, type: string, message: string): void {
  sendAnthropic(res, status, { type: 'error', error: { type, message } });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > BODY_LIMIT) throw new AnthropicRequestError('请求体超过 32MB', 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > BODY_LIMIT) throw new AnthropicRequestError('请求体超过 32MB', 413);
    chunks.push(b);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AnthropicRequestError('请求体不是合法 JSON');
  }
}

/** Claude Code 的会话 id：请求头或 metadata.user_id 里的 session_<uuid> */
function sessionKeyOf(req: IncomingMessage, body: unknown): string | undefined {
  const h = header(req, 'x-claude-code-session-id').trim();
  if (h && h.length <= 128) return h;
  const uid = (body as { metadata?: { user_id?: unknown } } | null)?.metadata?.user_id;
  if (typeof uid === 'string') {
    const m = /session_([0-9a-f-]{8,64})/i.exec(uid);
    if (m) return m[1];
  }
  return undefined;
}

export class CodeBuddyGateway {
  private readonly client: ReturnType<typeof createCodeBuddyClient>;
  /** 账号 id → 额度恢复时间（毫秒） */
  private readonly exhausted = new Map<string, number>();
  private identity = createCodeBuddyIdentityScope();
  private identityCount = 0;
  private models: NativeModel[] = codeBuddyBuiltinModels();
  private catalogAt = 0;
  private catalogPending: Promise<void> | null = null;

  constructor(private readonly deps: CodeBuddyGatewayDeps) {
    this.client = deps.client ?? createCodeBuddyClient();
  }

  private log(line: string): void {
    (this.deps.log ?? ((l: string) => console.warn(l)))(`[codebuddy-gateway] ${line}`);
  }

  private credential(dir: string, signal: AbortSignal, valid: () => boolean): Promise<GatewayCredential> {
    if (this.deps.credential) return this.deps.credential(dir, signal);
    if (!this.deps.verifySource) return ensureFresh(dir, signal);
    // ensureFresh 等目录锁后会重读文件。刷新请求发出前、写回前都要确认仍是原来源。
    return ensureFresh(dir, signal, {
      refresh: async (access, refresh, abort) => {
        if (!valid()) throw new Error('CodeBuddy 账号已变化');
        const next = await createRefresh()(access, refresh, abort);
        if (!valid()) throw new Error('CodeBuddy 账号已变化');
        return next;
      },
    });
  }

  /** 当前可用的模型目录（没刷新到网络目录时用内置目录） */
  modelList(): NativeModel[] {
    return this.models;
  }

  /** 用一个可用账号刷新网络模型目录：后台做，失败保持原样 */
  private refreshCatalog(access: string): void {
    if (this.catalogPending || Date.now() - this.catalogAt < CATALOG_TTL_MS) return;
    const fetcher = this.deps.catalog ?? ((a: string, s: AbortSignal) => fetchCodeBuddyCatalog(a, s));
    this.catalogAt = Date.now();
    this.catalogPending = fetcher(access, AbortSignal.timeout(10_000))
      .then((models) => {
        if (models.length) this.models = models;
      })
      .catch(() => undefined)
      .finally(() => {
        this.catalogPending = null;
      });
  }

  /** 记某个账号额度用尽 */
  markExhausted(id: string, until: number = Date.now() + EXHAUSTED_DEFAULT_MS): void {
    this.exhausted.set(id, until);
  }

  isExhausted(id: string, now = Date.now()): boolean {
    const t = this.exhausted.get(id);
    if (t === undefined) return false;
    if (t <= now) {
      this.exhausted.delete(id);
      return false;
    }
    return true;
  }

  private verified(id: string, uid?: string): boolean {
    if (!this.deps.verifySource) return true;
    try {
      return this.deps.verifySource(id, uid) === true;
    } catch {
      return false;
    }
  }

  /** 尝试顺序：绑定账号优先，然后其它已登录账号；额度用尽的排到最后 */
  candidates(caller: Caller): GatewayAccount[] {
    if (caller.kind === 'main' && !this.verified(caller.accountId)) return [];
    const listed = this.deps.listAccounts().filter(a => a.place !== 'vm');
    if (caller.kind === 'main' && !listed.some((a) => a.id === caller.accountId)) return [];
    const all = listed.filter((a) => this.deps.loggedIn(a.id) !== false);
    const bound = caller.kind === 'main' ? all.filter((a) => a.id === caller.accountId) : [];
    const rest = all.filter((a) => !bound.includes(a));
    const ordered = [...bound, ...rest];
    const now = Date.now();
    return [...ordered.filter((a) => !this.isExhausted(a.id, now)), ...ordered.filter((a) => this.isExhausted(a.id, now))];
  }

  private authorize(req: IncomingMessage): Caller | null {
    const key = requestKey(req);
    if (!key || key.length > 512) return null;
    const accountId = this.deps.resolveMainKey(key);
    if (accountId) return { kind: 'main', accountId };
    return this.deps.shareKey.matches(key) ? { kind: 'share' } : null;
  }

  private sessionIds(key: string | undefined) {
    if (++this.identityCount > 5000) {
      this.identity.clear();
      this.identity = createCodeBuddyIdentityScope();
      this.identityCount = 0;
    }
    return this.identity.resolve(key);
  }

  /** subPath：/codebuddy 之后的部分（如 /v1/messages） */
  async handle(req: IncomingMessage, res: ServerResponse, subPath: string): Promise<void> {
    const method = req.method ?? 'GET';
    try {
      const caller = this.authorize(req);
      if (!caller) return sendError(res, 401, 'authentication_error', 'CodeBuddy 网关 key 无效');
      if (method === 'GET' && subPath === '/v1/models') {
        return sendAnthropic(res, 200, {
          data: this.models.map((m) => ({ type: 'model', id: m.id, display_name: m.name, created_at: '2026-01-01T00:00:00Z' })),
          has_more: false,
          first_id: this.models[0]?.id ?? null,
          last_id: this.models[this.models.length - 1]?.id ?? null,
        });
      }
      if (method === 'POST' && subPath === '/v1/messages/count_tokens') {
        return sendAnthropic(res, 200, { input_tokens: estimateTokens(await readBody(req)) });
      }
      if (method === 'POST' && subPath === '/v1/messages') return await this.messages(req, res, caller);
      return sendError(res, 404, 'not_found_error', '未找到');
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof AnthropicRequestError) return sendError(res, e.status, e.status === 413 ? 'request_too_large' : 'invalid_request_error', e.message);
      this.log('请求失败');
      return sendError(res, 500, 'api_error', 'CodeBuddy 网关请求失败，请检查账号状态后重试');
    }
  }

  private async messages(req: IncomingMessage, res: ServerResponse, caller: Caller): Promise<void> {
    const body = await readBody(req);
    const native = toNative(body, this.models);
    if (native.droppedTools) this.log(`工具数超过上限，丢掉了 ${native.droppedTools} 个 MCP 工具`);
    const ids = this.sessionIds(sessionKeyOf(req, body));
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort(new DOMException('客户端已断开', 'AbortError'));
    };
    res.on('close', onClose);
    // 响应与记账用实际解析后的上游模型 id：请求名可能是别名（sonnet / claude-*），回显它会让界面永远显示别名而不是真正调用的模型
    const modelName = native.model.id;
    let sse: AnthropicSseWriter | null = null;
    const startSse = () => {
      if (sse) return sse;
      sse = new AnthropicSseWriter((chunk) => {
        if (!res.headersSent) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-store',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
        }
        res.write(chunk);
      }, modelName);
      return sse;
    };

    try {
      const accounts = this.candidates(caller);
      const bound = caller.kind === 'main' ? caller.accountId : null;
      const rejectSource = () => sendError(res, 500, 'api_error', 'CodeBuddy 绑定账号不可用，请检查账号或重新登录');
      if (bound && !accounts.length) return rejectSource();
      // 取凭据可能等待刷新。第一次、认证重试和备用账号都要在等待前后核对主绑定。
      const check = (id: string, cred?: GatewayCredential) => {
        const uid = cred?.kind === 'ok' ? cred.uid : undefined;
        if (bound && id !== bound && !this.verified(bound)) return 'reject';
        if ((cred?.kind !== 'ok' || uid?.trim()) && this.verified(id, uid)) return 'ok';
        return id === bound ? 'reject' : 'skip';
      };
      let last: FailureInfo | null = null;
      for (const account of accounts) {
        // 排首位的绑定账号在 candidates 同步入口已核对。
        if (account.id !== bound || account !== accounts[0]) {
          const before = check(account.id);
          if (before === 'reject') return rejectSource();
          if (before === 'skip') continue;
        }
        const read = () => this.credential(account.dir, abort.signal, () => check(account.id) === 'ok');
        let cred = await read();
        const after = check(account.id, cred);
        if (after === 'reject') return rejectSource();
        if (after === 'skip') continue;
        if (cred.kind !== 'ok') {
          last = {
            message:
              cred.kind === 'unsupported-domain'
                ? 'CodeBuddy 网关只支持国内版账号'
                : cred.kind === 'expired'
                  ? 'CodeBuddy 账号登录已过期，请在 Cosyee 里重新登录'
                  : 'CodeBuddy 账号未登录',
          };
          continue;
        }
        this.refreshCatalog(cred.access);
        for (let authRetry = 0; authRetry < 2; authRetry++) {
          const writer = native.stream ? startSse() : new AnthropicMessageCollector(modelName);
          const result = await this.attempt(cred.access, native, ids, writer, abort.signal);
          if (result.ok) {
            if (writer instanceof AnthropicMessageCollector) sendAnthropic(res, 200, writer.message());
            else res.end();
            return;
          }
          const f = result.failure;
          last = f;
          if (abort.signal.aborted) {
            res.destroy();
            return;
          }
          if (writer.committed) {
            (writer as AnthropicSseWriter).fail(f);
            res.end();
            return;
          }
          if (f.category === 'auth' && authRetry === 0) {
            // CLI 可能刚刷新过：重读一次，token 变了就同一账号再试
            const retry = check(account.id);
            if (retry === 'reject') return rejectSource();
            if (retry === 'skip') break;
            const again = await read();
            const verified = check(account.id, again);
            if (verified === 'reject') return rejectSource();
            if (verified === 'skip') break;
            if (again.kind === 'ok' && again.access !== cred.access) {
              cred = again;
              continue;
            }
          }
          break;
        }
        if (last?.category === 'quota') {
          this.markExhausted(account.id);
          this.log('账号额度用尽，换下一个');
          continue;
        }
        if (last?.category === 'auth') continue;
        // 其它错误（上下文超限、参数、网络）换账号也没用
        break;
      }
      if (!last) last = { message: '没有已登录的 CodeBuddy 账号，请先在 Cosyee 里登录' };
      const allQuota = accounts.length > 0 && accounts.every((a) => this.isExhausted(a.id));
      const err = allQuota
        ? anthropicError({ message: '所有 CodeBuddy 账号额度都已用尽，请稍后再试', category: 'quota' })
        : anthropicError(last);
      if (sse && (sse as AnthropicSseWriter).committed) {
        (sse as AnthropicSseWriter).fail(last);
        res.end();
      } else sendAnthropic(res, err.status, err.body);
    } finally {
      res.off('close', onClose);
    }
  }

  private async attempt(
    access: string,
    native: ReturnType<typeof toNative>,
    ids: { sessionId: string; continuationId: string },
    writer: AnthropicSseWriter | AnthropicMessageCollector,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; failure: FailureInfo }> {
    let diag: Record<string, unknown> | undefined;
    const events = this.client.stream({
      model: native.model,
      access,
      context: native.context,
      options: { ...native.options, signal, timeoutMs: STREAM_TIMEOUT_MS, sessionId: ids.sessionId },
    });
    for await (const ev of events as AsyncIterable<NativeStreamEvent>) {
      if (ev.type === 'diagnostic') {
        if (ev.diagnostic.type === 'codebuddy-failure') diag = ev.diagnostic.details;
        continue;
      }
      if (ev.type === 'error') return { ok: false, failure: failureFromEvents(diag, ev.message) };
      writer.push(ev);
      if (ev.type === 'done') return { ok: true };
    }
    return { ok: false, failure: { message: 'CodeBuddy 流意外结束' } };
  }
}
