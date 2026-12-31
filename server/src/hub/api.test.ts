import { describe, expect, it, vi } from 'vitest';
import { HubApi } from './api';
import { HubError, type Actor, type Change, type Command, type HubTask, type Operation, type TaskStore } from './contract';

function task(id: number): HubTask {
  return {
    id, revision: 1, workspaceId: 'local', original: '原文', phase: 'analysis', updatedAt: 1,
    owners: { analyst: `a:${id}`, architect: `b:${id}` }, requirement: 0, contract: 0, submission: 0,
    intentKey: `${id}:intent:1`, deliveryKey: `delivery-${id}`,
    decisions: [{ key: `q-${id}`, kind: 'cost', question: '增加费用？', options: [] }],
  };
}

function setup() {
  const tasks = [task(1), task(2)];
  const receipts = new Map<string, { fingerprint: string; result: HubTask }>();
  const save = (op: Operation, result: HubTask) => {
    tasks[result.id - 1] = result;
    receipts.set(op.id, { fingerprint: op.fingerprint, result });
    return result;
  };
  const store = {
    get: (id: number) => tasks[id - 1],
    bySession: (id: string) => tasks.find(t => Object.values(t.owners).includes(id)),
    snapshot: vi.fn(() => ({ revision: receipts.size, tasks, entries: [] })),
    replay(id: string, fp: string) {
      const prior = receipts.get(id);
      if (prior && prior.fingerprint !== fp) throw new HubError(409, 'private');
      return prior?.result;
    },
    create: vi.fn((op: Operation, workspaceId: string, original: string) => save(op, { ...task(tasks.length + 1), workspaceId, original })),
    commit: vi.fn((op: Operation, expected: number, _event: unknown, change: Change) => {
      if (tasks[change.task.id - 1].revision !== expected) throw new HubError(409, 'private');
      return save(op, change.task);
    }),
    history: () => [], letters: () => [], unsettled: () => [], mark: () => false, close: () => {},
  } satisfies TaskStore;
  const transition = vi.fn((t: HubTask, _actor: Actor, _command: Command, now: number): Change => ({
    task: { ...t, revision: t.revision + 1, updatedAt: now, intentKey: undefined, deliveryKey: undefined }, notices: [],
  }));
  const readSnapshot = vi.fn(() => ({ revision: receipts.size, items: [], flow: [], workspaces: [], secret: 'private' }));
  const notify = vi.fn(() => { throw new Error('private'); });
  const deps = { store, transition, readSnapshot, now: () => 10 + receipts.size, notify, workspaceAllowed: (id: string): boolean => id === 'local' };
  const api = new HubApi(deps);
  const send = (target: unknown, text = ' 请求 ', clientId = 'c') => api.handle('POST', '/api/hub/send', { clientId, text, target });
  const action = (action: unknown, clientId = 'c') => api.handle('POST', '/api/hub/action', { clientId, action });
  return { api, deps, send, action, tasks, store, notify, transition, readSnapshot };
}

const create = { kind: 'new', workspaceId: 'local' };
const reply = { kind: 'task', itemId: 2 };
const expand = { type: 'expand', reason: '扩大范围' } as const;

