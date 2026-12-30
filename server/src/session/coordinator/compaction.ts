import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CompressionProgress, EngineCompaction, EngineErrorCode, MainEngineId } from '@cosyee/shared';

/** 未完成的一次压缩。每会话最多一条，先落盘再动作，重启后据此接着做。 */
export interface CompactionRecord {
  id: string;
  origin: 'manual' | 'request' | 'threshold' | 'native' | 'quota';
  stage: 'waiting' | 'check' | 'compact' | 'inject';
  attempt: number;
  /** 模型写的接力重点 */
  focus?: string;
  /** 用户手动压缩时附带的重点 */
  userFocus?: string;
  /** 压缩后自动续接原来的工作 */
  resume: boolean;
  startedAt: number;
  /** 本次压缩命令的发出时间，查完成证据用 */
  callAt?: number;
  /** 轮换原生会话的引擎用它区分本次摘要与上次尚未消费的摘要。 */
  previousNativeId?: string;
  /** 仅存于内部压缩记录：终态已认领，引用仍等载体消费。 */
  terminalClaimed?: true;
  /** 仅普通 inject；与原记录同笔写入。无续接时不建 delivery，队尾仍由原信箱持有。 */
  work?: { released: boolean; delivery?: CompactDelivery };
  /** 进入带回时的绑定；轮换后的编号不能从命令前快照推断。 */
  completedBinding?: { engine: MainEngineId; accountId: string; nativeId?: string };
  /** 发命令时的引用，仅供核对，带回内容始终读现状。 */
  snapshot?: {
    engine: MainEngineId; accountId: string; model?: string; effort?: string; nativeId?: string;
    queueMessageIds: string[]; backgroundTaskIds: string[]; delegateConversationIds: string[];
    unreadResultIds: string[]; notesPath?: string;
  };
  before?: number;
  after?: number;
}

/** 只存业务身份，不存回调、许可或队列副本。首次调用前必须先提交消息编号。 */
export type CompactDelivery = ({ kind: 'auto' } | { kind: 'interrupted'; turnId: string }) & {
  messageId: string;
  state: 'unaccepted' | 'accepted' | 'unknown';
};

type CompactStep = { kind: 'prepare' | 'release' | 'notify' }
  | { kind: 'verify' | 'reconcile'; messageId: string; turnId?: string };

/** 仅判定下一步，不是执行许可。每次重读并核对原记录、绑定代次、旧在途及占用。
 * verify 也须先查原输入和回执，确定未受理后重新获准；未知只能对账。
 * 旧轮先走专用恢复头，不能先把普通队尾放走。released 指全部必要解扣已确认。
 */
export function nextCompactWork(record: CompactionRecord): CompactStep | undefined {
  if (record.stage !== 'inject' || record.origin === 'native' || record.origin === 'quota' || record.terminalClaimed) return;
  const { work } = record;
  if (!work) return { kind: 'prepare' };
  const d = work.delivery;
  if (d && d.state !== 'accepted') {
    if (d.kind === 'auto' && !work.released && d.state === 'unaccepted') return { kind: 'release' };
    return { kind: d.state === 'unaccepted' ? 'verify' : 'reconcile', messageId: d.messageId,
      ...(d.kind === 'interrupted' ? { turnId: d.turnId } : {}) };
  }
  return { kind: work.released ? 'notify' : 'release' };
}

/** SQLite 的 JSON 不保留内存快照里的可选 undefined 字段。 */
export function sameCompactRecord(saved: unknown, record: CompactionRecord): boolean {
  return isDeepStrictEqual(saved, record) || isDeepStrictEqual(saved, JSON.parse(JSON.stringify(record)));
}

