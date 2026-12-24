// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  TOPOLOGY_ROUTES, type EngineVmStatus, type TopologyImpact, type TopologyMemberInfo,
  type TopologyNode, type TopologyView,
} from '@cosyee/shared';
import { NetworkTopology } from './NetworkTopology';
import { parseNodeInput } from './AddNodeDialog';
import { useDismiss } from '../../sidebar/useDismiss';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

type Reply = { status: number; body: unknown };
type Handler = (url: string, body: any) => Reply | Promise<Reply>;
type Call = { url: string; method: string; body: any };

function reply(status: number, body: unknown): Reply {
  return { status, body };
}

const BASE_EXIT = { ip: '198.51.100.1', checkedAt: 1 };

function makeNode(id: string, name: string, protocol: string, over: Partial<TopologyNode> = {}): TopologyNode {
  return {
    id, name, protocol, address: `${id}.example:443`, source: 'manual', state: 'ok', latencyMs: 42,
    exit: { ...BASE_EXIT, country: 'US', city: '旧金山' }, ...over,
  };
}

function makeView(over: Partial<TopologyView> = {}): TopologyView {
  const members: TopologyMemberInfo[] = [
    {
      member: { kind: 'account', type: 'codex', accountId: 'a1' }, label: '工作号', groupLabel: 'Codex',
      icon: 'codex', namespaceId: 'ns-1', active: 2,
    },
    {
      member: { kind: 'account', type: 'claude', accountId: 'a2' }, label: '备用号', groupLabel: 'Claude',
      icon: 'claude', namespaceId: 'ns-1', active: 0,
    },
    {
      member: { kind: 'account', type: 'codex', accountId: 'a3' }, label: '锁定号', groupLabel: 'Codex',
      icon: 'codex', namespaceId: null, locked: '共用登录态，不能单独移动', active: 0,
    },
    {
      member: { kind: 'browser', profileId: 'p1' }, label: '资料', groupLabel: '浏览器',
      namespaceId: null, active: 1,
    },
    {
      member: { kind: 'account', type: 'agy', accountId: 'a4' }, label: '新号', groupLabel: 'Agy',
      icon: 'agy', namespaceId: 'ns-2', active: 0,
    },
  ];
  return {
    machine: '测试机',
    version: 1,
    vm: { kind: 'wsl2', state: 'running' },
    namespaces: [
      { id: 'ns-1', name: '工作', nodeId: 'n-us', state: 'ok' },
      { id: 'ns-2', name: '备用', nodeId: 'n-jp', state: 'ok' },
      { id: 'ns-3', name: '狮城', nodeId: 'n-sg', state: 'idle' },
    ],
    nodes: [
      makeNode('n-us', '旧金山节点', 'ss', { exit: { ...BASE_EXIT, country: 'US', city: '旧金山' } }),
      makeNode('n-jp', '东京节点', 'trojan', {
        source: 'subscription', subscriptionId: 'sub-1',
        exit: { ...BASE_EXIT, country: 'JP', city: '东京' },
      }),
      makeNode('n-sg', '新加坡节点', 'vmess', {
        source: 'subscription', subscriptionId: 'sub-1', state: 'unknown',
        exit: { ...BASE_EXIT, country: 'SG' },
      }),
      makeNode('n-de', '德国节点', 'vmess', {
        exit: { ...BASE_EXIT, country: 'DE' },
      }),
    ],
    subscriptions: [
      { id: 'sub-1', name: '机场', nodeCount: 2, usedBytes: 1024, totalBytes: 2048, updatedAt: 1000 },
    ],
    members,
    importable: { nodes: 1, subscriptions: 1 },
    ...over,
  };
}

function makeImpact(over: Partial<TopologyImpact> = {}): TopologyImpact {
  return { token: 'preview-token', sessions: [], browsers: [], moves: [], warnings: [], ...over };
}

class NoopObserver { observe() {} unobserve() {} disconnect() {} }

// 多数用例针对拓扑图；配置页用例自己清掉这一项，走默认页签。
beforeEach(() => {
  localStorage.setItem('cosyee.topology.tab', 'graph');
  vi.stubGlobal('ResizeObserver', NoopObserver);
});

let root: Root | null = null;
let host: HTMLElement | null = null;

async function tick() {
  await act(async () => {
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function flush() {
  for (let i = 0; i < 5; i++) await tick();
}

async function mount(
  active = true,
  view: TopologyView = makeView(),
  handler?: (url: string, body: any, state: { view: TopologyView }) => Reply | Promise<Reply>,
  node?: ReactNode,
) {
  const state = { view };
  const calls: Call[] = [];
  const defaultHandler: Handler = async (url, body) => {
    if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
    if (url === TOPOLOGY_ROUTES.preview) return reply(200, makeImpact());
    if (url === TOPOLOGY_ROUTES.apply) {
      state.view = { ...state.view, version: state.view.version + 1 };
      return reply(200, state.view);
    }
    if (url === TOPOLOGY_ROUTES.test) {
      const node = state.view.nodes.find(n => n.id === body.nodeId);
      return reply(200, node ? { ...node, state: 'ok', latencyMs: 12 } : state.view.nodes[0]);
    }
    if (url === TOPOLOGY_ROUTES.vm) {
      return reply(200, { kind: 'wsl2', state: body.action === 'stop' ? 'stopped' : body.action === 'start' ? 'running' : 'installing' });
    }
    throw new Error('unexpected ' + url);
  };
  const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method ?? 'GET', body });
    const r = await (handler ? handler(url, body, state) : defaultHandler(url, body));
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => JSON.stringify(r.body) };
  });
  vi.stubGlobal('fetch', fetchFn);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node ?? <NetworkTopology active={active} />));
  if (active) await flush();
  return { state, calls, fetchFn, host, rerender: async (nextActive: boolean) => {
    await act(async () => { root!.render(<NetworkTopology active={nextActive} />); });
    await flush();
  } };
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  socketMock.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function q<T extends Element = HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error('missing ' + selector);
  return el;
}

function qa<T extends Element = HTMLElement>(selector: string): T[] {
  return [...document.querySelectorAll<T>(selector)];
}

function buttonByText(text: string, scope: ParentNode = document): HTMLButtonElement {
  const el = [...scope.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent?.trim().includes(text) || button.getAttribute('aria-label')?.includes(text));
  if (!el) throw new Error('missing button ' + text);
  return el;
}

function buttonExact(text: string, scope: ParentNode = document): HTMLButtonElement {
  const el = [...scope.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent?.trim() === text);
  if (!el) throw new Error('missing exact button ' + text);
  return el;
}

function click(el: Element) {
  act(() => { (el as HTMLElement).click(); });
}

function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pickNode(nodeId: string | null, scope: ParentNode = document) {
  click(scope.querySelector('.ntc-select')!);
  await flush();
  click(nodeId === null ? [...document.querySelectorAll('.ntc-pick__foot button')].at(-1)! : q(`[data-node-option="${nodeId}"]`));
  await flush();
}

