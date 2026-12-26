import { randomUUID } from 'node:crypto';
import type { ConfigField, ConfigFieldResult, ContextWindowSource, EngineContextUsage, EngineError, EngineReply, EngineUsage } from '@cosyee/shared';
import { EngineFault, fault, toEngineError, type DriverCompactOptions, type DriverContext, type DriverInventory, type DriverMessage, type DriverPatch,
  type DriverSession, type DriverStart, type NativeSessionRef } from '../../../contract.js';
import type { SessionSpec } from '../../../spec.js';
import { CcShaper, type EngineEvent } from './frames.js';
import { effectivePolicy } from '../../../resources/tools.js';
import { Bridge, codexNativeHidden, nativeTools, validate, type Emit, type Family } from './resources.js';
import type { Json, Listener } from './rpc.js';

export type Settings = Partial<Record<ConfigField, ConfigFieldResult>>;
export type Prompt = { turnId: string; messages: DriverMessage[] };
export type Limits = Partial<Record<'first' | 'idle' | 'tool' | 'compact' | 'cancel', number>>;

export abstract class Session implements DriverSession, Listener {
  native: NativeSessionRef | null = null;
  protected readonly sessionSpec: SessionSpec;
  protected readonly bridge: Bridge;
  protected model: string;
  protected effort?: string | null;
  protected turn?: Prompt;
  protected cancelled = false;
  protected compacting = false;
  protected failed?: EngineError;
  protected contextValue: EngineContextUsage | null = null;
  protected activeTools = new Set<string>();
  protected closing = false;
  private closed?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private idTimer?: NodeJS.Timeout;
  private resolveTurn?: () => void;
  private done = Promise.resolve();
  private before?: number | null;
  private frames: CcShaper;
  private answer = '';
  protected started = false;
  private crash?: EngineError;

  constructor(protected type: Family, protected ctx: DriverContext, protected spec: DriverStart,
    protected emit: Emit, protected limits: Limits = {}) {
    this.sessionSpec = spec.spec;
    this.model = spec.model ?? '';
    this.effort = spec.effort;
    this.bridge = new Bridge(type, ctx, spec, emit);
    this.bridge.mode = on => this.plan(on);
    this.frames = new CcShaper({ source: type, model: this.model, sessionId: spec.sessionId, cwd: spec.cwd });
  }

  /** 当前手动压缩的操作编号，原样带回给运行时 */
  protected operation: Pick<DriverCompactOptions, 'operationId'> = {};
  /** 引擎自身的自动压缩线 */
  protected compactAt?: number;

  abstract prompt(t: Prompt): Promise<void>;
  abstract steer(m: DriverMessage): Promise<void>;
  abstract update(method: string, params: Json): void;
  abstract request(method: string, p: Json): Promise<Json>;
  abstract compact(o: DriverCompactOptions): Promise<void>;
  protected abstract cancel(): void;
  protected abstract release(force: boolean): Promise<void>;

  async plan(on: boolean) {
    this.bridge.readOnly = on;
    const mode = on ? 'plan' : 'auto';
    this.frame({ type: 'mode', mode });
    this.emit({ kind: 'settings', data: { permissionMode: mode } });
  }

  async context() { return this.contextValue; }
  async inventory(): Promise<DriverInventory> {
    const { tools, mcp } = this.bridge.inventory();
    const policy = effectivePolicy(this.spec.resources.tools, !this.sessionSpec.policy.interactive);
    const native = nativeTools(this.type, this.model).map(t => {
      if (this.type !== 'codex') return t;
      // apply_patch 没有启动隐藏开关，只有按配置确认隐藏的工具才能标 visible:false。
      return { ...t, visible: t.category !== 'agent' && !codexNativeHidden(policy, t.id) };
    });
    return { tools: [...native, ...tools], mcp };
  }

  reply(id: string, reply: EngineReply) { return this.bridge.reply(id, reply); }

  async configure(p: DriverPatch): Promise<Settings> {
    const fields: Settings = {};
    if (p.resources) {
      try {
        validate(this.type, p.resources, this.sessionSpec.persistence === 'ephemeral');
        this.bridge.update(p.resources);
        // 放开只读后按会话属性决定是否需要重启生效新工具。
        const restart = Boolean(this.sessionSpec.launch.restartOnNewTools) && this.bridge.hasNewBootTools();
        fields.tools = { effective: 'next-start', enforced: !restart };
        fields.skills = fields.mcp = { effective: 'next-start' };
      } catch (e) {
        fields.tools = fields.skills = fields.mcp = { effective: 'now', error: toEngineError(e) };
      }
    }
    if (p.systemPrompt !== undefined) fields.systemPrompt = { effective: 'next-start' };
    if (p.model) fields.model = { effective: 'next-turn', actual: this.spec.model = p.model };
    if (p.effort !== undefined) {
      this.spec.effort = p.effort;
      fields.effort = { effective: 'next-turn', actual: p.effort ?? undefined };
    }
    return fields;
  }

