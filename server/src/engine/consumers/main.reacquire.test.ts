import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { EngineMessage, EngineQueueItem } from '@cosyee/shared';
import { fixture } from '../runtime/fake-adapter.js';
import { seedBlockedHead } from '../testing/blockedHead.js';
import { Store } from '../runtime/store.js';
import { MainSessions } from './main.js';
import { Recovery } from './recovery.js';
import { StopStore } from './stops.js';

const file = () => join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });
const item: EngineQueueItem = {
  messageId: 'old-a', at: 1, mode: 'queue', source: 'user',
  content: [{ type: 'text', text: '留在原账号' }, { type: 'file', path: '/work/a.txt' }],
};

function host(database: string, pendingExits?: Promise<void>[]) {
  const notices: string[] = [];
  const f = fixture(true, { database, onEvent(_, event) {
    if (event.kind === 'notice') notices.push(event.data.message);
  } });
  const { registry } = f;
  const { store } = registry;
  const stops = new StopStore(store);
  const mains = new MainSessions(registry, undefined, stops);
  const a = { type: f.type, machine: registry.machine, accountId: 'a' };
  const b = { ...a, accountId: 'b' };
  const removed: string[] = [];
  const off = registry.watch(change => {
    if (change.kind === 'session.removed') removed.push(change.sessionId);
  });

  // 在实际 prompt 边界记账号，不从界面或当前库记录推断消息的去向。
  const prompts: { account: string; model?: string; native?: unknown }[] = [];
  const restore: (() => void)[] = [];
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    restore.push(() => { driver.start = start; });
    driver.start = async (spec, emit) => {
      let exited!: () => void;
      const exit = pendingExits && new Promise<void>(resolve => { exited = resolve; });
      const live = await start(spec, exit ? event => {
        try { emit(event); } finally { if (event.kind === 'exit') exited(); }
      } : emit);
      if (exit) pendingExits!.push(exit);
      const prompt = live.prompt;
      live.prompt = async request => {
        prompts.push({ account: spec.account.accountId, model: spec.model, native: spec.native });
        await prompt(request);
      };
      return live;
    };
    return driver;
  };

  let blocked: string;
  function seed(queued: EngineQueueItem = item, conflict = false) {
    store.save({ sessionId: 's', kind: 'chat', account: a, cwd: f.cwd, model: 'one',
      revision: 0, createdAt: 1, lastActiveAt: 1 });
    store.enqueue('s', structuredClone(queued));
    if (conflict) blocked = seedBlockedHead(store, 's');
  }

  const exits: (() => void)[] = [];
  let released = false;
  function releaseExit() {
    released = true;
    for (const forward of exits.splice(0)) forward();
  }

  async function conflict() {
    const old = await registry.session('s');
    const { driver } = await registry.placement.driver(a);
    const start = driver.start;
    const peer = new Store(database);
    try {
      const row = peer.get('s')!;
      driver.start = async (spec, emit) => {
        if (spec.sessionId !== 's') return start(spec, emit);
        const live = await start(spec, event => {
          if (!released && event.kind === 'exit') exits.push(() => emit(event));
          else emit(event);
        });
        peer.save({ ...row, account: b, model: 'two', native: { kind: 'fake', id: 'native-b' } });
        return live;
      };
      expect(await registry.mailbox.resolve('s', blocked, 'confirm')).toEqual({ ok: true });
      await old.resumeInterrupted(store.inflightTurnId('s')!, '续接', () => true);
      await old.close();
      expect(exits.length).toBeGreaterThan(0);
      expect(peer.get('s')).toMatchObject({ account: b, model: 'two', native: { id: 'native-b' } });
      expect(peer.pending('s')).toEqual([item]);
      expect(f.requests).toEqual([]);
    } finally {
      driver.start = start;
      peer.close();
    }
  }

  async function dispose() {
    try {
      releaseExit();
      await mains.dispose();
    } finally {
      off();
      for (const undo of restore) undo();
      f.adapter.createDriver = create;
      try { await f.dispose(); } finally { f.release('hold-b'); }
    }
  }
  return { f, registry, store, stops, mains, a, b, notices, removed, prompts, seed, conflict, releaseExit, dispose };
}

async function withHost(database: string, run: (h: ReturnType<typeof host>) => Promise<void>) {
  const h = host(database);
  try { await run(h); } finally { await h.dispose(); }
}

it('关闭已返回但退出未到时保留占用和只读旧句柄，真实退出后才能重开', async () => {
  await withHost(file(), async h => {
    h.seed(item, true);
    const old = await h.registry.session('s');
    const holders = () => h.registry.gate.holders(h.a).filter(holder => holder.sessionId === 's');
    await h.conflict();
    expect(holders()).toHaveLength(1);
    expect(await h.registry.session('s')).toBe(old);
    expect((await old.info()).account).toEqual(h.a);
    expect(old.state().queue[0]!.content).toEqual(item.content);
    expect(h.notices).toContainEqual(expect.stringMatching(/退出.*重新打开会话/));
    await expect(old.send(msg('early'))).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(holders()).toHaveLength(1);
    h.releaseExit();
    expect(holders()).toHaveLength(0);
    const fresh = await h.registry.session('s');
    expect(fresh).not.toBe(old);
    expect(await fresh.info()).toMatchObject({ account: h.b, model: 'two', cwd: h.f.cwd });
    await expect(old.send(msg('late'))).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(h.f.requests).toEqual([]);
    expect(h.store.get('s')!.account).toEqual(h.b);
  });
});

