import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { normalizeDir } from '../paths.js';
import { assembleHub, type HubHost } from './assembly.js';
import type { HubTask, Letter, Operation } from './contract.js';
import { HubDispatch, type OwnerPort, type PrepareTask } from './dispatch.js';
import { HubStore } from './store.js';

let dir: string, file: string, store: HubStore, task: HubTask, letter: Letter;
function op(id: string): Operation {
  return { id, fingerprint: id, actor: { role: 'user' }, at: 1 };
}
function owner() {
  return {
    ensureOwner: vi.fn<OwnerPort['ensureOwner']>().mockResolvedValue(undefined),
    inspectLetter: vi.fn<OwnerPort['inspectLetter']>().mockResolvedValue('unknown'),
    deliverLetter: vi.fn<OwnerPort['deliverLetter']>().mockResolvedValue('accepted'),
  };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cosyee-hub-prepare-'));
  file = join(dir, 'hub.sqlite');
  store = new HubStore(file);
  task = store.create(op('create'), 'local', '首信');
  [letter] = store.unsettled();
});
afterEach(() => {
  store.close();
  unlinkSync(file);
  rmdirSync(dir);
});

it('总装重开按原任务和双负责人再核；异常、未就绪和授权换代不建会话，受理后不按阶段重启', async () => {
  store.close();
  const space = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  const port = owner();
  const prepareTask = vi.fn<PrepareTask>().mockRejectedValueOnce(new Error('离线')).mockResolvedValueOnce(false)
    .mockImplementationOnce(async () => { space.identity = Symbol(); return true; }).mockResolvedValue(true);
  const host: HubHost = {
    databasePath: file, prepareTask, report: vi.fn(), gate: { authorize: () => undefined },
    authority: { grants: () => [space], inspect: p => p === space.path ? space : undefined, registered: () => undefined },
    front: { answer: vi.fn(), inspect: async () => 'unknown' }, artifacts: { snapshot: () => undefined },
    verifiedLetter: () => null, attach: () => () => {},
  };
  const open = () => assembleHub(host, {
    local: { list: () => ({ current: space.path, list: [{ path: space.path, name: '工程' }] }) },
    owners: () => port,
  });
  let hub = open();
  try {
    for (let i = 0; i < 3; i++) await hub.recover();
    expect(port.ensureOwner).not.toHaveBeenCalled();
    expect(port.deliverLetter).not.toHaveBeenCalled();
    await hub.close();
    hub = open();
    await hub.recover();
    await hub.recover();
    expect(prepareTask.mock.calls).toEqual([[task], [task], [task], [task]]);
    expect(port.inspectLetter).not.toHaveBeenCalled();
    expect(port.ensureOwner.mock.calls).toEqual([[task, 'analyst']]);
    expect(port.deliverLetter.mock.calls).toEqual([[{ ...letter, state: 'unknown' }]]);
    await hub.close();
    const restore = host.restoreTask = vi.fn<PrepareTask>().mockResolvedValue(false);
    hub = open();
    await Promise.all([hub.recover(), hub.recover()]);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(hub.handle('POST', '/api/hub/send', { clientId: 'addition', text: '补充',
      target: { kind: 'task', itemId: task.id } }).status).toBe(200);
    await hub.recover();
    expect(restore.mock.calls.some(([t]) => t.revision === 2)).toBe(true);
    expect(prepareTask).toHaveBeenCalledTimes(4);
    expect(port.deliverLetter).toHaveBeenCalledTimes(1);
  } finally { await hub.close(); }
});

it.each(['换版', '撤信', '放弃', '关闭'] as const)('准备期间%s，不沿用旧结果', async action => {
  const port = owner();
  let dispatch: HubDispatch;
  const prepare = vi.fn<PrepareTask>().mockImplementationOnce(async () => {
    if (action === '关闭') void dispatch.stop();
    else if (action === '撤信') store.mark(letter.id, 'pending', 'cancelled');
    else store.commit(op('change'), 1, {}, {
      task: { ...task, revision: 2, phase: action === '放弃' ? 'abandoned' : task.phase }, notices: [],
    });
    return true;
  }).mockResolvedValue(true);
  dispatch = new HubDispatch(store, port, prepare);
  await dispatch.flush();
  expect(port.ensureOwner).not.toHaveBeenCalled();
  expect(port.deliverLetter).not.toHaveBeenCalled();
  expect(store.letterById(letter.id)?.state).toBe(action === '撤信' || action === '放弃' ? 'cancelled' : 'pending');
  if (action === '换版') {
    await dispatch.flush();
    expect(prepare).toHaveBeenLastCalledWith(store.get(task.id));
    expect(port.deliverLetter).toHaveBeenCalledWith({ ...letter, state: 'unknown' });
  }
});

it('未知回执先查证；只有权威 absent 才按原号重新准备', async () => {
  store.mark(letter.id, 'pending', 'unknown');
  const port = owner();
  const prepare = vi.fn<PrepareTask>().mockResolvedValue(false);
  const dispatch = new HubDispatch(store, port, prepare);
  await dispatch.flush();
  expect(prepare).not.toHaveBeenCalled();
  port.inspectLetter.mockResolvedValue('absent');
  await dispatch.flush();
  expect(prepare).toHaveBeenCalledWith(task);
  expect(store.letterById(letter.id)).toEqual(letter);
  expect(port.ensureOwner).not.toHaveBeenCalled();
  expect(port.deliverLetter).not.toHaveBeenCalled();
});
