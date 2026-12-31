import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LocalArtifactRegistry, readRoleArtifact, type ArtifactGrant, type Measurement } from './artifactRegistry.js';
import { artifactSemantics } from './artifactSemantics.js';
import { artifactTransition } from './artifacts.js';
import { HubError, type Delivery, type HubTask } from './contract.js';

const target: ArtifactGrant = { taskId: 7, workspaceId: 'ws', architectSessionId: 'b', sourceId: 'runner',
  semantics: artifactSemantics(simpleBuild()), grantId: 'grant-1', requirement: 1, contract: 0, version: 1, commit: 'tip', base: 'base', environment: 'local' };
const observed = { criterion: '升序', wiring: '按钮到列表', method: '点击', result: 'pass' } as const;
function run(ref: string): Extract<Measurement, { kind: 'run' }> {
  return { ...target, ...observed, kind: 'run', ref, bytes: Buffer.from('实测'), entryObserved: true, covers: [] };
}
let task: HubTask | undefined;
let directory: string;
let grant: ArtifactGrant | undefined;
let registry: LocalArtifactRegistry;
const tickets = new Map<symbol, Measurement>();
function issue(record: Measurement) {
  const ticket = Symbol();
  tickets.set(ticket, record);
  return ticket;
}
function open() {
  return new LocalArtifactRegistry(join(directory, 'hub.sqlite'), {
    current: () => grant,
    take(ticket) {
      const record = tickets.get(ticket);
      tickets.delete(ticket);
      return record;
    },
  }, () => task);
}
function snapshot() { return registry.reader.snapshot(7, 'ws')!; }

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-artifacts-'));
  task = simpleBuild();
  grant = { ...target };
  registry = open();
});
afterEach(() => {
  registry.close();
  tickets.clear();
  unlinkSync(join(directory, 'hub.sqlite'));
  rmdirSync(directory);
});

it('只消费采集器签发的回执，不接受自报、伪造及重放', () => {
  const ticket = issue(run('log'));
  expect(registry.reader).not.toHaveProperty('register');
  expect(() => registry.register(run('log') as unknown as symbol)).toThrow(HubError);
  expect(() => registry.register(Symbol())).toThrow(HubError);
  registry.register(ticket);
  expect(() => registry.register(ticket)).toThrow(HubError);
});

it('重开仍按编号唯一；旧快照看不到新写入，读写副本不可替换内容', () => {
  const before = snapshot();
  const m = run('log');
  const log = registry.register(issue(m));
  m.bytes.fill(0);
  expect(before.lookup('log')).toBeUndefined();
  const active = snapshot();
  active.lookup('log')!.bytes.fill(0);
  registry.close();
  expect(active.lookup('log')).toBeUndefined();
  registry = open();
  expect(() => registry.register(issue({ ...run('log'), bytes: Buffer.from('替换') })))
    .toThrow(expect.objectContaining({ status: 409 }));
  const saved = snapshot().lookup('log')!;
  expect(saved.digest).toBe(log.digest);
  expect(Buffer.from(saved.bytes).toString()).toBe('实测');
});

it.each(['fail', 'untested'] as const)('无入口可登记并读回 %s，不能登记通过', result => {
  const record = { ...run('log'), entryObserved: false };
  expect(() => registry.register(issue(record))).toThrow(expect.objectContaining({ status: 400 }));
  expect(snapshot().lookup('log')).toBeUndefined();
  registry.register(issue({ ...record, result }));
  expect(snapshot().lookup('log')).toMatchObject({ kind: 'run', entryObserved: false, result });
});

it('旧快照也须核准当前授权，撤销后重授不复活旧登记', () => {
  registry.register(issue(run('log')));
  const active = snapshot();
  expect(registry.reader.snapshot(8, 'ws')).toBeUndefined();
  expect(registry.reader.snapshot(7, 'other')).toBeUndefined();
  grant = undefined;
  expect(snapshot()).toBeUndefined();
  expect(active.lookup('log')).toBeUndefined();
  expect(() => registry.register(issue(run('new')))).toThrow(HubError);
  registry.close();
  registry = open();
  expect(snapshot()).toBeUndefined();
  grant = { ...target, grantId: 'grant-2' };
  registry.register(issue({ ...run('fresh'), ...grant }));
  expect(snapshot().lookup('fresh')).toBeDefined();
  expect(snapshot().lookup('log')).toBeUndefined();
  expect(active.lookup('log')).toBeUndefined();
});

