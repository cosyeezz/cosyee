import { randomUUID } from 'node:crypto';
import {
  applyEngineEvent, createEngineSessionState, type ConfigureSession, type EngineError, type EngineEvent,
  type EngineMessage, type EngineQueueItem, type EngineUsage, type PromptReply, type QueueItem,
  type RunStatus, type SessionConfig,
} from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runner.js';
import { toPendingPrompt } from '../../claude/promptStore.js';
import { EngineFault, fault, type EngineSession } from '../contract.js';
import { SessionCards } from '../consumers/cards.js';
import { Session } from '../runtime/session.js';
import { claudeCaps, type MainEngine } from '../types.js';
import { CodexProjection } from './projection.js';

type Json = Record<string, unknown>;
function signal() {
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export interface V2MainOptions {
  engine: 'claude' | 'codex' | 'pi';
  init: RunnerInit;
  accountId: string;
  open(): Promise<EngineSession>;
  release?(): void | Promise<void>;
  control?(subtype: string, extra: Json, timeoutMs?: number): Promise<Json>;
  nativeId(sessionId: string): string | undefined;
  onDelivery?(messageId: string): void;
  onMainUsage?(usage: EngineUsage, effort?: string): void;
  onSendFailed?(messageId: string, error: unknown): void;
  onContext?(usage: NonNullable<ReturnType<EngineSession['state']>['context']>): void;
  onCompaction?(progress: NonNullable<ReturnType<EngineSession['state']>['compaction']>): void;
}
export interface V2MainEngine extends MainEngine {
  intent: SessionCards['intent'];
  compactChoice: SessionCards['compact'];
  cancelIntent(id: string): boolean;
  resumeQueue(allowed: () => boolean): Promise<void>;
  resumeInterrupted(turnId: string, text: string, allowed: () => boolean): Promise<void>;
  holdCompact(message: EngineMessage, replaceId?: string): Promise<void>;
  releaseCompact(exceptId?: string): Promise<void>;
  whenClosed(): Promise<void>;
}

function queueItem(item: EngineQueueItem): QueueItem {
  const text = typeof item.meta?.displayText === 'string' ? item.meta.displayText : item.content.map(part =>
    part.type === 'text' ? part.text : part.path ? `@"${part.path}"` : '[图片]').join('');
  return { id: item.messageId, text, mode: item.mode === 'steer' ? 'next' : 'later', at: item.at, held: item.heldReason };
}

export function createV2MainEngine(options: V2MainOptions): V2MainEngine {
  const { init, engine, accountId } = options;
  const { hooks, sessionId, cwd, promptStore } = init;
  const abort = new AbortController();
  const closed = signal();
  let consumed = -1;
  let barrier: { seq: number; done: () => void } | undefined;
  let session: EngineSession | undefined;
  let opening: Promise<EngineSession> | undefined;
  let reader: Promise<void> | undefined;
  let projection: CodexProjection | undefined;
  let cards: SessionCards | undefined;
  let state = createEngineSessionState();
  let status: RunStatus = 'idle';
  let config = { ...init.config };
  let applied: SessionConfig | undefined;
  let closing = false, exited = false, draining = false, holding = false, dirty = false;
  let started = false, cancelled = 0, pending = 0, compactedAt = 0, liveChangedAt = 0;
  let liveDisabled: string[] = [];
  let turn: unknown[] = [];
  let initFrame: Json | null = null;
  let chain = Promise.resolve();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let lastError: string | undefined;
  let startupError: unknown;
  const saved = promptStore?.read(sessionId);
  let notes = saved?.notes ?? [];
  const replying = new Set<string>();
  const restored = (saved?.prompts ?? []).flatMap(p => {
    const prompt = toPendingPrompt(p, { stale: true });
    return prompt ? [prompt] : [];
  });
  let legacy = restored;
  const list = () => [...(cards?.list() ?? []), ...legacy];
  const queue = () => state.queue.map(queueItem);
  const active = () => state.background.filter(t => t.state === 'running');
  const waiting = () => ({ delegates: init.delegateJobs?.list().filter(j => j.background &&
    (j.state === 'running' || j.state === 'resuming')).length ?? 0,
    awaited: active().filter(t => t.awaited).length, queued: state.queue.filter(q => !q.heldReason).length });
  const canReset = () => !!session && !pending && !closing && status === 'idle' && !state.turn && !state.queue.length
    && !list().length && !active().length && !waiting().delegates && state.compaction?.phase !== 'running';
  function arm() {
    clearTimeout(idle);
    if (!canReset()) return;
    const ms = init.probe ? init.timings?.probeIdleMs ?? 60000 : init.timings?.idleMs ?? 1800000;
    idle = setTimeout(() => { if (canReset()) shutdown(); }, ms);
    idle.unref();
  }
  function change(next: RunStatus, error?: string) {
    if (exited || status === next && lastError === error) return;
    status = next;
    lastError = error;
    hooks.onStatus(next, error);
    arm();
  }
  function report(action: string, error: unknown) {
    const reason = error instanceof EngineFault ? `[${error.code}] ${error.message}` : '[INTERNAL] 本机执行失败';
    change(status, `${action}：${reason}`);
  }
  function stop(error: EngineError) {
    const limited = error.code === 'QUOTA_EXCEEDED' || error.code === 'RATE_LIMITED';
    hooks.onStopped?.({ kind: limited ? 'rate_limit' : error.code === 'CANCELLED' ? 'interrupted'
      : error.retryable && error.code !== 'TRANSPORT_LOST' ? 'transient' : 'fatal',
      reason: `[${error.code}] ${error.message}`, resetsAt: error.retryAt && Math.ceil(error.retryAt / 1000) });
  }
  function frame(data: unknown) {
    const msg = data as Json | null;
    if (msg?.type === 'system' && msg.subtype === 'init') initFrame = msg;
    if (msg?.type === 'system' && msg.subtype === 'compact_boundary') {
      compactedAt = Date.now();
      init.compression?.boundary();
    }
    if (msg?.type === 'assistant' && !msg.parent_tool_use_id) {
      const usage = (msg.message as Json)?.usage;
      if (usage && typeof usage === 'object') init.compression?.assistant(usage as Json);
    }
    if (msg?.type === 'cosyee_user' && typeof msg.id === 'string') {
      options.onDelivery?.(msg.id);
      const meta = msg.meta as Json | undefined;
      if (typeof meta?.legacyReply === 'string' && legacy.some(p => p.id === meta.legacyReply)) {
        legacy = legacy.filter(p => p.id !== meta.legacyReply);
        syncCards();
      }
      if (msg.source === 'system') return;
      if (typeof meta?.displayText === 'string') data = { ...msg, text: meta.displayText };
    }
    if (turn.length < 100000) turn.push(data);
    hooks.onEvent(data);
  }
  function syncCards() {
    const requests = state.requests;
    legacy = legacy.filter(p => !requests.some(r => r.requestId === p.id));
    cards?.sync(requests);
    if (!promptStore) return;
    const saved = promptStore.read(sessionId);
    promptStore.write(sessionId, { ...saved, prompts: [
      ...saved.prompts.filter(p => legacy.some(l => l.id === p.id)),
      ...requests.map(r => ({ id: r.requestId, kind: r.kind, toolUseId: r.toolUseId, createdAt: r.at,
        input: r.kind === 'question' ? { questions: r.questions } : { plan: r.plan, planFilePath: r.planFilePath } })),
    ] });
  }
  function receive(event: EngineEvent) {
    if (exited || event.sessionId !== sessionId) return;
    const prior = state;
    if (event.kind === 'turn.end' && prior.turn?.turnId !== event.turnId) return;
    if (event.kind === 'message' && event.turnId && event.turnId !== prior.turn?.turnId) return;
    state = applyEngineEvent(state, event);
    switch (event.kind) {
      case 'snapshot':
        turn = event.data.turnMessages.slice(-100000).filter(data => {
          const msg = data as Json | null;
          return msg?.type !== 'cosyee_user' || msg.source !== 'system';
        });
        syncCards();
        hooks.onQueue?.(queue());
        if (event.data.truncated) report('回放', fault('CONFLICT', '回合过长，请刷新历史'));
        break;
      case 'message': frame(event.data); return;
      case 'usage':
        if (engine !== 'claude') {
          try { options.onMainUsage?.(event.data, state.settings.effort ?? undefined); }
          catch { /* 账号查询或记账失败不能中断会话。 */ }
        }
        return;
      case 'turn.start': turn = []; break;
      case 'turn.end': {
        const events = turn;
        turn = [];
        const ok = event.data.outcome === 'ok';
        if (ok) hooks.onTurnOk?.();
        else if (event.data.outcome === 'error') stop(event.data.error ?? fault('INTERNAL', '引擎回合异常结束').error);
        hooks.onTurnEnd({ ok, interrupted: event.data.outcome === 'interrupted', turnEvents: events,
          compactedInTurn: !!event.data.compacted, compactRequestedInTurn: false });
        break;
      }
      case 'request': case 'request.closed': syncCards(); break;
      case 'queue': hooks.onQueue?.(queue()); break;
      case 'settings': case 'phase': case 'status': break;
      case 'background': case 'context': case 'compaction': break;
      case 'notice': change(status, event.data.message); return;
      case 'closed':
        if (event.data.error && !prior.error) stop(event.data.error);
        // configure 可能内部关闭并重开驱动。用命令尾部的最新状态区分换代和终止。
        if (!closing) void chain.then(() => { if (!closing && state.status === 'exited') shutdown(); });
        return;
      default: return;
    }
    if (state.settings !== prior.settings) {
      const { model, effort, permissionMode } = state.settings;
      hooks.onSettings({ model, effort: effort ?? undefined });
      if (permissionMode && permissionMode !== prior.settings.permissionMode) {
        config = { ...config, permissionMode };
        if (applied) applied.permissionMode = permissionMode;
        hooks.onMode?.(permissionMode);
      }
    }
    if (state.phase !== prior.phase || state.phaseToolUseId !== prior.phaseToolUseId) {
      if (main.phase) hooks.onPhase?.(main.phase, state.phaseToolUseId);
    }
    if (state.background !== prior.background) {
      const tasks = active();
      hooks.onBackgroundTasks?.(tasks.filter(t => t.awaited).length);
      hooks.onPersistentTasks?.(tasks.filter(t => !t.awaited).length);
      if (!tasks.length && prior.background.length) hooks.onTasksEmpty?.();
    }
    if (state.context && state.context !== prior.context) {
      options.onContext?.(state.context);
      const { usedTokens, windowTokens } = state.context;
      if (usedTokens !== null && windowTokens) init.compression?.usage(usedTokens, windowTokens);
    }
    if (state.compaction && state.compaction !== prior.compaction) {
      options.onCompaction?.(state.compaction);
      if (state.compaction.phase === 'done') compactedAt = event.ts;
      if (state.compaction.error) report('压缩', new EngineFault(state.compaction.error));
    }
    if (state.status !== 'exited' && (event.kind === 'status' || state.status !== prior.status || event.kind === 'snapshot')
      && !(event.kind === 'snapshot' && started && state.status === 'idle')) {
      change(state.status, state.error?.message);
    }
    if (event.kind === 'background' || event.kind === 'turn.end' || event.kind === 'queue') hooks.onWaiting?.(main.waitingDetail());
    arm();
  }
  async function read(s: EngineSession, ready: ReturnType<typeof signal>) {
    let first = true;
    try {
      for await (const event of s.events(undefined, { signal: abort.signal })) {
        if (abort.signal.aborted) break;
        if (projection && (event.kind === 'turn.end' || event.kind === 'snapshot')) await projection.sync();
        receive(event);
        consumed = event.seq;
        if (barrier && consumed >= barrier.seq) barrier.done();
        if (first) { first = false; ready.resolve(); }
      }
      if (first || !closing) throw fault('SESSION_CLOSED', '会话事件流结束');
    } catch (error) {
      if (first) ready.reject(error);
      else { report('会话事件', error); shutdown(); }
    }
  }
  function failStartup(error: unknown): never {
    startupError = error;
    report('启动', error);
    shutdown();
    throw error;
  }
  function open() {
    if (!opening) {
      opening = Promise.resolve().then(options.open).then(async s => {
        if (s.sessionId !== sessionId) throw fault('CONFLICT', '会话编号不匹配');
        const info = await s.info();
        if (info.account.accountId !== accountId || info.account.type !== engine || info.cwd !== cwd) {
          throw fault('CONFLICT', '会话账号、引擎或工作区不匹配');
        }
        session = s;
        if (closing) return s;
        // Both adapters persist committed frames in Runtime. The existing HTTP reader uses TranscriptStore.
        if (engine === 'codex' || engine === 'pi') projection = new CodexProjection(s, cwd);
        cards = new SessionCards(s, () => { hooks.onPrompts?.(list()); arm(); }, {
          countdown: init.promptCountdown, onError: error => report('审批', error),
          onApproved: (id, auto) => { if (auto) hooks.onPlanAutoApproved?.(id); },
        });
        const ready = signal();
        reader = read(s, ready);
        await ready.promise;
        return s;
      }).catch(failStartup);
      change('starting');
    }
    return opening;
  }
  function run<T>(action: string, fn: (s: EngineSession) => Promise<T>): Promise<T> {
    pending++;
    const task = chain.then(async () => {
      if (closing) throw startupError ?? fault('SESSION_CLOSED', '会话正在关闭');
      const s = await open();
      if (closing) throw fault('SESSION_CLOSED', '会话正在关闭');
      return fn(s);
    });
    chain = task.then(() => {}, error => { if (!closing) report(action, error); }).finally(() => { pending--; arm(); });
    return task;
  }
  function shutdown() {
    if (closing || exited) return;
    closing = true;
    cancelled++;
    clearTimeout(idle);
    cards?.cancel();
    void chain.then(async () => {
      await session?.close({ drain: draining });
      // 等待读者处理完 close 之前已发布的终帧，再解除订阅。
      if (session && reader && consumed >= 0) {
        const { lastSeq } = await session.info();
        if (lastSeq > consumed) await Promise.race([reader, new Promise<void>(done => { barrier = { seq: lastSeq, done }; })]);
      }
      abort.abort();
      await reader;
      cards?.cancel();
      await options.release?.();
      exited = true;
      status = 'exited';
      try { hooks.onStatus(status, lastError); } finally { hooks.onExit(); }
      closed.resolve();
    }).catch(error => { report('关闭', error); closed.reject(error); });
  }
  async function configure(s: EngineSession, patch: ConfigureSession) {
    const result = await s.configure(patch);
    for (const field of Object.values(result.fields)) if (field.error) throw new EngineFault(field.error);
    return result;
  }
  async function apply(s: EngineSession, next: SessionConfig) {
    if (next.permissionMode !== undefined && next.permissionMode !== 'plan' && next.permissionMode !== 'auto') {
      throw fault('INVALID_ARGUMENT', '权限模式无效');
    }
    if (next.ultracode !== undefined && !!next.ultracode !== !!applied?.ultracode) {
      if (engine !== 'claude' || !options.control) throw fault('UNSUPPORTED', '当前运行时未提供超强模式回执');
      await options.control('apply_flag_settings', { settings: { ultracode: next.ultracode } });
      const settings = await options.control('get_settings', {});
      if ((settings.applied as Json)?.ultracode !== next.ultracode) throw fault('CONFLICT', '超强模式未生效');
      hooks.onSettings({ ultracode: next.ultracode });
    }
    const info = applied ?? await s.info();
    const patch: ConfigureSession = {};
    if (next.model && next.model !== info.model) patch.model = next.model;
    if (next.effort && next.effort !== (info.effort ?? 'default')) patch.effort = next.effort === 'default' ? null : next.effort;
    if (Object.keys(patch).length) await configure(s, patch);
    const plan = next.permissionMode === 'plan';
    if (plan !== ((applied?.permissionMode ?? state.settings.permissionMode) === 'plan')) await s.invoke('plan', 'set', { on: plan });
    applied = { ...next };
  }
  function local(s: EngineSession) {
    if (!(s instanceof Session)) throw fault('UNSUPPORTED', '恢复和暂扣需要本机运行时');
    return s;
  }
  function guard(allowed: () => boolean) {
    const token = cancelled;
    return () => !closing && !holding && !draining && token === cancelled && allowed();
  }
  async function probe(s: EngineSession) {
    if (!holding && !draining && s instanceof Session) await s.start();
    if (!closing && status === 'starting') change(s.state().status === 'exited' ? 'idle' : s.state().status);
  }
  const main: V2MainEngine = {
    engine, accountId, sessionId, cwd, pid: undefined,
    caps: { ...claudeCaps, controlRequests: options.control ? claudeCaps.controlRequests : ['get_context_usage', 'get_settings', 'rename_session'] },
    get status() { return status; }, get config() { return config; },
    get phase() {
      const p = state.phase;
      return p === 'generating' || p === 'waiting-user' || p === 'tool-running' || p === 'tool-boundary' ? p : null;
    },
    get phaseToolUseId() { return state.phaseToolUseId; }, get exited() { return exited; },
    get alive() { return !closing && (started || !!opening || pending > 0); },
    get holdingForRestart() { return holding; }, get draining() { return draining; },
    get awaitingBackground() { return !!state.turn && active().some(t => t.awaited); },
    get resetPending() { return dirty; }, get compactedAt() { return compactedAt; },
    get liveChangedAt() { return liveChangedAt; }, get liveDisabled() { return liveDisabled; },
    profileId: init.profileId?.() ?? null, startPeerPrompt: init.peerPrompt?.() ?? null,
    start() {
      if (started || closing) return;
      started = true;
      const token = cancelled;
      void run('启动', async s => {
        try {
          if (token === cancelled) await apply(s, config);
          if (token === cancelled && !closing) await probe(s);
          else if (status === 'starting') change('idle');
        }
        catch (error) { failStartup(error); }
      });
    },
    shutdown, kill: shutdown, killSync: shutdown, whenClosed: () => closed.promise,
    send(text, next, id = randomUUID(), mode = 'next', origin, source) {
      config = { ...next };
      const token = cancelled;
      void run('发送', async s => {
        if (cancelled !== token) throw fault('CANCELLED', '发送已中断');
        const prefix = notes;
        const expanded = source === 'system' ? text : [...prefix, init.expandText?.(text) ?? text].join('\n');
        const content: EngineMessage['content'] = [{ type: 'text', text: expanded }];
        if (engine === 'codex' && source !== 'system') {
          for (const [, path] of text.matchAll(/@"([^"\r\n]+\.(?:png|jpe?g|gif|webp))"/gi)) content.push({ type: 'image', path });
        }
        const input: EngineMessage = { messageId: id, mode: mode === 'next' ? 'steer' : 'queue', source,
          content, meta: { origin, ...(expanded !== text || content.length > 1 ? { displayText: text } : {}) } };
        if (holding || draining) {
          if (!(s instanceof Session) || state.queue.some(q => q.heldReason === 'compact')) throw fault('CONFLICT', '排空中，未发送');
          s.compactHeld.hold(input);
          s.compactHeld.release('restart');
          return;
        }
        await apply(s, next);
        if (closing || draining || holding || cancelled !== token) throw fault('CANCELLED', '发送已中断');
        const compact = /^\/compact(?:\s+(.*))?$/s.exec(text);
        if (compact) { await s.invoke('compact', 'start', { focus: compact[1] }); return; }
        const result = await s.send(input);
        if (source !== 'system' && result.state !== 'duplicate' && prefix.length) {
          notes = notes.filter(n => !prefix.includes(n));
          for (const n of prefix) promptStore?.removeNote(sessionId, n);
        }
      }).catch(error => options.onSendFailed?.(id, error));
    },
    inject(text, cfg) { main.send(text, cfg, undefined, 'next', undefined, 'system'); },
    pushExternal(e) { if (!closing) frame(e); },
    interrupt(accepted) {
      cancelled++;
      init.compression?.cancel();
      cards?.cancel();
      if (!closing) void run('中断', s => s instanceof Session && accepted ? s.interrupt(undefined, accepted) : s.interrupt());
    },
    loadSession: () => run('加载会话', probe),
    resumeQueue(allowed) {
      const ready = guard(allowed);
      return run('恢复队列', s => local(s).resumeQueue(ready));
    },
    resumeInterrupted(turnId, text, allowed) {
      const ready = guard(allowed);
      return run('恢复回合', s => local(s).resumeInterrupted(turnId, text, ready));
    },
    holdCompact: (message, replaceId) => run('暂扣', async s => local(s).compactHeld.hold(message, replaceId)),
    releaseCompact: exceptId => run('释放暂扣', async s => local(s).compactHeld.release(holding || draining ? 'restart' : 'send', exceptId)),
    fork: messageId => run('分支', async s => {
      const fork = await s.invoke('fork', 'create', { messageId });
      const native = options.nativeId(fork.sessionId);
      if (!native) throw fault('CONFLICT', '缺少分支原生会话编号');
      return native;
    }),
    rewind: target => run('回退', async s => {
      const result = projection ? await projection.rewind(target) : await s.invoke('rewind', 'apply', { messageId: target });
      return { rewound: true, prefillText: result.prefill?.map(p => p.type === 'text' ? p.text : `@"${p.path}"`).join('') ?? '' };
    }),
    sendNow: id => run('立即发送', async s => {
      if (holding || draining) throw fault('CONFLICT', '排空期间无法立即发送');
      return { ok: true, state: (await s.sendNow(id)).state };
    }),
    cancelQueued: id => run('撤回', async s => {
      const item = s.state().queue.find(q => q.messageId === id);
      if (!item || !await s.unqueue(id)) { report('撤回', fault('CONFLICT', '消息已开始或投递未确认')); return { ok: false }; }
      options.onDelivery?.(id);
      return { ok: true, text: queueItem(item).text };
    }),
    queueItems: queue, promptItems: list,
    intent: (text, tool) => cards && !closing ? cards.intent(text, tool) : Promise.reject(fault('SESSION_CLOSED', '会话不可用')),
    compactChoice: prompt => cards && !closing ? cards.compact(prompt) : Promise.reject(fault('SESSION_CLOSED', '会话不可用')),
    cancelIntent: id => cards?.cancelIntent(id) ?? false,
    reply(id: string, reply: PromptReply) {
      const old = legacy.find(p => p.id === id);
      if (old && !closing) {
        if (replying.has(id)) return false;
        const text = old.kind === 'plan' ? reply.kind === 'approve' ? '批准计划' : reply.kind === 'revise' ? reply.feedback : null
          : reply.kind === 'skip' ? '跳过问题' : reply.kind === 'answer' && reply.answers && typeof reply.answers === 'object'
            && !Array.isArray(reply.answers) && Object.values(reply.answers).every(v => typeof v === 'string') ? JSON.stringify(reply.answers) : null;
        if (typeof text !== 'string' || !text.trim()) return false;
        replying.add(id);
        void run('恢复答复', async s => {
          if (!legacy.includes(old)) {
            if (!cards?.accepts(id, reply) || !(await cards.reply(id, reply)).ok) throw fault('CONFLICT', '卡片已变更');
            return;
          }
          if (holding || draining || s.state().requests.length) throw fault('CONFLICT', '暂时无法答复旧卡片');
          await apply(s, config);
          await s.send({ messageId: `reply-${id}`, content: [{ type: 'text', text }], meta: { legacyReply: id } });
        }).then(() => replying.delete(id), () => replying.delete(id));
        return true;
      }
      if (closing || !cards?.accepts(id, reply)) { report('审批', fault('CONFLICT', '卡片过期或答复无效')); return false; }
      void cards.reply(id, reply).then(result => {
        if (!result.ok) report('审批', fault('CONFLICT', '答复未被受理'));
      }).catch(error => report('审批', error));
      return true;
    },
    holdPrompt: (id, hold, manual) => cards?.hold(id, hold, manual) ?? false,
    retimePrompt: (id, seconds) => cards?.retime(id, seconds) ?? false,
    addPendingNote(note) { if (!notes.includes(note)) notes = [...notes, note]; promptStore?.addNote(sessionId, note); },
    setHoldForRestart(enabled) { holding = enabled; }, setDraining(enabled) { draining = enabled; },
    clearHeldForRestart() {
      void run('恢复排队', async s => {
        if (s instanceof Session && !holding && !draining) { s.compactHeld.releaseRestart(); await s.resumeQueue(guard(() => true)); }
      });
    },
    reclaimStdinQueued: () => [], canReset,
    markInputsChanged() { dirty = true; },
    setConfig(next) { config = { ...next }; void run('配置', s => apply(s, next)); },
    liveApply: (deny, profileId) => run('工具配置', async s => {
      const result = await configure(s, { resources: { tools: { disable: deny } } });
      if (!result.fields.tools?.enforced && result.fields.tools?.effective !== 'now') throw fault('CONFLICT', '工具权限尚未生效');
      main.profileId = profileId;
      liveDisabled = [...deny];
      liveChangedAt = Date.now();
    }),
    snapshot: () => ({ status, events: turn.slice() }),
    waitingDetail: include => include || main.awaitingBackground ? waiting() : null,
    settleWaiting: () => hooks.onWaiting?.(main.waitingDetail()),
    request: (subtype, extra = {}, timeoutMs) => run('会话控制', async s => {
      if (!main.caps.controlRequests.includes(subtype)) throw fault('UNSUPPORTED', '未提供此控制能力');
      if (subtype === 'get_settings' && options.control) return options.control(subtype, extra, timeoutMs);
      if (subtype === 'get_context_usage') {
        const ctx = await s.context() ?? state.context;
        if (engine === 'claude') return { ...(ctx?.detail ?? ctx) };
        // 旧面板的原始响应中 totalTokens 是已用量，maxTokens 才是窗口。
        return { totalTokens: ctx?.usedTokens, maxTokens: ctx?.windowTokens, percentage: ctx?.percent };
      }
      if (subtype === 'get_settings') return { ...state.settings };
      if (subtype === 'rename_session' && typeof extra.title === 'string') { await configure(s, { title: extra.title }); return {}; }
      if (options.control) return options.control(subtype, extra, timeoutMs);
      throw fault('UNSUPPORTED', '未提供此控制能力');
    }),
    initInfo: () => run('初始化信息', async () => initFrame),
  };
  return main;
}