export interface CompactionIO {
  read(): CompactionRecord | undefined;
  snapshot(): NonNullable<CompactionRecord['snapshot']>;
  binding(): NonNullable<CompactionRecord['completedBinding']>;
  write(record: CompactionRecord | null): void;
  running(): boolean;
  steerable(): boolean;
  /** 排空、等待重启或关闭：不推进阶段，保留记录 */
  suspended(): boolean;
  /** 到线、模型请求的压缩是否允许（交接、排空期间不允许） */
  allowed(origin?: CompactionRecord['origin']): boolean;
  /** 把已在排队的消息一并暂存 */
  holdQueued(): void;
  /** 解除上次留下的暂存，不主动开回合 */
  unhold(): void;
  compact(focus: string | undefined): Promise<void>;
  interrupt(): Promise<void>;
  /** 引擎自己的历史里，since 之后是否已有压缩完成的证据 */
  completed(since: number): Promise<boolean>;
  rotation?: { current(): string | undefined; completed(previous?: string): boolean };
  /** 把要带回的内容放进第一条暂存消息并放行；没有暂存且 resume 为真时发续接。返回是否会有后续回合 */
  /** 仅解扣前失败可拒绝；成功后续接异常不得重放解扣。 */
  deliver(record: CompactionRecord, retry?: boolean): Promise<boolean | undefined>;
  deliveryEpoch?(): number;
  /** 按对象固定原实例和绑定代次，终态副本继承同一许可。 */
  pinRecord?(record: CompactionRecord, prior?: CompactionRecord): void;
  compareWrite?(record: CompactionRecord, next: CompactionRecord | null): boolean | 'consumed';
  ownsDelivery?(record: CompactionRecord): boolean;
  admitDelivery?(record: CompactionRecord): boolean;
  sameOwner?(prior: CompactionRecord, next: CompactionRecord): boolean;
  retryAllowed?(record: CompactionRecord, epoch?: number): boolean;
  retryPaused?(record: CompactionRecord): void;
  /** 回合中途由引擎自己压缩后，把内容插进当前回合 */
  steerContext(record: CompactionRecord): Promise<void>;
  /** 原样放行暂存消息，返回是否有消息被放行 */
  release(): Promise<boolean>;
  publish(progress: CompressionProgress): void;
  /** 流程结束且没有后续回合 */
  settled(ok: boolean, origin?: CompactionRecord['origin']): void;
  now(): number;
}

export interface CompactionTurnEnd {
  ok: boolean;
  interrupted: boolean;
  compacted: boolean;
  code?: EngineErrorCode;
}

export const COMPACT_ATTEMPTS = 3;
/** 比运行时看门狗（10 分钟）稍长，只兜它没有收尾的情况 */
export const COMPACT_LIMIT_MS = 11 * 60_000;
const STOP_WAIT_MS = 30_000;

const WINDOW_LINE = 0.9;
const NATIVE_LINE = 0.95;

/** 兜底线：窗口的九成，且要赶在引擎自己的压缩线之前 */
export function compactLine(window: number, compactAt?: number | null): number {
  return Math.min(window * WINDOW_LINE, compactAt ? compactAt * NATIVE_LINE : Infinity);
}

/** 这些错误重试也不会好，直接放弃 */
const hopeless = (code?: EngineErrorCode) =>
  code === 'QUOTA_EXCEEDED' || code === 'RATE_LIMITED' || code === 'AUTH_REQUIRED';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)) || '未知错误';

/**
 * 主会话的压缩流程，五种来源共用：等待安全点（waiting）→ 压缩（compact）→ 带回引用（inject）。
 * 只由引擎事件和计时器推进，不解析引擎输出；发送、暂存和投递交给 io。
 */
export class Compaction {
  private record?: CompactionRecord;
  private timer?: ReturnType<typeof setTimeout>;
  /** 正在收尾的那次尝试，避免失败事件和回合结束各处理一遍 */
  private settling = 0;
  /** 已压完，等当前回合结束再带回内容 */
  private finishing = false;
  /** 异步放行和续接尚在执行时，解扣通知可能同步重入。 */
  private delivering?: CompactionRecord;
  private retry?: { record: CompactionRecord; epoch?: number; attempts: number; waiting: boolean };
  private armed = true;
  private used = 0;
  private closed = false;
  private failure?: string;
  /** 磁盘仍有已结束的记录，本实例不能恢复它。 */
  private pendingClear?: CompactionRecord;
  /** 仅沿本次 save 链传递成功落盘的原件，不在写失败后重新读库认领。 */
  private readonly persisted = new WeakMap<CompactionRecord, CompactionRecord>();