it.each([{ taskId: 8 }, { workspaceId: 'other' }, { sourceId: 'model' }, { architectSessionId: 'a' },
  { grantId: 'old' }, { requirement: 2 }, { contract: 1 }, { version: 2 }, { environment: 'mock' },
  { commit: 'other' }, { base: 'other' }])('拒绝错配采集 %j', patch => {
  expect(() => registry.register(issue({ ...run('log'), ...patch }))).toThrow(HubError);
  expect(snapshot().lookup('log')).toBeUndefined();
});

it('首次提审及复审不废弃设计，实测额外绑定复审和提交', () => {
  const step = artifactTransition(registry.reader);
  task = simpleBuild();
  task.phase = 'design';
  task.baseline!.simpleFix = false;
  grant = { ...target, contract: 1, semantics: artifactSemantics(task) };
  const artifact = registry.register(issue({ ...grant, kind: 'proposal', ref: 'design', bytes: Buffer.from('图'), wiring: ['按钮'] }));
  task = step(task, { role: 'architect', sessionId: 'b' }, { type: 'propose', artifact, wiring: ['按钮'] }, 2).task;
  grant.semantics = artifactSemantics(task);
  const early = issue({ ...run('early'), ...grant });
  task = step(task, { role: 'analyst', sessionId: 'a' }, { type: 'review', proposal: task.proposal!, pass: true, reason: '符合' }, 3).task;
  grant.semantics = artifactSemantics(task);
  expect(() => registry.register(early)).toThrow(HubError);
  registry.register(issue({ ...run('log'), ...grant }));
  expect(snapshot().lookup('log')?.kind).toBe('run');
  const reviewed = task.reviewed!;
  delete task.reviewed;
  expect(snapshot().lookup('log')).toBeUndefined();
  expect(snapshot().lookup('design')?.kind).toBe('proposal');
  task.reviewed = reviewed;
  grant.commit = 'changed';
  expect(snapshot().lookup('design')?.kind).toBe('proposal');
  expect(snapshot().lookup('log')).toBeUndefined();
  grant.sourceId = 'other';
  expect(snapshot().lookup('design')).toBeUndefined();
});

it('按次及累计字节限制查询，超大单件不落库', () => {
  const bytes = new Uint8Array(256 * 1024);
  expect(() => registry.register(issue({ ...run('huge'), bytes: new Uint8Array(bytes.length + 1) }))).toThrow(HubError);
  registry.register(issue({ ...run('large'), bytes }));
  const misses = snapshot();
  for (let i = 0; i < 128; i++) expect(misses.lookup('missing')).toBeUndefined();
  expect(misses.lookup('large')).toBeUndefined();
  const limited = snapshot();
  for (let i = 0; i < 15; i++) expect(limited.lookup('large')).toBeDefined();
  expect(limited.lookup('large')).toBeUndefined();
});

function simpleBuild(): HubTask {
  return { id: 7, revision: 3, workspaceId: 'ws', original: '排序', owners: { analyst: 'a', architect: 'b' },
    phase: 'build', updatedAt: 1, requirement: 1, contract: 0, submission: 0, decisions: [],
    baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'], simpleFix: true, singleModule: true,
      unchangedContract: true, rationale: '比较器' } };
}
function submission(log: Delivery['evidence'][number]['log']): Delivery {
  return { requirement: 1, contract: 0, version: 1, commit: 'tip', base: 'base', summary: '已排序',
    evidence: [{ ...observed, log, environment: 'local' }], risks: [], choices: [] };
}

