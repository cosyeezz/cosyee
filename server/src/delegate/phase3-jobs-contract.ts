import type { DelegateNotification } from '@cosyee/shared';
import type { PersistedJob } from './record.js';

/** Trusted session lookup. No inferred parent from a tool parameter or a task. */
export type RelationLookup = (sessionId: string) =>
  | { kind: 'main' | 'independent' | 'user' }
  | { kind: 'delegate'; parent: string }
  | undefined;
export interface AttemptKey { taskId: string; attemptId: string }
export interface NewTask extends AttemptKey { child: string; requirement: string; description?: string }
/** Injected by the fixture owner, never by the tool or imported record. */
export interface JobSources {
  message?(messageId: string): AttemptKey | undefined;
  legacy?(conversationId: string, toolUseId: string): (AttemptKey & { parent: string; child: string; resultId: string }) | undefined;
}
export interface Outcome {
  state: 'done' | 'error' | 'cancelled';
  partialRef?: string;
  error?: string;
  resultId?: string;
  text?: string;
}
export interface ResultNotice extends AttemptKey {
  resultId: string;
  description: string;
  status: Outcome['state'];
  error?: string;
}
export interface LegacyResult {
  job: Pick<PersistedJob, 'conversationId' | 'toolUseId' | 'prompt' | 'description'>;
  notification: Pick<DelegateNotification, 'conversationId' | 'toolUseId' | 'resultId' | 'result' | 'status' | 'error'>;
  delivered: boolean;
  unread: boolean;
  truncated: boolean;
  /** Pure lookup only. Sources that acknowledge on read must not be registered. */
  readResult(id: string): Promise<string | null>;
}
