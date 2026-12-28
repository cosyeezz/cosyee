import type { CompressionProgress } from '@cosyee/shared';
import { beginSpan } from '../observability/host.js';

/** 各会话的压缩进度。流程由引擎宿主推进，这里只登记占用、计时并转给页面。 */
export class CompressionHost {
  /** 正在压缩的会话，原生压缩不算 */
  readonly active = new Set<string>();
  private readonly states = new Map<string, CompressionProgress>();
  private durations?: WeakMap<CompressionProgress, (status: string) => void>;

  constructor(private readonly publish: (id: string) => void) {}

  apply(id: string, progress: CompressionProgress) {
    const { phase, origin, startedAt } = progress;
    if (phase === 'waiting' || phase === 'check' || phase === 'compact') {
      if (origin !== 'native') this.active.add(id);
    } else if (phase !== 'inject') this.active.delete(id); // 带回内容期间仍占用
    if (this.states.get(id)?.startedAt === startedAt) return this.update(id, progress);
    this.states.set(id, progress);
    const end = phase !== 'done' && phase !== 'failed' && beginSpan('context.compress');
    if (end) (this.durations ??= new WeakMap()).set(progress, end);
    this.publish(id);
  }

  /** 进程退出，没做完的压缩留待下次加载 */
  interrupted(id: string) {
    this.active.delete(id);
    const phase = this.snapshot(id)?.phase;
    if (phase && phase !== 'done' && phase !== 'failed') this.update(id, { phase: 'failed', error: '引擎已退出，压缩中断' });
  }

  /** 收起已结束的进度 */
  dismiss(id: string) {
    const phase = this.snapshot(id)?.phase;
    if (phase !== 'done' && phase !== 'failed') return;
    this.forget(id);
  }

  snapshot(id: string) { return this.states.get(id); }

  finish(id: string, error?: string) {
    this.active.delete(id);
    this.update(id, { phase: error ? 'failed' : 'done', error });
  }

  forget(id: string) {
    this.active.delete(id);
    if (this.states.delete(id)) this.publish(id);
  }

  clear() {
    this.active.clear();
    for (const id of [...this.states.keys()]) this.forget(id);
  }

  private update(id: string, changes: Partial<CompressionProgress>) {
    const state = this.states.get(id);
    if (!state) return;
    const next = { ...state, ...changes };
    this.states.set(id, next);
    const end = this.durations?.get(state);
    if (next.phase === 'done' || next.phase === 'failed') end?.(next.phase === 'done' ? 'ok' : 'error');
    else if (end) this.durations?.set(next, end);
    this.publish(id);
  }
}
