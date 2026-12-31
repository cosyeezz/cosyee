import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { artifactSemantics } from './artifactSemantics.js';
import type { HubTask } from './contract.js';
import { createEvidence, type EvidenceRequest } from './hostProducers.js';
import { createProjectEvidence, type Probe } from './projectEvidence.js';
import { ProposalCollector } from './proposalCollector.js';
import { RunCollector } from './runCollector.js';

const clean: (() => void)[] = [];
afterEach(() => { while (clean.length) clean.pop()!(); });

function fixture(kind: EvidenceRequest['kind'] = 'run', persistent = false) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'project-evidence-'));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = realpathSync(execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'],
    { encoding: 'utf8' }).split(/\r?\n/)[0]);
  const cmd = (...args: string[]) => execFileSync(git, args, { cwd: dir, encoding: 'utf8', windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }).trim();
  cmd('init', '--quiet', '--template=');
  const file = join(dir, 'design');
  const commit = (s: string) => {
    writeFileSync(file, s);
    cmd('add', 'design');
    cmd('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return cmd('rev-parse', 'HEAD');
  };
  const head = commit('first');
  const task: HubTask = { id: 1, revision: 2, workspaceId: 'ws', owners: { analyst: 'a', architect: 'b' },
    original: 'original', phase: kind === 'proposal' ? 'design' : 'build', updatedAt: 1,
    requirement: 1, contract: 0, submission: 0, decisions: [], baseline: { goal: 'goal', criteria: ['check'],
      scope: ['design'], simpleFix: true, singleModule: true, unchangedContract: true, rationale: 'small' } };
  const tree = { taskId: 1, workspaceId: 'ws', workspace: Symbol(), identity: Symbol(), path: dir };
  const request = { taskId: 1, revision: 2, sessionId: 'b', operationId: 'op', kind };
  const run = { kind: 'run' as const, code: 'process.stdout.write(require("node:fs").readFileSync("design"))',
    expectedStdout: 'first', timeoutMs: 4000, criterion: 'check', wiring: 'entry', covers: ['entry'] };
  const plan = vi.fn((_: Readonly<EvidenceRequest>): Probe | undefined => kind === 'run' ? run
    : { kind: 'proposal', file: 'design', wiring: ['entry'] });
  const current = vi.fn((id: string) => id === 'b');
  const get = (id: number) => id === 1 ? task : undefined;
  const grantId = vi.fn(() => 'persisted-grant');
  const base = vi.fn(() => head);
  const open = () => createProjectEvidence({ git, task: get, tree: id => id === 1 ? tree : undefined, plan, current,
    ...(persistent ? { grantId, base } : {}) });
  const authority = open();
  const source = createEvidence(authority);
  const runs = new RunCollector(source.runs);
  const collector = new ProposalCollector(runs, source.proposals);
  const db = join(dir, '.git', 'fixture.db');
  const registry = new LocalArtifactRegistry(db, collector, get);
  clean.push(() => registry.close());
  const stop = new AbortController();
  const beforeRegister = vi.fn(() => {});
  clean.push(source.attach({ store: { get }, workspaces: { registeredTree: () => tree } }, async (k, id, ws, handle, check) => {
    const ticket = await (k === 'proposal' ? collector : runs).collect(id, ws, handle);
    beforeRegister();
    check!();
    return registry.register(ticket);
  }));
  const claim = (r: EvidenceRequest = request) => authority.claim!(r, stop.signal);
  const capture = (key = claim()!) => source.capture(key, { request, signal: stop.signal, current: () => true });
  return { claim, capture, request, authority, task, tree, current, stop, run, plan, head, commit, file, cmd,
    grantId, base, open, db, get,
    beforeRegister, lookup: (ref: string) => registry.reader.snapshot(1, 'ws')?.lookup(ref) };
}

it('只按原架构师、原版及受信计划签发，拒绝额外脚本和资源仿冒', () => {
  const f = fixture();
  for (const patch of [{ sessionId: 'a' }, { revision: 3 }, { taskId: 2 }, { operationId: '' },
    { code: 'untrusted' }, { kind: 'proposal' as const }]) expect(f.claim({ ...f.request, ...patch })).toBeUndefined();
  f.task.baseline!.simpleFix = false;
  expect(f.claim()).toBeUndefined();
  expect(f.plan).not.toHaveBeenCalled();
  f.task.baseline!.simpleFix = true;
  f.plan.mockReturnValueOnce(undefined).mockReturnValueOnce({ kind: 'proposal', file: 'design', wiring: [] });
  expect(f.claim()).toBeUndefined();
  expect(f.claim()).toBeUndefined();
  const key = f.claim()!;
  const r = f.authority.resource(f.tree, key)!;
  expect(r.effect).toBe('test');
  expect(f.authority.probe({ ...r })).toBeUndefined();
  expect(f.authority.grant(key, { ...f.tree, workspace: Symbol() })).toBeUndefined();
  expect(f.authority.child(key, 'child')).toBeUndefined();
  const probe = f.authority.probe(r)!;
  f.stop.abort();
  expect(probe.retired.aborted).toBe(true);
  expect(f.authority.original(key)).toBeUndefined();
  expect(f.claim()).toBeUndefined();
});

