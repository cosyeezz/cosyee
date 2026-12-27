import type { Coordinator } from '../types.js';
import { Drains, type DrainPorts } from './drain.js';
import { sessionPhase, type PhaseFacts } from './phase.js';

import { Startup } from './startup.js';
import type { RecoveryPorts } from './recovery.js';

interface Ports extends DrainPorts {
  recovery: RecoveryPorts;
  facts(id: string): PhaseFacts;
}

class SessionCoordinator extends Drains implements Pick<Coordinator, 'state' | 'dispose'> {
  private tails = new Map<string, Promise<void>>();
  private generations = new Map<string, object>();
  readonly recovery: Startup;
  constructor(private readonly source: Ports) {
    super(source);
    this.recovery = new Startup(source.recovery, this, source);
  }

  override dispose() {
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

  // 只串行受理，不把安全点的等待、强停或取消排在长任务后面。
  serial<T>(id: string, action: (current: () => boolean) => Promise<T>): Promise<T | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    let generation = this.generations.get(id);
    if (!generation) this.generations.set(id, generation = {});
    const previous = this.tails.get(id) ?? Promise.resolve();
    let active = true;
    const current = () => active && !this.closed && this.generations.get(id) === generation;
    const result = previous.then(() => current() ? action(current) : undefined);
    const done = () => {
      active = false;
      if (this.tails.get(id) === tail) {
        this.tails.delete(id);
        this.generations.delete(id);
      }
    };
    const tail = result.then(done, done);
    this.tails.set(id, tail);
    return result;
  }

  override forget(id: string) {
    this.generations.delete(id);
    this.recovery.forget(id);
    super.forget(id);
  }
}

export function createCoordinator(ports: Ports) { return new SessionCoordinator(ports); }
