import { randomUUID } from 'node:crypto';
import type { CompactionCursor, CompactionSince } from '../../engine/contract.js';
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
  /** 同毫秒已消费的历史边界；随阶段落盘，重启后继续核对。 */
  historyCursor?: CompactionCursor;
  /** 轮换原生会话的引擎用它区分本次摘要与上次尚未消费的摘要。 */
  previousNativeId?: string;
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
  allowed(): boolean;
  /** 把已在排队的消息一并暂存 */
  holdQueued(): void;
  /** 解除上次留下的暂存，不主动开回合 */
  unhold(): void;
  /** 发整理提示。steer 为真时插进当前回合 */
  tidy(messageId: string, steer: boolean): Promise<void>;
  compact(focus: string | undefined): Promise<void>;
  interrupt(): Promise<void>;
  /** 引擎自己的历史里，since 之后是否已有压缩完成的证据 */
  completed(since: CompactionSince): Promise<boolean>;
  rotation?: { current(): string | undefined; completed(previous?: string): boolean };
  /** 把要带回的内容放进第一条暂存消息并放行；没有暂存且 resume 为真时发续接。返回是否会有后续回合 */
  deliver(record: CompactionRecord): Promise<boolean>;
  /** 回合中途由引擎自己压缩后，把内容插进当前回合 */
  steerContext(record: CompactionRecord): Promise<void>;
  /** 原样放行暂存消息，返回是否有消息被放行 */
  release(): Promise<boolean>;
  publish(progress: CompressionProgress): void;
  /** 流程结束且没有后续回合 */
  settled(ok: boolean): void;
  now(): number;
}

export interface CompactionTurnEnd {
  ok: boolean;
  interrupted: boolean;
  compacted: boolean;
  code?: EngineErrorCode;
}

export const COMPACT_ATTEMPTS = 3;
/** 整理回合的上限，超过就跳过整理 */
export const TIDY_TIMEOUT_MS = 10 * 60_000;
/** 比运行时看门狗（10 分钟）稍长，只兜它没有收尾的情况 */
export const COMPACT_LIMIT_MS = 11 * 60_000;
const STOP_WAIT_MS = 30_000;

const tokens = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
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
 * 主会话的压缩流程，五种来源共用：整理（check）→ 压缩（compact）→ 带回纪要（inject）。
 * 只由引擎事件和计时器推进，不解析引擎输出；发送、暂存和投递交给 io。
 */
export class Compaction {
  private record?: CompactionRecord;
  private timer?: ReturnType<typeof setTimeout>;
  /** 整理提示已被模型读到 */
  private tidied = false;
  /** 正在收尾的那次尝试，避免失败事件和回合结束各处理一遍 */
  private settling = 0;
  /** 已压完，等当前回合结束再带回内容 */
  private finishing = false;
  private armed = true;
  private used?: number;
  private boundary?: { before?: number; sampled?: number };
  private highWater?: number;
  private thresholdSample?: number;
  private line?: number;
  private observedDone = false;
  private historyCursor?: CompactionRecord['historyCursor'];
  private closed = false;
  private failure?: string;
  /** 磁盘仍有已结束的记录，本实例不能恢复它。 */
  private pendingClear = false;

  constructor(private readonly io: CompactionIO) {}

  /** 占住发送的阶段。inject 只等一条消息捎带，不占 */
  get active(): boolean { return !!this.record && this.record.stage !== 'inject'; }
  /** 等待带回的记录；有值时下一条消息要带上内容 */
  get injecting(): CompactionRecord | undefined {
    return this.record?.stage === 'inject' ? this.record : undefined;
  }

  start(origin: 'manual' | 'threshold' | 'quota', focus?: string): void {
    if (this.closed) return;
    if (this.active) {
      if (focus) this.save({ userFocus: [this.record!.userFocus, focus].filter(Boolean).join(' ') });
      return;
    }
    if (!this.open(origin, { userFocus: focus || undefined })) return;
    if (origin === 'quota') this.advance(() => this.compact());
    else this.advance(() => this.tidy());
  }

