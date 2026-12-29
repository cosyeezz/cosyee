import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { artifactSemantics } from './artifactSemantics.js';
import { HubError, type HubTask, type Proposal } from './contract.js';
import { RunCollector, type RunGrant, type RunObservation } from './runCollector.js';

const proposal: Proposal = { version: 1, requirement: 1, artifact: { ref: 'design', digest: 'a'.repeat(64) }, wiring: ['列表'] };
const task: HubTask = {
  id: 7, workspaceId: 'ws', owners: { analyst: 'a', architect: 'b' }, original: '增加列表排序', phase: 'build',
  revision: 8, updatedAt: 100, requirement: 1, contract: 1, submission: 0,
  baseline: { goal: '点击按钮排序', criteria: ['升序'], scope: ['列表'], simpleFix: false, singleModule: true,
    unchangedContract: false, rationale: '新增排序入口' },
  decisions: [{ key: 'order', kind: 'behavior', question: '初次点击如何排序？', answer: 'asc', options: [
    { id: 'asc', label: '升序', effect: '从小到大' }, { id: 'desc', label: '降序', effect: '从大到小' },
  ] }],
  proposal, reviewed: structuredClone(proposal),
};
const target: RunGrant = { taskId: 7, workspaceId: 'ws', architectSessionId: 'b', sourceId: 'runner', semantics: artifactSemantics(task),
  instanceId: 'sandbox', grantId: 'g1', requirement: 1, contract: 1, version: 1, commit: 'tip', base: 'base', environment: 'test' };
function fixture() {
  const host = { grant: structuredClone(target) as RunGrant | undefined, calls: 0 };
  const runs = new Map<symbol, RunObservation>();
  const collector = new RunCollector({ current: () => host.grant, async consume(run) {
    host.calls++;
    const observation = runs.get(run);
    runs.delete(run);
    return observation;
  } });
  function issue(patch: Partial<RunObservation> = {}) {
    const run = Symbol();
    runs.set(run, { actual: structuredClone(target), ref: 'r', criterion: '升序', wiring: '按钮到列表', method: '点击',
      entryObserved: true, assertions: [true], exitCode: 0, bytes: Buffer.from('实测'), covers: ['列表'], missed: [], ...patch });
    return run;
  }
  return { host, collector, issue, collect: (run: symbol) => collector.collect(7, 'ws', run) };
}

it('合成观测只取一次，原字节和覆盖独立留存，登记后不能重放', async () => {
  const { host, collector, issue, collect } = fixture();
  const bytes = Buffer.from([65, 0, 255, 10]);
  const covers = ['列表'];
  const run = issue({ bytes, covers });
  const ticket = await collect(run);
  expect(host.calls).toBe(1);
  bytes.fill(0);
  covers.length = 0;
  expect(collector.take(Symbol())).toBeUndefined();
  const directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-run-'));
  const path = join(directory, 'hub.sqlite');
  const live = structuredClone(task);
  const registry = new LocalArtifactRegistry(path, collector, id => id === live.id ? live : undefined);
  try {
    const artifact = registry.register(ticket);
    const saved = registry.reader.snapshot(7, 'ws')!.lookup(artifact.ref)!;
    expect(saved).toMatchObject({ kind: 'run', result: 'pass', covers: ['列表'], digest: artifact.digest });
    expect([...saved.bytes]).toEqual([65, 0, 255, 10]);
    expect(() => registry.register(ticket)).toThrow(HubError);
    live.decisions[0].answer = 'desc';
    expect(registry.reader.snapshot(7, 'ws')?.lookup(artifact.ref)).toBeUndefined();
    await expect(collect(run)).rejects.toThrow(HubError);
  } finally {
    registry.close();
    unlinkSync(path);
    rmdirSync(directory);
  }
});

it('双语义来自采集时授权，返回的授权、观测和票据不共享宿主引用', async () => {
  const { host, collector, issue, collect } = fixture();
  const actual = structuredClone(target);
  const ticket = await collect(issue({ actual }));
  actual.semantics.run = '0'.repeat(64);
  collector.current(7, 'ws')!.semantics.proposal = '1'.repeat(64);
  const record = collector.take(ticket)!;
  expect(record.semantics).toEqual(artifactSemantics(task));
  expect(record.semantics).not.toBe(host.grant!.semantics);
});

