import { contextFork, type ContextForkPort, type ContextForkResult, type ContextForkSource } from '../../engine/runtime/contextFork.js';

import { scheduleNotes, validTokens, type NotesObservation } from './notesSchedule.js';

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
  prepare(sessionId: string, signal: AbortSignal, reason?: 'scheduled' | 'transition'): Promise<Prepared | 'skipped' | 'restricted'>;
  /** 同步核实 S1、原业务轮、绑定段及代次、快照与任务、权限、预算和独立身份。 */
  guard(job: Prepared): boolean;
  /** 持久 CAS：原件无未决、身份未用且水位仍有效才登记。旧在途/回执不明绝不返回 registered。 */
  register(source: ContextForkSource): Promise<'registered' | 'pending' | 'unknown'>;
  runtime?: ContextForkPort;
  /** 接入时按当前绑定读取同点快照。未接入的旧宿主仍由 prepare 决定是否触发。 */
  observe?(sessionId: string): NotesObservation;
  /** 同步 CAS：事务内核对已提交登记与当前会话绑定；不接受无身份的写入。 */
  saveWatermark?(source: ContextForkSource, tokens: number): boolean;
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

interface Level { segmentId: string; generation: number; baseline: number }

function sameBinding(a: NotesObservation | Level, b: ContextForkSource | NotesObservation) {
  return a.segmentId === b.segmentId && a.generation === b.generation;
}

function available(io: NotesForkIO) {
  const runtime = io.runtime;
  if (!runtime || typeof runtime.onUsage !== 'function' || typeof runtime.acquire !== 'function'
    || typeof runtime.authorize !== 'function' || typeof io.reconcile !== 'function'
    || typeof io.parse !== 'function' || typeof io.commitCandidate !== 'function'
    || typeof io.guard !== 'function' || typeof io.register !== 'function' || typeof io.prepare !== 'function') return false;
  return true;
}

function decisionFor(sample: NotesObservation, prior?: Level) {
  return scheduleNotes(sample, prior && sameBinding(prior, sample) ? prior.baseline : undefined);
}

interface Ownership { background: boolean; registering: boolean }

