// 测试辅助：只用第一层契约实现一个可计数、可编排行为的自定义引擎，
// 统计 openSession（engine.open）/ warm / driver.start / prompt 次数，用于 oneshot 验收测试。
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import {
  REQUIRED_CAPS,
  type EngineAccountInfo,
  type EngineContent,
  type EngineError,
  type EngineErrorCode,
  type EngineModel,
  type EngineUsage,
  type OpenSession,
} from '@cosyee/shared';
import {
  fault,
  type DriverEvent,
  type DriverInventory,
  type DriverMessage,
  type DriverPatch,
  type DriverSession,
  type DriverStart,
  type Engine,
  type EngineAdapter,
  type EngineRegistry,
  type EngineSession,
} from '../contract.js';
import { createHostTestRegistry } from '../runtime/testing.js';

export interface KitCounts {
  describe: number;
  models: number;
  open: number;
  warm: number;
  start: number;
  prompt: number;
  close: number;
}

export interface KitAccount {
  id: string;
  group?: string;
  state?: EngineAccountInfo['state'];
  isDefault?: boolean;
  label?: string;
}

export interface KitEngineOptions {
  type: string;
  /** 在真实 Session.deliver 内控制驱动受理和回执两个边界。 */
  beforePromptStart?: () => Promise<void>;
  beforePromptReturn?: () => Promise<void>;
  failedStartClose?: () => Promise<void>;
  label?: string;
  accounts?: KitAccount[];
  capabilities?: readonly string[];
  models?: EngineModel[];
  unavailableReason?: string;
}

export interface KitStartRecord {
  type: string;
  sessionId: string;
  accountId: string;
  model?: string;
  spec: DriverStart;
}

export interface KitPromptRecord {
  type: string;
  sessionId: string;
  accountId: string;
  turnId: string;
  messages: DriverMessage[];
  content: EngineContent[];
  spec: DriverStart;
  at: number;
}

export interface KitSessionHandle {
  type: string;
  sessionId: string;
  accountId: string;
  readonly closed: boolean;
  emit(event: DriverEvent): void;
  exit(reason?: 'closed' | 'crashed', error?: EngineError): void;
}

export interface PromptContext {
  type: string;
  sessionId: string;
  accountId: string;
  turnId: string;
  spec: DriverStart;
  messages: DriverMessage[];
  delta(text: string): void;
  assistant(text: string): void;
  usage(data: Partial<EngineUsage> & { requestId?: string }): void;
  settings(model: string, effort?: string | null): void;
  ok(text?: string): void;
  fail(code: EngineErrorCode, message?: string): void;
  exit(reason?: 'closed' | 'crashed', error?: EngineError): void;
  onInterrupt(fn: () => void): void;
}

export type PromptHandler = (ctx: PromptContext) => void | Promise<void>;

export interface Kit {
  registry: EngineRegistry;
  counts: KitCounts;
  starts: KitStartRecord[];
  prompts: KitPromptRecord[];
  sessions: KitSessionHandle[];
  plan(type: string, accountId: string | '*', handler: PromptHandler): void;
  failNextStart(type: string, code?: EngineErrorCode, message?: string): void;
  holdNextStart(type: string): { entered: Promise<void>; release: () => void };
  dispose(): Promise<void>;
}

interface StartGate {
  enter: () => void;
  promise: Promise<void>;
  release: () => void;
}

interface StartFailure {
  code: EngineErrorCode;
  message: string;
}

const DEFAULT_MODELS: EngineModel[] = [
  { id: 'small', label: 'small', efforts: [], defaultEffort: undefined, contextWindow: undefined, images: true, isDefault: true },
  { id: 'large', label: 'large', efforts: [], defaultEffort: undefined, contextWindow: undefined, images: true, isDefault: false },
];

function key(type: string, accountId: string) {
  return `${type}\u0000${accountId}`;
}

