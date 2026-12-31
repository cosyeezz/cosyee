import path from 'node:path';
import { preferContextWindow, resolveContextWindow, type ContextWindowResult, type EngineModel } from '@cosyee/shared';
import { fault, notSent, toEngineError, type DriverAccount, type DriverCompactOptions, type DriverContext, type DriverMessage,
  type DriverStart, type EngineDriver, type EngineProcessInfo } from '../../contract.js';
import { locate, rpcError, Slots, type Cli, type Json, type Rpc } from '../codex/common/rpc.js';
import { inventory, nativeTools, validate, type Emit } from '../codex/common/resources.js';
import { Session, type Limits, type Prompt } from '../codex/common/session.js';
import { agyAgentForSpec, agyMcpServers, ensureAgentFile, AGY_MCP_META_TOOLS, type AgyAgent } from './agents.js';
import { replayOldSession, summarizeText, summaryPrompt } from './compact.js';
import {
  agyFallbackError, agyLogFallback, agyLogFault, agyLogUnknown, agyModelNotReady, agyModelNotReadyPrefix,
  agyUnknownComponentError, blocks, catalog, cleanupAgyLog, fallbackRace, initialize, levels, load, quota,
  responseError, spawnAgy, split, watchAgyFallback,
} from './protocol.js';
import { shorten } from '../../shared/toolOutput.js';
import { AgyTasks, taskDir } from './background.js';
import { permit, prepare, register, shapeInput } from './hooks.js';
import { AgyUsage, turnUsageOf } from './usage.js';

export interface AgyOptions {
  cli?: Cli;
  limits?: Limits;
  retryMs?: number[];
  delegateAllow?: string[];
  idleMs?: number;
  /** 宿主侧自动压缩默认关闭，Agy 的自动压缩交给 agy 自身；保留配置位供宿主选择。 */
  autoCompact?: boolean;
  /** Cosyee 侧阈值配置；数字按百分比，字符串支持 80%、800K、0.5M，通过 AGY_CLI_AUTO_COMPACT_OVERRIDE 传入。 */
  autoCompactThreshold?: number | string;
}

export class AgySession extends Session {
  rpc?: Rpc;
  private live?: Rpc;
  private unregister?: () => Promise<void>;
  private get id() { return this.native!.id; }
  private raw: string[] = [];
  private current = '';
  private pending = 0;
  private prompts: Json[] = [];
  private ids: string[] = [];
  private answerText = '';
  private held = false;
  private holdWarning = false;
  private streamId?: string;
  private sideEffect = false;
  private reason = '';
  private retries = 0;
  private retry?: NodeJS.Timeout;
  private completed = new Set<string>();
  private lastWindow: ContextWindowResult | null = null;
  private meter!: AgyUsage;
  private usageTotals: Json = {};
  private usageStates = new Map<string, { turnId: string; meter: AgyUsage; totals: Json; scope: 'main' | 'compaction' }>();
  private currentUsage?: { turnId: string; meter: AgyUsage; totals: Json; scope: 'main' | 'compaction' };
  private lastUsageId?: string;
  private defaults = '';
  private searches = 0;
  private idle?: NodeJS.Timeout;
  private spontaneous = false;
  private spontaneousIdle?: NodeJS.Timeout;
  private agent!: AgyAgent;
  private pendingSummary?: string;
  private hostCompact?: { progressBytes: number; rotating?: boolean };
  private watcher?: () => void;
  private lastUsageUsed: number | null = null;
  private priorUsageUsed?: number;
  private usageWindow?: number;
  private compactSamples = new Set<number>();
  /** 占用突然减半，但可能只是摘要请求自身的小用量，等下一次请求再定 */
  private drop?: { before: number; used: number; size: number | null };
  private tasks?: AgyTasks;
  private autoMode = 'auto';