  /** 模型调用 request_compaction。工具已在原回合里返回整理提示，不再另发 */
  request(focus: string): void {
    if (this.closed) return;
    if (this.active) {
      if (focus) this.save({ focus });
      return;
    }
    if (!this.io.allowed()) return;
    if (!this.open('request', { stage: 'check', resume: true, focus: focus || undefined })) return;
    this.tidied = true;
  }

  usage(used: number | null | undefined, window: number, compactAt?: number | null): void {
    this.used = tokens(used);
    if (this.used === undefined || !Number.isFinite(window) || window <= 0) return;
    if (this.boundary) this.boundary.sampled = this.used;
    // 压后采样可能先于 done 到达。线下采样可重新武装，但未完成时不能另开流程。
    this.line = compactLine(window, compactAt);
    if (this.used < this.line) { this.armed = true; this.thresholdSample = undefined; return; }
    if (this.active || this.boundary) return;
    // 未见线下采样时，只接受高于压后水位的增长；原触发值重放不算增长。
    if (!this.armed) {
      if (this.highWater === undefined) { this.highWater = this.used; return; }
      if (this.used <= this.highWater || this.used === this.thresholdSample) return;
    }
    if (!this.io.allowed()) return;
    this.start('threshold');
  }

  /** 引擎的压缩事件。流程外的都算引擎自己压缩 */
  compaction(data: EngineCompaction, at: number, handled = false): void {
    if (this.closed) return;
    const record = this.active ? this.record! : undefined;
    if (record?.callAt && at < record.callAt) return;
    if (record && this.historyCursor && at < this.historyCursor.at) return;
    const measured = tokens(data.beforeTokens);
    if (data.phase === 'running') {
      if (!record && !this.boundary) this.armed = false;
      this.boundary ??= { before: this.used ?? record?.before };
      const before = this.boundary.before = measured ?? this.boundary.before;
      if (!record) {
        this.notify({ origin: 'native', phase: 'compact', startedAt: at, before });
      } else if (before !== record.before) this.save({ before });
      return;
    }
    const boundary = this.boundary;
    this.boundary = undefined;
    if (data.phase === 'failed') {
      if (record?.stage === 'compact') {
        this.failure = data.error?.message;
        if (!this.io.running()) this.advance(() => this.settle());
      } else if (!record) {
        this.armed = true;
        this.notify({ origin: 'native', phase: 'failed', startedAt: at, error: data.error?.message ?? '压缩失败' });
      }
      return;
    }
    const before = measured ?? boundary?.before ?? record?.before;
    const after = tokens(data.afterTokens);
    this.observedDone = this.io.running();
    this.consumeBoundary(at);
    if (!record && !boundary) this.armed = false;
    this.used = after ?? boundary?.sampled;
    this.highWater = this.used;
    if (after !== undefined && this.line !== undefined && after < this.line) this.armed = true;
    // 整理途中引擎先压了：不再压第二次。
    if (record) { this.compacted(after, before); return; }
    this.notify({ origin: 'native', phase: 'done', startedAt: at, before, after });
    if (handled) return;
    const next = this.open('native', { stage: 'inject', before, after }, false);
    if (next && this.io.running() && this.io.steerable()) this.advance(async () => {
      // 压缩已报完成，插话失败就留给下一条消息带回，不能再收尾一次。
      try { await this.io.steerContext(next); }
      catch (error) { console.warn('压缩后插话失败', message(error)); }
    });
  }

  /** 返回真表示这是流程内的回合，不对外报告 */
  turnEnd(info: CompactionTurnEnd): boolean {
    const { record } = this;
    // 轮级布尔只补丢失的完成事件，不能再清算本轮边界之后登记的请求。
    const compacted = info.compacted && !this.observedDone;
    this.observedDone = false;
    if (compacted) {
      this.consumeBoundary(this.io.now());
      this.used = this.highWater = this.boundary?.sampled;
      this.boundary = undefined;
    } else if (this.boundary && !this.active) {
      // 原生压缩未报终态就结束回合，不能让悬空的 running 挡住下一轮。
      this.boundary = undefined;
      this.armed = true;
    }
    if (!record || this.closed) return false;
    if (this.io.suspended()) {
      if (compacted && record.stage === 'compact') this.save({ stage: 'inject' });
      return false;
    }
    if (record.stage === 'inject') {
      if (!this.finishing) return false;
      this.advance(() => this.inject());
      return true;
    }
    if (compacted) { this.compacted(); return true; }
    if (record.stage === 'compact') {
      if (hopeless(info.code)) this.abandon('账号额度或登录状态不允许压缩');
      else this.advance(() => this.settle());
      return true;
    }
    // 用户的回合自己出错：放弃压缩，错误照常报出去。整理回合出错则跳过整理。
    const own = this.tidied && !record.resume;
    if (hopeless(info.code) || (!info.ok && !own)) {
      this.abandon('回合出错，未压缩');
      return own;
    }
    if (record.stage === 'waiting') this.advance(() => this.tidy());
    else if (this.tidied) this.advance(() => this.compact());
    // 提示还没被读到：原回合已自然结束，提示会另开一轮。
    return true;
  }

