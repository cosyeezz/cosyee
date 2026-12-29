import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { HubTask } from './contract.js';
import { executeMerge, type MergeGit, type MergeLedger, type MergeSnapshot } from './merge.js';
import { transition } from './rules.js';

const identity = Symbol();
function fixture() {
  const task: HubTask = { id: 7, revision: 5, workspaceId: 'ws', original: '排序', phase: 'acceptance',
    owners: { analyst: 'a', architect: 'b' }, updatedAt: 5, requirement: 1, contract: 0, submission: 1, decisions: [],
    baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'], simpleFix: true, singleModule: true,
      unchangedContract: true, rationale: '仅比较器' },
    delivery: { version: 1, requirement: 1, contract: 0, commit: 'tip', base: 'base', summary: '排序', choices: [], risks: [],
      evidence: [{ criterion: '升序', wiring: '列表', environment: '合成', method: '点击', result: 'pass',
        log: { ref: 'log', digest: 'digest' } }] } };
  const accepted = transition(task, { role: 'analyst', sessionId: 'a' },
    { type: 'accept', version: 1, pass: true, reason: '已核验' }, 6).task;
  const approval = transition(accepted, { role: 'user' }, { type: 'deliver', key: accepted.deliveryKey!, op: 'merge' }, 7).task;
  const db: MergeSnapshot = { task: structuredClone(approval), approval };
  const ledger: MergeLedger = {
    async load() { return structuredClone(db); },
    async cas(expected, next) {
      if (!isDeepStrictEqual(db, expected)) return false;
      db.record = structuredClone(next);
      if (next.state === 'merged') db.task = { ...db.task, revision: 8, phase: 'merged', mergeCommit: next.commit };
      return true;
    },
  };
  const live = { base: 'base', head: 'tip', ancestor: true, evidence: structuredClone(approval.approved!.evidence) };
  const fact = { id: 'hub:merge:7:7', commit: 'merged-tip', parents: ['base', 'tip'] };
  const calls: string[] = [];
  const git: MergeGit = {
    async inspect() { calls.push('inspect'); return live; },
    async apply(request) { calls.push(`apply:${db.record?.state}:${request.id}`); return 'accepted'; },
    async reconcile() { calls.push(`inspect:${db.record?.state}`); return fact; },
  };
  const run = () => executeMerge(7, 7, ledger, git, () => identity);
  return { db, ledger, git, live, fact, calls, run };
}