it('并发重开只建一个主会话和订阅，迟到的 observe、resume 和 updated 不能回挂旧绑定', async () => {
  await withHost(file(), async h => {
    h.seed(item, true);
    const { mains, registry } = h;
    const old = await registry.session('s');
    const info = await old.info();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const lookup = vi.spyOn(old, 'info').mockImplementation(async () => {
      await hold;
      return structuredClone(info);
    });
    const late = Promise.allSettled([mains.observe('s'), mains.resume('s')]);
    try {
      await nextTurn();
      expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(2);
      lookup.mockRestore();
      const before = await mains.resume('s');
      const detach = vi.spyOn(before, 'detach');
      await h.conflict();
      h.releaseExit();
      const [fresh, second] = await Promise.all([registry.session('s'), registry.session('s')]);
      expect(fresh).not.toBe(old);
      expect(second).toBe(fresh);
      const events = vi.spyOn(fresh, 'events');
      const [one, two] = await Promise.all([mains.resume('s'), mains.resume('s')]);
      expect(one).not.toBe(before);
      expect(two).toBe(one);
      expect(one.session).toBe(fresh);
      expect(await mains.observe('s')).toBe(one);
      release();
      for (const result of await late) {
        if (result.status === 'fulfilled') expect(result.value).toBe(one);
        else expect(result.reason).toMatchObject({ code: 'SESSION_CLOSED' });
      }
      mains.updated(info);
      await nextTurn();
      expect(mains.peek('s')).toBe(one);
      expect(one.binding.info).toMatchObject({ account: h.b, model: 'two', epoch: (await fresh.info()).epoch });
      expect(detach).toHaveBeenCalledOnce();
      expect(events).toHaveBeenCalledOnce();
    } finally {
      lookup.mockRestore();
      release();
      await late;
    }
  });
});

