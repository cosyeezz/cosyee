import { TERMINAL_TURN_STATES, type CollabDb, type TurnState } from './db.js';
import type { SessionMessenger, SessionMsgMode } from './sessionMsg.js';
import type { Activity, Decision, DeliveryEvidence } from './phase3-contract.js';

/** Only for a fresh command. A reconciliation decision never calls this path. */
export function sendPeer(messenger: Pick<SessionMessenger, 'send'>, from: string, command: Record<string, unknown>) {
  return messenger.send(from, command);
}

export function route(kind: 'delegate' | 'independent', activity: Activity, mode: SessionMsgMode, steer: boolean) {
  return {
    reply: kind === 'delegate' ? 'notice' : 'manual',
    schedule: activity === 'compacting' ? 'defer' : activity === 'running' ? 'enqueue' : 'start',
    legacy: mode === 'steer' ? 'next' : 'later',
    runtime: mode === 'steer' && !steer ? null : mode,
  } as const;
}

type Projection = Omit<DeliveryEvidence, 'messageId' | 'out' | 'inbox'>;

/** Read the same outbound conversation and latest turn RemoteBackend.run(attach) would use. */
export function inspectMail(db: CollabDb, messageId: string, projection: Projection) {
  const out = db.getMailOut(messageId);
  const inbox = db.getMailIn(messageId);
  let remote = projection.remote;
  if (remote && out) {
    const task = db.getTask(out.task_id);
    const latest = db.getLatestTurn(out.task_id);
    if (task?.role !== 'out' || task.peer !== out.peer || latest?.turn !== out.turn ||
        task.session_id !== remote.pending?.sessionId) {
      remote = { ...remote, pending: null };
    }
  }
  return reconcile({ ...projection, messageId, remote, out, inbox });
}

/** No writer, retry timer or second queue. Absence is distinct from a known dequeue/crash. */
export function reconcile(e: DeliveryEvidence) {
  const { messageId, out, inbox, remote, receipt, inputs, append, queueStore } = e;
  const accepted = !!(out || inbox);
  const received = !!inbox || out?.acked_at != null;
  const processed = inbox?.processed_at != null;
  const pendingOut = !!out && out.acked_at == null && out.failed_at == null;
  const confirmed = receipt === 'confirmed';
  let terminal: TurnState | null = null;
  let turnId: string | undefined;
  function result(decision: Decision, reason?: string) {
    return { messageId, accepted, received, processed, pendingOut, confirmed, terminal, decision, reason,
      peer: decision === 'attach' ? out?.peer : undefined };
  }
  if (!messageId.trim() || (out && out.id !== messageId) || (inbox && inbox.id !== messageId) ||
      (out && inbox && (out.type !== inbox.type || out.task_id !== inbox.task_id || out.turn !== inbox.turn || out.payload !== inbox.payload))) {
    return result('review', 'identity');
  }
  for (const turn of e.turns ?? []) {
    if (!turn.messageIds.includes(messageId)) continue;
    if (!turn.turnId || (turnId && turnId !== turn.turnId)) return result('review', 'turn conflict');
    turnId = turn.turnId;
    if (!TERMINAL_TURN_STATES.has(turn.state)) continue;
    if (terminal && terminal !== turn.state) return result('review', 'terminal conflict');
    terminal = turn.state;
  }
  if (receipt === 'reserved' || receipt === 'unknown' || inputs === 'unknown' ||
      (append && append !== 'queued') || (queueStore && queueStore !== 'queued')) {
    return result('review', 'uncertain delivery');
  }
  const owners = [append, queueStore, inputs].filter(v => v === 'queued').length;
  const downstream = owners > 0 || confirmed || !!turnId || inputs === 'started';
  if (owners > 1 || (owners && (confirmed || turnId || inputs === 'started')) || (pendingOut && (received || downstream))) {
    return result('review', 'conflicting owners');
  }
  const taskMail = out?.type === 'task.new' || out?.type === 'task.append';
  if (taskMail || remote) {
    if (!taskMail || !out || !remote?.authorized || remote.job?.conversationId !== out.task_id ||
        remote.pending?.peer !== out.peer || remote.turn !== out.turn) return result('review', 'unmatched job');
  }
  if (out?.failed_at != null) return received || downstream ? result('review', 'failed with evidence') : result('failed');
  if (inbox?.error) return downstream ? result('review', 'processing conflict') : result('failed');
  if (inbox && !processed && !owners) return result('review', 'dispatch incomplete');
  if (terminal) return result('terminal');
  if (taskMail) return result('attach');
  if (pendingOut) return result('mailbox');
  return received || downstream ? result('observe') : result('review', 'no evidence');
}
