import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HubTask, Notice, Operation } from './contract.js';
import { HubDispatch } from './dispatch.js';
import type { OwnerPort } from './dispatch.js';
import { HubStore } from './store.js';

let directory: string;
let file: string;
let store: HubStore;
let task: HubTask;
function op(id: string): Operation {
  return { id, fingerprint: id, actor: { role: 'user' }, at: 1 };
}
function append(...notices: Notice[]) {
  task = store.commit(op(`change:${task.revision}`), task.revision, {}, {
    task: { ...task, revision: task.revision + 1 }, notices,
  });
}
function owner() {
  return {
    ensureOwner: vi.fn<OwnerPort['ensureOwner']>().mockResolvedValue(undefined),
    inspectLetter: vi.fn<OwnerPort['inspectLetter']>().mockResolvedValue('unknown'),
    deliverLetter: vi.fn<OwnerPort['deliverLetter']>().mockResolvedValue('accepted'),
  };
}
function reopen() {
  store.close();
  store = new HubStore(file);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-dispatch-'));
  file = join(directory, 'hub.sqlite');
  store = new HubStore(file);
  task = store.create(op('first'), 'workspace', '首信');
});
afterEach(() => {
  store.close();
  unlinkSync(file);
  rmdirSync(directory);
});

it('同一调用栈 stop 拦住尚未开始的 flush，关库后重复调用也无害', async () => {
  const port = owner();
  const dispatch = new HubDispatch(store, port);
  const read = vi.spyOn(store, 'unsettled');
  const flight = dispatch.flush();
  const stopped = dispatch.stop();
  expect(dispatch.stop()).toBe(stopped);
  await Promise.all([flight, stopped]);
  store.close();
  await dispatch.flush();
  await dispatch.stop();
  expect(read).not.toHaveBeenCalled();
  expect(port.ensureOwner).not.toHaveBeenCalled();
});

it.each(['ensure', 'inspect', 'accepted', 'unknown', 'cancelled'] as const)(
  '等待 %s 时 stop：不启动后信、不重试，等在途回执落盘', async stage => {
    append({ to: 'analyst', text: '后信' });
    const [first] = store.unsettled();
    if (stage === 'inspect') store.mark(first.id, 'pending', 'unknown');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const wait = () => { started(); return gate; };
    const port = owner();
    if (stage === 'ensure') port.ensureOwner.mockImplementationOnce(wait);
    else if (stage === 'inspect') port.inspectLetter.mockImplementationOnce(async () => {
      await wait();
      return 'absent' as const;
    });
    else port.deliverLetter.mockImplementationOnce(async () => { await wait(); return stage; });
    const dispatch = new HubDispatch(store, port);
    const flight = dispatch.flush();
    await entered;
    const again = dispatch.flush();
    const stopped = dispatch.stop();
    expect(dispatch.stop()).toBe(stopped);
    let done = false;
    const closing = stopped.then(() => { done = true; });
    await dispatch.flush();
    expect(done).toBe(false);
    release();
    await closing;
    reopen();
    await Promise.all([flight, again]);
    const expected = stage === 'ensure' ? 'pending' : stage === 'inspect' ? 'unknown' : stage;
    expect(store.letters(task.id).map(letter => letter.state)).toEqual([expected, 'pending']);
    expect(port.ensureOwner).toHaveBeenCalledTimes(stage === 'inspect' ? 0 : 1);
    expect(port.inspectLetter).toHaveBeenCalledTimes(stage === 'inspect' ? 1 : 0);
    expect(port.deliverLetter).toHaveBeenCalledTimes(stage === 'ensure' || stage === 'inspect' ? 0 : 1);
  },
);

it('受理后回执落库前断电：重开按原号对账，不重投、不代业务结信', async () => {
  const port = owner();
  const [first] = store.unsettled();
  let persisted: string | undefined;
  port.deliverLetter.mockImplementationOnce(async () => {
    persisted = store.unsettled()[0].state;
    throw new Error('回执丢失');
  });
  await new HubDispatch(store, port).flush();
  expect(persisted).toBe('unknown');
  reopen();
  port.inspectLetter.mockResolvedValue('accepted');
  await new HubDispatch(store, port).flush();
  append(); // 只有任务变更，没有新信。
  reopen();
  await new HubDispatch(store, port).flush();
  expect(port.inspectLetter.mock.calls).toEqual([[first.sessionId, first.id]]);
  expect(port.ensureOwner).toHaveBeenCalledTimes(1);
  expect(port.deliverLetter.mock.calls).toEqual([[{ ...first, state: 'unknown' }]]);
  expect(store.unsettled()).toEqual([{ ...first, state: 'accepted' }]);
  expect(store.get(task.id)).toEqual(task);
});

it('占位后发送前断电：查证异常或未知都不发，仅 absent 原号重试', async () => {
  const [first] = store.unsettled();
  store.mark(first.id, 'pending', 'unknown');
  reopen();
  const port = owner();
  port.inspectLetter.mockRejectedValueOnce(new Error('断线'))
    .mockResolvedValueOnce('unknown').mockResolvedValueOnce('absent');
  const dispatch = new HubDispatch(store, port);
  await dispatch.flush();
  await dispatch.flush();
  expect(port.ensureOwner).not.toHaveBeenCalled();
  expect(port.deliverLetter).not.toHaveBeenCalled();
  await dispatch.flush();
  expect(port.inspectLetter).toHaveBeenCalledTimes(3);
  expect(port.deliverLetter.mock.calls).toEqual([[{ ...first, state: 'unknown' }]]);
  expect(store.unsettled()[0].state).toBe('accepted');
});

