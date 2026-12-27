import type { DrainReason } from '../../claude/runnerTypes.js';
import type { InflightPhase } from '../../state.js';

interface BoundaryFacts {
  reason: DrainReason;
  closing?: boolean;
  turn: boolean;
  toolRunning: boolean;
  toolResult?: boolean;
  prompt?: boolean;
  compacting?: boolean;
  interrupting?: boolean;
}

// mainEngine.stopAtBoundary / suspendAtBoundary：工具是否仍在运行由宿主从结果和请求推断。
export function atBoundary(f: BoundaryFacts) {
  if (!f.turn || f.closing || f.compacting || f.interrupting) return 'wait';
  if (f.reason === 'handoff') {
    if (f.prompt) return 'cancel-cards';
    return f.toolRunning ? 'wait' : 'interrupt';
  }
  return !f.prompt && f.toolResult && !f.toolRunning ? 'suspend' : 'wait';
}

interface RunnerFacts {
  phase: InflightPhase | null;
  toolUseId?: string;
  awaitingBackground?: boolean;
}

type DrainState =
  | { outcome: 'waiting'; reason: DrainReason; deadline: number; checkAt: number }
  | { outcome: 'idle' | 'waiting-user' | 'tool-boundary' | 'text-done' | 'cancelled' }
  | { outcome: 'forced'; timedOut: boolean; phase: 'generating' | 'tool-running'; toolUseId?: string };

function forced(r: RunnerFacts, timedOut: boolean): DrainState {
  return r.phase === 'tool-running'
    ? { outcome: 'forced', timedOut, phase: r.phase, toolUseId: r.toolUseId }
    : { outcome: 'forced', timedOut, phase: 'generating' };
}

// Manager.waitForSessionDrain：已有待答优先于显式强停。
export function beginDrain(r: RunnerFacts & { idle: boolean; prompt?: boolean }, now: number,
  reason: DrainReason, timeoutMs = 180_000, force = false): DrainState {
  if (r.idle) return { outcome: 'idle' };
  if (r.phase === 'waiting-user' || r.prompt) return { outcome: 'waiting-user' };
  if (force) return forced(r, false);
  const deadline = now + Math.max(0, timeoutMs);
  return { outcome: 'waiting', reason, deadline, checkAt: Math.min(deadline, now + 20_000) };
}

type DrainEvent =
  | { type: 'cancel' | 'waiting-user' | 'text-done' | 'tool-boundary' }
  | { type: 'force' | 'exit'; runner: RunnerFacts }
  | { type: 'tick'; runner: RunnerFacts; now: number };

// Manager.onTurnEnd / onPhase / onClose 和排空计时器；只投递匹配当前 waiter 的事件。
export function advanceDrain(state: DrainState, event: DrainEvent): DrainState {
  if (state.outcome !== 'waiting') return state;
  switch (event.type) {
    case 'cancel': return { outcome: 'cancelled' };
    case 'waiting-user': case 'text-done': case 'tool-boundary': return { outcome: event.type };
    case 'exit': case 'force': return forced(event.runner, false);
    case 'tick': {
      const { now, runner } = event;
      if (now >= state.deadline) return forced(runner, true);
      if (now < state.checkAt) return state;
      const background = state.reason === 'account' && runner.awaitingBackground;
      if (!background && (runner.phase === 'generating' || runner.phase === null)) return forced(runner, false);
      return { ...state, checkAt: Math.min(state.deadline, now + 1_000) };
    }
  }
}

// Manager.cancelSessionDrain / cancelDrainSessions：另一排空仍在时不能动它的记录和暂扣。
export function cancelDrainEffects(f: {
  outcome: DrainState['outcome']; stillDraining: boolean; stillHolding: boolean;
  idle: boolean; inflight: InflightPhase | null; release?: boolean;
}) {
  const clear = f.outcome === 'forced' ? f.idle :
    (f.outcome === 'tool-boundary' || f.outcome === 'text-done') && f.inflight === 'drained';
  return {
    clearInflight: !f.stillDraining && clear,
    releaseRestart: !f.stillDraining && !f.stillHolding && f.release !== false,
  };
}