function wrapSession(session: EngineSession, counts: KitCounts): EngineSession {
  return new Proxy(session, {
    get(target, prop) {
      if (prop === 'warm') {
        return async () => {
          counts.warm++;
          return target.warm();
        };
      }
      if (prop === 'close') {
        return async (o?: { drain?: boolean }) => {
          counts.close++;
          return target.close(o);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function wrapEngine(engine: Engine, counts: KitCounts): Engine {
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'describe') return () => { counts.describe++; return target.describe(); };
      if (prop === 'models') return (o: Parameters<Engine['models']>[0]) => { counts.models++; return target.models(o); };
      if (prop === 'open') {
        return async (o: OpenSession) => {
          counts.open++;
          return wrapSession(await target.open(o), counts);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function instrumentRegistry(base: EngineRegistry, counts: KitCounts): EngineRegistry {
  return {
    machine: base.machine,
    register: (adapter) => base.register(adapter),
    machines: () => base.machines(),
    list: (machine) => base.list(machine),
    get: async (type, machine) => wrapEngine(await base.get(type, machine), counts),
    session: (id, machine) => base.session(id, machine),
    sessions: (filter, machine) => base.sessions(filter, machine),
    watch: (cb) => base.watch(cb),
    dispose: () => base.dispose(),
  };
}

export function createKit(options: readonly KitEngineOptions[]): Kit {
  const machine = 'local';
  const counts: KitCounts = { describe: 0, models: 0, open: 0, warm: 0, start: 0, prompt: 0, close: 0 };
  const starts: KitStartRecord[] = [];
  const prompts: KitPromptRecord[] = [];
  const sessions: KitSessionHandle[] = [];
  const plans = new Map<string, PromptHandler[]>();
  const startFailures = new Map<string, StartFailure[]>();
  const startGates = new Map<string, StartGate[]>();

  const takeHandler = (type: string, accountId: string): PromptHandler | undefined => {
    const exact = plans.get(key(type, accountId));
    const hit = exact?.shift();
    if (hit) return hit;
    return plans.get(key(type, '*'))?.shift();
  };

  const adapters: EngineAdapter[] = options.map((opt) => {
    const type = opt.type;
    const accountSpecs = opt.accounts ?? [{ id: 'first', isDefault: true, state: 'ready' as const }];
    const models = opt.models ?? DEFAULT_MODELS;
    const capabilities = [...REQUIRED_CAPS, ...(opt.capabilities ?? [])].map((id) => ({ id, version: 1 }));
    const accounts = (): EngineAccountInfo[] => accountSpecs.map((a, i) => ({
      ref: { machine, type, accountId: a.id },
      label: a.label ?? a.id,
      ...(a.group !== undefined ? { group: a.group } : {}),
      state: a.state ?? 'ready',
      isDefault: a.isDefault ?? i === 0,
    }));
    const defaultAccount = async () => {
      const list = accounts();
      return (list.find((a) => a.isDefault && a.state === 'ready') ?? list.find((a) => a.state === 'ready'))?.ref.accountId ?? null;
    };

    return {
      type,
      label: opt.label ?? type,
      icon: type,
      history: 'runtime',
      capabilities,
      accounts: async () => accounts(),
      defaultAccount,
      async site() { return { home: tmpdir(), env: {}, mounts: [] }; },
      async guestInstall() { throw fault('UNSUPPORTED', '不安装'); },
      async migrate({ native }) { return { ...native, id: randomUUID() }; },
      async createDriver() {
        const inventory: DriverInventory = { tools: [], mcp: [] };
        return {
          async probe() { return { available: !opt.unavailableReason, reason: opt.unavailableReason }; },
          async models() { return structuredClone(models); },
          async quota() { return null; },
          async inventory() { return structuredClone(inventory); },
          async start(spec: DriverStart, emitRaw: (event: DriverEvent) => void): Promise<DriverSession> {
            counts.start++;
            starts.push({
              type, sessionId: spec.sessionId, accountId: spec.account.accountId, model: spec.model,
              spec: structuredClone(spec),
            });
            const gate = startGates.get(type)?.shift();
            if (gate) {
              gate.enter();
              await gate.promise;
            }
            const failure = startFailures.get(type)?.shift();
            if (failure) throw fault(failure.code, failure.message);

            const accountId = spec.account.accountId;
            const sessionId = spec.sessionId;
            const native = spec.native ?? { kind: type, id: randomUUID() };
            let closed = false;
            let activeTurn: string | undefined;
            let activeInterrupt: (() => void)[] = [];
            const emit = (event: DriverEvent) => { if (!closed) emitRaw(event); };

            const finish = (
              turnId: string,
              outcome: 'ok' | 'error' | 'interrupted',
              text?: string,
              error?: EngineError,
            ) => {
              if (activeTurn !== turnId) return;
              activeTurn = undefined;
              activeInterrupt = [];
              emit({
                kind: 'turn.end',
                data: {
                  outcome,
                  ...(text !== undefined ? { text } : {}),
                  ...(error ? { error } : {}),
                },
              });
            };

            const session: DriverSession = {
              native,
              async prompt(turn) {
                if (closed) throw fault('SESSION_CLOSED', '会话已关闭');
                counts.prompt++;
                if (opt.beforePromptStart) await opt.beforePromptStart();
                const messages = structuredClone(turn.messages);
                prompts.push({
                  type, sessionId, accountId, turnId: turn.turnId,
                  messages,
                  content: structuredClone(messages[0]?.content ?? []),
                  spec: structuredClone(spec),
                  at: Date.now(),
                });
                activeTurn = turn.turnId;
                activeInterrupt = [];
                emit({
                  kind: 'turn.start',
                  data: {
                    turnId: turn.turnId,
                    messageIds: turn.messages.map((m) => m.messageId),
                    startedBy: 'message',
                    startedAt: Date.now(),
                    anchor: turn.turnId,
                  },
                });
                let streamed = '';
                const ctx: PromptContext = {
                  type, sessionId, accountId, turnId: turn.turnId, spec, messages,
                  delta(text) {
                    if (!text) return;
                    streamed += text;
                    emit({
                      kind: 'message',
                      data: {
                        type: 'stream_event',
                        event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
                      },
                    });
                  },
                  assistant(text) {
                    streamed = text;
                    emit({
                      kind: 'message',
                      data: {
                        type: 'assistant',
                        message: { role: 'assistant', content: [{ type: 'text', text }] },
                      },
                    });
                  },
                  usage(data) {
                    emit({
                      kind: 'usage',
                      data: {
                        requestId: data.requestId ?? randomUUID(),
                        at: data.at ?? Date.now(),
                        scope: data.scope ?? 'main',
                        input: data.input ?? null,
                        output: data.output ?? null,
                        cacheRead: data.cacheRead ?? null,
                        cacheWrite: data.cacheWrite ?? null,
                        ...data,
                      },
                    });
                  },
                  settings(model, effort) {
                    emit({ kind: 'settings', data: { model, ...(effort !== undefined ? { effort } : {}) } });
                  },
                  ok(text) {
                    finish(turn.turnId, 'ok', text ?? streamed);
                  },
                  fail(code, message) {
                    finish(turn.turnId, 'error', undefined, fault(code, message ?? code).error);
                  },
                  exit(reason = 'crashed', error) {
                    activeTurn = undefined;
                    emit({ kind: 'exit', data: { reason, ...(error ? { error } : {}) } });
                  },
                  onInterrupt(fn) {
                    activeInterrupt.push(fn);
                  },
                };
                const handler: PromptHandler = takeHandler(type, accountId) ?? ((c) => {
                  c.assistant('ok');
                  c.ok('ok');
                });
                const failHandler = (e: unknown) => {
                  if (activeTurn === turn.turnId) {
                    finish(turn.turnId, 'error', undefined,
                      fault('INTERNAL', e instanceof Error ? e.message : String(e)).error);
                  }
                };
                try {
                  const result = handler(ctx);
                  if (result && typeof (result as Promise<void>).then === 'function') {
                    void Promise.resolve(result).catch(failHandler);
                  }
                } catch (e) {
                  failHandler(e);
                }
                if (opt.beforePromptReturn) await opt.beforePromptReturn();
              },
              async interrupt() {
                if (!activeTurn) return;
                const turnId = activeTurn;
                const callbacks = activeInterrupt;
                activeInterrupt = [];
                for (const fn of callbacks) {
                  try { fn(); } catch { /* ignore */ }
                }
                finish(turnId, 'interrupted');
              },
              async configure(patch: DriverPatch) {
                const fields: Awaited<ReturnType<DriverSession['configure']>> = {};
                if (patch.model !== undefined) fields.model = { effective: 'now', actual: patch.model };
                if (patch.effort !== undefined) fields.effort = { effective: 'now', actual: patch.effort ?? undefined };
                return fields;
              },
              async reply() { return { ok: false, reason: 'stale' }; },
              async inventory() { return structuredClone(inventory); },
              async close() {
                if (opt.failedStartClose) await opt.failedStartClose();
                closed = true;
                activeTurn = undefined;
                activeInterrupt = [];
              },
            };

            sessions.push({
              type, sessionId, accountId,
              get closed() { return closed; },
              emit: (event) => emitRaw(event),
              exit: (reason = 'crashed', error) => {
                activeTurn = undefined;
                emitRaw({ kind: 'exit', data: { reason, ...(error ? { error } : {}) } });
              },
            });
            // 接管前退出，返回的迟到句柄必须经 StartAttempt 清理。
            if (opt.failedStartClose) emitRaw({ kind: 'exit', data: { reason: 'crashed' } });
            return session;
          },
          async release() {},
          async dispose() {},
        };
      },
    } satisfies EngineAdapter;
  });

  const base = createHostTestRegistry(adapters);
  const registry = instrumentRegistry(base, counts);
  return {
    registry,
    counts,
    starts,
    prompts,
    sessions,
    plan(type, accountId, handler) {
      const k = key(type, accountId);
      const list = plans.get(k) ?? [];
      list.push(handler);
      plans.set(k, list);
    },
    failNextStart(type, code = 'ENGINE_UNAVAILABLE', message = '启动失败') {
      const list = startFailures.get(type) ?? [];
      list.push({ code, message });
      startFailures.set(type, list);
    },
    holdNextStart(type) {
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const promise = new Promise<void>((resolve) => { release = resolve; });
      const list = startGates.get(type) ?? [];
      list.push({ enter, promise, release });
      startGates.set(type, list);
      return { entered, release: () => release() };
    },
    dispose: () => base.dispose(),
  };
}