it('并发通知共享在途投递，接住等待期间新写的信，同一会话不越序', async () => {
  const port = owner();
  const dispatch = new HubDispatch(store, port);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const sending = new Promise<void>(resolve => { started = resolve; });
  port.deliverLetter.mockImplementationOnce(async () => {
    started();
    await gate;
    return 'accepted' as const;
  });
  const first = dispatch.flush();
  await sending;
  append({ to: 'analyst', text: '补充' });
  const second = new HubDispatch(store, port).flush();
  expect(second).toBe(first);
  expect(port.deliverLetter).toHaveBeenCalledTimes(1);
  release();
  await Promise.all([first, second]);
  expect(port.inspectLetter).not.toHaveBeenCalled();
  expect(port.deliverLetter.mock.calls.map(([letter]) => letter.text)).toEqual(['首信', '补充']);
});

it('负责人不可用、投递不明只阻塞该会话，另一负责人照常受理', async () => {
  append({ to: 'analyst', text: '补充' }, { to: 'architect', text: '交接' });
  const port = owner();
  port.ensureOwner.mockRejectedValueOnce(new Error('拒绝绑定'));
  const dispatch = new HubDispatch(store, port);
  const states = () => store.letters(task.id).map(letter => letter.state);
  await dispatch.flush();
  expect(states()).toEqual(['pending', 'pending', 'accepted']);
  expect(port.ensureOwner).toHaveBeenCalledWith(task, 'architect');
  port.deliverLetter.mockResolvedValueOnce('unknown');
  await dispatch.flush();
  await dispatch.flush();
  expect(states()).toEqual(['unknown', 'pending', 'accepted']);
  port.inspectLetter.mockResolvedValue('accepted');
  await dispatch.flush();
  expect(states()).toEqual(['accepted', 'accepted', 'accepted']);
  expect(port.deliverLetter.mock.calls.map(([letter]) => letter.text)).toEqual(['交接', '首信', '补充']);
});

it.each(['abandoned', 'merging', 'merged'] as const)('准备会话期间进入 %s，重开也不再开工', async phase => {
  const port = owner();
  port.ensureOwner.mockImplementationOnce(async () => {
    task = store.commit(op('stop'), task.revision, {}, {
      task: { ...task, phase, revision: task.revision + 1 }, notices: [],
    });
  });
  await new HubDispatch(store, port).flush();
  reopen();
  await new HubDispatch(store, port).flush();
  expect(port.ensureOwner).toHaveBeenCalledTimes(1);
  expect(port.deliverLetter).not.toHaveBeenCalled();
  expect(store.letters(task.id)[0].state).toBe('cancelled');
});

it('准备期间换版并通知：仅换版会话重新核权，另一会话的未知回执不立即重查', async () => {
  append({ to: 'architect', text: '待核对' });
  const [, other] = store.unsettled();
  store.mark(other.id, 'pending', 'unknown');
  const port = owner();
  const dispatch = new HubDispatch(store, port);
  const before = task.revision;
  let wake: Promise<void> | undefined;
  port.ensureOwner.mockImplementationOnce(async () => {
    append({ to: 'analyst', text: '补充' });
    wake = dispatch.flush();
  });
  const flight = dispatch.flush();
  await flight;
  expect(wake).toBe(flight);
  expect(port.ensureOwner.mock.calls.map(([snapshot]) => snapshot.revision)).toEqual([
    before, task.revision, task.revision,
  ]);
  expect(port.deliverLetter.mock.calls.map(([letter]) => letter.text)).toEqual(['首信', '补充']);
  expect(port.inspectLetter.mock.calls).toEqual([[other.sessionId, other.id]]);
  expect(store.letters(task.id).map(letter => letter.state)).toEqual(['accepted', 'unknown', 'accepted']);
});

it('准备期间任务换版，不沿用旧授权投递，也不把换版当撤信', async () => {
  const port = owner();
  port.ensureOwner.mockImplementationOnce(async () => { append(); });
  await new HubDispatch(store, port).flush();
  expect(port.deliverLetter).not.toHaveBeenCalled();
  expect(store.letters(task.id)[0].state).toBe('pending');
});

it('准备会话时信已撤回，发送 CAS 失败不投递', async () => {
  const [first] = store.unsettled();
  const port = owner();
  port.ensureOwner.mockImplementationOnce(async () => { store.mark(first.id, 'pending', 'cancelled'); });
  await new HubDispatch(store, port).flush();
  expect(port.deliverLetter).not.toHaveBeenCalled();
  expect(store.letters(task.id)[0].state).toBe('cancelled');
});

it.each(['inspect', 'deliver'])('%s 权威取消后重开不复活，不关闭负责人', async source => {
  const [first] = store.unsettled();
  const port = owner();
  if (source === 'inspect') store.mark(first.id, 'pending', 'unknown');
  port.inspectLetter.mockResolvedValue('cancelled');
  port.deliverLetter.mockResolvedValue('cancelled');
  await new HubDispatch(store, port).flush();
  reopen();
  await new HubDispatch(store, port).flush();
  expect(store.letters(task.id)[0].state).toBe('cancelled');
  expect(port.inspectLetter).toHaveBeenCalledTimes(source === 'inspect' ? 1 : 0);
  expect(port.deliverLetter).toHaveBeenCalledTimes(source === 'deliver' ? 1 : 0);
  expect(store.bySession(first.sessionId)).toEqual(task);
});