function submitDialogForm() {
  const form = q<HTMLFormElement>('#dialog form');
  act(() => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

function dialogTitle() {
  return document.querySelector('#dialogTitle')?.textContent ?? '';
}

function choice(label: string) {
  const el = [...document.querySelectorAll<HTMLButtonElement>('#dialog .choice')]
    .find(button => button.querySelector('b')?.textContent?.trim() === label);
  if (!el) throw new Error('missing choice ' + label);
  return el;
}

function rowFor(name: string) {
  const el = [...document.querySelectorAll<HTMLElement>('#dialog .setting')]
    .find(row => [...row.querySelectorAll('b')].some(b => b.textContent === name));
  if (!el) throw new Error('missing setting row ' + name);
  return el;
}

function pointerEvent(type: string, el: EventTarget, x: number, y: number) {
  const e = new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1,
  });
  Object.defineProperty(e, 'pointerId', { value: 1 });
  Object.defineProperty(e, 'pointerType', { value: 'mouse' });
  Object.defineProperty(e, 'isPrimary', { value: true });
  act(() => { el.dispatchEvent(e); });
}

describe('NetworkTopology 主视图', () => {
  it('普通重绘保留连线动画，节点丢失时补建', async () => {
    const length = vi.fn(() => 120);
    Object.defineProperty(SVGElement.prototype, 'getTotalLength', { configurable: true, value: length });
    try {
      const { rerender } = await mount();
      const flow = q('.flow');
      const calls = length.mock.calls.length;
      await rerender(true);
      expect(q('.flow')).toBe(flow);
      expect(length).toHaveBeenCalledTimes(calls);
      flow.remove();
      await rerender(true);
      expect(length).toHaveBeenCalledTimes(calls + 1);
      expect(q('.flow')).not.toBe(flow);
    } finally { Reflect.deleteProperty(SVGElement.prototype, 'getTotalLength'); }
  });
  it('首次激活前不请求，激活后分组渲染，切走保活并接收推送', async () => {
    const view = makeView();
    const { calls, rerender } = await mount(false, view);
    expect(host!.innerHTML).toBe('');
    expect(calls).toHaveLength(0);

    await rerender(true);
    expect(calls.filter(call => call.url === TOPOLOGY_ROUTES.view)).toHaveLength(1);
    expect(q('.nt-root')).toBeTruthy();
    expect(qa('.typebox')).toHaveLength(3);
    expect(qa('.account')).toHaveLength(5);
    expect(qa('.sessions').map(el => el.textContent)).toEqual(expect.arrayContaining(['2 会话', '1 页签']));
    expect(q('[data-account="account:codex:a3"]').textContent).toContain('已锁定：共用登录态，不能单独移动');
    expect(q('#node-n-us .subline').textContent).toBe('旧金山节点 · ss');
    expect(q('#node-n-us .subline').textContent).toBe('旧金山节点 · ss');
    expect(q('#node-n-us .country').textContent).toBe('美国 · 旧金山');
    expect(q('#node-n-sg .country').textContent).toBe('新加坡');
    expect(document.querySelector('#node-n-sg .cityName')).toBeNull();
    expect(qa('#graph .flag')).toHaveLength(3);
    const groupTops = qa('.group').map(el => Number.parseFloat(el.style.top));
    expect(groupTops.every(top => top > 0)).toBe(true);
    expect(new Set(groupTops).size).toBe(groupTops.length);
    expect(document.querySelector('#reset')).toBeNull();
    expect(document.querySelector('.demo')).toBeNull();
    expect(document.querySelector('.control')).toBeNull();
    expect(q('.nt-root').textContent).not.toContain('本地演示');
    expect(q('.nt-root').textContent).not.toContain('重置');

    await rerender(false);
    expect(q('.nt-root')).toBeTruthy();
    expect((q('.nt-root') as HTMLElement).hidden).toBe(true);

    await act(async () => {
      socketMock.emit({
        t: 'engine.topology',
        view: {
          ...view, version: 2,
          namespaces: view.namespaces.map(ns => ns.id === 'ns-1' ? { ...ns, name: '新工作' } : ns),
          members: view.members.map(info => info.label === '工作号' ? { ...info, label: '改名号' } : info),
        },
      });
    });
    expect(q('.ns-name').textContent).toBe('新工作');
    expect(q('.nt-root').textContent).toContain('改名号');
    expect(calls.filter(call => call.url === TOPOLOGY_ROUTES.view)).toHaveLength(1);
  });

  it('未匹配国旗的出口使用地球兜底且不编造城市，节点副标题保留名称与协议', async () => {
    const base = makeView();
    const view = makeView({
      namespaces: base.namespaces.map(ns => ns.id === 'ns-2' ? { ...ns, nodeId: 'n-de' } : ns),
    });
    await mount(true, view);
    const node = q('#node-n-de');
    expect(node.querySelector('.place-globe')).toBeTruthy();
    expect(node.querySelector('.flag')).toBeNull();
    expect(node.querySelector('.city')).toBeNull();
    expect(node.querySelector('.country')?.textContent).toBe('DE');
    expect(node.querySelector('.cityName')).toBeNull();
    expect(node.querySelector('.subline')?.textContent).toBe('德国节点 · vmess');
  });

  it('添加代理类型只在本地生成空分组，不请求服务端', async () => {
    const { calls } = await mount();
    click(q('#add-0'));
    expect(dialogTitle()).toBe('添加代理类型');
    expect(qa('#dialog .choice')).toHaveLength(1);
    click(choice('Agy'));
    await flush();
    expect(q('#toast').textContent).toContain('已添加 Agy');
    expect(qa('.typebox')).toHaveLength(4);
    expect(q('#pick-0-Agy')).toBeTruthy();
    expect(q('#graph .typebox .blank')?.textContent).toBe('未选择账号');
    expect(calls.filter(call => call.url !== TOPOLOGY_ROUTES.view)).toHaveLength(0);
  });

  it('点击账号切换 Namespace：无影响自动应用并提示，提示没有撤销', async () => {
    const pre: any[] = [];
    const applied: any[] = [];
    const { calls } = await mount(true, makeView(), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.preview) {
        pre.push(body);
        return reply(200, makeImpact());
      }
      if (url === TOPOLOGY_ROUTES.apply) {
        applied.push(body);
        state.view = {
          ...state.view,
          version: state.view.version + 1,
          members: state.view.members.map(info => info.member.kind === 'browser'
            ? { ...info, namespaceId: 'ns-2' } : info),
        };
        return reply(200, state.view);
      }
      throw new Error('unexpected ' + url);
    });
    click(q('#move-3'));
    expect(dialogTitle()).toBe('切换 Namespace');
    click(choice('备用'));
    await flush();
    const changes = [{ op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns-2' }];
    expect(pre).toEqual([{ version: 1, changes }]);
    expect(applied).toEqual([{ version: 1, changes, token: 'preview-token' }]);
    expect(q('#toast').textContent).toContain('资料 已移入 备用');
    expect(document.querySelector('#toast button')).toBeNull();
    expect(q('[data-account="browser:p1"]').getAttribute('data-ns')).toBe('ns-2');
    expect(dialogTitle()).toBe('');
    expect(calls.map(call => call.url)).toEqual(expect.arrayContaining([
      TOPOLOGY_ROUTES.view, TOPOLOGY_ROUTES.preview, TOPOLOGY_ROUTES.apply,
    ]));
  });

  it('选择账号复选框按差异提交 bind 与取消绑定', async () => {
    const pre: any[] = [];
    await mount(true, makeView(), (url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, makeView());
      if (url === TOPOLOGY_ROUTES.preview) { pre.push(body); return reply(200, makeImpact()); }
      if (url === TOPOLOGY_ROUTES.apply) return reply(200, { ...makeView(), version: 2 });
      throw new Error('unexpected ' + url);
    });
    click(q('#pick-0-Claude'));
    expect(dialogTitle()).toBe('选择账号 · Claude');
    const box = q<HTMLInputElement>('#dialog input[type="checkbox"]');
    expect(box.checked).toBe(true);
    click(box);
    expect(box.checked).toBe(false);
    submitDialogForm();
    await flush();
    expect(pre[0].changes).toEqual([{
      op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a2' }, namespaceId: null,
    }]);
  });

  it('有影响的 bind 先预览，取消不应用，确认后带令牌应用', async () => {
    const applied: any[] = [];
    const impact = makeImpact({
      token: 'secret-preview-token',
      sessions: [{ effect: 'stop', sessionId: 's1', title: '重构任务', kind: 'cli', type: 'codex', accountId: 'a1', running: true }],
      browsers: [{ effect: 'reconnect', profileId: 'p1', label: '资料', tabs: 3 }],
      moves: [
        { member: { kind: 'browser', profileId: 'p1' }, label: '资料', from: null, to: 'ns-2' },
        { member: { kind: 'account', type: 'codex', accountId: 'a3' }, label: '锁定号', from: null, to: 'ns-2', linked: true },
      ],
    });
    await mount(true, makeView(), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.preview) return reply(200, impact);
      if (url === TOPOLOGY_ROUTES.apply) {
        applied.push(body);
        state.view = { ...state.view, version: state.view.version + 1 };
        return reply(200, state.view);
      }
      throw new Error('unexpected ' + url);
    });

    click(q('#move-3'));
    click(choice('备用'));
    await flush();
    expect(dialogTitle()).toBe('资料 → 备用');
    const settings = q('#dialog .settings').textContent ?? '';
    expect(settings).toContain('将停止的会话');
    expect(settings).toContain('重构任务');
    expect(settings).toContain('将重连的浏览器');
    expect(settings).toContain('成员移动');
    expect(settings).toContain('资料');
    expect(settings).toContain('直连 → 备用');
    expect(settings).toContain('锁定号（共用登录，一起更换）');
    expect(document.body.innerHTML).not.toContain('secret-preview-token');
    expect(document.body.textContent).not.toContain('secret-preview-token');
    expect(document.querySelector('#dialog button[type="button"]')).toBeTruthy();
    expect([...document.querySelectorAll('#dialog button')].some(b => b.textContent === '重新预览')).toBe(false);

    click(buttonExact('取消'));
    await flush();
    expect(applied).toHaveLength(0);
    expect(dialogTitle()).toBe('');
    expect(q('[data-account="browser:p1"]').getAttribute('data-ns')).toBeNull();

    click(q('#move-3'));
    click(choice('备用'));
    await flush();
    click(buttonExact('确认应用'));
    await flush();
    expect(applied).toHaveLength(1);
    expect(applied[0].token).toBe('secret-preview-token');
    expect(q('#toast').textContent).toContain('资料 已移入 备用');
    expect(dialogTitle()).toBe('');
  });

  it('blocked 影响只有取消，不能确认或重新预览', async () => {
    const applied: any[] = [];
    await mount(true, makeView(), (url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, makeView());
      if (url === TOPOLOGY_ROUTES.preview) return reply(200, makeImpact({ blocked: '虚拟机不可用，不能接线' }));
      if (url === TOPOLOGY_ROUTES.apply) { applied.push(body); return reply(200, makeView()); }
      throw new Error('unexpected ' + url);
    });
    click(q('#move-3'));
    click(choice('备用'));
    await flush();
    expect(dialogTitle()).toBe('资料 → 备用');
    expect(q('#dialog').textContent).toContain('无法应用');
    expect(q('#dialog').textContent).toContain('虚拟机不可用，不能接线');
    const labels = [...document.querySelectorAll('#dialog button')].map(b => b.textContent?.trim());
    expect(labels).toContain('取消');
    expect(labels).not.toContain('确认应用');
    expect(labels).not.toContain('重新预览');
    click(buttonExact('取消'));
    await flush();
    expect(applied).toHaveLength(0);
    expect(dialogTitle()).toBe('');
  });

  it('409 冲突提示配置已更新，可重新预览并按新版本再次确认', async () => {
    const previews: any[] = [];
    const applies: any[] = [];
    let previewCount = 0;
    let applyCount = 0;
    await mount(true, makeView(), (url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, makeView());
      if (url === TOPOLOGY_ROUTES.preview) {
        previews.push(body);
        previewCount++;
        return reply(200, makeImpact({
          token: `preview-token-${previewCount}`,
          sessions: [{ effect: 'reconnect', sessionId: 's1', kind: 'cli', type: 'codex', accountId: 'a1', running: true }],
          moves: [{ member: { kind: 'browser', profileId: 'p1' }, label: '资料', from: '直连', to: '备用' }],
        }));
      }
      if (url === TOPOLOGY_ROUTES.apply) {
        applies.push(body);
        applyCount++;
        if (applyCount === 1) {
          return reply(409, {
            error: { code: 'CONFLICT', message: '配置已更新' },
            view: { ...makeView(), version: 2 },
            impact: makeImpact({
              token: 'conflict-token',
              sessions: [{ effect: 'reconnect', sessionId: 's1', kind: 'cli', type: 'codex', accountId: 'a1', running: true }],
              moves: [{ member: { kind: 'browser', profileId: 'p1' }, label: '资料', from: '直连', to: '备用' }],
            }),
          });
        }
        return reply(200, { ...makeView(), version: 3 });
      }
      throw new Error('unexpected ' + url);
    });
    click(q('#move-3'));
    click(choice('备用'));
    await flush();
    click(buttonExact('确认应用'));
    await flush();
    expect(dialogTitle()).toBe('资料 → 备用');
    expect(q('#dialog').textContent).toContain('配置已更新');
    expect(q('#dialog').textContent).toContain('预览期间配置发生了变化');
    expect([...document.querySelectorAll('#dialog button')].map(b => b.textContent?.trim())).toContain('重新预览');
    expect([...document.querySelectorAll('#dialog button')].map(b => b.textContent?.trim())).toContain('确认应用');

    click(buttonExact('重新预览'));
    await flush();
    expect(previews.at(-1).version).toBe(2);
    expect(q('#dialog').textContent).not.toContain('配置已更新');
    click(buttonExact('确认应用'));
    await flush();
    expect(applies.at(-1).version).toBe(2);
    expect(applies.at(-1).token).toBe('preview-token-2');
    expect(dialogTitle()).toBe('');
    expect(q('#toast').textContent).toContain('资料 已移入 备用');
  });

  it('锁定成员不能拖拽，原因直接可见', async () => {
    const pre: any[] = [];
    await mount(true, makeView(), (url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, makeView());
      if (url === TOPOLOGY_ROUTES.preview) { pre.push(body); return reply(200, makeImpact()); }
      throw new Error('unexpected ' + url);
    });
    const card = q('[data-account="account:codex:a3"]');
    expect(card.querySelector('button')).toBeNull();
    expect(card.textContent).toContain('已锁定：共用登录态，不能单独移动');
    pointerEvent('pointerdown', card.querySelector('.identity')!, 10, 10);
    pointerEvent('pointermove', window, 120, 120);
    pointerEvent('pointerup', window, 120, 120);
    await flush();
    expect(document.querySelector('.ghost')).toBeNull();
    expect(q('.nt-root').classList.contains('dragging')).toBe(false);
    expect(pre).toHaveLength(0);
  });

  it('未锁定成员拖入 Namespace 走预览确认，未锁定端口可拖到节点', async () => {
    const pre: any[] = [];
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function rect(this: HTMLElement) {
      if (this.classList?.contains('group')) {
        const n = Number(this.dataset.ns);
        const left = 200 + n * 200;
        return { left, top: 100, right: left + 160, bottom: 300, width: 160, height: 200, x: left, y: 100, toJSON() { return this; } } as DOMRect;
      }
      if (this.classList?.contains('node')) {
        const left = 900;
        return { left, top: 200, right: left + 120, bottom: 280, width: 120, height: 80, x: left, y: 200, toJSON() { return this; } } as DOMRect;
      }
      if (this.classList?.contains('jack')) {
        return { left: 100, top: 220, right: 120, bottom: 240, width: 20, height: 20, x: 100, y: 220, toJSON() { return this; } } as DOMRect;
      }
      return original.call(this);
    };
    try {
      await mount(true, makeView(), (url, body) => {
        if (url === TOPOLOGY_ROUTES.view) return reply(200, makeView());
        if (url === TOPOLOGY_ROUTES.preview) {
          pre.push(body);
          return reply(200, makeImpact({ sessions: [{ effect: 'stop', sessionId: 's1', kind: 'cli', type: 'codex', accountId: 'a1', running: true }] }));
        }
        throw new Error('unexpected ' + url);
      });
      const source = q<HTMLElement>('#move-3');
      pointerEvent('pointerdown', source, 0, 0);
      pointerEvent('pointermove', window, 460, 180);
      expect(q('.nt-root').classList.contains('dragging')).toBe(true);
      expect(document.querySelector('.ghost')?.textContent).toContain('资料');
      expect(qa('.group.available').length).toBeGreaterThan(0);
      pointerEvent('pointerup', window, 460, 180);
      await flush();
      expect(pre[0].changes).toEqual([{
        op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns-2',
      }]);
      click(buttonExact('取消'));
      await flush();

      const jack = q<HTMLElement>('#port-0');
      pointerEvent('pointerdown', jack, 110, 230);
      pointerEvent('pointermove', window, 950, 230);
      pointerEvent('pointerup', window, 950, 230);
      await flush();
      expect(pre[1].changes[0]).toMatchObject({ op: 'namespace.node', id: 'ns-1', nodeId: expect.any(String) });
      expect(pre[1].changes[0].nodeId).not.toBe('n-us');
      click(buttonExact('取消'));
      await flush();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  });

  it('点击节点列出现有节点/未接线与管理入口，重命名 Namespace 自动应用，删除需要确认', async () => {
    const pre: any[] = [];
    const applied: any[] = [];
    await mount(true, makeView(), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.preview) {
        pre.push(body);
        return reply(200, body.changes[0]?.op === 'namespace.remove'
          ? makeImpact({ sessions: [{ effect: 'stop', sessionId: 's1', kind: 'cli', type: 'codex', accountId: 'a1', running: true }] })
          : makeImpact());
      }
      if (url === TOPOLOGY_ROUTES.apply) {
        applied.push(body);
        state.view = { ...state.view, version: state.view.version + 1 };
        return reply(200, state.view);
      }
      throw new Error('unexpected ' + url);
    });
    click(q('#node-n-us'));
    expect(dialogTitle()).toBe('工作 的代理节点');
    expect([...document.querySelectorAll('#dialog .choice b')].map(b => b.textContent)).toEqual(expect.arrayContaining(['未接线', '旧金山节点', '东京节点', '重命名 Namespace', '删除 Namespace']));
    click(buttonByText('重命名 Namespace', q('#dialog')));
    expect(dialogTitle()).toBe('重命名 Namespace');
    const name = q<HTMLInputElement>('#nsName');
    expect(name.value).toBe('工作');
    setInput(name, '工作二');
    submitDialogForm();
    await flush();
    expect(pre[0].changes).toEqual([{ op: 'namespace.rename', id: 'ns-1', name: '工作二' }]);
    expect(applied[0].token).toBe('preview-token');
    expect(q('#toast').textContent).toContain('已将 工作 改名为 工作二');

    click(q('#node-n-us'));
    click(buttonByText('删除 Namespace', q('#dialog')));
    await flush();
    expect(dialogTitle()).toBe('删除 工作，所有成员改为直连');
    expect(q('#dialog').textContent).toContain('此操作不可撤销');
    click(buttonExact('取消'));
    await flush();
    expect(applied).toHaveLength(1);
    expect(q('#node-n-us')).toBeTruthy();
  });

  it('加载失败显示错误与重试，重试成功后渲染拓扑', async () => {
    let count = 0;
    await mount(true, makeView(), (url) => {
      if (url === TOPOLOGY_ROUTES.view) {
        count++;
        return count === 1
          ? reply(500, { error: { code: 'INTERNAL', message: '拓扑加载失败' } })
          : reply(200, makeView());
      }
      throw new Error('unexpected ' + url);
    });
    expect(q('#graph .graph-state').textContent).toContain('拓扑加载失败');
    expect(q('#graph .graph-state').getAttribute('role')).toBe('alert');
    click(buttonExact('重试', q('#graph')));
    await flush();
    expect(q('#node-n-us')).toBeTruthy();
    expect(count).toBe(2);
  });
});

