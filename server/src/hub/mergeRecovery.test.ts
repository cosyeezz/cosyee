import { mkdtempSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { normalizeDir } from '../paths.js';
import { assembleRuntimeHub } from './assembly.js';
import type { Actor, Command, Operation } from './contract.js';
import type { MergeGit } from './merge.js';
import { HubMergeLedger } from './mergeLedger.js';
import { MergeRecovery } from './mergeRecovery.js';
import { transition } from './rules.js';
import { HubStore } from './store.js';
import { pinWorkspace } from './workspaceAuthority.js';

let directory: string;
let file: string;
let store: HubStore;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-merge-recovery-'));
  file = join(directory, 'hub.sqlite');
  store = new HubStore(file);
});
afterEach(() => {
  store.close();
  unlinkSync(file);
  rmdirSync(directory);
});

const identity = Symbol();
const user: Actor = { role: 'user' };
function op(id: string, actor: Actor = user): Operation { return { id, actor, fingerprint: id, at: 99 }; }
function approve(ws: string, forged = false) {
  let task = store.create(op(`${ws}:create`), ws, '排序');
  const analyst: Actor = { role: 'analyst', sessionId: task.owners.analyst };
  const architect: Actor = { role: 'architect', sessionId: task.owners.architect };
  function step(actor: Actor, command: Command) {
    const change = transition(task, actor, command, 99);
    const event = forged && command.type === 'deliver' ? { type: 'other' } : command;
    task = store.commit(op(`${ws}:${command.type}`, actor), task.revision, event, change);
  }
  step(analyst, { type: 'baseline', baseline: { goal: '升序', criteria: ['排序'], scope: ['列表'],
    simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改比较器' } });
  step(user, { type: 'intent', key: task.intentKey! });
  step(architect, { type: 'submit', delivery: { base: 'base', commit: 'tip', version: 1, requirement: 1, contract: 0,
    summary: '排序', risks: [], choices: [], evidence: [{ criterion: '排序', environment: '合成', method: '点击',
      wiring: '列表', result: 'pass', log: { ref: 'log', digest: 'digest' } }] } });
  step(analyst, { type: 'accept', pass: true, version: 1, reason: '已核对' });
  step(user, { type: 'deliver', key: task.deliveryKey!, op: 'merge' });
  return task;
}

function port() {
  return {
    inspect: vi.fn<MergeGit['inspect']>(async r => ({ head: 'tip', base: 'base', ancestor: true, evidence: r.approved.evidence })),
    apply: vi.fn<MergeGit['apply']>(async () => 'accepted' as const),
    reconcile: vi.fn<MergeGit['reconcile']>(async r => ({ id: r.id, commit: 'done', parents: ['base', 'tip'] })),
  };
}
function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it('总装在检查期间同目录撤权重授，不用旧现场作废，下一轮只查原号', async () => {
  const task = approve('ws');
  const path = normalizeDir(realpathSync(directory));
  let grant: ReturnType<typeof pinWorkspace> | undefined = pinWorkspace(task.workspaceId, path);
  const git = port();
  const entered = latch(), resume = latch();
  git.inspect.mockImplementationOnce(async request => {
    entered.release();
    await resume.wait;
    return { head: 'changed', base: 'base', ancestor: true, evidence: request.approved.evidence };
  });
  const hub = assembleRuntimeHub({
    databasePath: file, mergeGit: git, report: vi.fn(), attachChannel: () => () => {},
    authority: { grants: () => grant ? [grant] : [], inspect: p => p === path ? grant : undefined,
      registered: () => undefined },
    gate: { authorize: () => undefined },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    runs: { current: () => undefined, consume: async () => undefined },
    proposals: { target: () => undefined, consume: async () => undefined },
  }, {
    local: { list: () => ({ current: path, list: [{ path, name: '工程' }] }) },
    owners: () => ({ async ensureOwner() {}, async inspectLetter() { return 'unknown'; },
      async deliverLetter() { return 'accepted'; } }),
  });
  try {
    const flight = hub.recover();
    await Promise.race([entered.wait, flight]);
    expect(git.inspect).toHaveBeenCalledTimes(1);
    grant = undefined;
    grant = pinWorkspace(task.workspaceId, path);
    resume.release();
    await flight;
    const ledger = new HubMergeLedger(file);
    try {
      expect((await ledger.load(task.id, task.revision))?.record?.state).toBe('unknown');
      expect(store.get(task.id)).toEqual(task);
      expect(git.reconcile).not.toHaveBeenCalled();
      await hub.recover();
      expect(git.reconcile).toHaveBeenCalledTimes(1);
      expect(git.reconcile).toHaveBeenCalledWith(git.inspect.mock.calls[0][0]);
      expect(git.inspect).toHaveBeenCalledTimes(1);
      expect(git.apply).not.toHaveBeenCalled();
      expect(store.get(task.id)?.phase).toBe('merged');
    } finally { ledger.close(); }
  } finally { resume.release(); await hub.close(); }
});

it('空候选页不中断，只有阶段不执行；合并唤醒并接住在途新批准', async () => {
  approve('fake', true);
  for (let i = 0; i < 65; i++) store.create(op(`other:${i}`), 'other', '待分析');
  approve('first');
  const git = port();
  const recovery = new MergeRecovery(file, git, () => identity, vi.fn());
  git.apply.mockImplementationOnce(async () => {
    approve('second');
    void recovery.wake();
    return 'accepted' as const;
  });
  const flight = recovery.wake();
  expect(recovery.wake()).toBe(flight);
  await flight;
  await recovery.wake();
  expect(git.inspect.mock.calls.map(([r]) => r.workspaceId)).toEqual(['first', 'second']);
  expect(git.apply).toHaveBeenCalledTimes(2);
  expect(git.reconcile).toHaveBeenCalledTimes(2);
});

it('后序任务查证中唤醒，重查前序未决原号并落账，不重复执行', async () => {
  const first = approve('first');
  const second = approve('second');
  const git = port();
  const recovery = new MergeRecovery(file, git, () => identity, vi.fn());
  git.reconcile.mockResolvedValueOnce('unknown').mockImplementationOnce(async r => {
    void recovery.wake();
    return { id: r.id, commit: 'done', parents: ['base', 'tip'] };
  });
  await recovery.wake();
  const firstId = `hub:merge:${first.id}:${first.revision}`;
  expect(git.reconcile.mock.calls.map(([r]) => r.id)).toEqual([
    firstId, `hub:merge:${second.id}:${second.revision}`, firstId,
  ]);
  expect(git.inspect).toHaveBeenCalledTimes(2);
  expect(git.apply).toHaveBeenCalledTimes(2);
  expect(store.get(first.id)?.mergeCommit).toBe('done');
  expect(store.get(second.id)?.mergeCommit).toBe('done');
});

it.each(['unknown', 'accepted'] as const)('重开只按 %s 原号查证，撤权不重发', async state => {
  const task = approve('ws');
  const git = port();
  git.apply.mockResolvedValueOnce(state);
  if (state === 'accepted') git.reconcile.mockResolvedValueOnce('unknown');
  const first = new MergeRecovery(file, git, () => identity, vi.fn());
  await first.wake();
  await first.stop();
  expect(store.get(task.id)).toEqual(task);
  let grant: false | symbol = false;
  const calls = git.reconcile.mock.calls.length;
  const next = new MergeRecovery(file, git, () => grant, vi.fn());
  await next.wake();
  expect(git.reconcile).toHaveBeenCalledTimes(calls);
  expect(store.get(task.id)).toEqual(task);
  grant = Symbol();
  await next.wake();
  expect(git.inspect).toHaveBeenCalledTimes(1);
  expect(git.apply).toHaveBeenCalledTimes(1);
  expect(git.reconcile).toHaveBeenLastCalledWith(git.apply.mock.calls[0]![0]);
  expect(store.get(task.id)?.mergeCommit).toBe('done');
});

it.each(['stop', 'revoke'])('占号前 %s 不写账本、不检查现场', async action => {
  const task = approve('ws');
  const git = port();
  const recovery = new MergeRecovery(file, git, () => {
    if (action === 'stop') void recovery.stop();
    return action !== 'revoke' && identity;
  }, vi.fn());
  await recovery.wake();
  expect(git.inspect).not.toHaveBeenCalled();
  expect(git.apply).not.toHaveBeenCalled();
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_merge_ledger'").get()).toBeUndefined();
  } finally { db.close(); }
  expect(store.get(task.id)).toEqual(task);
});

it.each(['tip', 'changed'])('检查中撤权再授，旧代次现场 %s 不得执行或作废', async head => {
  const task = approve('ws');
  const git = port();
  let generation: symbol | false = identity;
  const recovery = new MergeRecovery(file, git, () => generation, vi.fn());
  git.inspect.mockImplementationOnce(async r => {
    generation = false;
    await Promise.resolve();
    generation = Symbol();
    return { head, base: 'base', ancestor: true, evidence: r.approved.evidence };
  });
  await recovery.wake();
  expect(git.inspect).toHaveBeenCalledTimes(1);
  expect(git.apply).not.toHaveBeenCalled();
  const ledger = new HubMergeLedger(file);
  try { expect((await ledger.load(task.id, task.revision))?.record?.state).toBe('unknown'); }
  finally { ledger.close(); }
  expect(store.get(task.id)).toEqual(task);
});

it.each(['stop', 'revoke'])('检查中 %s 保留未知原号，不执行、不作废', async action => {
  const task = approve('ws');
  const git = port();
  let allowed: symbol | false = identity;
  const recovery = new MergeRecovery(file, git, () => allowed, vi.fn());
  git.inspect.mockImplementationOnce(async r => {
    if (action === 'stop') void recovery.stop();
    else allowed = false;
    return { head: action === 'stop' ? 'tip' : 'changed', base: 'base', ancestor: true, evidence: r.approved.evidence };
  });
  await recovery.wake();
  expect(git.apply).not.toHaveBeenCalled();
  const ledger = new HubMergeLedger(file);
  try {
    expect((await ledger.load(task.id, task.revision))?.record).toMatchObject({
      state: 'unknown', request: { id: `hub:merge:${task.id}:${task.revision}` },
    });
  } finally { ledger.close(); }
  expect(store.get(task.id)).toEqual(task);
  git.reconcile.mockResolvedValue('unknown');
  await new MergeRecovery(file, git, () => identity, vi.fn()).wake();
  expect(git.inspect).toHaveBeenCalledTimes(1);
  expect(git.apply).not.toHaveBeenCalled();
  expect(git.reconcile).toHaveBeenCalledTimes(1);
  expect(git.reconcile).toHaveBeenCalledWith(git.inspect.mock.calls[0]![0]);
  expect(store.get(task.id)).toEqual(task);
});

it('占号后撤权保留未知，不因重新授权重复执行', async () => {
  const task = approve('ws');
  const git = port();
  git.reconcile.mockResolvedValue('unknown');
  const allowed = vi.fn((): symbol | false => identity).mockReturnValueOnce(identity).mockReturnValueOnce(identity)
    .mockReturnValueOnce(identity).mockReturnValueOnce(false);
  const recovery = new MergeRecovery(file, git, allowed, vi.fn());
  await recovery.wake();
  await recovery.wake();
  expect(git.apply).not.toHaveBeenCalled();
  expect(git.reconcile).toHaveBeenCalledTimes(1);
  expect(store.get(task.id)).toEqual(task);
});

it('停止等待已调用的 apply 及终证，不再开始下一条', async () => {
  const task = approve('a');
  const later = approve('b');
  const git = port();
  const started = latch();
  const finish = latch();
  git.apply.mockImplementationOnce(async () => {
    started.release();
    await finish.wait;
    return 'accepted' as const;
  });
  const recovery = new MergeRecovery(file, git, () => identity, vi.fn());
  const flight = recovery.wake();
  await started.wait;
  const stopped = recovery.stop();
  finish.release();
  expect(stopped).toBe(flight);
  await stopped;
  expect(store.get(task.id)?.mergeCommit).toBe('done');
  await recovery.wake();
  expect(git.apply).toHaveBeenCalledTimes(1);
  expect(store.get(later.id)).toEqual(later);
});
