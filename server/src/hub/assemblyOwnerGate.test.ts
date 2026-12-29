import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeDir } from '../paths.js';
import { assembleHub, type HubHost } from './assembly.js';
import type { TaskStore } from './contract.js';
import { createOwnerPort, type OwnerGrant } from './owner.js';
import { createOwnerGate, type OwnerAuthority, type OwnerProof } from './ownerGate.js';
import type { HubSnapshot } from './view.js';
import { HubWorkspaces, type RegisteredTree, type WorkspaceAuthority } from './workspace.js';

it('总装透传创建用途；建成后中断续接原会话，未知回执只核原号，撤权后不查不发', async () => {
  const temp = resolve(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-owner-gate-'));
  let hub: ReturnType<typeof assembleHub>;
  let store: TaskStore;
  let port: ReturnType<typeof createOwnerPort>;
  const report = vi.fn();
  onTestFinished(async () => {
    await hub?.close();
    assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-owner-gate-'));
    rmSync(dir, { recursive: true, force: true });
    expect(report).not.toHaveBeenCalled();
  });

  const workspace = { id: 'local', path: normalizeDir(join(dir, 'project')), identity: Symbol() };
  const local = { list: () => ({ current: workspace.path, list: [{ path: workspace.path, name: '工程' }] }) };
  let tree: RegisteredTree | undefined;
  let allowed = true;
  const authority: WorkspaceAuthority = {
    grants: () => allowed ? [workspace] : [],
    inspect: path => path === workspace.path ? workspace : path === tree?.path ? tree : undefined,
    registered: id => tree?.taskId === id ? tree : undefined,
    isolatedFrom: (entry, roots) => entry === tree && roots.length === 1 && roots[0] === workspace.path,
  };
  let original: OwnerProof | undefined;
  let generation = Symbol();
  let reserved = false;
  let created = false;
  const reserve = vi.fn((proof: OwnerProof) => {
    if (reserved || proof !== original) return false;
    reserved = true;
    return true;
  });
  const execution: OwnerAuthority = {
    original: id => original?.sessionId === id ? original : undefined,
    current: id => original && original.sessionId === id ? { ...original, generation, isolated: true,
      state: created ? 'created' : 'unused', config: { model: 'test', effort: 'medium' } } : undefined,
    reserve,
  };
  const current = vi.spyOn(execution, 'current');
  const ensure = vi.fn((grant: OwnerGrant) => {
    if (grant.action === 'create') {
      if (!reserved || created) throw new Error('非法创建');
      created = true;
      // 宿主已持久登记成功，但首次 ensure 未能返回；真实派信应留在 pending。
      throw new Error('建成后中断');
    }
  });
  const submit = vi.fn(async (_grant: OwnerGrant, _id: string, _text: string) => {});
  const state = vi.fn((_sessionId: string, _id: string) => 'unknown');
  function open() {
    const host: HubHost = {
      databasePath: join(dir, 'hub.sqlite'), authority, report,
      gate: createOwnerGate({ bySession: id => store.bySession(id) }, new HubWorkspaces(local, authority), execution),
      front: { answer: async () => 'accepted', inspect: async () => 'unknown' },
      artifacts: { snapshot: () => undefined }, verifiedLetter: () => null, attach: () => () => {},
    };
    hub = assembleHub(host, { local, owners(db, gate) {
      store = db;
      port = createOwnerPort(db, { ensure, submit, state }, gate);
      return port;
    } });
    return hub;
  }

  const text = '修复列表显示错误';
  const response = open().handle('POST', '/api/hub/send', {
    clientId: 'new', text, target: { kind: 'new', workspaceId: workspace.id },
  });
  expect(response.status).toBe(200);
  const taskId = (response.body as HubSnapshot).items[0].id;
  const task = store!.get(taskId)!;
  const sessionId = task.owners.analyst;
  const [letter] = store!.letters(taskId);
  expect(letter).toMatchObject({ sessionId, to: 'analyst', state: 'pending', text });
  tree = { taskId, workspaceId: workspace.id, workspace: workspace.identity, identity: Symbol(),
    path: normalizeDir(join(dir, 'isolated')) };
  original = { kind: 'owner', authorizedMain: true, taskId, revision: task.revision, role: 'analyst', sessionId,
    workspaceId: workspace.id, tree: tree.identity, cwd: tree.path, generation, accountId: 'synthetic',
    placement: 'local', engine: 'claude' };
  const identity = { taskId, sessionId, role: 'analyst', generation, tree: tree.identity, cwd: tree.path };
  // send 已同步落库，派信在微任务启动；两次查询都在首次 ensure 之前进入真实端口。
  const queries = [port!.inspectLetter(sessionId, letter.id), port!.inspectLetter(sessionId, letter.id)];
  expect(current.mock.calls).toEqual([[sessionId], [sessionId]]);
  expect(reserve).not.toHaveBeenCalled();
  expect(state).not.toHaveBeenCalled();
  const first = hub!.recover();
  expect(await Promise.all(queries)).toEqual(['unknown', 'unknown']);
  await first;
  expect(reserve).toHaveBeenCalledWith(original);
  expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ ...identity, action: 'create' }));
  expect(store!.letters(taskId)).toMatchObject([{ id: letter.id, state: 'pending' }]);
  expect(submit).not.toHaveBeenCalled();

  await hub!.close();
  await open().recover();
  const resumed = expect.objectContaining({ ...identity, action: 'resume' });
  expect(ensure).toHaveBeenNthCalledWith(2, resumed);
  expect(submit).toHaveBeenCalledWith(resumed, letter.id, text);
  expect(store!.letters(taskId)).toMatchObject([{ id: letter.id, sessionId, state: 'unknown' }]);
  await hub!.close();
  state.mockReturnValue('confirmed');
  await open().recover();
  expect(state.mock.calls).toEqual([[sessionId, letter.id], [sessionId, letter.id]]);
  expect(store!.letters(taskId)).toMatchObject([{ id: letter.id, sessionId, state: 'accepted' }]);

  for (const revoke of [() => { generation = Symbol(); }, () => { generation = identity.generation; allowed = false; }]) {
    revoke();
    expect(await port!.inspectLetter(sessionId, letter.id)).toBe('unknown');
    expect(await port!.deliverLetter({ ...letter, state: 'unknown' })).toBe('unknown');
    await expect(port!.ensureOwner(task, 'analyst')).rejects.toMatchObject({ status: 503 });
  }
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(ensure).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(state).toHaveBeenCalledTimes(2);
});
