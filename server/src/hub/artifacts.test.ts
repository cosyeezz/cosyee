import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { artifactTransition, type RegisteredArtifact } from './artifacts.js';
import { HubError, type Delivery, type HubTask } from './contract.js';

const architect = { role: 'architect', sessionId: 'b' } as const;
const analyst = { role: 'analyst', sessionId: 'a' } as const;
const accept = { type: 'accept', version: 1, pass: true, reason: '符合要求' } as const;
function artifact(ref: string) {
  return { ref, digest: createHash('sha256').update(ref).digest('hex') };
}
function fixture(full = false) {
  const contract = full ? 1 : 0;
  const build: HubTask = { id: 7, revision: 4, workspaceId: 'ws', owners: { analyst: 'a', architect: 'b' },
    phase: 'build', original: '排序', updatedAt: 1, requirement: 1, contract, submission: 0, decisions: [],
    baseline: { goal: '排序', criteria: ['升序', '降序'], scope: ['列表'], simpleFix: !full,
      singleModule: true, unchangedContract: true, rationale: '现有列表' } };
  const owner = { taskId: 7, workspaceId: 'ws', architectSessionId: 'b', requirement: 1, contract };
  const wiring = ['按钮', '查询'];
  const records = new Map<string, RegisteredArtifact>();
  records.set('设计', { ...owner, kind: 'proposal', ...artifact('设计'), bytes: Buffer.from('设计'), wiring });
  const live = { commit: 'tip', base: 'main', environment: 'local', lookup: (ref: string) => records.get(ref) };
  const step = artifactTransition({ snapshot: () => live });
  const delivery: Delivery = { version: 1, requirement: 1, contract, commit: 'tip', base: 'main',
    summary: '排序', choices: [], risks: [], evidence: build.baseline!.criteria.map((criterion, index) => {
      const observed = { criterion, environment: 'local', method: '点击', wiring: '列表 → 查询', result: 'pass' } as const;
      records.set(criterion, { ...owner, ...observed, kind: 'run', version: 1, commit: 'tip', base: 'main',
        ...artifact(criterion), bytes: Buffer.from(criterion), entryObserved: true, covers: [wiring[index]!] });
      return { ...observed, log: artifact(criterion) };
    }) };
  if (full) {
    const review = step({ ...build, phase: 'design', contract: 0 }, architect,
      { type: 'propose', artifact: artifact('设计'), wiring: [...wiring] }, 2).task;
    Object.assign(build, step(review, analyst, { type: 'review', proposal: review.proposal!, pass: true, reason: '覆盖' }, 3).task);
  }
  const submit = () => step(build, architect, { type: 'submit', delivery }, 4).task;
  const run = records.get('升序')!;
  if (run.kind !== 'run') throw new Error('缺测试登记');
  return { build, records, live, step, submit, delivery, run };
}

describe('宿主工件核验', () => {
  it.each([false, true])('简单与复审路径均按登记实测验收，完整路径=%s', full => {
    const { step, submit } = fixture(full);
    expect(step(submit(), analyst, accept, 5).task.phase).toBe('delivery');
  });
  it('未授权会话不能读取登记，登记异常不泄漏内部信息', () => {
    const { build, delivery } = fixture();
    let reads = 0;
    const step = artifactTransition({ snapshot() { reads++; throw new Error('内部路径'); } });
    const command = { type: 'submit', delivery } as const;
    expect(() => step(build, analyst, command, 4)).toThrow(expect.objectContaining({ status: 403 }));
    expect(reads).toBe(0);
    expect(() => step(build, architect, command, 4)).toThrow('无法核实工件或测试记录');
  });
  it('拒绝未登记、替换内容和同步篡改自报摘要', () => {
    const { records, submit, delivery, run } = fixture();
    records.delete('升序');
    expect(submit).toThrow(expect.objectContaining({ status: 503 }));
    records.set('升序', { ...run, bytes: Buffer.from('替换') });
    expect(submit).toThrow(HubError);
    delivery.evidence[0]!.log.digest = artifact('替换').digest;
    expect(submit).toThrow(HubError);
  });
  it.each([{ taskId: 8 }, { workspaceId: 'other' }, { architectSessionId: 'a' }, { ref: '降序' },
    { requirement: 2 }, { contract: 2 }, { version: 2 }, { commit: 'old' }, { base: 'old' },
    { criterion: '降序' }, { environment: 'mock' }, { method: '单测' }, { wiring: '另一路' },
    { entryObserved: false }, { result: 'fail' as const }, { result: 'untested' as const }])('拒绝错误登记 %j', patch => {
    const { submit, records, run } = fixture();
    records.set('升序', { ...run, ...patch });
    expect(submit).toThrow(HubError);
  });
  it.each(['fail', 'untested'] as const)('如实登记 %s 可交回待验收，只能退修', result => {
    const { submit, records, run, delivery, step } = fixture(true);
    delivery.evidence[0]!.result = result;
    expect(submit).toThrow(HubError); // 自报与登记不一致
    const report = { ...run, result, entryObserved: false, covers: [] };
    records.set('升序', { ...report, version: 2 });
    expect(submit).toThrow(HubError);
    records.set('升序', report);
    const pending = submit();
    expect(pending.phase).toBe('acceptance');
    expect(() => step(pending, analyst, accept, 5)).toThrow(HubError);
    records.clear();
    expect(step(pending, analyst, { ...accept, pass: false, reason: '补测升序' }, 5).task.phase).toBe('build');
  });
  it('未测不能省略验收点，也不能放宽同批通过项的入口与复审接线核验', () => {
    const { submit, records, run, delivery } = fixture(true);
    records.set('升序', { ...run, result: 'untested', entryObserved: false, covers: [] });
    delivery.evidence[0]!.result = 'untested';
    const other = records.get('降序')!;
    if (other.kind !== 'run') throw new Error('缺测试登记');
    for (const patch of [{ entryObserved: false }, { covers: [] }, { covers: ['未复审'] }]) {
      records.set('降序', { ...other, ...patch });
      expect(submit).toThrow(HubError);
    }
    records.set('降序', other);
    delivery.evidence.shift();
    expect(submit).toThrow(HubError);
  });
  it('所有复审接线须有实际覆盖，设计内容也须仍有效', () => {
    const { submit, records, run } = fixture(true);
    records.set('升序', { ...run, covers: ['查询'] });
    expect(submit).toThrow(HubError);
    records.set('升序', run);
    records.set('设计', { ...records.get('设计')!, bytes: Buffer.from('新设计') });
    expect(submit).toThrow(HubError);
  });
  it.each(['commit', 'base', 'environment'] as const)('验收和确认重查当前 %s，仍可退回', field => {
    const { step, submit, live } = fixture();
    const pending = submit();
    const ready = step(pending, analyst, accept, 5).task;
    live[field] = 'changed';
    expect(() => step(pending, analyst, accept, 6)).toThrow(HubError);
    expect(step(pending, analyst, { ...accept, pass: false }, 6).task.phase).toBe('build');
    expect(() => step(ready, { role: 'user' }, { type: 'deliver', key: ready.deliveryKey!, op: 'merge' }, 6)).toThrow(HubError);
  });
});
