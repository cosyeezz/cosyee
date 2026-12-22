import { randomUUID } from 'node:crypto';
import type {
  AppliedSettings, ClientMsg, ConfigureSession, Effort, EngineContent, EngineError, EngineEvent, EngineMessage,
  EngineQueueItem, EngineRequest, EngineSettings, EventCursor, PendingPrompt, PromptReply, QueueItem,
  RunStatus, ServerMsg, SessionConfig,
} from '@cosyee/shared';
import { EngineFault, fault } from '../contract.js';
import type { MainSession, MainSessions } from './main.js';
import { checkBinding, displayText, type NewSession } from './session.js';

/** 契约中的 ServerMsg 已含引擎事件派生帧的可选 epoch/seq，这里直接复用。 */
export type BridgeMsg = ServerMsg;

export type BridgeClient = {
  send(msg: BridgeMsg): void;
  sendRaw?(raw: string): void;
};

type WithMachine<T> = T extends { t: string } ? T & { machine?: string } : never;
type BridgeSubscribe = Extract<ClientMsg, { t: 'subscribe' }> & {
  machine?: string; epoch?: string; seq?: number;
};
/** 局部保留 subscribe 的旧顶层游标字段（after 已入契约），兼容旧前端。 */
export type BridgeClientMsg = WithMachine<Exclude<ClientMsg, { t: 'subscribe' }>> | BridgeSubscribe;

type DelegateMsg = Extract<ClientMsg, { t: 'delegate.stop' | 'delegate.send' }>;

export interface BridgeOptions {
  /** 新建会话时未指定引擎类型才使用的默认类型；不按引擎名写任何业务分支。 */
  defaultType?: string;
  machine?: string;
  /** 仅本机页面的显式订阅，初始快照或补发及 watch 交付完成后触发一次。 */
  onSubscribe?(main: MainSession, signal: AbortSignal): void;
  onDelegate?: (msg: DelegateMsg, client: BridgeClient, sessions: MainSessions) => void | Promise<void>;
}

interface Subscription {
  client: BridgeClient;
  sessionId: string;
  machine: string;
  key: string;
  main?: MainSession;
  pending: boolean;
  stopped: boolean;
  initializing: boolean;
  deferred: DeferredWatch;
  notify?: boolean;
  requests: EngineRequest[];
  unwatch?: () => void;
  controller?: AbortController;
  task?: Promise<void>;
  lastStatus?: string;
  lastPrompts?: string;
}

interface ClientState {
  subs: Map<string, Subscription>;
}

// 历史压力样本的 4096 次轻量刷新可原样通过。每订阅的 watch 预算取共享事件窗的 1/4。
const WATCH_COUNT = 4096;
const WATCH_BYTES = 4 * 1024 * 1024;
const watchStates = new Set<ServerMsg['t']>([
  'stop', 'prompts', 'delegates', 'browser_cards', 'vault_cards', 'decisions', 'mode',
]);
type WatchFrame = { t: ServerMsg['t']; json: string; bytes: number; generation: number };

/** 只给初始化中的 MainSession.watch 排队。按到达顺序投递，按完整状态类型索引可替换项。 */
class DeferredWatch {
  private readonly frames = new Set<WatchFrame>();
  private readonly states = new Map<ServerMsg['t'], Set<WatchFrame>>();
  private bytes = 0;
  private generation = 0;

  get length() { return this.frames.size; }

  private remove(frame: WatchFrame) {
    this.frames.delete(frame);
    this.states.get(frame.t)?.delete(frame);
    this.bytes -= frame.bytes;
  }

