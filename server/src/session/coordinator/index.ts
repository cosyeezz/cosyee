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

  state(id: string) {
    if (this.closed) return 'closed';
    const box = this.source.mailbox();
    const pending = box?.hasPending(id);
    const holds = pending ? box?.holdReasons(id) : undefined;
    const flow = this.source.flow(id);
    return sessionPhase({ ...this.source.facts(id), engine: this.source.runners.get(id)?.status,
      pending, holds, waitingEnv: holds?.includes('env'), compacting: flow.compact || flow.quota,
      switching: flow.switching, handingOff: flow.handoff, draining: this.isDraining(id) });
  }

  override forget(id: string) {
    this.recovery.forget(id);
    super.forget(id);
  }
}

export function createCoordinator(ports: Ports) { return new SessionCoordinator(ports); }
