// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REQUIRED_CAPS, type EngineDescriptor, type EngineSessionView } from '@cosyee/shared';
import { DraftEnginePicker } from '../ui/composer/DraftEnginePicker';
import { EngineResources, EngineSessionPanel } from './EngineSessionPanel';
import { openSelect } from '../ui/kit/selectTestUtils';
import { useEngineCatalog, useEngineSession } from './queries';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const capabilities = REQUIRED_CAPS.map((id) => ({ id, version: 1 }));
const descriptor = (type: string, extra: Partial<EngineDescriptor> = {}): EngineDescriptor => ({
  type, label: type, icon: type, contractVersion: 1, machine: 'local', available: true, capabilities, ...extra,
});
const view: EngineSessionView = {
  info: {
    sessionId: 's', account: { machine: 'local', type: 'pi', accountId: 'a' }, cwd: '/p', kind: 'chat', status: 'idle',
    model: 'x', effort: '', createdAt: 1, lastActiveAt: 1, resumable: true, epoch: 'a', lastSeq: 1,
    egress: { mode: 'proxy', state: 'ok', label: '工作区' },
  },
  capabilities,
};

let root: Root;
let host: HTMLDivElement;
const http = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.stubGlobal('fetch', http.mockReset());
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const render = (node: ReactNode) => act(async () => root.render(node));
const trigger = () => host.querySelector<HTMLElement>('[aria-label="会话引擎"]')!;
const items = () => [...host.querySelectorAll<HTMLButtonElement>('.ui-seg__item')];
/** 打开下拉，返回各项的文字（名称与原因）和是否禁用 */
const options = async () => {
  await openSelect(trigger());
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .map((el) => [el.textContent, el.getAttribute('aria-disabled') === 'true']);
};
const LOCKED = [['CodeBuddy需要先开启新引擎', true], ['DeepSeek Harness需要先开启新引擎', true], ['Kiro CLI需要先开启新引擎', true]];

function Surface({ on, showMcp }: { on: boolean; showMcp?: boolean }) {
  const catalog = useEngineCatalog(on);
  const session = useEngineSession(on ? 's' : undefined);
  return <>
    <DraftEnginePicker value="claude" onChange={() => {}} engines={catalog.data} />
    <EngineSessionPanel session={session} showMcp={showMcp} />
    <button id="reload" onClick={session.reload} />
  </>;
}

it('新引擎关闭时不发请求；原有四种可选，只有新引擎能启动的三种写明原因', async () => {
  await render(<DraftEnginePicker value="claude" onChange={() => {}} />);
  const alone = await options();
  expect(alone).toEqual([['Claude', false], ['Agy', false], ['Codex', false], ['Pi', false], ...LOCKED]);
  act(() => root.unmount());
  root = createRoot(host);
  await render(<Surface on={false} />);
  expect(await options()).toEqual(alone);
  expect(host.querySelector('.engine-session')).toBeNull();
  expect(http).not.toHaveBeenCalled();
});

it('旧服务端的目录格式按没有目录处理，会话 404 时隐藏，之后可重新读取', async () => {
  http.mockImplementation(async (url) => url === '/api/engines?v=2'
    ? Response.json({ claude: { available: false } }) : new Response(null, { status: 404 }));
  await render(<Surface on />);
  expect(await options()).toEqual([['Claude', false], ['Agy', false], ['Codex', false], ['Pi', false], ...LOCKED]);
  expect(host.querySelector('.engine-session')).toBeNull();
  http.mockImplementation(async () => Response.json(view));
  await act(async () => host.querySelector<HTMLElement>('#reload')!.click());
  expect(host.textContent).toContain('代理 · 工作区 · 正常');
});

it('会话读取失败显示原因并可重试，不影响选择器', async () => {
  http.mockImplementation(async (url) => url === '/api/engines?v=2'
    ? Response.json([descriptor('claude')]) : Response.json({ error: { message: '引擎无响应' } }, { status: 503 }));
  await render(<Surface on />);
  expect(host.querySelector('.engine-session')!.textContent).toContain('引擎无响应');
  http.mockImplementation(async () => Response.json(view));
  await act(async () => host.querySelector<HTMLElement>('.engine-session button')!.click());
  expect(host.textContent).toContain('正常');
});

it('同会话刷新 MCP，忽略晚回包；切会话清旧值，隐藏后不再请求', async () => {
  const panel = (refreshKey: number, sessionId = 's', showMcp = true) => render(
    <EngineSessionPanel refreshKey={refreshKey} showMcp={showMcp} session={{
      data: { ...view, info: { ...view.info, sessionId } }, missing: false, reload: vi.fn(), error: undefined,
    }} />);
  const list = (name: string) => Response.json([{ name, source: 'user', state: 'connected', toolIds: [] }]);
  let finish!: (r: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(async () => list('new-server'))
    .mockImplementationOnce(async () => new Response(null, { status: 503 }));
  await panel(0);
  await panel(0);
  expect(http).toHaveBeenCalledTimes(1);
  await panel(1);
  expect(http.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(list('old-server')));
  expect(host.textContent).toContain('new-server');
  expect(host.textContent).not.toContain('old-server');
  await panel(1, 'other');
  expect(host.textContent).not.toContain('new-server');
  expect(host.textContent).toContain('MCP 服务器读取失败');
  await panel(2, 'other', false);
  expect(http).toHaveBeenCalledTimes(3);
});

it('MCP 读取失败写明是 MCP；会话没在运行时不算错误，刷新后显示服务器', async () => {
  let mcp = () => Response.json({ error: { code: 'INTERNAL', message: '引擎无响应' } }, { status: 503 });
  http.mockImplementation(async (url) => url === '/api/engines?v=2'
    ? Response.json([descriptor('claude')]) : url.includes('/mcp') ? mcp() : Response.json(view));
  await render(<Surface on showMcp />);
  const press = () => act(async () => host.querySelector<HTMLElement>('.engine-session button')!.click());
  expect(host.querySelector('[role=alert]')!.textContent).toContain('MCP 服务器读取失败：引擎无响应');
  mcp = () => Response.json({ error: { code: 'SESSION_CLOSED', message: '会话未登记' } }, { status: 409 });
  await press();
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.textContent).toContain('会话未启动或已结束，暂无 MCP 状态');
  expect(host.textContent).not.toContain('会话未登记');
  mcp = () => Response.json([{ name: 'issues', source: 'user', state: 'connected', toolIds: ['a'] }]);
  await press();
  expect(host.textContent).toContain('issues · 已连接 · 1 个工具');
  expect(host.textContent).not.toContain('未启动');
});

