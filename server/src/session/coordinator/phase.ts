import type { RunStatus, StopState } from '@cosyee/shared';
import type { HoldReason, SessionPhase } from '../types.js';

export interface PhaseFacts {
  engine?: RunStatus;
  pending?: boolean;
  /** 队首的暂扣，不代表当前回合也在排空。 */
  holds?: readonly (HoldReason | 'imported')[];
  prompt?: boolean;
  stop?: StopState;
  compacting?: boolean;
  handingOff?: boolean;
  switching?: boolean;
  draining?: boolean;
  waitingEnv?: boolean;
  closed?: boolean;
}

export function sessionPhase(f: PhaseFacts): SessionPhase {
  if (f.closed) return 'closed';
  if (f.draining) return 'draining';
  if (f.switching) return 'switching';
  if (f.handingOff) return 'handing-off';
  if (f.compacting || f.stop === 'compacting') return 'compacting';
  if (f.prompt) return 'waiting-user';
  if (f.waitingEnv) return 'waiting-env';
  if (f.engine === 'starting' || f.engine === 'running' || f.stop === 'retrying') return 'running';
  if (f.stop === 'waiting') return 'waiting-retry';
  if (!f.pending) return 'idle';
  if (f.holds?.includes('restart')) return 'draining';
  if (f.holds?.includes('switch')) return 'switching';
  if (f.holds?.includes('handoff')) return 'handing-off';
  if (f.holds?.includes('compact')) return 'compacting';
  if (f.holds?.includes('env')) return 'waiting-env';
  return f.holds?.includes('imported') ? 'idle' : 'running';
}
