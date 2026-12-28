import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  ConfigField, ConfigFieldResult, ContextWindowSource, EngineContextUsage, EngineError, EngineModel, EngineReply, EngineUsage, QuotaWindow,
} from '@cosyee/shared';
import {
  fault, type DriverAccount, type DriverContext, type DriverEvent, type DriverInventory, type DriverPatch,
  type DriverSession, type DriverStart, type EngineDriver, type EngineProcessInfo, type NativeSessionRef, type ResolvedResources,
} from '../../contract.js';
import { buildSessionSpec } from '../../spec.js';
import { ToolBridge } from './resources.js';
import { bounded, cliError, type Cli, type Family, type Json, type Rpc } from './rpc.js';

export const ACP_PROMPT_MS = 3_600_000;
// 只有显式排空的等待方沿用 ACP prompt 上限。普通关闭仍走原中断流程。
const DRAIN_MS = ACP_PROMPT_MS;

export type Turn = Parameters<DriverSession['prompt']>[0];
export type Emit = (e: DriverEvent) => void;
export const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
export function nearest(efforts: string[], want: string) {
  if (efforts.includes(want)) return want;
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const score = (e: string) => Math.abs(order.indexOf(e === 'off' ? 'none' : e) - order.indexOf(want));
  return efforts.reduce((a, b) => score(b) < score(a) ? b : a);
}

export function environment(account: DriverAccount) {
  const env: Record<string, string | undefined> = {};
  for (const key of account.unset ?? []) env[key] = undefined;
  return Object.assign(env, account.env);
}

export abstract class Session implements DriverSession {
  native: NativeSessionRef | null;
  rpc!: Rpc;
  readonly bridge: ToolBridge;
  protected model: string;
  protected effort?: string | null;
  protected usage?: EngineContextUsage;
  protected turn?: Turn;
  protected interrupted = false;
  protected compacting = false;
  protected closed = false;
  protected tools = new Set<string>();
  protected text = '';
  protected resources: ResolvedResources;
  private chunk?: { type: string; text: string; id: string; assistantId?: string; start?: number };
  private opening?: Promise<void>;
  private closing?: Promise<void>;
  private draining?: { resume: () => void; result: Promise<void> };
  private terminal?: Extract<DriverEvent, { kind: 'exit' }>['data'];
  private stopped = false;
  private waiting?: { error: unknown };
  private removed = false;
  private returned = false;
  private exitSent = false;
  protected started = false;
  private reported?: WeakSet<object>;
  readonly emit: Emit;
  private idle?: () => void;
  protected settled?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private timeoutMs = 0;
  private finishedTools = new Set<string>();
  onClose?: () => void;
  models: EngineModel[] = [];

  constructor(readonly ctx: DriverContext, readonly cli: Cli, readonly spec: DriverStart, emit: Emit, readonly dir: string,
    readonly engineType: Family) {
    this.native = spec.native ?? null;
    this.resources = spec.resources;
    this.model = spec.model ?? '';
    this.effort = spec.effort;
    this.emit = event => {
      try {
        const result: unknown = emit(event);
        if (result && typeof result === 'object') void Promise.resolve(result).catch(e => this.report(e, true));
      } catch (e) { this.report(e, true); }
    };
    this.bridge = new ToolBridge(ctx, spec, this.emit, dir, engineType);
  }

  report(e: unknown, observer = false) {
    if (e && typeof e === 'object') {
      this.reported ??= new WeakSet();
      if (this.reported.has(e)) return;
      this.reported.add(e);
    }
    try {
      void Promise.resolve(this.ctx.log('error', observer ? 'CLI 事件监听失败' : 'CLI 收尾失败')).catch(() => {});
    } catch { /* 日志不可影响调用方和后台收尾 */ }
  }

  blocks(spec: DriverStart) {
    if (!this.closed || this.exitSent || spec.account.accountId !== this.spec.account.accountId) return false;
    if (spec.sessionId === this.spec.sessionId) return true;
    const next = spec.native?.id ?? (this.engineType === 'pi' ? spec.sessionId + '.jsonl' : undefined);
    const previous = this.native?.id ?? (this.engineType === 'pi' ? this.spec.sessionId + '.jsonl' : undefined);
    if (!next || !previous) return false;
    return this.engineType === 'pi' && this.ctx.platform === 'win32'
      ? next.toLowerCase() === previous.toLowerCase() : next === previous;
  }

