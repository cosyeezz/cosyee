import type { DotState } from '../state.js';
import { createSessions, type SessionDeps } from './index.js';
import { Transcripts } from './transcripts.js';

export function testSessions(dots: DotState, extra?: Partial<SessionDeps> | null,
  cacheFile?: string | null, opts?: ConstructorParameters<typeof Transcripts>[1]) {
  const transcripts = new Transcripts(cacheFile, opts);
  return Object.assign(createSessions({ dots, transcripts, ...extra }), { transcripts });
}

export type TestSessions = ReturnType<typeof testSessions>;

export function testSessionPorts(dots: DotState) {
  const sessions = testSessions(dots);
  return { sessions, transcriptWrites: sessions.transcripts };
}
