import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { artifactSemantics } from './artifactSemantics.js';
import { HubError, type HubTask } from './contract.js';
import { ProposalCollector, type ProposalObservation, type ProposalTarget } from './proposalCollector.js';
import { RunCollector, type RunGrant } from './runCollector.js';

function taskFixture(): HubTask {
  return { id: 7, workspaceId: 'ws', owners: { analyst: 'a', architect: 'b' }, original: '列表排序',
    phase: 'design', revision: 5, updatedAt: 1, requirement: 2, contract: 2, submission: 0,
    baseline: { goal: '排序', criteria: ['排序'], scope: ['列表'], simpleFix: false, singleModule: true,
      unchangedContract: false, rationale: '新增按钮' },
    decisions: [{ key: 'order', kind: 'behavior', question: '顺序', answer: 'asc', options: [
      { id: 'asc', label: '升序', effect: '小到大' }, { id: 'desc', label: '降序', effect: '大到小' }] }] };
}
const grant: RunGrant = { taskId: 7, workspaceId: 'ws', architectSessionId: 'b', sourceId: 'host', instanceId: 'i',
  semantics: artifactSemantics(taskFixture()),
  grantId: 'g1', requirement: 2, contract: 3, version: 1, commit: 'tip', base: 'base', environment: 'test' };
function fixture(bytes = Buffer.from('按钮到列表\r\n')) {
  const digest = createHash('sha256').update(bytes).digest('hex');
  const wiring = ['按钮到列表'];
  const task = taskFixture();
  const target = { grant: { ...grant, semantics: artifactSemantics(task) }, ref: 'design', digest, wiring };
  const host = { grant: { ...target.grant } as RunGrant | undefined, target: target as ProposalTarget | undefined, reads: 0 };
  let available = true;
  const run = Symbol();
  const runs = new RunCollector({ current: () => host.grant, async consume(handle) {
    if (handle !== run || !available) return;
    available = false;
    return { actual: { ...grant }, ref: 'log', criterion: '排序', wiring: '按钮到列表', method: '点击',
      entryObserved: true, assertions: [true], exitCode: 0, bytes: Buffer.from('实测'), covers: [...wiring], missed: [] };
  } });
  const observations = new Map<symbol, ProposalObservation>();
  const collector = new ProposalCollector(runs, {
    target: () => host.target,
    async consume(handle) {
      host.reads++;
      const observation = observations.get(handle);
      observations.delete(handle);
      return observation;
    },
  });
  function issue(patch: Partial<ProposalObservation> = {}) {
    const handle = Symbol();
    observations.set(handle, { actual: { ...grant }, ref: 'design', bytes, ...patch });
    return handle;
  }
  return { task, host, target, collector, issue, bytes, digest, collect: (handle: symbol) => collector.collect(7, 'ws', handle),
    collectRun: () => runs.collect(7, 'ws', run) };
}

it('设计与实测共用登记库，原字节决定摘要，票据不能伪造、跨采集器消费或重放', async () => {
  const { issue, collect, collectRun, collector, bytes, digest, host, task } = fixture();
  const handle = issue();
  const design = await collect(handle);
  expect(host.reads).toBe(1);
  const run = await collectRun();
  expect(fixture().collector.take(design)).toBeUndefined();
  expect(collector.take(handle)).toBeUndefined();
  expect(collector.take(Symbol())).toBeUndefined();
  const stale = await collect(issue());
  bytes.fill(0);
  const directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-proposal-'));
  const path = join(directory, 'hub.sqlite');
  const registry = new LocalArtifactRegistry(path, collector, id => id === task.id ? task : undefined);
  try {
    task.decisions[0].answer = 'desc';
    expect(() => registry.register(stale)).toThrow(HubError);
    task.decisions[0].answer = 'asc';
    expect(registry.register(design)).toEqual({ ref: 'design', digest });
    expect(() => registry.register(design)).toThrow(HubError);
    host.target = undefined;
    registry.register(run);
    expect(() => registry.register(run)).toThrow(HubError);
    const snapshot = registry.reader.snapshot(7, 'ws')!;
    const saved = snapshot.lookup('design')!;
    expect(saved).toMatchObject({ kind: 'proposal', contract: 3, wiring: ['按钮到列表'], digest });
    expect(Buffer.from(saved.bytes).toString()).toBe('按钮到列表\r\n');
    expect(snapshot.lookup('log')).toMatchObject({ kind: 'run', result: 'pass' });
    task.contract = 3;
    task.phase = 'build';
    task.proposal = task.reviewed = { version: 3, requirement: 2, artifact: { ref: 'design', digest }, wiring: ['按钮到列表'] };
    host.grant = { ...grant, semantics: artifactSemantics(task) };
    const reviewed = registry.reader.snapshot(7, 'ws')!;
    expect(reviewed.lookup('design')).toMatchObject({ digest });
    expect(reviewed.lookup('log')).toBeUndefined();
    host.grant = { ...grant, taskId: 8 };
    expect(registry.reader.snapshot(8, 'ws')).toBeUndefined();
    host.grant = { ...grant, contract: 4 };
    expect(registry.reader.snapshot(7, 'ws')!.lookup('design')).toBeUndefined();
    host.grant = { ...grant, grantId: 'g2' };
    expect(registry.reader.snapshot(7, 'ws')!.lookup('design')).toBeUndefined();
  } finally {
    registry.close();
    unlinkSync(path);
    rmdirSync(directory);
  }
});

