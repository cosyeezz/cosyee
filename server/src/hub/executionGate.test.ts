import { describe, expect, it, vi } from 'vitest';
import type { HubTask } from './contract.js';
import { HubExecutionGate, type ExecutionHost, type HubInvocation } from './executionGate.js';
import type { HubExecution, HubResource, HubTreeGrant } from './policy.js';
import type { RegisteredTree } from './workspace.js';

const key = Symbol();
const read: HubResource = Object.freeze({ handle: Symbol(), effect: 'read' });
const write: HubResource = Object.freeze({ handle: Symbol(), effect: 'write' });
const binding = { taskId: 7, revision: 3, ownerId: 'b', tree: Symbol() };
const scope = Symbol();

function fixture(request: HubInvocation['request'] = { kind: 'write', resource: write }, worker = false) {
  const task: HubTask = { id: 7, revision: 3, workspaceId: 'ws', original: '修正排序',
    owners: { analyst: 'a', architect: 'b' }, phase: 'build', updatedAt: 1,
    requirement: 1, contract: 0, submission: 0, decisions: [],
    baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'], simpleFix: true,
      singleModule: true, unchangedContract: true, rationale: '只改比较器' } };
  const tree: RegisteredTree = { taskId: 7, workspaceId: 'ws', path: '合成目录', workspace: Symbol(), identity: binding.tree };
  const identity = worker ? { runner: 'child', sessionId: 'c' } as const : { runner: 'owner', sessionId: 'b' } as const;
  const original: HubInvocation = Object.freeze({ ...binding, ...identity, request: Object.freeze(request),
    ...(worker || 'childId' in request ? { scope } : {}) });
  const run: HubExecution = { ...binding, ...identity, allowed: true, readOnly: false };
  const grant: HubTreeGrant = { ...binding, workspaceId: 'ws', kind: 'isolated', resources: new Set([read, write]) };
  const child = { ...binding, scope, childId: 'c', readOnly: false, resources: new Set([write]) };
  const resources = new Map([read, write].map(r => [r.handle, r] as const));
  const perform = vi.fn<ExecutionHost['perform']>((_key, _tree, op) => op.kind === 'read' ? '内容' : null);
  const host: ExecutionHost = { original: k => k === key ? original : undefined, current: () => run,
    grant: () => grant, child: () => child, resource: (_, handle) => resources.get(handle), perform };
  const workspaces = { registeredTree: (): RegisteredTree | undefined => tree };
  const gate = new HubExecutionGate({ get: () => task }, workspaces, host);
  return { gate, task, run, tree, grant, child, resources, host, workspaces, perform };
}

function rejects(f: ReturnType<typeof fixture>, handle = key) {
  const before = f.perform.mock.calls.length;
  expect(() => f.gate.execute(handle)).toThrow(expect.objectContaining({ status: 403 }));
  expect(f.perform).toHaveBeenCalledTimes(before);
}

describe('受控执行入口', () => {
  it('同步执行同一登记的精确操作，只返回结果，不缓存许可', () => {
    const f = fixture();
    expect(f.gate.execute(key)).toBeNull();
    expect(f.perform).toHaveBeenCalledWith(key, f.tree, f.host.original(key)!.request, undefined);
    f.grant.resources = new Set([read]);
    rejects(f);
    const reader = fixture({ kind: 'read', resource: read });
    reader.run.readOnly = true;
    expect(reader.gate.execute(key)).toBe('内容');
    reader.run.allowed = false;
    rejects(reader);
  });

  it('异步准备结束才执行；任务换版后不能随当前身份续权', async () => {
    const f = fixture();
    const prepared = Promise.resolve(key).then(k => f.gate.execute(k));
    f.task.revision++;
    await expect(prepared).rejects.toMatchObject({ status: 403 });
    f.run.revision = f.grant.revision = f.task.revision;
    rejects(f);
    expect(f.perform).not.toHaveBeenCalled();
  });

  it('身份缺失、树撤销或替换、资源同值换绑、实施权撤销都不执行', () => {
    rejects(fixture(), Symbol());
    const missing = fixture();
    missing.host.current = () => undefined;
    rejects(missing);
    const revoked = fixture();
    revoked.workspaces.registeredTree = () => undefined;
    rejects(revoked);
    const moved = fixture();
    moved.workspaces.registeredTree = () => ({ ...moved.tree, identity: Symbol() });
    rejects(moved);
    const replaced = fixture({ kind: 'tool', resource: write });
    replaced.resources.set(write.handle, { ...write });
    rejects(replaced);
    const pending = fixture();
    pending.task.phase = 'review';
    rejects(pending);
  });

  it('子任务复核实际会话、原范围和父子交集', () => {
    const f = fixture({ kind: 'write', resource: write }, true);
    expect(f.gate.execute(key)).toBeNull();
    f.child.resources.clear();
    rejects(f);
    f.child.resources.add(write);
    f.run.sessionId = f.child.childId = 'other';
    rejects(f);
  });

  it('委派及续聊必须重新查证整组目标及委派登记', () => {
    for (const kind of ['delegate', 'resume'] as const) {
      const f = fixture({ kind, childId: 'c' });
      f.child.resources.add(read);
      expect(f.gate.execute(key)).toBeNull();
      f.resources.delete(read.handle);
      rejects(f);
      f.resources.set(read.handle, read);
      f.child.scope = Symbol();
      rejects(f);
      f.host.child = () => undefined;
      rejects(f);
    }
  });

  it('拒绝非受控操作和无登记资源', () => {
    for (const kind of ['shell', 'freeWrite', 'freeRead']) rejects(fixture({ kind } as unknown as HubInvocation['request']));
    rejects(fixture({ kind: 'read', resource: { ...read } }));
  });
});