  /** 整理提示被读到。sameTurn 为假表示它自己开了一轮，压缩后不续接 */
  tidyRead(messageId: string, sameTurn: boolean): void {
    const { record } = this;
    if (record?.stage !== 'check' || messageId !== this.tidyId(record)) return;
    this.tidied = true;
    if (sameTurn) this.save({ resume: true });
    // 只给自己开的整理回合计时；插进用户回合的不能打断正在跑的工具。
    else this.wait(TIDY_TIMEOUT_MS, () => this.io.interrupt());
  }

  /** 带内容的那条消息已送达 */
  delivered(id: string): void {
    if (this.record?.id === id && this.record.stage === 'inject') this.clear();
  }

  /** 用户中断。暂存消息由调用方在中断之后放行 */
  cancel(): boolean {
    if (!this.active) return false;
    this.finish('已取消');
    return true;
  }

  /** 会话已回退，等着带回的内容作废 */
  reset(): void {
    this.boundary = undefined;
    this.used = this.highWater = this.thresholdSample = undefined;
    this.line = this.historyCursor = undefined;
    this.observedDone = false;
    this.armed = true;
    if (this.active) this.finish('已取消');
    else if (this.record) this.clear();
  }

  /** 加载会话或解除等待重启后接着做 */
  recover(): void {
    if (this.closed || this.io.suspended()) return;
    if (!this.record && this.pendingClear) {
      this.clear();
      this.io.unhold();
      return;
    }
    const fresh = !this.record;
    const record = this.record ??= this.io.read();
    if (!record) { this.io.unhold(); return; }
    // 重新加载后不再等整理提示，直接压缩。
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
    if (fresh) {
      this.tidied = true;
      this.historyCursor = record.historyCursor;
    }
    if (fresh && record.origin === 'quota') { this.advance(() => this.recoverQuota()); return; }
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
    else if (stage !== 'inject') {
      if (typeof done === 'object') this.historyCursor = done;
      this.save({ stage: 'inject' });
    }
    this.io.unhold();
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  tidyId(record: CompactionRecord) { return `compact-tidy-${record.id}`; }

  private open(origin: CompactionRecord['origin'], patch: Partial<CompactionRecord>, publish = true): CompactionRecord | undefined {
    this.record = { id: randomUUID(), origin, stage: 'waiting', attempt: 0, resume: false,
      startedAt: this.io.now(), before: this.used, ...patch };
    this.tidied = false;
    this.settling = 0;
    this.finishing = false;
    this.failure = undefined;
    if (origin !== 'native') {
      this.thresholdSample = origin === 'threshold' ? this.used : undefined;
      this.armed = false;
      this.highWater = undefined;
    }
    if (!this.save({}, this.active)) return;
    if (this.active) this.io.holdQueued();
    if (publish) this.report();
    return this.record;
  }

  /** 只有发起流程、整理和发压缩命令前必须写成功；已压完不能因写失败重压。 */
  private save(patch: Partial<CompactionRecord>, required = false): boolean {
    const next = { ...this.record!, ...patch, historyCursor: this.historyCursor };
    if (next.stage === 'inject' && !next.completedBinding) {
      try { next.completedBinding = this.io.binding(); }
      catch (error) { console.warn('读取压缩完成绑定失败', message(error)); }
    }
    try {
      this.io.write(next);
    } catch (error) {
      console.warn('保存压缩阶段失败', next.stage, message(error));
      if (required) { this.abandon(message(error)); return false; }
    }
    this.record = next;
    return true;
  }

  private clear(): void {
    clearTimeout(this.timer);
    this.record = undefined;
    // 内存已经解除占用，清库失败也不能阻断失败通知、放行和等待者收尾。
    try { this.io.write(null); this.pendingClear = false; }
    catch (error) {
      this.pendingClear = true;
      console.warn('清理压缩记录失败', message(error));
    }
  }

  private report(): void {
    const { origin, stage, attempt, startedAt, before, after } = this.record!;
    this.notify({ origin, phase: stage, startedAt, before, after, ...(attempt > 1 ? { attempt } : {}) });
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
      if (this.record?.stage === 'inject') this.done(false);
      else this.abandon(message(error));
    });
  }

  private async tidy(): Promise<void> {
    const record = this.record!;
    const running = this.io.running();
    if (running && !this.io.steerable()) return;
    if (!this.save({ stage: 'check' }, true)) return;
    this.report();
    try {
      await this.io.tidy(this.tidyId(record), running);
    } catch {
      // 整理只是锦上添花，发不出去就直接压缩；回合还在跑则等它结束。
      if (this.closed || this.record?.id !== record.id || this.record.stage !== 'check') return;
      this.tidied = true;
      if (!this.io.running()) await this.compact();
    }
  }

  private async compact(): Promise<void> {
    clearTimeout(this.timer);
    const attempt = this.record!.attempt + 1;
    this.settling = 0;
    this.failure = undefined;
    const callAt = this.io.now();
    if (!this.save({ stage: 'compact', attempt, snapshot: this.io.snapshot(), callAt,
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

  private consumeBoundary(at: number): void {
    const previous = this.historyCursor;
    this.historyCursor = { at, consumed: previous?.at === at ? previous.consumed + 1 : 1 };
  }

  private async completed(since: number) {
    if (this.io.rotation) return this.io.rotation.completed(this.record?.previousNativeId ?? this.record?.snapshot?.nativeId);
    const cursor = this.historyCursor;
    const start = cursor && cursor.at >= since ? cursor : { at: since, consumed: 0 };
    let matched: CompactionCursor | undefined;
    const done = await this.io.completed({ ...start, onMatch: hit => { matched = hit; } });
    // 查询可能跨过重试或完成事件；由调用方核对尝试后再提交实际命中的游标。
    return done && (matched ?? true);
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
    if (done) {
      if (typeof done === 'object') this.historyCursor = done;
      this.compacted();
    } else if (attempt < COMPACT_ATTEMPTS) await this.compact();
    else this.abandon(this.failure ?? '未收到压缩完成信号');
  }

  /** 已压完。先记下，等回合结束再带回内容 */
  private compacted(after?: number, before = this.record?.before): void {
    if (this.record?.stage === 'inject') return;
    this.boundary = undefined;
    clearTimeout(this.timer);
    this.save({ stage: 'inject', before, ...(after !== undefined ? { after } : {}) });
    this.finishing = true;
    this.report();
    if (!this.io.running()) this.advance(() => this.inject());
  }

  private async inject(): Promise<void> {
    const record = this.record!;
    this.finishing = false;
    if (record.origin === 'quota') { this.done(false); return; }
    const more = await this.io.deliver(record);
    if (!this.closed) this.done(more, record);
  }

  private done(more: boolean, record = this.record!): void {
    const { origin, startedAt, before, after } = record;
    this.notify({ origin, phase: 'done', startedAt, before, after });
    if (!more) this.settled(true);
  }

  /** 通知只供界面显示，失败不能挡住压缩、带回、放行和结束等待。 */
  private notify(progress: CompressionProgress): void {
    try { this.io.publish(progress); }
    catch (error) { console.warn('通知压缩进度失败', message(error)); }
  }

  private settled(ok: boolean): void {
    try { this.io.settled(ok); }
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
    this.boundary = undefined;
    this.clear();
    this.notify({ origin, phase: 'failed', startedAt, before, error, ...(attempt > 1 ? { attempt } : {}) });
  }
}