  protected bind(id: string) {
    if (!id || (this.spec.native && id !== this.spec.native.id)) throw fault('SESSION_NOT_FOUND', '原生会话标识不匹配');
    this.native = { kind: this.type === 'codex' ? 'thread' : 'session', id };
    this.emit({ kind: 'native', data: this.native });
    this.emit({ kind: 'settings', data: { model: this.model, effort: this.effort } });
  }

  protected checkIdle() {
    if (this.closing) throw fault('SESSION_CLOSED', '会话已关闭');
    if (this.turn) throw fault('CONFLICT', '会话正在运行');
  }

  protected async reminders() {
    const value = await this.ctx.host.call('takeReminders', {}, { sessionId: this.spec.sessionId })
      .catch(e => { if (e?.code !== 'UNSUPPORTED') throw e; });
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string' && !!s) : [];
  }

  protected begin(prompt?: Prompt, spontaneous = false) {
    this.checkIdle();
    this.turn = prompt ?? { turnId: randomUUID(), messages: [] };
    this.done = new Promise(resolve => { this.resolveTurn = resolve; });
    this.compacting = !prompt && !spontaneous;
    this.failed = undefined;
    this.answer = '';
    this.cancelled = this.started = false;
    this.bridge.turnId = this.turn.turnId;
    if (this.compacting) {
      this.before = this.contextValue?.usedTokens;
      this.start();
      this.emit({ kind: 'compaction', ...this.operation, data: { phase: 'running', trigger: 'manual', beforeTokens: this.before } });
      this.frame({ type: 'compactStart', trigger: 'manual' });
    }
    this.watch('first');
  }

  protected start(anchor?: string) {
    if (!this.turn || this.started) return;
    this.started = true;
    this.emit({ kind: 'turn.start', data: {
      turnId: this.turn.turnId, messageIds: this.turn.messages.map(m => m.messageId),
      startedBy: this.turn.messages.length ? 'message' : 'engine', startedAt: Date.now(), anchor,
    } });
    this.frame({ type: 'turnStart', model: this.model, tools: this.bridge.inventory().tools.map(t => t.id),
      skills: this.spec.resources.skills.filter(s => s.mode === 'on').map(s => s.name) });
  }

  protected frame(e: EngineEvent) {
    if (e.type === 'textDelta') this.answer += e.text;
    if (e.type === 'toolStart') {
      this.activeTools.add(e.id);
      this.emit({ kind: 'phase', data: { phase: e.name, toolUseId: e.id } });
    }
    if (e.type === 'toolEnd') {
      this.activeTools.delete(e.id);
      this.answer = '';
      if (!this.activeTools.size) this.emit({ kind: 'phase', data: { phase: null } });
    }
    for (const data of this.frames.push(e)) this.emit({ kind: 'message', data });
  }

  protected usage(point: Omit<EngineUsage, 'scope' | 'at' | 'model'>, scope: EngineUsage['scope'] = this.compacting ? 'compaction' : 'main') {
    this.emit({ kind: 'usage', data: { ...point, turnId: point.turnId ?? this.turn?.turnId, scope,
      model: this.model, at: Date.now() } });
  }

  protected contextUpdate(used: number | null, size: number | null, windowSource?: ContextWindowSource) {
    this.contextValue = { usedTokens: used, windowTokens: size, percent: used != null && size ? used * 100 / size : null,
      estimated: false, asOf: Date.now(), ...(this.compactAt !== undefined && { compactAt: this.compactAt }),
      ...(windowSource && windowSource !== 'unknown' && { windowSource }) };
    this.emit({ kind: 'context', data: this.contextValue });
  }

  protected watch(phase: keyof Limits = this.activeTools.size ? 'tool' : 'idle') {
    if (!this.turn || (this.compacting && phase !== 'first' && phase !== 'cancel') ||
        ((this.cancelled || this.failed?.code === 'TIMEOUT') && phase !== 'cancel')) return;
    if (this.compacting && phase === 'first') phase = 'compact';
    clearTimeout(this.timer);
    clearTimeout(this.idTimer);
    const delay = this.limits[phase] ?? { first: 120000, idle: 600000, tool: 1800000, cancel: 5000, compact: 600000 }[phase];
    this.timer = setTimeout(() => this.onWatchTimeout(phase), delay);
  }

