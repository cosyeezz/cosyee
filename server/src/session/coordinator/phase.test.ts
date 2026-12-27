import { expect, it } from 'vitest';
import type { SessionPhase } from '@cosyee/shared';
import { sessionPhase, type PhaseFacts } from './phase.js';

// 从上到下首个命中者胜出；每一层同时覆盖与下一层重叠的情形。
const table: [PhaseFacts, SessionPhase][] = [
  [{ closed: true, draining: true }, 'closed'],
  [{ draining: true, switching: true }, 'draining'],
  [{ switching: true, handingOff: true }, 'switching'],
  [{ handingOff: true, compacting: true }, 'handing-off'],
  [{ compacting: true, prompt: true }, 'compacting'],
  [{ stop: 'compacting' }, 'compacting'],
  [{ prompt: true, engine: 'running', waitingEnv: true }, 'waiting-user'],
  [{ prompt: true, stop: 'waiting' }, 'waiting-user'],
  [{ waitingEnv: true, engine: 'starting' }, 'waiting-env'],
  [{ engine: 'starting' }, 'running'],
  [{ engine: 'running', stop: 'waiting' }, 'running'],
  [{ stop: 'retrying' }, 'running'],
  [{ stop: 'waiting', pending: true }, 'waiting-retry'],
  [{ pending: true }, 'running'],
  [{ pending: true, holds: ['restart', 'switch'] }, 'draining'],
  [{ pending: true, holds: ['switch', 'handoff'] }, 'switching'],
  [{ pending: true, holds: ['compact', 'handoff'] }, 'handing-off'],
  [{ pending: true, holds: ['env', 'compact'] }, 'compacting'],
  [{ pending: true, holds: ['env'] }, 'waiting-env'],
  [{ pending: true, holds: ['imported'] }, 'idle'],
  [{ engine: 'running', pending: true, holds: ['restart'] }, 'running'],
  [{ holds: ['env'] }, 'idle'],
  [{ engine: 'exited' }, 'idle'],
  [{ engine: 'idle', stop: 'stopped' }, 'idle'],
  [{ stop: 'gave_up' }, 'idle'],
  [{}, 'idle'],
];

it.each(table)('%j → %s', (facts, expected) => {
  expect(sessionPhase(facts)).toBe(expected);
});
