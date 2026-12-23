// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EngineSessionView } from '@cosyee/shared';
import { EngineSessionPanel } from './EngineSessionPanel';
import { useMcpRefreshKey } from './useMcpRefreshKey';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = { id: string; running?: boolean; servers?: { name: string; status: string }[]; showMcp?: boolean };
let root: Root, host: HTMLDivElement, touch: (id: string) => void;
const http = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const list = (name: string) => Response.json([{ name, source: 'user', state: 'connected', toolIds: [] }]);

function Surface({ id, running = false, servers, showMcp = true }: Props) {
  const refresh = useMcpRefreshKey(id, running, servers);
  touch = refresh.touch;
  const data = { info: { sessionId: id, account: { machine: 'local', type: 'pi', accountId: 'a' }, cwd: '/p',
    egress: { mode: 'proxy', state: 'ok', label: 'x' } }, capabilities: [] } as unknown as EngineSessionView;
  return <EngineSessionPanel key={id} showMcp={showMcp} refreshKey={refresh.key}
    session={{ data, missing: false, error: undefined, reload: () => {} }} />;
}
const render = (props: Props) => act(async () => root.render(<Surface {...props} />));

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.stubGlobal('fetch', http.mockReset().mockImplementation(async () => list('one')));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('普通渲染不重查；运行状态、MCP 状态和明确刷新各重查一次', async () => {
  await render({ id: 's', servers: [{ name: 'm', status: 'pending' }] });
  // 流式输出时每次都是新数组，内容没变。
  for (let i = 0; i < 5; i++) await render({ id: 's', servers: [{ name: 'm', status: 'pending' }] });
  expect(http).toHaveBeenCalledTimes(1);
  await render({ id: 's', servers: [{ name: 'm', status: 'connected' }] });
  expect(http).toHaveBeenCalledTimes(2);
  await render({ id: 's', running: true, servers: [{ name: 'm', status: 'connected' }] });
  expect(http).toHaveBeenCalledTimes(3);
  await act(async () => touch('s'));
  expect(http).toHaveBeenCalledTimes(4);
});

it('刷新期间保留旧列表；隐藏时不查，别的会话晚到的刷新不影响当前会话', async () => {
  await render({ id: 's' });
  let finish!: (r: Response) => void;
  http.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => touch('s'));
  expect(host.textContent).toContain('one');
  await act(async () => finish(list('two')));
  expect(host.textContent).toContain('two');
  expect(host.textContent).not.toContain('one');

  http.mockImplementation(async () => list('other'));
  await render({ id: 't' });
  expect(http).toHaveBeenCalledTimes(3); // 切会话只查一次
  expect(host.textContent).not.toContain('two');
  await act(async () => touch('s'));
  expect(http).toHaveBeenCalledTimes(3);

  await render({ id: 't', showMcp: false });
  await act(async () => touch('t'));
  expect(http).toHaveBeenCalledTimes(3);
});
