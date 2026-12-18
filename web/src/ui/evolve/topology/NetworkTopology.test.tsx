// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  TOPOLOGY_ROUTES, type TopologyImpact, type TopologyMember, type TopologyMemberInfo, type TopologyView,
} from '@cosyee/shared';
import { NetworkTopology } from './NetworkTopology';
import { Routes } from './Routes';
import { EditorDialog } from './Editors';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const reactStateProbe = vi.hoisted(() => ({ unmounted: false, updatesAfterUnmount: 0 }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = ((initial?: any) => {
    const [value, setValue] = actual.useState(initial);
    const set = (action: any) => {
      if (reactStateProbe.unmounted) reactStateProbe.updatesAfterUnmount++;
      return setValue(action);
    };
    return [value, set];
  }) as typeof actual.useState;
  return { ...actual, useState };
});

const socketMock = vi.hoisted(() => {
  const listeners = new Set<(msg: unknown) => void>();
  const reconnects = new Set<() => void>();
  return {
    on(listener: (msg: unknown) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onReconnect(listener: () => void) {
      reconnects.add(listener);
      return () => { reconnects.delete(listener); };
    },
    emit(msg: unknown) { [...listeners].forEach(listener => listener(msg)); },
    reset() { listeners.clear(); reconnects.clear(); },
  };
});
vi.mock('../../../core/api', () => ({ socket: socketMock }));

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

type Reply = { status: number; body: unknown };
type Handler = (url: string, body: any) => Reply | Promise<Reply>;

function reply(status: number, body: unknown): Reply {
  return { status, body };
}

function stubFetch(handler: Handler) {
  const calls: { url: string; method: string; body: any }[] = [];
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method ?? 'GET', body });
    const r = await handler(url, body);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  });
  vi.stubGlobal('fetch', fn);
  return { calls, fn };
}

const lockedMember: TopologyMember = { kind: 'account', type: 'codex', accountId: 'a2' };

function makeMemberInfo(over: Partial<TopologyMemberInfo> = {}): TopologyMemberInfo {
  return {
    member: { kind: 'account', type: 'claude', accountId: 'a1' },
    label: '工作号', groupLabel: 'Claude', icon: 'claude', namespaceId: 'ns-1', active: 1,
    ...over,
  };
}

function makeView(over: Partial<TopologyView> = {}): TopologyView {
  return {
    machine: '测试机',
    version: 1,
    vm: { kind: 'wsl2', state: 'running' },
    namespaces: [
      { id: 'ns-1', name: '工作', nodeId: 'n-1', state: 'ok' },
      { id: 'ns-2', name: '备用', nodeId: null, state: 'idle' },
    ],
    nodes: [
      { id: 'n-1', name: '东京', protocol: 'ss', address: 'jp.example:443', source: 'manual', state: 'ok', latencyMs: 42 },
      {
        id: 'n-2', name: '新加坡', protocol: 'trojan', address: 'sg.example:443', source: 'subscription',
        subscriptionId: 'sub-1', state: 'ok', latencyMs: 80,
      },
    ],
    subscriptions: [
      { id: 'sub-1', name: '机场', nodeCount: 2, usedBytes: 1024, totalBytes: 2048, updatedAt: 1000 },
    ],
    members: [
      makeMemberInfo({
        member: lockedMember, label: '锁定号', groupLabel: 'Codex', icon: 'codex',
        namespaceId: null, locked: '共用登录态，不能单独移动', active: 0,
      }),
      makeMemberInfo({ member: { kind: 'browser', profileId: 'p1' }, label: '资料', groupLabel: '浏览器', icon: undefined, namespaceId: null, active: 0 }),
      makeMemberInfo(),
    ],
    importable: { nodes: 1, subscriptions: 1 },
    ...over,
  };
}

function makeImpact(over: Partial<TopologyImpact> = {}): TopologyImpact {
  return { token: 'preview-token', sessions: [], browsers: [], moves: [], warnings: [], ...over };
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function click(el: Element) {
  act(() => { (el as HTMLElement).click(); });
}

function buttons(text: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent?.includes(text));
}

