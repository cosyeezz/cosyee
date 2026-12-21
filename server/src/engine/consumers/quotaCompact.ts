import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  AccountRef, CompactTarget, EngineCompaction, EngineMessage, EngineTurnEnd, QuotaCompactSnapshot, SendResult,
  SessionConfig, StopInfo,
} from '@cosyee/shared';
import { isCompactTarget } from '../../stops.js';
import type { NativeSessionRef } from '../contract.js';
import { isSessionIdleForRetry, type RetryIdleInput } from './idle.js';
import { cloneStop, type StopStore } from './stops.js';

const QUOTA_COMPACT_TIMEOUT_MS = 10 * 60_000;
const BUSY = '会话正在执行中，无法压缩';
const RETRY_BUSY = '会话正在执行中，无法重试';
const CHANGED = '停止记录已变更';
const UNAVAILABLE = '原账号已不可用或默认账号已改变';
const NO_SNAPSHOT = '服务重启时缺少压缩快照，请检查账号';
const RETRY = '【自动重试】上一次请求因额度用尽中断，现已恢复。请从中断处继续，不要重复已完成的步骤。';

/** 只供宿主落盘。binding/config 是协议投影，extra 保存投影不能表达的配置。 */
export interface QuotaCompactBinding {
  account: AccountRef;
  binding: QuotaCompactSnapshot['originalBinding'];
  config: SessionConfig;
  native?: NativeSessionRef;
  extra?: Record<string, unknown>;
}

export interface QuotaCompactEvents {
  /** 仅接本次直压的主回合。不能把子调用边界、其它轮的 restore 或普通 done 当作证明。 */
  end(result: EngineTurnEnd, boundary?: { stage?: EngineCompaction['stage']; parentToolUseId?: string }): void;
  stopped(reason: string): void;
}

/** 固定到同一个本机会话实例。异步操作在提交副作用之前也须核对实例。 */
export interface QuotaCompactSession {
  current(): boolean;
  /** 排空、交接、其它换号等返回 undefined。排除本次占用及其暂存消息。 */
  idle(): RetryIdleInput | undefined;
  /** 解析可用账号及实际配置。bound 只查原始绑定，账号被删后也能查。 */
  read(): QuotaCompactBinding | undefined;
  bound(): AccountRef | undefined;
  /** 校验同机同引擎、登录、停用和可用模型，返回工作目录。 */
  validate(target: CompactTarget, signal: AbortSignal): Promise<string | undefined>;
  /** 随实例持久化，按原值清理。legacy 只对已确认来自旧库的快照补全。 */
  journal: {
    write(value: string): void;
    read(): string | undefined;
    /** 按本实例和全文原子清理。true 代表已提交，旧 void 适配器还要读回确认。 */
    clear(expected: string): boolean | void;
    legacy?(snapshot: QuotaCompactSnapshot): QuotaCompactBinding | undefined;
  };
  /** cold 只反迁历史，不能加载驱动。返回迁移后的原生引用。 */
  migrate(mode: 'out' | 'back' | 'cold', snapshot: QuotaCompactSnapshot, original: QuotaCompactBinding,
    signal: AbortSignal): Promise<NativeSessionRef | void>;
  /** 同步订阅再启动，异步启动失败走 stopped。返回退订函数。 */
  startCompact(cwd: string, events: QuotaCompactEvents): () => void;
  stopTemporary(): Promise<void>;
  /** 无驱动修复原绑定形态、完整配置和缓存。迁移失败也要执行。 */
  restore(original: QuotaCompactBinding): Promise<void>;
  /** 持久阻止输入，直至安全修复。 */
  quarantine(): void;
  /** 投递期间仅可在同一实例、同一操作且没有现有隔离标记时创建，禁止轮换他人标记。 */
  quarantineIfCurrent?(stop: StopInfo, original: string): boolean;
  /** 宿主按本实例独立的修复凭据原子校验并解除。已误发或不能排除误发必须拒绝。 */
  clearQuarantine?(original: QuotaCompactBinding): boolean;
  resume(message: EngineMessage, original: QuotaCompactBinding, allowed: () => boolean): Promise<SendResult>;
  held(): Iterable<string>;
  release(messageId: string, allowed: () => boolean): Promise<void>;
}

