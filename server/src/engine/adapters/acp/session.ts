import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  ConfigField, ConfigFieldResult, EngineContextUsage, EngineError, EngineModel, EngineReply, EngineUsage, QuotaWindow,
} from '@cosyee/shared';
import {
  fault, type DriverAccount, type DriverContext, type DriverEvent, type DriverInventory, type DriverPatch,
  type DriverSession, type DriverStart, type EngineDriver, type NativeSessionRef, type ResolvedResources,
} from '../../contract.js';
import { ToolBridge } from './resources.js';
import { cliError, type Cli, type Family, type Json, type Rpc } from './rpc.js';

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
  private chunk?: { type: string; text: string; id: string };
  private closing?: Promise<void>;
  private idle?: () => void;
  protected settled?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private timeoutMs = 0;
  private finishedTools = new Set<string>();
  onClose?: () => void;
  models: EngineModel[] = [];

  constructor(readonly ctx: DriverContext, readonly cli: Cli, readonly spec: DriverStart, readonly emit: Emit, readonly dir: string,
    readonly engineType: Family) {
    this.native = spec.native ?? null;
    this.resources = spec.resources;
    this.model = spec.model ?? '';
    this.effort = spec.effort;
    this.bridge = new ToolBridge(ctx, spec, emit, dir, engineType);
  }

  abstract boot(): Promise<void>;
  abstract prompt(turn: Turn): Promise<void>;
  abstract interrupt(): Promise<void>;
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
    this.frame({ type: 'stream_event', api_message_id: this.chunk?.id, event });
  }
  private flush() {
    if (!this.chunk) return;
    const { id, type, text } = this.chunk;
    this.stream({ type: 'content_block_stop', index: 0 });
    this.frame({ type: 'assistant', message: { id, role: 'assistant', model: this.model, content: [{ type, [type]: text }] } });
    this.stream({ type: 'message_stop' });
    this.chunk = undefined;
  }
  protected delta(value: string, thinking = false) {
    if (!value || typeof value !== 'string') return;
    const type = thinking ? 'thinking' : 'text';
    if (type !== this.chunk?.type) {
      this.flush();
      this.chunk = { type, text: '', id: 'msg_' + randomUUID() };
      if (!thinking) this.text = '';
      this.stream({ type: 'message_start', message: { id: this.chunk.id, role: 'assistant', model: this.model, content: [] } });
      this.stream({ type: 'content_block_start', index: 0, content_block: { type, [type]: '' } });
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
  protected contextUsage(used: number | null, window: number | null, estimated = false, percent?: number) {
    this.usage = { usedTokens: used, windowTokens: window, estimated, asOf: Date.now(),
      percent: percent ?? (window && used != null ? used * 100 / window : null) };
    this.emit({ kind: 'context', data: this.usage });
  }
  async context() { return this.usage ?? null; }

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
    this.finish('error', error);
    if (this.closed) return;
    void this.closeWith('crashed', error).catch(() => this.ctx.log('error', 'CLI 未能正常退出'));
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
    if (this.spec.unattended || !this.bridge.tools.some(t => t.category === 'plan')) throw fault('UNSUPPORTED', '计划工具不可用');
    this.bridge.plan(on);
  }
  reply(id: string, value: EngineReply) { return this.bridge.reply(id, value); }

  close(o?: { drain?: boolean }): Promise<void> { return this.closeWith('closed', undefined, o?.drain); }
  private closeWith(reason: 'closed' | 'crashed', error?: EngineError, drain = false) {
    return this.closing ??= (async () => {
      this.closed = true;
      if (this.turn && drain) await this.settled;
      if (this.turn) {
        await this.interrupt().catch(() => {});
        this.interrupted = true;
        this.finish('cancelled');
      }
      try { await this.shutdown(); }
      finally {
        clearTimeout(this.timer);
        await this.bridge.close();
        await rm(this.dir, { recursive: true, force: true });
      }
      this.onClose?.();
      this.emit({ kind: 'exit', data: { reason, error } });
    })();
  }
}

export function createDriver(type: Family, ctx: DriverContext, cli: Cli | undefined,
  make: (cli: Cli, spec: DriverStart, emit: Emit, dir: string) => Session,
  probeNode?: (cli: Cli) => Promise<void>): EngineDriver {
  const sessions = new Set<Session>();
  const probes = new Map<string, Promise<EngineModel[]>>();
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
    if (disposed) {
      await rm(dir, { recursive: true, force: true });
      throw fault('ENGINE_UNAVAILABLE', '驱动已释放');
    }
    const s = make(bin, spec, emit, dir);
    sessions.add(s);
    s.onClose = () => sessions.delete(s);
    try {
      await s.boot();
      if (s.native && !spec.ephemeral) emit({ kind: 'native', data: s.native });
      return s;
    } catch (e) {
      await s.close();
      throw cliError(e);
    }
  }

  return {
    async probe() { return { available: true, cliVersion: (await available()).version }; },
    models(a) {
      const current = probes.get(a.accountId);
      if (current) return current;
      const probe = (async () => {
        const s = await start({ sessionId: randomUUID(), account: a, cwd: ctx.workDir, kind: 'oneshot', ephemeral: true,
          unattended: true, systemPrompt: '', resources: { revision: '', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] } }, () => {});
        try { return s.models; } finally { await s.close(); }
      })().finally(() => probes.delete(a.accountId));
      probes.set(a.accountId, probe);
      return probe;
    },
    async quota(a) {
      if (type === 'pi') return null;
      return await ctx.host.call('quota', { accountId: a.accountId }) as QuotaWindow[] | null;
    },
    async inventory(account, { cwd, resources }) {
      // 只握手，不发 prompt。清单取扩展或 MCP 的实际返回值。
      const s = await start({ sessionId: randomUUID(), account, cwd: cwd || ctx.workDir, kind: 'chat', ephemeral: true,
        unattended: false, systemPrompt: '', resources }, () => {});
      try { return await s.inventory(); } finally { await s.close(); }
    },
    start,
    async release(id) { await Promise.all([...sessions].filter(s => s.spec.account.accountId === id).map(s => s.close())); },
    async dispose() { disposed = true; await Promise.all([...sessions].map(s => s.close())); },
  };
}