  private onWatchTimeout(phase: keyof Limits) {
    this.failed ??= fault('TIMEOUT', '引擎响应超时', { retryable: true }).error;
    if (phase === 'cancel' || (phase === 'compact' && this.cancelled && this.waitForId())) {
      this.finish();
      void this.closeInBackground('取消超时');
    } else {
      this.bridge.cancel();
      this.watch('cancel');
      this.cancel();
    }
  }

  // prompt 在收到 CLI 的交付确认之前失败，运行时仍持有消息。
  protected rejected() {
    clearTimeout(this.timer);
    clearTimeout(this.idTimer);
    this.turn = this.bridge.turnId = undefined;
    this.resolveTurn?.();
  }

  protected finish(reason?: string, error?: unknown) {
    if (!this.turn) return;
    clearTimeout(this.timer);
    this.start();
    this.bridge.cancel('cancelled');
    for (const id of this.activeTools) this.frame({ type: 'toolEnd', id, output: 'Incomplete', isError: true });
    const failure = this.failed ?? (error ? toEngineError(error) : undefined);
    const outcome = this.cancelled ? 'interrupted' : failure ? 'error' : 'ok';
    if (this.compacting) {
      if (outcome === 'ok') this.frame({ type: 'compactEnd' });
      this.emit({ kind: 'compaction', ...this.operation, data: { phase: outcome === 'ok' ? 'done' : 'failed', trigger: 'manual',
        beforeTokens: this.before, afterTokens: this.contextValue?.usedTokens, error: failure } });
      this.operation = {};
    }
    this.frame({ type: 'turnEnd', stopReason: this.cancelled ? 'aborted' : failure ? 'error' : 'stop', error: this.cancelled ? undefined : failure?.message });
    const data = { text: this.answer, rawReason: reason, compacted: this.compacting && outcome === 'ok' };
    this.rejected();
    this.emit({ kind: 'turn.end', data: { ...data, outcome, error: this.cancelled ? undefined : failure } });
  }

  async interrupt() {
    if (!this.turn || this.cancelled) return;
    this.cancelled = true;
    this.bridge.cancel();
    // 未拿到原生轮号时保留压缩的原定时器，最多再等 5 秒。拿到轮号才另计中断时限。
    if (this.waitForId()) this.idTimer = setTimeout(() => this.onWatchTimeout('cancel'), 5000);
    else this.watch('cancel');
    this.cancel();
  }

  protected waitForId() { return false; }

  gone(error: EngineFault, wasReported?: (reason: unknown) => boolean) {
    this.crash = error.error;
    this.finish('crashed', error);
    void this.closeInBackground('断连', wasReported);
  }

  private async closeInBackground(phase: '断连' | '取消超时', wasReported?: (reason: unknown) => boolean) {
    // 显式关闭由调用方接收错误。先标记关闭，避免同步抛错后日志回调重入。
    if (this.closing) return;
    this.closing = true;
    try { await this.close(); }
    catch (error) {
      try {
        if (!wasReported?.(error)) await this.ctx.log('error', '引擎会话关闭失败（' + phase + '）');
      } catch { /* 日志通道失败不能再产生无人接收的拒绝。 */ }
    }
  }

  private unstarted = false;
  close(o?: { drain?: boolean }) {
    return this.closed ??= this.shutdown(o?.drain);
  }

  /**
   * 启动没成功时收尾并抛出原因。不报退出事件，否则运行时先收到退出，真正的原因会被盖住。
   * 消息此时还没送达，换号失败也会走到这里，都不该过一会儿自动继续，所以去掉可重试标记。
   */
  async failStart(cause: unknown): Promise<never> {
    this.unstarted = true;
    await this.close();
    throw cause instanceof EngineFault && cause.error.retryable ? new EngineFault({ ...cause.error, retryable: false }) : cause;
  }

  private async shutdown(drain = false) {
    this.closing = true;
    if (this.turn && !drain) await this.interrupt();
    await this.done;
    try { await this.release(!!this.failed || !!this.crash); }
    finally {
      await this.bridge.close();
      if (!this.unstarted) this.emit({ kind: 'exit', data: { reason: this.crash ? 'crashed' : 'closed', error: this.crash } });
    }
  }
}
