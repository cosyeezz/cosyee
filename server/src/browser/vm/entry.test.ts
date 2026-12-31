import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBrowserCaller, unregisterBrowserCaller } from '../caller.js';
import type { BrowserManager } from '../manager.js';
import { VmBrowserEntry } from './entry.js';
import { createGuestLink, FakeEgress, FakeNetwork, FakeSandboxHost, FakeVmHost } from './fakes.js';

vi.mock('../../scheduler/index.js', () => ({ scheduler: { upsertKeyed: vi.fn(), unregister: vi.fn() } }));

const profile = 'default';
const url = 'https://example.org/';
const caller = 'session1';
const local = {
  status: () => ({ profiles: [{ id: profile, name: '默认' }] }),
  allTabs: () => [{ id: profile, name: '默认', running: false, tabs: [] }],
  session: vi.fn(() => { throw Error('不得启动宿主机'); }), stopProfile: vi.fn(),
};
const entries: VmBrowserEntry[] = [];
function guest(bind = true) {
  const vm = new FakeVmHost(), network = new FakeNetwork(), sandbox = new FakeSandboxHost();
  const browserEgress = new FakeEgress();
  const sim = createGuestLink();
  sandbox.linkImpl = () => sim.link;
  if (bind) browserEgress.set(profile, 'ns-1');
  const vmUse = { async acquire(_use: unknown, opts: { start: boolean; signal?: AbortSignal }) { if (opts.start) await vm.ensure({ signal: opts.signal }); return { release() {} }; } };
  return { vm, vmUse, network, sandbox, browserEgress, sim };
}
function setup(bind = true, inject = true) {
  const services = guest(bind);
  const { sim, sandbox, browserEgress } = services;
  const entry = new VmBrowserEntry(local as unknown as BrowserManager, inject ? services : undefined);
  entries.push(entry);
  const user = (action: string, body = {}) => entry.request('POST', '/api/browser/tab', { action, ...body }, false, () => true);
  const agent = (action: string, body = {}) => entry.request('POST', '/api/browser/agent/vm', { caller, action, ...body }, true);
  return { entry, sim, sandbox, user, agent, browserEgress };
}

afterEach(async () => {
  await Promise.all(entries.splice(0).map(entry => entry.close()));
  unregisterBrowserCaller(caller);
  unregisterBrowserCaller('delegate1');
  expect(local.session).not.toHaveBeenCalled();
});

