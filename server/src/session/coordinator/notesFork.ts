import { contextFork, type ContextForkPort, type ContextForkResult, type ContextForkSource } from '../../engine/runtime/contextFork.js';

// 与 L3 publish 的结构契约对齐，不加载原件服务。
interface NotesRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly bindingId: string;
  readonly generation: number;
  readonly contextRef: string;
  readonly requestId: string;
  readonly attemptId: string;
}
type NotesGuard = (request: NotesRequest) => boolean;
interface ReadPart { readonly text: string; readonly version: string; readonly endBytes: number }
interface NotesSnapshot extends ReadPart {
  readonly request: NotesRequest;
  readonly boundary: number | null; // 分界行起点（UTF-8 字节）
  readonly details: readonly (ReadPart & { readonly id: string })[];
}
interface NotesCandidate {
  lines: readonly { text: string; refs?: readonly ({ id: string } | { temp: string })[] }[];
  details: readonly ({ id: string; text: string } | { temp: string; text: string })[];
  gaps: readonly string[];
}
type Allocation = { temp: string; id: string; version: string };
type NotesOutcome =
  | { status: 'committed'; version: string; assigned: readonly Allocation[] }
  | { status: 'absent' | 'aborted' | 'conflict' | 'denied' | 'invalid' | 'restricted' | 'unknown' };

/** 只在编排内部使用。快照和尾部归 L3；登记与对账不传正文。 */
type Prepared = Readonly<{ source: ContextForkSource; snapshot: NotesSnapshot; tail: string; timeoutMs: number }>;
type Receipt = Readonly<{ source: ContextForkSource; execution?: ContextForkResult['status']; publication?: NotesOutcome['status'] }>;
type Result = 'skipped' | 'restricted' | 'committed' | 'aborted' | 'unknown';

export interface NotesForkIO {
  /** L3 按原件合并有效增量，复核读取权限、能力和预算后固定同点材料。无策略不触发。 */
  prepare(sessionId: string, signal: AbortSignal): Promise<Prepared | 'skipped' | 'restricted'>;
  /** 同步核实 S1、原业务轮、绑定段及代次、快照与任务、权限、预算和独立身份。 */
  guard(job: Prepared): boolean;
  /** 持久 CAS：原件无未决、身份未用且水位仍有效才登记。旧在途/回执不明绝不返回 registered。 */
  register(source: ContextForkSource): Promise<'registered' | 'pending' | 'unknown'>;
  runtime?: ContextForkPort;
  /** 仅 L3 能解析候选、校验范围和引用；发布事务内再次调用 guard。 */
  parse(text: string): NotesCandidate | null;
  commitCandidate(snapshot: NotesSnapshot, candidate: NotesCandidate, guard: NotesGuard): Promise<NotesOutcome>;
  /** 按原件查持久登记及发布凭据，七字段一致才核对执行与用量。无凭据不能推断未发送；
   * 只终结已证实的对应尝试，未知或仍在执行则保留占位。不得重发或重放提交。 */
  reconcile(sessionId: string, attempted?: Receipt): Promise<'committed' | 'aborted' | 'unknown'>;
}

function matches(source: ContextForkSource, request: NotesRequest) {
  return source.sessionId === request.sessionId && source.turnId === request.turnId
    && source.segmentId === request.bindingId && source.generation === request.generation
    && source.contextRef === request.contextRef && source.requestId === request.requestId
    && source.attemptId === request.attemptId;
}