export interface QuotaCompactOptions {
  stops: StopStore;
  session(id: string): QuotaCompactSession | undefined;
  quarantined(id: string): boolean;
  now?(): number;
  schedule?(id: string, ms: number, run: () => void): () => void;
  changed?(id: string): void;
}

/** 仅供宿主分流。已受理或清理未确认均不得自动重发。 */
export type QuotaCompactResult = { ok: true } | {
  ok: false; error: string; accepted?: true; cleanup?: 'unconfirmed';
};
type Result = QuotaCompactResult;
type Request = { target: CompactTarget } | { due: StopInfo };
type Phase = QuotaCompactSnapshot['phase'];
interface Run {
  id: string;
  session: QuotaCompactSession;
  original: StopInfo;
  expected: StopInfo;
  controller: AbortController;
  cancelled?: string;
  sending?: boolean;
  accepted?: boolean;
  journal?: string;
}

function failed(error: string): Result { return { ok: false, error }; }

function message(e: unknown, fallback = '压缩失败') {
  return (e instanceof Error ? e.message : String(e ?? '')).trim() || fallback;
}

function snapshotOf(original: QuotaCompactBinding, target: CompactTarget, phase: Phase): QuotaCompactSnapshot {
  return { phase, target, originalAccount: original.account.accountId,
    originalBinding: original.binding, originalConfig: original.config };
}

function valid(original: QuotaCompactBinding) {
  const { account, native, binding } = original;
  const object = (value: unknown) => value === undefined || (!!value && typeof value === 'object' && !Array.isArray(value));
  if (!object(original.extra) || !object(native) || !object(native?.extra) || !original.config?.model?.trim()) return false;
  if (!account?.machine?.trim() || !account.type?.trim() || !account.accountId?.trim()) return false;
  if (native && (!native.kind?.trim() || !native.id?.trim())) return false;
  return binding.kind === 'engine'
    ? binding.binding.engine === account.type
      && (binding.binding.accountId === undefined || binding.binding.accountId === account.accountId)
      && (!binding.binding.nativeId || binding.binding.nativeId === native?.id)
    : binding.kind === account.type && (!binding.boundAccount || binding.boundAccount === account.accountId);
}

function matches(session: QuotaCompactSession, original: QuotaCompactBinding) {
  const binding = original.binding;
  const explicit = binding.kind === 'engine' ? binding.binding.accountId : binding.boundAccount;
  return isDeepStrictEqual(session.read(), original)
    && isDeepStrictEqual(session.bound(), explicit ? original.account : undefined);
}

