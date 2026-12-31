// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DIRECT_NAMESPACE_ID, TOPOLOGY_ROUTES, type TopologyImpact, type TopologyMemberInfo,
  type TopologyNode, type TopologyView,
} from '@cosyee/shared';
import { NetworkTopology } from './NetworkTopology';
import { buildLayout } from './layout';
import { parseNodeInput } from './AddNodeDialog';
import { VmPolicyForm } from './dialogs';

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
vi.mock('../../../core/api', async importOriginal => ({ ...await importOriginal<typeof import('../../../core/api')>(), socket: socketMock }));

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

beforeEach(() => {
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
  focusMember?: string,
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
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body, text: async () => JSON.stringify(r.body) };
  });
  vi.stubGlobal('fetch', fetchFn);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node ?? <NetworkTopology active={active} focusMember={focusMember} />));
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
  function instanceView() {
    const view = makeView();
    view.namespaces.push({ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null, state: 'ok' });
    view.members.push({
      member: { kind: 'account', type: 'codex', accountId: 'a5' }, label: '直连号', groupLabel: 'Codex',
      icon: 'codex', namespaceId: DIRECT_NAMESPACE_ID, active: 0,
    });
    return view;
  }

  it.each([[900, 360, false], [670, 420, true], [430, 460, true]] as const)(
    '实例图 %i×%i 按账号和分组连线，停机后所有路径熄灭', (w, h, upright) => {
      const view = instanceView();
      for (const count of [1, 2]) {
        if (count === 2) view.members.push({
          member: { kind: 'account', type: 'codex', accountId: 'a6' }, label: '另一直连号', groupLabel: 'Codex',
          icon: 'codex', namespaceId: DIRECT_NAMESPACE_ID, active: 1,
        });
        const graph = buildLayout(view, w, h, {}, true, upright);
        const edges = graph.paths.map(p => p.id);
        expect(graph.direct).toHaveLength(count + 2); // 另有一个未选账号和一个未绑定的浏览器身份
        expect(graph.direct.filter(row => row.info.namespaceId === DIRECT_NAMESPACE_ID)).toHaveLength(count);
        for (const row of graph.direct) {
          expect(edges.includes(`direct-${row.index}`)).toBe(row.info.namespaceId === DIRECT_NAMESPACE_ID);
          expect(edges).not.toContain(`account-${row.index}`);
        }
        expect(graph.groups.map(z => z.ns.id).sort()).toEqual(['ns-1', 'ns-2', 'ns-3']);
        expect(graph.groups.flatMap(z => z.rows)).toHaveLength(3);
        for (const z of graph.groups) {
          for (const row of z.rows) {
            expect(row.info.namespaceId).toBe(z.ns.id);
            expect(edges).toContain(`account-${row.index}`);
          }
          expect(edges).toContain(`namespace-${z.n}`);
          expect(graph.nodes.some(node => node.node.id === z.ns.nodeId && node.owners.includes(z.n))).toBe(true);
        }
        expect(graph.paths.some(p => p.active)).toBe(true);
        const stopped = buildLayout({ ...view, vm: { ...view.vm, state: 'stopped' } }, w, h, {}, true, upright);
        expect(stopped.paths.some(p => p.active)).toBe(false);
      }
    },
  );

  it('实例图只读账号，线路配置与请求限定到这台机器', async () => {
    const view = instanceView();
    const { host, calls } = await mount(true, view, () => reply(200, view), <NetworkTopology active vmId="a/b" />);
    expect(calls.map(call => call.url)).toEqual([`${TOPOLOGY_ROUTES.view}?vmId=a%2Fb`]);
    expect(host.querySelector('[data-account]')).not.toBeNull();
    expect(host.querySelector('[data-account^="account:"] button, [id^="pick-"], .system')).toBeNull();

    expect(host.querySelector('.frame.native')).not.toBeNull();
    expect(host.querySelector('.frame.proxy')).not.toBeNull();
    for (const id of ['ns-1', 'ns-2', 'ns-3']) {
      expect(host.querySelectorAll(`[data-ns-id="${id}"]`)).toHaveLength(1);
    }
    for (const key of ['codex:a1', 'claude:a2', 'codex:a3', 'agy:a4', 'codex:a5']) {
      expect(host.querySelectorAll(`[data-account="account:${key}"]`)).toHaveLength(1);
    }
    expect(q('[data-account="account:codex:a1"]').parentElement).toBe(q('[data-ns-id="ns-1"]').parentElement);

    const node = q('#node-n-us');
    expect(node.querySelector('.flag')).not.toBeNull();
    expect(node.querySelector('.city')).not.toBeNull();
    expect(node.querySelector('.country')?.textContent).toContain('旧金山');
    pointerEvent('pointerover', node, 0, 0);
    expect(q('#graph > [role="tooltip"]').textContent).toBe('旧金山节点 · ss');
    pointerEvent('pointerout', node, 0, 0);
    expect(host.querySelector('[role="tooltip"]')).toBeNull();
    expect(host.textContent).not.toMatch(/管理线路|选择账号|换节点|添加节点|导入旧代理/);
    expect(host.querySelector('[aria-label*="换节点"]')).toBeNull();
  });

  it('高亮指定账号，只允许浏览器身份选择线路', async () => {
    const { calls } = await mount(true, makeView(), undefined, undefined, 'account:codex:a1');
    expect(q('.is-focused').getAttribute('data-account')).toBe('account:codex:a1');
    click(q('[data-account="browser:p1"] button'));
    await flush();
    click(q('[data-node-option="n-us"]'));
    await flush();
    expect(calls.find(c => c.url === TOPOLOGY_ROUTES.preview)?.body.changes).toEqual([{ op: 'assign', member: { kind: 'browser', profileId: 'p1' }, nodeId: 'n-us' }]);
  });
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
    expect(qa('.sessions').map(el => el.textContent)).toEqual(expect.arrayContaining(['2 会话', '1 页签', '0 会话']));
    expect(new Set(qa('.status').map(el => el.textContent))).toEqual(new Set(['运行中', '空闲']));
    expect(q('#node-n-us .country').textContent).toBe('美国 · 旧金山');
    expect(q('#node-n-us .subline').textContent).toBe('旧金山节点 · ss');
    expect(q('#node-n-sg .country').textContent).toBe('新加坡');
    expect(q('#node-n-us .city')).toBeTruthy();
    // 图上不出现内部说法，也没有接线管理入口
    expect(q('.ntc').textContent).not.toMatch(/Namespace|接线/);
    expect(qa('#graph .flag')).toHaveLength(3);
    const groupTops = qa('.group').map(el => Number.parseFloat(el.style.top));
    expect(groupTops.every(top => top > 0)).toBe(true);
    expect(new Set(groupTops).size).toBe(groupTops.length);

    await rerender(false);
    expect(q('.nt-root')).toBeTruthy();
    expect(q('.ntc').hidden).toBe(true);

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

  it('未匹配国旗的出口使用地球兜底且不编造城市，仍显示名称与协议', async () => {
    const base = makeView();
    const view = makeView({
      nodes: base.nodes.map(n => n.id === 'n-de' ? { ...n, exit: { ...BASE_EXIT, country: 'ZZ' } } : n),
      namespaces: base.namespaces.map(ns => ns.id === 'ns-2' ? { ...ns, nodeId: 'n-de' } : ns),
    });
    await mount(true, view);
    const node = q('#node-n-de');
    expect(node.querySelector('.flag')).toBeNull();
    expect(node.querySelector('.city')).toBeNull();
    expect(node.querySelector('.country')?.textContent).toBe('ZZ');
    expect(node.querySelector('.place svg ellipse')).not.toBeNull();
    expect(node.querySelector('.subline')?.textContent).toBe('德国节点 · vmess');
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

describe('虚拟机策略', () => {
  const policy = { idleMinutes: 10, resident: false, activeUses: 2 };
  async function openPolicy(handle: (body: unknown) => Reply) {
    const { calls } = await mount(true, makeView(), (url, body, state) => {
      if (url === '/api/vm-policy') return handle(body);
      return reply(200, state.view);
    }, <div id="dialog"><VmPolicyForm /></div>);
    await flush();
    return calls;
  }
  const minutes = () => q<HTMLInputElement>('#dialog input[type="number"]');
  const save = () => buttonExact('保存', q('#dialog'));

  it.each([
    [{}, '无法读取虚拟机策略'],
    [{ error: '无法读取虚拟机策略，请检查 engine-vm.json' }, '无法读取虚拟机策略，请检查 engine-vm.json'],
  ])('读取失败显示服务端原因，可重试 %#', async (body, message) => {
    let tries = 0;
    await openPolicy(() => ++tries === 1 ? reply(503, body) : reply(200, policy));
    expect(q('#dialog [role="alert"]').textContent).toBe(message);
    click(buttonExact('重试读取'));
    await flush();
    expect(minutes().value).toBe('10');
  });

  it('只提交修改后的策略，保存后恢复禁用', async () => {
    const calls = await openPolicy(body => reply(200, body ? { idleMinutes: 20, resident: true, activeUses: 3 } : policy));
    expect(save().disabled).toBe(true);
    setInput(minutes(), '20');
    click(q('#dialog [role="switch"]'));
    click(save());
    await flush();
    expect(calls.at(-1)).toEqual({ url: '/api/vm-policy', method: 'PUT', body: { idleMinutes: 20, resident: true } });
    expect(minutes().value).toBe('20');
    expect(save().disabled).toBe(true);
  });

  it('保存失败显示服务端原因，保留修改', async () => {
    await openPolicy(body => body ? reply(409, { error: '策略正在写入' }) : reply(200, policy));
    setInput(minutes(), '30');
    click(save());
    await flush();
    expect(q('#dialog [role="alert"]').textContent).toBe('策略正在写入');
    expect(minutes().value).toBe('30');
    expect(save().disabled).toBe(false);
  });

  it('越界、非整数和空值都不能提交', async () => {
    const calls = await openPolicy(() => reply(200, policy));
    for (const value of ['0', '1441', '1.5', '']) {
      setInput(minutes(), value);
      expect(save().disabled).toBe(true);
      expect(q('#dialog [role="alert"]').textContent).toContain('1 至 1440');
    }
    expect(calls.some(c => c.method === 'PUT')).toBe(false);
  });
});

  it('parseNodeInput：整段配置按一个节点提交，空内容不提交', () => {
    expect(parseNodeInput('  \n ')).toBeNull();
    const clash = '{ name: a, type: ss, server: x }';
    expect(parseNodeInput(clash)?.changes).toEqual([{ op: 'node.add', id: expect.any(String), uri: clash }]);
    expect(parseNodeInput('HTTPS://sub.example/x')?.changes[0].op).toBe('subscription.add');
  });