async function attempt(io: NotesForkIO, sessionId: string, signal: AbortSignal,
  levels: Map<string, Level>, transition: boolean | 'retry', current: () => boolean, owner: Ownership): Promise<Result> {
  const runtime = io.runtime;
  if (!runtime || !available(io)) return 'restricted';
  let sample: NotesObservation | undefined;
  let level: Level | undefined;
  let verified: (() => boolean) | undefined;
  let attempted: Receipt | undefined;
  let ownsRegistration = false;
  try {
    if (io.observe) {
      sample = { ...io.observe(sessionId) };
      const decision = decisionFor(sample, levels.get(sessionId));
      level = { segmentId: sample.segmentId, generation: sample.generation, baseline: decision.baseline };
      if (!current()) return 'aborted';
      levels.set(sessionId, level);
      // 后台 skipped 后强制补发也要按本轮水位重定所有权；普通屏障不凭空获得后台需求。
      if (!transition || transition === 'retry') owner.background = decision.due;
      if (!transition && !decision.due) return 'skipped';
    }
    const next = transition || sample ? await io.prepare(sessionId, signal, transition ? 'transition' : 'scheduled')
      : await io.prepare(sessionId, signal);
    if (next === 'skipped' || next === 'restricted') return next;
    const { snapshot, tail, timeoutMs } = next;
    const { turnId, segmentId, generation, contextRef, requestId, attemptId } = next.source;
    const source = Object.freeze({ sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId });
    const job = Object.freeze({ source, snapshot, tail, timeoutMs });
    const guard: NotesGuard = request => !signal.aborted && matches(source, request)
      && matches(source, snapshot.request) && io.guard(job) === true;
    if (signal.aborted) return 'aborted';
    if (sample && !sameBinding(sample, source)) return 'restricted';
    verified = () => guard(snapshot.request);
    if (next.source.sessionId !== sessionId || ![turnId, segmentId, requestId, attemptId, contextRef, tail]
      .every(value => typeof value === 'string' && value.trim().length > 0)
      || requestId === attemptId || !Number.isSafeInteger(generation) || generation < 0
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647
      || !guard(snapshot.request)) return 'restricted';
    if (signal.aborted) return 'aborted';
    owner.registering = true;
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
    if (settled === 'committed' && level && sample && validTokens(sample.tokens)) {
      try {
        if (levels.get(sessionId) === level && verified?.() && io.observe && sameBinding(level, io.observe(sessionId))
          && current() && (!io.saveWatermark || io.saveWatermark(attempted.source, sample.tokens)) && current()) {
          level.baseline = sample.tokens;
        }
      } catch { /* 水位保守不推进，不改变已经对账的发布结果。 */ }
    }
    if (settled === 'aborted' && attempted?.execution === 'restricted') return 'restricted';
    return settled === 'committed' || settled === 'aborted' ? settled : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 独立入口，不注册到主轮命令、接手、压缩或模型工具。跨进程互斥由持久登记保证。 */
export function createNotesFork(io: NotesForkIO) {
  const levels = new Map<string, Level>();
  const failures = new Map<string, { count: number; until: number }>();
  const active = new Map<string, Ownership & {
    controller: AbortController; dirty: boolean; settling: boolean; done: Promise<Result>; finish(result: Result): void;
    waiters: Set<(result: Result) => void>; cancelled: boolean;
  }>();
  const backoff = (id: string) => (failures.get(id)?.until ?? 0) > Date.now();
  function failed(id: string) {
    const count = Math.min(6, (failures.get(id)?.count ?? 0) + 1);
    failures.set(id, { count, until: Date.now() + 1_000 * 2 ** (count - 1) });
  }
  function start(sessionId: string, transition: boolean | 'retry'): Promise<Result> {
    if (!sessionId.trim()) return Promise.resolve('restricted');
    const current = active.get(sessionId);
    if (current) {
      if (transition) current.settling = true;
      else {
        current.dirty = true;
        // 脏标记只要求完成后重查。屏障在途时，只有确认达线的信号才接管。
        if (!current.background && io.observe) {
          try {
            if (decisionFor(io.observe(sessionId), levels.get(sessionId)).due) current.background = true;
          } catch { /* 无法确认时仍保留重查。 */ }
        }
      }
      return current.done;
    }
    if ((transition || io.observe) && backoff(sessionId)) return Promise.resolve('skipped');
    const controller = new AbortController();
    let resolve!: (result: Result) => void;
    const done = new Promise<Result>(accept => { resolve = accept; });
    const waiters = new Set<(result: Result) => void>();
    function finish(result: Result) {
      resolve(result);
      for (const notify of waiters) {
        try { notify(result); } catch { /* 单个订阅方不能阻断其他等待者。 */ }
      }
      waiters.clear();
    }
    const entry = { controller, dirty: false, settling: false, done, finish,
      background: !transition, registering: false, waiters, cancelled: false };
    active.set(sessionId, entry);
    const owns = () => active.get(sessionId) === entry;
    void Promise.resolve().then(async () => {
      let result: Result = 'unknown';
      try {
        let committed = false;
        do {
          entry.dirty = false;
          if (controller.signal.aborted) { result = 'aborted'; break; }
          if (transition) entry.settling = false;
          entry.registering = false;
          result = await attempt(io, sessionId, controller.signal, levels, transition, owns, entry);
          if (!owns()) return;
          // 屏障可能与尚未判断阈值的后台信号同拍。仅在未开叉时补一次强制准备。
          transition = result === 'skipped' && !transition && !committed && entry.settling ? 'retry' : false;
          if (result === 'committed') {
            committed = true;
            if (!controller.signal.aborted) failures.delete(sessionId);
          } else if (result !== 'skipped' && !controller.signal.aborted) failed(sessionId);
          // 只在安全完成后让 L3 重查未覆盖增量。失败、取消或不明不自动重试。
        } while ((transition || entry.dirty) && !controller.signal.aborted && (result === 'committed' || result === 'skipped'));
        if (committed && result === 'skipped') result = 'committed';
      } catch {
        result = 'unknown';
      } finally {
        if (owns()) {
          active.delete(sessionId);
          finish(result);
        }
      }
    });
    return done;
  }
  function detach(id: string, result: Result) {
    const entry = active.get(id);
    if (!entry) return;
    // 先分离再通知：abort 和等待结束回调都可能同步重入同一会话。
    active.delete(id);
    entry.controller.abort();
    entry.finish(result);
  }
  return {
    signal: (id: string) => start(id, false),
    joinOrStart: (id: string) => start(id, true),
    available: (id: string) => !!id.trim() && available(io),
    backoff,
    subscribe(id: string, finish: (result: Result) => void) {
      const done = start(id, true);
      const entry = active.get(id);
      if (!entry) {
        done.then(finish, () => finish('unknown'));
        return;
      }
      entry.waiters.add(finish);
      // 只释放本次任务的订阅；后台信号有独立所有权，混合取消不算全员超时。
      return (timeout: boolean) => {
        if (!entry.waiters.delete(finish) || active.get(id) !== entry) return;
        if (!timeout) entry.cancelled = true;
        if (entry.waiters.size) return;
        entry.settling = false;
        if (entry.background) return;
        if (!entry.cancelled) failed(id);
        detach(id, 'aborted');
      };
    },
    cancel(id: string) {
      // 已开始持久登记时不能推断撤销成功，仍由原任务对账。
      detach(id, active.get(id)?.registering ? 'unknown' : 'aborted');
    },
    forget(id: string) {
      levels.delete(id);
      failures.delete(id);
      detach(id, 'aborted');
    },
  };
}
