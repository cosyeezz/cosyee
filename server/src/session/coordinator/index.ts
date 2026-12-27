import type { Coordinator } from '../types.js';
import { Drains, type DrainPorts } from './drain.js';
import { sessionPhase, type PhaseFacts } from './phase.js';

import { Retry, type RetryPorts } from './retry.js';
import { Startup } from './startup.js';
import type { RecoveryPorts } from './recovery.js';

interface Ports extends DrainPorts {
  recovery: RecoveryPorts;
  retry: RetryPorts;
  facts(id: string): PhaseFacts;
}

class SessionCoordinator extends Drains implements Pick<Coordinator, 'state' | 'dispose'> {
  readonly recovery: Startup;
  readonly retry: Retry;
  constructor(private readonly source: Ports) {
    super(source, id => this.recovery.deferCompaction(id));
    this.recovery = new Startup(source.recovery, this, source);
    this.retry = new Retry(source.recovery, source.retry, this, source, this.recovery);
  }

  override dispose() {
    this.retry.dispose();
    this.recovery.dispose();
    return super.dispose();
  }

  // 目录一批只取一次候选集。pendingSessions 还包含 opening / inflight，命中后仍须精查。
  directoryState() {
    const box = this.source.mailbox();
    const candidates = new Set(box?.pendingSessions());
    return (id: string) => this.state(id, candidates);
  }

  engineStatus(id: string) {
    return this.source.runners.get(id)?.status;
  }

  private readonly queues = new Map<string, PhaseFacts>();

  cachedState(id: string) {
    const queue = this.queues.get(id);
    return queue && this.project(id, queue);
  }

  state(id: string, candidates?: ReadonlySet<string>) {
    if (this.closed) return 'closed';
    const box = this.source.mailbox();
    const pending = (!candidates || candidates.has(id) || box?.isIsolated?.(id)) && box?.hasPending(id);
    const holds = pending ? box?.holdReasons(id) : undefined;
    return this.project(id, this.recordQueue(id, pending, holds));
  }

  recordQueue(id: string, pending: boolean | undefined, holds?: PhaseFacts['holds']) {
    const queue = { pending, holds, waitingEnv: holds?.includes('env') };
    this.queues.delete(id);
    this.queues.set(id, queue);
    if (this.queues.size > 2000) this.queues.delete(this.queues.keys().next().value!);
    return queue;
  }

  private project(id: string, queue: PhaseFacts) {
    const flow = this.source.flow(id);
    return sessionPhase({ ...this.source.facts(id), ...queue, closed: this.closed, engine: this.engineStatus(id),
      compacting: flow.compact || flow.quota,
      switching: flow.switching, handingOff: flow.handoff, draining: this.isDraining(id) });
  }

  override forget(id: string) {
    this.queues.delete(id);
    this.recovery.forget(id);
    super.forget(id);
  }
}

export function createCoordinator(ports: Ports) { return new SessionCoordinator(ports); }
