import { expect, it } from 'vitest';
import { artifactSemantics } from './artifactSemantics.js';
import type { HubTask } from './contract.js';

function task(): HubTask {
  return { id: 7, workspaceId: 'ws', original: '排序', owners: { analyst: 'a', architect: 'b' },
    revision: 3, phase: 'design', updatedAt: 1, requirement: 1, contract: 0, submission: 0,
    baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'], simpleFix: false, singleModule: true,
      unchangedContract: false, rationale: '新增排序' },
    decisions: [{ key: 'd', kind: 'behavior', question: '顺序？', answer: 'asc', options: [
      { id: 'asc', label: '升序', effect: '从小到大' }, { id: 'desc', label: '降序', effect: '从大到小' }] }] };
}

it('普通流转、对象键序和持久化重开不改变指纹', () => {
  const t = task();
  const expected = artifactSemantics(t);
  t.owners = { architect: 'b', analyst: 'a' };
  t.pendingChecks = [];
  t.submission++;
  for (const phase of ['acceptance', 'delivery', 'merging'] as const) {
    t.phase = phase;
    t.updatedAt++;
    t.revision++;
    expect(artifactSemantics(JSON.parse(JSON.stringify(t)))).toEqual(expected);
  }
});

it('基线、决定内容、回答及待核索引均绑定两种工件', () => {
  const t = task();
  const changes = [() => t.baseline!.criteria.push('稳定'), () => { t.decisions[0]!.options[0]!.effect = '变化'; },
    () => { t.decisions[0]!.answer = 'desc'; }, () => { t.pendingChecks = [{ key: 'old', kind: 'cost' }]; }];
  for (const change of changes) {
    const before = artifactSemantics(t);
    change();
    const after = artifactSemantics(t);
    expect(after.proposal).not.toBe(before.proposal);
    expect(after.run).not.toBe(before.run);
  }
});

it('提审、复审和复审产物变化只影响实测指纹', () => {
  const t = task();
  const initial = artifactSemantics(t);
  t.proposal = { version: ++t.contract, requirement: 1, artifact: { ref: 'design', digest: 'one' }, wiring: ['入口'] };
  const proposed = artifactSemantics(t);
  t.reviewed = structuredClone(t.proposal);
  const reviewed = artifactSemantics(t);
  t.reviewed.artifact.digest = 'two';
  const changed = artifactSemantics(t);
  const all = [initial, proposed, reviewed, changed];
  expect(new Set(all.map(s => s.proposal)).size).toBe(1);
  expect(new Set(all.map(s => s.run)).size).toBe(4);
});