describe('NetworkTopology 接线管理与虚拟机', () => {
  it('节点超过 12 个时，未接线 Namespace 只有「无」按下，已选节点只有「选择…」按下', async () => {
    const base = makeView();
    const view = makeView({
      nodes: Array.from({ length: 13 }, (_, i) => makeNode(`n-${i + 1}`, `节点 ${i + 1}`, 'ss')),
      namespaces: [
        { ...base.namespaces[0], nodeId: null },
        { ...base.namespaces[1], nodeId: 'n-2' },
        { ...base.namespaces[2], nodeId: null },
      ],
    });
    await mount(true, view);
    click(q('#manage'));
    expect(dialogTitle()).toBe('接线管理');
    const pressedStates = (name: string) => {
      const buttons = [...rowFor(name).querySelectorAll<HTMLButtonElement>('.seg.locations button')];
      expect(buttons.map(b => b.textContent?.trim())).toEqual(['无', '选择…']);
      expect(buttons.filter(b => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
      return Object.fromEntries(buttons.map(b => [b.textContent?.trim(), b.getAttribute('aria-pressed')]));
    };
    expect(pressedStates('工作')).toEqual({ 无: 'true', '选择…': 'false' });
    expect(pressedStates('备用')).toEqual({ 无: 'false', '选择…': 'true' });
    expect(pressedStates('狮城')).toEqual({ 无: 'true', '选择…': 'false' });
  });

  it('管理工作台：添加节点密钥只写不回显，失败显示通用错误；改名、测速、删除替换与导入', async () => {
    const pre: any[] = [];
    const applied: any[] = [];
    let failAdd = false;
    await mount(true, makeView(), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.preview) {
        pre.push(body);
        if (failAdd) return reply(500, { error: { code: 'INTERNAL', message: '服务端内部细节' } });
        return reply(200, makeImpact());
      }
      if (url === TOPOLOGY_ROUTES.apply) {
        applied.push(body);
        const change = body.changes[0];
        let view = { ...state.view, version: state.view.version + 1 };
        if (change.op === 'node.rename') {
          view = { ...view, nodes: view.nodes.map(n => n.id === change.id ? { ...n, name: change.name } : n) };
        }
        state.view = view;
        return reply(200, view);
      }
      if (url === TOPOLOGY_ROUTES.test) {
        return reply(200, { ...state.view.nodes.find(n => n.id === body.nodeId)!, latencyMs: 12, checkedAt: 2 });
      }
      throw new Error('unexpected ' + url);
    });
    click(q('#manage'));
    expect(dialogTitle()).toBe('接线管理');
    expect(q('#dialog').textContent).toContain('账号归属');
    expect(q('#dialog').textContent).toContain('代理节点');
    expect(q('#dialog').textContent).toContain('已锁定：共用登录态，不能单独移动');
    expect(q('#dialog').textContent).not.toContain('本地演示');
    expect(q('#dialog').textContent).not.toContain('重置');
    expect(buttonExact('完成', q('#dialog'))).toBeTruthy();

    click(buttonExact('添加节点', q('#dialog')));
    expect(dialogTitle()).toBe('添加节点');
    const secret = q<HTMLInputElement>('#nodeUri');
    expect(secret.type).toBe('password');
    expect(secret.autocomplete).toBe('new-password');
    setInput(q<HTMLInputElement>('#nodeName'), '新节点');
    setInput(secret, 'ss://secret-node-value');
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes[0]).toMatchObject({ op: 'node.add', uri: 'ss://secret-node-value', name: '新节点' });
    expect(applied.at(-1).token).toBe('preview-token');
    expect(document.documentElement.innerHTML).not.toContain('secret-node-value');
    expect(dialogTitle()).toBe('接线管理');
    expect(q('#toast').textContent).toContain('已添加节点 新节点');

    // 添加失败：服务端消息不回显，也不回显输入，取消后回到管理工作台
    failAdd = true;
    click(buttonExact('添加节点', q('#dialog')));
    setInput(q<HTMLInputElement>('#nodeUri'), 'ss://secret-failure-value');
    submitDialogForm();
    await flush();
    expect(q('#dialog #err').textContent).toBe('未能添加，请检查输入和网络后重试。');
    expect(q('#dialog').textContent).not.toContain('服务端内部细节');
    expect(document.documentElement.innerHTML).not.toContain('secret-failure-value');
    click(buttonExact('取消'));
    await flush();
    expect(dialogTitle()).toBe('接线管理');
    failAdd = false;

    // 测速
    click(buttonExact('测速', rowFor('旧金山节点')));
    await flush();
    expect(q('#dialog').textContent).toContain('可用 · 12 ms');

    // 改名
    click(buttonExact('改名', rowFor('东京节点')));
    expect(dialogTitle()).toBe('重命名节点');
    setInput(q<HTMLInputElement>('#nodeName'), '东京新节点');
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes[0]).toEqual({ op: 'node.rename', id: 'n-jp', name: '东京新节点' });
    expect(dialogTitle()).toBe('接线管理');
    expect(q('#dialog').textContent).toContain('东京新节点');

    // 删除被使用节点：必须选择替换节点
    click(buttonExact('删除', rowFor('旧金山节点')));
    expect(dialogTitle()).toBe('删除节点');
    expect(q('#dialog').textContent).toContain('仍有 1 个 Namespace 在使用');
    const before = pre.length;
    submitDialogForm();
    act(() => {});
    expect(pre.length).toBe(before);
    expect(q('#dialog #err').textContent).toBe('请选择替换节点或明确断开');
    await pickNode('n-jp', q('#dialog'));
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes[0]).toEqual({ op: 'node.remove', id: 'n-us', replaceWith: 'n-jp' });
    expect(dialogTitle()).toBe('删除节点 旧金山节点，改用 东京新节点');
    click(buttonExact('确认应用'));
    await flush();
    expect(applied.at(-1).changes[0]).toEqual({ op: 'node.remove', id: 'n-us', replaceWith: 'n-jp' });
    expect(dialogTitle()).toBe('接线管理');

    // 导入旧内置代理
    click(q('#dialog button[aria-label="导入旧内置代理"]'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'legacy.import' }]);
    expect(q('#toast').textContent).toContain('已导入旧内置代理');
  });

  it('订阅管理：添加密钥只写不回显、更新订阅、删除需替换节点', async () => {
    const pre: any[] = [];
    const applied: any[] = [];
    await mount(true, makeView(), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.preview) {
        pre.push(body);
        return reply(200, makeImpact());
      }
      if (url === TOPOLOGY_ROUTES.apply) {
        applied.push(body);
        state.view = { ...state.view, version: state.view.version + 1 };
        return reply(200, state.view);
      }
      throw new Error('unexpected ' + url);
    });
    click(q('#manage'));
    click(buttonExact('添加订阅', q('#dialog')));
    expect(dialogTitle()).toBe('添加订阅');
    const urlInput = q<HTMLInputElement>('#subUrl');
    expect(urlInput.type).toBe('password');
    setInput(q<HTMLInputElement>('#subName'), '新订阅');
    setInput(urlInput, 'https://secret-subscription-value');
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes[0]).toMatchObject({ op: 'subscription.add', url: 'https://secret-subscription-value', name: '新订阅' });
    expect(document.documentElement.innerHTML).not.toContain('secret-subscription-value');
    expect(dialogTitle()).toBe('接线管理');

    click(buttonExact('更新', rowFor('机场')));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'subscription.refresh', id: 'sub-1' }]);

    click(buttonExact('删除', rowFor('机场')));
    expect(dialogTitle()).toBe('删除订阅');
    expect(q('#dialog').textContent).toContain('仍有 2 个 Namespace 在使用其中的节点');
    await pickNode('n-us', q('#dialog'));
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'subscription.remove', id: 'sub-1', replaceWith: 'n-us' }]);
    expect(dialogTitle()).toBe('删除订阅及其节点 机场，改用 旧金山节点');
    click(buttonExact('确认应用'));
    await flush();
    expect(applied.at(-1).changes[0]).toEqual({ op: 'subscription.remove', id: 'sub-1', replaceWith: 'n-us' });
  });

  it('虚拟机胶囊显示状态与进度，对话框提供对应操作；不支持平台只有关闭', async () => {
    const actions: any[] = [];
    let vm: EngineVmStatus = { kind: 'wsl2', state: 'running' };
    const { state } = await mount(true, makeView({ vm }), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.vm) {
        actions.push(body);
        vm = { kind: 'wsl2', state: body.action === 'stop' ? 'stopped' : 'running', version: '1' };
        return reply(200, vm);
      }
      throw new Error('unexpected ' + url);
    });
    expect(q('button.system').textContent).toContain('Linux VM · 运行中');
    click(q('button.system'));
    expect(dialogTitle()).toBe('Linux 虚拟机');
    expect(q('#dialog').textContent).toContain('虚拟机状态');
    expect(buttonExact('停止', q('#dialog'))).toBeTruthy();
    click(buttonExact('停止', q('#dialog')));
    await flush();
    expect(actions).toEqual([{ action: 'stop' }]);
    expect(q('button.system').textContent).toContain('Linux VM · 已停止');
    expect(buttonExact('启动', q('#dialog'))).toBeTruthy();
    click(buttonExact('启动', q('#dialog')));
    await flush();
    expect(actions.at(-1)).toEqual({ action: 'start' });
    click(buttonExact('关闭', q('#dialog')));
    await flush();

    await act(async () => {
      socketMock.emit({
        t: 'engine.topology',
        view: { ...state.view, version: state.view.version + 1, vm: { kind: 'wsl2', state: 'installing', progress: 0.42 } },
      });
    });
    expect(q('button.system').textContent).toContain('Linux VM · 安装中 42%');
  });

  it.each([
    [{ state: 'missing' }, '安装', '未安装'],
    [{ state: 'missing', needs: 'wsl', reason: '需要先安装 Windows 的 WSL 组件' }, '安装', '在 my-pc 上弹出管理员确认'],
    [{ state: 'missing', needs: 'restart', reason: 'WSL 组件已安装' }, null, '请重启 my-pc'],
    [{ state: 'stopped', reason: '上次安装没有完成' }, '继续安装', '安装未完成'],
    [{ state: 'installing', progress: 0.3 }, null, '安装会继续'],
    [{ state: 'fault', reason: '磁盘空间不足' }, '重试', '磁盘空间不足'],
    [{ state: 'stopped', version: '1' }, null, '已经装好'],
    [{ state: 'running', version: '1' }, null, '运行中'],
  ] as const)('本机模式虚拟机 %o：操作为 %s', async (vm, label, text) => {
    const actions: any[] = [];
    await mount(true, makeView({ readOnly: true, hostName: 'my-pc', vm: { kind: 'wsl2', ...vm } }), (url, body, state) => {
      if (url !== TOPOLOGY_ROUTES.vm) return reply(200, state.view);
      actions.push(body);
      return reply(200, { kind: 'wsl2', state: 'stopped', version: '1' });
    });
    click(q('button.system'));
    expect(q('#dialog').textContent).toContain(text);
    const labels = [...document.querySelectorAll('#dialog .settings-foot button')].map(b => b.textContent?.trim());
    expect(labels).toEqual(label ? ['关闭', label] : ['关闭']);
    if (!label) return;
    click(buttonExact(label, q('#dialog')));
    await flush();
    expect(actions).toEqual([{ action: 'install' }]);
    expect(q('#dialog').textContent).toContain('已经装好');
  });

  it('虚拟机不可用时胶囊与对话框显示原因，不提供操作按钮', async () => {
    const view = makeView({ vm: { kind: 'none', state: 'unsupported', reason: '仅支持 Windows 与 macOS' } });
    await mount(true, view);
    expect(q('button.system').textContent).toContain('Linux VM · 不可用：仅支持 Windows 与 macOS');
    click(q('button.system'));
    expect(dialogTitle()).toBe('Linux 虚拟机');
    expect(q('#dialog').textContent).toContain('仅支持 Windows 与 macOS');
    const labels = [...document.querySelectorAll('#dialog button')].map(b => b.textContent?.trim());
    expect(labels).not.toContain('安装');
    expect(labels).not.toContain('启动');
    expect(labels).not.toContain('停止');
    expect(labels).toContain('关闭');
  });

  it('readOnly 模式下已绑定账号和浏览器可解除且必须经确认框，未绑定成员与其他控件均禁用', async () => {
    const base = makeView();
    const readOnlyView = makeView({
      readOnly: true,
      members: [
        {
          member: { kind: 'account', type: 'codex', accountId: 'a1' }, label: '工作号', groupLabel: 'Codex',
          icon: 'codex', namespaceId: 'ns-1', locked: '未启用虚拟机执行环境', unbindOnly: true, active: 0,
        },
        {
          member: { kind: 'account', type: 'claude', accountId: 'a2' }, label: '直连号', groupLabel: 'Claude',
          icon: 'claude', namespaceId: null, locked: '未启用虚拟机执行环境', active: 0,
        },
        {
          member: { kind: 'browser', profileId: 'p1' }, label: '主浏览器', groupLabel: '浏览器',
          namespaceId: 'ns-1', locked: '未启用虚拟机执行环境', unbindOnly: true, active: 0,
        },
      ],
    });
    const pre: any[] = [];
    const applied: any[] = [];
    await mount(true, readOnlyView, (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.preview) {
        pre.push(body);
        const kind = body.changes[0]?.member?.kind;
        return reply(200, makeImpact({
          token: `tok-${pre.length}`,
          warnings: [kind === 'browser' ? '解除后该浏览器走本机网络' : '解除后该账号走本机网络'],
          moves: [{ member: body.changes[0].member, label: kind === 'browser' ? '主浏览器' : '工作号', from: 'ns-1', to: null }],
        }));
      }
      if (url === TOPOLOGY_ROUTES.apply) {
        applied.push(body);
        const target = body.changes[0].member;
        state.view = {
          ...state.view,
          version: state.view.version + 1,
          members: state.view.members.map(m =>
            JSON.stringify(m.member) === JSON.stringify(target) ? { ...m, namespaceId: null, unbindOnly: undefined } : m),
        };
        return reply(200, state.view);
      }
      throw new Error('unexpected ' + url);
    });

    // 其他控件禁用
    expect(q<HTMLButtonElement>('#create').disabled).toBe(true);
    expect(q<HTMLButtonElement>('#node-n-us').disabled).toBe(true);
    expect(q<HTMLButtonElement>('#exit-0').disabled).toBe(true);
    expect(q<HTMLButtonElement>('#pick-0-Codex').disabled).toBe(true);
    expect(q('[data-account="account:claude:a2"]').querySelector('button')).toBeNull();

    // 已绑定账号点击解除 → 先出确认框（含“解除后该账号走本机网络”），未确认前不发 apply
    click(q('#unbind-0'));
    await flush();
    expect(pre).toHaveLength(1);
    expect(applied).toHaveLength(0);
    expect(dialogTitle()).toBe('工作号 → 直连');
    expect(q('#dialog').textContent).toContain('解除后该账号走本机网络');
    click(buttonExact('确认应用'));
    await flush();
    expect(applied).toHaveLength(1);
    expect(applied[0].changes).toEqual([{ op: 'bind', member: { kind: 'account', type: 'codex', accountId: 'a1' }, namespaceId: null }]);

    // 接线管理中：节点和订阅可以管理，已绑定浏览器可点“解除绑定”，不能换绑
    click(q('#manage'));
    expect(dialogTitle()).toBe('接线管理');
    expect(buttonExact('添加节点', q('#dialog')).disabled).toBe(false);
    expect(buttonExact('添加订阅', q('#dialog')).disabled).toBe(false);
    const browserRow = rowFor('主浏览器');
    const unbindBtn = buttonExact('解除绑定', browserRow);
    expect(unbindBtn.disabled).toBe(false);
    expect(buttonExact('工作', browserRow).disabled).toBe(true);

    click(unbindBtn);
    await flush();
    expect(applied).toHaveLength(1);
    expect(q('#dialog').textContent).toContain('解除后该浏览器走本机网络');
    click(buttonExact('确认应用'));
    await flush();
    expect(applied).toHaveLength(2);
    expect(applied[1].changes).toEqual([{ op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: null }]);
    expect(base.version).toBe(1);
  });
});