it('共享语义被原地改为新决定时，领取中和已签发的设计均失效', async () => {
  const { task, target, collect, collector, issue } = fixture();
  const shared = target.grant;
  const ticket = await collect(issue({ actual: shared }));
  const pending = collect(issue({ actual: shared }));
  task.decisions[0].answer = 'desc';
  Object.assign(shared.semantics, artifactSemantics(task));
  await expect(pending).rejects.toThrow(HubError);
  expect(collector.take(ticket)).toBeUndefined();
  await expect(collect(issue())).rejects.toThrow(HubError);
});

it('领取中及出票后复审只改变实测语义，设计保留原始语义副本', async () => {
  const { task, target, collect, collector, issue, digest } = fixture();
  const ticket = await collect(issue());
  const pending = collect(issue());
  task.contract = 3;
  task.proposal = task.reviewed = { version: 3, requirement: 2, artifact: { ref: 'design', digest }, wiring: ['按钮到列表'] };
  Object.assign(target.grant.semantics, artifactSemantics(task));
  expect(target.grant.semantics.run).not.toBe(grant.semantics.run);
  for (const t of [ticket, await pending]) {
    const record = collector.take(t)!;
    expect(record.semantics).toEqual(grant.semantics);
    expect(record.semantics).not.toBe(target.grant.semantics);
  }
});

it('同一观测并发领取只签发一次，不接受自报摘要与替换字节', async () => {
  const { issue, collect, digest } = fixture();
  const handle = issue();
  const results = await Promise.allSettled([collect(handle), collect(handle)]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  const claim = { digest, bytes: Buffer.from('替换') };
  await expect(collect(issue(claim))).rejects.toMatchObject({ status: 409 });
  await expect(collect(issue({ ref: 'other' }))).rejects.toThrow(HubError);
  await expect(collect(claim as unknown as symbol)).rejects.toThrow(HubError);
});

it.each([{ taskId: 8 }, { workspaceId: 'other' }, { architectSessionId: 'a' }, { instanceId: 'j' },
  { sourceId: 'other' }, { grantId: 'old' }, { requirement: 1 }, { contract: 2 }, { version: 2 },
  { commit: 'new' }, { base: 'new' }, { environment: 'other' }])('拒绝实际归属或版本漂移 %j', async patch => {
  const { collect, issue } = fixture();
  await expect(collect(issue({ actual: { ...grant, ...patch } }))).rejects.toThrow(HubError);
});

it('缺授权、跨任务、无契约、无独立设计目标时不读取观测', async () => {
  const { host, target, collector, collect, issue } = fixture();
  await expect(collector.collect(8, 'ws', issue())).rejects.toThrow(HubError);
  host.grant = undefined;
  await expect(collect(issue())).rejects.toThrow(HubError);
  host.grant = { ...grant, contract: 0 };
  host.target = { ...target, grant: host.grant };
  await expect(collect(issue())).rejects.toThrow(HubError);
  host.grant = { ...grant };
  host.target = undefined;
  await expect(collect(issue())).rejects.toThrow(HubError);
  expect(host.reads).toBe(0);
});

it('领取中撤权或原地更改清单、出票后换引用或重授均作废，失败也消费票据', async () => {
  const { host, target, collector, collect, issue } = fixture();
  const revoked = collect(issue());
  host.grant = undefined;
  await expect(revoked).rejects.toThrow(HubError);
  host.grant = { ...grant };
  const changed = collect(issue());
  target.wiring[0] = '替换';
  await expect(changed).rejects.toThrow(HubError);
  target.wiring[0] = '按钮到列表';
  const stale = await collect(issue());
  const reissued = await collect(issue());
  host.target = { ...target, ref: 'other' };
  expect(collector.take(stale)).toBeUndefined();
  host.target = target;
  expect(collector.take(stale)).toBeUndefined();
  host.grant = { ...grant, grantId: 'g2' };
  host.target = { ...target, grant: host.grant };
  expect(collector.take(reissued)).toBeUndefined();
});

it('拒绝空白、超限内容、无效清单和过大元数据', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from(' \n\0'), Buffer.alloc(256 * 1024 + 1, 65)]) {
    const { collect, issue } = fixture(bytes);
    await expect(collect(issue())).rejects.toThrow(HubError);
  }
  const { collect, issue, host, target } = fixture();
  for (const wiring of [[], [' '], Array(129).fill('项'), Array(9).fill('a'.repeat(4096))]) {
    host.target = { ...target, wiring };
    await expect(collect(issue())).rejects.toThrow(HubError);
  }
  expect(host.reads).toBe(0);
});

it('设计未读票据独立限量，不淘汰实测票据', async () => {
  const { collector, collect, collectRun, issue } = fixture();
  const run = await collectRun();
  const tickets: symbol[] = [];
  for (let i = 0; i < 17; i++) tickets.push(await collect(issue()));
  expect(collector.take(tickets[0])).toBeUndefined();
  expect(collector.take(tickets[1])?.kind).toBe('proposal');
  expect(collector.take(run)?.kind).toBe('run');
});
