import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeDir } from '../paths.js';
import { assembleHub, assembleRuntimeHub, type HubHost, type HubRuntimeHost } from './assembly.js';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { FrontInbox } from './front.js';
import type { ManagerGate } from './managerOwner.js';
import { RunCollector } from './runCollector.js';
import { HubStore } from './store.js';
import type { TaskStore } from './contract.js';
import { createOwnerPort, type OwnerGrant } from './owner.js';
import type { HubSnapshot } from './view.js';

const question = { clientId: 'auto', text: '在哪里查看？', target: { kind: 'auto' } };
const create = { clientId: 'new', text: '修复列表显示错误', target: { kind: 'new', workspaceId: 'local' } };

function fixture(block: 'answer' | 'inspect' | 'ensureOwner' | 'deliver' | 'frontStop' | 'failedStop') {
  const temp = resolve(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-close-'));
  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let hub: ReturnType<typeof assembleHub>;
  let store: TaskStore;
  let allowed = true;
  const detach = vi.fn();
  const report = vi.fn();
  onTestFinished(async () => {
    release();
    await hub?.close();
    assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-close-'));
    rmSync(dir, { recursive: true, force: true });
    if (block === 'failedStop') expect(report.mock.calls).toEqual([['close']]);
    else expect(report).not.toHaveBeenCalled();
  });

  const sessions = new Set<string>();
  const submit = vi.fn(async (_grant: OwnerGrant, _id: string) => {
    if (block === 'deliver') { entered(); await barrier; }
  });
  const state = vi.fn(() => 'confirmed');
  const answer = vi.fn(async ({ id }: { id: string }) => {
    if (block === 'inspect') return 'accepted' as const;
    if (block === 'answer') { entered(); await barrier; }
    return { id, kind: 'answer' as const, text: '在设置中查看' };
  });
  const inspect = vi.fn(async ({ id }: { id: string }) => {
    if (block === 'inspect') { entered(); await barrier; }
    return { id, kind: 'answer' as const, text: '在设置中查看' };
  });
  const stopFront = vi.fn(async () => {
    entered();
    await barrier;
    if (block === 'failedStop') throw new Error('close failed');
  });
  const host: HubHost = {
    databasePath: join(dir, 'hub.sqlite'), report,
    authority: { grants: () => allowed ? [workspace] : [], inspect: p => p === workspace.path ? workspace : undefined,
      registered: () => undefined },
    gate: { authorize(task, role) {
      if (!allowed || task.workspaceId !== workspace.id) return;
      const sessionId = task.owners[role];
      return { taskId: task.id, revision: task.revision, workspaceId: workspace.id, sessionId, role,
        cwd: workspace.path, accountId: 'synthetic', engine: 'claude', placement: 'local',
        config: { model: 'test', effort: 'medium' }, action: sessions.has(sessionId) ? 'resume' : 'create' };
    } },
    front: { answer, inspect, ...(['frontStop', 'failedStop'].includes(block) ? { stop: stopFront } : {}) }, artifacts: { snapshot: () => undefined },
    verifiedLetter: () => null, attach: () => detach,
  };
  function open() {
    hub = assembleHub(host, {
      local: { list: () => ({ current: workspace.path, list: [{ path: workspace.path, name: '工程' }] }) },
      owners(db, gate) {
        store = db;
        const port = createOwnerPort(db, { ensure(grant) { sessions.add(grant.sessionId); }, submit, state }, gate);
        return { ...port, async ensureOwner(task, role) {
          await port.ensureOwner(task, role);
          if (block === 'ensureOwner') { entered(); await barrier; }
        } };
      },
    });
  }
  open();
  function send(body: unknown) {
    const result = hub.handle('POST', '/api/hub/send', body);
    expect(result.status).toBe(200);
    return result.body as HubSnapshot;
  }
  async function stop() {
    await waiting;
    const before = detach.mock.calls.length;
    const closed = vi.fn();
    const first = Promise.resolve(hub.close()).then(closed);
    const second = Promise.resolve(hub.close()).then(closed);
    expect(detach).toHaveBeenCalledTimes(before + 1);
    for (const body of [question, create]) {
      expect(hub.handle('POST', '/api/hub/send', { ...body, clientId: `late-${body.clientId}` }).status).toBe(503);
    }
    await setImmediate();
    expect(closed).not.toHaveBeenCalled();
    release();
    await Promise.all([first, second]);
    await hub.close();
    expect(detach).toHaveBeenCalledTimes(before + 1);
  }
  return { close: () => hub.close(), stopFront, send, stop, waiting, release, answer, inspect, submit, state, store: () => store,
    revoke() { allowed = false; }, recover: () => hub.recover(),
    async reopen() { await hub.close(); open(); },
  };
}

it.each(['answer', 'inspect'] as const)('关闭等待前台 %s 回执，重开不再请求原号', async block => {
  const f = fixture(block);
  f.send(question);
  let recovery: Promise<void> | undefined;
  if (block === 'inspect') {
    // 让首轮 accepted 落盘，不额外唤醒同一实例的查证轮次。
    await setImmediate();
    expect(f.answer).toHaveBeenCalledTimes(1);
    await f.reopen();
    recovery = f.recover();
  }
  await f.stop();
  await recovery;
  await f.reopen();
  const snapshot = f.send(question);
  expect(snapshot.items).toEqual([]);
  expect(snapshot.flow.filter(entry => entry.kind === 'front' && entry.text === '在设置中查看')).toHaveLength(1);
  await f.recover();
  expect(f.answer).toHaveBeenCalledTimes(1);
  expect(f.inspect).toHaveBeenCalledTimes(block === 'inspect' ? 1 : 0);
  if (block === 'inspect') expect(f.inspect.mock.calls[0][0].id).toBe(f.answer.mock.calls[0][0].id);
});

it.each(['ensureOwner', 'deliver'] as const)('关闭等待 %s，未发保留原信，已发落盘不重投', async block => {
  const f = fixture(block);
  const taskId = f.send(create).items[0].id;
  const [letter] = f.store().letters(taskId);
  await f.stop();
  expect(f.submit).toHaveBeenCalledTimes(block === 'deliver' ? 1 : 0);
  await f.reopen();
  expect(f.store().letters(taskId)).toMatchObject([{ id: letter.id, state: block === 'deliver' ? 'accepted' : 'pending' }]);
  await f.recover();
  expect(f.send(create).items).toHaveLength(1);
  await f.recover();
  expect(f.store().letters(taskId)).toMatchObject([{ id: letter.id, state: 'accepted' }]);
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.submit.mock.calls[0][1]).toBe(letter.id);
  expect(f.state).toHaveBeenCalledTimes(1);
  expect(f.answer).not.toHaveBeenCalled();
});

