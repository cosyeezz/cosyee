import type { Session } from '../runtime/session.js';
import type { RecordData, Store } from '../runtime/store.js';
import type { StopStore } from './stops.js';

export const RESUME_STAGGER_MS = 1_000;

export interface RecoveryOptions {
  store: Store;
  stops: StopStore;
  /** 宿主检查工作目录和外部配置。 */
  canResume(record: RecordData): boolean | Promise<boolean>;
  /** 先接上 MainSession 观察者，再返回同一个本机 runtime 句柄。 */
  resume(id: string): Promise<Pick<Session, 'resumeInterrupted'>>;
  markUnread(id: string): void;
  /** 登记一次性任务，返回注销函数。调度器负责报告任务异常。 */
  schedule(id: string, delay: number, run: () => Promise<void>): () => void;
  staggerMs?: number;
  now?: () => number;
}

function resumePromptText(tool: boolean) {
  const lead = '服务已重启，从中断处继续。';
  return tool ? lead + '上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。' : lead;
}

export class Recovery {
  private started = false;
  private disposed = false;
  private readonly timers = new Map<string, () => void>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly options: RecoveryOptions) {}

  private reserved(id: string) {
    const stop = this.options.stops.get(id);
    return stop?.state === 'waiting' || stop?.state === 'retrying' || stop?.state === 'compacting' || !!stop?.quotaCompact;
  }

  start() {
    if (this.started || this.disposed) return;
    this.started = true;
    const { store, stops, schedule, staggerMs = RESUME_STAGGER_MS } = this.options;
    const reserved: [string, string][] = [];
    let index = 0;
    for (const { sessionId: id, turnId, tool } of store.inflight()) {
      const record = store.get(id);
      if (!record || record.kind !== 'chat' || record.requests?.length) continue;
      if (this.reserved(id)) {
        reserved.push([id, turnId]);
        continue;
      }
      const cancel = schedule(id, index++ * staggerMs, async () => {
        this.timers.delete(id);
        const work = this.recover(id, turnId, tool);
        this.running.add(work);
        try { await work; } finally { this.running.delete(work); }
      });
      this.timers.set(id, cancel);
    }
    // 等 SQLite 游标关闭再消费已交给轮询/压缩的旧标记，取消重试后不能在下次启动误续跑。
    for (const [id, turnId] of reserved) {
      store.finishInflight(id, turnId);
      this.options.markUnread(id);
    }
    for (const id of store.orphanStops()) stops.clear(id);
  }

  private async recover(id: string, turnId: string, tool: boolean) {
    const { store, stops, canResume, resume, now = Date.now } = this.options;
    const allowed = () => {
      if (this.disposed) return false;
      if (!this.reserved(id)) return true;
      store.finishInflight(id, turnId);
      return false;
    };
    const current = () => {
      if (!allowed() || !store.hasInflight(id, turnId)) return;
      const record = store.get(id);
      if (record?.kind === 'chat' && !record.requests?.length) return record;
    };
    const record = current();
    if (!record) return;
    try {
      if (record.cwd?.trim() && record.model?.trim() && record.account?.accountId && await canResume(record)) {
        if (!current()) return;
        const session = await resume(id);
        if (current()) await session.resumeInterrupted(turnId, resumePromptText(tool), allowed);
        return;
      }
    } catch {
      // 账号、配置检查或驱动启动失败。等候期间用户可能已删除会话或开始了新一轮。
    }
    if (!current()) return;
    stops.set(id, { kind: 'interrupted', state: 'stopped', reason: '服务重启，这一轮没有执行完',
      attempts: 0, at: now() }, turnId);
    this.options.markUnread(id);
  }

  async dispose() {
    this.disposed = true;
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
    await Promise.allSettled(this.running);
  }
}