  matchesPersisted(saved: unknown, record: CompactionRecord): boolean {
    const prior = this.persisted.get(record);
    return sameCompactRecord(saved, record) || (!!prior && prior !== record && sameCompactRecord(saved, prior));
  }

  persistedAs(record: CompactionRecord, next: CompactionRecord | null): void {
    if (next) this.persisted.set(record, next);
    else this.persisted.delete(record);
  }

  constructor(private readonly io: CompactionIO) {}

  /** 占住发送的阶段。inject 只等一条消息捎带，不占 */
  get active(): boolean { return !!this.record && this.record.stage !== 'inject'; }
  /** 等待带回的记录；有值时下一条消息要带上内容 */
  get injecting(): CompactionRecord | undefined {
    return this.record?.stage === 'inject' ? this.record : undefined;
  }

  start(origin: 'manual' | 'threshold' | 'quota', focus?: string): void {
    if (this.closed || this.retry || this.delivering || !this.io.allowed(origin)) return;
    if (this.active) {
      if (focus) this.save({ userFocus: [this.record!.userFocus, focus].filter(Boolean).join(' ') });
      return;
    }
    const running = origin !== 'quota' && this.io.running();
    if (!this.open(origin, { userFocus: focus || undefined, resume: running })) return;
    if (!running) this.advance(() => this.compact());
  }

  /** 模型调用 request_compaction。本轮结束后再压缩 */
  request(focus: string): boolean {
    if (this.closed || this.retry || this.delivering || !this.io.allowed('request')) return false;
    if (this.active) {
      if (focus) this.save({ focus });
      return true;
    }
    return !!this.open('request', { resume: true, focus: focus || undefined });
  }

  usage(used: number, window: number, compactAt?: number | null): void {
    this.used = used;
    if (this.active || window <= 0) return;
    if (used < compactLine(window, compactAt)) { this.armed = true; return; }
    // 压完仍在线上时不反复压，等用量降下来再说。
    if (!this.armed) return;
    this.start('threshold');
  }

  /** 引擎的压缩事件。流程外的都算引擎自己压缩 */
  compaction(data: EngineCompaction, at: number, handled = false): void {
    // 迟到的原生事件也会发布终态，不能让它撤掉尚未解扣的宿主许可。
    if (this.closed || this.retry || this.delivering || (this.injecting && !this.injecting.terminalClaimed &&
        this.injecting.origin !== 'native' && this.injecting.origin !== 'quota')) return;
    const record = this.active ? this.record! : undefined;
    if (record?.stage === 'compact') {
      if (record.callAt && at < record.callAt) return;
      if (data.phase === 'done') this.compacted(data.afterTokens ?? undefined);
      else if (data.phase === 'failed') {
        this.failure = data.error?.message;
        if (!this.io.running()) this.advance(() => this.settle());
      }
      return;
    }
    // 等待安全点时引擎先压了：不再压第二次。
    if (record) {
      if (data.phase === 'done') this.compacted(data.afterTokens ?? undefined);
      return;
    }
    if (data.phase === 'running') {
      this.notify({ origin: 'native', phase: 'compact', startedAt: at, before: this.used || undefined });
      return;
    }
    if (data.phase === 'failed') {
      this.notify({ origin: 'native', phase: 'failed', startedAt: at, error: data.error?.message ?? '压缩失败' });
      return;
    }
    this.notify({ origin: 'native', phase: 'done', startedAt: at, before: this.used || undefined,
      after: data.afterTokens ?? undefined });
    if (handled) return;
    const next = this.open('native', { stage: 'inject', after: data.afterTokens ?? undefined }, false);
    if (next && this.io.running() && this.io.steerable()) this.advance(async () => {
      // 压缩已报完成，插话失败就留给下一条消息带回，不能再收尾一次。
      try { await this.io.steerContext(next); }
      catch (error) { console.warn('压缩后插话失败', message(error)); }
    });
  }