it('不可用的引擎禁用并说明原因，目录外的保持可选，当前选中的不自动更换', async () => {
  const change = vi.fn();
  const engines = [descriptor('claude', { cliVersion: '1.2.3' }), descriptor('pi', { available: false, reason: '未安装' }), descriptor('codex')];
  await render(<DraftEnginePicker value="claude" onChange={change} engines={engines} />);
  expect(await options()).toEqual([
    ['Claude', false], ['Agy', false], ['Codex', false], ['Pi未安装', true],
    ['CodeBuddy当前服务不支持', true], ['DeepSeek Harness当前服务不支持', true], ['Kiro CLI当前服务不支持', true],
  ]);
  act(() => root.unmount());
  root = createRoot(host);
  await render(<DraftEnginePicker value="claude" onChange={change} engines={engines} />);
  expect(host.querySelector('[role=status]')).toBeNull();
  await render(<DraftEnginePicker value="pi" onChange={change} engines={engines} />);
  expect(host.querySelector('[role=status]')?.textContent).toBe('未安装');
  expect(change).not.toHaveBeenCalled();
  // 改选可用引擎后原因消失，选择器不重建，键盘焦点不丢
  const first = trigger();
  act(() => first.focus());
  await render(<DraftEnginePicker value="claude" onChange={change} engines={engines} />);
  expect(host.querySelector('[role=status]')).toBeNull();
  expect(trigger()).toBe(first);
  expect(document.activeElement).toBe(first);
});

it('默认清单跟随工作空间及引擎变化，只有已支持写入的宿主读取默认策略', async () => {
  http.mockImplementation(async url => Response.json(url.includes('/policy') ? {} : []));
  const show = (type: string, cwd: string, writable = false) => render(
    <EngineResources type={type} capabilities={capabilities} defaultCwd={cwd} defaultPolicyWritable={writable} />);
  await show('pi', '/first');
  for (const [type, cwd] of [['pi', '/second'], ['codex', '/second']]) {
    http.mockClear();
    await show(type, cwd);
    expect(http.mock.calls).toHaveLength(3);
    for (const [url] of http.mock.calls) {
      const u = new URL(url, 'http://local');
      expect(u.pathname).toContain(`/engines/${type}/`);
      expect([...u.searchParams]).toEqual([['cwd', cwd]]);
    }
  }
  await show('codex', '/second', true);
  expect(http.mock.calls.filter(([url]) => url.includes('/policy'))).toHaveLength(1);
  expect(host.textContent).toContain('引擎默认设置，对之后的会话生效');
});

it('草稿只有引擎默认，会话可切换范围，请求带对应范围', async () => {
  http.mockImplementation(async (url) => Response.json(url.includes('/policy') ? {} : []));
  await render(<EngineResources type="pi" capabilities={capabilities} />);
  expect(host.textContent).toContain('请选择工作空间');
  expect(http).not.toHaveBeenCalled();
  await render(<EngineResources type="pi" capabilities={capabilities} defaultCwd="/authorized" />);
  expect(host.textContent).toContain('引擎默认清单（只读）');
  expect(host.textContent).toContain('暂无 MCP 服务器');
  expect(http.mock.calls.map(([url]) => url.split('?')[0].split('/').pop()).sort()).toEqual(['mcp', 'skills', 'tools']);
  expect(http.mock.calls.every(([url]) => new URL(url, 'http://local').searchParams.get('cwd') === '/authorized')).toBe(true);
  expect(host.querySelector('[aria-label="策略生效范围"]')).toBeNull();
  expect(http.mock.calls.every(([url]) => !url.includes('sessionId'))).toBe(true);
  http.mockClear();
  await render(<EngineResources type="pi" capabilities={capabilities} defaultCwd="/other" view={view} />);
  expect(http.mock.calls.some(([url]) => url.includes('sessionId=s'))).toBe(true);
  http.mockClear();
  await act(async () => items().find((item) => item.textContent === '引擎默认')!.click());
  expect(http.mock.calls).toHaveLength(3);
  for (const [url, init] of http.mock.calls) {
    expect(init?.method).toBe('GET');
    expect([...new URL(url, 'http://local').searchParams]).toEqual([['cwd', '/other']]);
  }
  expect(http.mock.calls.every(([url]) => !url.includes('sessionId'))).toBe(true);
});
