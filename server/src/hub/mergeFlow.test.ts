import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { Actor, Command, Delivery, Operation } from './contract.js';
import { executeMerge, type MergeGit, type MergeRequest } from './merge.js';
import { syntheticMergeGit, type SyntheticRegistration } from './mergeGit.js';
import { HubMergeLedger } from './mergeLedger.js';
import { transition } from './rules.js';
import { HubStore } from './store.js';

const directories = new Set<string>();
const connections: (HubStore | HubMergeLedger)[] = [];
function temporary(prefix: string) {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), prefix));
  directories.add(directory);
  return directory;
}
afterEach(() => {
  for (const connection of connections.splice(0).reverse()) connection.close();
  for (const directory of directories) {
    if (path.dirname(directory) !== realpathSync(tmpdir()) || !path.basename(directory).startsWith('cosyee-hub-merge-')
      || realpathSync(directory) !== directory) throw new Error('拒绝清理非本测试创建的目录');
    rmSync(directory, { recursive: true });
    directories.delete(directory);
  }
});

function fixture() {
  const directory = temporary('cosyee-hub-merge-flow-');
  const file = path.join(temporary('cosyee-hub-merge-db-'), 'hub.sqlite');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Synthetic', GIT_COMMITTER_NAME: 'Synthetic',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  function git(args: string[], input = '') {
    return execFileSync('git', args, { cwd: directory, input, env, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
  }
  git(['init', '--bare', '--template=', '--object-format=sha1', '--initial-branch=target', '.']);
  const target = 'refs/heads/target';
  const source = 'refs/heads/task';
  const read = (ref: string) => git(['rev-parse', '--verify', ref]);
  function commit(text: string, ...parents: string[]) {
    const blob = git(['hash-object', '-w', '--stdin'], text);
    const tree = git(['mktree'], `100644 blob ${blob}\tfile\n`);
    return git(['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', text]);
  }
  const base = commit('base');
  const intermediate = commit('intermediate', base);
  const head = commit('task', intermediate);
  git(['update-ref', target, base]);
  git(['update-ref', source, head]);

  function connect() {
    const store = new HubStore(file);
    connections.push(store);
    const ledger = new HubMergeLedger(file);
    connections.push(ledger);
    return { store, ledger };
  }
  let { store, ledger } = connect();
  const user: Actor = { role: 'user' };
  const op = (id: string, actor: Actor): Operation => ({ id, actor, fingerprint: `fp:${id}`, at: 99 });
  let task = store.create(op('create', user), 'ws', '排序');
  const analyst: Actor = { role: 'analyst', sessionId: task.owners.analyst };
  const architect: Actor = { role: 'architect', sessionId: task.owners.architect };
  function step(actor: Actor, command: Command) {
    task = store.commit(op(command.type, actor), task.revision, command, transition(task, actor, command, 99));
  }
  const delivery: Delivery = { base, commit: head, version: 1, requirement: 1, contract: 0, summary: '排序',
    risks: [], choices: [], evidence: [{ criterion: '升序', environment: '合成', method: '点击', wiring: '列表',
      result: 'pass', log: { ref: 'log', digest: 'digest' } }] };
  step(analyst, { type: 'baseline', baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'],
    simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改比较器' } });
  step(user, { type: 'intent', key: task.intentKey! });
  step(architect, { type: 'submit', delivery });
  step(analyst, { type: 'accept', pass: true, version: 1, reason: '已核对' });
  const accepted = task;
  const command: Command = { type: 'deliver', op: 'merge', key: accepted.deliveryKey! };
  function confirm() {
    return store.commit(op('deliver', user), accepted.revision, command, transition(accepted, user, command, 99));
  }
  const approved = confirm();
  const { id: taskId, revision, workspaceId } = approved;
  const id = `hub:merge:${taskId}:${revision}`;
  const receipt = `refs/hub/merge/${taskId}/${revision}`;
  const registered: SyntheticRegistration = { taskId, workspaceId, directory, target, source, synthetic: true, identity: Symbol() };
  const calls: string[] = [];
  const inspections: unknown[] = [];
  const failedWrites: unknown[] = [];
  const load = () => ledger.load(taskId, revision);
  const history = store.history(taskId);
  const letters = store.letters(taskId);
  function checkJournal(state: 'merging' | 'merged' | 'stale', commit?: string) {
    const current = store.get(taskId);
    const entries = store.history(taskId);
    expect(store.letters(taskId)).toEqual(letters);
    expect(entries.slice(0, history.length)).toEqual(history);
    if (state === 'merging') {
      expect(current).toEqual(approved);
      expect(entries).toHaveLength(history.length);
      return;
    }
    expect(current).toMatchObject({ revision: revision + 1, requirement: approved.requirement,
      contract: approved.contract, submission: approved.submission, phase: state === 'merged' ? 'merged' : 'build' });
    if (state === 'merged') {
      expect(current?.mergeCommit).toBe(commit);
    } else {
      expect(current?.approved).toBeUndefined();
      expect(current?.delivery).toBeUndefined();
      expect(current?.deliveryKey).toBeUndefined();
      expect(current?.mergeCommit).toBeUndefined();
    }
    expect(entries).toHaveLength(history.length + 1);
    const fact = entries[history.length]!;
    expect(fact).toMatchObject({ taskId, revision: revision + 1, operation: { actor: { role: 'mergeHost' } } });
    expect(fact.operation.handledLetterId).toBeUndefined();
    expect(fact.task).toEqual(current);
    expect(fact.event).toEqual(state === 'merged' ? { type: 'merged', approvalRevision: revision, commit }
      : { type: 'mergeStale', approvalRevision: revision });
  }
  function blockFact(block: boolean) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new sqlite.DatabaseSync(file);
    try {
      db.exec(block ? `CREATE TRIGGER fail_merge_fact AFTER INSERT ON hub_journal
        BEGIN SELECT RAISE(ABORT, '终证写入失败'); END` : 'DROP TRIGGER fail_merge_fact');
    } finally { db.close(); }
  }
  function reopen() {
    ledger.close();
    store.close();
    ({ store, ledger } = connect());
  }
  function run(interrupt?: 'accepted' | 'unknown' | 'drift') {
    // 测试内串行独占；在每个 Git 边界从当前连接重新核实占号，重开不沿用内存许可。
    async function port(mode: 'inspect' | 'apply' | 'reconcile') {
      calls.push(mode);
      const snapshot = await load();
      const original = snapshot?.approval;
      if (!original?.approved || !isDeepStrictEqual(original, snapshot?.task)) throw new Error('批准已变化');
      const request: MergeRequest = { id, taskId, revision, workspaceId, approved: original.approved };
      return syntheticMergeGit({
        registered: (t, w) => t === taskId && w === workspaceId ? registered : undefined,
        approval(t, r, action) {
          if (t !== taskId || r !== revision || action !== mode || !isDeepStrictEqual(store.get(t), original)) return;
          if (mode !== 'inspect' && !isDeepStrictEqual(snapshot?.record?.request, request)) return;
          if (mode === 'apply' && snapshot?.record?.state !== 'unknown') return;
          return request;
        },
        async current(t, w) {
          if (t !== taskId || w !== workspaceId) return;
          return { id, taskId, revision, workspaceId, approved: { ...delivery, commit: read(source), base: read(target) } };
        },
      });
    }
    const adapter: MergeGit = {
      async inspect(r) {
        const claim = (await load())?.record;
        if (interrupt === 'drift') git(['update-ref', target, intermediate, base]);
        const live = await (await port('inspect')).inspect(r);
        inspections.push({ claim, live });
        return live;
      },
      async apply(r) {
        const result = await (await port('apply')).apply(r);
        if (interrupt === 'unknown' && result === 'accepted') throw new Error('引用已更新，受理回执丢失');
        return result;
      },
      async reconcile(r) {
        if (interrupt === 'accepted') throw new Error('已持久受理，核账前断线');
        return (await port('reconcile')).reconcile(r);
      },
    };
    return executeMerge(taskId, revision, {
      load: (t, r) => ledger.load(t, r),
      async cas(expected, next) {
        try { return await ledger.cas(expected, next); }
        catch (error) {
          failedWrites.push({ next, error: String(error) });
          throw error;
        }
      },
    }, adapter, () => registered.identity);
  }
  return { run, load, reopen, confirm, approved, calls, git, commit, read, source, target, receipt, id, base, intermediate, head,
    checkJournal, blockFact, inspections, failedWrites };
}

describe('用户批准 → 持久占号 → 临时裸仓 → 原号对账', { timeout: 30000 }, () => {
  it.each(['accepted', 'unknown'] as const)('%s 重开核验真实结果，重复确认不再合入', async interrupt => {
    const f = fixture();
    expect((await f.run(interrupt)).state).toBe('unknown');
    const merged = f.read(f.target);
    expect(f.read(f.receipt)).toBe(merged);
    expect(f.read(f.source)).toBe(f.head);
    expect(f.read(`${merged}^{tree}`)).toBe(f.read(`${f.head}^{tree}`));
    expect(f.git(['show', '-s', '--format=%P', merged])).toBe(`${f.base} ${f.head}`);
    const later = f.commit('later', merged);
    f.git(['update-ref', f.target, later, merged]);
    f.reopen();
    f.checkJournal('merging');
    expect((await f.load())?.record).toMatchObject({ state: interrupt, request: { id: f.id } });
    expect(f.confirm()).toEqual(f.approved);
    const result = await f.run();
    expect(result).toMatchObject({ state: 'merged', commit: merged, request: { id: f.id } });
    f.reopen();
    expect((await f.load())?.record).toEqual(result);
    expect(f.confirm()).toEqual(f.approved);
    expect(await f.run()).toEqual(result);
    f.checkJournal('merged', merged);
    expect(f.calls).toEqual(['inspect', 'apply', 'reconcile']);
    expect(f.read(f.target)).toBe(later);
    expect(f.read(f.receipt)).toBe(merged);
  });

  it('引用已合入但终证插入失败，回滚到受理态，重开只按原号对账', async () => {
    const f = fixture();
    f.blockFact(true);
    expect((await f.run()).state).toBe('unknown');
    const merged = f.read(f.receipt);
    expect(f.read(f.target)).toBe(merged);
    f.reopen();
    f.checkJournal('merging');
    expect((await f.load())?.record).toMatchObject({ state: 'accepted', request: { id: f.id } });
    f.blockFact(false);
    const result = await f.run();
    expect(result).toMatchObject({ state: 'merged', commit: merged, request: { id: f.id } });
    f.reopen();
    expect((await f.load())?.record).toEqual(result);
    expect(f.confirm()).toEqual(f.approved);
    expect(await f.run()).toEqual(result);
    f.checkJournal('merged', merged);
    expect(f.calls).toEqual(['inspect', 'apply', 'reconcile', 'reconcile']);
    expect(f.read(f.target)).toBe(merged);
    expect(f.read(f.receipt)).toBe(merged);
  });

  it('受理后提交只在第二父链出现，不把回执当作合入完成', async () => {
    const f = fixture();
    await f.run('accepted');
    const merged = f.read(f.receipt);
    const other = f.commit('side', f.base, merged);
    f.git(['update-ref', f.target, other, merged]);
    f.reopen();
    expect((await f.run()).state).toBe('accepted');
    expect((await f.load())?.record?.state).toBe('accepted');
    f.checkJournal('merging');
    expect(f.read(f.target)).toBe(other);
    expect(f.calls).toEqual(['inspect', 'apply', 'reconcile']);
  });

  it('占号后查见漂移，失效终证回滚，重开前恢复旧头也只能原号对账', async () => {
    const f = fixture();
    f.blockFact(true);
    expect((await f.run('drift')).state).toBe('unknown');
    const claim = (await f.load())?.record;
    expect(claim).toMatchObject({ state: 'unknown', request: { id: f.id } });
    expect(f.inspections).toMatchObject([{ claim, live: { head: f.head, base: f.intermediate } }]);
    expect(f.failedWrites).toMatchObject([{ next: { state: 'stale', request: { id: f.id } },
      error: expect.stringContaining('终证写入失败') }]);
    f.checkJournal('merging');
    expect(f.calls).toEqual(['inspect']);
    f.blockFact(false);
    f.git(['update-ref', f.target, f.base, f.intermediate]);
    f.reopen();
    expect((await f.load())?.record).toEqual(claim);
    expect(f.confirm()).toEqual(f.approved);
    // 没有外部回执，不能把恢复后的旧头当成新许可，也不能推断已失效。
    expect((await f.run()).state).toBe('unknown');
    expect((await f.load())?.record).toEqual(claim);
    f.checkJournal('merging');
    expect(f.calls).toEqual(['inspect', 'reconcile']);
    expect(f.git(['for-each-ref', f.receipt])).toBe('');
    expect(f.read(f.target)).toBe(f.base);
  });

  it('批准后目标基线漂移，重开并恢复旧头也不得复用许可', async () => {
    const f = fixture();
    // 新基线仍是任务头的祖先，单靠祖先检查不能发现批准失效。
    const moved = f.intermediate;
    f.git(['update-ref', f.target, moved, f.base]);
    const result = await f.run();
    expect(result).toMatchObject({ state: 'stale', request: { id: f.id } });
    f.checkJournal('stale');
    expect(f.read(f.target)).toBe(moved);
    f.git(['update-ref', f.target, f.base, moved]);
    f.reopen();
    expect(f.confirm()).toEqual(f.approved);
    expect((await f.load())?.record).toEqual(result);
    expect(await f.run()).toEqual(result);
    f.checkJournal('stale');
    expect(f.calls).toEqual(['inspect']);
    expect(f.git(['for-each-ref', f.receipt])).toBe('');
    expect(f.read(f.target)).toBe(f.base);
  });
});