function schedule(_id: string, ms: number, run: () => void) {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** 借号期间独占三阶段记录，原账号续接时把终态处理权交还普通回合。 */
export class QuotaCompact {
  private readonly running = new Map<string, Run>();
  private readonly now: () => number;
  private recovery?: Promise<void>;
  private recovered = false;
  private unconfirmed?: Map<string, QuotaCompactSession>;
  private closing?: Promise<void>;
  private drained?: () => void;
  private pending = 0;

  constructor(private readonly options: QuotaCompactOptions) {
    this.now = options.now ?? Date.now;
  }

  isActive(id: string) {
    return !!this.running.get(id)?.session.current() || this.reserved(id);
  }

  private blocked(id: string) {
    const session = this.unconfirmed?.get(id);
    if (session) {
      try { if (session.current()) return true; } catch { return true; }
      this.unconfirmed!.delete(id);
    }
    return this.options.quarantined(id);
  }

  private reserved(id: string) {
    if (this.blocked(id)) return true;
    if (this.recovered) return false;
    const stop = this.options.stops.get(id);
    return stop?.state === 'compacting' || !!stop?.quotaCompact;
  }

  /** 仅供宿主在人工核验后调用。错误文案没有授权或封锁作用，解除本身也不投递。 */
  confirmRepair(id: string, original: QuotaCompactBinding, delivery: 'none' | 'unknown' | 'misdirected'): boolean {
    if (delivery !== 'none' || this.closing || this.running.has(id)) return false;
    try {
      const session = this.options.session(id);
      if (!session?.current() || !this.blocked(id) || !session.clearQuarantine) return false;
      const idle = session.idle();
      if (!idle || !isSessionIdleForRetry(id, idle) || !session.current()) return false;
      const stop = this.options.stops.get(id);
      if (stop?.state === 'compacting' || stop?.state === 'retrying' || stop?.quotaCompact
        || session.journal.read() !== undefined || !valid(original) || !matches(session, original)) return false;
      if (!session.clearQuarantine(structuredClone(original)) || !session.current() || this.options.quarantined(id)) return false;
      this.unconfirmed?.delete(id);
      return true;
    } catch { return false; }
  }

  /** 普通 turn.start 清 stop 和 turn.end 处理 stop/OK 前调用。压缩事件另走本次订阅。 */
  suppressTurn(id: string, kind: 'start' | 'stop' | 'ok') {
    const run = this.running.get(id);
    if (run?.session.current()) return !run.sending || kind === 'start';
    return this.reserved(id);
  }

  async execute(id: string, request: Request): Promise<Result> {
    if (this.closing || this.running.get(id)?.session.current() || this.blocked(id)) return failed(BUSY);
    // 恢复前的占用判断和请求校验之间没有回调，二者使用同一份 stop。
    const stop = this.options.stops.get(id);
    if (!this.recovered && (stop?.state === 'compacting' || stop?.quotaCompact)) return failed(BUSY);
    if (!stop) return failed('该会话没有停止记录');
    if (stop.state !== 'waiting' || stop.kind !== 'rate_limit' || stop.quotaCompact) {
      return failed('只有等待额度重置的会话可以压缩后继续执行');
    }
    const due = 'due' in request;
    if (due && (!isDeepStrictEqual(stop, request.due) || stop.onReset !== 'compact'
      || stop.retryAt === undefined || stop.retryAt > this.now() || (stop.error && stop.retryAt <= stop.at))) {
      return failed(CHANGED);
    }
    const session = this.options.session(id);
    if (!session?.current()) return failed('会话不存在');
    const target = due ? stop.onResetCompact : request.target;
    return this.claim(id, session, stop, async run => {
      if (!this.idle(run)) return failed(BUSY);
      if (!isCompactTarget(target)) {
        return this.fail(run, due ? '缺少压缩账号或模型' : '请选择压缩账号和模型');
      }
      return this.borrow(run, { account: target.account, model: target.model });
    });
  }

  interrupt(id: string) {
    const run = this.running.get(id);
    if (!run?.session.current()) return false;
    this.cancel(run, '压缩已取消');
    return true;
  }

  recover() {
    if (this.closing) return this.closing;
    return this.recovery ??= this.scan();
  }

  close() {
    if (this.closing) return this.closing;
    this.closing = this.pending ? new Promise<void>(resolve => { this.drained = resolve; }) : Promise.resolve();
    for (const run of this.running.values()) this.cancel(run, '服务正在关闭');
    return this.closing;
  }

  private cancel(run: Run, reason: string) {
    run.cancelled ??= reason;
    run.controller.abort();
  }

  private current(run: Run) {
    return run.session.current() && this.running.get(run.id) === run;
  }

  private hold(run: Run) {
    // 无法读取实例状态时保留原实例引用。恢复可读后，blocked 会剔除已失效实例。
    try { if (!run.session.current()) return; } catch { /* 只保留进程内保护。 */ }
    if (this.running.get(run.id) === run) (this.unconfirmed ??= new Map()).set(run.id, run.session);
  }

  private quarantine(run: Run) {
    try {
      if (!this.current(run) || this.blocked(run.id)) return;
      if (this.owns(run)) return run.session.quarantine();
    } catch { /* 落盘失败或归属不明，只保护仍占用的本实例。 */ }
    this.hold(run);
  }

  private settle(run: Run, result: Result): Result {
    const { session, id, journal } = run;
    if (!result.ok && run.accepted) result = { ...result, accepted: true };
    if (!journal) return result;
    try {
      // work 已跨 await。重新检查实例、隔离和快照，不能沿用最后一次投递许可。
      if (this.current(run) && !this.blocked(id) && !this.options.stops.get(id)?.quotaCompact && this.current(run)) {
        const cleared = session.journal.clear(journal);
        if (cleared !== false && this.current(run) && (cleared === true || session.journal.read() === undefined)) {
          return result;
        }
        this.hold(run);
      } else if (!run.accepted) return result; // 留待冷恢复的快照不能清理。
    } catch {
      // 不重试、不写 stop 或隔离表，也不把存储异常原文返回给调用方。
      this.hold(run);
    }
    if (!result.ok) return { ...result, cleanup: 'unconfirmed' };
    return { ok: false, accepted: true, cleanup: 'unconfirmed', error: '已续接但原件清理未确认，不可重发' };
  }

  private async claim(id: string, session: QuotaCompactSession, stop: StopInfo, work: (run: Run) => Promise<Result>) {
    const run: Run = { id, session, original: stop, expected: stop, controller: new AbortController() };
    const old = this.running.get(id);
    this.running.set(id, run);
    this.pending++;
    if (old) this.cancel(old, CHANGED);
    try {
      let result: Result;
      try {
        result = await work(run);
      } catch (e) {
        result = run.accepted ? failed(message(e, '续跑失败')) : this.fail(run, run.cancelled ?? message(e));
      }
      return this.settle(run, result);
    } finally {
      if (this.running.get(id) === run) this.running.delete(id);
      this.pending--;
      if (!this.pending) this.drained?.();
    }
  }

  private idle(run: Run) {
    const input = run.session.idle();
    return !!input && isSessionIdleForRetry(run.id, input);
  }

  private owns(run: Run) {
    return this.current(run) && isDeepStrictEqual(this.options.stops.get(run.id), run.expected);
  }

  private check(run: Run, busy = BUSY) {
    if (!run.session.current()) throw new Error(CHANGED);
    // 宿主判忙时也可能同步取消或改期。整条记录必须在回调返回后核对。
    const idle = this.idle(run);
    if (!this.owns(run)) throw new Error(CHANGED);
    if (run.cancelled) throw new Error(run.cancelled);
    if (!idle) throw new Error(busy);
  }

  private save(run: Run, next: StopInfo, busy?: string) {
    if (!this.owns(run)) throw new Error(CHANGED);
    this.options.stops.set(run.id, next);
    run.expected = next;
    // 推进操作前一起判忙。切回、失败落库不能被忙状态阻断。
    if (busy) this.check(run, busy);
    else if (!this.owns(run)) throw new Error(CHANGED);
  }

  private phase(run: Run, snapshot: QuotaCompactSnapshot) {
    const { error, ...rest } = run.original;
    const next: StopInfo = { ...rest, state: 'compacting', quotaCompact: snapshot };
    if (!isDeepStrictEqual(cloneStop(next), next)) throw new Error('压缩快照无效');
    this.save(run, next, snapshot.phase === 'switching-back' ? undefined : BUSY);
  }

  private waiting(run: Run, error?: string, keep?: QuotaCompactSnapshot) {
    const { quotaCompact, error: previous, ...stop } = run.original;
    this.save(run, { ...stop, state: 'waiting', ...(error && { error, at: this.now() }),
      ...(keep && { quotaCompact: keep }) }, error ? undefined : RETRY_BUSY);
  }

  private fail(run: Run, error: string, keep?: QuotaCompactSnapshot) {
    try {
      if (this.owns(run)) this.waiting(run, error, keep);
    } catch (e) {
      if (run.session.current() && run.expected.quotaCompact) this.quarantine(run);
      return failed(message(e));
    }
    return failed(error);
  }

  private async scan() {
    // 扫描时就固定实例，前一条反迁期间可能删除、复用下一条的 id。
    const pending = this.options.stops.list()
      .filter(({ sessionId, info }) => (info.quotaCompact || info.state === 'compacting')
        && !this.running.has(sessionId))
      .map(entry => ({ ...entry, session: this.options.session(entry.sessionId) }));
    for (const { sessionId: id, session, info } of pending) {
      if (this.closing) return;
      if (!session?.current() || this.running.has(id) || !isDeepStrictEqual(this.options.stops.get(id), info)) continue;
      await this.claim(id, session, info, async run => {
        const snapshot = info.quotaCompact;
        if (!snapshot) {
          this.quarantine(run);
          return this.fail(run, NO_SNAPSHOT);
        }
        let original: QuotaCompactBinding;
        try {
          const raw = run.journal = session.journal.read();
          const saved = raw === undefined
            ? { original: session.journal.legacy?.(snapshot), target: snapshot.target }
            : JSON.parse(raw) as { original: QuotaCompactBinding; target: CompactTarget };
          if (!saved.original || !valid(saved.original)
            || !isDeepStrictEqual(snapshotOf(saved.original, saved.target, snapshot.phase), snapshot)) {
            throw new Error(NO_SNAPSHOT);
          }
          original = saved.original;
        } catch {
          this.quarantine(run);
          return this.fail(run, NO_SNAPSHOT, snapshot);
        }
        return this.finish(run, original, snapshot.target, undefined, '服务重启已切回原账号，压缩已中断');
      });
    }
    this.recovered = true;
  }

  private async borrow(run: Run, target: CompactTarget) {
    const { session, controller } = run;
    const binding = session.read();
    if (!binding) return this.fail(run, '原账号不可用');
    if (!binding.config) return this.fail(run, '缺少原会话配置');
    if (binding.account.accountId === target.account) return this.fail(run, '请选择其它账号进行压缩');
    const raw = JSON.stringify({ original: binding, target });
    const { original } = JSON.parse(raw) as { original: QuotaCompactBinding };
    if (!valid(original) || !isDeepStrictEqual(binding, original)) return this.fail(run, '压缩快照无效');

    // StopStore 只接受旧协议白名单。先验证内部原件可读，才能发布切出标记。
    this.check(run);
    if (session.journal.read() !== undefined) {
      this.quarantine(run);
      return this.fail(run, '压缩快照无效');
    }
    // 写入被拒时不拥有任何可清理的原件。抛错也可能发生在提交之后，留证待核实。
    try {
      session.journal.write(raw);
    } catch (error) {
      try {
        if (this.current(run) && session.journal.read() !== undefined) this.hold(run);
      } catch { this.hold(run); }
      throw error;
    }
    run.journal = raw;
    if (session.journal.read() !== raw) return this.fail(run, '压缩快照无效');
    const out = snapshotOf(original, target, 'switching-out');
    this.phase(run, out);
    const cwd = await session.validate({ ...target }, controller.signal) ?? run.original.cwd;
    this.check(run);
    if (!cwd) return this.fail(run, '找不到会话的工作目录');
    if (!matches(session, original)) return this.fail(run, UNAVAILABLE);
    if (session.journal.read() !== raw) return this.fail(run, '压缩快照无效');

    let error: string | undefined;
    try {
      await session.migrate('out', structuredClone(out), structuredClone(original), controller.signal);
      this.check(run);
      this.checkTarget(session, original, target);
      this.phase(run, snapshotOf(original, target, 'compacting'));
      if (session.journal.read() !== raw) throw new Error('压缩快照无效');
      this.checkTarget(session, original, target);
      await this.compact(run, cwd);
      if (!this.owns(run)) throw new Error(CHANGED);
      this.checkTarget(session, original, target);
    } catch (e) {
      error = run.cancelled ?? message(e);
    }
    return this.finish(run, original, target, cwd, error);
  }

  private checkTarget(session: QuotaCompactSession, original: QuotaCompactBinding, target: CompactTarget) {
    const current = session.read();
    const account = { ...original.account, accountId: target.account };
    if (current?.config.model !== target.model || !valid(current) || !isDeepStrictEqual(current.account, account)
      || !isDeepStrictEqual(session.bound(), account)) throw new Error('压缩账号或模型不可用');
  }

  private async compact(run: Run, cwd: string) {
    let error: string | undefined;
    let settle!: () => void;
    const done = new Promise<void>(resolve => { settle = resolve; });
    const stopped = (reason: string) => {
      error ??= reason;
      settle();
    };
    const signal = run.controller.signal;
    const cancel = (this.options.schedule ?? schedule)(run.id, QUOTA_COMPACT_TIMEOUT_MS, () => stopped('压缩超时'));
    let off: (() => void) | undefined;
    signal.addEventListener('abort', settle);
    try {
      if (signal.aborted) throw new Error(run.cancelled);
      try {
        off = run.session.startCompact(cwd, {
          stopped(reason) {
            // 与旧 quota.failure 一致，同步到达的明确停止原因优先于通用终态。
            error = reason.trim() || '压缩失败';
            settle();
          },
          end(result, boundary) {
            if (result.outcome === 'interrupted') stopped('压缩已中断');
            else if (result.outcome !== 'ok') stopped('压缩失败');
            else if (boundary?.parentToolUseId || (result.compacted !== true && boundary?.stage !== 'restore')) {
              stopped('未收到压缩完成信号');
            } else settle();
          },
        });
      } catch (e) {
        stopped(message(e, '无法启动压缩'));
      }
      await done;
      if (run.cancelled || error) throw new Error(run.cancelled ?? error);
    } finally {
      signal.removeEventListener('abort', settle);
      try { cancel(); } finally { off?.(); }
    }
  }

  private intact(run: Run) {
    try { return run.session.journal.read() === run.journal; } catch { return false; }
  }

  private async finish(run: Run, original: QuotaCompactBinding, target: CompactTarget, cwd?: string, error?: string) {
    const { session } = run;
    if (!session.current()) return failed(CHANGED);
    const back = snapshotOf(original, target, 'switching-back');
    let persisted = false;
    try {
      this.phase(run, back);
      persisted = true;
    } catch (e) {
      // 无法写切回标记就只停临时进程、修复绑定，不跨账号复制历史。
      error = message(e);
    }

    let restored = original;
    let stopped = !cwd;
    let safe = false;
    try {
      if (!session.current()) return failed(CHANGED);
      if (cwd) {
        await session.stopTemporary();
        stopped = true;
      }
      if (!session.current()) return failed(CHANGED);
      const bound = session.bound();
      let native: NativeSessionRef | void = undefined;
      if (isDeepStrictEqual(bound, { ...original.account, accountId: target.account })) {
        if (persisted && this.owns(run)) {
          if (!this.intact(run)) error ??= '压缩快照无效';
          const cold = !!(error || run.cancelled);
          native = await session.migrate(cold ? 'cold' : 'back', structuredClone(back), structuredClone(original),
            cold ? new AbortController().signal : run.controller.signal);
        }
      } else if (!bound || isDeepStrictEqual(bound, original.account)) {
        // 切回落盘后、清快照前重启，磁盘可能已是反迁生成的新原生 id。
        const current = session.read();
        if (isDeepStrictEqual(current?.account, original.account)) native = current?.native;
      } else {
        // 第三方已写入其它绑定，旧流程无权修复它。
        this.quarantine(run);
        return this.fail(run, '切回原账号失败：' + UNAVAILABLE, run.expected.quotaCompact);
      }
      if (native) {
        if (!native.id || !native.kind || (original.native?.extra && !native.extra)) throw new Error(UNAVAILABLE);
        restored = structuredClone(original);
        restored.native = structuredClone(native);
        if (restored.binding.kind === 'engine') restored.binding.binding.nativeId = native.id;
      }
    } catch (e) {
      error = '切回原账号失败：' + message(e);
    }

    if (!session.current()) return failed(CHANGED);
    try {
      // 普通换号失败可能回滚到了临时号。即使迁移抛错也要独立修复原配置。
      try {
        await session.restore(structuredClone(restored));
      } finally {
        if (session.current()) {
          try { this.options.changed?.(run.id); } catch { /* 显示异常不改变恢复结果 */ }
        }
      }
      if (!session.current()) return failed(CHANGED);
      if (!matches(session, restored)) throw new Error(UNAVAILABLE);
      safe = stopped;
    } catch (e) {
      error = '切回原账号失败：' + message(e);
    }
    if (!session.current()) return failed(CHANGED);
    if (!this.intact(run)) {
      safe = false;
      error ??= '压缩快照无效';
    }
    if (!safe) this.quarantine(run);
    if (!this.owns(run)) return failed(CHANGED);
    error ??= run.cancelled;
    if (error || !safe || !cwd) return this.fail(run, error ?? UNAVAILABLE, safe ? undefined : run.expected.quotaCompact);
    return this.resume(run, restored, cwd, back);
  }

  private async resume(run: Run, original: QuotaCompactBinding, cwd: string, back: QuotaCompactSnapshot) {
    const { session } = run;
    const { kind, reason, attempts, retryAt, resetsAt } = run.original;
    // waiting、retrying 的通知和宿主的异步查询都可能再次改变实际绑定。
    const verified = () => {
      if (!this.current(run)) return false;
      try {
        // 读取原件时宿主也能看到另一连接新建的隔离标记。
        const intact = this.intact(run);
        if (this.blocked(run.id)) return false;
        if (intact && matches(session, original)) return true;
        if (run.journal && this.owns(run) && session.quarantineIfCurrent?.(structuredClone(run.expected), run.journal)) {
          return false;
        }
      } catch { /* 无法核实也要封住输入 */ }
      this.hold(run);
      return false;
    };
    const allowed = () => !run.cancelled && this.owns(run) && verified();
    let resuming = true;
    try {
      this.waiting(run);
      if (!verified()) return this.fail(run, UNAVAILABLE, back);
      this.save(run, {
        state: 'retrying', kind, reason, cwd, attempts: attempts + 1, at: this.now(),
        ...(retryAt !== undefined && { retryAt }), ...(resetsAt !== undefined && { resetsAt }),
      }, RETRY_BUSY);
      if (!verified()) return this.fail(run, UNAVAILABLE, back);
      run.sending = true;
      const sent = await session.resume({
        messageId: randomUUID(), source: 'system', content: [{ type: 'text', text: RETRY }],
      }, structuredClone(original), () => resuming && session.current() && this.idle(run) && allowed());
      if (sent.state !== 'started') throw new Error('续跑失败');
      run.accepted = true;
    } catch (e) {
      // 通知可能同时换掉 stop 和绑定。保留新 stop，也要守住被换回临时号的实例。
      if (session.current() && !verified()) return this.fail(run, UNAVAILABLE, back);
      throw e;
    } finally {
      resuming = false;
    }
    // 续接已被接收，后续的暂存投递异常不能再把原请求排回 waiting。
    if (!allowed()) return failed(run.cancelled ?? CHANGED);
    for (const messageId of session.held()) {
      if (!allowed()) return failed(run.cancelled ?? CHANGED);
      let releasing = true;
      try { await session.release(messageId, () => releasing && allowed()); }
      finally { releasing = false; }
    }
    return allowed() ? { ok: true } as const : failed(run.cancelled ?? CHANGED);
  }
}