describe('配置页', () => {
  beforeEach(() => { localStorage.removeItem('cosyee.topology.tab'); });

  const row = (key: string) => q(`[data-member="${key}"]`);
  const memberOf = (id: string, type = 'codex') => ({ kind: 'account' as const, type, accountId: id });

  function recorder(impact: (body: any) => Partial<TopologyImpact> = () => ({})) {
    const pre: any[] = [];
    const applied: any[] = [];
    const handler = (url: string, body: any, state: { view: TopologyView }) => {
      if (url === TOPOLOGY_ROUTES.preview) { pre.push(body); return reply(200, makeImpact(impact(body))); }
      if (url === TOPOLOGY_ROUTES.apply) {
        applied.push(body);
        state.view = { ...state.view, version: state.view.version + 1 };
      }
      return reply(200, state.view);
    };
    return { pre, applied, handler };
  }

  async function menu(trigger: Element, item: string) {
    act(() => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await flush();
    const target = qa('[role="menuitem"]').find(el => el.textContent?.trim() === item);
    if (!target) throw new Error('missing menu item ' + item);
    click(target);
    await flush();
  }

  it('默认打开配置页，页签可切到拓扑图并记住', async () => {
    await mount();
    expect(q<HTMLElement>('.nt-root:not(.nt-layer)').hidden).toBe(true);
    expect(document.querySelector('#manage')).toBeNull();
    expect(row('account:codex:a1').textContent).toContain('旧金山节点');
    click(qa('[role="radio"], [role="tab"]').find(el => el.textContent === '拓扑图')!);
    await flush();
    expect(q<HTMLElement>('.nt-root:not(.nt-layer)').hidden).toBe(false);
    expect(q('#manage')).toBeTruthy();
    expect(document.querySelector('[data-member]')).toBeNull();
    expect(localStorage.getItem('cosyee.topology.tab')).toBe('graph');
  });

  it('给账号换节点：没有影响时直接生效，只提交 assign', async () => {
    const { pre, applied, handler } = recorder();
    await mount(true, makeView(), handler);
    await pickNode('n-de', row('account:codex:a1'));
    const changes = [{ op: 'assign', member: memberOf('a1'), nodeId: 'n-de' }];
    expect(pre).toEqual([{ version: 1, changes }]);
    expect(applied).toEqual([{ version: 1, changes, token: 'preview-token' }]);
    expect(q('#toast').textContent).toContain('工作号已换到德国节点');
    // 再选当前节点不提交
    await pickNode('n-us', row('account:codex:a1'));
    expect(pre).toHaveLength(1);
  });

  it('共用登录的账号会一起换：选择框先写明，确认后才应用，确认框不出现内部说法', async () => {
    const view = makeView();
    const linkedTo = memberOf('a2', 'claude');
    view.members = view.members.map(m => (m.label === '工作号' ? { ...m, linked: [linkedTo] } : m));
    const { applied, handler } = recorder(() => ({
      moves: [
        { member: memberOf('a1'), label: '工作号', from: 'ns-1', to: 'ns-2' },
        { member: linkedTo, label: '备用号', from: 'ns-1', to: 'ns-2', linked: true },
      ],
      warnings: ['Namespace 切换期间会断网'],
    }));
    await mount(true, view, handler);
    click(row('account:codex:a1').querySelector('.ntc-select')!);
    await flush();
    expect(q('.ntc-pick__hint').textContent).toContain('与“备用号”共用登录，会一起切换');
    click(q('[data-node-option="n-jp"]'));
    await flush();
    expect(applied).toHaveLength(0);
    expect(dialogTitle()).toBe('把“工作号”换到 东京节点');
    expect(q('#dialog').textContent).toContain('备用号');
    expect(q('#dialog').textContent).not.toMatch(/Namespace|接线|绑定/);
    click(buttonExact('确认应用'));
    await flush();
    expect(applied).toHaveLength(1);
  });

  it('本机模式不能选节点并说明原因，残留设置可以清掉，未装虚拟机时给安装入口', async () => {
    const view = makeView({ readOnly: true, hostName: 'my-pc', vm: { kind: 'wsl2', state: 'missing' } });
    view.members = view.members.map(m => (m.label === '工作号' ? { ...m, locked: '本机模式', unbindOnly: true } : { ...m, namespaceId: null }));
    const { pre, applied, handler } = recorder(() => ({ warnings: ['解除后该账号走本机网络'] }));
    await mount(true, view, handler);
    const text = q('.ntc-body').textContent!;
    expect(text).toContain('当前是本机模式，账号走本机网络。切换到虚拟机模式后才能给账号选节点。');
    expect(qa<HTMLButtonElement>('.ntc-select').every(b => b.disabled)).toBe(true);
    expect(row('account:codex:a1').textContent).toContain('节点未生效');
    expect(row('account:claude:a2').textContent).toContain('走本机网络');
    expect(row('account:claude:a2').querySelector('[aria-label$="更多操作"]')).toBeNull();
    // 没装虚拟机不能测速，节点管理可用
    expect(buttonExact('全部测速').disabled).toBe(true);
    expect(buttonExact('添加节点').disabled).toBe(false);

    await menu(q('[aria-label="工作号的更多操作"]'), '不使用节点');
    expect(pre[0].changes).toEqual([{ op: 'assign', member: memberOf('a1'), nodeId: null }]);
    expect(q('#dialog').textContent).toContain('走本机网络');
    expect(applied).toHaveLength(0);
    click(buttonExact('确认应用'));
    await flush();
    expect(applied).toHaveLength(1);

    click(buttonExact('安装虚拟机'));
    expect(dialogTitle()).toBe('Linux 虚拟机');
    expect(buttonExact('安装', q('#dialog'))).toBeTruthy();
  });

  it('还不支持的账号排在最后，写明原因，没有选择框', async () => {
    const view = makeView();
    view.members = view.members.map(m => (m.label === '工作号'
      ? { ...m, namespaceId: null, locked: '虚拟机里还不能运行', unsupported: '虚拟机里还不能运行' } : m));
    await mount(true, view);
    const accounts = qa('[data-member^="account:"]');
    expect(accounts.at(-1)!.dataset.member).toBe('account:codex:a1');
    expect(accounts.at(-1)!.textContent).toContain('暂不支持');
    expect(accounts.at(-1)!.textContent).toContain('虚拟机里还不能运行');
    expect(accounts.at(-1)!.querySelector('.ntc-select')).toBeNull();
  });

  it('虚拟机模式下没选节点的账号写明不能联网；整页不出现内部说法', async () => {
    const view = makeView();
    view.members = view.members.map(m => (m.label === '新号' ? { ...m, namespaceId: null } : m));
    view.namespaces[0] = { ...view.namespaces[0], state: 'blocked', reason: 'Namespace 接线失败' };
    await mount(true, view);
    expect(row('account:agy:a4').textContent).toContain('选好节点才能联网');
    expect(row('account:codex:a1').textContent).toContain('已断网');
    expect(q('.ntc-body').textContent).not.toMatch(/Namespace|接线|绑定/);
  });

  it('一次粘贴多行：逐行识别提交；失败时内容还在，也不回显服务端细节', async () => {
    let fail = true;
    const pre: any[] = [];
    await mount(true, makeView(), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.preview) {
        pre.push(body);
        return fail ? reply(500, { error: { code: 'INTERNAL', message: '内部细节' } }) : reply(200, makeImpact());
      }
      if (url === TOPOLOGY_ROUTES.apply) {
        state.view = { ...state.view, version: 2, nodes: [...state.view.nodes, makeNode('n-new', '新加的', 'ss')] };
      }
      return reply(200, state.view);
    });
    click(buttonExact('添加节点'));
    await flush();
    const box = q<HTMLTextAreaElement>('.ntc-add__box');
    setInput(box, 'ss://aaa\n\nhttps://sub.example/x\nvless://bbb');
    expect(q('.ntc-add__kind').textContent).toBe('识别到 1 个订阅地址、2 个节点');
    click(buttonExact('添加'));
    await flush();
    expect(pre[0].changes.map((c: any) => [c.op, c.uri ?? c.url])).toEqual([
      ['node.add', 'ss://aaa'], ['subscription.add', 'https://sub.example/x'], ['node.add', 'vless://bbb'],
    ]);
    expect(q<HTMLTextAreaElement>('.ntc-add__box').value).toContain('vless://bbb');
    fail = false;
    click(buttonExact('添加'));
    await flush();
    expect(document.querySelector('.ntc-add__box')).toBeNull();
    expect(document.body.textContent).toContain('新加的');
  });

  it('没有节点时直接给粘贴框', async () => {
    await mount(true, makeView({ nodes: [], subscriptions: [], namespaces: [], members: [] }));
    expect(q('.ntc-first').textContent).toContain('先添加一个节点');
    expect(q('.ntc-add__box')).toBeTruthy();
    expect(document.querySelector('#ntc-nodes')).toBeNull();
  });

  it('全部测速最多同时 3 个，可以停止；期间仍能换节点', async () => {
    const pending: Array<() => void> = [];
    const { pre, handler } = recorder();
    await mount(true, makeView(), (url, body, state) => {
      if (url !== TOPOLOGY_ROUTES.test) return handler(url, body, state);
      return new Promise<Reply>(resolve => {
        pending.push(() => resolve(reply(200, { ...state.view.nodes.find(n => n.id === body.nodeId)!, latencyMs: 7 })));
      });
    });
    click(buttonExact('全部测速'));
    await flush();
    expect(pending).toHaveLength(3);
    expect(q<HTMLButtonElement>('[data-member="account:codex:a1"] .ntc-select').disabled).toBe(false);
    click(buttonByText('停止，还剩 4 个'));
    await flush();
    pending.forEach(done => done());
    await flush();
    expect(pending).toHaveLength(3);
    expect(q('[data-node-row="n-us"]').textContent).toContain('7ms');
    expect(buttonExact('全部测速').disabled).toBe(false);
    await pickNode('n-de', row('account:codex:a1'));
    expect(pre).toHaveLength(1);
  });

  describe('放在点外面就关的窗口里', () => {
    const onClose = vi.fn();
    function Shell() {
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(true, ref, onClose);
      return <div ref={ref}><NetworkTopology active /></div>;
    }
    async function realClick(el: Element) {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        act(() => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })); });
      }
      await flush();
    }
    beforeEach(() => { onClose.mockClear(); });

    it.each([['宽屏弹出框', false], ['竖屏底部弹层', true]])('%s里选节点：提交生效，窗口不关', async (_, narrow) => {
      vi.stubGlobal('matchMedia', () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} }));
      const { applied, handler } = recorder();
      await mount(true, makeView(), handler, <Shell />);
      await realClick(row('account:codex:a1').querySelector('.ntc-select')!);
      expect(!!document.querySelector('.ntc-sheet')).toBe(narrow);
      await realClick(q('[data-node-option="n-de"]'));
      expect(onClose).not.toHaveBeenCalled();
      expect(applied.map(body => body.changes)).toEqual([[{ op: 'assign', member: memberOf('a1'), nodeId: 'n-de' }]]);
    });

    it('节点菜单里点测速：开始测速，窗口不关', async () => {
      const { calls } = await mount(true, makeView(), undefined, <Shell />);
      const trigger = q('[data-node-row="n-us"] [aria-haspopup="menu"]');
      act(() => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
      await flush();
      await realClick(qa('[role="menuitem"]').find(el => el.textContent?.trim() === '测速')!);
      expect(onClose).not.toHaveBeenCalled();
      expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.test).map(c => c.body.nodeId)).toEqual(['n-us']);
    });

    it('弹窗开着按 Esc 只关弹窗，再按才关窗口', async () => {
      localStorage.setItem('cosyee.topology.tab', 'graph');
      await mount(true, makeView(), undefined, <Shell />);
      click(q('#manage'));
      await flush();
      const esc = (el: Element) => act(() => {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      esc(q('#dialog button'));
      await flush();
      expect(document.querySelector('#dialogTitle')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      esc(document.body);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('parseNodeInput：整段配置按一个节点提交，空内容不提交', () => {
    expect(parseNodeInput('  \n ')).toBeNull();
    const clash = '{ name: a, type: ss, server: x }';
    expect(parseNodeInput(clash)?.changes).toEqual([{ op: 'node.add', id: expect.any(String), uri: clash }]);
    expect(parseNodeInput('HTTPS://sub.example/x')?.changes[0].op).toBe('subscription.add');
  });
});