function dialog() {
  return document.querySelector<HTMLElement>('.ui-dialog');
}

function fireDrag(type: 'dragstart' | 'dragover' | 'drop', el: Element) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const store = new Map<string, string>();
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      effectAllowed: '',
      dropEffect: '',
      setData(k: string, v: string) { store.set(k, v); },
      getData(k: string) { return store.get(k) ?? ''; },
    },
  });
  act(() => { el.dispatchEvent(event); });
  return event;
}

class TestResizeObserver {
  static instances: TestResizeObserver[] = [];
  readonly targets: Element[] = [];
  disconnected = false;
  constructor(private readonly callback: ResizeObserverCallback) {
    TestResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    if (!(target instanceof Element)) throw new TypeError('observe target must be an Element');
    this.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    this.disconnected = true;
  }
  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function domRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left, y: top, left, top, width, height, right: left + width, bottom: top + height,
    toJSON() { return {}; },
  } as DOMRect;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  socketMock.reset();
  TestResizeObserver.instances = [];
  reactStateProbe.unmounted = false;
  reactStateProbe.updatesAfterUnmount = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('NetworkTopology 页面流程', () => {
  it('添加节点走预览确认：密钥只在请求里，不进入页面和快照，确认后带令牌应用', async () => {
    const view = makeView();
    const secret = 'ss://super-secret@host.example:443#node';
    const applied = makeView({ version: 2 });
    const { calls } = stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      if (url === TOPOLOGY_ROUTES.preview) {
        return reply(200, makeImpact({ token: 'preview-token-secret' }));
      }
      if (url === TOPOLOGY_ROUTES.apply) return reply(200, applied);
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    expect(document.body.textContent).toContain('工作号');
    expect(document.body.textContent).toContain('测试机');

    click(buttons('节点与订阅')[0]);
    await flush();
    expect(dialog()?.textContent).toContain('节点与订阅');
    click(buttons('添加节点', dialog()!)[0]);
    await flush();
    expect(dialog()?.querySelector('h2')?.textContent).toBe('添加节点');

    const form = dialog()!.querySelector('form')!;
    const inputs = [...form.querySelectorAll<HTMLInputElement>('input')];
    const nameInput = inputs.find(i => i.type !== 'password')!;
    const secretInput = inputs.find(i => i.type === 'password')!;
    setInput(nameInput, '测试节点');
    setInput(secretInput, secret);
    expect(document.body.innerHTML).not.toContain('super-secret');

    act(() => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    const previewCall = calls.find(c => c.url === TOPOLOGY_ROUTES.preview)!;
    expect(previewCall.body.version).toBe(1);
    expect(previewCall.body.changes[0]).toMatchObject({ op: 'node.add', uri: secret, name: '测试节点' });
    expect(previewCall.body.changes[0].id).toBeTruthy();
    expect(document.body.innerHTML).not.toContain('super-secret');
    expect(document.body.innerHTML).not.toContain('preview-token-secret');
    expect(document.body.textContent).toContain('添加节点 测试节点');
    expect(document.body.textContent).toContain('没有需要停止或重连的会话和浏览器。');
    expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.apply)).toHaveLength(0);

    click(buttons('确认应用', dialog()!)[0]);
    await flush();
    const applyCall = calls.find(c => c.url === TOPOLOGY_ROUTES.apply)!;
    expect(applyCall.body).toEqual({
      version: 1,
      changes: previewCall.body.changes,
      token: 'preview-token-secret',
    });
    expect(dialog()).toBeNull();
  });

  it('添加订阅时订阅地址同样只写不显示', async () => {
    const view = makeView();
    const secretUrl = 'https://user:super-secret@example.com/sub';
    const { calls } = stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      if (url === TOPOLOGY_ROUTES.preview) return reply(200, makeImpact({ token: 'sub-token' }));
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    click(buttons('节点与订阅')[0]);
    await flush();
    click(buttons('订阅 1', dialog()!)[0]);
    await flush();
    click(buttons('添加订阅', dialog()!)[0]);
    await flush();
    expect(dialog()?.querySelector('h2')?.textContent).toBe('添加订阅');
    const form = dialog()!.querySelector('form')!;
    const secretInput = form.querySelector<HTMLInputElement>('input[type="password"]')!;
    setInput(secretInput, secretUrl);
    act(() => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    const previewCall = calls.find(c => c.url === TOPOLOGY_ROUTES.preview)!;
    expect(previewCall.body.changes[0]).toMatchObject({ op: 'subscription.add', url: secretUrl });
    expect(document.body.innerHTML).not.toContain('super-secret');
    expect(document.body.textContent).not.toContain('super-secret');
    click(buttons('取消', dialog()!)[0]);
    await flush();
  });

  it('冲突时按最新视图提示重新预览，再确认应用，影响按停止与重连分组', async () => {
    const view = makeView();
    const latest = makeView({ version: 2 });
    const applied = makeView({ version: 3, namespaces: [view.namespaces[1]] });
    let previewCount = 0;
    const { calls } = stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      if (url === TOPOLOGY_ROUTES.preview) {
        previewCount++;
        if (previewCount === 1) {
          return reply(409, {
            error: { code: 'CONFLICT', message: '版本已过期', retryable: false },
            view: latest,
          });
        }
        return reply(200, makeImpact({
          token: 'replay-token',
          sessions: [
            { effect: 'stop', sessionId: 's1', title: '会话一', kind: 'chat', type: 'claude', accountId: 'a1', running: true },
            { effect: 'reconnect', sessionId: 's2', title: '会话二', kind: 'delegate', type: 'claude', accountId: 'a1', running: false },
          ],
          browsers: [
            { effect: 'stop', profileId: 'p1', label: '资料', tabs: 2 },
            { effect: 'reconnect', profileId: 'p2', label: '另一个', tabs: 1 },
          ],
          moves: [{
            member: { kind: 'account', type: 'claude', accountId: 'a1' }, label: '工作号',
            from: 'ns-1', to: null,
          }],
        }));
      }
      if (url === TOPOLOGY_ROUTES.apply) return reply(200, applied);
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    click(document.querySelector<HTMLButtonElement>('button[aria-label="删除 工作"]')!);
    await flush();
    expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.preview)[0].body).toEqual({
      version: 1, changes: [{ op: 'namespace.remove', id: 'ns-1' }],
    });
    expect(dialog()?.textContent).toContain('拓扑已更新，请按最新配置重新预览。');
    expect(buttons('重新预览', dialog()!)).toHaveLength(1);
    expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.apply)).toHaveLength(0);

    click(buttons('重新预览', dialog()!)[0]);
    await flush();
    expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.preview)[1].body).toEqual({
      version: 2, changes: [{ op: 'namespace.remove', id: 'ns-1' }],
    });
    const text = dialog()!.textContent ?? '';
    expect(text).not.toContain('拓扑已更新');
    expect(text).toContain('将停止 · 1 个会话、1 个浏览器');
    expect(text).toContain('短暂断网后自动重连 · 1 个会话、1 个浏览器');
    expect(text).toContain('会话一');
    expect(text).toContain('工作号');
    expect(text).toContain('资料 · 2 个页签');
    expect(document.body.innerHTML).not.toContain('replay-token');

    click(buttons('停止并应用', dialog()!)[0]);
    await flush();
    const applyCall = calls.find(c => c.url === TOPOLOGY_ROUTES.apply)!;
    expect(applyCall.body).toMatchObject({ version: 2, token: 'replay-token' });
  });

  it('虚拟机安装需要单独确认，进度来自响应和推送', async () => {
    const base = makeView({ vm: { kind: 'wsl2', state: 'missing' } });
    const { calls } = stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, base);
      if (url === TOPOLOGY_ROUTES.vm) {
        return reply(200, { kind: 'wsl2', state: 'installing', progress: 0.2 });
      }
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    expect(document.body.textContent).toContain('Linux VM · 未安装');
    click(buttons('安装虚拟机')[0]);
    await flush();
    expect(dialog()?.querySelector('h2')?.textContent).toBe('安装虚拟机');
    expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.vm)).toHaveLength(0);
    click(buttons('安装虚拟机', dialog()!)[0]);
    await flush();
    expect(calls.find(c => c.url === TOPOLOGY_ROUTES.vm)?.body).toEqual({ action: 'install' });
    expect(document.body.textContent).toContain('安装中');
    const progress = document.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(progress.getAttribute('aria-valuenow')).toBe('20');
    expect(document.body.textContent).toContain('20%');

    act(() => {
      socketMock.emit({
        t: 'engine.topology',
        view: { ...base, vm: { kind: 'wsl2', state: 'installing', progress: 0.6 } },
      });
    });
    await flush();
    expect(document.querySelector<HTMLElement>('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('60');
    expect(document.body.textContent).toContain('60%');
  });

  it('节点列表支持搜索与分页，弹窗使用专属遮罩', async () => {
    const nodes = Array.from({ length: 25 }, (_, i) => ({
      id: 'n-' + i, name: '节点 ' + String(i + 1).padStart(2, '0'), protocol: 'ss', source: 'manual' as const,
      state: 'unknown' as const,
    }));
    const view = makeView({ nodes, namespaces: [] });
    stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    click(buttons('节点与订阅')[0]);
    await flush();
    const scope = dialog()!;
    expect(scope.querySelectorAll('.nt-entry')).toHaveLength(20);
    expect(scope.textContent).toContain('1 / 2');
    click(buttons('下一页', scope)[0]);
    await flush();
    expect(scope.querySelectorAll('.nt-entry')).toHaveLength(5);
    expect(scope.textContent).toContain('节点 25');

    const search = scope.querySelector<HTMLInputElement>('input[type="search"]')!;
    setInput(search, '05');
    await flush();
    expect(scope.querySelectorAll('.nt-entry')).toHaveLength(1);
    expect(scope.textContent).toContain('节点 05');
    expect(scope.textContent).not.toContain('1 / 2');

    const overlay = document.querySelector('.nt-overlay');
    expect(overlay?.className).toContain('ui-dialog__scrim');
  });
});

