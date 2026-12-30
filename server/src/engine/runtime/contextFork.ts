import type { EngineUsage } from '@cosyee/shared';
import { DEFAULT_FORK_CLOCK, emptyOutput, forkProgress, type ForkClock, type PartialOutput } from './forkProgress.js';
export { DEFAULT_FORK_CLOCK, type ForkClock } from './forkProgress.js';

export type ContextForkSource = Readonly<{
  sessionId: string;
  turnId: string;
  segmentId: string;
  generation: number;
  /** 适配器持有的不可变原生快照引用，不是可随父会话移动的游标。 */
  contextRef: string;
  requestId: string;
  attemptId: string;
}>;

export type ContextForkRequest = ContextForkSource & Readonly<{
  tail: string;
  signal: AbortSignal;
  /** 仅传 timeoutMs 沿用旧单窗口；clock 优先，两者均省略使用标准三段时钟。 */
  timeoutMs?: number;
  clock?: ForkClock;
}>;

// requestId 是实际模型请求键，独立于外层分叉身份；修正仍用同一键，不能累加快照。
export type ContextForkUsage = Omit<EngineUsage, 'scope' | 'turnId' | 'toolUseId'>;

export type ForkEvent =
  | { kind: 'text'; snapshot: string }
  /** 仅受信的新增思考内容可续期，旧 snapshot 不是增量证明。 */
  | { kind: 'thinking'; delta?: string; snapshot?: string }
  | { kind: 'heartbeat' | 'tool_args' | 'tool_result' | 'control'; snapshot?: string }
  | { kind: 'tool_call' | 'approval' | 'native' | 'write' | 'message' | 'side_effect'; snapshot?: string };

export interface ContextForkHost {
  readonly signal: AbortSignal;
  /** 驱动帧须在任何执行、审批或转发前同步交给宿主。无动作执行返回通道。 */
  event(frame: ForkEvent): void;
  /** 所有动作必须在执行前经过此口；无宿主执行、审批或父事件转发句柄。 */
  allow(action: 'tool' | 'native' | 'write' | 'message' | 'approval' | 'mainEvent'): false;
  usage(value: ContextForkUsage): void;
}

export interface ContextForkPort {
  onProgress?(source: ContextForkSource, delta: string): void;
  /** 可信编排侧同步复核当前来源、授权、预算、独立身份和尾部对应的快照。 */
  authorize(source: ContextForkSource, tail: string): boolean;
  /** 只认已验证运行模式。同步取得一次性独立句柄，不发送、不切父绑定。
   * 不能证明同点正常续发前缀（含账号、模型、推理、工具顺序与配对历史）、
   * 原生动作执行前可拒绝、事件与回收隔离时返回 null。禁止从普通 fork 推导。 */
  acquire(source: ContextForkSource): {
    readonly source: ContextForkSource;
    readonly mode: 'same-point-isolated-text';
    send(tail: string, host: ContextForkHost): Promise<string>;
    /** 同步脱离并启动独立回收；不依赖 send settle。 */
    release(): void;
  } | null;
  /** 按实际请求键核对持久来源映射并覆盖。失败须抛错或拒绝；迟到修正仍由原口持久追踪。 */
  onUsage(source: ContextForkSource, usage: ContextForkUsage): void | Promise<void>;
}

export type ContextForkResult =
  | { status: 'restricted'; reason: 'invalid' | 'unsupported' | 'unauthorized' | 'source' }
  | { status: 'cancelled' | 'timeout'; partial: PartialOutput }
  | { status: 'denied' | 'failed' | 'unknown' }
  | { status: 'ok'; candidate: string };

function present(value: string) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function freezeForkSource(value: ContextForkSource): ContextForkSource | null {
  const { sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId } = value;
  if (![sessionId, turnId, segmentId, contextRef, requestId, attemptId].every(present)
    || requestId === attemptId || !Number.isSafeInteger(generation) || generation < 0) return null;
  return Object.freeze({ sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId });
}

function validMs(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0;
}

function readClock(clock: ForkClock): ForkClock | null {
  if (!clock || typeof clock !== 'object') return null;
  const proto = Object.getPrototypeOf(clock);
  if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(clock).length !== 3) return null;
  const { preTextIdleMs, postTextIdleMs, hardLimitMs } = Object.getOwnPropertyDescriptors(clock);
  if (!validMs(preTextIdleMs?.value) || !validMs(postTextIdleMs?.value) || !validMs(hardLimitMs?.value)) return null;
  return { preTextIdleMs: preTextIdleMs.value, postTextIdleMs: postTextIdleMs.value, hardLimitMs: hardLimitMs.value };
}

