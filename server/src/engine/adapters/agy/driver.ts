import path from 'node:path';
import type { EngineModel, QuotaWindow } from '@cosyee/shared';
import { fault, toEngineError, type DriverAccount, type DriverContext, type DriverMessage, type DriverStart, type EngineDriver } from '../../contract.js';
import { locate, rpcError, Slots, type Cli, type Json, type Rpc } from '../codex/common/rpc.js';
import { inventory, isUnattended, validate, type Emit } from '../codex/common/resources.js';
import { Session, type Limits, type Prompt } from '../codex/common/session.js';
import { agyModelNotReady, agyModelNotReadyPrefix, blocks, catalog, initialize, levels, load, quota, responseError, spawnAgy, split } from './protocol.js';
import { permit, prepare, register } from './hooks.js';
import { AgyUsageAdapter } from './usage.js';

export interface AgyOptions {
  cli?: Cli;
  limits?: Limits;
  retryMs?: number[];
  delegateAllow?: string[];
  idleMs?: number;
}

class AgySession extends Session {
  rpc?: Rpc;
  private unregister?: () => Promise<void>;
  private get id() { return this.native!.id; }
  private raw: string[] = [];
  private current = '';
  private pending = 0;
  private prompts: Json[] = [];
  private ids: string[] = [];
  private answerText = '';
  private held = false;
  private sideEffect = false;
  private reason = '';
  private retries = 0;
  private retry?: NodeJS.Timeout;
  private completed = new Set<string>();
  private meter!: AgyUsageAdapter;
  private usageTotals: Json = {};
  private usageStates = new Map<string, { turnId: string; meter: AgyUsageAdapter; totals: Json; scope: 'main' | 'compaction' }>();
  private currentUsage?: { turnId: string; meter: AgyUsageAdapter; totals: Json; scope: 'main' | 'compaction' };
  private lastUsageId?: string;
  private defaults = '';
  private searches = 0;
  private idle?: NodeJS.Timeout;
  private spontaneous = false;
  private spontaneousIdle?: NodeJS.Timeout;

  constructor(ctx: DriverContext, spec: DriverStart, emit: Emit, private opts: AgyOptions, private cleanup: () => void) {
    super('agy', ctx, spec, emit, { cancel: 3000, ...opts.limits });
    this.bridge.hook = p => {
      if (p.conversationId && p.conversationId !== this.id) return { decision: 'deny' };
      const name = p.toolCall?.name ?? p.toolName ?? p.tool_name;
      const args = p.toolCall?.args ?? p.toolInput ?? p.tool_input ?? {};
      switch (p.hookEventName) {
        case 'PreInvocation':
          if (!this.turn || this.cancelled || this.spec.kind !== 'chat') return {};
          return this.reminders().then(queue => ({
            injectSteps: queue.map(systemMessage => ({ systemMessage: { systemMessage } })),
          }));
        case 'PreToolUse': return this.allow(name, args) ? { decision: 'allow' } : { decision: 'deny', reason: 'Tool disabled by host policy.' };
        case 'PostToolUse': {
          if (/^(read_file|view_file|grep_search|find_by_name|search_web|list_dir)$/.test(name)) this.searches++;
          else if (/write|edit|replace|delegate/.test(name)) this.searches = 0;
          const result = p.toolResult ?? p.toolResponse ?? p.result;
          if (this.searches >= 3 && result != null) {
            this.searches = 0;
            return { overwriteResult: (typeof result === 'string' ? result : JSON.stringify(result)) + '\n请检查已有搜索结果是否足够，避免重复检索。' };
          }
        }
      }
      return {};
    };
  }

  private allow(name: string, args: Json) {
    return !this.cancelled && !!this.turn && permit(this.bridge, this.spec.kind === 'delegate', name, args, this.opts.delegateAllow);
  }