describe('按用户批准版本执行与对账', () => {
  it('先持久占号，受理不算合入，查实后重放不再触碰 Git', async () => {
    const { run, calls, db, git } = fixture();
    const inspect = git.inspect;
    git.inspect = async request => {
      expect(db.record).toEqual({ state: 'unknown', request });
      return inspect(request);
    };
    const result = await run();
    expect(result).toMatchObject({ state: 'merged', commit: 'merged-tip' });
    expect(db.task.mergeCommit).toBe('merged-tip');
    expect(await run()).toEqual(result);
    expect(calls).toEqual(['inspect', 'apply:unknown:hub:merge:7:7', 'inspect:accepted']);
  });

  it.each(['inspect', 'apply', 'reconcile'])('代次在 %s 返回时改变，旧结果不得写账或作废', async stage => {
    const { db, git, ledger, live, calls } = fixture();
    let token = identity;
    if (stage === 'inspect') git.inspect = async () => { token = Symbol(); return live; };
    if (stage === 'apply') git.apply = async () => { token = Symbol(); return 'stale'; };
    if (stage === 'reconcile') git.reconcile = async () => { token = Symbol(); return 'stale'; };
    await executeMerge(7, 7, ledger, git, () => token);
    expect(db.task).toEqual(db.approval);
    expect(db.record?.state).toBe(stage === 'reconcile' ? 'accepted' : 'unknown');
    if (stage === 'inspect') expect(calls).toEqual([]);
  });

  it('没有原始批准或仅持旧版本不放行', async () => {
    const { db, run, calls, ledger, git } = fixture();
    expect((await executeMerge(7, 6, ledger, git, () => identity)).state).toBe('denied');
    delete db.approval;
    expect((await run()).state).toBe('denied');
    expect(calls).toEqual([]);
  });

  it.each(['requirement', 'contract', 'submission'] as const)('任务 %s 漂移即撤销', async field => {
    const { db, run, calls } = fixture();
    db.task[field]++;
    expect((await run()).state).toBe('stale');
    expect(calls).toEqual([]);
  });

  it('同时替换交付与批准证据也不沿用原授权', async () => {
    const { db, run, calls } = fixture();
    db.task.delivery!.evidence[0]!.method = db.task.approved!.evidence[0]!.method = '另一方法';
    expect((await run()).state).toBe('stale');
    expect(calls).toEqual([]);
  });

  it.each(['base', 'head', 'ancestor', 'digest'])('现场 %s 改变后恢复旧值也不重用批准', async field => {
    const { live, run, calls } = fixture();
    const before = structuredClone(live);
    if (field === 'digest') live.evidence[0]!.log.digest = 'changed';
    else if (field === 'ancestor') live.ancestor = false;
    else if (field === 'head' || field === 'base') live[field] = 'moved';
    expect((await run()).state).toBe('stale');
    Object.assign(live, before);
    expect((await run()).state).toBe('stale');
    expect(calls).toEqual(['inspect']);
  });

  it('并发只有占号者可执行', async () => {
    const { run, calls } = fixture();
    const results = await Promise.all([run(), run()]);
    expect(results.map(r => r.state).sort()).toEqual(['conflict', 'merged']);
    expect(calls.filter(c => c === 'inspect')).toHaveLength(1);
    expect(calls.filter(c => c.startsWith('apply'))).toHaveLength(1);
  });

  it.each(['unknown', 'throw'] as const)('检查 %s 后保留原号，恢复只对账', async mode => {
    const { run, calls, db, git } = fixture();
    const before = structuredClone(db.task);
    git.inspect = async request => {
      calls.push(`inspect:${request.id}`);
      if (mode === 'throw') throw new Error('断电');
      return 'unknown';
    };
    git.reconcile = async request => { calls.push(`check:${request.id}`); return 'unknown'; };
    expect((await run()).state).toBe('unknown');
    expect(db.record).toMatchObject({ state: 'unknown', request: { id: 'hub:merge:7:7' } });
    expect((await run()).state).toBe('unknown');
    expect(db.task).toEqual(before);
    expect(db.record?.state).toBe('unknown');
    expect(calls).toEqual(['inspect:hub:merge:7:7', 'check:hub:merge:7:7']);
  });

  it('检查发现漂移后终证落库前断电，旧头恢复也只查原号，不重新执行', async () => {
    const { run, calls, db, git, ledger, live } = fixture();
    const cas = ledger.cas;
    ledger.cas = async (expected, next) => {
      if (next.state === 'stale') {
        calls.push(`fail:${expected.record?.state}`);
        throw new Error('终证未写入');
      }
      return cas(expected, next);
    };
    live.base = 'moved';
    expect((await run()).state).toBe('unknown');
    expect(db.record).toMatchObject({ state: 'unknown', request: { id: 'hub:merge:7:7' } });
    live.base = 'base';
    ledger.cas = cas;
    git.reconcile = async request => { calls.push(`check:${request.id}`); return 'unknown'; };
    expect((await run()).state).toBe('unknown');
    git.reconcile = async request => { calls.push(`check:${request.id}`); return 'stale'; };
    expect((await run()).state).toBe('stale');
    expect((await run()).state).toBe('stale');
    expect(calls).toEqual(['inspect', 'fail:unknown', 'check:hub:merge:7:7', 'check:hub:merge:7:7']);
  });

  it('检查期间并发对账已封存原号，占号者不得再执行', async () => {
    const { run, calls, db, git, live } = fixture();
    git.reconcile = async request => { calls.push(`check:${request.id}`); return 'stale'; };
    git.inspect = async () => {
      calls.push('inspect');
      if (db.record) await run();
      return live;
    };
    expect((await run()).state).toBe('conflict');
    expect(db.record?.state).toBe('stale');
    expect(calls).toEqual(['inspect', 'check:hub:merge:7:7']);
  });

  it('检查期间任务变化，占号快照不符不得进入 Git 写端口', async () => {
    const { run, calls, git, live, db } = fixture();
    git.inspect = async () => { db.task.revision++; return live; };
    expect((await run()).state).toBe('conflict');
    expect(calls).toEqual([]);
  });

  it('引用更新边界再发现变化，封存原号', async () => {
    const { run, git, db } = fixture();
    git.apply = async () => 'stale';
    expect((await run()).state).toBe('stale');
    expect(db.record?.state).toBe('stale');
  });

  it('受理断线后重开只查原号，未知不再执行，目标头前移不妨碍查实', async () => {
    const { run, git, db, ledger, live, fact, calls } = fixture();
    git.apply = async () => { throw new Error('断线'); };
    expect((await run()).state).toBe('unknown');
    expect(db.record?.state).toBe('unknown');
    live.base = 'later';
    git.reconcile = async () => 'unknown';
    expect((await run()).state).toBe('unknown');
    const reopened: MergeGit = { ...git, async reconcile(request) { return { ...fact, id: request.id }; } };
    expect((await executeMerge(7, 7, { ...ledger }, reopened, () => identity)).state).toBe('merged');
    expect(calls).toEqual(['inspect']);
  });

  it('受理、错号或父提交不符都不能写合入事实', async () => {
    const { run, git, db, fact, calls } = fixture();
    git.reconcile = async () => 'unknown';
    expect((await run()).state).toBe('accepted');
    git.reconcile = async () => ({ ...fact, id: 'other' });
    expect((await run()).state).toBe('unknown');
    git.reconcile = async () => ({ ...fact, parents: ['other', 'tip'] });
    expect((await run()).state).toBe('unknown');
    expect(db.record?.state).toBe('accepted');
    expect(db.task.mergeCommit).toBeUndefined();
    expect(calls).toHaveLength(2);
  });
});
