import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HubApi } from './api';
import { HubError } from './contract';
import { IntentRouter } from './intentRouter';
import { transition } from './rules';
import { HubStore } from './store';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const original = '  原文\n保留空白 ';
const fresh = { kind: 'new', workspaceId: 'a' } as const;
const supplement = { kind: 'task', itemId: 1 } as const;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hub-intent-'));
  const path = join(dir, 'hub.db');
  const scope = { workspaces: [{ workspaceId: 'a', generation: 'g1' }], taskIds: [1, 2] };
  const notify = vi.fn();
  function open() {
    const store = new HubStore(path);
    const api = new HubApi({ store, transition, workspaceAllowed: () => true, now: Date.now, notify,
      readSnapshot: () => ({ revision: 1, items: [], flow: [], workspaces: [] }) });
    const handle = vi.fn(api.handle.bind(api));
    const router = new IntentRouter(path, { store, api: { handle }, scope: () => scope });
    return { store, handle, router, close() { router.close(); store.close(); } };
  }
  let current = open();
  cleanup.push(() => { current.close(); rmSync(dir, { recursive: true }); });
  function reopen() { current.close(); current = open(); return current; }
  function send(clientId: string, target: unknown) {
    expect(current.handle('POST', '/api/hub/send', { clientId, target, text: 'seed' }).status).toBe(200);
  }
  return { ...current, notify, scope, reopen, send };
}

describe('受信任务意图分流', () => {
  it('信号不授权；独立回答不建单，澄清后只可显式选择当前授权候选', () => {
    const { router, handle, send } = setup();
    send('one', fresh);
    send('two', { kind: 'new', workspaceId: 'b' });
    send('three', fresh);
    handle.mockClear();
    expect(() => router.stage('bad', original, fresh as never)).toThrow(HubError);
    const answer = router.stage('q', original, 'answer');
    expect(answer.workspaces).toEqual([]);
    expect(() => router.select('q', answer.version, fresh)).toThrow(HubError);
    const card = router.stage('x', original, 'clarify');
    expect(card.tasks.map(t => t.itemId)).toEqual([1]);
    expect(() => router.confirm('x', card.version)).toThrow(HubError);
    for (const itemId of [2, 3]) expect(() => router.select('x', card.version, { kind: 'task', itemId })).toThrow(HubError);
    expect(() => router.select('x', card.version, { kind: 'new', workspaceId: 'b' })).toThrow(HubError);
    const review = router.select('x', card.version, supplement);
    router.select('x', review.version, fresh);
    expect(() => router.confirm('x', review.version)).toThrow(HubError);
    expect(() => router.stage('x', original.trim(), 'clarify')).toThrow(HubError);
    expect(handle).not.toHaveBeenCalled();
  });

  it('撤权和同 ID 重授在重开后均拒绝旧卡', () => {
    const { router, scope, reopen } = setup();
    const card = router.stage('x', original, 'new');
    const review = router.select('x', card.version, fresh);
    scope.workspaces.length = 0;
    expect(() => router.confirm('x', review.version)).toThrow(HubError);
    scope.workspaces.push({ workspaceId: 'a', generation: 'g2' });
    const next = reopen();
    expect(() => next.router.read('x')).toThrow(HubError);
    expect(() => next.router.confirm('x', review.version)).toThrow(HubError);
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('任务移出候选或复核前换版不追加', () => {
    const { router, scope, send, store } = setup();
    send('one', fresh);
    const card = router.stage('x', original, 'supplement');
    const review = router.select('x', card.version, supplement);
    scope.taskIds = [];
    expect(() => router.confirm('x', review.version)).toThrow(HubError);
    scope.taskIds = [1];
    send('other', supplement);
    expect(() => router.confirm('x', review.version)).toThrow(HubError);
    expect(store.history(1)).toHaveLength(2);
  });

  it.each([fresh, supplement])('提交后崩溃：原号查证，不重复 $kind 写入或通知', target => {
    const { router, handle, reopen, send, notify } = setup();
    if (target.kind === 'task') send('seed', fresh);
    notify.mockClear();
    const card = router.stage('x', original, target.kind === 'task' ? 'supplement' : 'new');
    const review = router.select('x', card.version, target);
    const real = handle.getMockImplementation()!;
    handle.mockImplementationOnce((...args) => { real(...args); throw Error('crash'); });
    expect(() => router.confirm('x', review.version)).toThrow('crash');
    expect(handle).toHaveBeenLastCalledWith('POST', '/api/hub/send', { text: original, clientId: 'x', target });
    const next = reopen();
    expect(next.router.read('x').state).toBe('sending');
    next.router.reconcileReceipts();
    expect(next.router.read('x').state).toBe('sent');
    expect(next.router.openCards()).toEqual([]);
    expect(next.router.confirm('x', review.version).state).toBe('sent');
    expect(next.router.confirm('x', review.version).state).toBe('sent');
    expect(next.handle).not.toHaveBeenCalled();
    expect(next.store.snapshot().tasks).toHaveLength(1);
    expect(next.store.get(1)?.revision).toBe(target.kind === 'task' ? 2 : 1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('不认领未经本卡复核的同号写入；已成功卡撤权后也不返回旧结果', () => {
    const { router, handle, scope, store } = setup();
    const first = router.stage('occupied', original, 'new');
    const review = router.select('occupied', first.version, fresh);
    expect(handle('POST', '/api/hub/send', { clientId: 'occupied', target: fresh, text: original }).status).toBe(200);
    expect(() => router.confirm('occupied', review.version)).toThrow(HubError);
    const card = router.stage('x', original, 'supplement');
    const selected = router.select('x', card.version, supplement);
    expect(router.confirm('x', selected.version).state).toBe('sent');
    scope.workspaces[0].generation = 'g2';
    expect(() => router.confirm('x', selected.version)).toThrow(HubError);
    expect(store.history(1)).toHaveLength(2);
  });

  it('写前崩溃冻结目标，重开同号续投', () => {
    const { router, handle, reopen } = setup();
    const card = router.stage('x', original, 'new');
    const review = router.select('x', card.version, fresh);
    handle.mockImplementationOnce(() => { throw Error('crash'); });
    expect(() => router.confirm('x', review.version)).toThrow('crash');
    const next = reopen();
    next.router.reconcileReceipts();
    expect(next.router.read('x').state).toBe('sending');
    expect(next.handle).not.toHaveBeenCalled();
    expect(() => next.router.select('x', review.version, fresh)).toThrow(HubError);
    expect(next.router.confirm('x', review.version).state).toBe('sent');
    expect(next.store.get(1)?.original).toBe(original);
  });
});