  async open() {
    await prepare(this.spec.account.home);
    await this.bridge.listen();
    const rpc = this.rpc = await spawnAgy(this.ctx, this.opts.cli, this.spec.account, this.spec, this.bridge.hookUrl);
    const info = await initialize(rpc, this.spec.cwd, this.spec, this.bridge);
    const id = info.sessionId ?? this.spec.native?.id;
    this.current = this.defaults = info.models?.currentModelId ?? '';
    this.model ||= this.current;
    this.raw = (info.models?.availableModels ?? []).map((m: Json) => m.modelId).filter(Boolean);
    if (this.current && !this.raw.includes(this.current)) this.raw.push(this.current);
    this.bind(id);
    this.unregister = await register(this.spec.account.home, id, this.bridge.hookUrl, this.spec.sessionId);
    rpc.listeners.set(id, this);
    await this.sync(true);
    this.recycle();
    return this;
  }

  private recycle() {
    if (this.spec.kind !== 'delegate' || this.closing) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => { if (!this.turn) void this.close(); }, this.opts.idleMs ?? 300000);
    this.idle.unref();
  }

  private call(method: string, params: Json = {}, timeout?: number,
    onSettle?: Parameters<Rpc['call']>[3]) {
    return this.rpc!.call('session/' + method, { sessionId: this.id, ...params }, timeout, onSettle);
  }

  override async plan(on: boolean) {
    await this.call('set_mode', { modeId: on ? 'plan' : 'auto' });
    await super.plan(on);
  }

  private async sync(force = false) {
    const model = this.spec.model || this.model;
    const { base, effort } = split(model);
    const level = this.spec.effort ?? effort;
    const variants = this.raw.filter(id => split(id).base === base);
    const distance = (id: string) => Math.abs(levels.indexOf(level ?? '') - levels.indexOf(split(id).effort ?? ''));
    if (level) variants.sort((a, b) => distance(a) - distance(b) || levels.indexOf(split(a).effort!) - levels.indexOf(split(b).effort!));
    const desired = level ? variants[0] ?? model :
      variants.find(id => id === this.defaults) ?? variants.find(id => id === this.current) ?? variants[0] ?? model;
    if (force) await this.plan(this.bridge.readOnly);
    if (!force && this.current === desired && this.effort === (split(desired).effort ?? level)) return;
    if (desired && (force || this.current !== desired)) {
      try { await this.call('set_model', { modelId: desired }); this.current = desired; }
      catch (e) {
        if (!force || !this.current || this.rpc?.closed) throw e;
        this.spec.model = this.current;
        this.spec.effort = split(this.current).effort;
        this.emit({ kind: 'notice', data: { level: 'warn', message: '模型不可用，保留 CLI 当前模型' } });
      }
    }
    this.model = split(this.current).base;
    this.effort = split(this.current).effort;
    if (level && !this.effort && this.model === base) {
      await this.call('set_config_option', { configId: 'thought_level', value: level });
      this.effort = level;
    }
    this.emit({ kind: 'settings', data: { model: this.model, effort: this.effort } });
  }

  async fork(at: { anchor?: string; dropTurns: number }) {
    this.checkIdle();
    if (at.anchor || at.dropTurns) throw fault('UNSUPPORTED', 'Agy 只支持整会话分叉');
    const { sessionId } = await this.call('fork', { cwd: this.spec.cwd, mcpServers: [] });
    if (!sessionId || sessionId === this.id) throw fault('ENGINE_UNAVAILABLE', 'Agy 分叉失败');
    await this.call('close', { sessionId });
    return { kind: 'session', id: sessionId };
  }

  async request(method: string, p: Json) {
    if (!this.turn || this.cancelled) return { action: 'decline' };
    if (method === 'elicitation/create') {
      this.sideEffect = true;
      this.watch('tool');
      return this.bridge.elicit(p);
    }
    if (method !== 'session/request_permission') throw fault('UNSUPPORTED', '未知反向请求');
    const tool = p.toolCall ?? {};
    const allow = this.allow(tool.name ?? tool.title, tool.rawInput ?? tool.args ?? {});
    const option = p.options?.find((o: Json) => o.kind === (allow ? 'allow_once' : 'reject_once'));
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
  }

  async prompt(t: Prompt) {
    this.checkIdle();
    const input = await blocks(this.spec, t.messages);
    await this.sync();
    this.run(input, t);
  }

  async compact({ focus }: { focus?: string }) {
    this.run([{ type: 'text', text: ['/compact', focus?.trim()].filter(Boolean).join(' ') }]);
  }

  private run(input: Json[], t?: Prompt) {
    clearTimeout(this.idle);
    clearTimeout(this.spontaneousIdle);
    this.spontaneous = false;
    this.begin(t);
    this.start();
    this.ids = t?.messages.map(m => m.messageId) ?? [];
    this.prompts = input;
    this.retries = this.pending = 0;
    this.sideEffect = false;
    this.completed.clear();
    this.submit();
  }

  private prepare() {
    this.answerText = this.reason = '';
    this.held = false;
    this.meter = new AgyUsageAdapter({ sessionId: this.spec.account.accountId + ':' + this.id, model: this.current });
    this.usageTotals = {};
    const turnId = this.turn?.turnId;
    if (turnId) {
      const state = { turnId, meter: this.meter, totals: this.usageTotals,
        scope: this.compacting ? 'compaction' as const : 'main' as const };
      this.usageStates.delete(turnId);
      this.usageStates.set(turnId, state);
      if (this.usageStates.size > 256) {
        const oldest = this.usageStates.keys().next().value;
        if (oldest !== undefined) this.usageStates.delete(oldest);
      }
      this.currentUsage = state;
      this.lastUsageId = turnId;
    }
  }

  private submit() {
    this.prepare();
    this.send(this.prompts, this.ids);
  }

  async steer(m: DriverMessage) {
    const t = this.turn;
    const prompt = await blocks(this.spec, [m]);
    if (!t || t !== this.turn || this.compacting || this.cancelled || this.failed) throw fault('CONFLICT', '没有可插话的回合');
    this.ids.push(m.messageId);
    this.prompts.push(...prompt);
    if (!this.retry) this.send(prompt, [m.messageId]);
    this.emit({ kind: 'steer.consumed', data: { messageId: m.messageId } });
  }

  private send(prompt: Json[], messageIds: string[]) {
    this.pending++;
    const turn = this.turn;
    const state = this.currentUsage;
    const request = this.call('prompt', { prompt, _meta: { messageIds } }, 0, (msg, error) => {
      const failure = error ?? (msg?.error ? rpcError(msg.error) : undefined);
      if (this.turn !== turn) {
        if (turn && state && !failure) {
          const result = msg?.result ?? {};
          if (result.usage) {
            for (const [k, v] of Object.entries(result.usage)) {
              if (typeof v === 'number') state.totals[k] = (state.totals[k] ?? 0) + v;
            }
            this.points({ type: 'prompt_response', usage: state.totals }, state);
          }
        }
        return;
      }
      if (failure) {
        this.failed ??= toEngineError(failure);
      } else {
        const result = msg?.result ?? {};
        if (!this.reason || result.stopReason !== 'end_turn') this.reason = result.stopReason ?? 'end_turn';
        if (result.stopReason === 'cancelled' && !this.failed) this.cancelled = true;
        if (result.usage) {
          for (const [k, v] of Object.entries(result.usage)) if (typeof v === 'number') this.usageTotals[k] = (this.usageTotals[k] ?? 0) + v;
        }
      }
      this.pending--;
      this.settle();
    });
    void request.catch(() => {});
  }

  protected cancel() {
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = undefined;
      this.end();
    } else if (!this.rpc?.closed) this.rpc?.notify('session/cancel', { sessionId: this.id });
  }

  private settle() {
    if (!this.turn || this.pending || this.retry || (this.activeTools.size && !this.cancelled && !this.failed)) return;
    const notReady = agyModelNotReady(this.answerText);
    const delay = (this.opts.retryMs ?? [5000, 20000, 60000])[this.retries];
    if (notReady && !this.sideEffect && !this.cancelled && !this.failed && !this.closing && !this.compacting && !this.spontaneous &&
        this.reason === 'end_turn' && delay !== undefined) {
      this.retries++;
      this.emit({ kind: 'notice', data: { level: 'warn', message: '模型未就绪，等待重试' } });
      const turn = this.turn;
      this.retry = setTimeout(() => {
        void this.replay().catch(e => {
          if (this.turn === turn) {
            this.retry = undefined;
            this.failed = toEngineError(e);
            this.end();
          }
        });
      }, delay);
      return;
    }
    if (notReady) this.failed ??= fault('MODEL_UNAVAILABLE', '模型配置未就绪', { retryable: true }).error;
    const error = responseError(this.answerText);
    if (error) {
      this.failed ??= error.error;
      if (error.code === 'QUOTA_EXCEEDED') this.frame({ type: 'rateLimit', text: error.message,
        resetsAt: error.error.retryAt ? Math.floor(error.error.retryAt / 1000) : undefined });
    }
    if (this.compacting && (this.reason !== 'end_turn' || !this.answerText.trim() || this.answerText.trimStart().startsWith('⚠'))) {
      this.failed ??= fault('ENGINE_UNAVAILABLE', 'Agy 压缩失败').error;
    }
    this.end();
  }

  private async replay() {
    const turn = this.turn;
    if (this.spec.kind === 'delegate' && this.retries === 1) {
      await this.call('close');
      this.rpc!.listeners.delete(this.id);
      try {
        const { sessionId } = await load(this.rpc!, this.spec.cwd, { ...this.spec, native: this.native! }, this.bridge.url);
        if (sessionId && sessionId !== this.id) throw fault('CONFLICT', '重新加载的会话不匹配');
      } finally { if (!this.closing && !this.rpc!.closed) this.rpc!.listeners.set(this.id, this); }
    }
    if (this.turn !== turn) return;
    await this.sync(true);
    if (this.turn !== turn) return;
    this.retry = undefined;
    this.submit();
  }

  private end() {
    clearTimeout(this.spontaneousIdle);
    this.spontaneousIdle = undefined;
    if (this.held) this.frame({ type: 'textDelta', text: this.answerText });
    const u = this.usageTotals;
    if (Object.keys(u).length) {
      this.points({ type: 'prompt_response', usage: u }, this.currentUsage);
      this.frame({ type: 'usage', input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cachedReadTokens ?? 0,
        cacheWrite: u.cachedWriteTokens ?? 0, contextUsed: this.contextValue?.usedTokens ?? 0, contextWindow: this.contextValue?.windowTokens ?? 0 });
    }
    this.finish(this.reason);
    this.spontaneous = false;
    this.recycle();
  }

  private points(raw: Json, target = this.currentUsage) {
    const meter = target?.meter ?? this.meter;
    const turnId = target?.turnId ?? this.turn?.turnId;
    const scope = target?.scope ?? (this.compacting ? 'compaction' : 'main');
    for (const p of meter.push(raw)) {
      const total = raw.type === 'prompt_response' ? raw.usage : undefined;
      this.usage({ requestId: p.id, ...(turnId ? { turnId } : {}),
        input: total && total.inputTokens == null ? null : p.input, output: total?.outputTokens != null ? p.output ?? null : null,
        cacheRead: total && total.cachedReadTokens == null ? null : p.read, cacheWrite: total?.cachedWriteTokens != null ? p.create : null,
        reasoning: total?.thoughtTokens != null ? meter.reasoningOf(p.id) : null, estimated: p.estimated }, scope);
    }
  }

  update(method: string, p: Json) {
    if (method !== 'session/update' || p.sessionId !== this.id) return;
    const u = p.update;
    if (u.sessionUpdate === 'current_mode_update') {
      void super.plan(u.currentModeId === 'plan');
      return;
    }
    if (!this.turn && !this.beginSpontaneous(u)) {
      if (u.sessionUpdate === 'usage_update' && this.lastUsageId) {
        const state = this.usageStates.get(this.lastUsageId);
        if (state) {
          this.points(u, state);
          this.contextUpdate(u.used || this.contextValue?.usedTokens || null, u.size || state.meter.window());
        }
      }
      return;
    }
    if (this.retry) return;
    this.points(u);
    const text = u.content?.text;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        if (typeof text !== 'string') return;
        const check = !this.answerText || this.held;
        this.answerText += text;
        this.held = check && agyModelNotReadyPrefix(this.answerText);
        if (!this.held) this.frame({ type: 'textDelta', text: check ? this.answerText : text });
        break;
      }
      case 'agent_thought_chunk':
        this.sideEffect = true;
        if (text) this.frame({ type: 'thinkingDelta', text });
        break;
      case 'usage_update': this.contextUpdate(u.used || this.contextValue?.usedTokens || null, u.size || this.meter.window()); break;
      case 'tool_call':
      case 'tool_call_update': {
        const id = u.toolCallId;
        if (!id || this.completed.has(id)) return;
        this.sideEffect = true;
        let input = u.rawInput ?? u.args ?? {};
        if (typeof input === 'string') {
          try { input = JSON.parse(input); } catch { input = { value: input }; }
        }
        if (!this.activeTools.has(id)) this.frame({ type: 'toolStart', id, name: u.name || u.title || u.kind || 'tool', input });
        if (['completed', 'failed', 'cancelled'].includes(u.status)) {
          this.completed.add(id);
          const content: Json[] = Array.isArray(u.content) ? u.content : [];
          const parts = content.map(c => c.content?.text ?? c.text).filter(Boolean);
          const raw = parts?.join('\n') || (u.rawOutput?.output ?? u.rawOutput ?? '');
          this.frame({ type: 'toolEnd', id, isError: u.status !== 'completed',
            output: typeof raw === 'string' ? raw : JSON.stringify(raw),
            diff: content.filter(c => c.type === 'diff' && typeof c.newText === 'string')
              .map(c => ({ path: c.path, newText: c.newText, oldText: c.oldText })) });
        }
        break;
      }
    }
    this.watch();
    if (this.spontaneous) {
      clearTimeout(this.spontaneousIdle);
      this.spontaneousIdle = setTimeout(() => {
        this.spontaneousIdle = undefined;
        this.settle();
      }, 40);
      this.spontaneousIdle.unref?.();
    } else {
      this.settle();
    }
  }

  /** ACP 没有后台回合结束通知：空闲时收到实质输出，按无用户帧的引擎自发回合收尾。 */
  private beginSpontaneous(u: Json) {
    if (this.turn || this.closing || this.retry) return false;
    const text = typeof u.content?.text === 'string' ? u.content.text : '';
    const kind = u.sessionUpdate;
    const substantive = (kind === 'agent_message_chunk' && !!text) ||
      (kind === 'agent_thought_chunk' && !!text) ||
      ((kind === 'tool_call' || kind === 'tool_call_update') && typeof u.toolCallId === 'string');
    if (!substantive) return false;
    clearTimeout(this.idle);
    this.begin(undefined, true);
    this.start();
    this.ids = [];
    this.prompts = [];
    this.retries = this.pending = 0;
    this.sideEffect = false;
    this.completed.clear();
    this.prepare();
    this.spontaneous = true;
    return true;
  }

  protected async release() {
    clearTimeout(this.retry);
    clearTimeout(this.idle);
    clearTimeout(this.spontaneousIdle);
    try {
      if (this.rpc) {
        if (this.native) {
          this.rpc.listeners.delete(this.id);
          if (!this.rpc.closed) await this.call('close', {}, 3000).catch(() => {});
        }
        await this.rpc.stop();
      }
    } finally { try { await this.unregister?.(); } finally { this.cleanup(); } }
  }
}