it('任务缺失、基线变化或旧行缺少语义均拒绝，不能用当前事实补签', () => {
  registry.register(issue(run('log')));
  task = undefined;
  expect(snapshot()).toBeUndefined();
  expect(() => registry.register(issue(run('missing')))).toThrow(HubError);
  task = simpleBuild();
  task.baseline!.scope.push('筛选');
  expect(snapshot()).toBeUndefined();
  grant = { ...target, semantics: artifactSemantics(task) };
  expect(snapshot().lookup('log')).toBeUndefined();
  registry.close();
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new sqlite.DatabaseSync(join(directory, 'hub.sqlite'));
  try {
    db.exec(`UPDATE hub_artifacts SET metadata=json_remove(metadata,'$.semantics') WHERE ref='log'`);
  } finally { db.close(); }
  task = simpleBuild();
  grant = { ...target };
  registry = open();
  expect(snapshot().lookup('log')).toBeUndefined();
  expect(() => registry.register(issue({ ...run('old'), semantics: undefined } as unknown as Measurement))).toThrow(HubError);
});

it('简单路径不换 grantId，新增和回答决定均使旧快照、旧回执和旧证据失效', () => {
  const step = artifactTransition(registry.reader);
  const architect = { role: 'architect', sessionId: 'b' } as const;
  const log = registry.register(issue(run('before')));
  const active = snapshot();
  const ticket = issue(run('late'));
  const asked = step(simpleBuild(), architect, { type: 'ask', decision: { kind: 'behavior', question: '同分顺序？',
    options: [{ id: 'keep', label: '原序', effect: '稳定' }, { id: 'name', label: '姓名', effect: '按姓名排序' }] } }, 2).task;
  task = asked;
  expect(active.lookup(log.ref)).toBeUndefined();
  expect(snapshot()).toBeUndefined();
  grant = { ...target, semantics: artifactSemantics(task) };
  const interim = registry.register(issue({ ...run('during'), ...grant }));
  const decided = step(asked, { role: 'user' }, { type: 'decide', key: asked.decisions[0]!.key, optionId: 'keep' }, 3).task;
  task = decided;
  expect(snapshot()).toBeUndefined();
  grant = { ...target, semantics: artifactSemantics(task) };
  expect(() => registry.register(ticket)).toThrow(expect.objectContaining({ status: 403 }));
  const submit = (record: typeof log) => step(decided, architect, { type: 'submit', delivery: submission(record) }, 4);
  for (const stale of [log, interim]) {
    expect(snapshot().lookup(stale.ref)).toBeUndefined();
    expect(() => submit(stale)).toThrow(HubError);
  }
  expect(submit(registry.register(issue({ ...run('after'), ...grant }))).task.phase).toBe('acceptance');
});

it('交回前仅架构师可取精确实测项；验收仅可查交付所引记录，日志和授权不外传', () => {
  const log = registry.register(issue({ ...run('log'), bytes: Buffer.from('private-log') }));
  const other = registry.register(issue(run('other')));
  const read = (role: 'architect' | 'analyst', ref = log) => readRoleArtifact(registry.reader, task!, role, ref);
  expect(() => read('analyst')).toThrow(HubError);
  const result = read('architect');
  expect(result).toEqual({ kind: 'run', version: 1, requirement: 1, contract: 0, commit: 'tip', base: 'base',
    entryObserved: true, covers: [], evidence: submission(log).evidence[0] });
  if (result.kind !== 'run') throw new Error();
  const { version, requirement, contract, commit, base, evidence } = result;
  task = artifactTransition(registry.reader)(task!, { role: 'architect', sessionId: 'b' }, { type: 'submit',
    delivery: { version, requirement, contract, commit, base, evidence: [evidence], summary: '已排序', risks: [], choices: [] } }, 2).task;
  expect(read('analyst')).toEqual(result);
  expect(() => read('analyst', other)).toThrow(HubError);
  expect(() => read('architect', other)).toThrow(HubError);
  grant = { ...target, environment: 'changed' };
  expect(() => read('analyst')).toThrow(HubError);
});

it('接到宿主核验后能提交，环境改变则不能再验收', () => {
  const delivery = submission(registry.register(issue(run('log'))));
  const step = artifactTransition(registry.reader);
  const pending = step(simpleBuild(), { role: 'architect', sessionId: 'b' }, { type: 'submit', delivery }, 2).task;
  task = pending;
  const accept = () => step(pending, { role: 'analyst', sessionId: 'a' },
    { type: 'accept', version: 1, pass: true, reason: '符合' }, 3);
  expect(accept().task.phase).toBe('delivery');
  grant = { ...target, environment: 'changed' };
  expect(accept).toThrow(HubError);
});