  constructor(ctx: DriverContext, spec: DriverStart, emit: Emit, private opts: AgyOptions, private cleanup: () => void,
    private onNative?: (oldId: string | undefined, newId: string | undefined) => void) {
    super('agy', ctx, spec, emit, { cancel: 3000, ...opts.limits });
    this.bridge.hook = p => {
      if (p.conversationId && p.conversationId !== this.id) return { decision: 'deny' };
      const name = p.toolCall?.name ?? p.toolName ?? p.tool_name;
      const args = p.toolCall?.args ?? p.toolInput ?? p.tool_input ?? {};
      switch (p.hookEventName) {
        case 'PreToolUse':
          this.tasks?.step(p.toolCall?.id, p.stepIdx);
          return this.allow(name, args).then(verdict => verdict === true ? { decision: 'allow' }
            : { decision: 'deny', reason: verdict || 'Tool disabled by host policy.' });
        case 'PostToolUse': {
          let remind = false;
          if (/^(read_file|view_file|grep_search|find_by_name|search_web|list_dir)$/.test(name)) this.searches++;
          else if (/write|edit|replace|delegate/.test(name)) this.searches = 0;
          const result = p.toolResult ?? p.toolResponse ?? p.result;
          if (this.searches >= 3 && result != null) {
            this.searches = 0;
            remind = true;
          }
          return this.shape(name, args, result, p.error, p.toolCall?.id).then(short => {
            if (!remind) return short === null ? {} : { overwriteResult: short };
            return { overwriteResult: (short ?? (typeof result === 'string' ? result : JSON.stringify(result))) +
              '\n请检查已有搜索结果是否足够，避免重复检索。' };
          });
        }
      }
      return {};
    };
  }

  private async shape(name: string, args: Json, result: unknown, error: unknown, toolUseId?: string) {
    if (!this.turn || this.cancelled || !this.bridge.permits('tool_result_search')) return null;
    const input = shapeInput(name, args, result, error);
    if (!input) return null;
    const { head, ...rest } = input;
    const short = await shorten(this.ctx.host, { ...rest, sessionId: this.spec.sessionId, turnId: this.turn.turnId,
      ...(toolUseId && { toolUseId }) });
    return short === null ? null : head + short;
  }

  private async allow(name: string, args: Json) {
    const active = () => !this.cancelled && !!this.turn;
    if (!active() || this.sessionSpec.persistence === 'ephemeral' || this.sessionSpec.launch.textOnly) return false;
    const isTask = this.sessionSpec.launch.nativeToolSet === 'task';
    const allow = this.opts.delegateAllow ?? (isTask ? this.agent?.tools : undefined);
    return permit(this.bridge, isTask, name, args, allow);
  }

  protected override bind(id: string) {
    if (!id || (this.spec.native && id !== this.spec.native.id)) throw fault('SESSION_NOT_FOUND', '原生会话标识不匹配');
    const old = this.native?.id;
    this.resetObservation();
    this.native = this.nativeRef(id, this.pendingSummary);
    this.onNative?.(old, id);
    this.emit({ kind: 'native', data: this.native });
    this.emit({ kind: 'settings', data: { model: this.model, effort: this.effort } });
  }

  private nativeRef(id: string, summary?: string) {
    const extra: Record<string, unknown> = { agent: this.agent.name };
    if (summary) extra.pendingSummary = summary;
    return { kind: 'session' as const, id, extra };
  }

  private emitNative() {
    if (!this.native) return;
    this.native = this.nativeRef(this.native.id, this.pendingSummary);
    this.emit({ kind: 'native', data: this.native });
  }

  private mcpActive() {
    return !!this.bridge.url || this.spec.resources.mcp.length > 0;
  }

  override async inventory() {
    const { tools, mcp } = this.bridge.inventory();
    const active = new Set(this.agent?.tools ?? []);
    const meta = new Set<string>(AGY_MCP_META_TOOLS);
    const mcpActive = this.mcpActive();
    const native = nativeTools('agy', this.model).map((t) => ({
      ...t,
      // agy 会自动补 manage_task 和 MCP meta，无法从工具表移除；测试夹具/展示一致性：
      // 仅配置了原生工具时才把自动项标为可见（真实 agy 在 tools: [] + MCP 时仍会自动加，见 C.md 已知限制）。
      visible: active.has(t.id) || (active.size > 0 && (t.id === 'manage_task' || (meta.has(t.id) && mcpActive))),
    }));
    return { tools: [...native, ...tools.map((t) => ({ ...t, visible: true }))], mcp };
  }

  private guard(rpc: Rpc) {
    let reject!: (e: unknown) => void;
    const promise = new Promise<never>((_, rej) => { reject = rej; });
    promise.catch(() => {});
    let error: ReturnType<typeof agyFallbackError> | undefined;
    const cleanup = watchAgyFallback(rpc, (line, kind) => {
      const failure = kind === 'unknown' ? agyUnknownComponentError(line) : agyFallbackError(line);
      if (kind === 'unknown') {
        // 运行中的空回合由 settle() 结合日志与输出判定；启动/加载阶段直接失败。
        if (this.live === rpc && this.turn && !this.closing) return;
        error ??= failure;
        reject(failure);
        return;
      }
      error ??= failure;
      reject(failure);
      // 回退到默认 15 工具绝不允许继续运行；连接建立后直接终止会话。
      if (this.live === rpc && !this.closing) this.gone(failure);
    });
    return { promise, cleanup, get error() { return error; } };
  }

