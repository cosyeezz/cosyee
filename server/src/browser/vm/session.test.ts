import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineFault, fault } from '../../engine/contract.js';
import { BrowserSession, type Access, type Authorize } from './session.js';
import {
  JPEG, createGuestLink, deferred, sessionActor, userActor, type SimGuest, type SimGuestOptions,
} from './fakes.js';
import type { Picture } from './protocol.js';

async function setup(options: SimGuestOptions & {
  authorize?: Authorize;
  pages?: { targetId: string; openerId?: string }[];
} = {}) {
  const sim = createGuestLink({
    pages: options.pages ?? [{ targetId: 'p1' }],
    startGate: options.startGate,
    startError: options.startError,
    actionImpl: options.actionImpl,
    picture: options.picture,
  });
  const gate: { policy: Authorize; checkError?: Error } = {
    policy: options.authorize ?? (() => true),
  };
  const authCalls: { actor: ReturnType<typeof userActor>; profileId: string; op: Access; targetId?: string }[] = [];
  const authorize = vi.fn((actor: ReturnType<typeof userActor>, profileId: string, op: Access, targetId?: string) => {
    authCalls.push({ actor, profileId, op, targetId });
    return gate.policy(actor, profileId, op, targetId);
  });
  let changes = 0;
  const session = new BrowserSession(sim.link, 'profile-1', authorize, () => {
    if (gate.checkError) throw gate.checkError;
  }, () => { changes++; });
  await session.start('key-1', 'net:[1]');
  return { sim, session, gate, authCalls, authorize, changes: () => changes };
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('预期同步抛错');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BrowserSession 页签授权与生命周期', () => {
  it('启动页签默认归用户且暂停；新页签继承打开者；页签列表不含标题/网址/ai 状态', async () => {
    const { sim, session, authCalls } = await setup({ pages: [{ targetId: 'p1' }, { targetId: 'p2' }] });
    expect(sim.starts).toEqual([{ key: 'key-1', netns: 'net:[1]' }]);
    const msg = session.list(userActor(), 'p1');
    expect(msg).toEqual({
      type: 'cosyee_tabs',
      tabs: [
        { targetId: 'p1', title: '', url: '', paused: true, owner: userActor(), ai: false, active: true },
        { targetId: 'p2', title: '', url: '', paused: true, owner: userActor(), ai: false, active: false },
      ],
      viewing: 'p1',
    });
    expect(session.list(userActor(), 'missing').viewing).toBeNull();
    expect(authCalls[0]).toMatchObject({ actor: userActor(), profileId: 'profile-1', op: 'view' });
    expect(authCalls.some(c => c.op === 'view' && c.targetId === 'p2')).toBe(true);
    expect(session.count).toBe(2);
    expect(session.busy).toBe(false);

    const agent = sessionActor();
    const tab = await session.create(agent);
    expect(session.list(agent).tabs).toMatchObject([{ targetId: tab, owner: agent, paused: false }]);
    sim.link.emit('browser.page', { targetId: 'pop-agent', openerId: tab });
    expect(session.list(agent).tabs.find(t => t.targetId === 'pop-agent')).toMatchObject({
      owner: agent, paused: false,
    });
    sim.link.emit('browser.page', { targetId: 'pop-user', openerId: 'p1' });
    expect(session.list(userActor()).tabs.find(t => t.targetId === 'pop-user')).toMatchObject({
      owner: userActor(), paused: true,
    });
    sim.link.emit('browser.gone', 'pop-agent');
    expect(session.count).toBe(4);
    expect(session.list(agent).tabs.some(t => t.targetId === 'pop-agent')).toBe(false);
  });

  it('每次操作都经 authorize 与 check；非本人页签和链路故障拒绝', async () => {
    const { session, gate, authCalls } = await setup();
    const user = userActor();
    const agent = sessionActor();
    await session.operate(user, 'p1', { type: 'navigate', url: 'https://example.test/' });
    expect(authCalls.at(-1)).toMatchObject({ op: 'navigate', targetId: 'p1' });
    await session.operate(user, 'p1', { type: 'input_text', text: 'x' });
    expect(authCalls.at(-1)).toMatchObject({ op: 'input', targetId: 'p1' });
    expect(session.list(agent).tabs).toEqual([]);
    await expect(session.operate(agent, 'p1', { type: 'input_text', text: 'x' }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.control(agent, 'p1', 'user')).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.control(user, 'missing', 'user')).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });

    gate.policy = () => false;
    expect(thrown(() => session.list(user))).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.operate(user, 'p1', { type: 'input_text', text: 'x' }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.create(user)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.watch(user, 'p1', () => {})).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });

    gate.policy = () => true;
    gate.checkError = fault('EGRESS_BLOCKED', '链路不可用', { retryable: true });
    expect(thrown(() => session.list(user))).toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    await expect(session.operate(user, 'p1', { type: 'input_text', text: 'x' }))
      .rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
    await expect(session.create(user)).rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED' } });
  });

  it('create 的用户/代理归属、窗口占用、授权撤销与弹窗归属', async () => {
    const ctx: {
      gate?: { policy: Authorize };
      sim?: SimGuest;
      popup?: { id: string; openerId?: string };
      revoke?: boolean;
    } = {};
    const { sim, session, gate } = await setup({
      pages: [],
      actionImpl: (action, fallback) => {
        if (action.type !== 'new') return fallback(action);
        if (ctx.popup) {
          const { id, openerId } = ctx.popup;
          ctx.popup = undefined;
          ctx.sim!.pages.set(id, { targetId: id });
          ctx.sim!.link.emit('browser.page', { targetId: id, openerId });
          return id;
        }
        const id = fallback(action);
        if (ctx.revoke) {
          ctx.revoke = false;
          ctx.gate!.policy = () => false;
        }
        return id;
      },
    });
    ctx.gate = gate;
    ctx.sim = sim;
    const user = userActor();
    const agent = sessionActor();
    const first = await session.create(user);
    expect(session.list(user).tabs.find(t => t.targetId === first)).toMatchObject({
      owner: user, paused: true,
    });

    // 新建动作期间授权被撤销：动作本身执行了，但结果不能交给调用者。
    ctx.revoke = true;
    await expect(session.create(agent)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(sim.actions.filter(a => a.type === 'new')).toHaveLength(2);
    expect(session.busy).toBe(false);
    gate.policy = () => true;

    const agentTab = await session.create(agent);
    expect(session.list(agent).tabs.find(t => t.targetId === agentTab)).toMatchObject({
      owner: agent, paused: false,
    });
    expect(session.busy).toBe(true);

    // 弹窗归打开者，用户不能把代理名下新页签当成自己的创建结果。
    ctx.popup = { id: 'pop-agent', openerId: agentTab };
    await expect(session.create(user)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(session.list(agent).tabs.find(t => t.targetId === 'pop-agent')).toMatchObject({
      owner: agent, paused: false,
    });
    sim.link.emit('browser.page', { targetId: 'pop-user', openerId: 'p1' });
    expect(session.list(agent).tabs.some(t => t.targetId === 'pop-user')).toBe(false);
    expect(session.list(user).tabs.find(t => t.targetId === 'pop-user')).toMatchObject({
      owner: user, paused: true,
    });

    const sent: unknown[] = [];
    const watcher = await session.watch(user, first, message => sent.push(message), true);
    await expect(session.create(user)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.create(agent)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    const countBefore = sim.actions.filter(a => a.type === 'new').length;
    watcher.close();
    expect(sim.actions.filter(a => a.type === 'new')).toHaveLength(countBefore);
    const after = await session.create(agent);
    expect(session.list(agent).tabs.find(t => t.targetId === after)).toMatchObject({ owner: agent });
  });

  it('create 并发上限为 8，释放后恢复；pending 期间计入 busy', async () => {
    const gates: { d: ReturnType<typeof deferred<string>>; id: string }[] = [];
    const { sim, session } = await setup({
      pages: [],
      actionImpl: (action, fallback) => {
        if (action.type !== 'new') return fallback(action);
        const n = gates.length + 1;
        if (n <= 8) {
          const d = deferred<string>();
          gates.push({ d, id: 'slow-' + n });
          return d.promise;
        }
        return fallback(action);
      },
    });
    const agent = sessionActor();
    const pending = Array.from({ length: 8 }, () => session.create(agent));
    await expect(session.create(agent)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(gates).toHaveLength(8);
    expect(session.busy).toBe(true);
    for (const { d, id } of gates) {
      sim.pages.set(id, { targetId: id });
      sim.link.emit('browser.page', { targetId: id });
      d.resolve(id);
    }
    await Promise.all(pending);
    expect(session.count).toBe(8);
    expect(session.busy).toBe(true);
    const next = await session.create(agent);
    expect(next).toBe('tab-1');
  });

  it('control 等待在途操作，切换暂停，窗口期间拒绝交还 AI', async () => {
    const inputGate = deferred<void>();
    const inputStarted = deferred<void>();
    let blockFirstInput = true;
    const { session } = await setup({
      pages: [],
      actionImpl: (action, fallback) => {
        if (action.type === 'input' && blockFirstInput) {
          blockFirstInput = false;
          inputStarted.resolve();
          return inputGate.promise;
        }
        return fallback(action);
      },
    });
    const user = userActor();
    const agent = sessionActor();
    const id = await session.create(agent);
    const working = session.operate(agent, id, { type: 'input_text', text: 'a' });
    await inputStarted.promise;
    expect(session.busy).toBe(true);
    let taken = false;
    const take = session.control(user, id, 'user').then(() => { taken = true; });
    await Promise.resolve();
    expect(session.list(user).tabs.find(t => t.targetId === id)?.paused).toBe(true);
    expect(taken).toBe(false);
    inputGate.resolve();
    await Promise.all([working, take]);
    expect(taken).toBe(true);
    await expect(session.operate(agent, id, { type: 'input_text', text: 'b' }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await session.operate(user, id, { type: 'input_text', text: 'b' });
    await session.control(user, id, 'ai');
    expect(session.list(user).tabs.find(t => t.targetId === id)?.paused).toBe(false);
    await session.operate(agent, id, { type: 'input_text', text: 'c' });
    await expect(session.control(agent, id, 'ai')).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });

    const flow = await session.watch(user, id, () => {}, true);
    await expect(session.control(user, id, 'ai')).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    flow.close();
    await session.control(user, id, 'ai');
  });

  it('give 授权与 origin 委派链；release 归还 origin 与用户时保留暂停状态', async () => {
    const { session, authCalls } = await setup();
    const user = userActor();
    const agent = sessionActor('sess-1');
    const delegate1 = { kind: 'delegate' as const, caller: 'del-1', label: '子代理 1' };
    const delegate2 = { kind: 'delegate' as const, caller: 'del-2', label: '子代理 2' };
    await session.give(user, 'p1', agent);
    expect(authCalls.at(-1)).toMatchObject({ actor: agent, op: 'view', targetId: 'p1' });
    expect(session.list(agent).tabs[0]).toMatchObject({ owner: agent, paused: true });
    await session.control(user, 'p1', 'ai');
    await session.give(agent, 'p1', delegate1);
    expect(session.list(delegate1).tabs[0]).toMatchObject({ owner: delegate1 });
    await session.give(delegate1, 'p1', delegate2);
    expect(session.list(delegate2).tabs[0]).toMatchObject({ owner: delegate2 });
    session.release(delegate2);
    expect(session.list(agent).tabs[0]).toMatchObject({ owner: agent, paused: false });
    session.release(agent);
    expect(session.list(user).tabs[0]).toMatchObject({ owner: user, paused: false });

    // 被用户暂停的页签只能由用户移交。
    await session.give(user, 'p1', agent);
    await session.control(user, 'p1', 'user');
    await expect(session.give(agent, 'p1', delegate1)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.give(user, 'p1', delegate1)).resolves.toBeUndefined();
    session.release(user);
    expect(session.list(user).tabs[0]).toMatchObject({ owner: delegate1 });
    session.release(delegate1);
    expect(session.list(user).tabs[0]).toMatchObject({ owner: agent, paused: true });
    session.release(agent);
    expect(session.list(user).tabs[0]).toMatchObject({ owner: user, paused: true });
  });

  it('release 对未归属页签只清理 origin，被委派页签归还用户时仍未暂停', async () => {
    const { session } = await setup();
    const user = userActor();
    const agent = sessionActor('sess-1');
    const delegate = { kind: 'delegate' as const, caller: 'del-1', label: '子代理 1' };
    await session.control(user, 'p1', 'ai');
    await session.give(user, 'p1', agent);
    await session.give(agent, 'p1', delegate);
    session.release(agent);
    expect(session.list(user).tabs.find(t => t.targetId === 'p1')).toMatchObject({
      owner: delegate, paused: false,
    });
    session.release(delegate);
    expect(session.list(user).tabs.find(t => t.targetId === 'p1')).toMatchObject({
      owner: user, paused: false,
    });
    session.release(user);
    expect(session.list(user).tabs.find(t => t.targetId === 'p1')).toMatchObject({ owner: user });
  });

  it('完整窗口内归还已暂停的页签，窗口关闭后仍由用户接管', async () => {
    const { session } = await setup();
    const agent = sessionActor();
    const user = userActor();
    const id = await session.create(agent);
    const flow = await session.watch(user, id, () => {}, true);
    session.release(agent);
    expect(session.list(user).tabs.find(t => t.targetId === id)).toMatchObject({ owner: user, paused: true });
    flow.close();
    expect(session.list(user).tabs.find(t => t.targetId === id)?.paused).toBe(true);
  });
});

describe('BrowserSession 观看与帧流控', () => {
  it('默认隐藏不推帧、拒绝输入；可见推帧、ack 后取下一帧、隐藏再次拒绝', async () => {
    const { sim, session } = await setup();
    const sent: any[] = [];
    const watcher = await session.watch(userActor(), 'p1', message => sent.push(message));
    expect(sent[0]).toMatchObject({
      type: 'cosyee_tabs',
      tabs: [{ targetId: 'p1', active: true }],
      viewing: 'p1',
    });
    expect(sent[1]).toEqual({
      type: 'cosyee_state', display: 'hidden', viewing: 'p1', paused: true,
      tabOwner: userActor(), ai: { active: false },
    });
    expect(session.busy).toBe(true);
    await expect(watcher.receive({ type: 'input_text', text: 'x' }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(sim.actions.filter(a => a.type === 'input')).toHaveLength(0);

    await watcher.receive({ type: 'cast_visible', visible: true });
    const frames = () => sent.filter(m => m.type === 'frame');
    expect(frames()).toEqual([{
      type: 'frame', seq: 1, gen: 1, data: JPEG.data,
      metadata: { deviceWidth: JPEG.metadata.deviceWidth, deviceHeight: JPEG.metadata.deviceHeight },
    }]);
    await watcher.receive({ type: 'input_text', text: 'hello' });
    expect(sim.actions.at(-1)).toEqual({
      type: 'input', targetId: 'p1', window: false, input: { type: 'input_text', text: 'hello' },
    });
    await watcher.receive({
      type: 'input_mouse', eventType: 'mouseMoved', x: 3, y: 4, button: 'none', secret: true,
    } as never);
    expect(sim.actions.at(-1)).toEqual({
      type: 'input', targetId: 'p1', window: false,
      input: { type: 'input_mouse', eventType: 'mouseMoved', x: 3, y: 4, button: 'none' },
    });

    vi.useFakeTimers();
    await watcher.receive({ type: 'ack', seq: 999 });
    await vi.advanceTimersByTimeAsync(100);
    expect(frames()).toHaveLength(1);
    await watcher.receive({ type: 'ack', seq: 1 });
    await vi.advanceTimersByTimeAsync(99);
    expect(frames()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(frames()).toHaveLength(2);
    expect(frames()[1]).toMatchObject({ seq: 2, gen: 1 });
    vi.useRealTimers();

    await watcher.receive({ type: 'cast_visible', visible: false });
    await watcher.receive({ type: 'cast_visible', visible: false });
    await expect(watcher.receive({ type: 'input_text', text: 'x' }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    const before = frames().length;
    await watcher.receive({ type: 'ack', seq: 2 });
    await new Promise(resolve => setTimeout(resolve, 130));
    expect(frames()).toHaveLength(before);
    watcher.close();
    expect(session.busy).toBe(false);
  });

  it('同页签并发取帧去重', async () => {
    const gates: ReturnType<typeof deferred<Picture>>[] = [];
    let frameCalls = 0;
    const { session } = await setup({
      actionImpl: (action, fallback) => {
        if (action.type === 'frame') {
          frameCalls++;
          const d = deferred<Picture>();
          gates.push(d);
          return d.promise;
        }
        return fallback(action);
      },
    });
    const user = userActor();
    const a: any[] = [];
    const b: any[] = [];
    const first = await session.watch(user, 'p1', message => a.push(message));
    const second = await session.watch(user, 'p1', message => b.push(message));
    const startA = first.receive({ type: 'cast_visible', visible: true });
    const startB = second.receive({ type: 'cast_visible', visible: true });
    await Promise.resolve();
    expect(frameCalls).toBe(1);
    gates[0].resolve(JPEG);
    await Promise.all([startA, startB]);
    expect(a.filter(m => m.type === 'frame')).toHaveLength(1);
    expect(b.filter(m => m.type === 'frame')).toHaveLength(1);
    first.close();
    second.close();
  });

  it('隐藏切换作废在途帧并更新 gen', async () => {
    const gates: ReturnType<typeof deferred<Picture>>[] = [];
    let frameCalls = 0;
    const { session } = await setup({
      actionImpl: (action, fallback) => {
        if (action.type === 'frame') {
          frameCalls++;
          const d = deferred<Picture>();
          gates.push(d);
          return d.promise;
        }
        return fallback(action);
      },
    });
    const sent: any[] = [];
    const watcher = await session.watch(userActor(), 'p1', message => sent.push(message));
    const stale = watcher.receive({ type: 'cast_visible', visible: true });
    await Promise.resolve();
    expect(frameCalls).toBe(1);
    await watcher.receive({ type: 'cast_visible', visible: false });
    gates[0].resolve(JPEG);
    await stale;
    expect(sent.filter(m => m.type === 'frame')).toHaveLength(0);
    const fresh = watcher.receive({ type: 'cast_visible', visible: true });
    await Promise.resolve();
    expect(frameCalls).toBe(2);
    gates[1].resolve(JPEG);
    await fresh;
    expect(sent.filter(m => m.type === 'frame')).toMatchObject([{ type: 'frame', seq: 1, gen: 3 }]);
    watcher.close();
  });

  it('完整窗口仅用户可开且同时一个；进入时暂停全部页签并等待在途操作后激活', async () => {
    const inputGate = deferred<void>();
    const inputStarted = deferred<void>();
    let blockFirstInput = true;
    const { sim, session } = await setup({
      pages: [],
      actionImpl: (action, fallback) => {
        if (action.type === 'input' && blockFirstInput) {
          blockFirstInput = false;
          inputStarted.resolve();
          return inputGate.promise;
        }
        return fallback(action);
      },
    });
    const user = userActor();
    const agent = sessionActor();
    const id = await session.create(agent);
    await expect(session.watch(agent, id, () => {}, true)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    const working = session.operate(agent, id, { type: 'input_text', text: 'x' });
    await inputStarted.promise;
    const lookAt: any[] = [];
    const opening = session.watch(user, id, message => lookAt.push(message), true);
    await Promise.resolve();
    expect(session.list(agent).tabs.find(t => t.targetId === id)?.paused).toBe(true);
    expect(sim.actions.some(a => a.type === 'activate')).toBe(false);
    inputGate.resolve();
    await working;
    const flow = await opening;
    expect(sim.actions.some(a => a.type === 'activate' && a.targetId === id)).toBe(true);
    expect(lookAt[0].tabs.every((t: { paused: boolean }) => t.paused)).toBe(true);
    expect(lookAt[1]).toMatchObject({ type: 'cosyee_state', paused: true, display: 'hidden' });
    await expect(session.watch(user, id, () => {}, true)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.create(user)).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await flow.receive({ type: 'cast_visible', visible: true });
    await flow.receive({ type: 'input_text', text: 'ok' });
    expect(sim.actions.at(-1)).toEqual({
      type: 'input', targetId: id, window: true, input: { type: 'input_text', text: 'ok' },
    });
    flow.close();
    const lookingAt = await session.watch(user, id, () => {}, true);
    lookingAt.close();
  });

  it('完整窗口关闭只恢复因进入窗口而暂停的页签；原本暂停或显式暂停的保持暂停', async () => {
    const { sim, session } = await setup({ pages: [{ targetId: 'paused-before' }] });
    const user = userActor();
    const agent = sessionActor();
    const agentTab = await session.create(agent);
    const explicitTab = await session.create(agent);
    const flow = await session.watch(user, agentTab, () => {}, true);
    expect(session.list(user).tabs.find(t => t.targetId === agentTab)).toMatchObject({ paused: true });
    expect(session.list(user).tabs.find(t => t.targetId === explicitTab)).toMatchObject({ paused: true });
    await session.control(user, explicitTab, 'user');
    // 进入窗口期间新增的弹窗保持暂停，不会在窗口关闭后自动恢复。
    sim.link.emit('browser.page', { targetId: 'popup-during-window', openerId: agentTab });
    flow.close();
    expect(session.list(user).tabs.find(t => t.targetId === agentTab)).toMatchObject({ paused: false });
    expect(session.list(user).tabs.find(t => t.targetId === explicitTab)).toMatchObject({ paused: true });
    expect(session.list(user).tabs.find(t => t.targetId === 'paused-before')).toMatchObject({ paused: true });
    expect(session.list(user).tabs.find(t => t.targetId === 'popup-during-window')).toMatchObject({ paused: true });

    const reopened = await session.watch(user, agentTab, () => {}, true);
    reopened.close();
    expect(session.list(user).tabs.find(t => t.targetId === agentTab)).toMatchObject({ paused: false });
  });

  it('进入完整窗口时激活失败也会恢复原页签暂停状态', async () => {
    let failActivate = true;
    const { session } = await setup({
      pages: [{ targetId: 'paused-before' }],
      actionImpl: (action, fallback) => {
        if (action.type === 'activate' && failActivate) {
          failActivate = false;
          throw fault('ENGINE_UNAVAILABLE', '激活失败');
        }
        return fallback(action);
      },
    });
    const user = userActor();
    const agent = sessionActor();
    const agentTab = await session.create(agent);
    await expect(session.watch(user, agentTab, () => {}, true))
      .rejects.toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE' } });
    expect(session.list(user).tabs.find(t => t.targetId === agentTab)).toMatchObject({ paused: false });
    expect(session.list(user).tabs.find(t => t.targetId === 'paused-before')).toMatchObject({ paused: true });
  });

  it('进入、关闭与重建完整窗口时发送 release，且释放先于激活', async () => {
    const { sim, session } = await setup();
    const user = userActor();
    const agent = sessionActor();
    const tab = await session.create(agent);
    sim.actions.length = 0;
    const flow = await session.watch(user, tab, () => {}, true);
    expect(sim.actions.map(a => a.type)).toEqual(['release', 'activate']);
    await flow.receive({ type: 'cast_visible', visible: true });
    await flow.receive({
      type: 'input_keyboard', eventType: 'keyDown', key: 'Shift', code: 'ShiftLeft', modifiers: 8,
    });
    expect(sim.actions.at(-1)).toMatchObject({ type: 'input', targetId: tab, window: true });
    flow.close();
    await new Promise(resolve => setImmediate(resolve));
    expect(sim.actions.filter(a => a.type === 'release')).toHaveLength(2);

    const reopened = await session.watch(user, tab, () => {}, true);
    const types = sim.actions.map(a => a.type);
    expect(types.filter(t => t === 'release')).toHaveLength(3);
    expect(types.lastIndexOf('release')).toBeLessThan(types.lastIndexOf('activate'));
    reopened.close();
    await new Promise(resolve => setImmediate(resolve));
    expect(sim.actions.filter(a => a.type === 'release')).toHaveLength(4);
  });

  it('导航网络错误先核对出口：出口正常报可重试站点错误，出口阻断报 EGRESS_BLOCKED', async () => {
    let arm: (() => void) | undefined;
    const { session, gate } = await setup({
      actionImpl: action => {
        if (action.type === 'navigate') {
          arm?.();
          throw fault('EGRESS_BLOCKED', '页面网络不可达', {
            retryable: true, detail: { navigation: true },
          });
        }
        return undefined;
      },
    });
    await expect(session.operate(userActor(), 'p1', { type: 'navigate', url: 'https://example.test/' }))
      .rejects.toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE', retryable: true } });
    arm = () => { gate.checkError = fault('EGRESS_BLOCKED', '出口阻断', { retryable: true }); };
    await expect(session.operate(userActor(), 'p1', { type: 'navigate', url: 'https://example.test/' }))
      .rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED', retryable: true } });
    gate.checkError = undefined;
    arm = () => { gate.checkError = new Error('浏览器链路暂时不可用'); };
    await expect(session.operate(userActor(), 'p1', { type: 'navigate', url: 'https://example.test/' }))
      .rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED', retryable: true } });
  });

  it('权限撤销后立刻拒绝，定时取帧失败时自动关闭观察者', async () => {
    const { session, gate } = await setup();
    const sent: any[] = [];
    const watcher = await session.watch(userActor(), 'p1', message => sent.push(message));
    await watcher.receive({ type: 'cast_visible', visible: true });
    expect(sent.filter(m => m.type === 'frame')).toHaveLength(1);
    gate.policy = () => false;
    await expect(watcher.receive({ type: 'ack', seq: 1 }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    watcher.close();

    gate.policy = () => true;
    vi.useFakeTimers();
    const sent2: any[] = [];
    const second = await session.watch(userActor(), 'p1', message => sent2.push(message));
    await second.receive({ type: 'cast_visible', visible: true });
    expect(sent2.filter(m => m.type === 'frame')).toHaveLength(1);
    const seq = sent2.find(m => m.type === 'frame').seq;
    expect(seq).toBe(2);
    await second.receive({ type: 'ack', seq });
    gate.policy = () => false;
    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent2.filter(m => m.type === 'frame')).toHaveLength(1);
    await expect(second.receive({ type: 'ack', seq: seq + 1 }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(session.busy).toBe(false);
  });

  it('dispose 清理页签与观察者，之后一切操作被拒绝', async () => {
    const { sim, session } = await setup();
    const sent: any[] = [];
    const watcher = await session.watch(userActor(), 'p1', message => sent.push(message));
    sim.link.emit('browser.gone', 'p1');
    expect(session.count).toBe(0);
    session.dispose();
    expect(session.count).toBe(0);
    await expect(watcher.receive({ type: 'cast_visible', visible: true }))
      .rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(thrown(() => session.list(userActor()))).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    await expect(session.create(userActor())).rejects.toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    sim.link.emit('browser.page', { targetId: 'late' });
    expect(session.count).toBe(0);
    await expect(session.start('key-1', 'net:[1]')).resolves.toBeUndefined();
    expect(session.count).toBe(0);
  });

  it('operate 非法输入为不可重试 INVALID_ARGUMENT EngineFault', async () => {
    const { session, sim } = await setup();
    let error: unknown;
    try {
      await session.operate(userActor(), 'p1', {
        type: 'input_keyboard', eventType: 'keyDown', key: '\u0001',
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EngineFault);
    expect(error).toMatchObject({ error: { code: 'INVALID_ARGUMENT', retryable: false } });
    expect((error as EngineFault).code).toBe('INVALID_ARGUMENT');
    expect(sim.actions.some(action => action.type === 'input')).toBe(false);
  });

  it('完整窗口 watcher 非法输入为不可重试 INVALID_ARGUMENT EngineFault', async () => {
    const { session, sim } = await setup();
    const flow = await session.watch(userActor(), 'p1', () => {}, true);
    await flow.receive({ type: 'cast_visible', visible: true });
    sim.actions.length = 0;
    let error: unknown;
    try {
      await flow.receive({ type: 'input_keyboard', eventType: 'keyDown', key: '\u0001' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EngineFault);
    expect(error).toMatchObject({ error: { code: 'INVALID_ARGUMENT', retryable: false } });
    expect((error as EngineFault).code).toBe('INVALID_ARGUMENT');
    expect(sim.actions.some(action => action.type === 'input')).toBe(false);
    flow.close();
  });

  it('同一页签上一个操作未完成时再次操作报可重试 CONFLICT EngineFault', async () => {
    const inputGate = deferred<void>();
    const inputStarted = deferred<void>();
    let block = true;
    const { session } = await setup({
      actionImpl: (action, fallback) => {
        if (action.type === 'input' && block) {
          block = false;
          inputStarted.resolve();
          return inputGate.promise;
        }
        return fallback(action);
      },
    });
    const user = userActor();
    const first = session.operate(user, 'p1', { type: 'input_text', text: 'x' });
    await inputStarted.promise;
    let error: unknown;
    try {
      await session.operate(user, 'p1', { type: 'input_text', text: 'y' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EngineFault);
    expect(error).toMatchObject({ error: { code: 'CONFLICT', retryable: true } });
    expect((error as EngineFault).code).toBe('CONFLICT');
    inputGate.resolve();
    await first;
  });
});
