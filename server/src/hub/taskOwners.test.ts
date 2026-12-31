import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { openManagerOwnerGate } from './managerOwner.js';
import { HubStore } from './store.js';
import { createTaskOwners, type TaskOwnerOptions } from './taskOwners.js';
import { LocalWorkspaceAuthority, pinTaskTree, pinWorkspace } from './workspaceAuthority.js';

function fixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'cosyee-task-owners-'));
  const databasePath = join(root, 'hub.sqlite'), project = join(root, 'project'), dir = join(root, 'tree');
  mkdirSync(project);
  mkdirSync(dir);
  const store = new HubStore(databasePath);
  const task = store.create({ id: 'new', fingerprint: 'new', actor: { role: 'user' }, at: 1 }, 'w', '修复');
  const handles: { close(): void }[] = [store];
  onTestFinished(() => {
    for (const handle of handles.reverse()) handle.close();
    unlinkSync(databasePath);
    rmdirSync(dir);
    rmdirSync(project);
    rmdirSync(root);
  });
  function open(generation = 'g1', accountId = 'local') {
    const grant = pinWorkspace('w', project);
    const tree = pinTaskTree(task.id, grant, dir);
    const registry = { grants: [grant], trees: [tree] };
    const authority = new LocalWorkspaceAuthority(() => registry);
    const options: TaskOwnerOptions = { databasePath, authority, accountId, generation,
      config: { model: 'test', effort: 'medium' }, current: () => ({ isolated: true, accountId, generation }),
      provesAbsent: (_, id) => id === 'absent' };
    const owners = createTaskOwners(options);
    handles.push(owners);
    return { ...owners, registry, options, tree };
  }
  return { open, store, task, databasePath, handles, id: task.owners.analyst };
}

it('恢复不能首登，缺树、交换双主、伪造任务或版本均不能抢占', async () => {
  const { task, id, open } = fixture();
  const source = open();
  expect(await source.restoreTask(task)).toBe(false);
  source.registry.trees = [];
  expect(await source.prepareTask(task)).toBe(false);
  source.registry.trees = [source.tree];
  for (const patch of [{ id: 2 }, { revision: 2 }, { workspaceId: 'other' },
    { owners: { analyst: task.owners.architect, architect: id } }]) {
    expect(await source.prepareTask({ ...task, ...patch })).toBe(false);
  }
  expect(await open().restoreTask(task)).toBe(false);
  expect(await source.prepareTask(task)).toBe(true);
  expect(source.gate.original(task.owners.architect)?.role).toBe('architect');
  expect(source.gate.provesAbsent(id, 'absent')).toBe(true);
  expect(source.gate.provesAbsent(id, 'unknown')).toBe(false);
  source.close();
  expect(source.gate.current(id)).toBeUndefined();
});

it('实际预留建稿后推进任务，原双主自动跟随最新版本，同代冷启动只续接原会话', async () => {
  const { task, id, open, store, databasePath, handles } = fixture();
  const source = open();
  function manager(s: typeof source) {
    const m = openManagerOwnerGate(databasePath, store, { registeredTree: () => s.tree, workspaceAllowed: () => true }, s.gate, () => {});
    handles.push(m);
    return m;
  }
  expect(await source.prepareTask(task)).toBe(true);
  const m = manager(source);
  const grant = m.gate.authorize(task, 'analyst', 'ensure')!;
  expect(grant.action).toBe('create');
  await m.create(grant, async () => {});
  store.commit({ id: 'advance', fingerprint: 'advance', actor: { role: 'user' }, at: 2 }, task.revision,
    { type: 'fixture' }, { task: { ...task, revision: 2 }, notices: [] });
  const latest = store.get(task.id)!;
  expect(source.gate.original(id)?.revision).toBe(2);
  expect(source.gate.current(id)).toMatchObject({ revision: 2, generation: grant.generation });
  expect(m.gate.authorize(latest, 'analyst')?.action).toBe('resume');
  source.close();
  const next = open();
  expect(await next.restoreTask(task)).toBe(false);
  expect(await next.restoreTask(latest)).toBe(true);
  expect(next.gate.original(id)?.tree).not.toBe(grant.tree);
  expect(manager(next).gate.authorize(latest, 'analyst')?.action).toBe('resume');
});

it.each([['g2', 'local'], ['g1', 'other']])('重开换代或换账号不能改绑，旧连接也失权 %s %s', async (generation, account) => {
  const { task, id, open } = fixture();
  const source = open();
  expect(await source.prepareTask(task)).toBe(true);
  expect(await open(generation, account).restoreTask(task)).toBe(false);
  expect(source.gate.current(id)).toBe('revoked');
  expect(await open().prepareTask(task)).toBe(false);
});

it('同路径换物理目录后冷启动不能认领，拒绝用新树覆盖旧绑定', async () => {
  const { task, open } = fixture();
  const source = open();
  expect(await source.prepareTask(task)).toBe(true);
  source.close();
  rmdirSync(source.tree.path);
  mkdirSync(source.tree.path);
  const next = open();
  expect(await next.restoreTask(task)).toBe(false);
  expect(await next.prepareTask(task)).toBe(false);
});

it('暂缺证明不撤权，已证换代则双主永久失权', async () => {
  const { task, id, open } = fixture();
  const source = open();
  expect(await source.prepareTask(task)).toBe(true);
  source.options.current = () => undefined;
  expect(source.gate.current(id)).toBeUndefined();
  source.options.current = () => ({ isolated: true, accountId: 'local', generation: 'g2' });
  expect(source.gate.current(id)).toBe('revoked');
  expect(await open().restoreTask(task)).toBe(false);
});