  push(msg: ServerMsg, previous?: WatchFrame): WatchFrame | { reason: string; extra?: ServerMsg } {
    // 固定入队时的线格式和 UTF-8 大小，避免共享对象后续变化或压缩时重复序列化。
    let json: string;
    try { json = JSON.stringify(msg); } catch { return { reason: '帧无法序列化' }; }
    if (!json) return { reason: '帧无效' };
    // 多端同步收到同一广播时共用不可变字符串。按实际内容比较，可变对象即使被复用也不会串帧。
    let bytes: number;
    if (previous && previous.json === json) {
      json = previous.json;
      bytes = previous.bytes;
    } else bytes = Buffer.byteLength(json);
    if (bytes > WATCH_BYTES) return { reason: '单帧超限' };
    if (this.length >= WATCH_COUNT || this.bytes + bytes > WATCH_BYTES) {
      // 只走七类状态和实际删除的项。即使队头堆满瞬态帧，也不会反复扫描它们。
      for (const [kind, group] of this.states) {
        const keep = kind === msg.t ? 0 : 1;
        for (const old of group) {
          if (group.size <= keep) break;
          this.remove(old);
        }
      }
      if (this.length >= WATCH_COUNT || this.bytes + bytes > WATCH_BYTES) {
        return { reason: '缓冲超限', extra: watchStates.has(msg.t) ? undefined : msg };
      }
    }
    const frame = { t: msg.t, json, bytes, generation: this.generation };
    this.frames.add(frame);
    this.bytes += bytes;
    if (watchStates.has(msg.t)) {
      let group = this.states.get(msg.t);
      if (!group) this.states.set(msg.t, group = new Set());
      group.add(frame);
    }
    return frame;
  }

  /** 只覆盖读快照之前的积压，组装和发送期间重入的 watch 均属下一批。 */
  beginSnapshot() { this.generation++; }

  cover(msg: ServerMsg) {
    const group = this.states.get(msg.t);
    if (!group?.size) return;
    const current = JSON.stringify(msg);
    for (const frame of group) {
      if (frame.generation === this.generation) break;
      // 相同内容保留旧协议的无游标通知。
      if (frame.json !== current) this.remove(frame);
    }
  }

  *drain(transientOnly = false): Generator<ServerMsg> {
    // 先归还容量再交给客户端。迭代期间同步重入的刷新排到所有已入队帧之后。
    for (const frame of this.frames) {
      this.remove(frame);
      if (!transientOnly || !watchStates.has(frame.t)) yield JSON.parse(frame.json);
    }
  }

  clear() {
    this.frames.clear();
    this.states.clear();
    this.bytes = 0;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0');
}

function invalid(): never {
  throw fault('INVALID_ARGUMENT', '消息参数不合法');
}

function marked(msg: ServerMsg, event: EngineEvent): BridgeMsg {
  return { ...msg, epoch: event.epoch, seq: event.seq } as BridgeMsg;
}

function statusKey(status: RunStatus, error?: EngineError) {
  return JSON.stringify([status, error?.message ?? '', error?.code]);
}

function errorText(error: unknown) {
  return error instanceof EngineFault ? error.message : '操作失败';
}

function toQueueItem(item: EngineQueueItem): QueueItem {
  const mode = item.mode === 'queue' ? 'later' : 'next';
  return { id: item.messageId, text: displayText(item.content), mode, at: item.at };
}

function toApplied(settings: EngineSettings): AppliedSettings {
  const applied: AppliedSettings = {};
  if (typeof settings.model === 'string') applied.model = settings.model;
  if (typeof settings.effort === 'string') applied.effort = settings.effort as Effort;
  return applied;
}

function toPrompt(request: EngineRequest): PendingPrompt {
  if (request.kind === 'question') {
    return {
      kind: 'question', id: request.requestId, toolUseId: request.toolUseId,
      questions: request.questions, at: request.at, stale: request.stale,
    };
  }
  return {
    kind: 'plan', id: request.requestId, toolUseId: request.toolUseId, plan: request.plan,
    planFilePath: request.planFilePath, at: request.at, stale: request.stale,
  };
}

function promptItems(main: MainSession, requests: EngineRequest[]): PendingPrompt[] {
  const cards = main.cards.list();
  const engineIds = new Set(requests.map((r) => r.requestId));
  const out: PendingPrompt[] = [];
  for (const card of cards) {
    if ((card.kind === 'question' || card.kind === 'plan') && !engineIds.has(card.id)) continue;
    out.push({ ...card });
  }
  const known = new Set(cards.map((c) => c.id));
  for (const request of requests) {
    if (!known.has(request.requestId)) out.push(toPrompt(request));
  }
  return out;
}

function emptyFrames(sessionId: string): ServerMsg[] {
  return [
    { t: 'status', sessionId, status: 'idle' },
    { t: 'stop', sessionId, info: null },
    { t: 'queue', sessionId, items: [] },
    { t: 'prompts', sessionId, items: [] },
    { t: 'delegates', sessionId, jobs: [] },
    { t: 'browser_cards', sessionId, cards: [] },
    { t: 'vault_cards', sessionId, cards: [] },
  ];
}

/**
 * 浏览器 WebSocket 桥：把引擎事件映射为现有 ServerMsg，并给事件派生帧附加 epoch/seq。
 * 会话仍是 MainSessions/MainSession 共享的唯一观察者；卡片计时器只在 SessionCards 维护。
 */
export class EngineSocketBridge {
  private readonly clients = new Map<BridgeClient, ClientState>();
  private lastWatch?: WatchFrame;

