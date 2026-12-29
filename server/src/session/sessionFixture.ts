import { sessionPhase } from './coordinator/phase.js';
import type { DotState } from '../state.js';
import { createSessions, type SessionDeps } from './index.js';
import { Transcripts } from './transcripts.js';

export function testSessions(dots: DotState, extra?: Partial<SessionDeps> | null,
  cacheFile?: string | null, opts?: ConstructorParameters<typeof Transcripts>[1]) {
  const transcripts = new Transcripts(cacheFile, opts);
  const phase = extra?.phase ?? ((id: string) => sessionPhase({ engine: dots.engineStatus(id), prompt: dots.hasAttention(id) }));
  return Object.assign(createSessions({ dots, transcripts, phase, pins: { list: () => [], isRunning: () => false }, trash: { list: () => [] }, directoryState: () => phase, ...extra }), { transcripts });
}

export function runningPins(cwd: string, ...ids: string[]): SessionDeps['pins'] {
  return { list: () => ids.map(id => ({ id, cwd, kind: 'manual' })), isRunning: () => true };
}

const active = new WeakMap<DotState, Set<string>>();
export function setTestRunning(dots: DotState, id: string, running: boolean) {
  let ids = active.get(dots);
  if (!ids) {
    ids = new Set();
    active.set(dots, ids);
    dots.engineStatus = sid => active.get(dots)?.has(sid) ? 'running' : 'idle';
  }
  const before = dots.engineStatus(id);
  if (running) ids.add(id);
  else ids.delete(id);
  return dots.setRunning(id, running, before);
}

export type TestSessions = ReturnType<typeof testSessions>;

export function testSessionPorts(dots: DotState) {
  const sessions = testSessions(dots);
  return { sessions, transcriptWrites: sessions.transcripts };
}