  /** 返回真表示这是流程内的回合，不对外报告 */
  turnEnd(info: CompactionTurnEnd): boolean {
    const { record } = this;
    if (!record || this.closed) return false;
    if (this.io.suspended()) {
      if (info.compacted && record.stage !== 'inject') this.save({ stage: 'inject' });
      return false;
    }
    if (record.stage === 'inject') {
      if (!this.finishing) return false;
      this.advance(() => this.inject());
      return true;
    }
    if (info.compacted) { this.compacted(); return true; }
    if (record.stage === 'compact') {
      if (hopeless(info.code)) this.abandon('账号额度或登录状态不允许压缩');
      else this.advance(() => this.settle());
      return true;
    }
    if (hopeless(info.code) || !info.ok) {
      this.abandon('回合出错，未压缩');
      return false;
    }
    this.advance(() => this.compact());
    return true;
  }

  /** 带内容的那条消息已送达 */
  delivered(id: string, expected = this.record): void {
    if (expected && expected === this.record && expected.id === id && expected.stage === 'inject') this.clear();
  }

  private compareWrite(record: CompactionRecord, next: CompactionRecord | null): boolean | 'consumed' {
    if (this.io.compareWrite) return this.io.compareWrite(record, next);
    if (this.io.ownsDelivery?.(record) === false || !this.matchesPersisted(this.io.read(), record)) return false;
    this.io.write(next);
    this.persistedAs(record, next);
    return true;
  }

  get retryPending() { return !!this.retry; }

  /** 用户中断。暂存消息由调用方在中断之后放行 */
  cancel(): boolean {
    const pending = this.retry?.record ?? this.delivering;
    if (pending?.terminalClaimed) return false;
    if (!this.active && !pending) return false;
    if (pending) {
      clearTimeout(this.timer);
      const record = pending;
      this.delivering = undefined;
      this.retry = undefined;
      let owned = false;
      try {
        if (this.record === record && record.stage === 'inject') {
          owned = this.compareWrite(record, null) === true;
        }
      }
      catch (error) { console.warn('取消时核对压缩记录失败', message(error)); }
      // 不经过 clear：既不能二次删除，也不能留下无条件清库重试。
      if (this.record === record) this.record = undefined;
      this.pendingClear = undefined;
      if (!owned) this.io.retryPaused?.(record);
      this.notify({ origin: record.origin, startedAt: record.startedAt, before: record.before, phase: 'failed',
        error: owned ? '已取消' : '压缩许可已失效', ...(record.attempt > 1 ? { attempt: record.attempt } : {}) });
      return owned;
    }
    this.finish('已取消');
    return true;
  }

  /** 会话已回退，等着带回的内容作废 */
  reset(): void {
    if (this.active) this.finish('已取消');
    else if (this.record) this.clear();
  }

  /** 加载会话或解除等待重启后接着做 */
  recover(): void {
    if (this.closed || this.io.suspended()) return;
    if (!this.record && this.pendingClear) {
      if (this.clear(this.pendingClear)) this.io.unhold();
      return;
    }
    const fresh = !this.record;
    const record = this.record ??= this.io.read();
    if (!record) { this.io.unhold(); return; }
    if (fresh) {
      this.io.pinRecord?.(record);
      this.persisted.set(record, record);
    }
    // 历史 check 和 waiting 一样，只等安全点。
    if (fresh && (record.stage === 'inject' || record.snapshot)) {
      try {
        const injecting = record.stage === 'inject';
        const saved = injecting ? record.completedBinding : record.snapshot;
        const current = this.io.binding();
        // 只在核对命令是否完成时允许原生轮换。借号切回仅豁免账号差异。
        if (!saved || !saved.accountId || saved.engine !== current.engine || (record.origin !== 'quota' && saved.accountId !== current.accountId) ||
          (injecting ? !saved.nativeId || saved.nativeId !== current.nativeId :
            saved.nativeId && (!current.nativeId || (!this.io.rotation && saved.nativeId !== current.nativeId)))) {
          throw new Error('压缩时的会话绑定已变更，无法确认压缩结果');
        }
      } catch (error) {
        if (record.origin === 'quota') { this.finish(message(error)); this.io.unhold(); }
        else this.abandon(message(error));
        return;
      }
    }
    if (fresh && record.origin === 'quota') { this.advance(() => this.recoverQuota()); return; }
    if (record.stage === 'inject') {
      // 自压缩在创建带回记录前已上报。已收尾的记录只保留引用，不再主动续接。
      if (record.origin === 'native' || record.terminalClaimed) {
        if (fresh) this.io.unhold();
        return;
      }
      if (this.delivering === record || this.retry?.waiting) return;
    }
    if (this.io.running()) { if (this.active) this.report(); return; }
    this.settling = 0;
    this.finishing = false;
    if (record.stage === 'inject') {
      // 额度压缩切回原账号后由宿主续跑，内容随那条消息带回。
      if (record.origin !== 'quota') this.advance(() => this.inject());
      return;
    }
    this.report();
    if (record.stage === 'compact') this.advance(() => this.settle());
    else this.advance(() => this.compact());
  }