it('设计原字节可来自脏树；提审后契约号不再递增', async () => {
  const f = fixture('proposal');
  writeFileSync(f.file, 'draft');
  const { artifact } = await f.capture();
  f.task.phase = 'review'; f.task.contract++; f.task.revision++;
  expect(f.lookup(artifact.ref)).toMatchObject({ kind: 'proposal', contract: 1, wiring: ['entry'] });
  expect(f.cmd('rev-parse', 'HEAD')).toBe(f.head);
  expect(f.cmd('status', '--porcelain')).toBe('M design');
});

it('冻结供应计划，实测登记绑定 HEAD、父提交、语义及验收版次', async () => {
  const f = fixture();
  const commit = f.commit('second');
  f.run.expectedStdout = 'second';
  const key = f.claim()!;
  f.run.code = 'throw Error()'; f.run.covers.length = 0;
  const { artifact } = await f.capture(key);
  f.task.phase = 'acceptance'; f.task.submission++; f.task.revision++;
  expect(f.lookup(artifact.ref)).toMatchObject({ kind: 'run', result: 'pass', covers: ['entry'], version: 1, commit, base: f.head });
  expect(f.authority.grantFor(f.tree)?.semantics).toEqual(artifactSemantics(f.task));
  f.commit('third');
  expect(f.lookup(artifact.ref)).toBeUndefined();
});

it('多次提交后重开同库，恢复持久授权及原始基线，不复用实例或调用', async () => {
  const f = fixture('run', true);
  const first = f.authority.grantFor(f.tree)!;
  f.commit('second');
  const commit = f.commit('third');
  f.run.expectedStdout = 'third';
  const key = f.claim()!;
  const { artifact } = await f.capture(key);
  expect(f.grantId).toHaveBeenCalledOnce();
  expect(first.grantId).toBe('persisted-grant');
  expect(first.instanceId).not.toBe(first.grantId);
  f.tree.identity = Symbol(); f.tree.workspace = Symbol();
  const restarted = f.open();
  const next = restarted.grantFor(f.tree)!;
  expect(next).toMatchObject({ grantId: first.grantId, commit, base: f.head });
  expect(next.instanceId).not.toBe(first.instanceId);
  expect(restarted.current(key)).toBeUndefined();
  const reader = new LocalArtifactRegistry(f.db, { current: () => restarted.grantFor(f.tree), take: () => undefined }, f.get);
  clean.push(() => reader.close());
  expect(reader.reader.snapshot(1, 'ws')?.lookup(artifact.ref)).toMatchObject({ kind: 'run', commit, base: f.head });
  expect(f.grantId).toHaveBeenCalledTimes(2);
});

it('失权重授或更换树不重复恢复持久代次', () => {
  const f = fixture('run', true);
  const first = f.authority.grantFor(f.tree)!;
  f.current.mockReturnValue(false);
  expect(f.authority.grantFor(f.tree)).toBeUndefined();
  f.current.mockReturnValue(true);
  const second = f.authority.grantFor(f.tree)!;
  expect(second.grantId).not.toBe(first.grantId);
  expect(second.instanceId).not.toBe(first.instanceId);
  const priorTree = f.tree.identity;
  f.tree.identity = Symbol();
  expect(f.authority.grantFor(f.tree)!.grantId).not.toBe(first.grantId);
  f.tree.identity = priorTree;
  expect(f.authority.grantFor(f.tree)!.grantId).not.toBe(second.grantId);
  expect(f.grantId).toHaveBeenCalledOnce();
});

it('持久代次或基线无效时拒绝，基线改变使原调用失效', () => {
  const f = fixture('run', true);
  f.grantId.mockReturnValueOnce(' ');
  expect(f.claim()).toBeUndefined();
  f.base.mockReturnValueOnce('not-a-sha');
  expect(f.claim()).toBeUndefined();
  const key = f.claim()!;
  expect(typeof key).toBe('symbol');
  f.base.mockReturnValue('a'.repeat(40));
  expect(f.authority.current(key)).toBeUndefined();
});

it('脏树实测拒绝且不提交；原句柄不能跟随新 HEAD', async () => {
  const f = fixture();
  const key = f.claim()!;
  writeFileSync(f.file, 'dirty');
  await expect(f.capture(key)).rejects.toThrow();
  expect(f.cmd('rev-parse', 'HEAD')).toBe(f.head);
  f.commit('next');
  expect(f.authority.current(key)).toBeUndefined();
  expect(f.beforeRegister).not.toHaveBeenCalled();
});

it('消费后登记前撤权拒绝，重授不复活原句柄', async () => {
  const f = fixture('proposal');
  const key = f.claim()!;
  const first = f.authority.grantFor(f.tree)!;
  f.beforeRegister.mockImplementation(() => { f.current.mockReturnValue(false); });
  await expect(f.capture(key)).rejects.toThrow();
  expect(f.beforeRegister).toHaveBeenCalledOnce();
  f.current.mockReturnValue(true);
  expect(f.authority.current(key)).toBeUndefined();
  expect(f.authority.grantFor(f.tree)!.grantId).not.toBe(first.grantId);
});

it('原地换树、换版或换语义都会中断异步采集', async () => {
  const f = fixture('proposal');
  for (const change of [() => { f.tree.identity = Symbol(); }, () => { f.task.baseline!.goal = 'changed'; },
    () => { f.task.revision++; }]) {
    const key = f.claim()!;
    expect(typeof key).toBe('symbol');
    const pending = f.capture(key);
    change();
    await expect(pending).rejects.toThrow();
    expect(f.authority.current(key)).toBeUndefined();
  }
});