describe('本机管家入口', () => {
  it('合并器停用后仍可原号重放已受理批准，但不同内容冲突，新批准不写入', () => {
    const { action, deps, store, notify, transition } = setup();
    const approval = { type: 'deliver', key: 'delivery-1', op: 'merge' };
    expect(action(approval, 'approved').status).toBe(200);
    const offline = new HubApi({ ...deps, mergeAvailable: false });
    const post = (clientId: string, key: string) => offline.handle('POST', '/api/hub/action', {
      clientId, action: { ...approval, key },
    });
    expect(post('approved', approval.key)).toMatchObject({ status: 200, body: { revision: 1 } });
    expect(post('approved', 'delivery-2').status).toBe(409);
    expect(post('new', 'delivery-2').status).toBe(503);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(store.commit).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('只返回展示快照；通知报错不撤销建单，刷新重试不再通知', () => {
    const { api, send, store, notify } = setup();
    const empty = { revision: 0, items: [], flow: [], workspaces: [] };
    expect(api.handle('GET', '/api/hub', undefined)).toEqual({ status: 200, body: empty });
    expect(send(create)).toEqual({ status: 200, body: { ...empty, revision: 1 } });
    expect(store.create).toHaveBeenCalledWith(expect.objectContaining({ actor: { role: 'user' }, at: 10 }), 'local', ' 请求 ');
    expect(store.create.mock.invocationCallOrder[0]).toBeLessThan(notify.mock.invocationCallOrder[0]);
    expect(send({ workspaceId: 'local', kind: 'new' }).status).toBe(200);
    expect(send(create, '请求').status).toBe(409);
    expect(send(reply).status).toBe(409);
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('提交后读快照失败，原号重试只读新快照；同文换任务冲突', () => {
    const { readSnapshot, send, store, transition } = setup();
    readSnapshot.mockImplementationOnce(() => { throw new Error('private'); });
    const failed = send(reply);
    expect(failed.status).toBe(503);
    expect(JSON.stringify(failed.body)).not.toContain('private');
    expect(send(reply).status).toBe(200);
    expect(send({ ...reply, itemId: 1 }).status).toBe(409);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(store.commit).toHaveBeenCalledWith(expect.anything(), 1, { type: 'supplement', text: ' 请求 ' }, expect.objectContaining({ task: expect.objectContaining({ id: 2 }) }));
  });

  it('auto 原文和稳定操作号交给前台登记，入口只读最新快照，不写任务或通知', () => {
    const { deps, store, notify, readSnapshot } = setup();
    const replay = vi.spyOn(store, 'replay');
    let fingerprint: string | undefined;
    const routeAuto = vi.fn((op: Operation, _text: string) => {
      fingerprint ??= op.fingerprint;
      if (op.fingerprint !== fingerprint) throw new HubError(409, 'private');
    });
    const api = new HubApi({ ...deps, routeAuto });
    const sendAuto = (text: string) => api.handle('POST', '/api/hub/send', { clientId: 'c', text, target: { kind: 'auto' } });
    readSnapshot.mockReturnValueOnce({ revision: 7, items: [], flow: [], workspaces: [], secret: 'private' });
    expect(sendAuto(' 问题 ')).toEqual({ status: 200, body: { revision: 7, items: [], flow: [], workspaces: [] } });
    expect(routeAuto.mock.invocationCallOrder[0]).toBeLessThan(readSnapshot.mock.invocationCallOrder[0]);
    expect(sendAuto(' 问题 ').status).toBe(200);
    expect(sendAuto('问题').status).toBe(409);
    const [[first, original], [again], [changed]] = routeAuto.mock.calls;
    expect(original).toBe(' 问题 ');
    expect(first.actor).toEqual({ role: 'user' });
    expect(again).toEqual(first);
    expect(changed.id).toBe(first.id);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
    expect(replay).not.toHaveBeenCalled();
    expect(store.create).not.toHaveBeenCalled();
    expect(store.commit).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('只有宿主第六参数可关联来信，重放不能更换或移除关联', () => {
    const { api, action, send, store, notify } = setup();
    const link = { handledLetterId: 'letter-1' };
    const intent = { type: 'intent', key: '2:intent:1', op: 'confirm' };
    expect(api.handle('POST', '/api/hub/send', { clientId: 'c', target: create, text: 'x', ...link }).status).toBe(400);
    expect(api.handle('POST', '/api/hub/action', { clientId: 'c', action: intent, ...link }).status).toBe(400);
    expect(send({ kind: 'auto', ...link }).status).toBe(400);
    expect(action({ ...intent, ...link }).status).toBe(400);
    const forged = { ...expand, ...link };
    expect(() => api.submit('b:1', 'c', 1, 1, forged)).toThrow(expect.objectContaining({ status: 400 }));
    const submit = (id?: string) => api.submit('b:1', 'c', 1, 1, expand, id);
    expect(() => submit(' ')).toThrow(expect.objectContaining({ status: 400 }));
    const first = submit('letter-1');
    expect(store.commit).toHaveBeenCalledWith(expect.objectContaining(link), 1, expand, expect.anything());
    expect(submit('letter-1')).toEqual(first);
    expect(() => submit('letter-2')).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => submit()).toThrow(expect.objectContaining({ status: 409 }));
    expect(store.commit).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('自动分流不可用、路径、越权、旧协议和无效目标均不写', () => {
    const { api, send, action, store, notify } = setup();
    expect(send({ kind: 'auto' }).status).toBe(503);
    expect(send({ ...create, workspaceId: 'other' }).status).toBe(403);
    for (const target of [null, {}, [], { ...create, workspaceId: '../local' }, { ...create, path: 'local' },
      { ...reply, revision: 1 }, { ...reply, itemId: 0 }, { ...reply, itemId: 2 ** 53 }, { ...reply, itemId: '2' }]) {
      expect(send(target).status).toBe(400);
    }
    for (const extra of [{ sessionId: 'a:1' }, { actor: { role: 'user' } }, { revision: 1 }, { clientId: '' }]) {
      expect(api.handle('POST', '/api/hub/send', { clientId: 'c', text: 'x', target: create, ...extra }).status).toBe(400);
    }
    expect(send(create, '  ').status).toBe(400);
    expect(api.handle('POST', '/api/hub/submit', expand).status).toBe(400);
    expect(api.handle('POST', '/api/hub/reply', reply).status).toBe(400);
    expect(action({ type: 'workspace', id: 'local', patch: {} }).status).toBe(403);
    expect(action({ type: 'deliver', key: 'delivery-2', op: 'merge-push' }).status).toBe(403);
    expect(action({ type: 'intent', key: '2:intent:1' }).status).toBe(400);
    expect(action({ type: 'intent', key: '2:intent:1', op: 'confirm', itemId: 1 }).status).toBe(400);
    expect(store.create).not.toHaveBeenCalled();
    expect(store.commit).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    [{ type: 'intent', key: '2:intent:1', op: 'confirm' }, { type: 'intent', key: '2:intent:1' }],
    [{ type: 'intent', key: '2:intent:1', op: 'correct', text: '改' }, { type: 'intent', key: '2:intent:1', correction: '改' }],
    [{ type: 'decide', key: 'q-2', optionId: 'no' }, { type: 'decide', key: 'q-2', optionId: 'no' }],
    ...['merge', 'abandon', 'revise'].map(op => {
      const cmd = { type: 'deliver', key: 'delivery-2', op, ...(op === 'revise' ? { text: '改' } : {}) };
      return [cmd, cmd] as [typeof cmd, typeof cmd];
    }),
  ])('卡片按完整 key 关联，事件直接存命令：%j', (request, command) => {
    const { action, store, transition } = setup();
    expect(action(request).status).toBe(200);
    expect(action(request).status).toBe(200);
    expect(action({ ...request, key: 'other' }).status).toBe(409);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(transition).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }), { role: 'user' }, command, 10);
    expect(store.commit.mock.calls[0][2]).toEqual(command);
    if (request.type === 'intent') expect(store.snapshot).not.toHaveBeenCalled();
  });

  it('错版、错种、歧义卡拒绝；提交冲突不通知、不外泄', () => {
    const { tasks, action, send, store, notify } = setup();
    tasks[0].deliveryKey = 'delivery-2';
    for (const key of ['2:intent:1', 'delivery-2', 'delivery-2 ', '2:delivery:9']) {
      expect(action({ type: 'deliver', key, op: 'merge' }).status).toBe(409);
    }
    expect(store.commit).not.toHaveBeenCalled();
    store.commit.mockImplementationOnce(() => { throw new HubError(409, 'private'); });
    const result = send(reply);
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).not.toContain('private');
    expect(notify).not.toHaveBeenCalled();
  });

  it('撤权后宿主不能读旧回执；恢复后原号优先于版本检查且不再派发', () => {
    const { api, deps, store, notify, transition } = setup();
    const submit = () => api.submit('b:1', 'c', 1, 1, expand, 'letter-1');
    const saved = submit();
    const replay = vi.spyOn(store, 'replay');
    deps.workspaceAllowed = () => false;
    expect(() => submit()).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => api.submit('b:1', 'other', 1, saved.revision, expand)).toThrow(expect.objectContaining({ status: 403 }));
    expect(replay).not.toHaveBeenCalled();
    deps.workspaceAllowed = id => id === 'local';
    expect(submit()).toEqual(saved);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(store.commit).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('撤权后卡片和补充原号只回当前授权快照，新操作不写入', () => {
    const { deps, action, send, readSnapshot, store, notify, transition } = setup();
    const confirm = { type: 'intent', key: '1:intent:1', op: 'confirm' };
    expect(action(confirm, 'act').status).toBe(200);
    expect(send(reply, '旧补充', 'msg').status).toBe(200);
    deps.workspaceAllowed = () => false;
    const hidden = { revision: 8, items: [], flow: [], workspaces: [] };
    readSnapshot.mockReturnValue({ ...hidden, secret: 'private' });
    expect(action(confirm, 'act')).toEqual({ status: 200, body: hidden });
    expect(send(reply, '旧补充', 'msg')).toEqual({ status: 200, body: hidden });
    expect(action({ type: 'decide', key: 'q-1', optionId: 'no' }, 'new-act').status).toBe(403);
    expect(send(reply, '新补充', 'new-msg').status).toBe(403);
    expect(transition).toHaveBeenCalledTimes(2);
    expect(store.commit).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('权限回收后拒绝新操作；宿主命令不能夹带身份或版本', () => {
    const { api, send, action, tasks, transition } = setup();
    const forged = { ...expand, actor: { role: 'user' }, revision: 1 };
    expect(() => api.submit('b:2', 'x', 2, 1, forged)).toThrow(expect.objectContaining({ status: 400 }));
    tasks[1].workspaceId = 'revoked';
    expect(send(reply).status).toBe(403);
    expect(action({ type: 'intent', key: '2:intent:1', op: 'confirm' }).status).toBe(403);
    expect(() => api.submit('b:2', 'x', 2, 1, expand)).toThrow(expect.objectContaining({ status: 403 }));
    expect(transition).not.toHaveBeenCalled();
  });

  it('宿主按真实会话隔离操作号，重开后回放原结果，拒绝换命令、过期写和冒用', () => {
    const { api, deps, send, store, transition } = setup();
    expect(send(create).status).toBe(200);
    const first = api.submit('b:1', 'c', 1, 1, expand);
    api.submit('a:1', 'c', 1, 2, { type: 'accept', version: 1, pass: false, reason: '缺证' });
    expect(new HubApi(deps).submit('b:1', 'c', 1, 1, { reason: expand.reason, type: 'expand' })).toEqual(first);
    expect(() => api.submit('b:1', 'c', 1, 1, { ...expand, reason: '其他' })).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => api.submit('b:1', 'd', 1, 2, expand)).toThrow(expect.objectContaining({ status: 409 }));
    for (const id of ['unknown', 'b:2']) expect(() => api.submit(id, 'd', 1, 3, expand)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => api.submit('a:1', 'd', 1, 3, { type: 'deliver', op: 'merge', key: 'delivery-1' })).toThrow(expect.objectContaining({ status: 403 }));
    expect(store.commit.mock.calls.map(([op]) => op.actor)).toEqual([{ role: 'architect', sessionId: 'b:1' }, { role: 'analyst', sessionId: 'a:1' }]);
    expect(transition).toHaveBeenCalledTimes(2);
  });
});
