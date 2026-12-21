import type { PersistedJob } from '../delegate/record.js';
import type { MailInRow, MailOutRow, TurnState } from './db.js';

/** One target session, one stable mail id. Adapters explicitly report unavailable sources. */
export interface DeliveryEvidence {
  messageId: string;
  out?: MailOutRow | null;
  inbox?: MailInRow | null;
  remote?: {
    job: Pick<PersistedJob, 'conversationId'> | null;
    pending: { peer: string; sessionId: string | null } | null;
    turn: number;
    authorized: boolean;
  };
  append?: 'queued' | 'dequeued' | 'unknown';
  queueStore?: 'queued' | 'dequeued' | 'unknown';
  inputs?: 'queued' | 'started' | 'unknown';
  receipt?: 'reserved' | 'confirmed' | 'unknown';
  turns?: readonly { turnId: string; messageIds: readonly string[]; state: TurnState }[];
}
export type Decision = 'review' | 'mailbox' | 'observe' | 'attach' | 'failed' | 'terminal';
export type Activity = 'idle' | 'running' | 'compacting';