it('新账号只收新消息和自己的中断批次，原文附件跨冷开保留，回原账号才能主动重发一次', async () => {
  const database = file();
  await withHost(database, async h => {
    h.seed(item, true);
    await h.mains.resume('s');
    await h.conflict();
    h.releaseExit();
    const main = await h.mains.resume('s');
    const s = await h.registry.session('s');
    expect(main.session).toBe(s);
    expect(main.binding.info.account).toEqual(h.b);
    const copy = structuredClone(s.state().queue[0]!.content);
    expect(copy).toEqual(item.content);
    await s.registry.mailbox.wakeHead('s');
    await expect(s.sendNow(item.messageId)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.f.requests).toEqual([]);
    h.f.script([{ kind: 'gate', id: 'hold-b' }]);
    await main.send(msg('new-b'));
    expect(h.prompts).toEqual([{ account: 'b', model: 'two', native: { kind: 'fake', id: 'native-b' } }]);
    expect(h.f.requests).toMatchObject([{ messages: [msg('new-b')] }]);
    expect(await s.send(msg('queued-b'))).toEqual({ state: 'queued' });
  });

  await withHost(database, async h => {
    const { store, stops, mains, registry } = h;
    const scheduled: (() => Promise<void>)[] = [];
    const recovery = new Recovery({
      store, stops, markUnread: vi.fn(), canResume: () => true,
      async resume(id) { await mains.resume(id); return registry.session(id); },
      schedule(_id, _delay, run) { scheduled.push(run); return () => {}; },
    });
    try {
      recovery.start();
      expect(scheduled).toHaveLength(1);
      await scheduled[0]!();
      await nextTurn();
      expect(h.prompts.map(p => p.account)).toEqual(['b']);
      expect(h.f.requests).toMatchObject([{ messages: [{ source: 'system' }, msg('queued-b')] }]);
      const s = await registry.session('s');
      expect(s.state().queue).toMatchObject([{ messageId: item.messageId, content: item.content }]);
      await s.registry.mailbox.wakeHead('s');
      await expect(s.sendNow(item.messageId)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(h.f.requests).toHaveLength(1);
      await s.configure({ account: h.a, model: 'one' });
      await s.registry.mailbox.wakeHead('s');
      await nextTurn();
      expect(h.f.requests).toHaveLength(1);
      const resend = () => s.sendNow(item.messageId);
      const results = await Promise.allSettled([resend(), resend()]);
      expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
      await nextTurn();
      expect(h.prompts.map(p => p.account)).toEqual(['b', 'a']);
      expect(h.f.requests).toHaveLength(2);
      expect(h.f.requests[1]).toMatchObject({ messages: [{ messageId: item.messageId, content: item.content }] });
      expect(s.state().queue).toEqual([]);
      expect(store.pending('s')).toEqual([]);
    } finally { await recovery.dispose(); }
  });
});

it('重开只退旧订阅，不移除会话，不干扰同账号其他 ID 或同 ID 的远端包装', async () => {
  const cleanup: (() => void | Promise<void>)[] = [];
  const errors: unknown[] = [];
  function isolatedHost() {
    const pendingExits: Promise<void>[] = [];
    const owner = host(file(), pendingExits);
    cleanup.push(async () => {
      owner.releaseExit();
      await Promise.all(pendingExits);
      await owner.dispose();
    });
    return owner;
  }
  try {
    const h = isolatedHost();
    const peer = isolatedHost();
    h.seed(item, true);
    const peerItem: EngineQueueItem = {
      messageId: 'peer-cold', at: 1, mode: 'queue', source: 'user',
      content: [{ type: 'text', text: '仅远端冷队列' }],
    };
    peer.seed(peerItem);
    const { registry, mains } = h;
    const old = await mains.resume('s');
    const other = await (await registry.get(h.f.type)).open({ sessionId: 'other', cwd: h.f.cwd });
    cleanup.push(() => other.close());
    const sibling = await mains.resume('other');
    const remote = await peer.registry.session('s');
    cleanup.push(() => remote.close());
    const close = vi.spyOn(remote, 'close');
    cleanup.push(() => { close.mockRestore(); });
    const local = registry.session.bind(registry);
    const wrappers: (typeof remote)[] = [];
    const lookup = vi.spyOn(registry, 'session').mockImplementation(async (id, machine) => {
      if (machine !== 'remote') return local(id, machine);
      const wrapper = new Proxy(remote, { get(target, key) {
        if (key === 'machine') return machine;
        if (key === 'info') return async () => {
          const info = await target.info();
          return { ...info, account: { ...info.account, machine } };
        };
        // 写入时 registry 按原实例校验身份，代理只改远端标识。
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      wrappers.push(wrapper);
      return wrapper;
    });
    cleanup.push(() => mains.release('other'));
    cleanup.push(() => mains.release('s', 'remote'));
    cleanup.push(() => { lookup.mockRestore(); });
    const observe = () => mains.observe('s', 'remote');
    const [away, same] = await Promise.all([observe(), observe()]);
    expect(wrappers).toHaveLength(2);
    expect(wrappers[0]).not.toBe(wrappers[1]);
    expect(same).toBe(away);
    const detach = vi.spyOn(old, 'detach');
    const remoteDetach = vi.spyOn(away, 'detach');
    const siblingDetach = vi.spyOn(sibling, 'detach');
    await h.conflict();
    h.releaseExit();
    const fresh = await mains.observe('s');
    expect(fresh).not.toBe(old);
    expect(fresh.binding.info.account).toEqual(h.b);
    expect(mains.peek('s')).toBe(fresh);
    expect(mains.peek('s', 'remote')).toBe(away);
    expect(await registry.session('other')).toBe(other);
    expect(mains.peek('other')).toBe(sibling);
    await sibling.send(msg('sibling'));
    expect(peer.f.requests).toHaveLength(0);
    await away.send(msg('away'));
    // 排在冷队首后面只等受理，驱动启动可能跨多个事件循环。等队列清空再核对全部请求。
    await vi.waitFor(() => expect(remote.state().queue).toEqual([]));
    expect(h.f.requests).toMatchObject([{ messages: [msg('sibling')] }]);
    expect(peer.f.requests).toHaveLength(2);
    expect(peer.f.requests[0]!.messages).toHaveLength(1);
    expect(peer.f.requests[0]!.messages[0]).toMatchObject({ messageId: peerItem.messageId, content: peerItem.content });
    expect(peer.f.requests[1]!.messages).toHaveLength(1);
    expect(peer.f.requests[1]!.messages[0]).toMatchObject(msg('away'));
    expect(h.removed).toEqual([]);
    expect(detach).toHaveBeenCalledOnce();
    expect(remoteDetach).not.toHaveBeenCalled();
    expect(siblingDetach).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  } catch (error) {
    errors.push(error);
  } finally {
    for (const dispose of cleanup.reverse()) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, '重开测试和资源释放期间出现多个错误');
});

it('旧未标记队列正常恢复，原实例经 configure 换号后仍能在新账号续发', async () => {
  await withHost(file(), async h => {
    h.seed();
    const main = await h.mains.resume('s');
    const s = await h.registry.session('s');
    await s.sendNow(item.messageId);
    await nextTurn();
    expect(h.f.requests).toMatchObject([{ messages: [{ messageId: item.messageId, content: item.content }] }]);
    expect(h.store.pending('s')).toEqual([]);
    await s.configure({ account: h.b, model: 'two' });
    expect(await h.registry.session('s')).toBe(s);
    expect(await h.mains.resume('s')).toBe(main);
    expect(main.binding.info.account).toEqual(h.b);
    await main.send(msg('continue-b'));
    await nextTurn();
    expect(h.prompts.map(p => p.account)).toEqual(['a', 'b']);
    expect(h.f.requests).toHaveLength(2);
    expect(h.f.requests[1]).toMatchObject({ messages: [msg('continue-b')] });
  });
});