it('负责人准备期间撤权，即使不关机也不能沿用旧授权投递', async () => {
  const f = fixture('ensureOwner');
  const taskId = f.send(create).items[0].id;
  await f.waiting;
  f.revoke();
  f.release();
  await f.recover();
  await f.reopen();
  await f.recover();
  expect(f.store().letters(taskId)[0].state).not.toBe('accepted');
  expect(f.submit).not.toHaveBeenCalled();
});

it.each(['frontStop', 'failedStop'] as const)('无业务请求时仍等前台独立屏障 %s 落定再关库', async block => {
  const f = fixture(block);
  const first = f.close();
  expect(f.close()).toBe(first);
  await f.waiting;
  await setImmediate();
  expect(f.store().snapshot().tasks).toEqual([]);
  f.release();
  await first;
  expect(() => f.store().snapshot()).toThrow();
  expect(f.close()).toBe(first);
  expect(f.stopFront).toHaveBeenCalledOnce();
});

it.each(['rollback', 'close', 'timeout'])('负责人关闭报错或采集超时仍依次释放登记库、前台和任务库：%s', async mode => {
  const dir = mkdtempSync(join(resolve(tmpdir()), 'cosyee-hub-close-'));
  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  const report = vi.fn();
  const registry = vi.spyOn(LocalArtifactRegistry.prototype, 'close');
  const write = vi.spyOn(LocalArtifactRegistry.prototype, 'register');
  const inbox = vi.spyOn(FrontInbox.prototype, 'close');
  const store = vi.spyOn(HubStore.prototype, 'close');
  const run = vi.spyOn(RunCollector.prototype, 'collect');
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  run.mockImplementationOnce(async () => { await barrier; return Symbol(); });
  let hub: ReturnType<typeof assembleHub> | undefined;
  onTestFinished(async () => {
    release();
    await hub?.close();
    if (mode === 'timeout') vi.useRealTimers();
    for (const spy of [run, write, registry, inbox, store]) spy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });
  let collect!: Parameters<HubRuntimeHost['attachChannel']>[1];
  const open = () => assembleRuntimeHub({
    databasePath: join(dir, 'hub.sqlite'), report,
    authority: { grants: () => [workspace], inspect: () => workspace, registered: () => undefined },
    gate: { original: () => undefined, current: () => undefined, provesAbsent: () => false },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    runs: { current: () => undefined, consume: async () => undefined },
    proposals: { target: () => undefined, consume: async () => undefined },
    attachChannel(_, register) {
      if (mode === 'rollback') throw new Error('attach failed');
      collect = register;
      return () => {};
    },
  }, {
    local: { list: () => ({ current: workspace.path, list: [{ path: workspace.path, name: '工程' }] }) },
    owners(db, gate: ManagerGate) {
      const owner = gate.openManager!(() => {});
      const close = owner.close;
      if (mode !== 'timeout') owner.close = () => { close(); throw new Error('owner close'); };
      return createOwnerPort(db, { ensure() {}, submit: async () => {}, state: () => 'unknown' }, owner.gate);
    },
  });
  if (mode === 'rollback') expect(open).toThrow('attach failed');
  else {
    hub = open();
    const pending = expect(collect('run', 1, workspace.id, Symbol())).rejects.toThrow('工件采集未授权');
    await setImmediate();
    expect(run).toHaveBeenCalledOnce();
    if (mode === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = hub.close();
    await setImmediate();
    expect(registry).not.toHaveBeenCalled();
    if (mode === 'timeout') {
      // 端口在整个关闭期间不返回；截止前不能提前释放，截止后无需端口配合。
      await vi.advanceTimersByTimeAsync(4999);
      expect(registry).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(store).toHaveBeenCalledOnce();
      expect(hub.close()).toBe(closing);
      await closing;
      expect(report.mock.calls).toEqual([['close']]);
    }
    release();
    await Promise.all([pending, closing]);
    expect(write).not.toHaveBeenCalled();
  }
  expect(report.mock.calls).toEqual([['close']]);
  for (const spy of [registry, inbox, store]) expect(spy).toHaveBeenCalledOnce();
  expect(registry.mock.invocationCallOrder[0]).toBeLessThan(inbox.mock.invocationCallOrder[0]);
  expect(inbox.mock.invocationCallOrder[0]).toBeLessThan(store.mock.invocationCallOrder[0]);
});
