import { describe, expect, it } from 'vitest';
import type { HubTask } from './contract.js';
import { allowsHubExecution as allows, type HubChildGrant, type HubExecution, type HubResource, type HubTreeGrant } from './policy.js';
import { transition } from './rules.js';

const task: HubTask = { id: 7, revision: 3, workspaceId: 'ws', original: '修正排序',
  owners: { analyst: 'a', architect: 'b' }, phase: 'build', updatedAt: 1,
  requirement: 1, contract: 0, submission: 0, decisions: [],
  baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'], simpleFix: true,
    singleModule: true, unchangedContract: true, rationale: '只改比较器' } };
const binding = { taskId: task.id, revision: task.revision, ownerId: 'b', tree: Symbol() };
const run: HubExecution = { ...binding, runner: 'owner', sessionId: 'b', allowed: true, readOnly: false };
const read: HubResource = { handle: Symbol(), effect: 'read' };
const write: HubResource = { handle: Symbol(), effect: 'write' };
const test: HubResource = { handle: Symbol(), effect: 'test' };
const tree: HubTreeGrant = { ...binding, kind: 'isolated', workspaceId: 'ws', resources: new Set([read, write, test]) };
const child: HubChildGrant = { ...binding, childId: 'c', readOnly: false, resources: new Set([write]) };
const worker: HubExecution = { ...run, runner: 'child', sessionId: 'c' };
const edit = { kind: 'write', resource: write } as const;
const inspect = { kind: 'read', resource: read } as const;
const resume = { kind: 'resume', childId: 'c' } as const;

describe('宿主逐次核验管家执行权限', () => {
  it('只接受登记的精确受控操作，不按名称、工作目录或同值副本授权', () => {
    expect(allows(task, run, tree, inspect)).toBe(true);
    expect(allows(task, run, tree, edit)).toBe(true);
    expect(allows(task, run, tree, { kind: 'tool', resource: test })).toBe(true);
    expect(allows(task, run, tree, { kind: 'read', resource: write })).toBe(false);
    expect(allows(task, run, tree, { kind: 'tool', resource: { ...write } })).toBe(false);
    expect(allows(task, run, tree, { kind: 'shell' })).toBe(false);
    expect(allows(task, run, tree, { kind: 'freeWrite' })).toBe(false);
    expect(allows(task, run, { ...tree, kind: 'workspace' }, edit)).toBe(false);
    expect(allows(task, { ...run, readOnly: true }, tree, edit)).toBe(false);
    expect(allows(task, { ...run, allowed: false }, tree, inspect)).toBe(false);
  });

  it('分析员只能读和委派只读调研，不能借工具写入或组织测试', () => {
    const analyst = { ...run, ownerId: 'a', sessionId: 'a' };
    const grant = { ...tree, ownerId: 'a' };
    const research = { ...child, ownerId: 'a', readOnly: true, resources: new Set([read]) };
    expect(allows(task, analyst, grant, inspect)).toBe(true);
    expect(allows(task, analyst, grant, edit)).toBe(false);
    expect(allows(task, analyst, grant, { kind: 'tool', resource: test })).toBe(false);
    expect(allows(task, analyst, grant, { kind: 'delegate', childId: 'c' }, research)).toBe(true);
    expect(allows(task, analyst, grant, resume, { ...research, resources: new Set([write]) })).toBe(false);
    expect(allows(task, analyst, grant, resume, { ...research, readOnly: false })).toBe(false);
  });

  it('未答决定、缺失或过期复审即使任务仍在实施也拒绝', () => {
    const pending = transition(task, { role: 'architect', sessionId: 'b' }, { type: 'ask', decision: {
      kind: 'cost', question: '增费？', options: [{ id: 'y', label: '是', effect: '增费' },
        { id: 'n', label: '否', effect: '不变' }] } }, 2).task;
    const current = { revision: pending.revision };
    expect(allows(pending, { ...run, ...current }, { ...tree, ...current }, edit)).toBe(false);
    const proposal = { version: 1, requirement: 1, artifact: { ref: '设计', digest: 'v1' }, wiring: ['入口'] };
    const full = { ...task, contract: 1, proposal };
    expect(allows(full, run, tree, edit)).toBe(false);
    expect(allows({ ...full, reviewed: { ...proposal, version: 2 } }, run, tree, edit)).toBe(false);
    expect(allows({ ...full, reviewed: proposal }, run, tree, edit)).toBe(true);
  });

  it('补充后旧许可连读也失效，不混用任务、主人、工作空间或树', () => {
    const next = transition(task, { role: 'user' }, { type: 'supplement', text: '还要降序' }, 3).task;
    expect(allows(next, run, tree, inspect)).toBe(false);
    expect(allows(next, { ...run, revision: next.revision }, tree, inspect)).toBe(false);
    expect(allows({ ...task, id: 8 }, run, tree, inspect)).toBe(false);
    expect(allows(task, { ...run, sessionId: 'a' }, tree, inspect)).toBe(false);
    expect(allows(task, run, { ...tree, workspaceId: 'other' }, inspect)).toBe(false);
    expect(allows(task, run, { ...tree, tree: Symbol() }, inspect)).toBe(false);
    expect(allows(task, run, undefined, inspect)).toBe(false);
  });

  it('委派、续聊、子任务每次执行都取交集，不递归委派', () => {
    expect(allows(task, run, tree, { kind: 'delegate', childId: 'c' }, child)).toBe(true);
    expect(allows(task, run, tree, resume, child)).toBe(true);
    expect(allows(task, run, tree, resume)).toBe(false);
    for (const stale of [{ revision: 2 }, { ownerId: 'a' }, { taskId: 8 }, { childId: 'd' }, { tree: Symbol() }]) {
      expect(allows(task, run, tree, resume, { ...child, ...stale })).toBe(false);
      expect(allows(task, worker, tree, edit, { ...child, ...stale })).toBe(false);
    }
    expect(allows(task, worker, tree, edit, child)).toBe(true);
    expect(allows(task, worker, tree, inspect, child)).toBe(false);
    expect(allows(task, worker, tree, edit, { ...child, readOnly: true })).toBe(false);
    expect(allows(task, worker, { ...tree, resources: new Set([read]) }, edit, child)).toBe(false);
    expect(allows(task, worker, tree, resume, child)).toBe(false);
    expect(allows(task, worker, tree, { kind: 'delegate', childId: 'c' }, child)).toBe(false);
  });
});
