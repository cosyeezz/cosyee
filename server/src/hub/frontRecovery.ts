import type { FrontEffect, FrontInbox } from './front.js';

type Inbox = Pick<FrontInbox, 'unsettled' | 'reconcile' | 'inspect'>;
type Row = ReturnType<Inbox['unsettled']>[number];
type Work = { row: Row; attempt: number; inspectOnly?: boolean };
const delays = [1000, 5000, 30000];
const concurrency = 4;

/** 每个收件箱一个恢复器。只处理显式收件，发送还是查证由持久状态决定。 */
export class FrontRecovery {
  private stopped = false;
  private flight?: Promise<void>;
  private finish?: () => void;
  private queued = false;
  private scan = false;
  private active = 0;
  private after = 0;
  private page: Row[] = [];
  private readonly ready: Work[] = [];
  private readonly exhausted = new Map<string, Row>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly inbox: Inbox, private readonly report: () => void) {}

  wake(): Promise<void> {
    if (!this.stopped) {
      this.scan = true;
      this.schedule();
    }
    return this.flight ?? Promise.resolve();
  }

  /** 与 wake 一样返回整轮屏障（即使未领取），不代表本号已查证或已结。 */
  reconcileExhausted(id: string): Promise<void> {
    const row = this.exhausted.get(id);
    if (!this.stopped && row) {
      // 排队到查证结束期间不再领取同号；仍未结才重新开放显式查证。
      this.exhausted.delete(id);
      this.ready.push({ row, attempt: delays.length, inspectOnly: true });
      this.schedule();
    }
    return this.flight ?? Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.exhausted.clear();
    this.ready.length = this.page.length = 0;
    return this.flight ?? Promise.resolve();
  }

  private schedule(): void {
    if (this.queued) return;
    this.flight ??= new Promise<void>(resolve => { this.finish = resolve; });
    this.queued = true;
    void Promise.resolve().then(() => this.pump());
  }

  private failed(): void {
    try { this.report(); } catch { /* 诊断异常不能中断其他收件。 */ }
  }

  private pump(): void {
    this.queued = false;
    try {
      while (!this.stopped && this.active < concurrency) {
        const retry = this.ready.shift();
        if (retry) {
          this.start(retry);
          continue;
        }
        // seq 只增不复用。旧号由各自的退避接管，后续 wake 不重置预算。
        if (!this.scan) break;
        if (!this.page.length) this.page = [...this.inbox.unsettled(this.after)].reverse();
        const row = this.page.pop();
        if (!row) {
          this.scan = false;
          break;
        }
        this.after = row.seq;
        this.start({ row, attempt: 0 });
      }
    } catch {
      this.scan = false;
      this.failed();
    }
    if (!this.active && !this.queued) {
      this.finish?.();
      this.flight = undefined;
      this.finish = undefined;
    }
  }

  private start(work: Work): void {
    this.active++;
    void this.check(work).finally(() => {
      this.active--;
      this.schedule();
    });
  }

  private async check({ row, attempt, inspectOnly }: Work): Promise<void> {
    let effect: FrontEffect | undefined;
    try {
      if (inspectOnly) {
        if (this.inbox.unsettled(row.seq - 1)[0]?.id !== row.id || this.stopped) return;
        effect = await this.inbox.inspect(row.id);
      } else {
        effect = await this.inbox.reconcile(row.id);
      }
    } catch { this.failed(); }
    if (this.stopped) return;
    // 只有本次 absent 落库且仍有预算才绕过游标。重发重新过 pump 的停止和并发闸门。
    if (effect === 'retry') {
      this.ready.push({ row, attempt: 0 });
      return;
    }
    try {
      // 只读开放索引的一页，不读取全量历史。已完成的原号不留定时器。
      if (this.inbox.unsettled(row.seq - 1)[0]?.id !== row.id) return;
    } catch { this.failed(); }
    if (this.stopped) return;
    if (effect === 'blocked' || attempt >= delays.length) {
      this.exhausted.set(row.id, row);
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.stopped) return;
      this.ready.push({ row, attempt: attempt + 1 });
      this.schedule();
    }, delays[attempt]);
    this.timers.add(timer);
  }
}