async function attempt(io: NotesForkIO, sessionId: string, signal: AbortSignal): Promise<Result> {
  const runtime = io.runtime;
  if (!runtime || typeof runtime.onUsage !== 'function' || typeof runtime.acquire !== 'function'
    || typeof runtime.authorize !== 'function' || typeof io.reconcile !== 'function'
    || typeof io.parse !== 'function' || typeof io.commitCandidate !== 'function') return 'restricted';
  let attempted: Receipt | undefined;
  let ownsRegistration = false;
  try {
    const next = await io.prepare(sessionId, signal);
    if (next === 'skipped' || next === 'restricted') return next;
    const { snapshot, tail, timeoutMs } = next;
    const { turnId, segmentId, generation, contextRef, requestId, attemptId } = next.source;
    const source = Object.freeze({ sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId });
    const job = Object.freeze({ source, snapshot, tail, timeoutMs });
    const guard: NotesGuard = request => !signal.aborted && matches(source, request)
      && matches(source, snapshot.request) && io.guard(job) === true;
    if (signal.aborted) return 'aborted';
    if (next.source.sessionId !== sessionId || ![turnId, segmentId, requestId, attemptId, contextRef, tail]
      .every(value => typeof value === 'string' && value.trim().length > 0)
      || requestId === attemptId || !Number.isSafeInteger(generation) || generation < 0
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647
      || !guard(snapshot.request)) return 'restricted';
    attempted = { source };
    const registered = await io.register(source);
    if (registered === 'registered') {
      ownsRegistration = true;
      // L4 在取得句柄前后都同步调用同一复核口。
      const result = await contextFork({ ...source, tail, signal, timeoutMs }, {
        authorize: (s, t) => runtime.authorize(s, t) === true && guard(snapshot.request),
        acquire: s => runtime.acquire(s),
        onUsage: runtime.onUsage.bind(runtime),
        onProgress: runtime.onProgress?.bind(runtime),
      });
      attempted = { source, execution: result.status };
      if (result.status === 'ok' && guard(snapshot.request)) {
        const candidate = io.parse(result.candidate);
        if (candidate && guard(snapshot.request)) {
          const outcome = await io.commitCandidate(snapshot, candidate, guard);
          attempted = { ...attempted, publication: outcome.status };
        }
      }
    } else if (registered === 'pending') {
      // 对账已有登记，不得把本次尚未登记的身份当成旧请求。
      attempted = undefined;
    }
  } catch {
    // 准备阶段还没有登记，不能以 S1 为键去领取旧回执。
    if (!attempted) return 'unknown';
    // 登记或提交抛错也可能已落盘。只查凭据，不推断失败、不再发一次。
  }
  try {
    // 无身份只允许查旧登记，不允许把旧登记的结果发给当前调用方。
    const settled = await io.reconcile(sessionId, attempted);
    if (!ownsRegistration || !attempted || attempted.execution === 'unknown') return 'unknown';
    if (settled === 'committed' && attempted.execution !== 'ok') return 'unknown';
    if (settled === 'aborted' && attempted?.execution === 'restricted') return 'restricted';
    return settled === 'committed' || settled === 'aborted' ? settled : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 独立入口，不注册到主轮命令、接手、压缩或模型工具。跨进程互斥由持久登记保证。 */
export function createNotesFork(io: NotesForkIO) {
  const active = new Map<string, { controller: AbortController; dirty: boolean; done: Promise<Result> }>();
  function signal(sessionId: string): Promise<Result> {
    if (!sessionId.trim()) return Promise.resolve('restricted');
    const current = active.get(sessionId);
    if (current) {
      current.dirty = true;
      return current.done;
    }
    const controller = new AbortController();
    const done = Promise.resolve().then(async () => {
      try {
        let result: Result;
        let committed = false;
        do {
          entry.dirty = false;
          if (controller.signal.aborted) return 'aborted' as const;
          result = await attempt(io, sessionId, controller.signal);
          if (result === 'committed') committed = true;
          // 只在安全完成后让 L3 重查未覆盖增量。失败、取消或不明不自动重试。
        } while (entry.dirty && !controller.signal.aborted && (result === 'committed' || result === 'skipped'));
        return committed && result === 'skipped' ? 'committed' : result;
      } finally {
        active.delete(sessionId);
      }
    });
    const entry = { controller, dirty: false, done };
    active.set(sessionId, entry);
    return done;
  }
  return { signal, cancel(sessionId: string) { active.get(sessionId)?.controller.abort(); } };
}