describe('虚拟机浏览器入口', () => {
  it('同一入口按身份分流，查询位置不启动会话', async () => {
    const { agent, browserEgress } = setup(false);
    browserEgress.set('guest', 'ns-1');
    await expect(agent('location', { profile })).resolves.toEqual({ guest: false });
    await expect(agent('location', { profile: 'guest' })).resolves.toEqual({ guest: true });
  });

  it('本机身份的状态原样返回，不被虚拟机状态覆盖', async () => {
    const { entry } = setup(false);
    await expect(entry.request('GET', '/api/browser', {}, false)).resolves.toEqual({ profiles: [{ id: profile, name: '默认' }] });
  });

  it.each([true, false])('未绑定、没有拓扑都拒绝打开（已注入：%s）', async inject => {
    const { user, sandbox, entry } = setup(false, inject);
    await expect(user('new')).rejects.toThrow(/绑定账号网络/);
    await expect(entry.request('GET', '/api/browser/agent/cdp', {}, true)).rejects.toThrow(/暂不支持/);
    expect(sandbox.openCalls).toHaveLength(0);
  });

  it('虚拟机没打开时说明原因，不落到本机浏览器', async () => {
    const entry = new VmBrowserEntry(local as unknown as BrowserManager, undefined, '网络配置读不出');
    entries.push(entry);
    await expect(entry.request('POST', '/api/browser/tab', { action: 'new' }, false))
      .rejects.toMatchObject({ status: 503, message: '虚拟机不可用：网络配置读不出' });
  });

  it('拒绝伪造用户、无效或未登记的代理、错误入口', async () => {
    const { agent, entry, sandbox } = setup();
    for (const id of ['main', '../agent', 'unknown']) await expect(agent('new', { caller: id })).rejects.toThrow(/用户|调用方/);
    await expect(entry.request('POST', '/api/browser/tab', { action: 'new' }, true)).rejects.toThrow(/入口/);
    expect(sandbox.openCalls).toHaveLength(0);
  });

  it('按调用方隔离，原主人失效时委派释放归用户，不能冒领', async () => {
    const { agent, user, entry, sim } = setup();
    registerBrowserCaller({ caller, kind: 'session', sessionId: 's1', label: '会话' });
    registerBrowserCaller({ caller: 'delegate1', kind: 'delegate', label: '委派' });
    await user('new');
    await agent('open', { url });
    expect(sim.actions).toContainEqual({ type: 'new', context: 'session:session1' });
    await expect(agent('screenshot', { targetId: 'tab-1' })).rejects.toThrow(/没有可操作/);
    await agent('new');
    await user('switch', { targetId: 'tab-2' });
    await expect(agent('screenshot')).resolves.toHaveProperty('data');
    expect(sim.actions.at(-1)).toMatchObject({ type: 'frame', targetId: 'tab-3' });
    await agent('close');
    await agent('give', { targetId: 'tab-2', to: 'delegate1' });
    await expect(agent('give', { caller: 'delegate1', targetId: 'tab-2', to: 'user' })).rejects.toThrow(/子代理/);
    unregisterBrowserCaller(caller);
    entry.release('delegate1');
    await expect(user('list')).resolves.toMatchObject({ tabs: [{ owner: { kind: 'user' } }, { owner: { kind: 'user' } }] });
  });

  it('首次安装的阶段说明只发给正在等待该身份的面板', async () => {
    const { entry, sandbox, sim } = setup();
    let late: ((message: string) => void) | undefined;
    sandbox.linkImpl = spec => { late = spec.onProgress; late?.('正在下载'); return sim.link; };
    const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn() });
    await entry.attach(ws as unknown as WebSocket, profile, 'full');
    const steps = () => ws.send.mock.calls.map(([data]) => JSON.parse(data).progress).filter(Boolean);
    expect(steps()).toEqual([expect.stringContaining('准备虚拟机浏览器'), '正在下载']);
    late?.('迟到的说明');
    expect(steps()).toHaveLength(2);
    ws.emit('close');
  });

  it('面板订阅、切换、关闭和断开；纯状态订阅不启动', async () => {
    const { user, entry, sandbox } = setup();
    const messages: { type: string; viewing?: string }[] = [];
    const ws = Object.assign(new EventEmitter(), { readyState: 1, send: (msg: string) => messages.push(JSON.parse(msg)) });
    await entry.attach(ws as unknown as WebSocket, profile, 'state');
    expect(sandbox.openCalls).toHaveLength(0);
    ws.emit('close');
    ws.removeAllListeners();
    await entry.attach(ws as unknown as WebSocket, profile, 'full');
    ws.emit('message', JSON.stringify({ type: 'cast_visible', visible: true }));
    await vi.waitFor(() => expect(messages.some(m => m.type === 'frame')).toBe(true));
    await user('new', { url });
    await user('switch', { targetId: 'tab-1' });
    await vi.waitFor(() => expect(messages.filter(m => m.type === 'cosyee_state').at(-1)?.viewing).toBe('tab-1'));
    await user('close', { targetId: 'tab-1' });
    await vi.waitFor(() => expect(messages.filter(m => m.type === 'cosyee_state').at(-1)?.viewing).toBe('tab-2'));
    ws.emit('close');
    expect(sandbox.openCalls).toHaveLength(1);
  });

  describe('账号登录身份', () => {
    const id = 'login-claude-acc1';
    const real = 'https://claude.ai/oauth/authorize?state=secret';
    const page = `http://127.0.0.1:17878/api/manage/logins/job1/open`;

    it('两机同名出口：登录、HTTP、画面和关闭只访问各自的机器', async () => {
      const a = guest(), b = guest(false);
      for (const vm of [a, b]) vm.browserEgress.set(id, 'same');
      const entry = new VmBrowserEntry(local as unknown as BrowserManager, a, undefined, p => p === id ? b : a);
      entries.push(entry);
      const end = entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      await entry.request('POST', '/api/browser/tab', { action: 'new', url }, false);
      await entry.openLogin('job1');
      expect(a.sim.actions).not.toContainEqual(expect.objectContaining({ url: real }));
      expect(b.sim.actions).toContainEqual(expect.objectContaining({ url: real }));
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
      await entry.attach(ws as unknown as WebSocket, id, 'full');
      ws.emit('message', JSON.stringify({ type: 'cast_visible', visible: true }));
      await vi.waitFor(() => expect(ws.send.mock.calls.some(([data]) => JSON.parse(data).type === 'frame')).toBe(true));
      await expect(entry.request('GET', '/api/browser/profile-tabs', {}, false)).resolves.toMatchObject({
        profiles: [{ id: profile, running: true }, { id, running: true }],
      });
      await entry.request('POST', `/api/browser/profiles/${id}/stop`, {}, false);
      expect(b.sandbox.closeCalls).toBe(1);
      expect(a.sandbox.closeCalls).toBe(0);
      await end();
      await entry.close();
      expect(a.sandbox.closeCalls).toBe(1);
    });

    it('同名出口换机后旧登录和画面失效，退出清理原机；解析失败不回落默认机', async () => {
      const a = guest(), b = guest();
      for (const vm of [a, b]) vm.browserEgress.set(id, 'same');
      let selected: typeof a | undefined = b;
      const entry = new VmBrowserEntry(local as unknown as BrowserManager, a, undefined, () => selected);
      entries.push(entry);
      const end = entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      await entry.openLogin('job1');
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
      await entry.attach(ws as unknown as WebSocket, id, 'full');
      selected = a;
      ws.emit('message', JSON.stringify({ type: 'cast_visible', visible: true }));
      expect(ws.close).toHaveBeenCalled();
      await expect(entry.openLogin('job1')).rejects.toMatchObject({ status: 403 });
      await expect(entry.request('POST', '/api/browser/tab', { profile: id, action: 'new' }, false)).rejects.toMatchObject({ status: 403 });
      await end();
      expect(b.sandbox.closeCalls).toBe(1);
      selected = undefined;
      entry.beginLogin('claude', 'acc1', '工作', 'job2', () => real);
      expect(entry.usesGuest(id)).toBe(true);
      await expect(entry.openLogin('job2')).rejects.toMatchObject({ status: 403 });
      expect(a.sandbox.openCalls).toHaveLength(0);
    });

    it('无需默认机；旧登录退出不关闭换机后的新登录，解绑重绑不触碰宿主', async () => {
      const a = guest(false), b = guest(false);
      for (const vm of [a, b]) vm.browserEgress.set(id, 'same');
      let selected = a;
      const entry = new VmBrowserEntry(local as unknown as BrowserManager, undefined, undefined, () => selected);
      entries.push(entry);
      const endA = entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      await entry.openLogin('job1');
      selected = b;
      const endB = entry.beginLogin('claude', 'acc1', '工作', 'job2', () => url);
      await entry.openLogin('job2');
      await endA();
      await vi.waitFor(() => expect(a.sandbox.closeCalls).toBe(1));
      expect(b.sandbox.closeCalls).toBe(0);
      b.browserEgress.set(id, null);
      b.browserEgress.set(id, 'new');
      await endB();
      expect(b.sandbox.closeCalls).toBe(1);
      expect(local.stopProfile).not.toHaveBeenCalledWith(id);
    });

    it('管理登录不能经未授权的通用浏览器入口打开', async () => {
      const { entry, sim, browserEgress } = setup();
      browserEgress.set(id, 'ns-2');
      const end = entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      const body = { action: 'new', profile: id, url: 'http://127.0.0.1:17878/api/manage/logins/job1/open' };
      await expect(entry.request('POST', '/api/browser/tab', body, false)).rejects.toThrow(/发起登录/);
      expect(sim.actions).toHaveLength(0);
      await entry.request('POST', '/api/browser/tab', body, false, flow => flow === 'job1');
      expect(sim.actions).toContainEqual(expect.objectContaining({ type: 'navigate', url: real }));
      await end();
      await expect(entry.openLogin('job1')).rejects.toThrow(/登录已结束/);
    });

    it('出口过期后不能把旧登录页送进新尝试', async () => {
      const { entry, browserEgress, sandbox } = setup();
      sandbox.linkImpl = () => createGuestLink().link;
      browserEgress.set(id, 'first');
      const end = entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      await entry.openLogin('job1');
      browserEgress.set(id, null);
      await expect(entry.openLogin('job1')).rejects.toThrow(/绑定账号网络/);
      browserEgress.set(id, 'next');
      await expect(entry.openLogin('job1')).rejects.toThrow(/绑定账号网络/);
      entry.beginLogin('claude', 'acc1', '工作', 'job2', () => real);
      await end();
      expect(await entry.openLogin('job2')).toMatchObject({ profile: id });
    });

    it('只在登录期间出现，打开的是真正的登录页，且返回里不含真实地址', async () => {
      const { entry, sim, browserEgress } = setup();
      browserEgress.set(id, 'ns-2');
      const ids = async () => (await entry.request('GET', '/api/browser', {}, false) as { profiles: { id: string }[] }).profiles.map(p => p.id);
      expect(await ids()).toEqual([profile]);
      const end = entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      expect(await ids()).toEqual([profile, id]);
      const reply = await entry.request('POST', '/api/browser/tab', { action: 'new', url: page, profile: id }, false, () => true);
      expect(JSON.stringify(reply)).not.toContain('secret');
      expect(sim.actions).toContainEqual(expect.objectContaining({ type: 'navigate', url: real }));
      await end();
      expect(await ids()).toEqual([profile]);
      await expect(entry.openLogin('job1')).rejects.toThrow(/登录已结束/);
    });

    it.each([true, false])('没绑定网络也归虚拟机，绝不落到本机（已注入：%s）', inject => {
      const { entry } = setup(false, inject);
      expect(entry.usesGuest(id)).toBe(true);
      expect(entry.usesGuest(profile)).toBe(false);
    });

    it('选错身份时说明该选哪个，不在错误的出口打开', async () => {
      const { entry, user, sandbox, sim } = setup();
      entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      await expect(user('new', { url: page })).rejects.toThrow(/Claude 登录 · 工作/);
      expect(sandbox.openCalls).toHaveLength(0);
      expect(sim.actions).toHaveLength(0);
    });

    it('账号没有分组时不打开；会话代理看不到也不能操作', async () => {
      const { entry, agent, sandbox, browserEgress } = setup();
      registerBrowserCaller({ caller, kind: 'session', sessionId: 's1', label: '会话' });
      entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      await expect(entry.openLogin('job1')).rejects.toThrow(/绑定账号网络/);
      browserEgress.set(id, 'ns-2');
      for (const action of ['list', 'new', 'screenshot']) {
        await expect(agent(action, { profile: id })).rejects.toMatchObject({ status: 403 });
      }
      expect(sandbox.openCalls).toHaveLength(0);
      const { profiles } = await entry.request('GET', '/api/browser/profile-tabs', {}, true) as { profiles: { id: string }[] };
      expect(profiles.map(p => p.id)).toEqual([profile]);
    });

    it.each([['agy', /Antigravity 登录 · 工作/], ['kirocli', /Kiro 登录 · 工作/]] as const)('%s 用自己的身份登录，与同编号的 Claude 互不影响', async (type, name) => {
      const { entry, user, sim, browserEgress } = setup();
      const own = `login-${type}-acc1`;
      browserEgress.set(own, 'ns-2');
      const endClaude = entry.beginLogin('claude', 'acc1', '工作', 'job1', () => real);
      entry.beginLogin(type, 'acc1', '工作', 'job2', () => 'https://example.test/device');
      await expect(user('new', { url: page.replace('job1', 'job2') })).rejects.toThrow(name);
      await expect(entry.openLogin('job1')).rejects.toThrow(/绑定账号网络/);
      await endClaude();
      expect(await entry.openLogin('job2')).toMatchObject({ profile: own });
      expect(sim.actions).toContainEqual(expect.objectContaining({ type: 'navigate', url: 'https://example.test/device' }));
      expect(sim.actions).not.toContainEqual(expect.objectContaining({ url: real }));
    });
  });
});