it.each(['proposal', 'run'] as const)('拒绝 %s 语义错配、异步原地变更和出票后撤换', async key => {
  const { host, collector, issue, collect } = fixture();
  const changed = structuredClone(task);
  if (key === 'proposal') changed.decisions[0].answer = 'desc';
  else changed.reviewed!.artifact.ref = 'other';
  const next = artifactSemantics(changed)[key];
  const actual = structuredClone(target);
  actual.semantics[key] = next;
  await expect(collect(issue({ actual }))).rejects.toThrow(HubError);
  const grant = host.grant!;
  const pending = collect(issue({ actual: { ...grant } }));
  grant.semantics[key] = next;
  await expect(pending).rejects.toThrow(HubError);
  grant.semantics[key] = target.semantics[key];
  const ticket = await collect(issue());
  grant.semantics[key] = next;
  expect(collector.take(ticket)).toBeUndefined();
  grant.semantics[key] = target.semantics[key];
  expect(collector.take(ticket)).toBeUndefined();
});

it('缺失或畸形语义不能取观测，执行端缺证不按当前授权补齐', async () => {
  const { host, issue, collect } = fixture();
  for (const semantics of [undefined, {}, { proposal: target.semantics.proposal }, { ...target.semantics, proposal: 'bad' }]) {
    host.grant = { ...target, semantics } as RunGrant;
    await expect(collect(issue())).rejects.toThrow(HubError);
  }
  expect(host.calls).toBe(0);
  host.grant = structuredClone(target);
  const { semantics: _missing, ...actual } = target;
  await expect(collect(issue({ actual: actual as RunGrant }))).rejects.toThrow(HubError);
});

it('缺授权不取观测；等待中换代、出票后撤销或重授均拒绝', async () => {
  const { host, collector, issue, collect } = fixture();
  host.grant = undefined;
  await expect(collect(issue())).rejects.toThrow(HubError);
  expect(host.calls).toBe(0);
  host.grant = { ...target };
  const pending = collect(issue());
  host.grant.grantId = 'g2';
  await expect(pending).rejects.toThrow(HubError);
  host.grant = { ...target };
  const revoked = await collect(issue());
  const stale = await collect(issue());
  host.grant = undefined;
  expect(collector.take(revoked)).toBeUndefined();
  host.grant = { ...target, grantId: 'g3' };
  expect(collector.take(stale)).toBeUndefined();
  host.grant = { ...target };
  expect(collector.take(revoked)).toBeUndefined();
  expect(collector.take(stale)).toBeUndefined();
});

it.each([{ taskId: 8 }, { workspaceId: 'other' }, { architectSessionId: 'a' }, { sourceId: 'other' },
  { instanceId: 'other' }, { grantId: 'old' }, { requirement: 2 }, { contract: 2 }, { version: 2 },
  { commit: 'new' }, { base: 'new' }, { environment: 'other' }])('拒绝执行目标漂移 %j', patch => {
  const { issue, collect } = fixture();
  return expect(collect(issue({ actual: { ...target, ...patch } }))).rejects.toThrow(HubError);
});

it.each(['', ' \n\t\0', 'a'.repeat(256 * 1024 + 1)])('拒绝空白及超限日志', async log => {
  const { issue, collect } = fixture();
  await expect(collect(issue({ bytes: Buffer.from(log) }))).rejects.toThrow(HubError);
});

it.each([{ assertions: [false], expected: 'fail' }, { exitCode: 1, expected: 'fail' },
  { assertions: [], expected: 'untested' }, { exitCode: null, expected: 'untested' },
  { entryObserved: false, expected: 'untested' }, { missed: ['排序'], expected: 'untested' },
  { covers: [], expected: 'untested' }])('自报通过不能替代观测 %j', async ({ expected, ...patch }) => {
  const { collector, issue, collect } = fixture();
  const claimed = { ...patch, result: 'pass', bytes: Buffer.from('原因：未达标') };
  await expect(collect(issue(claimed))).rejects.toThrow(HubError);
  await expect(collect(issue({ ...claimed, reason: '另一个原因' }))).rejects.toThrow(HubError);
  const ticket = await collect(issue({ ...claimed, reason: '未达标' }));
  expect(collector.take(ticket)?.result).toBe(expected);
});

it('未读票据有界，淘汰最早一张', async () => {
  const { collector, issue, collect } = fixture();
  const tickets: symbol[] = [];
  for (let i = 0; i < 17; i++) tickets.push(await collect(issue({ ref: String(i) })));
  expect(collector.take(tickets[0])).toBeUndefined();
  expect(collector.take(tickets[1])?.ref).toBe('1');
  expect(collector.take(tickets[16])?.ref).toBe('16');
});