  constructor(readonly sessions: MainSessions, private readonly options: BridgeOptions = {}) {}

  /** 兼容旧 server.ts 的连接生命周期。 */
  addClient(client: BridgeClient) {
    if (!this.clients.has(client)) this.clients.set(client, { subs: new Map() });
  }

  removeClient(client: BridgeClient) {
    const state = this.clients.get(client);
    if (!state) return;
    for (const sub of state.subs.values()) this.stopSub(sub);
    state.subs.clear();
    this.clients.delete(client);
  }

  dispose() {
    for (const client of [...this.clients.keys()]) this.removeClient(client);
  }

  /**
   * 供 G 组 mirror 使用的原始事件订阅：after 缺省或失效先收到 snapshot；
   * 注销后立即停止转发（异步等待也不能把旧订阅的事件再交给 receive）。
   */
  subscribe(
    sessionId: string, after: EventCursor | undefined,
    receive: (event: EngineEvent) => void, machine?: string,
  ): () => void {
    let active = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const session = await this.sessions.registry.session(sessionId, machine ?? this.options.machine);
        for await (const event of session.events(after, { signal: controller.signal })) {
          if (!active) break;
          receive(event);
        }
      } catch { /* 会话不存在或已回收；由调用方重新订阅。 */ }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }

  private stateOf(client: BridgeClient): ClientState {
    let state = this.clients.get(client);
    if (!state) this.clients.set(client, (state = { subs: new Map() }));
    return state;
  }

  private keyOf(machine: string, sessionId: string) {
    return machine + '\0' + sessionId;
  }

  private machineOf(msg: Record<string, unknown>): string {
    const machine = msg.machine;
    if (machine === undefined) return this.options.machine ?? this.sessions.registry.machine;
    if (!text(machine)) invalid();
    return machine;
  }

  private findSub(client: BridgeClient, sessionId: string, machine?: string) {
    const state = this.clients.get(client);
    if (!state) return;
    if (machine !== undefined) return state.subs.get(this.keyOf(machine, sessionId));
    for (const sub of state.subs.values()) if (sub.sessionId === sessionId) return sub;
  }

  private makeSub(client: BridgeClient, sessionId: string, machine: string): Subscription {
    return {
      client, sessionId, machine, key: this.keyOf(machine, sessionId),
      pending: false, stopped: false, initializing: false, deferred: new DeferredWatch(), requests: [],
    };
  }

  private stopSub(sub: Subscription) {
    if (sub.stopped) return;
    sub.stopped = true;
    sub.unwatch?.();
    sub.unwatch = undefined;
    sub.controller?.abort();
    sub.initializing = false;
    this.lastWatch = undefined;
    sub.deferred.clear();
    sub.requests = [];
    sub.lastPrompts = undefined;
  }

  private removeSub(sub: Subscription) {
    this.stopSub(sub);
    const state = this.clients.get(sub.client);
    if (state?.subs.get(sub.key) === sub) state.subs.delete(sub.key);
  }

  private safeSend(client: BridgeClient, msg: BridgeMsg) {
    try { client.send(msg); } catch { /* 客户端连接已断开 */ }
  }

  private deliver(sub: Subscription, msg: BridgeMsg) {
    if (sub.stopped) return;
    if (msg.t === 'prompts') {
      const serialized = JSON.stringify(msg.items);
      if (serialized === sub.lastPrompts) return;
      sub.lastPrompts = serialized;
    }
    this.safeSend(sub.client, msg);
  }

  private onWatch(sub: Subscription, msg: ServerMsg) {
    if (sub.stopped) return;
    if (sub.initializing) {
      const result = sub.deferred.push(msg, this.lastWatch);
      if ('reason' in result) this.failInit(sub, result.reason, result.extra);
      else this.lastWatch = result;
      return;
    }
    this.deliver(sub, msg);
  }

