// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DIRECT_NAMESPACE_ID, TOPOLOGY_ROUTES, type TopologyImpact, type TopologyMemberInfo,
  type TopologyNode, type TopologyView,
} from '@cosyee/shared';
import { NetworkTopology } from './NetworkTopology';
import { buildLayout } from './layout';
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

/** 图上换分组、选分组的面板 */
function choice(label: string) {
  const el = qa<HTMLButtonElement>('.ntc-pop .ntc-choice')
    .find(button => button.querySelector('.ntc-opt__name')?.textContent === label);
  if (!el) throw new Error('missing choice ' + label);
  return el;
}

const popLabel = () => document.querySelector('.ntc-pop')?.getAttribute('aria-label') ?? '';
const toast = () => q('#toast').textContent;
const dialogButtons = () => qa('#dialog .settings-foot button').map(b => b.textContent?.trim());

/** 用键盘打开“更多”菜单，再点其中一项 */
async function menu(trigger: Element, item: string) {
  (trigger as HTMLElement).focus();
  act(() => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await flush();
  const target = qa('[role="menuitem"]').find(el => el.textContent?.trim() === item);
  if (!target) throw new Error('missing menu item ' + item);
  click(target);
  await flush();
}

async function openConfig() {
  click(q('[aria-label="编辑配置"]'));
  await flush();
}

const mountConfig: typeof mount = async (...args) => {
  const result = await mount(...args);
  await openConfig();
  return result;
};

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

const ONLY_DIRECT = '还不能在虚拟机里运行，只能直连';

/** 备用号已直连，DSH 只能直连且还没选 */
function directView(over: Partial<TopologyView> = {}): TopologyView {
  const view = makeView(over);
  view.namespaces.push({ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null, state: 'ok' });
  view.members = view.members.map(m => (m.label === '备用号' ? { ...m, namespaceId: DIRECT_NAMESPACE_ID, active: 1 }
    : m.label === '新号' ? { ...m, namespaceId: null } : m));
  view.members.push({
    member: memberOf('d1', 'dsh'), label: '深度号', groupLabel: 'DeepSeek Harness', icon: 'dsh',
    namespaceId: null, directOnly: ONLY_DIRECT, active: 0,
  });
  return view;
}

const memberOf = (id: string, type = 'codex') => ({ kind: 'account' as const, type, accountId: id });

function press(key: string, el: Element = document.body) {
  act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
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
    expect(host.querySelector('[data-account] button, [id^="pick-"], .system')).toBeNull();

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
    click(host.querySelector('.ntc-top button')!);
    expect(host.querySelector('#ntc-accounts')).toBeNull();
    expect(host.querySelector('[data-group]')).not.toBeNull();
    expect(host.querySelector('.ntc-vm')).toBeNull();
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
    expect(q('[data-account="account:codex:a3"] .sub').textContent).toBe('共用登录态，不能单独移动');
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
      namespaces: base.namespaces.map(ns => ns.id === 'ns-2' ? { ...ns, nodeId: 'n-de' } : ns),
    });
    await mount(true, view);
    const node = q('#node-n-de');
    expect(node.querySelector('.flag')).toBeNull();
    expect(node.querySelector('.city')).toBeNull();
    expect(node.querySelector('.country')?.textContent).toBe('DE');
    expect(node.querySelector('.subline')?.textContent).toBe('德国节点 · vmess');
  });

  it('添加代理类型只在本地生成空分组，不请求服务端', async () => {
    const { calls } = await mount();
    await menu(q('#add-0'), 'Agy');
    expect(qa('.typebox')).toHaveLength(4);
    expect(q('#pick-0-account-agy')).toBeTruthy();
    expect(q('#graph .typebox .blank')?.textContent).toBe('还没选账号');
    expect(calls.filter(call => call.url !== TOPOLOGY_ROUTES.view)).toHaveLength(0);
  });

  it('点击账号换分组：无影响自动应用并提示，提示没有撤销', async () => {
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
    expect(popLabel()).toBe('“资料”的分组');
    click(choice('备用'));
    await flush();
    const changes = [{ op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns-2' }];
    expect(pre).toEqual([{ version: 1, changes }]);
    expect(applied).toEqual([{ version: 1, changes, token: 'preview-token' }]);
    expect(q('#toast').textContent).toContain('资料 已移入 备用');
    expect(document.querySelector('#toast button')).toBeNull();
    expect(q('#move-3').getAttribute('aria-label')).toBe('资料，在分组 备用，切换分组');
    expect(popLabel()).toBe('');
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
    click(q('#pick-0-account-claude'));
    expect(dialogTitle()).toBe('选择 Claude 账号');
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
    expect(settings).toContain('会移动的账号');
    expect(settings).toContain('资料');
    expect(settings).toContain('没选网络 → 备用');
    expect(settings).toContain('锁定号（共用登录，一起更换）');
    expect(document.body.innerHTML).not.toContain('secret-preview-token');
    expect(document.body.textContent).not.toContain('secret-preview-token');
    expect(document.querySelector('#dialog button[type="button"]')).toBeTruthy();
    expect([...document.querySelectorAll('#dialog button')].some(b => b.textContent === '重新预览')).toBe(false);

    click(buttonExact('取消'));
    await flush();
    expect(applied).toHaveLength(0);
    expect(dialogTitle()).toBe('');
    expect(q('#move-3').getAttribute('aria-label')).toBe('资料，不在任何分组，切换分组');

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
      if (url === TOPOLOGY_ROUTES.preview) return reply(200, makeImpact({ blocked: '虚拟机不可用，Namespace 不能切换' }));
      if (url === TOPOLOGY_ROUTES.apply) { applied.push(body); return reply(200, makeView()); }
      throw new Error('unexpected ' + url);
    });
    click(q('#move-3'));
    click(choice('备用'));
    await flush();
    expect(dialogTitle()).toBe('资料 → 备用');
    expect(q('#dialog').textContent).toContain('无法应用');
    expect(q('#dialog').textContent).toContain('虚拟机不可用，分组不能切换');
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
          moves: [{ member: { kind: 'browser', profileId: 'p1' }, label: '资料', from: null, to: 'ns-2' }],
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
              moves: [{ member: { kind: 'browser', profileId: 'p1' }, label: '资料', from: null, to: 'ns-2' }],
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

  it('分组的更多菜单：重命名自动应用，删除要确认；弹窗关掉后焦点回到更多按钮', async () => {
    const { pre, applied, handler } = recorder(body => body.changes[0]?.op === 'namespace.remove'
      ? { sessions: [{ effect: 'stop', sessionId: 's1', kind: 'cli', type: 'codex', accountId: 'a1', running: true }] } : {});
    await mount(true, makeView(), handler);
    await menu(q('#more-0'), '重命名');
    expect(dialogTitle()).toBe('重命名分组');
    expect(q<HTMLInputElement>('#nsName').value).toBe('工作');
    setInput(q<HTMLInputElement>('#nsName'), '工作二');
    submitDialogForm();
    await flush();
    expect(pre[0].changes).toEqual([{ op: 'namespace.rename', id: 'ns-1', name: '工作二' }]);
    expect(applied[0].token).toBe('preview-token');
    expect(toast()).toContain('已将 工作 改名为 工作二');

    await menu(q('#more-0'), '删除分组');
    expect(dialogTitle()).toBe('删除分组 工作，里面的账号会断网，要重新选网络');
    expect(q('#dialog').textContent).toContain('此操作不可撤销');
    click(buttonExact('取消'));
    await flush();
    expect(applied).toHaveLength(1);
    expect(document.activeElement).toBe(q('#more-0'));
  });

  it('点节点卡换节点；同一节点有多个分组时先选分组', async () => {
    const view = makeView();
    view.namespaces[2] = { ...view.namespaces[2], nodeId: 'n-jp' };
    const { pre, handler } = recorder();
    await mount(true, view, handler);
    click(q('#node-n-us'));
    expect(popLabel()).toBe('“工作”的节点');
    click(q('[data-node-option="n-de"]'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'namespace.node', id: 'ns-1', nodeId: 'n-de' }]);

    click(q('#node-n-jp'));
    expect(popLabel()).toBe('给哪个分组换节点');
    click(choice('狮城'));
    await flush();
    expect(popLabel()).toBe('“狮城”的节点');
    click(q('[data-node-option="n-sg"]'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'namespace.node', id: 'ns-3', nodeId: 'n-sg' }]);
  });

  it('分组里的账号能从面板清除网络设置，再次选当前分组不提交', async () => {
    const { pre, handler } = recorder();
    await mount(true, makeView(), handler);
    click(q('#move-0'));
    click(choice('工作'));
    await flush();
    expect(pre).toHaveLength(0);
    click(q('#move-0'));
    click(buttonExact('清除网络设置'));
    await flush();
    expect(pre[0].changes).toEqual([{ op: 'bind', member: memberOf('a1'), namespaceId: null }]);
    expect(toast()).toContain('已清除 工作号 的网络设置');
  });

  it('直连的和没选网络的账号都画在本机框，直连不是一个分组', async () => {
    await mount(true, directView());
    const native = (key: string) => q(`[data-account="${key}"]`).textContent;
    expect(native('account:claude:a2')).toContain('直连 · Claude');
    expect(native('account:agy:a4')).toContain('还没选网络 · Agy');
    expect(qa('.group').map(el => el.dataset.nsId)).toEqual(['ns-1', 'ns-2', 'ns-3']);
    expect(q('.frame.native .note').textContent).toBe('4 个还没选网络');
  });

  it('直连断网时，本机框写明原因', async () => {
    const view = directView();
    view.namespaces = view.namespaces.map(ns => (ns.kind === 'direct' ? { ...ns, state: 'blocked', reason: '本机网络不通，已断网' } : ns));
    await mount(true, view);
    expect(q('.frame.native .note').textContent).toBe('本机网络不通，已断网');
  });

  it('面板里可以把账号改成直连；只能直连的账号只列直连并写明原因', async () => {
    const { pre, handler } = recorder();
    await mount(true, directView(), handler);
    click(q('[data-account="account:codex:a1"] .identity'));
    click(choice('直连'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'bind', member: memberOf('a1'), namespaceId: DIRECT_NAMESPACE_ID }]);
    expect(toast()).toContain('工作号 已改为直连');

    click(q('[data-account="account:dsh:d1"] .identity'));
    expect(qa('.ntc-pop .ntc-choice .ntc-opt__name').map(el => el.textContent)).toEqual(['直连']);
    expect(q('.ntc-pop .ntc-pick__hint').textContent).toBe(ONLY_DIRECT);
  });

  it('虚拟机没运行时不亮线，也不写分组正常', async () => {
    await mount(true, makeView({ vm: { kind: 'wsl2', state: 'stopped', version: '1' } }));
    expect(qa('.lineboard g.active')).toHaveLength(0);
    expect(document.querySelector('.ns-state')).toBeNull();
    expect(q('.frame.proxy .note').textContent).toBe('虚拟机没有运行，暂时不能联网');
  });

  it('齿轮进配置页，返回和 Esc 都回到拓扑图，焦点跟着走', async () => {
    await mount();
    expect(q('.nt-view').hidden).toBe(false);
    expect(document.querySelector('.ntc-body')).toBeNull();
    await openConfig();
    expect(q('.nt-view').hidden).toBe(true);
    expect(q('.ntc-body')).toBeTruthy();
    expect(document.activeElement).toBe(q('.ntc-back'));
    click(q('.ntc-back'));
    await flush();
    expect(q('.nt-view').hidden).toBe(false);
    expect(document.activeElement).toBe(q('[aria-label="编辑配置"]'));
    await openConfig();
    press('Escape');
    await flush();
    expect(document.querySelector('.ntc-body')).toBeNull();
    expect(document.activeElement).toBe(q('[aria-label="编辑配置"]'));
  });

  it('指定账号时直接打开配置页，焦点落在它的网络选择框；没选网络的行标出来', async () => {
    const view = makeView();
    view.members[1]!.namespaceId = null;
    await mount(true, view, undefined, undefined, 'account:claude:a2');
    const row = host!.querySelector<HTMLElement>('[data-member="account:claude:a2"]')!;
    expect(row.classList.contains('is-target')).toBe(true);
    expect(host!.querySelectorAll('.is-target')).toHaveLength(1);
    expect(document.activeElement).toBe(row.querySelector('.ntc-select'));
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

describe('拖动换分组', () => {
  /** jsdom 没有布局，按元素给固定位置：本机框在上，代理框在下，三个分组从左到右 */
  const RECTS: Record<string, [number, number, number, number]> = {
    native: [0, 0, 800, 90], proxy: [0, 100, 800, 300], 'ns-1': [20, 120, 200, 200], 'ns-2': [240, 120, 200, 200], 'ns-3': [460, 120, 200, 200],
    canvas: [0, 0, 1200, 700], 'n-de': [900, 100, 120, 50], 'n-us': [900, 160, 120, 50], 'n-jp': [900, 220, 120, 50], 'n-sg': [900, 280, 120, 50],
  };
  const AT: Record<string, [number, number]> = { native: [100, 40], 'ns-1': [100, 200], 'ns-2': [300, 200], gap: [700, 380], 'n-us': [950, 180], 'n-jp': [950, 240] };
  beforeEach(() => {
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: HTMLElement) {
      const c = this.classList;
      const key = c.contains('group') ? this.dataset.nsId : c.contains('node') ? this.dataset.node
        : c.contains('native') ? 'native' : c.contains('proxy') ? 'proxy' : c.contains('nt-canvas') ? 'canvas' : undefined;
      const r = key && RECTS[key];
      return r ? new DOMRect(...r) : original.call(this);
    });
  });
  const frame = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
  async function drag(el: Element, ...stops: string[]) {
    pointerEvent('pointerdown', el, 1, 1);
    for (const stop of stops) pointerEvent('pointermove', window, ...AT[stop]);
    await frame();
  }
  async function drop(at: string) {
    pointerEvent('pointerup', window, ...AT[at]);
    await flush();
  }
  const ghost = () => document.querySelector('.ghost')?.textContent ?? '';
  const card = (key: string) => q(`[data-account="${key}"] .identity`);

  it('账号拖到另一个分组：标出能放的分组，松手后按换分组提交', async () => {
    const { pre, applied, handler } = recorder();
    await mount(true, makeView(), handler);
    await drag(card('account:codex:a1'), 'ns-2');
    expect(q('.nt-view').classList.contains('dragging')).toBe(true);
    expect(ghost()).toBe('工作号移到“备用”');
    expect(qa('.group.available').map(el => el.dataset.nsId)).toEqual(['ns-2', 'ns-3']);
    expect(qa('.group.targeted').map(el => el.dataset.nsId)).toEqual(['ns-2']);
    await drop('ns-2');
    const changes = [{ op: 'bind', member: memberOf('a1'), namespaceId: 'ns-2' }];
    expect(pre.map(body => body.changes)).toEqual([changes]);
    expect(applied.map(body => body.changes)).toEqual([changes]);
    expect(toast()).toContain('工作号 已移入 备用');
    expect(ghost()).toBe('');
  });

  it('有会话在用时，拖过去也要先确认', async () => {
    const { applied, handler } = recorder(() => ({ sessions: [{ effect: 'stop', sessionId: 's1', kind: 'cli', type: 'codex', accountId: 'a1', running: true }] }));
    await mount(true, makeView(), handler);
    await drag(card('account:codex:a1'), 'ns-2');
    await drop('ns-2');
    expect(dialogTitle()).toBe('工作号 → 备用');
    expect(applied).toHaveLength(0);
  });

  it.each([
    ['分组里的账号拖向本机', 'account:codex:a1', 'native', 'native'],
    ['本机的浏览器拖向代理分组', 'browser:p1', 'ns-2', 'proxy'],
  ])('%s：标出不可放并写明原因，松手不提交', async (_, key, stop, side) => {
    const { pre, handler } = recorder();
    await mount(true, makeView(), handler);
    await drag(card(key), stop);
    expect(q(`.frame.${side}`).classList.contains('denied')).toBe(true);
    expect(ghost()).toContain('跨虚拟机要重新登录，请点它再选分组');
    expect(qa('.group.targeted')).toHaveLength(0);
    await drop(stop);
    expect(pre).toHaveLength(0);
    expect(document.querySelector('.frame.denied')).toBeNull();
  });

  it('只能直连的账号拖向代理分组：写明原因，松手不提交', async () => {
    const { pre, handler } = recorder();
    await mount(true, directView(), handler);
    await drag(card('account:dsh:d1'), 'ns-2');
    expect(ghost()).toContain(ONLY_DIRECT);
    expect(qa('.group.available, .group.targeted')).toHaveLength(0);
    await drop('ns-2');
    expect(pre).toHaveLength(0);
  });

  it('放回原来的分组或空白处不提交', async () => {
    const { pre, handler } = recorder();
    await mount(true, makeView(), handler);
    for (const stop of ['ns-1', 'gap']) {
      await drag(card('account:codex:a1'), stop);
      expect(ghost()).toContain('拖到另一个分组');
      await drop(stop);
    }
    expect(pre).toHaveLength(0);
  });

  it('锁定的账号拖不动，提示原因', async () => {
    const { pre, handler } = recorder();
    await mount(true, makeView(), handler);
    expect(q('[data-account="account:codex:a3"]').querySelector('button')).toBeNull();
    await drag(card('account:codex:a3'), 'ns-2');
    expect(ghost()).toBe('');
    expect(toast()).toBe('锁定号不能移动：共用登录态，不能单独移动');
    await drop('ns-2');
    expect(pre).toHaveLength(0);
  });

  it('网络配置只读时不能拖', async () => {
    await mount(true, makeView({ readOnly: true }));
    await drag(card('account:codex:a1'), 'ns-2');
    expect(ghost()).toBe('');
    expect(toast()).toBe('网络配置只读，不能换分组');
  });

  it('按 Esc 只取消拖动，外层窗口不关', async () => {
    const onClose = vi.fn();
    function Shell() {
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(true, ref, onClose);
      return <div ref={ref}><NetworkTopology active /></div>;
    }
    const { pre, handler } = recorder();
    await mount(true, makeView(), handler, <Shell />);
    await drag(card('account:codex:a1'), 'ns-2');
    press('Escape');
    expect(ghost()).toBe('');
    expect(onClose).not.toHaveBeenCalled();
    await drop('ns-2');
    expect(pre).toHaveLength(0);
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('连接点拖到节点上换节点，当前节点不能放', async () => {
    const { pre, handler } = recorder();
    await mount(true, makeView(), handler);
    await drag(q('#port-0'), 'n-us');
    expect(q('.wire-draft')).toBeTruthy();
    expect(qa('.node.targeted')).toHaveLength(0);
    await drop('n-us');
    expect(pre).toHaveLength(0);
    await drag(q('#port-0'), 'n-jp');
    expect(qa('.node.targeted').map(el => el.dataset.node)).toEqual(['n-jp']);
    await drop('n-jp');
    expect(pre[0].changes).toEqual([{ op: 'namespace.node', id: 'ns-1', nodeId: 'n-jp' }]);
  });
});

describe('虚拟机策略', () => {
  const policy = { idleMinutes: 10, resident: false, activeUses: 2 };
  async function openPolicy(handle: (body: unknown) => Reply) {
    const { calls } = await mount(true, makeView(), (url, body, state) => {
      if (url === '/api/vm-policy') return handle(body);
      return reply(200, state.view);
    });
    click(q('.ntc-vm'));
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
    expect(q('#dialog').textContent).toContain('占用数：3');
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

describe('虚拟机弹窗与只读配置', () => {
  it('顶栏显示状态与进度，弹窗里能关闭和启动', async () => {
    const actions: any[] = [];
    const base = makeView({ vm: { kind: 'wsl2', state: 'running' }, vmSessions: 0 });
    base.members = base.members.map(m => ({ ...m, active: 0 }));
    const { state } = await mount(true, base, (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, state.view);
      if (url === TOPOLOGY_ROUTES.vm) {
        actions.push(body);
        return reply(200, { kind: 'wsl2', state: body.action === 'stop' ? 'stopped' : 'running', version: '1' });
      }
      throw new Error('unexpected ' + url);
    });
    expect(q('.ntc-vm').textContent).toBe('Linux VM · 运行中');
    click(q('.ntc-vm'));
    expect(dialogTitle()).toBe('虚拟机');
    expect(dialogButtons()).toEqual(['取消', '关闭虚拟机']);
    expect(q('#dialog').textContent).not.toContain('会话会断开');
    click(buttonExact('关闭虚拟机', q('#dialog')));
    await flush();
    expect(actions).toEqual([{ action: 'stop' }]);
    expect(q('.ntc-vm').textContent).toBe('Linux VM · 已关闭');
    click(buttonExact('启动虚拟机', q('#dialog')));
    await flush();
    expect(actions.at(-1)).toEqual({ action: 'start' });
    click(q('#dialog [aria-label="关闭"]'));
    await flush();
    expect(dialogTitle()).toBe('');

    await act(async () => {
      socketMock.emit({
        t: 'engine.topology',
        view: { ...state.view, version: state.view.version + 1, vm: { kind: 'wsl2', state: 'installing', progress: 0.42 } },
      });
    });
    expect(q('.ntc-vm').textContent).toBe('Linux VM · 安装中 42%');
  });

  it('旧拓扑没有会话数时，关闭前提示可能断开', async () => {
    await mount(true, makeView());
    click(q('.ntc-vm'));
    expect(q('#dialog').textContent).toContain('关闭后，正在使用虚拟机的会话可能会断开。');
  });

  it('有会话在用时，关闭前写明会断开几个', async () => {
    await mount(true, makeView({ vmSessions: 1 }));
    click(q('.ntc-vm'));
    expect(q('#dialog').textContent).toContain('关闭后，1 个正在用的会话会断开。');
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
  ] as const)('只读配置下虚拟机 %o：操作为 %s', async (vm, label, text) => {
    const actions: any[] = [];
    await mount(true, makeView({ readOnly: true, hostName: 'my-pc', vm: { kind: 'wsl2', ...vm } }), (url, body, state) => {
      if (url !== TOPOLOGY_ROUTES.vm) return reply(200, state.view);
      actions.push(body);
      return reply(200, { kind: 'wsl2', state: 'stopped', version: '1' });
    });
    click(q('.ntc-vm'));
    expect(q('#dialog').textContent).toContain(text);
    expect(dialogButtons()).toEqual(label ? ['取消', label] : []);
    if (!label) return;
    click(buttonExact(label, q('#dialog')));
    await flush();
    expect(actions).toEqual([{ action: 'install' }]);
    expect(q('#dialog').textContent).toContain('已经装好');
  });

  it('平台不支持虚拟机时写明原因，没有操作按钮', async () => {
    await mount(true, makeView({ vm: { kind: 'none', state: 'unsupported', reason: '仅支持 Windows 与 macOS' } }));
    expect(q('.ntc-vm').textContent).toBe('Linux VM · 不可用');
    click(q('.ntc-vm'));
    expect(q('#dialog').textContent).toContain('仅支持 Windows 与 macOS');
    expect(dialogButtons()).toEqual([]);
  });

  it('只读配置只留解除绑定，必须经确认框；账号不逐个重复锁定原因', async () => {
    const locked = '未启用虚拟机执行环境';
    const view = makeView({
      readOnly: true,
      members: [
        { member: memberOf('a1'), label: '工作号', groupLabel: 'Codex', icon: 'codex', namespaceId: 'ns-1', locked, unbindOnly: true, active: 0 },
        { member: memberOf('a2', 'claude'), label: '直连号', groupLabel: 'Claude', icon: 'claude', namespaceId: null, locked, active: 0 },
      ],
    });
    const { pre, applied, handler } = recorder(() => ({
      warnings: ['解除后该账号走本机网络'], moves: [{ member: memberOf('a1'), label: '工作号', from: 'ns-1', to: null }],
    }));
    await mount(true, view, handler);
    for (const gone of ['#create', '[id^="more-"]', '[id^="add-"]', '[id^="pick-"]', '.jack']) expect(document.querySelector(gone), gone).toBeNull();
    expect(q<HTMLButtonElement>('#node-n-us').disabled).toBe(true);
    expect(q('[data-account="account:claude:a2"]').querySelector('button')).toBeNull();
    expect(q('#graph').textContent).not.toContain(locked);

    click(q('#unbind-0'));
    await flush();
    expect(pre).toHaveLength(1);
    expect(applied).toHaveLength(0);
    expect(dialogTitle()).toBe('工作号 → 本机网络');
    expect(q('#dialog').textContent).toContain('不使用节点后该账号走本机网络');
    click(buttonExact('确认应用'));
    await flush();
    expect(applied.map(body => body.changes)).toEqual([[{ op: 'bind', member: memberOf('a1'), namespaceId: null }]]);
  });
});

describe('配置页', () => {
  const row = (key: string) => q(`[data-member="${key}"]`);

  it('管理节点：测速、改名、删除时必须选替换节点、导入旧代理', async () => {
    const { pre, applied, handler } = recorder();
    await mountConfig(true, makeView(), (url, body, state) => {
      if (url === TOPOLOGY_ROUTES.test) return reply(200, { ...state.view.nodes.find(n => n.id === body.nodeId)!, latencyMs: 12 });
      return handler(url, body, state);
    });
    const node = (id: string) => q(`[data-node-row="${id}"] [aria-haspopup="menu"]`);
    await menu(node('n-us'), '测速');
    expect(q('[data-node-row="n-us"]').textContent).toContain('12ms');

    await menu(node('n-jp'), '改名');
    expect(dialogTitle()).toBe('重命名节点');
    setInput(q<HTMLInputElement>('#nodeName'), '东京新节点');
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'node.rename', id: 'n-jp', name: '东京新节点' }]);

    await menu(node('n-us'), '删除节点');
    expect(dialogTitle()).toBe('删除节点');
    expect(q('#dialog').textContent).toContain('仍有 2 个账号在使用');
    const before = pre.length;
    submitDialogForm();
    expect(pre).toHaveLength(before);
    expect(q('#dialog #err').textContent).toBe('请选择替换节点，或选“不换，直接断网”');
    await pickNode('n-jp', q('#dialog'));
    submitDialogForm();
    await flush();
    const removal = [{ op: 'node.remove', id: 'n-us', replaceWith: 'n-jp' }];
    expect(pre.at(-1).changes).toEqual(removal);
    expect(dialogTitle()).toBe('删除节点 旧金山节点，改用 东京节点');
    click(buttonExact('确认应用'));
    await flush();
    expect(applied.at(-1).changes).toEqual(removal);

    click(buttonExact('导入'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'legacy.import' }]);
    expect(toast()).toContain('已导入旧内置代理');
  });

  it('管理订阅：更新，删除时要选替换节点', async () => {
    const { pre, applied, handler } = recorder();
    await mountConfig(true, makeView(), handler);
    click(q('[aria-label="更新机场"]'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'subscription.refresh', id: 'sub-1' }]);

    await menu(q('[aria-label="机场的更多操作"]'), '删除订阅');
    expect(q('#dialog').textContent).toContain('仍有 1 个账号在使用其中的节点');
    await pickNode('n-us', q('#dialog'));
    submitDialogForm();
    await flush();
    const removal = [{ op: 'subscription.remove', id: 'sub-1', replaceWith: 'n-us' }];
    expect(pre.at(-1).changes).toEqual(removal);
    click(buttonExact('确认应用'));
    await flush();
    expect(applied.at(-1).changes).toEqual(removal);
  });

  it('管理分组：换节点、改名、选择账号、新建、删除', async () => {
    const { pre, applied, handler } = recorder();
    await mountConfig(true, makeView(), handler);
    const group = q('[data-group="ns-1"]');
    const more = '[aria-label="分组 工作 的更多操作"]';
    expect(group.textContent).toContain('工作号、备用号');
    await pickNode('n-de', group);
    expect(pre.at(-1).changes).toEqual([{ op: 'namespace.node', id: 'ns-1', nodeId: 'n-de' }]);

    await menu(q(more), '改名');
    setInput(q<HTMLInputElement>('#nsName'), '工作二');
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'namespace.rename', id: 'ns-1', name: '工作二' }]);

    await menu(q(more), '选择账号');
    expect(dialogTitle()).toBe('选择账号');
    // 列出全部账号和浏览器，锁定的勾不了
    expect(qa('#dialog input[type="checkbox"]')).toHaveLength(5);
    expect(qa('#dialog input:disabled')).toHaveLength(1);
    click(qa('#dialog label').find(el => el.textContent?.includes('资料'))!.querySelector('input')!);
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns-1' }]);

    click(buttonExact('新建分组'));
    setInput(q<HTMLInputElement>('#nsName'), '工作');
    submitDialogForm();
    expect(q('#dialog #err').textContent).toBe('名称已存在');
    setInput(q<HTMLInputElement>('#nsName'), '新组');
    await pickNode('n-sg', q('#dialog'));
    submitDialogForm();
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'namespace.create', id: expect.any(String), name: '新组', nodeId: 'n-sg' }]);

    const count = applied.length;
    await menu(q(more), '删除分组');
    expect(q('#dialog').textContent).toContain('此操作不可撤销');
    expect(applied).toHaveLength(count);
    click(buttonExact('确认应用'));
    await flush();
    expect(applied.at(-1).changes).toEqual([{ op: 'namespace.remove', id: 'ns-1' }]);
  });

  it('选节点时可以按名称、地区搜索', async () => {
    await mountConfig();
    click(row('account:codex:a1').querySelector('.ntc-select')!);
    await flush();
    const options = () => qa('[data-node-option]').map(el => el.dataset.nodeOption);
    expect(options()).toHaveLength(4);
    setInput(q<HTMLInputElement>('[aria-label="搜索节点"]'), '东京');
    expect(options()).toEqual(['n-jp']);
    setInput(q<HTMLInputElement>('[aria-label="搜索节点"]'), '没有这个');
    expect(q('.ntc-pick__none').textContent).toBe('没有匹配的节点');
  });

  it('可以选直连：只提交 direct，再选一次不提交', async () => {
    const { pre, applied, handler } = recorder();
    await mountConfig(true, directView(), handler);
    const pickDirect = async (key: string) => {
      click(row(key).querySelector('.ntc-select')!);
      await flush();
      click(q('[data-direct-option]'));
      await flush();
    };
    await pickDirect('account:codex:a1');
    const changes = [{ op: 'assign', member: memberOf('a1'), direct: true }];
    expect(pre).toEqual([{ version: 1, changes }]);
    expect(applied).toHaveLength(1);
    expect(toast()).toContain('工作号已改为直连');
    expect(row('account:claude:a2').textContent).toContain('用这台电脑的网络');
    expect(row('account:claude:a2').querySelector('.ntc-select')!.textContent).toBe('直连');
    await pickDirect('account:claude:a2');
    expect(pre).toHaveLength(1);
    // 直连不是可以改名、换节点的分组
    expect(qa('[data-group]').map(el => el.dataset.group)).toEqual(['ns-1', 'ns-2', 'ns-3']);
  });

  it('还没选网络时直接回车选第一个节点，不会选成直连；搜“直连”能找到', async () => {
    const { pre, handler } = recorder();
    await mountConfig(true, directView(), handler);
    const open = async () => {
      click(row('account:agy:a4').querySelector('.ntc-select')!);
      await flush();
      return q<HTMLInputElement>('[aria-label="搜索节点"]');
    };
    const first = (await open(), qa('[data-node-option]')[0].dataset.nodeOption);
    press('Enter', q('[aria-label="搜索节点"]'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'assign', member: memberOf('a4', 'agy'), nodeId: first }]);

    setInput(await open(), '直连');
    expect(qa('[data-node-option]')).toHaveLength(0);
    expect(document.querySelector('.ntc-pick__none')).toBeNull();
    press('Enter', q('[aria-label="搜索节点"]'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'assign', member: memberOf('a4', 'agy'), direct: true }]);
  });

  it('只能直连的账号：选择框只有直连并写明原因，也不能勾进分组', async () => {
    const { pre, handler } = recorder();
    await mountConfig(true, directView(), handler);
    expect(row('account:dsh:d1').textContent).toContain(ONLY_DIRECT);
    click(row('account:dsh:d1').querySelector('.ntc-select')!);
    await flush();
    expect(document.querySelector('[data-node-option]')).toBeNull();
    expect(q('.ntc-pick__hint').textContent).toBe(ONLY_DIRECT);
    click(q('[data-choice="direct"]'));
    await flush();
    expect(pre.at(-1).changes).toEqual([{ op: 'assign', member: memberOf('d1', 'dsh'), direct: true }]);

    await menu(q('[aria-label="分组 工作 的更多操作"]'), '选择账号');
    const label = qa('#dialog label').find(el => el.textContent?.includes('深度号'))!;
    expect(label.querySelector('input')!.disabled).toBe(true);
    expect(label.textContent).toContain(ONLY_DIRECT);
  });

  it('给账号换节点：没有影响时直接生效，只提交 assign', async () => {
    const { pre, applied, handler } = recorder();
    await mountConfig(true, makeView(), handler);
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
    await mountConfig(true, view, handler);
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

  it('只读配置不能选网络并说明原因，残留设置可以清掉，未装虚拟机时给安装入口', async () => {
    const view = makeView({ readOnly: true, hostName: 'my-pc', vm: { kind: 'wsl2', state: 'missing' } });
    view.members = view.members.map(m => (m.label === '工作号' ? { ...m, locked: '网络配置只读', unbindOnly: true } : { ...m, namespaceId: null }));
    const { pre, applied, handler } = recorder(() => ({ warnings: ['解除后该账号走本机网络'] }));
    await mountConfig(true, view, handler);
    const text = q('.ntc-body').textContent!;
    expect(text).toContain('虚拟机执行环境不可用，网络配置只读。请检查虚拟机状态后重启 Cosyee。');
    expect(qa<HTMLButtonElement>('.ntc-select').every(b => b.disabled)).toBe(true);
    expect(row('account:codex:a1').textContent).toContain('网络设置未生效');
    expect(row('account:claude:a2').textContent).toContain('走本机网络');
    expect(row('account:claude:a2').querySelector('[aria-label$="更多操作"]')).toBeNull();
    // 没装虚拟机不能测速，节点管理可用
    expect(buttonExact('全部测速').disabled).toBe(true);
    expect(buttonExact('添加节点').disabled).toBe(false);

    await menu(q('[aria-label="工作号的更多操作"]'), '清除网络设置');
    expect(pre[0].changes).toEqual([{ op: 'assign', member: memberOf('a1'), nodeId: null }]);
    expect(q('#dialog').textContent).toContain('走本机网络');
    expect(applied).toHaveLength(0);
    click(buttonExact('确认应用'));
    await flush();
    expect(applied).toHaveLength(1);

    click(buttonExact('安装虚拟机'));
    expect(dialogTitle()).toBe('虚拟机');
    expect(buttonExact('安装', q('#dialog'))).toBeTruthy();
  });

  it('虚拟机不可用时写真实原因，不说成走本机网络，也不给必然失败的操作', async () => {
    const problem = '虚拟机打不开：仅允许专用引擎发行版';
    const view = makeView({ readOnly: true, blocked: problem, vm: { kind: 'none', state: 'unsupported', reason: problem } });
    view.nodes = [];
    view.members = view.members.map(m => ({ ...m, locked: problem }));
    await mountConfig(true, view);
    const text = q('.ntc-body').textContent!;
    expect(text).toContain(`网络配置只读：${problem}。处理后请重启 Cosyee`);
    expect(text).not.toMatch(/本机模式|走本机网络|先添加一个节点/);
    expect(row('account:codex:a1').textContent).toContain('不能联网');
    expect(row('account:claude:a2').textContent).toContain('不能联网');
    expect(qa<HTMLButtonElement>('.ntc-select').every(b => b.disabled)).toBe(true);
    expect(qa('[data-member] [aria-label$="更多操作"]')).toHaveLength(0);
    expect(q('.nt-canvas').textContent).not.toMatch(/本机模式|走本机网络|切换到虚拟机模式/);
  });

  it('还不支持的账号排在最后，写明原因，没有选择框', async () => {
    const view = makeView();
    view.members = view.members.map(m => (m.label === '工作号'
      ? { ...m, namespaceId: null, locked: '虚拟机里还不能运行', unsupported: '虚拟机里还不能运行' } : m));
    await mountConfig(true, view);
    const accounts = qa('[data-member^="account:"]');
    expect(accounts.at(-1)!.dataset.member).toBe('account:codex:a1');
    expect(accounts.at(-1)!.textContent).toContain('暂不支持');
    expect(accounts.at(-1)!.textContent).toContain('虚拟机里还不能运行');
    expect(accounts.at(-1)!.querySelector('.ntc-select')).toBeNull();
  });

  it('没选网络的虚拟机账号写明不能联网；整页不出现内部说法', async () => {
    const view = makeView();
    view.members = view.members.map(m => (m.label === '新号' ? { ...m, namespaceId: null } : m));
    view.namespaces[0] = { ...view.namespaces[0], state: 'blocked', reason: 'Namespace 接线失败' };
    await mountConfig(true, view);
    expect(row('account:agy:a4').textContent).toContain('选好才能联网');
    expect(row('account:codex:a1').textContent).toContain('已断网');
    expect(q('.ntc-body').textContent).not.toMatch(/Namespace|接线|绑定/);
  });

  it('一次粘贴多行：逐行识别提交；失败时内容还在，也不回显服务端细节；加完后页面不留链接', async () => {
    let fail = true;
    const pre: any[] = [];
    await mountConfig(true, makeView(), (url, body, state) => {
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
    expect(document.body.textContent).not.toContain('内部细节');
    fail = false;
    click(buttonExact('添加'));
    await flush();
    expect(document.querySelector('.ntc-add__box')).toBeNull();
    expect(document.body.textContent).toContain('新加的');
    expect(document.documentElement.innerHTML).not.toMatch(/ss:\/\/aaa|sub\.example|vless:\/\/bbb/);
  });

  it('没有节点时直接给粘贴框', async () => {
    await mountConfig(true, makeView({ nodes: [], subscriptions: [], namespaces: [], members: [] }));
    expect(q('.ntc-first').textContent).toContain('先添加一个节点');
    expect(q('.ntc-add__box')).toBeTruthy();
    expect(document.querySelector('#ntc-nodes')).toBeNull();
  });

  it('全部测速最多同时 3 个，可以停止；期间仍能换节点', async () => {
    const pending: Array<() => void> = [];
    const { pre, handler } = recorder();
    await mountConfig(true, makeView(), (url, body, state) => {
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
      await mountConfig(true, makeView(), handler, <Shell />);
      await realClick(row('account:codex:a1').querySelector('.ntc-select')!);
      expect(!!document.querySelector('.ntc-sheet')).toBe(narrow);
      await realClick(q('[data-node-option="n-de"]'));
      expect(onClose).not.toHaveBeenCalled();
      expect(applied.map(body => body.changes)).toEqual([[{ op: 'assign', member: memberOf('a1'), nodeId: 'n-de' }]]);
    });

    it('节点菜单里点测速：开始测速，窗口不关', async () => {
      const { calls } = await mountConfig(true, makeView(), undefined, <Shell />);
      const trigger = q('[data-node-row="n-us"] [aria-haspopup="menu"]');
      act(() => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
      await flush();
      await realClick(qa('[role="menuitem"]').find(el => el.textContent?.trim() === '测速')!);
      expect(onClose).not.toHaveBeenCalled();
      expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.test).map(c => c.body.nodeId)).toEqual(['n-us']);
    });

    it('弹窗开着按 Esc 只关弹窗，再按才关窗口', async () => {
      await mount(true, makeView(), undefined, <Shell />);
      click(q('.ntc-vm'));
      await flush();
      press('Escape', q('#dialog button'));
      await flush();
      expect(document.querySelector('#dialogTitle')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      press('Escape');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('配置页按 Esc 先回拓扑图，点窗口外面直接关窗口', async () => {
      await mountConfig(true, makeView(), undefined, <Shell />);
      press('Escape');
      await flush();
      expect(document.querySelector('.ntc-body')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      await openConfig();
      await realClick(document.body);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.querySelector('.ntc-body')).toBeTruthy();
    });
  });

  it('parseNodeInput：整段配置按一个节点提交，空内容不提交', () => {
    expect(parseNodeInput('  \n ')).toBeNull();
    const clash = '{ name: a, type: ss, server: x }';
    expect(parseNodeInput(clash)?.changes).toEqual([{ op: 'node.add', id: expect.any(String), uri: clash }]);
    expect(parseNodeInput('HTTPS://sub.example/x')?.changes[0].op).toBe('subscription.add');
  });
});