  /** 已切回原账号：只核对换号期间是否压完，不在原账号上重压 */
  private async recoverQuota(): Promise<void> {
    const { id, stage, callAt } = this.record!;
    const done = stage === 'inject' || (!!callAt && await this.completed(callAt));
    if (this.closed || this.record?.id !== id) return;
    if (!done) this.finish('额度压缩已中断');
    else if (stage !== 'inject') this.save({ stage: 'inject' });
    this.io.unhold();
  }

  dispose(): void {
    this.retry = undefined;
    this.closed = true;
    clearTimeout(this.timer);
  }

  private open(origin: CompactionRecord['origin'], patch: Partial<CompactionRecord>, publish = true): CompactionRecord | undefined {
    clearTimeout(this.timer);
    this.pendingClear = undefined;
    this.record = { id: randomUUID(), origin, stage: 'waiting', attempt: 0, resume: false,
      startedAt: this.io.now(), before: this.used || undefined, ...patch };
    this.settling = 0;
    this.finishing = false;
    this.retry = undefined;
    this.failure = undefined;
    this.armed = false;
    if (!this.save({}, this.active)) return;
    if (this.active) this.io.holdQueued();
    if (publish) this.report();
    return this.record;
  }

  /** 只有发起流程和发压缩命令前必须写成功；已压完不能因写失败重压。 */
  private save(patch: Partial<CompactionRecord>, required = false): boolean {
    const next = { ...this.record!, ...patch };
    if (next.stage === 'inject' && !next.completedBinding) {
      try { next.completedBinding = this.io.binding(); }
      catch (error) { console.warn('读取压缩完成绑定失败', message(error)); }
    }
    const prior = this.persisted.get(this.record!);
    try {
      this.io.pinRecord?.(next);
      this.io.write(next);
      this.persisted.set(next, next);
    } catch (error) {
      console.warn('保存压缩阶段失败', next.stage, message(error));
      if (required) { this.abandon(message(error)); return false; }
      if (prior && this.io.sameOwner?.(prior, next) !== false) this.persisted.set(next, prior);
    }
    this.record = next;
    return true;
  }

  private clear(record = this.record): boolean {
    if (!record) return false;
    clearTimeout(this.timer);
    this.retry = undefined;
    this.pendingClear = undefined;
    try {
      if (!this.compareWrite(record, null)) {
        if (record.stage === 'inject') this.detach(record);
        else this.record = undefined;
        return false;
      }
    } catch (error) {
      // 重试必须沿用原件与原绑定，不能退化为按会话号删除。
      this.pendingClear = record;
      console.warn('清理压缩记录失败', message(error));
    }
    this.record = undefined;
    return true;
  }

  private report(): void {
    const { origin, stage, attempt, startedAt, before, after } = this.record!;
    this.notify({ origin, phase: stage === 'check' ? 'waiting' : stage, startedAt, before, after, ...(attempt > 1 ? { attempt } : {}) });
  }