  private failInit(sub: Subscription, reason: string, extra?: ServerMsg) {
    // 全量重连不能恢复瞬态消息。先停止收取，限内的瞬态帧按序送完，再明确告知本订阅失效。
    sub.unwatch?.();
    sub.unwatch = undefined;
    sub.controller?.abort();
    for (const msg of sub.deferred.drain(true)) this.deliver(sub, msg);
    if (extra) this.deliver(sub, extra);
    if (sub.stopped) return;
    this.removeSub(sub);
    this.safeSend(sub.client, { t: 'error', sessionId: sub.sessionId,
      message: `订阅初始化${reason}，请重连后省略游标重新订阅，获取全量快照` });
  }

  private attachMain(sub: Subscription, main: MainSession, after?: EventCursor) {
    sub.main = main;
    sub.pending = false;
    sub.initializing = true;
    const controller = new AbortController();
    sub.controller = controller;
    try {
      sub.requests = this.currentRequests(main);
      // 新连接/重连不新建计时器；watch 读取的就是 MainSession/SessionCards 的唯一状态。
      const unwatch = main.watch((msg) => this.onWatch(sub, msg));
      if (sub.stopped) { unwatch(); return; }
      sub.unwatch = unwatch;
    } catch (error) {
      this.removeSub(sub);
      throw error;
    }
    sub.task = this.pump(sub, main, after, controller);
  }

  /** 订阅自身维护请求列表，不依赖 MainSession.track 迭代到同一事件的时序。 */
  private currentRequests(main: MainSession): EngineRequest[] {
    try {
      return [...main.session.state().requests];
    } catch {
      return [...main.state.requests];
    }
  }

  private trackRequest(sub: Subscription, event: EngineEvent) {
    if (event.kind === 'request') {
      const index = sub.requests.findIndex((r) => r.requestId === event.data.requestId);
      if (index >= 0) sub.requests[index] = event.data;
      else sub.requests.push(event.data);
    } else if (event.kind === 'request.closed') {
      const { requestId } = event.data;
      if (sub.requests.some((r) => r.requestId === requestId)) {
        sub.requests = sub.requests.filter((r) => r.requestId !== requestId);
      }
    }
  }

  private releaseDeferred(sub: Subscription) {
    if (!sub.initializing) return;
    for (const msg of sub.deferred.drain()) this.deliver(sub, msg);
    this.lastWatch = undefined;
    sub.initializing = false;
    if (sub.notify && !sub.stopped) {
      sub.notify = false;
      try { this.options.onSubscribe?.(sub.main!, sub.controller!.signal); }
      catch (error) { this.safeSend(sub.client, { t: 'error', message: errorText(error) }); }
    }
  }

  private snapshotFrames(
    sub: Subscription, event: Extract<EngineEvent, { kind: 'snapshot' }>, main: MainSession,
  ): ServerMsg[] {
    const sessionId = main.id;
    const state = event.data.state;
    const frames: ServerMsg[] = [];
    const add = (msg: ServerMsg) => {
      sub.deferred.cover(msg);
      frames.push(marked(msg, event));
    };
    const error = state.error?.message;
    add({ t: 'status', sessionId, status: state.status, ...(error ? { error } : {}) });
    sub.lastStatus = statusKey(state.status, state.error);
    if (state.settings.permissionMode) {
      add({ t: 'mode', sessionId, permissionMode: state.settings.permissionMode });
    }
    add({ t: 'stop', sessionId, info: main.stop });
    if (event.data.turnMessages.length) {
      add({ t: 'replay', sessionId, events: event.data.turnMessages, status: state.status });
    }
    add({ t: 'queue', sessionId, items: state.queue.map(toQueueItem) });
    const prompts = promptItems(main, state.requests);
    add({ t: 'prompts', sessionId, items: prompts });
    const host = main.hostSnapshot();
    for (const kind of ['delegates', 'browser_cards', 'vault_cards', 'decisions'] as const) {
      const msg = host.find((item) => item.t === kind);
      if (msg) add(msg);
    }
    const settings = state.settings;
    if (settings.model !== undefined || settings.effort !== undefined || settings.permissionMode !== undefined) {
      add({ t: 'settings', sessionId, applied: toApplied(settings) });
    }
    if (state.context?.detail) {
      add({ t: 'context', sessionId, usage: state.context.detail });
    }
    return frames;
  }