  async open(compact?: EngineContextUsage) {
    if (this.closed) throw fault('SESSION_CLOSED', '会话已关闭');
    this.opening = this.boot(compact);
    try {
      await this.opening;
      if (this.closed) throw fault('SESSION_CLOSED', '会话已关闭');
      this.rpc.check();
      this.started = true;
    } finally { this.opening = undefined; }
  }

  abstract boot(compact?: EngineContextUsage): Promise<void>;
  abstract prompt(turn: Turn): Promise<void>;
  abstract interrupt(o?: { fastCancel?: boolean }): Promise<void>;
  abstract inventory(): Promise<DriverInventory>;
  abstract apply(patch: DriverPatch): Promise<void>;
  protected async shutdown() { await this.rpc?.stop(); }

  protected requireIdle() {
    if (this.closed) throw fault('SESSION_CLOSED', '会话已关闭');
    if (this.turn || this.compacting) throw fault('CONFLICT', '当前会话忙');
  }
  protected watch(ms: number, timeout: () => void) {
    if (this.timeoutMs === ms && this.timer) return void this.timer.refresh();
    clearTimeout(this.timer);
    this.timeoutMs = ms;
    this.timer = setTimeout(timeout, ms);
    this.timer.unref();
  }
  protected activity() {
    if (!this.interrupted && this.turn && !this.bridge.planning) {
      this.watch(this.tools.size ? 1_800_000 : 600_000, () => this.crash(fault('TIMEOUT', '引擎长时间没有输出').error));
    }
  }
  protected begin(turn: Turn) {
    this.turn = turn;
    this.settled = new Promise(resolve => { this.idle = resolve; });
    this.bridge.turnId = turn.turnId;
    this.text = '';
    this.finishedTools.clear();
    this.interrupted = false;
    this.emit({ kind: 'turn.start', data: { turnId: turn.turnId, messageIds: turn.messages.map(m => m.messageId),
      startedAt: Date.now(), startedBy: turn.messages.length ? 'message' : 'engine' } });
    this.activity();
  }
  /** 引擎自己发起的回合（如后台任务完成后续轮），没有用户消息。 */
  protected beginEngineTurn() {
    this.begin({ turnId: randomUUID(), messages: [] });
  }
  protected frame(data: Json) {
    this.emit({ kind: 'message', data: { uuid: randomUUID(), session_id: this.spec.sessionId, parent_tool_use_id: null, ...data } });
  }
  private stream(event: Json) {
    this.frame({ type: 'stream_event', api_message_id: this.chunk?.id, event,
      ...(this.chunk?.assistantId && { assistant_id: this.chunk.assistantId }) });
  }
  private flush() {
    if (!this.chunk) return;
    const { id, type, text, assistantId, start } = this.chunk;
    this.stream({ type: 'content_block_stop', index: 0 });
    this.frame({ type: 'assistant', ...(assistantId && { assistant_id: assistantId, assistant_start: start }), message: { id, role: 'assistant', model: this.model, content: [{ type, [type]: text }] } });
    this.stream({ type: 'message_stop' });
    this.chunk = undefined;
  }
  protected delta(value: string, thinking = false, assistantId?: string) {
    if (!value || typeof value !== 'string') return;
    // 原生编号可能跨工具复用，流式消费者没有 assistant/tool_result 行。
    if (assistantId) assistantId = `${this.finishedTools.size + this.tools.size}:${assistantId}`;
    const type = thinking ? 'thinking' : 'text';
    if (type !== this.chunk?.type) {
      this.flush();
      this.chunk = { type, text: '', id: 'msg_' + randomUUID(), assistantId };
      if (!thinking) this.text = '';
      this.stream({ type: 'message_start', message: { id: this.chunk.id, role: 'assistant', model: this.model, content: [] } });
      this.stream({ type: 'content_block_start', index: 0, content_block: { type, [type]: '' } });
    }
    // 同一显示块可能合并多条原生消息，投影仅需最后一条的起点，不拆块。
    if (assistantId && assistantId !== this.chunk.assistantId) {
      this.chunk.assistantId = assistantId;
      this.chunk.start = this.chunk.text.length;
    }
    this.chunk.text += value;
    if (!thinking) this.text += value;
    this.stream({ type: 'content_block_delta', index: 0, delta: { type: type + '_delta', [type]: value } });
  }
  protected tool(id: string, name: string, input: Json = {}, raw = name) {
    if (!id || this.tools.has(id) || this.finishedTools.has(id)) return;
    this.flush();
    this.tools.add(id);
    this.activity();
    this.emit({ kind: 'phase', data: { phase: name, toolUseId: id } });
    this.frame({ type: 'assistant', message: { id: 'msg_' + randomUUID(), role: 'assistant', model: this.model,
      content: [{ type: 'tool_use', id, name, input, rawTool: raw }] } });
  }
  protected result(id: string, content: unknown, isError = false) {
    if (!this.tools.delete(id)) return;
    this.finishedTools.add(id);
    this.activity();
    this.frame({ type: 'user', toolUseResult: content, message: { role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
    if (!this.tools.size) this.emit({ kind: 'phase', data: { phase: null } });
  }
  protected point(requestId: string, values: Partial<EngineUsage>) {
    this.emit({ kind: 'usage', data: { requestId, ...(this.turn && { turnId: this.turn.turnId }),
      scope: this.compacting ? 'compaction' : 'main', at: Date.now(), model: this.model,
      input: null, output: null, cacheRead: null, cacheWrite: null, ...values } });
  }
  protected contextUsage(used: number | null, window: number | null, estimated = false, percent?: number, windowSource?: ContextWindowSource) {
    this.usage = { usedTokens: used, windowTokens: window, estimated, asOf: Date.now(),
      percent: percent ?? (window && used != null ? used * 100 / window : null),
      ...(windowSource && windowSource !== 'unknown' && { windowSource }) };
    this.emit({ kind: 'context', data: this.usage });
  }
  async context() { return this.usage ?? null; }
  processInfo(): EngineProcessInfo | null {
    // 崩溃路径会先置 closed 再发 turn.end，因此不能用 !this.closed 拦截，避免残留检测漏掉原 CLI PID。
    const pid = this.rpc?.process?.pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0
      ? { pid, activeSessions: 1, exclusive: true }
      : null;
  }

  protected finish(rawReason: string, error?: EngineError) {
    if (!this.turn) return;
    this.bridge.turnId = undefined;
    this.bridge.cancel();
    this.flush();
    for (const id of this.tools) this.result(id, '未完成', true);
    this.turn = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    const outcome = this.interrupted ? 'interrupted' : error ? 'error' : 'ok';
    this.frame({ type: 'result', subtype: outcome === 'error' ? 'error_during_execution' : 'success',
      is_error: outcome === 'error', stop_reason: rawReason, result: error?.message ?? this.text });
    this.emit({ kind: 'turn.end', data: { outcome, rawReason, text: this.text, error: this.interrupted ? undefined : error } });
    this.idle?.();
  }

  protected crash(error: EngineError) {
    if (!this.closed) void this.closeWith('crashed', error).catch(e => this.report(e));
    this.finish('error', error);
  }

  async configure(patch: DriverPatch) {
    const fields: Partial<Record<ConfigField, ConfigFieldResult>> = {};
    const busy = !!this.turn || this.compacting;
    if (this.closed) throw fault('SESSION_CLOSED', '会话已关闭');
    if (patch.resources) {
      const p = patch.resources.tools;
      const onlyBridge = !p.only && !p.disableCategories?.length && p.disable?.every(id => id.startsWith('mcp__cosyee__'));
      this.resources = patch.resources;
      this.bridge.update(patch.resources);
      fields.tools = { effective: 'next-start', enforced: this.hasGate() || !!onlyBridge };
      fields.skills = fields.mcp = { effective: 'next-start' };
    }
    if (patch.systemPrompt !== undefined) fields.systemPrompt = { effective: 'next-start' };
    for (const key of ['model', 'effort'] as const) {
      if (patch[key] === undefined) continue;
      try {
        if (!busy) await this.apply({ [key]: patch[key] });
        fields[key] = { effective: busy ? 'next-start' : 'now', actual: (busy ? patch[key] : this[key]) ?? undefined };
      } catch (e) { fields[key] = { effective: 'now', error: cliError(e).error }; }
    }
    return fields;
  }

  protected hasGate() { return false; }
  async plan(on: boolean) {
    if (!this.spec.spec.policy.interactive || !this.bridge.tools.some(t => t.category === 'plan')) throw fault('UNSUPPORTED', '计划工具不可用');
    this.bridge.plan(on);
  }
  reply(id: string, value: EngineReply) { return this.bridge.reply(id, value); }

  close(o?: { drain?: boolean; fastCancel?: boolean }): Promise<void> {
    return this.closeWith('closed', undefined, o?.drain, o?.fastCancel);
  }

  private closeWith(reason: 'closed' | 'crashed', error?: EngineError, drain = false, fastCancel = false) {
    if (this.closing) return this.closing;
    this.closed = true;
    this.terminal ??= { reason, error };
    if (drain && this.turn && this.settled) {
      if (this.draining) return this.draining.result;
      let resume!: () => void;
      const gate = Promise.race([this.settled, new Promise<void>(resolve => { resume = resolve; })]);
      // 到期只结束本次等待。回合自然结束或普通 close 到来时仍由同一条链收尾。
      const finish = gate.then(() => { this.draining = undefined; return this.close(); });
      const result = bounded(gate, DRAIN_MS).then(() => finish, e => {
        void finish.catch(error => this.report(error));
        throw e;
      });
      this.draining = { resume, result };
      return result;
    }
    this.draining?.resume();
    // 先登记再调用 interrupt/stop。同步回调也可能重入 release。
    return this.closing = Promise.resolve().then(() => this.closeOnce(fastCancel)).finally(() => { this.closing = undefined; });
  }

  // 只订阅一次原承诺。声明失败或超时不能当作退出，迟到的确认也不能重发 stop。
  private defer(until: Promise<unknown>, error: unknown, proceed?: () => boolean): never {
    this.waiting = { error };
    const resume = () => {
      this.waiting = undefined;
      if (!proceed || proceed()) void this.close().catch(e => this.report(e));
    };
    void until.then(() => {
      if (this.closing) void this.closing.then(resume, resume);
      else resume();
    }, () => {});
    throw error;
  }

  private async closeOnce(fastCancel = false) {
    if (this.waiting) throw this.waiting.error;
    let failure: { error: unknown } | undefined;
    if (!this.stopped) {
      // 启动前半段可能还在写配置或开管道，已经进入 RPC 的握手则由 stop 唤醒。
      if (this.opening && (!this.rpc || this.rpc.confirmed)) {
        const ready = this.opening.catch(() => {});
        try { await bounded(ready); } catch (e) { this.defer(ready, e); }
      }
      if (this.turn) {
        await this.interrupt(fastCancel ? { fastCancel: true } : undefined).catch(() => {});
        this.interrupted = true;
        this.finish('cancelled');
      }
      try { await this.shutdown(); }
      catch (error) { failure = { error }; }
      this.stopped = true;
      clearTimeout(this.timer);
      if (this.rpc && !this.rpc.confirmed) {
        this.defer(this.rpc.process.exited, failure?.error ?? fault('TIMEOUT', '未确认 CLI 进程退出'));
      }
    }

    // 超时只让等待方返回。桥迟拒仍以实际释放为准，删除或归还迟拒只能显式重试。
    const late: Promise<void>[] = [];
    let needsRetry = false;
    const cleanup = async (step: 'bridge' | 'rm' | 'onClose', run: () => Promise<void>) => {
      let settled = false;
      const work = Promise.resolve().then(run).finally(() => { settled = true; });
      try { await bounded(work); }
      catch (error) {
        failure ??= { error };
        if (!settled) late.push(work.catch(e => {
          if (step !== 'bridge') needsRetry = true;
          this.report(e);
        }));
      }
    };
    if (!this.bridge.released) {
      await cleanup('bridge', () => this.bridge.close());
      const pending = this.bridge.pending;
      if (pending) {
        this.defer(Promise.all([pending, ...late]), failure?.error ?? fault('TIMEOUT', '等待工具进程退出超时'));
      }
    }
    if (!this.removed) {
      await cleanup('rm', async () => {
        await rm(this.dir, { recursive: true, force: true });
        this.removed = true;
      });
    }
    // exit 是进程事实。清理失败仍留在原账号集合，下一次只重试尚未完成的项。
    if (!this.returned && this.removed && this.bridge.released && !late.length) {
      await cleanup('onClose', async () => {
        await this.onClose?.();
        this.returned = true;
      });
    }
    if (!this.exitSent) {
      this.exitSent = true;
      // 启动未成功的会话不向外发 exit，避免运行时先收到退出把真实启动错误盖成「引擎启动时退出」。
      if (this.rpc && this.started) this.emit({ kind: 'exit', data: this.terminal! });
    }
    if (failure && late.length) {
      this.defer(Promise.all(late), failure.error,
        () => !needsRetry && !this.returned && this.removed && this.bridge.released && (!this.rpc || this.rpc.confirmed));
    }
    if (failure) throw failure.error;
  }
}

export const modelProbes = new WeakMap<DriverStart, { fresh: boolean; complete?: boolean }>();

export function createDriver(type: Family, ctx: DriverContext, cli: Cli | undefined,
  make: (cli: Cli, spec: DriverStart, emit: Emit, dir: string) => Session,
  probeNode?: (cli: Cli) => Promise<void>): EngineDriver {
  const sessions = new Set<Session>();
  const probes = new Map<string, { fresh: boolean; promise: Promise<EngineModel[]> }>();
  let disposed = false;

  async function available() {
    if (!cli || disposed) throw fault('ENGINE_UNAVAILABLE', '未找到可用的 ' + type + ' CLI');
    await probeNode?.(cli);
    return cli;
  }

  async function start(spec: DriverStart, emit: Emit) {
    const bin = await available();
    await mkdir(ctx.workDir, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(path.join(ctx.workDir, type + '-'));
    if (disposed || [...sessions].some(s => s.blocks(spec))) {
      await rm(dir, { recursive: true, force: true });
      if (disposed) throw fault('ENGINE_UNAVAILABLE', '驱动已释放');
      throw fault('CONFLICT', '原会话仍在关闭');
    }
    const s = make(bin, spec, emit, dir);
    sessions.add(s);
    s.onClose = () => sessions.delete(s);
    try {
      await s.open();
      if (s.native && spec.spec.persistence !== 'ephemeral') s.emit({ kind: 'native', data: s.native });
      return s;
    } catch (e) {
      await s.close().catch(error => s.report(error));
      throw cliError(e);
    }
  }

  return {
    async probe() { return { available: true, cliVersion: (await available()).version }; },
    models(a, o) {
      const fresh = o?.fresh === true;
      const current = probes.get(a.accountId);
      if (current && (!fresh || current.fresh)) return current.promise;
      const sessionId = randomUUID();
      const spec: DriverStart = { sessionId, account: a, cwd: ctx.workDir,
        systemPrompt: '', resources: { revision: '', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] },
        spec: buildSessionSpec({
          engine: type,
          mode: 'oneshot',
          sessionId,
          cwd: ctx.workDir,
          account: { type, machine: ctx.machine, accountId: a.accountId },
          ephemeral: true,
          unattended: true,
          toolPolicy: { only: [] },
        }) };
      modelProbes.set(spec, { fresh });
      const entry = { fresh, promise: (async () => {
        const s = await start(spec, () => {});
        try {
          const models = s.models;
          modelProbes.get(spec)!.complete = true;
          return models;
        } finally { await s.close(); }
      })().finally(() => { if (probes.get(a.accountId) === entry) probes.delete(a.accountId); }) };
      probes.set(a.accountId, entry);
      return entry.promise;
    },
    async quota(a) {
      if (type === 'pi') return null;
      return await ctx.host.call('quota', { accountId: a.accountId }) as QuotaWindow[] | null;
    },
    async inventory(account, { cwd, resources }) {
      // 只握手，不发 prompt。清单取扩展或 MCP 的实际返回值。
      const sessionId = randomUUID();
      const resolvedCwd = cwd || ctx.workDir;
      const s = await start({ sessionId, account, cwd: resolvedCwd,
        systemPrompt: '', resources,
        spec: buildSessionSpec({
          engine: type,
          mode: 'chat',
          sessionId,
          cwd: resolvedCwd,
          account: { type, machine: ctx.machine, accountId: account.accountId },
          ephemeral: true,
          unattended: false,
          toolPolicy: resources.tools,
        }) }, () => {});
      let inventory: DriverInventory;
      try { inventory = await s.inventory(); }
      catch (e) {
        await s.close().catch(error => s.report(error));
        throw e;
      }
      await s.close();
      return inventory;
    },
    start,
    async release(id) { await Promise.all([...sessions].filter(s => s.spec.account.accountId === id).map(s => s.close())); },
    async dispose() { disposed = true; await Promise.all([...sessions].map(s => s.close())); },
  };
}