describe('Routes 锁定成员与拖拽', () => {
  it('锁定成员禁拖并显示原因；未锁定成员可以拖入 Namespace', () => {
    const view = makeView();
    const edit = vi.fn();
    const preview = vi.fn();
    mount(<Routes view={view} edit={edit} preview={preview} motion={false} />);
    const members = [...document.querySelectorAll<HTMLButtonElement>('.nt-member')];
    const locked = members.find(b => b.textContent?.includes('锁定号'))!;
    expect(locked.disabled).toBe(true);
    expect(locked.getAttribute('draggable')).toBe('false');
    expect(locked.textContent).toContain('共用登录态，不能单独移动');
    expect(locked.getAttribute('aria-label')).toContain('共用登录态，不能单独移动');

    const lockedDrag = fireDrag('dragstart', locked);
    expect(lockedDrag.defaultPrevented).toBe(true);
    const space = document.querySelector<HTMLElement>('.nt-space')!;
    fireDrag('drop', space);
    expect(preview).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();

    const browser = members.find(b => b.textContent?.includes('资料'))!;
    expect(browser.disabled).toBe(false);
    expect(browser.getAttribute('draggable')).toBe('true');
    const drag = fireDrag('dragstart', browser);
    expect(drag.defaultPrevented).toBe(false);
    const drop = fireDrag('drop', space);
    expect(drop.defaultPrevented).toBe(true);
    expect(preview).toHaveBeenCalledWith({
      op: 'bind',
      member: { kind: 'browser', profileId: 'p1' },
      namespaceId: 'ns-1',
    });
  });

  it('点击未锁定成员打开移动编辑器', async () => {
    const view = makeView();
    const edit = vi.fn();
    mount(<Routes view={view} edit={edit} preview={vi.fn()} motion={false} />);
    const members = [...document.querySelectorAll<HTMLButtonElement>('.nt-member')];
    click(members.find(b => b.textContent?.includes('资料'))!);
    expect(edit).toHaveBeenCalledWith({
      op: 'bind',
      info: expect.objectContaining({
        member: { kind: 'browser', profileId: 'p1' }, label: '资料', namespaceId: null,
      }),
    });
  });

  it('移动编辑器里锁定成员显示原因并禁用绑定按钮', () => {
    const view = makeView();
    const info = view.members.find(m => m.label === '锁定号')!;
    mount(<EditorDialog edit={{ op: 'bind', info }} view={view} preview={vi.fn()} close={vi.fn()} />);
    const scope = dialog()!;
    expect(scope.textContent).toContain('共用登录态，不能单独移动');
    expect(buttons('移出并直连', scope)[0].disabled).toBe(true);
    expect(buttons('移入 工作', scope)[0].disabled).toBe(true);
  });

  it('存在 ResizeObserver 时挂载后只观察 Element，不抛错且正常渲染线路，卸载时断开', async () => {
    class FakeResizeObserver {
      static instances: FakeResizeObserver[] = [];
      readonly targets: Element[] = [];
      disconnected = false;
      constructor(private readonly callback: ResizeObserverCallback) {
        FakeResizeObserver.instances.push(this);
      }
      observe(target: Element) {
        if (!(target instanceof Element)) throw new TypeError('observe target must be an Element');
        this.targets.push(target);
      }
      unobserve() {}
      disconnect() {
        this.disconnected = true;
      }
      trigger() {
        this.callback([], this as unknown as ResizeObserver);
      }
    }
    FakeResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const view = makeView();
    expect(() => mount(<Routes view={view} edit={vi.fn()} preview={vi.fn()} motion={false} />)).not.toThrow();
    expect(document.body.textContent).toContain('工作号');
    const observer = FakeResizeObserver.instances[0];
    expect(observer).toBeTruthy();
    expect(observer.targets.length).toBeGreaterThan(0);
    expect(observer.targets.every(target => target instanceof Element)).toBe(true);
    expect(observer.targets[0]).toBe(document.querySelector('.nt-graph'));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
    expect(document.querySelectorAll('.nt-lines path').length).toBeGreaterThan(0);
    act(() => observer.trigger());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
    expect(document.querySelectorAll('.nt-lines path').length).toBeGreaterThan(0);
    act(() => root!.unmount());
    root = null;
    host?.remove();
    host = null;
    expect(observer.disconnected).toBe(true);
  });

  it('触发尺寸变化后帧未执行即卸载：取消挂起帧且卸载后不再调用 setState', () => {
    TestResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    let nextFrame = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const callbacks: FrameRequestCallback[] = [];
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      callbacks.push(callback);
      return id;
    });
    const cancelFrame = vi.fn((id: number) => { frames.delete(id); });
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);

    const view = makeView();
    mount(<Routes view={view} edit={vi.fn()} preview={vi.fn()} motion={false} />);
    const observer = TestResizeObserver.instances[0];
    expect(observer).toBeTruthy();
    expect(requestFrame).toHaveBeenCalledTimes(1);
    const firstFrame = requestFrame.mock.results[0]!.value as number;
    expect(frames.has(firstFrame)).toBe(true);

    cancelFrame.mockClear();
    act(() => observer.trigger());
    expect(cancelFrame).toHaveBeenCalledWith(firstFrame);
    expect(frames.has(firstFrame)).toBe(false);
    expect(requestFrame).toHaveBeenCalledTimes(2);
    const secondFrame = requestFrame.mock.results[1]!.value as number;
    expect(frames.has(secondFrame)).toBe(true);

    cancelFrame.mockClear();
    act(() => root!.unmount());
    root = null;
    host?.remove();
    host = null;
    expect(cancelFrame).toHaveBeenCalledWith(secondFrame);
    expect(frames.size).toBe(0);
    expect(observer.disconnected).toBe(true);

    reactStateProbe.unmounted = true;
    // 任何残留帧在卸载后执行也不得触发 setState
    for (const callback of callbacks) callback(0);
    expect(reactStateProbe.updatesAfterUnmount).toBe(0);
    expect(document.querySelector('.nt-graph')).toBeNull();
  });

  it('同一组件换用布局不同的视图后重新测量，线路数量和端点随之更新', async () => {
    TestResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const all = (selector: string) => [...document.querySelectorAll(selector)];
      if (this.classList.contains('nt-graph')) return domRect(0, 0, 1000, 800);
      if (this.classList.contains('nt-host')) return domRect(900, 100, 100, 120);
      if (this.classList.contains('nt-direct')) return domRect(20, 20, 760, 200);
      if (this.classList.contains('nt-proxy')) return domRect(20, 240, 760, 400);
      if (this.classList.contains('nt-space')) {
        const spaces = all('.nt-space');
        const index = spaces.indexOf(this);
        return domRect(40, 220 + index * 100 + spaces.length * 10, 300, 80);
      }
      if (this.classList.contains('nt-node')) {
        const nodes = all('.nt-node');
        const index = nodes.indexOf(this);
        return domRect(420, 220 + index * 100 + nodes.length * 10, 220, 90);
      }
      return domRect(0, 0, 0, 0);
    });
    const edit = vi.fn();
    const preview = vi.fn();
    const view1 = makeView();
    const view2 = makeView({
      version: 2,
      namespaces: [{ id: 'ns-3', name: '新增', nodeId: 'n-2', state: 'ok' }, ...view1.namespaces],
    });
    const paths = () => [...document.querySelectorAll<SVGPathElement>('.nt-lines path')].map(p => p.getAttribute('d'));

    mount(<Routes view={view1} edit={edit} preview={preview} motion={false} />);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
    expect(TestResizeObserver.instances).toHaveLength(1);
    expect(paths()).toEqual(['M190 320 V240', 'M190 420 V340']);

    act(() => root!.render(<Routes view={view2} edit={edit} preview={preview} motion={false} />));
    expect(TestResizeObserver.instances).toHaveLength(2);
    expect(TestResizeObserver.instances[0].disconnected).toBe(true);
    expect(TestResizeObserver.instances[1].targets.filter(el => el.classList.contains('nt-space'))).toHaveLength(3);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
    expect(paths()).toEqual(['M190 330 V250', 'M190 430 V350', 'M190 530 V450']);
  });
});