  private async pump(
    sub: Subscription, main: MainSession, after: EventCursor | undefined, controller: AbortController,
  ) {
    let replayTo: EventCursor | undefined;
    try {
      if (after) {
        let info;
        try {
          info = await main.session.info();
        } catch {
          if (sub.stopped) return;
          // 重取一次仍失败就按 events 契约索取完整快照。当前游标可能永远等不到下一帧。
          try { info = await main.session.info(); } catch { /* 下方统一回退快照。 */ }
        }
        if (sub.stopped) return;
        if (info && after.epoch === info.epoch && after.seq <= info.lastSeq) {
          replayTo = { epoch: info.epoch, seq: info.lastSeq };
        } else {
          // 超前游标在真正开流前可能恰被追平，明确请求快照，避免等到下一次发布。
          after = undefined;
        }
      }
      const events = main.session.events(after, { signal: controller.signal });
      if (replayTo && after?.seq === replayTo.seq) {
        this.releaseDeferred(sub);
        replayTo = undefined;
      }
      for await (const event of events) {
        if (sub.stopped || controller.signal.aborted) break;
        if (event.kind === 'snapshot') {
          // 慢端可能多次超窗。每组快照都要隔离发送回调同步触发的 watch。
          sub.initializing = true;
          sub.deferred.beginSnapshot();
          replayTo = undefined;
          sub.requests = [...event.data.state.requests];
          for (const msg of this.snapshotFrames(sub, event, main)) this.deliver(sub, msg);
          this.releaseDeferred(sub);
          continue;
        }
        this.trackRequest(sub, event);
        for (const msg of this.eventFrames(sub, event)) this.deliver(sub, msg);
        if (replayTo && event.epoch === replayTo.epoch && event.seq >= replayTo.seq) {
          this.releaseDeferred(sub);
          replayTo = undefined;
        }
      }
    } catch {
      /* 订阅迭代结束/失效由连接重订阅处理；不向浏览器透出内部异常。 */
    } finally {
      if (!sub.stopped && sub.deferred.length) this.failInit(sub, '中断');
      else this.removeSub(sub);
    }
  }

  private eventFrames(sub: Subscription, event: EngineEvent): ServerMsg[] {
    const sessionId = sub.main!.id;
    const out: ServerMsg[] = [];
    const add = (msg: ServerMsg) => out.push(marked(msg, event));
    const status = (next: RunStatus, error?: EngineError) => {
      const key = statusKey(next, error);
      if (sub.lastStatus === key) return;
      sub.lastStatus = key;
      add({ t: 'status', sessionId, status: next, ...(error?.message ? { error: error.message } : {}) });
    };
    switch (event.kind) {
      case 'status':
        status(event.data.status, event.data.error);
        break;
      case 'message':
        add({ t: 'event', sessionId, e: event.data });
        break;
      case 'queue':
        add({ t: 'queue', sessionId, items: event.data.items.map(toQueueItem) });
        break;
      case 'settings':
        add({ t: 'settings', sessionId, applied: toApplied(event.data) });
        if (event.data.permissionMode) {
          add({ t: 'mode', sessionId, permissionMode: event.data.permissionMode });
        }
        break;
      case 'context':
        if (event.data.detail) add({ t: 'context', sessionId, usage: event.data.detail });
        break;
      case 'request':
      case 'request.closed':
        // 请求列表由本订阅按事件维护；不读 MainSession.track 的镜像，避免两条迭代器竞态。
        add({ t: 'prompts', sessionId, items: promptItems(sub.main!, sub.requests) });
        break;
      case 'turn.start':
        status('running');
        break;
      case 'turn.end':
        status('idle', event.data.error);
        break;
      case 'closed':
        status('exited', event.data.error);
        break;
      case 'compaction':
        if (event.data.phase === 'failed') {
          const error = event.data.error;
          add({
            t: 'error', sessionId,
            message: error?.code === 'TIMEOUT' ? '压缩超时' : `压缩失败：${error?.message ?? '未知错误'}`,
          });
        }
        break;
      default:
        // usage/background/egress/notice/phase 旧 ServerMsg 无对应帧。
        break;
    }
    return out;
  }

