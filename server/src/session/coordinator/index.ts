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

  // 只有目录与置顶允许信箱读取失败时降级；流程决策仍走严格的 state。
  directoryState() {
    let warned = false;
    const warn = (error: unknown) => {
      if (!warned) console.warn('[sessions] 无法读取待投递状态', error);
      warned = true;
    };
    let pending: ((id: string) => PhaseFacts['holds']) | undefined;
    try { pending = this.source.mailbox()?.directoryPending(); }
    catch (error) { warn(error); }
    return (id: string) => {
      let holds: PhaseFacts['holds'];
      try { holds = pending?.(id); }
      catch (error) { warn(error); }
      this.recordQueue(id, holds !== undefined, holds);
      return this.phase(id, holds);
    };
  }

  private readonly queues = new Map<string, PhaseFacts['holds']>();

  cachedState(id: string) {
    return this.queues.has(id) ? this.phase(id, this.queues.get(id)) : undefined;
  }

  invalidateQueue(id: string) {
    this.queues.delete(id);
  }

  recordQueue(id: string, pending: boolean, holds: PhaseFacts['holds']) {
    this.queues.delete(id);
    this.queues.set(id, pending ? holds : undefined);
    if (this.queues.size > 2000) this.queues.delete(this.queues.keys().next().value!);
  }

  state(id: string) {
    if (this.closed) return 'closed';
    const box = this.source.mailbox();
    return this.phase(id, box?.hasPending(id) ? box.holdReasons(id) : undefined);
  }

  private phase(id: string, holds: PhaseFacts['holds']) {
    if (this.closed) return 'closed';
    // 未决投递没有单独的 phase，目录投影不逐行补查回执。
    const held = this.occupants(id, false);
    return sessionPhase({ ...this.source.facts(id), engine: held.includes('turn') ? 'running' : undefined,
      pending: holds !== undefined, holds, waitingEnv: holds?.includes('env'), compacting: held.includes('compact') || held.includes('quota-compact'),
      switching: held.includes('switch-account'), handingOff: held.includes('handoff'), draining: held.includes('drain') });
  }

  override forget(id: string) {
    this.queues.delete(id);
    this.recovery.forget(id);
    super.forget(id);
  }
}

export function createCoordinator(ports: Ports) { return new SessionCoordinator(ports); }
