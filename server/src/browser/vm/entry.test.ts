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
function setup(bind = true, inject = true) {
  const vm = new FakeVmHost(), network = new FakeNetwork(), sandbox = new FakeSandboxHost();
  const browserEgress = new FakeEgress();
  const sim = createGuestLink();
  sandbox.linkImpl = () => sim.link;
  if (bind) browserEgress.set(profile, 'ns-1');
  const entry = new VmBrowserEntry(local as unknown as BrowserManager, inject ? { vm, network, sandbox, browserEgress } : undefined);
  entries.push(entry);
  const user = (action: string, body = {}) => entry.request('POST', '/api/browser/tab', { action, ...body }, false);
  const agent = (action: string, body = {}) => entry.request('POST', '/api/browser/agent/vm', { caller, action, ...body }, true);
  return { entry, sim, sandbox, user, agent };
}

afterEach(async () => {
  await Promise.all(entries.splice(0).map(entry => entry.close()));
  unregisterBrowserCaller(caller);
  unregisterBrowserCaller('delegate1');
  expect(local.session).not.toHaveBeenCalled();
});

describe('虚拟机浏览器入口', () => {
  it.each([true, false])('未绑定、没有拓扑都拒绝打开（已注入：%s）', async inject => {
    const { user, sandbox, entry } = setup(false, inject);
    await expect(user('new')).rejects.toThrow(/绑定账号网络/);
    await expect(entry.request('GET', '/api/browser/agent/cdp', {}, true)).rejects.toThrow(/暂不支持/);
    expect(sandbox.openCalls).toHaveLength(0);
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
    const { entry, sandbox } = setup();
    const open = sandbox.openBrowser.bind(sandbox);
    let late: ((message: string) => void) | undefined;
    sandbox.openBrowser = async spec => { late = spec.onProgress; late?.('正在下载'); return open(spec); };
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
});
