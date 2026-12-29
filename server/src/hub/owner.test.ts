import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { HubTask, Letter } from './contract.js';
import { createOwnerPort, type OwnerGrant } from './owner.js';

function fixture() {
  const sessionId = randomUUID();
  const task: HubTask = { id: 1, revision: 1, workspaceId: 'w', original: '需求', phase: 'analysis', updatedAt: 1,
    requirement: 1, contract: 0, submission: 0, decisions: [], owners: { analyst: sessionId, architect: randomUUID() } };
  const letter: Letter = { taskId: 1, revision: 1, to: 'analyst', sessionId, id: randomUUID(), state: 'unknown', text: '/compact 原文' };
  const grant: OwnerGrant = { taskId: 1, revision: 1, role: 'analyst', sessionId, workspaceId: 'w', cwd: resolve('synthetic'),
    accountId: 'chosen', engine: 'claude', placement: 'local', config: { model: 'test', effort: 'medium' }, action: 'resume' };
  const store = { bySession: (id: string) => id === sessionId ? task : undefined };
  const gate = { authorize: vi.fn((): OwnerGrant | undefined => grant), provesAbsent: vi.fn(() => false) };
  const host = { ensure: vi.fn(), submit: vi.fn(async () => {}), state: vi.fn(() => 'pending') };
  return { task, letter, grant, store, gate, host, port: createOwnerPort(store, host, gate) };
}

it('没有执行闸门不查信箱、不创建、不发送', async () => {
  const { store, host, task, letter } = fixture();
  const port = createOwnerPort(store, host);
  await expect(port.ensureOwner(task, 'analyst')).rejects.toMatchObject({ status: 503 });
  expect(await port.inspectLetter(letter.sessionId, letter.id)).toBe('unknown');
  expect(await port.deliverLetter(letter)).toBe('unknown');
  expect(host.ensure).not.toHaveBeenCalled();
  expect(host.state).not.toHaveBeenCalled();
  expect(host.submit).not.toHaveBeenCalled();
});

it('只用登记的固定会话，续接及投递时重核授权，保留原号和斜杠原文', async () => {
  const { task, grant, port, letter, host, gate } = fixture();
  grant.action = 'create';
  await port.ensureOwner(task, 'analyst');
  expect(host.ensure).toHaveBeenCalledWith(expect.objectContaining({ sessionId: letter.sessionId, action: 'create' }));
  grant.action = 'resume';
  await port.ensureOwner(task, 'analyst');
  gate.authorize.mockReturnValueOnce(undefined);
  expect(await port.deliverLetter(letter)).toBe('unknown');
  expect(await port.deliverLetter({ ...letter, to: 'architect' })).toBe('unknown');
  expect(await port.deliverLetter(letter)).toBe('accepted');
  expect(host.submit).toHaveBeenCalledTimes(1);
  expect(host.submit).toHaveBeenCalledWith(grant, letter.id, '/compact 原文');
});

it('过期任务、错工作空间、双主变化和冒用角色在请求预留前拒绝', async () => {
  const { port, gate, task, host } = fixture();
  for (const patch of [{ id: 2 }, { revision: 2 }, { workspaceId: 'other' },
    { owners: { ...task.owners, architect: randomUUID() } }]) {
    await expect(port.ensureOwner({ ...task, ...patch }, 'analyst')).rejects.toMatchObject({ status: 503 });
  }
  const owners = { analyst: task.owners.architect, architect: task.owners.analyst };
  await expect(port.ensureOwner({ ...task, owners }, 'architect')).rejects.toMatchObject({ status: 503 });
  expect(gate.authorize).not.toHaveBeenCalled();
  expect(host.ensure).not.toHaveBeenCalled();
});

it('查询和投递拒绝旧门返回的 create，不降级查信箱或推断 absent', async () => {
  const { port, gate, grant, letter, host, task } = fixture();
  grant.action = 'create';
  host.state.mockReturnValue('absent');
  gate.provesAbsent.mockReturnValue(true);
  expect(await port.inspectLetter(letter.sessionId, letter.id)).toBe('unknown');
  expect(await port.deliverLetter(letter)).toBe('unknown');
  expect(gate.authorize).toHaveBeenNthCalledWith(1, task, 'analyst', 'existing');
  expect(gate.authorize).toHaveBeenNthCalledWith(2, task, 'analyst', 'existing');
  expect(host.state).not.toHaveBeenCalled();
  expect(gate.provesAbsent).not.toHaveBeenCalled();
  expect(host.submit).not.toHaveBeenCalled();
  await port.ensureOwner(task, 'analyst');
  expect(gate.authorize).toHaveBeenLastCalledWith(task, 'analyst', 'ensure');
});

it('建稿回调重入不再申请创建，异常后解除保护', async () => {
  const { port, gate, task, host, grant } = fixture();
  grant.action = 'create';
  let nested: Promise<void> | undefined;
  host.ensure.mockImplementationOnce(() => {
    nested = port.ensureOwner(task, 'analyst');
    throw new Error('failed');
  });
  await expect(port.ensureOwner(task, 'analyst')).rejects.toThrow('failed');
  await expect(nested).rejects.toMatchObject({ status: 503 });
  expect(gate.authorize).toHaveBeenCalledTimes(1);
  grant.action = 'resume';
  await expect(port.ensureOwner(task, 'analyst')).resolves.toBeUndefined();
});

it('过期授权、不同工作空间、相对目录、缺失账号或异地账号都拒绝', async () => {
  const { task, grant, port, gate, host } = fixture();
  for (const invalid of [{ revision: 2 }, { workspaceId: 'other' }, { cwd: 'relative' }, { accountId: '' }, { placement: 'vm' },
    { tree: Symbol() }, { generation: Symbol() }]) {
    gate.authorize.mockReturnValueOnce({ ...grant, ...invalid } as OwnerGrant);
    await expect(port.ensureOwner(task, 'analyst')).rejects.toMatchObject({ status: 503 });
  }
  expect(host.ensure).not.toHaveBeenCalled();
});

it('提交异常仍核原号；未知、另号重发和无未受理证明不算成功', async () => {
  const { port, host, letter, gate } = fixture();
  host.submit.mockRejectedValueOnce(new Error('after accept'));
  host.state.mockReturnValue('confirmed');
  expect(await port.deliverLetter(letter)).toBe('accepted');
  expect(host.state).toHaveBeenCalledWith(letter.sessionId, letter.id);
  for (const state of ['unknown', 'resent', 'absent']) {
    host.state.mockReturnValue(state);
    expect(await port.inspectLetter(letter.sessionId, letter.id)).toBe('unknown');
  }
  gate.provesAbsent.mockReturnValue(true);
  const sending = port.deliverLetter(letter);
  expect(await port.inspectLetter(letter.sessionId, letter.id)).toBe('unknown');
  expect(await sending).toBe('unknown');
  expect(await port.inspectLetter(letter.sessionId, letter.id)).toBe('absent');
  host.state.mockReturnValue('withdrawn');
  expect(await port.inspectLetter(letter.sessionId, letter.id)).toBe('cancelled');
});
