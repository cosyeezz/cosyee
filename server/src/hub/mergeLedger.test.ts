import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Actor, Command, Operation } from './contract.js';
import { executeMerge, type MergeGit, type MergeRequest } from './merge.js';
import { HubMergeLedger } from './mergeLedger.js';
import { transition } from './rules.js';
import { HubStore } from './store.js';

let directory: string;
let file: string;
let store: HubStore;
const handles: HubMergeLedger[] = [];
function sql(statement: string) {
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new sqlite.DatabaseSync(file);
  try { db.exec(statement); } finally { db.close(); }
}
function open() {
  const ledger = new HubMergeLedger(file, () => 123);
  handles.push(ledger);
  return ledger;
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-merge-ledger-'));
  file = join(directory, 'hub.sqlite');
  store = new HubStore(file);
});
afterEach(() => {
  for (const ledger of handles.splice(0)) ledger.close();
  store.close();
  unlinkSync(file);
  rmdirSync(directory);
});

function fixture(invalid?: 'actor' | 'key' | 'accept' | 'snapshot', reviewed = false) {
  const user: Actor = { role: 'user' };
  const op = (id: string, actor: Actor): Operation => ({ id, actor, fingerprint: `fp:${id}`, at: 99 });
  let task = store.create(op('create', user), 'ws', '排序');
  const analyst: Actor = { role: 'analyst', sessionId: task.owners.analyst };
  const architect: Actor = { role: 'architect', sessionId: task.owners.architect };
  function step(actor: Actor, command: Command) {
    const change = transition(task, actor, command, 99);
    if (command.type === 'accept' && invalid === 'accept') actor = architect;
    if (command.type === 'deliver') {
      if (invalid === 'actor') actor = analyst;
      if (invalid === 'key') command.key = 'old';
      if (invalid === 'snapshot') change.task.approved!.summary = '另一版';
    }
    task = store.commit(op(command.type, actor), task.revision, command, change);
  }
  step(analyst, { type: 'baseline', baseline: { goal: '升序', criteria: ['排序'], scope: ['列表'],
    simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改比较器' } });
  step(user, { type: 'intent', key: task.intentKey! });
  if (reviewed) {
    step(architect, { type: 'propose', artifact: { ref: 'contract', digest: 'digest' }, wiring: ['列表'] });
    step(analyst, { type: 'review', proposal: task.proposal!, pass: true, reason: '已复审' });
  }
  step(architect, { type: 'submit', delivery: { base: 'base', commit: 'tip', version: 1, requirement: 1, contract: task.contract,
    summary: '排序', risks: [], choices: [], evidence: [{ criterion: '排序', environment: '合成', method: '点击',
      wiring: '列表', result: 'pass', log: { ref: 'log', digest: 'digest' } }] } });
  step(analyst, { type: 'accept', pass: true, version: 1, reason: '已核对' });
  step(user, { type: 'deliver', key: task.deliveryKey!, op: 'merge' });
  const { id: taskId, revision, workspaceId } = task;
  const request: MergeRequest = { id: `hub:merge:${taskId}:${revision}`, taskId, revision, workspaceId, approved: task.approved! };
  if (task.reviewed) request.reviewed = task.reviewed;
  return { task, taskId, revision, request, ledger: open() };
}

it.each(['actor', 'key', 'accept', 'snapshot'] as const)('伪批准 %s 不得占号', async invalid => {
  const { taskId, revision, request, ledger } = fixture(invalid);
  const snapshot = (await ledger.load(taskId, revision))!;
  expect(snapshot.approval).toBeUndefined();
  expect(await ledger.cas(snapshot, { request, state: 'unknown' })).toBe(false);
});

it('固定原号、全量批准和当前版本，双连接仅一个占号成功，已受理不能回退', async () => {
  const { taskId, revision, request, ledger } = fixture();
  const peer = open();
  const snapshot = (await ledger.load(taskId, revision))!;
  const claim = { request, state: 'unknown' } as const;
  expect(await ledger.cas(snapshot, { ...claim, request: { ...request, id: 'other' } })).toBe(false);
  const other = structuredClone(request);
  other.approved.evidence[0]!.log.digest = 'changed';
  expect(await ledger.cas(snapshot, { ...claim, request: other })).toBe(false);
  expect(await ledger.cas(snapshot, { request, state: 'merged', commit: 'done' })).toBe(false);
  const prior = (await peer.load(taskId, revision))!;
  expect(await ledger.cas(snapshot, claim)).toBe(true);
  expect(await peer.cas(prior, claim)).toBe(false);
  const claimed = (await peer.load(taskId, revision))!;
  expect(await peer.cas(claimed, { request, state: 'accepted' })).toBe(true);
  expect(await ledger.cas(claimed, { request, state: 'stale' })).toBe(false);
  const accepted = (await ledger.load(taskId, revision))!;
  expect(await ledger.cas(accepted, claim)).toBe(false);
  expect(await ledger.cas(accepted, { request, state: 'merged', commit: 'tip' })).toBe(false);
  expect(await ledger.cas(accepted, { request, state: 'merged', commit: 'done' })).toBe(true);
  expect(await peer.cas((await peer.load(taskId, revision))!, { request, state: 'stale' })).toBe(false);
});

it('读后业务版本前进，即便再次读取同一批准也不能占号', async () => {
  const { task, taskId, revision, request, ledger } = fixture();
  const prior = (await ledger.load(taskId, revision))!;
  store.commit({ id: 'later', actor: { role: 'analyst', sessionId: task.owners.analyst }, at: 100, fingerprint: 'later' },
    revision, { type: 'later' }, { task: { ...task, revision: revision + 1 }, notices: [] });
  const claim = { request, state: 'unknown' } as const;
  expect(await ledger.cas(prior, claim)).toBe(false);
  expect(await ledger.cas((await ledger.load(taskId, revision))!, claim)).toBe(false);
});

it('占号、受理及合并后，即便普通写使用最新版本也返回 409', async () => {
  const { taskId, revision, request, ledger } = fixture();
  for (const record of [{ request, state: 'unknown' }, { request, state: 'accepted' },
    { request, state: 'merged', commit: 'done' }] as const) {
    expect(await ledger.cas((await ledger.load(taskId, revision))!, record)).toBe(true);
    const task = store.get(taskId)!;
    const snapshot = store.snapshot();
    const id = `later:${record.state}`;
    expect(() => store.commit({ id, actor: { role: 'analyst', sessionId: task.owners.analyst }, at: 100, fingerprint: id },
      task.revision, { type: 'later' }, { task: { ...task, revision: task.revision + 1 }, notices: [] }))
      .toThrow(expect.objectContaining({ status: 409 }));
    expect(store.snapshot()).toEqual(snapshot);
    expect((await ledger.load(taskId, revision))?.record).toEqual(record);
  }
});

it.each([false, true])('失效占号跨重开不可回收，保留基线与契约（已复审：%s）', async reviewed => {
  const { task, taskId, revision, request, ledger } = fixture(undefined, reviewed);
  const snapshot = store.snapshot();
  const letters = store.letters(taskId);
  expect(await ledger.cas((await ledger.load(taskId, revision))!, { request, state: 'stale' })).toBe(true);
  ledger.close();
  const peer = open();
  const stale = (await peer.load(taskId, revision))!;
  expect(stale.record?.state).toBe('stale');
  expect(stale.approval).toEqual(task);
  expect(await peer.cas(stale, { request, state: 'unknown' })).toBe(false);
  const build = { ...task, phase: 'build' as const, revision: revision + 1, updatedAt: 123 };
  delete build.approved;
  delete build.delivery;
  delete build.deliveryKey;
  const event = { type: 'mergeStale', approvalRevision: revision };
  const fingerprint = createHash('sha256').update(JSON.stringify([request, event])).digest('hex');
  expect(store.snapshot()).toEqual({ revision: snapshot.revision + 1, tasks: [build], entries: [...snapshot.entries,
    { taskId, revision: build.revision, task: build, event,
      operation: { id: request.id, actor: { role: 'mergeHost' }, at: 123, fingerprint } }] });
  expect(store.letters(taskId)).toEqual(letters);
  const actor: Actor = { role: 'architect', sessionId: task.owners.architect };
  expect(() => transition(stale.task, actor, { type: 'submit', delivery: request.approved }, 124)).toThrow();
  const command: Command = { type: 'submit', delivery: { ...request.approved, version: task.submission + 1,
    commit: 'new-tip', evidence: request.approved.evidence.map(e => ({ ...e, log: { ref: 'new', digest: 'new' } })) } };
  const change = transition(stale.task, actor, command, 124);
  expect(change.task.phase).toBe('acceptance');
  store.commit({ id: 'resubmit', actor, at: 124, fingerprint: 'resubmit' }, build.revision, command, change);
  expect(await open().load(taskId, revision)).toEqual({ ...stale, task: change.task });
});

it('受理断线后全库重开仅按原号对账，终态重放不写业务日志或信件', async () => {
  const { task, taskId, revision, request, ledger } = fixture();
  const snapshot = store.snapshot();
  const letters = store.letters(taskId);
  const calls: string[] = [];
  const git: MergeGit = {
    async inspect() { calls.push('inspect'); return { head: 'tip', base: 'base', ancestor: true, evidence: request.approved.evidence }; },
    async apply(r) { calls.push(`apply:${r.id}`); throw new Error('断线'); },
    async reconcile(r) { calls.push(`check:${r.id}`); return { id: r.id, commit: 'done', parents: ['base', 'tip'] }; },
  };
  const grant = Symbol();
  expect((await executeMerge(taskId, revision, ledger, git, () => grant)).state).toBe('unknown');
  ledger.close();
  store.close();
  store = new HubStore(file);
  const peer = open();
  expect((await peer.load(taskId, revision))?.record).toEqual({ request, state: 'unknown' });
  const merged = await executeMerge(taskId, revision, peer, git, () => grant);
  expect(merged).toEqual({ request, state: 'merged', commit: 'done' });
  expect(await executeMerge(taskId, revision, open(), git, () => grant)).toEqual(merged);
  expect(calls).toEqual(['inspect', `apply:${request.id}`, `check:${request.id}`]);
  const result = { ...task, revision: revision + 1, updatedAt: 123, phase: 'merged', mergeCommit: 'done' };
  const event = { type: 'merged', approvalRevision: revision, commit: 'done' };
  const fingerprint = createHash('sha256').update(JSON.stringify([request, event])).digest('hex');
  expect(store.snapshot()).toEqual({ revision: snapshot.revision + 1, tasks: [result], entries: [...snapshot.entries,
    { taskId, revision: result.revision, task: result, event,
      operation: { id: request.id, actor: { role: 'mergeHost' }, at: 123, fingerprint } }] });
  expect(await open().load(taskId, revision)).toEqual({ task: result, approval: task, record: merged });
  expect(store.letters(taskId)).toEqual(letters);
});

it.each(['merged', 'stale'] as const)('%s 终证插入失败回滚台账与日志，重开原号仅结算一次', async state => {
  const { taskId, revision, request, ledger } = fixture();
  const snapshot = store.snapshot();
  const letters = store.letters(taskId);
  const load = async (db: HubMergeLedger) => (await db.load(taskId, revision))!;
  if (state === 'merged') {
    expect(await ledger.cas(await load(ledger), { request, state: 'unknown' })).toBe(true);
    expect(await ledger.cas(await load(ledger), { request, state: 'accepted' })).toBe(true);
    expect(store.snapshot()).toEqual(snapshot);
  }
  const prior = await load(ledger);
  const next = state === 'merged' ? { request, state, commit: 'done' } as const : { request, state } as const;
  sql(`CREATE TRIGGER fail_fact AFTER INSERT ON hub_journal BEGIN SELECT RAISE(ABORT, 'fail fact'); END`);
  await expect(ledger.cas(prior, next)).rejects.toThrow('fail fact');
  ledger.close();
  sql('DROP TRIGGER fail_fact');
  const peer = open();
  expect(await load(peer)).toEqual(prior);
  expect(store.snapshot()).toEqual(snapshot);
  expect(await peer.cas(prior, next)).toBe(true);
  expect(await peer.cas(prior, next)).toBe(false);
  expect((await load(open())).record).toEqual(next);
  expect(store.history(taskId)).toHaveLength(snapshot.entries.length + 1);
  expect(store.letters(taskId)).toEqual(letters);
});

it.each(['missing', 'fingerprint', 'event', 'task'] as const)('重开拒绝缺失或不一致的终证 %s', async damage => {
  const { taskId, revision, request, ledger } = fixture();
  expect(await ledger.cas((await ledger.load(taskId, revision))!, { request, state: 'unknown' })).toBe(true);
  if (damage === 'missing') {
    sql("UPDATE hub_merge_ledger SET state='merged', merge_commit='done'");
  } else {
    expect(await ledger.cas((await ledger.load(taskId, revision))!, { request, state: 'merged', commit: 'done' })).toBe(true);
    const path = { fingerprint: 'operation.fingerprint', event: 'event.commit', task: 'task.mergeCommit' }[damage];
    sql(`UPDATE hub_journal SET entry=json_set(entry,'$.${path}','other') WHERE revision=${revision + 1}`);
  }
  await expect(open().load(taskId, revision)).rejects.toMatchObject({ status: 503 });
});