  private parseCursor(msg: Record<string, unknown>): EventCursor | undefined {
    const { after, epoch, seq } = msg;
    if (after === undefined && epoch === undefined && seq === undefined) return undefined;
    if (after !== undefined) {
      if (epoch !== undefined || seq !== undefined || !record(after)) invalid();
      const keys = Object.keys(after);
      if (!keys.every((k) => k === 'epoch' || k === 'seq')) invalid();
      if (!text(after.epoch) || !Number.isSafeInteger(after.seq) || (after.seq as number) < 0) invalid();
      return { epoch: after.epoch, seq: after.seq as number };
    }
    if (!text(epoch) || !Number.isSafeInteger(seq) || (seq as number) < 0) invalid();
    return { epoch, seq: seq as number };
  }

  private parseConfig(value: unknown): Partial<SessionConfig> {
    if (value === undefined) return {};
    if (!record(value)) invalid();
    const keys = ['engine', 'model', 'effort', 'ultracode', 'permissionMode'];
    if (!Object.keys(value).every((k) => keys.includes(k))) invalid();
    if (value.engine !== undefined && !text(value.engine)) invalid();
    if (value.model !== undefined && !text(value.model)) invalid();
    if (value.effort !== undefined && !text(value.effort)) invalid();
    if (value.ultracode !== undefined && typeof value.ultracode !== 'boolean') invalid();
    if (value.permissionMode !== undefined && value.permissionMode !== 'auto' && value.permissionMode !== 'plan') invalid();
    return value as Partial<SessionConfig>;
  }

  private async applyMode(main: MainSession, mode: 'auto' | 'plan' | undefined) {
    if (mode === undefined) return;
    const current = main.state.settings.permissionMode;
    if (mode === 'plan' && current !== 'plan') {
      await main.session.invoke('plan', 'set', { on: true });
    } else if (mode === 'auto' && current === 'plan') {
      await main.session.invoke('plan', 'set', { on: false });
    }
  }

  private async applyConfig(main: MainSession, config: Partial<SessionConfig>) {
    const patch: ConfigureSession = {};
    const info = main.binding.info;
    if (config.model !== undefined && config.model !== info.model) patch.model = config.model;
    if (config.effort !== undefined && config.effort !== info.effort) patch.effort = config.effort;
    if (Object.keys(patch).length) await main.configure(patch);
    await this.applyMode(main, config.permissionMode);
  }

  private async canSteer(main: MainSession) {
    try {
      const { account } = main.binding.info;
      const engine = await this.sessions.registry.get(account.type, account.machine);
      const descriptor = await engine.describe();
      return descriptor.capabilities.some((c) => c.id === 'steer' && !c.disabledReason);
    } catch {
      // 拿不到能力信息时按不支持处理，queue 是最稳妥且不依赖失败调用原子性的方式。
      return false;
    }
  }

  private async resolveForSend(
    sessionId: string, create: NewSession | undefined, machine: string,
  ): Promise<MainSession> {
    try {
      const main = await this.sessions.resume(sessionId, { machine });
      if (create) checkBinding(main.binding.info, create);
      return main;
    } catch (error) {
      if (create && error instanceof EngineFault && error.code === 'SESSION_NOT_FOUND') {
        return this.sessions.open(create);
      }
      throw error;
    }
  }

  private async subscribeClient(client: BridgeClient, raw: Record<string, unknown>) {
    if (!text(raw.sessionId)) invalid();
    const sessionId = raw.sessionId;
    const machine = this.machineOf(raw);
    const after = this.parseCursor(raw);
    const state = this.stateOf(client);
    const key = this.keyOf(machine, sessionId);
    const old = state.subs.get(key);
    if (old) this.stopSub(old);
    const sub = this.makeSub(client, sessionId, machine);
    state.subs.set(key, sub);
    let main: MainSession;
    try {
      main = await this.sessions.observe(sessionId, machine);
    } catch (error) {
      if (error instanceof EngineFault && error.code === 'SESSION_NOT_FOUND') {
        // 新建草稿尚未 open：先给旧空快照，后续 send 会自动挂到新 MainSession。
        sub.pending = true;
        if (state.subs.get(key) === sub) {
          for (const msg of emptyFrames(sessionId)) this.deliver(sub, msg);
        }
        return;
      }
      if (state.subs.get(key) === sub) state.subs.delete(key);
      throw error;
    }
    if (sub.stopped || state.subs.get(key) !== sub) return;
    sub.notify = !!this.options.onSubscribe && machine === this.sessions.registry.machine;
    this.attachMain(sub, main, after);
    // 让本轮就绪的本机快照先进入宿主的异步检查，保留 await handle() 随即关闭时的排空顺序。
    // 慢订阅不阻塞 handle，是否接管只由 pump 实际交付的水位决定。
    if (sub.notify) await Promise.resolve();
  }