  private wait(ms: number, work: () => Promise<void>): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.advance(work), ms);
    this.timer.unref?.();
  }

  /** 所有推进都从这里走：等待重启时停在原地，出错时放弃并放行 */
  private advance(work: () => Promise<void>): void {
    if (this.closed || this.io.suspended()) return;
    const id = this.record?.id;
    void work().catch(error => {
      if (this.closed || this.record?.id !== id) return;
      if (this.record?.stage === 'inject') console.warn('压缩带回待恢复', id, message(error));
      else this.abandon(message(error));
    });
  }

  private async compact(): Promise<void> {
    clearTimeout(this.timer);
    const attempt = this.record!.attempt + 1;
    this.settling = 0;
    this.failure = undefined;
    if (!this.save({ stage: 'compact', attempt, snapshot: this.io.snapshot(), callAt: this.io.now(),
      ...(this.io.rotation && { previousNativeId: this.io.rotation.current() }) }, true)) return;
    this.report();
    const { id, focus, userFocus } = this.record!;
    this.wait(COMPACT_LIMIT_MS, () => this.timeout());
    try {
      await this.io.compact([focus, userFocus].filter(Boolean).join(' ') || undefined);
    } catch (error) {
      if (this.record?.id !== id || this.record.attempt !== attempt || this.record.stage !== 'compact') return;
      this.failure = message(error);
      if (!this.io.running()) await this.settle();
    }
  }

  private async timeout(): Promise<void> {
    this.failure = '压缩超时';
    // 中断后仍等不到回合结束就不能重试，否则会压两次。
    this.wait(STOP_WAIT_MS, async () => this.abandon('压缩超时，且无法停止'));
    await this.io.interrupt();
    if (this.record?.stage === 'compact' && !this.io.running()) await this.settle();
  }

  private async completed(since: number) {
    if (this.io.rotation) return this.io.rotation.completed(this.record?.previousNativeId ?? this.record?.snapshot?.nativeId);
    return this.io.completed(since);
  }

  /** 一次尝试没有收到完成信号：先查证据，确实没压成才重试 */
  private async settle(): Promise<void> {
    const { id, attempt, callAt } = this.record!;
    if (this.settling === attempt && attempt) return;
    this.settling = attempt;
    clearTimeout(this.timer);
    const done = !!callAt && await this.completed(callAt);
    if (this.closed || this.record?.id !== id || this.record.attempt !== attempt || this.record.stage !== 'compact') return;
    if (this.io.suspended()) return;
    if (done) this.compacted();
    else if (attempt < COMPACT_ATTEMPTS) await this.compact();
    else this.abandon(this.failure ?? '未收到压缩完成信号');
  }

  /** 已压完。先记下，等回合结束再带回内容 */
  private compacted(after?: number): void {
    if (this.record?.stage === 'inject') return;
    clearTimeout(this.timer);
    this.save({ stage: 'inject', ...(after !== undefined ? { after } : {}) });
    this.finishing = true;
    this.report();
    if (this.finishing && !this.io.running()) this.advance(() => this.inject());
  }

  private async inject(): Promise<void> {
    const record = this.record!;
    if (this.delivering === record || record.terminalClaimed) return;
    this.finishing = false;
    if (record.origin === 'quota') { this.done(false); return; }
    const epoch = this.io.deliveryEpoch?.();
    this.delivering = record;
    try {
      let more: boolean | undefined;
      try {
        // 准入事务抛错与解扣回滚共用有限退避；明确失配才脱离原尝试。
        if (this.retry) {
          const owned = this.io.admitDelivery?.(record) ??
            (this.matchesPersisted(this.io.read(), record) && this.io.ownsDelivery?.(record) !== false);
          const prior = record.completedBinding;
          if (this.retry.record !== record || this.retry.epoch !== epoch || !owned || !prior) {
            this.detach(record);
            return;
          }
          const binding = this.io.binding();
          if (prior.engine !== binding.engine || prior.accountId !== binding.accountId || prior.nativeId !== binding.nativeId) {
            this.detach(record);
            return;
          }
          if (this.retry.waiting || this.io.running() || !(this.io.retryAllowed?.(record, epoch) ?? this.io.allowed())) {
            this.io.retryPaused?.(record);
            return;
          }
        }
        more = await (this.retry ? this.io.deliver(record, true) : this.io.deliver(record));
      } catch (error) {
        if (this.closed || this.record !== record || epoch !== this.io.deliveryEpoch?.()) return;
        const retry: NonNullable<Compaction['retry']> = this.retry ??= { record, epoch, attempts: 0, waiting: false };
        console.warn('压缩解扣失败，保留待办', record.id, message(error));
        const delay = [250, 1000, 4000][retry.attempts];
        if (delay !== undefined) {
          retry.attempts++;
          retry.waiting = true;
          clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            if (this.retry !== retry || this.record !== record || this.closed) return;
            retry.waiting = false;
            this.recover();
          }, delay);
          this.timer.unref?.();
        } else this.io.retryPaused?.(record);
        return;
      }
      if (!this.closed && this.delivering === record && epoch === this.io.deliveryEpoch?.() && (!this.record || this.record === record)) {
        this.retry = undefined;
        if (more !== undefined) this.done(more, record);
        else this.detach(record);
      }
    } finally {
      if (this.delivering === record) this.delivering = undefined;
    }
  }

  /** 只结束本地占用；下一次恢复必须重新读库，不能沿用旧对象。 */
  private detach(record: CompactionRecord): void {
    if (this.record === record) this.record = undefined;
    if (this.delivering === record) this.delivering = undefined;
    if (this.retry?.record === record) this.retry = undefined;
    this.io.retryPaused?.(record);
    this.notify({ origin: record.origin, startedAt: record.startedAt, phase: 'failed', error: '压缩已完成，续接待核对' });
    this.settled(false, record.origin);
  }

  private retryTerminal(next: CompactionRecord, attempt: CompactionRecord, index: number): void {
    const delay = [250, 1000, 4000][index];
    if (delay === undefined) return;
    this.timer = setTimeout(() => {
      if (this.closed || this.record !== next) return;
      try {
        const result = this.compareWrite(next, next);
        if (!result) {
          // 已发布完成，不重复结算；只撤销原尝试的许可及带回引用。
          this.record = undefined;
          this.io.retryPaused?.(attempt);
        }
        else if (result === 'consumed') this.record = undefined;
      } catch (error) {
        console.warn('重试压缩收尾标记失败', message(error));
        this.retryTerminal(next, attempt, index + 1);
      }
    }, delay);
    this.timer.unref?.();
  }

  private done(more: boolean, record = this.record!): void {
    if (record.terminalClaimed) return;
    const { origin, startedAt, before, after } = record;
    if (origin !== 'quota' && this.record === record) {
      const next: CompactionRecord = { ...record, terminalClaimed: true };
      try {
        const result = this.compareWrite(record, next);
        if (!result) { this.detach(record); return; }
        this.io.pinRecord?.(next, record);
        this.record = result === 'consumed' ? undefined : next;
        if (this.record) this.persisted.set(next, next);
      } catch (error) {
        // 带回已完成，不能因写故障重放解扣。只重试标记，消费也可按原件提前清库。
        console.warn('保存压缩收尾标记失败', message(error));
        this.io.pinRecord?.(next, record);
        const prior = this.persisted.get(record);
        if (prior) this.persisted.set(next, prior);
        this.record = next;
        this.retryTerminal(next, record, 0);
      }
    }
    this.notify({ origin, phase: 'done', startedAt, before, after });
    if (!more) this.settled(true, origin);
  }

  /** 通知只供界面显示，失败不能挡住压缩、带回、放行和结束等待。 */
  private notify(progress: CompressionProgress): void {
    try { this.io.publish(progress); }
    catch (error) { console.warn('通知压缩进度失败', message(error)); }
  }

  private settled(ok: boolean, origin?: CompactionRecord['origin']): void {
    try { this.io.settled(ok, origin); }
    catch (error) { console.warn('结束压缩等待失败', message(error)); }
  }

  /** 放弃这次压缩，暂存消息原样放行 */
  private abandon(error: string): void {
    const quota = this.record?.origin === 'quota';
    this.finish(error);
    if (quota) { this.settled(false); return; }
    void (async () => this.io.release())().catch(error => {
      console.warn('压缩失败后放行消息失败', message(error));
      return false;
    }).then(more => { if (!more) this.settled(false); });
  }

  private finish(error: string): void {
    const { origin, attempt, startedAt, before } = this.record!;
    this.clear();
    this.notify({ origin, phase: 'failed', startedAt, before, error, ...(attempt > 1 ? { attempt } : {}) });
  }
}
