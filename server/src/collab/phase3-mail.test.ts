import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { scheduler } from '../scheduler/index.js';
import { CollabDb } from './db.js';
import { Mailbox } from './mailbox.js';
import { inspectMail, reconcile, route, sendPeer } from './phase3-mail.js';

const peers = { selfName: () => 'self', resolve: () => undefined, refresh: async () => [] };
const messageId = 'm';
const turn = { messageIds: ['other', messageId], turnId: 'r', state: 'done' as const };
afterEach(async () => { await scheduler.shutdown(); });

it('offline backoff stays with the original outbox; only a matched pending job attaches', async () => {
  const db = new CollabDb(':memory:');
  const mb = new Mailbox({ db, peers });
  try {
    mb.enqueue('B', 'task.new', 'T', 1, { prompt: 'x' }, () => {
      db.insertTask({ task_id: 'T', role: 'out', peer: 'B', session_id: null, origin: null, state: 'sent', created_at: 1, updated_at: 1 });
      db.upsertTurn({ task_id: 'T', turn: 1, state: 'sent', msg_id: null, updated_at: 1 });
    }, messageId);
    await vi.waitFor(() => expect(db.getMailOut(messageId)?.attempts).toBe(1));
    const pending = { peer: 'B', sessionId: null };
    const remote = { job: { conversationId: 'T' }, pending, turn: 1, authorized: true };
    expect(inspectMail(db, messageId, {}).decision).toBe('review');
    for (const change of [{ job: null }, { pending: null }, { turn: 2 }, { authorized: false }, { job: { conversationId: 'X' } }]) {
      expect(inspectMail(db, messageId, { remote: { ...remote, ...change } }).decision).toBe('review');
    }
    expect(inspectMail(db, messageId, { remote })).toMatchObject({ decision: 'attach', pendingOut: true, peer: 'B' });
    expect(db.getLatestTurn('T')?.turn).toBe(1);
    expect(db.getMailOut(messageId)?.attempts).toBe(1);
  } finally { mb.stop(); db.close(); }
});

it('reopens after dequeue before processed; duplicate local receipt cannot establish execution', () => {
  const path = join(tmpdir(), `cosyee-${randomUUID()}.db`);
  let db = new CollabDb(path);
  const mb = new Mailbox({ db, peers });
  mb.stop();
  try {
    expect(mb.receiveLocal(messageId, 'session.msg', messageId, 1, {}).dup).toBe(false);
    expect(mb.receiveLocal(messageId, 'session.msg', messageId, 1, {}).dup).toBe(true);
    db.close(); db = new CollabDb(path);
    expect(inspectMail(db, messageId, { queueStore: 'dequeued' })).toMatchObject({ accepted: true, received: true, processed: false, decision: 'review' });
    db.markMailInProcessed(messageId, 3);
    expect(inspectMail(db, messageId, { receipt: 'confirmed' })).toMatchObject({ processed: true, confirmed: true, decision: 'observe', terminal: null });
  } finally { db.close(); }
});

it('distinguishes transport retries, permanent failure and ack', () => {
  const db = new CollabDb(':memory:');
  const mb = new Mailbox({ db, peers }); mb.stop();
  try {
    const out = mb.enqueue('B', 'session.msg', messageId, 1, {}, undefined, messageId);
    expect(reconcile({ messageId, out }).decision).toBe('mailbox');
    expect(reconcile({ messageId, out: { ...out, failed_at: 2 } }).decision).toBe('failed');
    expect(reconcile({ messageId, out: { ...out, acked_at: 2 } })).toMatchObject({ received: true, processed: false, decision: 'observe' });
    expect(reconcile({ messageId: 'wrong', out }).decision).toBe('review');
  } finally { db.close(); }
});

it('keeps conflicts and uncertainty even with late terminal evidence', () => {
  for (const extra of [{ receipt: 'reserved' }, { append: 'unknown' }, { inputs: 'queued' }, { receipt: 'unknown' }, { queueStore: 'dequeued' }, { append: 'dequeued' }] as const) {
    expect(reconcile({ messageId, turns: [turn], ...extra }).decision).toBe('review');
  }
  expect(reconcile({ messageId }).decision).toBe('review');
  expect(reconcile({ messageId, queueStore: 'queued', inputs: 'queued' }).decision).toBe('review');
  expect(reconcile({ messageId, turns: [turn, { ...turn, state: 'error' }] }).decision).toBe('review');
  expect(reconcile({ messageId, turns: [{ ...turn, messageIds: [] }, turn, turn] })).toMatchObject({ decision: 'terminal', terminal: 'done', confirmed: false });
});

it('ordinary replies use SessionMessenger once; delegate notices wait for compaction', async () => {
  const send = vi.fn(async () => ({ ok: true as const, msgId: messageId, sessionId: 'D' }));
  expect(await sendPeer({ send }, 'S', { session_id: 'D', message: 'hello' })).toMatchObject({ msgId: messageId });
  expect(send).toHaveBeenCalledTimes(1);
  expect(route('independent', 'running', 'steer', false)).toMatchObject({ reply: 'manual', legacy: 'next', runtime: null });
  expect(route('delegate', 'running', 'steer', true)).toMatchObject({ reply: 'notice', runtime: 'steer', schedule: 'enqueue' });
  expect(route('delegate', 'compacting', 'queue', false)).toMatchObject({ schedule: 'defer', legacy: 'later' });
  expect(route('delegate', 'idle', 'queue', false)).toMatchObject({ schedule: 'start', runtime: 'queue' });
});

import { deliveryJournal } from './phase3-mail.js';
import { Storage } from '../storage/index.js';
it('holds incomplete delivery across reopen and records source and envelope conflicts', () => {
  const a = new Storage('instance');
  expect(() => a.transaction(() => deliveryJournal(a).claim('m','A','p'))).toThrow(/standalone/);
  expect(deliveryJournal(a).claim('m','A','p')).toBe('first');
  a.close();
  const b = a.connect();
  try {
    const reopened = deliveryJournal(b);
    expect(reopened.claim('m','A','p')).toBe('review');
    expect(reopened.claim('m','B','p')).toBe('conflict');
    expect(() => reopened.complete('m','B','p')).toThrow(/unmatched/);
    expect(() => b.transaction(() => reopened.complete('m','A','p'))).toThrow(/standalone/);
    expect(reopened.claim('m','A','p')).toBe('review');
    reopened.complete('m','A','p');
    expect(reopened.claim('m','A','p')).toBe('duplicate');
    expect(reopened.claim('m','A','q')).toBe('conflict');
    expect(b.sql('SELECT * FROM delivery_conflicts').all()).toHaveLength(2);
  } finally { b.close(); }
});
