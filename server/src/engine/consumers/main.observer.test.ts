import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineSessionInfo, StopInfo } from '@cosyee/shared';
import { EngineFault, fault } from '../contract.js';
import { fixture } from '../runtime/fake-adapter.js';
import { memoryPair } from '../runtime/fake-link.js';
import { exposeRegistry } from '../runtime/index.js';
import { EngineSocketBridge } from './bridge.js';
import { MainSessions, type MainOptions } from './main.js';
import { StopStore } from './stops.js';

const waiting: StopInfo = { kind: 'transient', state: 'waiting', attempts: 2, reason: '中断', at: 1, retryAt: 2 };
const msg = { messageId: 'm', content: [{ type: 'text' as const, text: '继续' }] };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try { for (const fn of cleanups.splice(0).reverse()) await fn(); }
  finally { vi.restoreAllMocks(); }
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function machine(name = 'local') {
  const f = fixture(true, { machine: name, database: join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') });
  cleanups.push(f.dispose);
  return f;
}

function setup(options?: (info: EngineSessionInfo) => MainOptions) {
  const f = machine();
  const { registry } = f;
  const stops = new StopStore(registry.store);
  const events: EngineEvent[] = [], errors: unknown[] = [];
  const mains = new MainSessions(registry, info => ({
    onEvent: event => events.push(event), onError: error => errors.push(error), ...options?.(info),
  }), stops);
  cleanups.push(() => mains.dispose());
  const spec = { type: f.type, cwd: '/work', sessionId: 's', model: 'one' };
  const open = async (title?: string) => (await registry.get(f.type)).open({
    sessionId: 's', cwd: spec.cwd, model: spec.model, title,
  });
  return { f, registry, mains, stops, events, errors, spec, open };
}

function pause(f: ReturnType<typeof machine>) {
  const entered = latch(), hold = latch();
  const list = f.adapter.accounts;
  vi.spyOn(f.adapter, 'accounts').mockImplementationOnce(async () => {
    entered.release();
    await hold.wait;
    return list();
  });
  return { entered: entered.wait, release: hold.release };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const code = (error: unknown) => error instanceof EngineFault ? error.code : String(error);

it.each(['resume', 'deliver'])('旧 %s 晚于新观察者返回，不改新绑定、不投递、不关闭', async action => {
  const { f, mains, registry, open, errors, spec } = setup();
  const old = await open('旧');
  const stale = await old.info();
  const gate = pause(f);
  const work = (action === 'resume' ? mains.resume('s') : mains.deliver('s', msg, spec)).then(() => 'ok', code);
  try {
    await gate.entered;
    await old.remove();
    const next = await open('新');
    const close = vi.spyOn(next, 'close');
    const current = await mains.resume('s');
    gate.release();
    const result = await work;
    expect(f.requests).toHaveLength(0);
    expect(result).toBe('SESSION_CLOSED');
    expect(current.binding.info.title).toBe('新');
    mains.updated(stale);
    expect(current.binding.info.epoch).toBe((await next.info()).epoch);
    expect(mains.peek('s')).toBe(current);
    expect((await mains.observe('s')).session).toBe(next);
    expect(registry.store.pending('s')).toEqual([]);
    await mains.deliver('s', msg, spec);
    expect(f.requests).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally { gate.release(); }
});

it.each(['resume', 'deliver'])('已有订阅，%s 查账号时换号，旧校验不能覆盖或发给新账号', async action => {
  const { f, mains, open, events } = setup();
  const session = await open();
  const observed = await mains.observe('s');
  const stale = await session.info();
  const b = { ...stale.account, accountId: 'b' };
  const gate = pause(f);
  const work = (action === 'resume' ? mains.resume('s') : mains.deliver('s', msg)).then(() => 'ok', code);
  try {
    await gate.entered;
    await session.configure({ account: b });
    expect((await session.info()).account).toEqual(b);
    const prompt = vi.spyOn(session.live!, 'prompt');
    gate.release();
    const result = await work;
    expect(prompt).not.toHaveBeenCalled();
    expect(result).toBe('CONFLICT');
    mains.updated(stale);
    const describe = vi.spyOn(session, 'describe');
    expect((await mains.observe('s')) === observed).toBe(true);
    expect(observed.binding.info.account.accountId).toBe('b');
    expect(describe).not.toHaveBeenCalled();
    describe.mockRestore();
    expect(f.requests).toHaveLength(0);
    expect((await mains.resume('s', b)) === observed).toBe(true);
    await mains.deliver('s', msg);
    await tick();
    expect(f.requests).toHaveLength(1);
    expect(prompt).toHaveBeenCalledOnce();
    expect(events.filter(e => e.kind === 'turn.start')).toHaveLength(1);
  } finally { gate.release(); }
});

it('同一观察者只采用本代的新信息，延迟的 PATCH 不能撤回更新', async () => {
  const { mains, open } = setup();
  const session = await open('初始');
  const main = await mains.observe('s');
  const first = await session.info();
  await main.configure({ title: '修改' });
  mains.updated(first);
  expect(main.binding.info.title).toBe('修改');
  await session.remove();
  const next = await open('新代');
  const current = await mains.observe('s');
  mains.updated(first);
  expect(current.session === next).toBe(true);
  expect(current.binding.info.title).toBe('新代');
});

it('同名重注册不发 removed，旧观察者退订，冷记录由新句柄接管', async () => {
  const { f, mains, registry, stops, events, errors } = setup();
  const old = await mains.open({ sessionId: 's', type: f.type, cwd: '/work' });
  const frames = vi.fn();
  old.watch(frames);
  const removed = vi.fn();
  const off = registry.watch(change => { if (change.kind === 'session.removed') removed(); });
  try {
    await f.disposeEngine();
    f.registerEngine();
    await tick();
    frames.mockClear();
    stops.set('s', waiting);
    expect(frames).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
    expect(mains.peek('s')).toBeUndefined();
    expect(registry.peekLocal('s')).toBeUndefined();
    const current = await mains.observe('s');
    expect(current.session === old.session).toBe(false);
    expect(current.stop).toEqual(waiting);
    await mains.deliver('s', msg);
    await tick();
    expect(f.requests).toHaveLength(1);
    expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(1);
    expect(stops.get('s')).toBeNull();
    expect(errors).toEqual([]);
  } finally { off(); }
});

it('已开始注销但句柄仍在表中，peek、updated 和晚到 resume 都不发布它', async () => {
  const { f, mains, registry, open, errors } = setup();
  const session = await open('有效');
  const main = await mains.observe('s');
  await session.warm();
  const info = await session.info();
  const closing = f.holdClose('s');
  const gate = pause(f);
  const work = mains.resume('s').then(() => 'ok', code);
  await gate.entered;
  const unregister = f.disposeEngine();
  try {
    await closing.entered;
    expect(registry.isCurrent(session)).toBe(true);
    mains.updated({ ...info, title: '迟到' });
    expect(main.binding.info.title).toBe('有效');
    expect(mains.peek('s')).toBeUndefined();
    gate.release();
    expect(await work).toBe('SESSION_CLOSED');
    expect(errors).toEqual([]);
  } finally {
    gate.release();
    closing.release();
    await unregister;
  }
});

it('冷挂接拒绝不属于该注册中心的同名有效句柄，不影响已有订阅', async () => {
  const other = machine();
  const { f, mains, open } = setup();
  await open('本机');
  const session = await (await other.registry.get(f.type)).open({ sessionId: 's', cwd: '/work', title: '其他' });
  const info = await session.info();
  const attach = () => mains.resumeCold(info.account, () => ({ session, info })).then(() => 'ok', code);
  expect(await attach()).toBe('SESSION_CLOSED');
  expect(mains.peek('s')).toBeUndefined();
  const main = await mains.observe('s');
  expect(await attach()).toBe('SESSION_CLOSED');
  expect(main.binding.info.title).toBe('本机');
  expect(mains.peek('s') === main).toBe(true);
  await session.send(msg);
  expect(other.requests).toHaveLength(1);
});

it.each(['open', 'resume', 'observe', 'resumeCold', 'deliver'])('dispose 拒绝 %s 的晚到挂接，释放后不再查账号', async action => {
  const make = vi.fn(() => ({}));
  const { f, mains, open, spec, events } = setup(make);
  const session = await open();
  const info = await session.info();
  const acquire = vi.fn(() => ({ session, info }));
  const gate = pause(f);
  const request = () => {
    if (action === 'open') return mains.open({ ...spec, sessionId: 'new' });
    if (action === 'resume') return mains.resume('s');
    if (action === 'observe') return mains.observe('s');
    if (action === 'resumeCold') return mains.resumeCold(info.account, acquire);
    return mains.deliver('s', msg, spec);
  };
  const work = request().then(() => 'ok', code);
  try {
    if (action !== 'observe') await gate.entered;
    await mains.dispose();
  } finally { gate.release(); }
  expect(await work).toBe('SESSION_CLOSED');
  expect(mains.peek('s')).toBeUndefined();
  expect(mains.peek('new')).toBeUndefined();
  expect(make).not.toHaveBeenCalled();
  expect(acquire).not.toHaveBeenCalled();
  expect(events).toEqual([]);
  expect(f.requests).toHaveLength(0);
  vi.mocked(f.adapter.accounts).mockClear();
  const lookup = vi.spyOn(f.registry, 'session');
  expect(await request().then(() => 'ok', code)).toBe('SESSION_CLOSED');
  expect(f.adapter.accounts).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});

it('挂接回调同步关停，不能遗留停止监听、事件流或活跃项', async () => {
  let disposing: Promise<void> | undefined;
  const { mains, open, events, stops } = setup(() => {
    disposing = mains.dispose();
    return {};
  });
  const session = await open();
  const subscribe = vi.spyOn(session, 'events');
  const onChange = vi.spyOn(stops, 'onChange');
  expect(await mains.resume('s').then(() => 'ok', code)).toBe('SESSION_CLOSED');
  await disposing;
  expect(mains.peek('s')).toBeUndefined();
  expect(subscribe).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});

it('挂接成功后、投递继续前已释放，只拒绝本次，下一次同消息可投递一次', async () => {
  let first = true;
  const { f, mains, open, registry } = setup(() => {
    if (first) {
      first = false;
      queueMicrotask(() => { void mains.release('s'); });
    }
    return {};
  });
  const session = await open();
  const send = vi.spyOn(session, 'send');
  expect(await mains.deliver('s', msg).then(() => 'ok', code)).toBe('SESSION_CLOSED');
  expect(f.requests).toHaveLength(0);
  expect(registry.store.pending('s')).toEqual([]);
  await mains.deliver('s', msg);
  expect(send).toHaveBeenCalledOnce();
  expect(f.requests).toHaveLength(1);
  expect(mains.peek('s')?.session === session).toBe(true);
});

it('账号错误原样交给调用方，不走补建，下一次恢复无需 release', async () => {
  const { f, mains, open, spec } = setup();
  const session = await open();
  const create = vi.spyOn(await f.registry.get(f.type), 'open');
  vi.spyOn(f.adapter, 'accounts').mockRejectedValueOnce(fault('ACCOUNT_UNAVAILABLE', '暂停'));
  await expect(mains.deliver('s', msg, spec)).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect(create).not.toHaveBeenCalled();
  expect(mains.peek('s')).toBeUndefined();
  expect(f.requests).toHaveLength(0);
  await mains.deliver('s', msg, spec);
  expect(mains.peek('s')?.session === session).toBe(true);
  expect(f.requests).toHaveLength(1);
});

it('真实远端同代多包装只订阅一次，本机同名释放不影响远端', async () => {
  const { f, mains, open, events, errors } = setup();
  const peer = machine('peer');
  const [client, server] = memoryPair();
  const off = exposeRegistry(server, peer.registry);
  const disconnect = f.registry.connectRemote('peer', client);
  try {
    const local = await open();
    const here = await mains.observe('s');
    const opening = mains.open({ type: peer.type, machine: 'peer', cwd: '/remote', sessionId: 's' });
    expect(await opening.then(main => main.id, code)).toBe('s');
    const remote = await opening;
    const underlying = await peer.registry.session('s');
    const close = vi.spyOn(underlying, 'close');
    const peerInfo = await underlying.info();
    expect(remote.session === await f.registry.session('s', 'peer')).toBe(false);
    const resumed = await mains.resume('s', { machine: 'peer' }).catch(code);
    expect(resumed === remote).toBe(true);
    expect(mains.peek('s') === here).toBe(true);
    await local.remove();
    await mains.release('s');
    expect(mains.peek('s', 'peer') === remote).toBe(true);
    await mains.deliver('s', msg, undefined, 'peer');
    await tick();
    expect(events.filter(e => e.epoch === peerInfo.epoch && e.kind === 'snapshot')).toHaveLength(1);
    expect(events.filter(e => e.epoch === peerInfo.epoch && e.kind === 'turn.end')).toHaveLength(1);
    expect(f.requests).toHaveLength(0);
    expect(peer.requests).toHaveLength(1);
    await mains.release('s', 'peer');
    expect(close).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally {
    await mains.dispose();
    off();
    disconnect();
    client.close();
  }
});

it('只读 observe 不查账号，热复用与并发首次订阅只有一个事件流和一个停止监听', async () => {
  const { f, mains, open, registry, events, stops } = setup();
  const session = await open();
  const accounts = vi.spyOn(f.adapter, 'accounts');
  const lookup = vi.spyOn(registry, 'session');
  const read = vi.spyOn(registry.store, 'get');
  const pending = vi.spyOn(registry.store, 'pending');
  const readStop = vi.spyOn(registry.store, 'readStopRow');
  const watch = vi.spyOn(stops, 'onChange');
  const stream = vi.spyOn(session, 'events');
  const attached = await Promise.all([mains.observe('s'), mains.observe('s'), mains.observe('s')]);
  const main = attached[0];
  expect(attached.every(item => item === main)).toBe(true);
  lookup.mockClear();
  expect((await mains.observe('s')) === main).toBe(true);
  expect(lookup).not.toHaveBeenCalled();
  expect(accounts).not.toHaveBeenCalled();
  expect((await mains.resume('s')) === main).toBe(true);
  expect(lookup).toHaveBeenCalledOnce();
  expect(accounts).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(pending).not.toHaveBeenCalled();
  expect(readStop).toHaveBeenCalledOnce();
  expect(watch).toHaveBeenCalledOnce();
  expect(stream).toHaveBeenCalledOnce();
  expect(events.filter(e => e.kind === 'snapshot')).toHaveLength(1);
  const intent = main.cards.intent('继续');
  const card = main.cards.list()[0];
  main.cards.retime(card.id, 0);
  const frames = vi.fn();
  main.watch(frames);
  stops.set('s', waiting);
  expect(frames).toHaveBeenCalledOnce();
  const released = mains.release('s');
  expect(stream.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await released;
  expect(main.cards.list()).toEqual([]);
  expect(await intent).toEqual({ outcome: 'cancelled' });
  main.refreshHostCards();
  stops.clear('s');
  expect(main.stop).toEqual(waiting);
  expect(frames).toHaveBeenCalledOnce();
});

it('观察回调失败报告一次并释放失败项，下一次订阅能接收真实事件', async () => {
  const failure = new Error('观察失败');
  const onEvent = vi.fn().mockImplementationOnce(() => { throw failure; });
  const { mains, open, errors, stops } = setup(() => ({ onEvent }));
  const session = await open();
  const old = await mains.observe('s');
  await tick();
  expect(errors).toEqual([failure]);
  const fresh = await mains.observe('s');
  expect(fresh === old).toBe(false);
  stops.set('s', waiting);
  expect(old.stop).toBeNull();
  expect(fresh.stop).toEqual(waiting);
  await session.send(msg);
  await tick();
  expect(fresh.state.lastTurn?.outcome).toBe('ok');
  expect(errors).toEqual([failure]);
});

it('释放和重新订阅不必串行，旧流的清理不能撤掉新订阅', async () => {
  const { mains, open, stops } = setup();
  const session = await open();
  const first = await mains.observe('s');
  await tick();
  const retiring = mains.release('s');
  const next = await mains.observe('s');
  await retiring;
  expect(mains.peek('s') === next).toBe(true);
  stops.set('s', waiting);
  expect(first.stop).toBeNull();
  expect(next.stop).toEqual(waiting);
  await session.send(msg);
  await tick();
  expect(next.state.lastTurn?.outcome).toBe('ok');
});

it('创建观察者的同步回调启动注销，最终校验回收已经分配的监听', async () => {
  let unregister: Promise<void> | undefined;
  const { f, mains, open, errors, stops } = setup(() => {
    unregister = f.disposeEngine();
    return {};
  });
  const subscribe = stops.onChange.bind(stops);
  const off = vi.fn();
  vi.spyOn(stops, 'onChange').mockImplementation((fn, id) => {
    const release = subscribe(fn, id);
    return () => { off(); release(); };
  });
  const session = await open();
  const stream = vi.spyOn(session, 'events');
  const result = await mains.observe('s').then(() => 'ok', code);
  await unregister;
  expect(result).toBe('SESSION_CLOSED');
  expect(off).toHaveBeenCalledTimes(vi.mocked(stops.onChange).mock.calls.length);
  expect(stream).not.toHaveBeenCalled();
  expect(mains.peek('s')).toBeUndefined();
  expect(errors).toEqual([]);
});

it('open 发出登记通知后立即删除，迟到结果不影响同名再建', async () => {
  const { mains, registry, spec, open, errors } = setup();
  let replacement: ReturnType<typeof open> | undefined;
  const off = registry.watch(change => {
    if (change.kind === 'session' && change.info.title === '旧' && !replacement) {
      replacement = registry.peekLocal('s')!.remove().then(() => open('新'));
    }
  });
  try {
    const result = await mains.open({ ...spec, title: '旧' }).then(() => 'ok', code);
    const next = await replacement;
    expect(result).toBe('SESSION_CLOSED');
    expect(next).toBeDefined();
    expect((await mains.observe('s')).session === next).toBe(true);
    expect(errors).toEqual([]);
  } finally { off(); }
});

it('首次账号校验期间修改标题，首次挂接不发布早先的描述', async () => {
  const { f, mains, open } = setup();
  const session = await open('旧');
  const gate = pause(f);
  const work = mains.resume('s');
  try {
    await gate.entered;
    await session.configure({ title: '新' });
  } finally { gate.release(); }
  const main = await work;
  expect(main.binding.info.title).toBe('新');
  expect(main.binding.info.lastSeq).toBe((await session.info()).lastSeq);
});

it('查账号期间换走又换回，不把旧的投递授权沿用到新绑定', async () => {
  const { f, mains, open } = setup();
  const session = await open();
  const main = await mains.observe('s');
  const a = (await session.info()).account;
  const gate = pause(f);
  const work = mains.deliver('s', msg).then(() => 'ok', code);
  try {
    await gate.entered;
    await session.configure({ account: { ...a, accountId: 'b' } });
    await session.configure({ account: a });
  } finally { gate.release(); }
  expect(await work).toBe('CONFLICT');
  expect(f.requests).toHaveLength(0);
  expect(mains.peek('s') === main).toBe(true);
  await mains.deliver('s', msg);
  expect(f.requests).toHaveLength(1);
});

it.each(['删除', '同 id 重建', '临时句柄释放再建'])('远端查账号期间%s，旧包装不抢先发布', async action => {
  const { f, mains, errors } = setup();
  const peer = machine('peer');
  const [client, server] = memoryPair();
  const off = exposeRegistry(server, peer.registry);
  const disconnect = f.registry.connectRemote('peer', client);
  const engine = await peer.registry.get(peer.type);
  const spec = { sessionId: 's', cwd: '/remote' };
  const temporary = action === '临时句柄释放再建';
  const old = await engine.open({ ...spec, ephemeral: temporary });
  if (temporary) await old.warm();
  const gate = pause(peer);
  try {
    const work = mains.resume('s', { machine: 'peer' }).then(() => 'ok', code);
    await gate.entered;
    if (temporary) await old.close();
    else await old.remove();
    let next = action === '删除' ? undefined : await engine.open(spec);
    gate.release();
    expect(await work).toBe('SESSION_CLOSED');
    expect(mains.peek('s', 'peer')).toBeUndefined();
    next ??= await engine.open(spec);
    const current = await mains.observe('s', 'peer');
    expect(current.binding.info.epoch).toBe((await next.info()).epoch);
    await mains.deliver('s', msg, undefined, 'peer');
    expect(peer.requests).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    gate.release();
    await mains.dispose();
    off();
    disconnect();
    client.close();
  }
});

it.each(['旧代次', '旧账号'])('冷投递不能把当前句柄配上%s的描述', async change => {
  const { mains, open } = setup();
  let session = await open();
  const info = await session.info();
  if (change === '旧代次') {
    await session.remove();
    session = await open();
  } else {
    await session.configure({ account: { ...info.account, accountId: 'b' } });
  }
  const result = await mains.resumeCold(info.account, () => ({ session, info })).then(() => 'ok', code);
  expect(result).toBe(change === '旧账号' ? 'CONFLICT' : 'SESSION_CLOSED');
  expect(mains.peek('s')).toBeUndefined();
  expect((await mains.resume('s')).binding.info).toEqual(await session.info());
});

it.each(['清理', '并发复用', '换号', '换回', '重注册', '修改标题', '无关引擎', '不变'])('远端账号核验%s，及时解除临时监听，不受本机同 id 删除影响', async action => {
  const { f, mains, open, registry } = setup();
  const peer = machine('peer');
  const [client, server] = memoryPair();
  const off = exposeRegistry(server, peer.registry);
  const disconnect = registry.connectRemote('peer', client);
  const session = await (await peer.registry.get(peer.type)).open({ sessionId: 's', cwd: '/remote', title: '旧' });
  const local = await open();
  const unrelated = await (await peer.registry.get(peer.type)).open({ sessionId: 'other', cwd: '/remote' });
  const watch = registry.watch.bind(registry);
  const release = vi.fn();
  vi.spyOn(registry, 'watch').mockImplementation(listener => {
    const stop = watch(listener);
    return () => { release(); stop(); };
  });
  const gate = pause(peer);
  const calls = vi.spyOn(client, 'call');
  try {
    const work = action === '换号' || action === '换回'
      ? mains.deliver('s', msg, undefined, 'peer').then(() => 'sent', code)
      : mains.resume('s', { machine: 'peer' }).then(main => main.binding.info.title, code);
    await gate.entered;
    await local.remove();
    await unrelated.configure({ title: '无关' });
    await unrelated.remove();
    if (action === '清理') {
      await mains.dispose();
      expect(release).toHaveBeenCalledOnce();
    } else if (action === '换号' || action === '换回') {
      const { account } = await session.info();
      await session.configure({ account: { ...account, accountId: 'b' } });
      if (action === '换回') await session.configure({ account });
    } else if (action === '重注册') {
      await peer.disposeEngine();
      peer.registerEngine();
    } else if (action === '无关引擎') {
      const unregister = peer.registry.register({ ...peer.adapter, type: 'extra' });
      await unregister();
    } else if (action !== '不变') {
      await session.configure({ title: '新' });
      if (action === '并发复用') await mains.resume('s', { machine: 'peer' });
    }
    gate.release();
    const result = await work;
    expect(peer.requests).toHaveLength(0);
    if (action === '清理' || action === '重注册') expect(result).toBe('SESSION_CLOSED');
    else if (action === '换号' || action === '换回') expect(result).toBe('CONFLICT');
    else if (action === '不变' || action === '无关引擎') {
      expect(result).toBe('旧');
      const reads = calls.mock.calls.filter(([method]) => method === 'registry.session.info');
      expect(reads).toHaveLength(action === '不变' ? 1 : 2);
    } else expect(result).toBe('新');
    expect(release).toHaveBeenCalledTimes(vi.mocked(registry.watch).mock.calls.length);
  } finally {
    gate.release();
    await mains.dispose();
    off();
    disconnect();
    client.close();
  }
});

it('公开 resume 等账号期间被删除，拒绝发生在构造选项和监听之前', async () => {
  const make = vi.fn(() => ({}));
  const { f, mains, open, stops } = setup(make);
  const old = await open();
  const subscribe = vi.spyOn(stops, 'onChange');
  const gate = pause(f);
  const work = mains.resume('s').then(() => 'ok', code);
  try {
    await gate.entered;
    await old.remove();
  } finally { gate.release(); }
  expect(await work).toBe('SESSION_CLOSED');
  expect(make).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();
  expect(mains.peek('s')).toBeUndefined();
});

it('只读取到句柄即关停，不能再启动账号查询', async () => {
  const { f, mains, open } = setup();
  await open();
  const accounts = vi.spyOn(f.adapter, 'accounts');
  const pending = mains.resume('s').then(() => 'ok', code);
  await mains.dispose();
  expect(await pending).toBe('SESSION_CLOSED');
  expect(accounts).not.toHaveBeenCalled();
});

it('dispose 同步隐藏全部观察者，等待退订完成，不关闭底层会话', async () => {
  const { mains, open, stops, f } = setup();
  const session = await open();
  const main = await mains.observe('s');
  const second = await mains.open({ sessionId: 'other', type: f.type, cwd: '/work' });
  const close = vi.spyOn(session, 'close');
  const detach = vi.spyOn(main, 'detach');
  await tick();
  const closing = mains.dispose();
  expect(mains.peek('s')).toBeUndefined();
  expect(mains.peek('other')).toBeUndefined();
  expect(detach).toHaveBeenCalledOnce();
  let finished = false;
  void Promise.resolve(detach.mock.results[0].value).then(() => { finished = true; });
  await closing;
  expect(finished).toBe(true);
  stops.set('s', waiting);
  stops.set('other', waiting);
  expect(main.stop).toBeNull();
  expect(second.stop).toBeNull();
  expect(close).not.toHaveBeenCalled();
  await session.send(msg);
  expect(f.requests).toHaveLength(1);
});

it('Bridge 本机显式订阅读完旧 info 后删除，不能回填已释放的槽位', async () => {
  const published: string[] = [];
  const { mains, registry, open, errors } = setup(info => { published.push(info.epoch); return {}; });
  const old = await open('旧');
  const info = vi.spyOn(old, 'info');
  const prior: number[] = [];
  const off = registry.watch(change => {
    if (change.kind !== 'session.removed') return;
    prior.push(info.mock.calls.length);
    void mains.release(change.sessionId, change.machine);
  });
  const subscribed = vi.fn();
  const bridge = new EngineSocketBridge(mains, { onSubscribe: subscribed });
  const first = { send: vi.fn() }, second = { send: vi.fn() };
  const subscribe = { t: 'subscribe', sessionId: 's' };
  try {
    // remove 经控制队列执行，stop 让出一轮。此时真实 info 已取值，observe 还没恢复。
    const removing = old.remove();
    const subscribing = bridge.handle(first, subscribe);
    await removing;
    const next = await open('新');
    await subscribing;
    expect(prior).toEqual([1]);
    expect(published).toEqual([]);
    expect(mains.peek('s')).toBeUndefined();
    expect(first.send.mock.calls.map(([frame]) => frame.t)).toEqual(['error']);
    expect(subscribed).not.toHaveBeenCalled();
    await bridge.handle(second, subscribe);
    await tick();
    const current = await next.info();
    expect(published).toEqual([current.epoch]);
    expect(mains.peek('s')?.session === next).toBe(true);
    expect(subscribed).toHaveBeenCalledOnce();
    expect(subscribed.mock.calls[0][0].session === next).toBe(true);
    expect(errors).toEqual([]);
  } finally { bridge.dispose(); off(); }
});

// 只延迟内存 Link 已完成的第一次真实响应，保留对端生成的全部数据和后续通知。
function pauseReply(method: string) {
  const [client, server] = memoryPair();
  const entered = latch(), hold = latch();
  let paused = false;
  const link: typeof client = {
    ...client,
    async call<T>(name: string, params: unknown, options?: { signal?: AbortSignal }) {
      const result = await client.call<T>(name, params, options);
      if (name === method && !paused) {
        paused = true;
        entered.release();
        await hold.wait;
      }
      return result;
    },
  };
  return { link, server, entered: entered.wait, release: hold.release };
}

it.each(['空槽', '已订新会话', '注销重注'])('Bridge 远端显式订阅等旧 info 时%s，不冒领新订阅或覆盖新信息', async phase => {
  const published: string[] = [];
  const { mains, registry, errors } = setup(info => { published.push(info.epoch); return {}; });
  const peer = machine('peer');
  const gate = pauseReply('registry.session.info');
  const off = exposeRegistry(gate.server, peer.registry);
  const disconnect = registry.connectRemote('peer', gate.link);
  const release = registry.watch(change => {
    if (change.kind === 'session.removed') void mains.release(change.sessionId, change.machine);
  });
  const bridge = new EngineSocketBridge(mains);
  const oldClient = { send: vi.fn() }, freshClient = { send: vi.fn() };
  const subscribe = { t: 'subscribe', sessionId: 's', machine: 'peer' };
  try {
    const engine = await peer.registry.get(peer.type);
    const old = await engine.open({ sessionId: 's', cwd: '/old', model: 'one', title: '旧' });
    const prior = await old.info();
    const late = bridge.handle(oldClient, subscribe);
    await gate.entered;
    if (phase === '注销重注') {
      await peer.disposeEngine();
      peer.registerEngine();
    } else {
      await old.remove();
      await engine.open({ sessionId: 's', cwd: '/new', model: 'two', title: '新',
        account: { ...prior.account, accountId: 'b' } });
    }
    const next = await peer.registry.session('s');
    const current = await next.info();
    expect(current.epoch).not.toBe(prior.epoch);
    const close = vi.spyOn(next, 'close');
    if (phase === '已订新会话') await bridge.handle(freshClient, subscribe);
    const before = mains.peek('s', 'peer');
    gate.release();
    await late;
    await tick();
    expect(published).toEqual(before ? [current.epoch] : []);
    expect(mains.peek('s', 'peer') === before).toBe(true);
    if (before) expect(before.binding.info).toEqual(current);
    expect(oldClient.send.mock.calls.map(([frame]) => frame.t)).toEqual(['error']);
    if (!before) await bridge.handle(freshClient, subscribe);
    await tick();
    expect(mains.peek('s', 'peer')?.binding.info).toEqual(current);
    expect(freshClient.send.mock.calls.some(([frame]) => frame.epoch === current.epoch)).toBe(true);
    expect(freshClient.send.mock.calls.some(([frame]) => frame.epoch === prior.epoch || frame.t === 'error')).toBe(false);
    bridge.removeClient(oldClient);
    await mains.deliver('s', msg, undefined, 'peer');
    await tick();
    expect(peer.requests).toHaveLength(1);
    expect(oldClient.send).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally {
    gate.release();
    bridge.dispose();
    await mains.dispose();
    release();
    off();
    disconnect();
    gate.link.close();
  }
});

it('关闭重入时仍等待同一条远端事件流退订，入口同步失效', async () => {
  const { mains, registry } = setup();
  const peer = machine('peer');
  const gate = pauseReply('registry.events');
  const off = exposeRegistry(gate.server, peer.registry);
  const reentered = vi.fn();
  const unwatch = gate.server.on('registry.unsubscribe', () => { void mains.dispose().then(reentered); });
  const disconnect = registry.connectRemote('peer', gate.link);
  try {
    const session = await (await peer.registry.get(peer.type)).open({ sessionId: 's', cwd: '/remote' });
    const close = vi.spyOn(session, 'close');
    await mains.observe('s', 'peer');
    await gate.entered;
    const done = vi.fn();
    const first = mains.dispose().then(done);
    const second = mains.dispose().then(done);
    expect(mains.peek('s', 'peer')).toBeUndefined();
    expect(await mains.observe('s', 'peer').then(() => 'ok', code)).toBe('SESSION_CLOSED');
    await tick();
    expect(done).not.toHaveBeenCalled();
    expect(reentered).not.toHaveBeenCalled();
    gate.release();
    await first;
    await second;
    expect(done).toHaveBeenCalledTimes(2);
    expect(reentered).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  } finally {
    unwatch();
    gate.release();
    await mains.dispose();
    off();
    disconnect();
    gate.link.close();
  }
});

it.each(['open', 'deliver'])('远端 %s 补建后 info 在途，删除重建不能认领新会话', async action => {
  const published: string[] = [];
  const { mains, registry, errors } = setup(info => { published.push(info.epoch); return {}; });
  const peer = machine('peer');
  const gate = pauseReply('registry.session.info');
  const off = exposeRegistry(gate.server, peer.registry);
  const disconnect = registry.connectRemote('peer', gate.link);
  const spec = { machine: 'peer', type: peer.type, sessionId: 's', cwd: '/work', model: 'one' };
  try {
    const work = (action === 'open' ? mains.open(spec) : mains.deliver('s', msg, spec)).then(() => 'ok', code);
    await gate.entered;
    const old = await peer.registry.session('s');
    await old.remove();
    const next = await (await peer.registry.get(peer.type)).open({ sessionId: 's', cwd: '/new', title: '新' });
    const close = vi.spyOn(next, 'close');
    gate.release();
    expect(await work).toBe('SESSION_CLOSED');
    expect(published).toEqual([]);
    expect(peer.requests).toHaveLength(0);
    expect(mains.peek('s', 'peer')).toBeUndefined();
    const current = await mains.observe('s', 'peer');
    expect(current.binding.info).toEqual(await next.info());
    await mains.deliver('s', msg, undefined, 'peer');
    expect(peer.requests).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally {
    gate.release();
    await mains.dispose();
    off();
    disconnect();
    gate.link.close();
  }
});

it('远端 info 在途关停，立即退订临时监听，迟到响应不进入观察者构造', async () => {
  const make = vi.fn(() => ({}));
  const { mains, registry, events, errors } = setup(make);
  const peer = machine('peer');
  const gate = pauseReply('registry.session.info');
  const off = exposeRegistry(gate.server, peer.registry);
  const disconnect = registry.connectRemote('peer', gate.link);
  const listen = registry.watch.bind(registry), released = vi.fn();
  vi.spyOn(registry, 'watch').mockImplementation(callback => {
    const unwatch = listen(callback);
    return () => { released(); unwatch(); };
  });
  try {
    const session = await (await peer.registry.get(peer.type)).open({ sessionId: 's', cwd: '/remote' });
    const close = vi.spyOn(session, 'close');
    const result = mains.observe('s', 'peer').then(() => 'ok', code);
    await gate.entered;
    await mains.dispose();
    expect(released).toHaveBeenCalledOnce();
    gate.release();
    expect(await result).toBe('SESSION_CLOSED');
    expect(make).not.toHaveBeenCalled();
    expect(released).toHaveBeenCalledOnce();
    expect(mains.peek('s', 'peer')).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    gate.release();
    await mains.dispose();
    off();
    disconnect();
    gate.link.close();
  }
});