export function createAgyDriver(ctx: DriverContext, opts: AgyOptions = {}): EngineDriver {
  const live = new Map<AgySession, string>();
  const writers = new Set<string>();
  const pools = new Map<string, { slots: Slots; accountId: string }>();
  const probes = new Map<Rpc, string>();
  const models = new Map<string, { at: number; value: Promise<EngineModel[]> }>();
  const rates = new Map<string, { at: number; value: Promise<QuotaWindow[] | null> }>();

  async function probe<T>(a: DriverAccount, fn: (rpc: Rpc, info: Json) => Promise<T>) {
    const rpc = await spawnAgy(ctx, opts.cli, a);
    probes.set(rpc, a.accountId);
    try {
      const info = await initialize(rpc, ctx.workDir);
      try { return await fn(rpc, info); }
      finally {
        if (info.sessionId && !rpc.closed) await rpc.call('session/close', { sessionId: info.sessionId }, 2000).catch(() => {});
      }
    } finally {
      await rpc.stop();
      probes.delete(rpc);
    }
  }

  async function release(id?: string) {
    for (const group of pools.values()) if (!id || group.accountId === id) group.slots.cancel();
    await Promise.all([
      ...[...live].filter(([, a]) => !id || a === id).map(([s]) => s.close()),
      ...[...probes].filter(([, a]) => !id || a === id).map(([p]) => p.stop()),
    ]);
    if (id) { models.delete(id); rates.delete(id); }
    else { models.clear(); rates.clear(); }
  }

  async function readQuota(a: DriverAccount) {
    for (const [s, id] of live) {
      if (a.accountId !== id || !s.rpc || s.rpc.closed) continue;
      const result = await quota(ctx, a, s.rpc);
      if (result) return result;
      break;
    }
    return probe(a, rpc => quota(ctx, a, rpc));
  }

  return {
    async probe() {
      try { return { available: true, cliVersion: (await locate(ctx, 'agy', opts.cli)).version }; }
      catch { return { available: false, reason: '未安装 Antigravity CLI' }; }
    },
    async models(a) {
      const hit = models.get(a.accountId);
      if (hit && Date.now() - hit.at < 60000) return hit.value;
      const value = probe(a, async (_, info) => catalog(info));
      models.set(a.accountId, { at: Date.now(), value });
      try { return await value; } catch (e) { models.delete(a.accountId); throw e; }
    },
    async quota(a) {
      const hit = rates.get(a.accountId);
      if (hit && Date.now() - hit.at < 60000) return hit.value;
      const value = readQuota(a);
      rates.set(a.accountId, { at: Date.now(), value });
      try {
        const result = await value;
        if (!result) rates.delete(a.accountId);
        return result;
      } catch (e) { rates.delete(a.accountId); throw e; }
    },
    async inventory(_a, { resources }) {
      validate('agy', resources);
      return inventory(ctx, 'agy', resources);
    },
    async start(spec, emit) {
      validate('agy', spec.resources, spec.ephemeral);
      if (isUnattended(spec)) throw fault('UNSUPPORTED', 'Agy 无法保证从模型请求移除原生提问工具');
      const accountId = spec.account.accountId;
      const key = JSON.stringify([accountId, path.resolve(spec.cwd)]);
      const writer = (id: string) => accountId + ':' + id;
      if (spec.native && writers.has(writer(spec.native.id))) throw fault('CONFLICT', 'Agy 会话已有写入者');
      if (spec.native) writers.add(writer(spec.native.id));
      const group = pools.get(key) ?? { accountId, slots: new Slots(12) };
      let give: (() => void) | undefined;
      if (spec.kind === 'delegate') {
        pools.set(key, group);
        try { give = await group.slots.take(); }
        catch (e) { if (spec.native) writers.delete(writer(spec.native.id)); throw e; }
      }
      const session = new AgySession(ctx, { ...spec }, emit, opts, () => {
        live.delete(session);
        const id = spec.native?.id ?? session.native?.id;
        if (id) writers.delete(writer(id));
        give?.();
        if (give && group.slots.empty) pools.delete(key);
      });
      live.set(session, accountId);
      try {
        await session.open();
        writers.add(writer(session.native!.id));
        return session;
      } catch (e) { await session.close(); throw e; }
    },
    release, dispose: () => release(),
  };
}
