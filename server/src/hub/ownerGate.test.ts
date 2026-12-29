import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { HubTask } from './contract.js';
import { createOwnerPort, type OwnerGrant } from './owner.js';
import { createOwnerGate, type OwnerAuthority, type OwnerProof } from './ownerGate.js';

function fixture() {
  const sessionId = randomUUID();
  const task: HubTask = { id: 1, revision: 1, workspaceId: 'w', original: '需求', phase: 'analysis', updatedAt: 1,
    requirement: 1, contract: 0, submission: 0, decisions: [], owners: { analyst: sessionId, architect: randomUUID() } };
  const tree = { taskId: 1, workspaceId: 'w', workspace: Symbol(), identity: Symbol(), path: resolve('synthetic') };
  const original: OwnerProof = { kind: 'owner', role: 'analyst', sessionId, authorizedMain: true, generation: Symbol(),
    taskId: 1, revision: 1, workspaceId: 'w', tree: tree.identity, cwd: tree.path, accountId: 'chosen', placement: 'local', engine: 'claude' };
  const proof: NonNullable<ReturnType<OwnerAuthority['current']>> = { ...original, isolated: true, state: 'unused',
    config: { model: 'test', effort: 'medium' } };
  const host = { original: vi.fn((): OwnerProof | undefined => original),
    current: vi.fn((): typeof proof | undefined => proof), reserve: vi.fn(() => true) };
  const store = { bySession: vi.fn((): HubTask | undefined => task) };
  const spaces = { workspaceAllowed: vi.fn(() => true), registeredTree: vi.fn((): typeof tree | undefined => tree) };
  const gate = createOwnerGate(store, spaces, host);
  return { task, store, spaces, gate, host, proof, sessionId };
}

it('独占预留后须核实创建结果；重建闸门后仍只续接原会话，撤权立即停止投递', async () => {
  const { task, store, spaces, gate, host, proof, sessionId } = fixture();
  const manager = { ensure: vi.fn((_grant: OwnerGrant) => {}), submit: vi.fn(async () => {}), state: () => 'pending' };
  const port = createOwnerPort(store, manager, gate);
  const letter = { taskId: 1, revision: 1, to: 'analyst', sessionId, id: randomUUID(), state: 'unknown', text: '需求' } as const;
  expect(gate.authorize(task, 'analyst')).toBeUndefined();
  expect(await port.inspectLetter(sessionId, letter.id)).toBe('unknown');
  expect(await port.inspectLetter(sessionId, letter.id)).toBe('unknown');
  expect(await port.deliverLetter(letter)).toBe('unknown');
  expect(host.reserve).not.toHaveBeenCalled();
  expect(manager.submit).not.toHaveBeenCalled();
  await expect(port.ensureOwner(task, 'analyst')).resolves.toBeUndefined();
  const identity = { sessionId, tree: proof.tree, generation: proof.generation };
  expect(manager.ensure).toHaveBeenCalledWith(expect.objectContaining({ ...identity, action: 'create' }));
  host.current.mockReturnValue(undefined);
  await expect(port.ensureOwner(task, 'analyst')).rejects.toMatchObject({ status: 503 });
  host.current.mockReturnValue({ ...proof, state: 'created' });
  const reopened = createOwnerPort(store, manager, createOwnerGate(store, spaces, host));
  await reopened.ensureOwner(task, 'analyst');
  expect(manager.ensure).toHaveBeenLastCalledWith(expect.objectContaining({ ...identity, action: 'resume' }));
  expect(host.reserve).toHaveBeenCalledTimes(1);
  expect(await reopened.inspectLetter(sessionId, letter.id)).toBe('accepted');
  expect(await reopened.deliverLetter(letter)).toBe('accepted');
  spaces.workspaceAllowed.mockReturnValue(false);
  expect(await reopened.deliverLetter({ ...letter, id: randomUUID() })).toBe('unknown');
  expect(manager.submit).toHaveBeenCalledTimes(1);
});

it('缺原登记、过期代次、目录替换、换号、异地、隔离缺失和任务变版均不预留', () => {
  const { task, store, spaces, gate, host, proof } = fixture();
  const check = () => expect(gate.authorize(task, 'analyst', 'ensure')).toBeUndefined();
  host.original.mockReturnValueOnce(undefined);
  check();
  for (const change of [{ generation: Symbol() }, { tree: Symbol() }, { sessionId: randomUUID() }, { accountId: 'other' },
    { placement: 'vm' }, { engine: 'other' }, { isolated: false }, { authorizedMain: false }, { state: 'unknown' }]) {
    host.current.mockReturnValueOnce({ ...proof, ...change } as typeof proof);
    check();
  }
  store.bySession.mockReturnValueOnce({ ...task, revision: 2 });
  check();
  spaces.registeredTree.mockReturnValueOnce(undefined);
  check();
  host.current.mockImplementationOnce(() => { throw new Error('unknown'); });
  check();
  expect(host.reserve).not.toHaveBeenCalled();
  host.reserve.mockReturnValue(false);
  check();
  expect(host.reserve).toHaveBeenCalledTimes(1);
});

it('预留时同步重入无第二张许可，失败不降级；缺任一身份不能按离线注入放行', () => {
  const { task, gate, host, proof } = fixture();
  let nested: OwnerGrant | undefined;
  host.reserve.mockImplementationOnce(() => {
    nested = gate.authorize(task, 'analyst', 'ensure');
    return true;
  });
  expect(gate.authorize(task, 'analyst', 'ensure')?.action).toBe('create');
  expect(nested).toBeUndefined();
  for (const key of ['tree', 'generation'] as const) {
    const missing = { ...proof, [key]: undefined };
    host.original.mockReturnValueOnce(missing);
    host.current.mockReturnValueOnce(missing);
    expect(gate.authorize(task, 'analyst', 'ensure')).toBeUndefined();
  }
  expect(host.reserve).toHaveBeenCalledTimes(1);
});