  private async handleSend(client: BridgeClient, raw: Record<string, unknown>) {
    if (!text(raw.sessionId) || !text(raw.cwd) || (raw.id !== undefined && !text(raw.id))
      || typeof raw.text !== 'string' || !raw.text.trim() || typeof raw.isNew !== 'boolean') invalid();
    const { sessionId, cwd, text: body, isNew } = raw;
    const id = raw.id === undefined ? randomUUID() : raw.id;
    const config = this.parseConfig(raw.config);
    const machine = this.machineOf(raw);
    if (raw.mode !== undefined && raw.mode !== 'next' && raw.mode !== 'later') invalid();
    if (raw.account !== undefined && !text(raw.account)) invalid();
    if (raw.replyTo !== undefined && !Array.isArray(raw.replyTo)) invalid();
    if (raw.peer !== undefined && !record(raw.peer)) invalid();
    const type = config.engine ?? this.options.defaultType;
    if (isNew && !text(type)) invalid();
    const create: NewSession | undefined = isNew ? {
      type: type!, machine, sessionId, cwd, accountId: raw.account as string | undefined,
      ...(config.model !== undefined ? { model: config.model } : {}),
      ...(config.effort !== undefined ? { effort: config.effort } : {}),
    } : undefined;
    const main = await this.resolveForSend(sessionId, create, machine);
    const state = this.stateOf(client);
    const key = this.keyOf(machine, sessionId);
    let sub = state.subs.get(key);
    if (!sub) {
      sub = this.makeSub(client, sessionId, machine);
      state.subs.set(key, sub);
    }
    if (!sub.main) {
      if (sub.stopped) return;
      this.attachMain(sub, main, undefined);
    }
    if (create) await this.applyMode(main, config.permissionMode);
    else await this.applyConfig(main, config);
    const content: EngineContent[] = [{ type: 'text', text: body }];
    const meta: Record<string, unknown> = {};
    if (raw.replyTo !== undefined) meta.replyTo = raw.replyTo;
    if (raw.peer !== undefined) meta.peer = raw.peer;
    const wantedMode = raw.mode !== 'later' && await this.canSteer(main) ? 'steer' : 'queue';
    const message: EngineMessage = {
      messageId: id, content, mode: wantedMode, source: raw.peer ? 'peer' : 'user',
      ...(Object.keys(meta).length ? { meta } : {}),
    };
    await main.send(message);
  }

  private async handleConfig(client: BridgeClient, raw: Record<string, unknown>) {
    if (!text(raw.sessionId)) invalid();
    const config = this.parseConfig(raw.config);
    if (raw.config === undefined || !record(raw.config)) invalid();
    const machine = this.machineOf(raw);
    const main = await this.sessions.observe(raw.sessionId, machine);
    await this.applyConfig(main, config);
  }

  private async observe(raw: Record<string, unknown>) {
    if (!text(raw.sessionId)) invalid();
    const machine = this.machineOf(raw);
    return this.sessions.observe(raw.sessionId, machine);
  }