  private applyInfo(info: Json) {
    this.current = this.defaults = info.models?.currentModelId ?? '';
    this.model ||= this.current;
    this.raw = (info.models?.availableModels ?? []).map((m: Json) => m.modelId).filter(Boolean);
    if (this.current && !this.raw.includes(this.current)) this.raw.push(this.current);
    // auto 按账号开放，没有列出时设置会被拒绝；default 下的授权请求同样由宿主策略应答。
    const modes: Json[] | undefined = info.modes?.availableModes;
    this.autoMode = !modes?.length || modes.some(m => m.id === 'auto') ? 'auto' : 'default';
  }

  private async connect(native = this.spec.native) {
    await ensureAgentFile(this.spec.account.home, this.agent);
    const rpc = await spawnAgy(this.ctx, this.opts.cli, this.spec.account, this.spec, this.bridge.hookUrl,
      this.agent.name, this.opts.autoCompactThreshold);
    this.rpc = rpc;
    const guard = this.guard(rpc);
    try {
      const info = await fallbackRace(
        initialize(rpc, this.spec.cwd, native ? { ...this.spec, native } : { ...this.spec, native: undefined }, this.bridge),
        guard.promise,
      );
      const logError = guard.error ?? agyLogFault(rpc);
      if (logError) throw logError;
      this.applyInfo(info);
      const id = typeof info.sessionId === 'string' && info.sessionId ? info.sessionId : native?.id;
      if (!id) throw fault('ENGINE_UNAVAILABLE', 'Agy 会话未返回会话标识');
      this.bind(id);
      this.unregister = await register(this.spec.account.home, id, this.bridge.hookUrl, this.spec.sessionId);
      await this.track(id);
      rpc.listeners.set(id, this);
      this.watcher = guard.cleanup;
      const lateError = guard.error ?? agyLogFault(rpc);
      if (lateError) throw lateError;
      await fallbackRace(this.sync(true), guard.promise);
      const syncError = guard.error ?? agyLogFault(rpc);
      if (syncError) throw syncError;
      this.live = rpc;
      const pid = rpc.proc.pid;
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        void this.ctx.host.call('procReady', { pid }).catch(() => {});
      }
    } catch (e) {
      guard.cleanup();
      if (this.live === rpc) this.live = undefined;
      if (this.rpc === rpc) this.rpc = undefined;
      // 主动停止启动失败的进程前先摘除监听，避免 rpc.fail 触发 gone/exit 盖住真实启动错误。
      for (const [k, listener] of rpc.listeners) if (listener === this) rpc.listeners.delete(k);
      await rpc.stop().catch(() => {});
      await cleanupAgyLog(rpc);
      throw guard.error ?? e;
    }
  }

  private async track(id: string) {
    this.tasks?.close();
    this.tasks = new AgyTasks(taskDir(this.spec.account.home, id), id, tasks => this.emit({ kind: 'background', data: { tasks } }));
    await this.tasks.open();
  }

  private async migrateLegacy() {
    const old = this.spec.native!;
    this.emit({ kind: 'compaction', data: { phase: 'running', trigger: 'auto', beforeTokens: null } });
    try {
      const transcript = await replayOldSession(this.ctx, this.opts.cli, this.spec.account, this.spec, old.id,
        this.agent.name, this.opts.autoCompactThreshold);
      let summary = '';
      if (transcript.trim()) {
        summary = await summarizeText(this.ctx, this.opts.cli, this.spec.account, this.spec, transcript, undefined,
          this.pendingSummary, this.opts.autoCompactThreshold, progressBytes => this.emit({
            kind: 'compaction', data: { phase: 'running', trigger: 'auto', beforeTokens: null, progressBytes },
          }));
      } else {
        this.emit({ kind: 'notice', data: { level: 'warn', message: '旧 Agy 会话未提供可回放历史，未能生成迁移摘要' } });
      }
      this.onNative?.(old.id, undefined);
      this.spec.native = undefined;
      this.pendingSummary = summary || undefined;
      await this.connect(undefined);
      this.emit({ kind: 'compaction', data: { phase: 'done', trigger: 'auto', beforeTokens: null, afterTokens: null } });
    } catch (e) {
      this.emit({ kind: 'compaction', data: { phase: 'failed', trigger: 'auto', beforeTokens: null, error: toEngineError(e) } });
      throw e;
    }
  }

  async open() {
    await prepare(this.spec.account.home);
    this.agent = agyAgentForSpec(this.spec);
    if (this.sessionSpec.launch.nativeToolSet === 'task') {
      // 外部工具不享受内置桥例外；只认原始策略 ID，不认投影后的别名。
      const allow = this.opts.delegateAllow ?? this.agent.tools;
      this.bridge.restrictExternal(id => allow.includes(id));
    }
    await this.bridge.listen();
    await ensureAgentFile(this.spec.account.home, this.agent);
    const servers = await agyMcpServers(this.ctx, this.spec.resources);
    if (servers.length !== this.spec.resources.mcp.length) {
      this.spec.resources = { ...this.spec.resources, mcp: servers };
      this.bridge.update(this.spec.resources);
    }
    const extra = this.spec.native?.extra;
    this.pendingSummary = typeof extra?.pendingSummary === 'string' && extra.pendingSummary ? extra.pendingSummary : undefined;
    const recorded = typeof extra?.agent === 'string' ? extra.agent : undefined;
    if (this.spec.native && recorded !== this.agent.name) await this.migrateLegacy();
    else await this.connect();
    this.recycle();
    return this;
  }

  private recycle() {
    const idleMs = this.sessionSpec.launch.idleTimeoutMs;
    if (idleMs === undefined || this.closing) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(async () => {
      if (await this.tasks?.running()) return this.recycle();
      if (!this.turn) void this.close();
    }, this.opts.idleMs ?? idleMs);
    this.idle.unref();
  }

  private call(method: string, params: Json = {}, timeout?: number,
    onSettle?: Parameters<Rpc['call']>[3]) {
    return this.rpc!.call('session/' + method, { sessionId: this.id, ...params }, timeout, onSettle);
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
    if (force) await this.call('set_mode', { modeId: this.autoMode });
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
    const nextModel = split(this.current).base;
    const modelChanged = nextModel !== this.model;
    this.model = nextModel;
    if (modelChanged) {
      this.resetObservation();
      this.lastWindow = null;
      this.compactAt = undefined;
      if (!force) {
        const win = this.resolveWindow(null);
        this.contextUpdate(this.contextValue?.usedTokens ?? null, win.tokens, win.source);
      }
    }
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
    return { kind: 'session', id: sessionId, extra: { agent: this.agent.name } };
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
    const allow = await this.allow(tool.name ?? tool.title, tool.rawInput ?? tool.args ?? {});
    const option = p.options?.find((o: Json) => o.kind === (allow === true ? 'allow_once' : 'reject_once'));
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
  }

  async prompt(t: Prompt) {
    this.checkIdle();
    let input = await blocks(this.spec, t.messages);
    if (this.pendingSummary) {
      const summary = this.pendingSummary;
      this.pendingSummary = undefined;
      input = [{ type: 'text', text: '<conversation_summary>\n' + summary + '\n</conversation_summary>\n\n' +
        '[以上是此前会话的压缩摘要，请据此继续处理下面的新消息]\n\n' }, ...input];
      this.emitNative();
    }
    await this.sync();
    this.run(input, t);
  }

  async compact({ focus, operationId }: DriverCompactOptions) {
    this.checkIdle();
    if (!this.native) throw fault('SESSION_NOT_FOUND', '尚无可压缩的 Agy 会话');
    if (await this.tasks?.running()) throw fault('CONFLICT', '压缩会重启 Agy，请先结束正在运行的后台命令');
    this.checkIdle();
    const text = summaryPrompt(focus, undefined, this.pendingSummary);
    // 共用基类在 begin/finish（包括超时、退出）里发手动事件。只在本次摘要轮绑定，自动用量观测原样透传。
    if (operationId !== undefined) {
      const emit = this.emit;
      this.emit = event => {
        if (event.kind !== 'compaction' || event.data.trigger !== 'manual') return emit(event);
        if (event.data.phase !== 'running') this.emit = emit;
        emit({ ...event, operationId });
      };
    }
    this.hostCompact = { progressBytes: 0 };
    this.run([{ type: 'text', text }]);
  }

  private run(input: Json[], t?: Prompt) {
    clearTimeout(this.idle);
    clearTimeout(this.spontaneousIdle);
    this.spontaneous = false;
    this.compactSamples.clear();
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
    this.streamId = undefined;
    this.answerText = this.reason = '';
    this.held = this.holdWarning = false;
    this.meter = new AgyUsage({ sessionId: this.spec.account.accountId + ':' + this.id, model: this.current });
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
    const prompt = await blocks(this.spec, [m]).catch(e => { throw notSent(e); });
    if (!t || t !== this.turn || this.compacting || this.cancelled || this.failed) throw notSent(fault('CONFLICT', '没有可插话的回合'));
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
    if (this.rpc && this.native) {
      const fallback = agyLogFallback(this.rpc);
      if (fallback) {
        this.failed ??= agyFallbackError(fallback).error;
      } else if (!this.failed && !this.cancelled && !this.compacting && !this.answerText.trim() && !this.sideEffect &&
          this.reason === 'end_turn') {
        const unknown = agyLogUnknown(this.rpc);
        if (unknown) this.failed ??= agyUnknownComponentError(unknown).error;
      }
    }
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
    if (this.sessionSpec.launch.retryReopen && this.retries === 1) {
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
    this.confirmDrop();
    if (this.cancelled) this.tasks?.stopAll();
    if (this.hostCompact) {
      const hc = this.hostCompact;
      if (hc.rotating) return;
      const summary = this.answerText.trim();
      if (this.failed || this.cancelled || this.reason !== 'end_turn' || !summary) {
        this.hostCompact = undefined;
        this.finish(this.reason);
        this.spontaneous = false;
        this.recycle();
        return;
      }
      hc.rotating = true;
      const turn = this.turn;
      void this.rotateAfterSummary(summary).then(() => {
        if (this.turn !== turn) return;
        this.hostCompact = undefined;
        this.failed = undefined;
        this.cancelled = false;
        this.answerText = '';
        this.lastWindow = null;
        this.contextUpdate(null, null);
        this.finish(this.reason || 'end_turn');
        this.spontaneous = false;
        this.recycle();
      }, (e) => {
        if (this.turn !== turn) return;
        this.hostCompact = undefined;
        this.failed = toEngineError(e);
        this.finish(this.reason || 'end_turn');
        this.spontaneous = false;
        this.recycle();
      });
      return;
    }
    clearTimeout(this.spontaneousIdle);
    this.spontaneousIdle = undefined;
    if (this.held) {
      const synthetic = !!this.failed || this.cancelled;
      this.frame({ type: 'textDelta', text: this.answerText, synthetic, itemId: synthetic ? undefined : this.outputStream() });
    }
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

  private async rotateAfterSummary(summary: string) {
    const oldRpc = this.rpc;
    const oldId = this.id;
    const oldUnregister = this.unregister;
    const oldWatcher = this.watcher;
    await ensureAgentFile(this.spec.account.home, this.agent);
    const rpc = await spawnAgy(this.ctx, this.opts.cli, this.spec.account, this.spec, this.bridge.hookUrl,
      this.agent.name, this.opts.autoCompactThreshold);
    const guard = this.guard(rpc);
    let swapped = false;
    try {
      const info = await fallbackRace(
        initialize(rpc, this.spec.cwd, { ...this.spec, native: undefined }, this.bridge),
        guard.promise,
      );
      const logError = guard.error ?? agyLogFault(rpc);
      if (logError) throw logError;
      const newId = typeof info.sessionId === 'string' ? info.sessionId : '';
      if (!newId) throw fault('ENGINE_UNAVAILABLE', 'Agy 新会话未返回会话标识');
      if (oldWatcher) oldWatcher();
      if (oldRpc) {
        oldRpc.listeners.delete(oldId);
        await oldRpc.call('session/close', { sessionId: oldId }, 2000).catch(() => {});
        await oldRpc.stop().catch(() => {});
        await cleanupAgyLog(oldRpc);
      }
      this.unregister = undefined;
      if (oldUnregister) await oldUnregister().catch(() => {});
      this.rpc = rpc;
      this.spec.native = undefined;
      this.applyInfo(info);
      this.pendingSummary = summary;
      this.bind(newId);
      this.unregister = await register(this.spec.account.home, newId, this.bridge.hookUrl, this.spec.sessionId);
      await this.track(newId);
      rpc.listeners.set(newId, this);
      this.watcher = guard.cleanup;
      this.live = rpc;
      const lateError = guard.error ?? agyLogFault(rpc);
      if (lateError) throw lateError;
      swapped = true;
      await this.sync(true);
    } catch (e) {
      if (!swapped) {
        guard.cleanup();
        if (this.live === rpc) this.live = undefined;
        await rpc.stop().catch(() => {});
        await cleanupAgyLog(rpc);
        throw guard.error ?? e;
      }
      throw guard.error ?? e;
    }
  }

  private points(raw: Json, target = this.currentUsage) {
    const meter = target?.meter ?? this.meter;
    const turnId = target?.turnId ?? this.turn?.turnId;
    const scope = target?.scope ?? (this.compacting ? 'compaction' : 'main');
    for (const p of meter.push(raw)) {
      // 工具归属不进用量事件，精确点不用因此重发。
      if (raw.sessionUpdate === 'tool_call' && !p.estimated) continue;
      const total = raw.type === 'prompt_response' ? raw.usage : turnUsageOf(raw);
      this.usage({ requestId: p.id, ...(turnId ? { turnId } : {}),
        input: total && total.inputTokens == null ? null : p.input, output: total?.outputTokens != null ? p.output ?? null : null,
        cacheRead: total && total.cachedReadTokens == null ? null : p.read, cacheWrite: total?.cachedWriteTokens != null ? p.create : null,
        reasoning: total?.thoughtTokens != null ? meter.reasoningOf(p.id) : null, estimated: p.estimated,
        ...(!p.estimated && { final: true }) }, scope);
    }
  }

  // ACP 的 chunk 没有可靠的并发 prompt 归属。只给本轮初始批次建立一次流边界，
  // 绝不能从可追加的 ids、RPC 返回或工具结束推断插话已生效。
  private outputStream() {
    if (this.streamId) return this.streamId;
    if (!this.turn || this.compacting || this.failed || this.cancelled || this.spontaneous) return;
    this.streamId = crypto.randomUUID();
    this.emit({ kind: 'input.entered', data: { messageIds: this.turn.messages.map(m => m.messageId) } });
    this.emit({ kind: 'assistant.started', data: { assistantId: this.streamId } });
    return this.streamId;
  }

  update(method: string, p: Json) {
    if (method !== 'session/update' || p.sessionId !== this.id) return;
    const u = p.update;
    if (u.sessionUpdate === 'current_mode_update') return;
    // 回放仍交给账本，不能刷新上下文或重新触发压缩。
    const replay = u.sessionUpdate === 'usage_update' && this.observeUsage(u);
    if (!this.turn && !this.beginSpontaneous(u)) {
      if (u.sessionUpdate === 'usage_update' && this.lastUsageId) {
        const state = this.usageStates.get(this.lastUsageId);
        if (state) {
          this.points(u, state);
          if (!replay && !this.drop) {
            const win = this.resolveWindow(u.size || state.meter.measuredWindow());
            this.contextUpdate(u.used || this.contextValue?.usedTokens || null, win.tokens, win.source);
          }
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
        if (this.hostCompact) {
          if (!text || this.hostCompact.rotating || this.cancelled || this.failed) break;
          this.answerText += text;
          this.hostCompact.progressBytes += Buffer.byteLength(text);
          if (text.trim()) this.compactProgress(this.hostCompact.progressBytes);
          break;
        }
        const check = !this.answerText || this.held;
        this.answerText += text;
        // 本地额度、停用和上游错误也通过正文通道分片到达；只检查尚未排除的前缀。
        if (check && !this.holdWarning) {
          const prefix = this.answerText.slice(0, 128).trimStart().toLowerCase();
          this.holdWarning = prefix.startsWith('⚠');
          this.held = this.holdWarning || agyModelNotReadyPrefix(prefix) ||
            ['individual quota reached', 'third-party quota reached', 'this service has been disabled in this account']
              .some(value => value.startsWith(prefix) || prefix.startsWith(value));
        }
        if (!this.held) this.frame({ type: 'textDelta', text: check ? this.answerText : text, itemId: this.outputStream() });
        break;
      }
      case 'agent_thought_chunk':
        this.sideEffect = true;
        if (text) this.frame({ type: 'thinkingDelta', text, itemId: this.outputStream() });
        break;
      case 'usage_update': if (!replay && !this.drop) {
        const win = this.resolveWindow(u.size || this.meter.measuredWindow());
        this.contextUpdate(u.used || this.contextValue?.usedTokens || null, win.tokens, win.source);
      } break;
      case 'tool_call':
      case 'tool_call_update': {
        const id = u.toolCallId;
        if (!id || this.completed.has(id)) return;
        this.sideEffect = true;
        let input = u.rawInput ?? u.args ?? {};
        if (typeof input === 'string') {
          try { input = JSON.parse(input); } catch { input = { value: input }; }
        }
        const command = (u.name ?? '') === 'run_command';
        if (command) this.tasks?.started(id, input);
        if (!this.activeTools.has(id)) {
          const synthetic = u.sessionUpdate !== 'tool_call' || ['completed', 'failed', 'cancelled'].includes(u.status) ||
            !(u.name || u.title || u.kind);
          this.frame({ type: 'toolStart', id, name: u.name || u.title || u.kind || 'tool', input,
            synthetic, itemId: synthetic ? undefined : this.outputStream() });
        }
        if (['completed', 'failed', 'cancelled'].includes(u.status)) {
          this.completed.add(id);
          const content: Json[] = Array.isArray(u.content) ? u.content : [];
          const parts = content.map(c => c.content?.text ?? c.text).filter(Boolean);
          const raw = parts?.join('\n') || (u.rawOutput?.output ?? u.rawOutput ?? '');
          void this.tasks?.ended(id, this.cancelled || /^Command was terminated by signal or canceled\./.test(raw) || u.status === 'cancelled'
            ? 'stopped' : u.status === 'completed' && !u.rawOutput?.exit_code ? 'done' : 'failed');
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

  private resetObservation() {
    this.lastUsageUsed = null;
    this.priorUsageUsed = this.usageWindow = undefined;
    this.drop = undefined;
    this.compactSamples.clear();
  }

  /**
   * agy 自带自动压缩没有独立通知；同一原生会话内 used 回落到上次一半及以下即视为压缩完成。
   * 新版会为摘要请求单独报一帧用量，可能也很小：带累计用量的帧先记下，由下一次请求的占用确认，
   * 占用恢复就说明那只是一次小请求，不报压缩。返回 true 表示该帧只进账本。
   */
  private observeUsage(u: Json): boolean {
    const used = u.used;
    if ((u.size != null || this.compactSamples.size) && (!Number.isSafeInteger(u.size) || u.size <= 0)) return true;
    if (u.size && this.usageWindow && u.size !== this.usageWindow) this.resetObservation();
    if (u.size) this.usageWindow = u.size;
    if (used === 0 || used == null) return this.compactSamples.size > 0;
    if (!Number.isSafeInteger(used) || used < 0 || this.compactSamples.has(used)) return true;
    const size = this.usageWindow ?? null;
    if (this.drop) {
      const { before, used: summary } = this.drop;
      this.drop = undefined;
      this.lastUsageUsed = used;
      if (used * 2 <= before) this.compacted(before, used, summary);
      else this.priorUsageUsed = before;
      return false;
    }
    const previous = this.lastUsageUsed;
    this.lastUsageUsed = used;
    if (previous === null || used * 2 > previous) {
      this.priorUsageUsed = previous ?? undefined;
      return false;
    }
    if (turnUsageOf(u)) this.drop = { before: previous, used, size };
    else this.compacted(previous, used);
    return false;
  }

  private compacted(beforeTokens: number, afterTokens: number, summary?: number) {
    // 原生压缩无开始帧，只记相邻的高位基线、峰值和待确认摘要，不封锁其他新请求。
    const prior = this.priorUsageUsed;
    this.priorUsageUsed = undefined;
    if (prior && prior >= afterTokens * 2) this.compactSamples.add(prior);
    this.compactSamples.add(beforeTokens);
    if (summary && summary !== afterTokens) this.compactSamples.add(summary);
    if (this.compactSamples.size > 24) this.compactSamples = new Set([...this.compactSamples].slice(-24));
    this.emit({ kind: 'compaction', data: { phase: 'done', trigger: 'auto', beforeTokens, afterTokens } });
  }

  private resolveWindow(measured: number | null | undefined): ContextWindowResult {
    const next = resolveContextWindow({ measured, model: this.model });
    this.lastWindow = preferContextWindow(this.lastWindow, next);
    return this.lastWindow;
  }

  /** 回合结束时没有等到下一次请求：最后一次就是压缩后的请求 */
  private confirmDrop() {
    if (!this.drop) return;
    const { before, used, size } = this.drop;
    this.drop = undefined;
    this.compacted(before, used);
    const win = this.resolveWindow(size);
    this.contextUpdate(used, win.tokens, win.source);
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
    this.compactSamples.clear();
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

  processInfo(): EngineProcessInfo | null {
    // 每个 AgySession 独占一个 CLI 进程（pools 仅作并发限流）；rotateAfterSummary 更换 this.rpc 后自动上报新 PID。
    const pid = this.rpc?.proc.pid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0
      ? { pid, activeSessions: 1, exclusive: true }
      : null;
  }

  protected async release() {
    clearTimeout(this.retry);
    clearTimeout(this.idle);
    clearTimeout(this.spontaneousIdle);
    this.tasks?.close();
    this.watcher?.();
    this.watcher = undefined;
    this.live = undefined;
    try {
      if (this.rpc) {
        if (this.native) {
          this.rpc.listeners.delete(this.id);
          if (!this.rpc.closed) await this.call('close', {}, 3000).catch(() => {});
        }
        await this.rpc.stop();
        await cleanupAgyLog(this.rpc);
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
  let modelTicket = 0;
  const latestModelTicket = new Map<string, number>();

  async function probe<T>(a: DriverAccount, fn: (rpc: Rpc, info: Json) => Promise<T>, signal?: AbortSignal) {
    const rpc = await spawnAgy(ctx, opts.cli, a, undefined, undefined, undefined, opts.autoCompactThreshold);
    probes.set(rpc, a.accountId);
    const abort = () => { void rpc.stop().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      const info = await initialize(rpc, ctx.workDir);
      try { return await fn(rpc, info); }
      finally {
        if (info.sessionId && !rpc.closed) await rpc.call('session/close', { sessionId: info.sessionId }, 2000).catch(() => {});
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      await rpc.stop();
      await cleanupAgyLog(rpc);
      probes.delete(rpc);
    }
  }

  async function release(id?: string) {
    for (const group of pools.values()) if (!id || group.accountId === id) group.slots.cancel();
    await Promise.all([
      ...[...live].filter(([, a]) => !id || a === id).map(([s]) => s.close()),
      ...[...probes].filter(([, a]) => !id || a === id).map(([p]) => p.stop()),
    ]);
    if (id) { latestModelTicket.set(id, ++modelTicket); models.delete(id); }
    else { modelTicket++; latestModelTicket.clear(); models.clear(); }
  }

  async function readQuota(a: DriverAccount, { signal }: { signal?: AbortSignal } = {}) {
    signal?.throwIfAborted();
    for (const [s, id] of live) {
      if (a.accountId !== id || !s.rpc || s.rpc.closed) continue;
      const result = await quota(ctx, a, s.rpc, signal);
      if (result) return result;
      break;
    }
    signal?.throwIfAborted();
    return probe(a, rpc => quota(ctx, a, rpc, signal), signal);
  }

  return {
    async probe() {
      try { return { available: true, cliVersion: (await locate(ctx, 'agy', opts.cli)).version }; }
      catch { return { available: false, reason: '未安装 Antigravity CLI' }; }
    },
    async models(a, o) {
      const hit = !o?.fresh ? models.get(a.accountId) : undefined;
      if (hit && Date.now() - hit.at < 60000) return hit.value;
      const ticket = ++modelTicket;
      latestModelTicket.set(a.accountId, ticket);
      const value = probe(a, async (_, info) => catalog(info));
      const entry = { at: Date.now(), value };
      models.set(a.accountId, entry);
      try {
        const ready = await value;
        if (latestModelTicket.get(a.accountId) === ticket) {
          models.set(a.accountId, { at: Date.now(), value });
        } else if (models.get(a.accountId) === entry) {
          models.delete(a.accountId);
        }
        return ready;
      } catch (e) {
        if (models.get(a.accountId) === entry) models.delete(a.accountId);
        throw e;
      }
    },
    quota: readQuota,
    async inventory(_a, { resources }) {
      validate('agy', resources);
      return inventory(ctx, 'agy', resources);
    },
    async start(spec, emit) {
      const sessionSpec = spec.spec;
      validate('agy', spec.resources, sessionSpec.persistence === 'ephemeral');
      const accountId = spec.account.accountId;
      const key = JSON.stringify([accountId, path.resolve(spec.cwd)]);
      const writer = (id: string) => accountId + ':' + id;
      if (spec.native && writers.has(writer(spec.native.id))) throw fault('CONFLICT', 'Agy 会话已有写入者');
      if (spec.native) writers.add(writer(spec.native.id));
      const group = pools.get(key) ?? { accountId, slots: new Slots(12) };
      let give: (() => void) | undefined;
      if (sessionSpec.launch.pool === 'task') {
        pools.set(key, group);
        try { give = await group.slots.take(); }
        catch (e) { if (spec.native) writers.delete(writer(spec.native.id)); throw e; }
      }
      const onNative = (oldId: string | undefined, newId: string | undefined) => {
        if (oldId) writers.delete(writer(oldId));
        if (newId) writers.add(writer(newId));
      };
      const session = new AgySession(ctx, { ...spec }, emit, opts, () => {
        live.delete(session);
        for (const id of [spec.native?.id, session.native?.id]) if (id) writers.delete(writer(id));
        give?.();
        if (give && group.slots.empty) pools.delete(key);
      }, onNative);
      live.set(session, accountId);
      try {
        await session.open();
        writers.add(writer(session.native!.id));
        return session;
      } catch (e) { return await session.failStart(e); }
    },
    release, dispose: () => release(),
  };
}