describe('虚拟机状态', () => {
  it('vm.kind 为 none 时不显示安装或启动按钮，显示不可用及原因', async () => {
    const view = makeView({
      vm: { kind: 'none', state: 'missing', reason: '当前平台不支持 Linux 虚拟机' },
    });
    stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    expect(document.body.textContent).toContain('Linux VM · 不可用');
    expect(document.body.textContent).toContain('当前平台不支持 Linux 虚拟机');
    expect(buttons('安装虚拟机')).toHaveLength(0);
    expect(buttons('启动虚拟机')).toHaveLength(0);
  });

  it('vm.kind 为 none 且未给原因时仍不提供动作并显示不可用说明', async () => {
    const view = makeView({ vm: { kind: 'none', state: 'stopped' } });
    stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    expect(document.body.textContent).toContain('Linux VM · 不可用');
    expect(document.body.textContent).toContain('当前平台不支持 Linux 虚拟机。');
    expect(buttons('启动虚拟机')).toHaveLength(0);
  });

  it('vm.kind 为 none 时 installing/starting 也不显示进度条', async () => {
    const base = makeView({
      vm: { kind: 'none', state: 'installing', progress: 0.5, reason: '当前平台不支持 Linux 虚拟机' },
    });
    stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, base);
      throw new Error('unexpected ' + url);
    });
    mount(<NetworkTopology active />);
    await flush();
    expect(document.body.textContent).toContain('Linux VM · 不可用');
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    expect(document.body.textContent).not.toContain('50%');

    act(() => {
      socketMock.emit({
        t: 'engine.topology',
        view: { ...base, vm: { kind: 'none', state: 'starting', progress: 0.2, reason: '当前平台不支持 Linux 虚拟机' } },
      });
    });
    await flush();
    expect(document.body.textContent).toContain('Linux VM · 不可用');
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    expect(document.body.textContent).not.toContain('20%');
    expect(buttons('安装虚拟机')).toHaveLength(0);
    expect(buttons('启动虚拟机')).toHaveLength(0);
  });
});