  /** 处理一条 ClientMsg（旧前端消息）；subscribe 局部支持 after 或 epoch+seq 游标。 */
  async handle(client: BridgeClient, raw: unknown): Promise<void> {
    this.stateOf(client);
    if (!record(raw) || typeof raw.t !== 'string') {
      this.safeSend(client, { t: 'error', message: fault('INVALID_ARGUMENT', '消息参数不合法').message });
      return;
    }
    try {
      switch (raw.t) {
        case 'subscribe':
          await this.subscribeClient(client, raw);
          break;
        case 'unsubscribe': {
          if (!text(raw.sessionId)) invalid();
          const state = this.clients.get(client);
          if (!state) break;
          for (const [key, sub] of [...state.subs]) {
            if (sub.sessionId === raw.sessionId) {
              this.stopSub(sub);
              state.subs.delete(key);
            }
          }
          break;
        }
        case 'send':
          await this.handleSend(client, raw);
          break;
        case 'interrupt': {
          const main = await this.observe(raw);
          await main.interrupt();
          break;
        }
        case 'queue.cancel': {
          if (!text(raw.id)) invalid();
          const id = raw.id;
          const sessionId = raw.sessionId as string;
          let result: { ok: boolean; text?: string };
          try {
            const main = await this.observe(raw);
            result = await main.cancelQueued(id);
          } catch (error) {
            if (error instanceof EngineFault && error.code === 'SESSION_NOT_FOUND') result = { ok: false };
            else throw error;
          }
          this.safeSend(client, {
            t: 'queue.cancelled', sessionId, id, ok: result.ok,
            ...(result.text !== undefined ? { text: result.text } : {}),
          });
          break;
        }
        case 'queue.sendNow': {
          if (!text(raw.id)) invalid();
          const main = await this.observe(raw);
          await main.session.sendNow(raw.id);
          break;
        }
        case 'rewind': {
          if (!text(raw.targetId) || !text(raw.reqId)) invalid();
          const main = await this.observe(raw);
          try {
            const prefillText = await main.rewind(raw.targetId);
            this.safeSend(client, {
              t: 'rewind.result', sessionId: main.id, reqId: raw.reqId, targetId: raw.targetId,
              ok: true, ...(prefillText !== undefined ? { prefillText } : {}),
            });
          } catch (error) {
            this.safeSend(client, {
              t: 'rewind.result', sessionId: main.id, reqId: raw.reqId, targetId: raw.targetId,
              ok: false, error: errorText(error),
            });
          }
          break;
        }
        case 'config':
          await this.handleConfig(client, raw);
          break;
        case 'prompt.reply': {
          if (!text(raw.id) || !record(raw.reply) || typeof raw.reply.kind !== 'string') invalid();
          if (raw.reqId !== undefined && !text(raw.reqId)) invalid();
          const main = await this.observe(raw);
          const reqId = raw.reqId !== undefined ? { reqId: raw.reqId as string } : {};
          try {
            const result = await main.cards.reply(raw.id, raw.reply as PromptReply);
            if (result.ok) {
              this.safeSend(client, { t: 'prompt.reply.result', sessionId: main.id, id: raw.id, ...reqId, ok: true });
            } else {
              this.safeSend(client, {
                t: 'prompt.reply.result', sessionId: main.id, id: raw.id, ...reqId, ok: false, reason: 'stale',
              });
            }
          } catch (error) {
            this.safeSend(client, {
              t: 'prompt.reply.result', sessionId: main.id, id: raw.id, ...reqId, ok: false, reason: 'stale',
            });
            this.safeSend(client, { t: 'error', message: errorText(error) });
          }
          break;
        }
        case 'prompt.hold': {
          if (!text(raw.id) || typeof raw.hold !== 'boolean'
            || (raw.manual !== undefined && typeof raw.manual !== 'boolean')) invalid();
          const main = await this.observe(raw);
          main.cards.hold(raw.id, raw.hold, raw.manual);
          break;
        }
        case 'prompt.retime': {
          if (!text(raw.id) || typeof raw.seconds !== 'number' || !Number.isInteger(raw.seconds)) invalid();
          const main = await this.observe(raw);
          main.cards.retime(raw.id, raw.seconds);
          break;
        }
        case 'retry.now': {
          const main = await this.observe(raw);
          await main.retry();
          break;
        }
        case 'retry.cancel': {
          const main = await this.observe(raw);
          main.cancelRetry();
          break;
        }
        case 'delegate.stop':
        case 'delegate.send': {
          if (raw.t === 'delegate.stop' && (!text(raw.sessionId) || !text(raw.toolUseId))) invalid();
          if (raw.t === 'delegate.send' && (!text(raw.sessionId) || !text(raw.toolUseId) || !text(raw.text))) invalid();
          await this.options.onDelegate?.(raw as DelegateMsg, client, this.sessions);
          break;
        }
        default:
          break;
      }
    } catch (error) {
      this.safeSend(client, { t: 'error', message: errorText(error) });
    }
  }
}