export async function contextFork(request: ContextForkRequest, port?: ContextForkPort): Promise<ContextForkResult> {
  const started = performance.now();
  const { tail, signal, timeoutMs, clock } = request;
  const source = freezeForkSource(request);
  if (!source || !present(tail) || !signal || (timeoutMs !== undefined && !validMs(timeoutMs))) {
    return { status: 'restricted', reason: 'invalid' };
  }
  const policy = clock === undefined ? timeoutMs ?? DEFAULT_FORK_CLOCK : readClock(clock);
  if (policy === null) {
    return { status: 'restricted', reason: 'invalid' };
  }
  if (signal.aborted) return { status: 'cancelled', partial: emptyOutput };
  if (!port || typeof port.onUsage !== 'function') return { status: 'restricted', reason: 'unsupported' };
  let lease: ReturnType<ContextForkPort['acquire']>;
  try {
    if (port.authorize(source, tail) !== true) return { status: 'restricted', reason: 'unauthorized' };
    lease = port.acquire(source);
  } catch {
    return { status: 'restricted', reason: 'source' };
  }
  if (!lease || typeof lease.release !== 'function') return { status: 'restricted', reason: 'unsupported' };

  let result: ContextForkResult;
  try {
    result = await run(lease, source, tail, signal, policy, started, port);
  } catch {
    result = { status: 'failed' };
  }
  try { lease.release(); } catch {
    if (!('partial' in result)) return { status: 'failed' };
  }
  return result;
}

async function run(lease: NonNullable<ReturnType<ContextForkPort['acquire']>>, source: ContextForkSource,
  tail: string, signal: AbortSignal, clock: ForkClock | number, started: number, port: ContextForkPort): Promise<ContextForkResult> {
  const { sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId } = source;
  const controller = new AbortController();
  let finish!: (result: ContextForkResult) => void;
  const stopped = new Promise<ContextForkResult>(resolve => { finish = resolve; });
  function stop(status: 'cancelled' | 'timeout' | 'denied' | 'unknown') {
    if (controller.signal.aborted) return;
    const partial = progress.close();
    finish(status === 'timeout' || status === 'cancelled' ? { status, partial } : { status });
    controller.abort();
  }
  const cancel = () => stop('cancelled');
  const progress = forkProgress(clock, () => stop('timeout'), delta => port.onProgress?.(source, delta), started);
  try {
    if (lease.mode !== 'same-point-isolated-text' || typeof lease.send !== 'function') {
      return { status: 'restricted', reason: 'unsupported' };
    }
    const send = lease.send.bind(lease);
    const report = port.onUsage.bind(port);
    const sameSource = () => {
      const pinned = lease.source;
      return pinned && pinned.sessionId === sessionId && pinned.turnId === turnId && pinned.segmentId === segmentId
        && pinned.generation === generation && pinned.contextRef === contextRef
        && pinned.requestId === requestId && pinned.attemptId === attemptId;
    };
    if (!sameSource()) return { status: 'restricted', reason: 'source' };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) return { status: 'cancelled', partial: emptyOutput };
    // 仅等待已上报的写入，不拿执行完成代替计量结算；终态仍由持久对账判定。
    let writing = 0;
    let drained: Promise<void>;
    let drain: () => void;
    const host: ContextForkHost = {
      signal: controller.signal,
      allow() { stop('denied'); return false; },
      event(frame) {
        if (controller.signal.aborted) return;
        switch (frame?.kind) {
          case 'text': return progress.output(frame.snapshot);
          case 'thinking': return progress.thinking(frame.delta);
          case 'heartbeat': case 'tool_args': case 'tool_result': case 'control': return;
          // 含工具调用、审批、原生动作及任何未识别的新事件，禁止退化为普通文本。
          default: return stop('denied');
        }
      },
      usage(value) {
        try {
          const { requestId, at, model, input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, amounts, estimated, final } = value;
          if (!present(requestId) || requestId === source.requestId || requestId === source.attemptId) return stop('unknown');
          const receipt = report(source, { requestId, at, model, input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, amounts, estimated, final });
          if (receipt !== undefined) {
            if (writing++ === 0) drained = new Promise<void>(resolve => { drain = resolve; });
            void Promise.resolve(receipt).then(result => {
              if (result !== undefined) stop('unknown');
            }, () => stop('unknown')).finally(() => { if (--writing === 0) drain(); });
          }
        } catch { stop('unknown'); }
      },
    };
    Object.freeze(host);
    // acquire 期间可能撤权、换绑或取消。最后复核到发送之间不让出执行权。
    try {
      if (port.authorize(source, tail) !== true) return { status: 'restricted', reason: 'unauthorized' };
    } catch { return { status: 'restricted', reason: 'unauthorized' }; }
    if (signal.aborted) return { status: 'cancelled', partial: emptyOutput };
    if (!sameSource()) return { status: 'restricted', reason: 'source' };
    if (progress.expired()) return stopped;
    const sent = send(tail, host).then<ContextForkResult>(async candidate => {
      if (controller.signal.aborted || progress.expired()) return stopped;
      progress.endText(); // 排空不再受正文空闲时限约束，仍可独立取消。
      while (writing && !controller.signal.aborted) await Promise.race([drained, stopped]);
      return typeof candidate === 'string' ? { status: 'ok', candidate } : { status: 'failed' };
    });
    const result = await Promise.race([stopped, sent]);
    return controller.signal.aborted || progress.expired() ? await stopped : result;
  } catch {
    return controller.signal.aborted || progress.expired() ? await stopped : { status: 'failed' };
  } finally {
    progress.close();
    signal.removeEventListener('abort', cancel);
  }
}
