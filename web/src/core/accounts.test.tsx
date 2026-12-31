// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, type AccountDelta, type AccountFamily, type AccountSnapshot, type ServerMsg, type SubagentState } from '@cosyee/shared';
import { MainApp, useSubagentEvents } from '../app/MainApp';
import * as shell from '../ui/layout/AppShell';
import { useSubagents } from '../app/useSubagents';
import { createManageClient } from './manageClient';
import { api, socket } from './api';
import { accountStore, refreshAccount, useAccountSnapshot, useAppAccountSnapshot } from './accounts';

// 这些用例专测调试外壳，不依赖主界面的默认模式。
vi.mock('./hubMode', () => ({ useHubMode: () => ({ mode: 'work', exitDebug: () => {} }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const client = createManageClient();
const snapshotUrl = '/api/accounts/snapshot';
const key = { family: 'claude', id: 'a' } as const;
function snapshot(revision: number): AccountSnapshot {
  const state = { installed: true, duplicates: 0 };
  return {
    revision, rows: [], removed: [], displayGroups: [], apiGroups: {}, delegateDefaults: {},
    families: {
      claude: state, agy: state, codex: state, dsh: state, pi: state,
      codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } },
    },
  };
}
function frame(revision: number): AccountDelta {
  return { baseRevision: revision - 1, revision, upserts: [], removals: [] };
}
function sparseFrames(): AccountDelta[] {
  const frames: AccountDelta[] = [];
  frames[1] = frame(3);
  return frames;
}
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}
const fetcher = vi.fn<typeof fetch>();
const urls = () => fetcher.mock.calls.map(([url]) => url);
const bodies = () => fetcher.mock.calls.map(([, options]) => options?.body && JSON.parse(String(options.body)));
const reply = (value: unknown) => fetcher.mockResolvedValueOnce(Response.json(value));
let root: Root | null;
let host: HTMLElement;
function App({ home, cycle }: { home?: string; cycle?: number }) {
  const snapshot = useAppAccountSnapshot(home, cycle);
  return <>{snapshot?.revision ?? '-'}{snapshot && <Menu />}</>;
}
function Menu() {
  return <span>{useAccountSnapshot()?.revision}</span>;
}
async function render(home?: string, cycle?: number) {
  root ??= createRoot(host);
  await act(async () => root!.render(<StrictMode><App home={home} cycle={cycle} /></StrictMode>));
}

beforeEach(() => {
  host = document.createElement('div');
  fetcher.mockReset().mockRejectedValue(new Error('未模拟请求'));
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('WebSocket', class { constructor() { throw new Error('未模拟连接'); } });
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  accountStore.clear();
  socket.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('授权前不读，首连与热开不重复，旧通知不重读，HTTP/WS 去重，缺口与重连各补一次', async () => {
  let open!: () => void;
  let send!: (m: ServerMsg) => void;
  vi.stubGlobal('WebSocket', class {
    set onopen(callback: () => void) { open = callback; }
    set onmessage(callback: (e: { data: string }) => void) { send = m => callback({ data: JSON.stringify(m) }); }
    close() {}
  });
  socket.connect();
  await render();
  send({ t: 'accounts.delta', delta: frame(1) });
  expect(fetcher).not.toHaveBeenCalled();
  reply(snapshot(1));
  await render('first');
  open();
  send({ t: 'account.changed', reload: true });
  send({ t: 'subagents.changed' });
  await render('first');
  expect(host.textContent).toBe('11');
  expect(urls()).toEqual([snapshotUrl]);

  const pending = deferred();
  fetcher.mockReturnValueOnce(pending.promise);
  const write = client.setLabel('claude', 'a', 'A');
  act(() => send({ t: 'accounts.delta', delta: frame(2) }));
  const first = accountStore.getSnapshot();
  pending.resolve(Response.json({ value: { ok: true }, revision: 2, delta: frame(2) }));
  expect(await write).toEqual({ ok: true });
  expect(accountStore.getSnapshot()).toBe(first);
  expect(host.textContent).toBe('22');
  reply({ revision: 3, delta: frame(3) });
  await act(async () => refreshAccount(key));
  const second = accountStore.getSnapshot();
  send({ t: 'accounts.delta', delta: frame(3) });
  expect(accountStore.getSnapshot()).toBe(second);
  expect(host.textContent).toBe('33');

  reply(snapshot(5));
  await act(async () => {
    send({ t: 'accounts.delta', delta: frame(5) });
    send({ t: 'accounts.delta', delta: frame(5) });
  });
  expect(host.textContent).toBe('55');
  reply(snapshot(6));
  await act(async () => open());
  expect(host.textContent).toBe('66');
  await act(async () => root!.unmount());
  root = null;
  expect(accountStore.getSnapshot()).toBeNull();
  open();
  send({ t: 'accounts.delta', delta: frame(7) });
  expect(urls()).toEqual([snapshotUrl, '/api/manage/accounts/claude/a/label', '/api/accounts/refresh', snapshotUrl, snapshotUrl]);
});

it('引擎目录兼容无参及旧双参，指定引擎只发一个参数，空值被拒时不重试全量', async () => {
  const all = ['claude', 'agy', 'codex', 'pi'].map(id => ({ id, models: [] }));
  reply(all);
  reply(all);
  reply([all[2]]);
  expect(await api.engines()).toEqual(all);
  expect(await api.engines('default', true)).toEqual(all);
  expect(await api.engines(undefined, false, 'codex')).toEqual([all[2]]);
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 400 }));
  // 模拟非 TS 调用方传空串，不能被当成「没指定引擎」。
  await expect(api.engines('default', false, '' as never)).rejects.toMatchObject({ status: 400 });
  expect(urls()).toEqual([
    '/api/engines', '/api/engines?account=default&refresh=1',
    '/api/engines?engine=codex', '/api/engines?account=default&engine=',
  ]);
});

it('主窗口初始化不探测同名账号；展开主会话模型菜单只请求当前 Codex，关闭和重开复用', async () => {
  const row = {
    id: 'default', label: '', plan: null, active: true, isDefault: true, disabled: false, delegateDefault: false,
    place: 'host', unifiedQuota: { family: 'claude' as const, windows: Array.of<never>(), sampledAt: null, unavailableReason: 'no_data' as const },
    showInQuota: true, maxRuns: 12, displayGroupId: null,
    login: { status: 'loggedIn', checkedAt: 1, expiresAt: null, lastLoginAt: 1 },
    quota: { status: 'unavailable', checkedAt: null, fetchedAt: null, value: null },
  } as const;
  const data: AccountSnapshot = { ...snapshot(1), rows: [
    { ...row, family: 'claude', name: '订阅' }, { ...row, family: 'codex', authMode: 'chatgpt' },
  ] };
  const session = { id: 's1', cwd: '/mock', title: '模拟会话', lastActiveAt: 1, dot: null, pinned: null, engine: 'codex', account: 'default' };
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(shell, 'AppShell').mockImplementation(({ main }) => <>{main}</>);
  vi.spyOn(socket, 'acquire').mockReturnValue(() => {});
  vi.spyOn(socket, 'send').mockImplementation(() => {});
  fetcher.mockImplementation(async input => {
    const url = String(input);
    if (url === '/api/bootstrap') return Response.json({ homeDir: '/mock/home', defaults: { model: 'sonnet', effort: 'medium' } });
    if (url === snapshotUrl) return Response.json(data);
    if (url === '/api/workspaces') return Response.json({ current: session.cwd, list: [{ path: session.cwd, name: 'mock' }] });
    if (url.startsWith('/api/sessions?')) return Response.json([session]);
    if (url === '/api/pins' || url === '/api/deleted') return Response.json([]);
    if (url.includes('/history?')) return Response.json({ entries: [] });
    if (url === '/api/engines?account=default&engine=codex') return Response.json([{ id: 'codex', models: [{ id: 'm', name: 'Mock' }] }]);
    return Response.json(null);
  });
  const requests = () => urls().filter(url => /^\/api\/(engines|models|delegate\/models)(\?|$)/.test(String(url)));
  document.body.appendChild(host);
  root = createRoot(host);
  try {
    await act(async () => root!.render(<MainApp />));
    expect(urls()).toContain(snapshotUrl);
    expect(requests()).toEqual(['/api/engines?v=2']);
    const trigger = host.querySelector<HTMLButtonElement>('.cz-composer__foot .cz-model__trigger')!;
    await act(async () => trigger.click());
    expect(requests()).toEqual(['/api/engines?v=2', '/api/engines?account=default&engine=codex']);
    await act(async () => trigger.click());
    await act(async () => trigger.click());
    expect(requests()).toEqual(['/api/engines?v=2', '/api/engines?account=default&engine=codex']);
  } finally {
    act(() => root!.unmount());
    root = null;
    host.remove();
    localStorage.clear();
  }
});

it('MainApp 委派监听：账号选项帧不读快照、配置或模型，裸通知和重连各读一次配置', async () => {
  let open!: () => void;
  let send!: (m: ServerMsg) => void;
  const connect = vi.fn();
  vi.stubGlobal('WebSocket', class {
    constructor() { connect(); }
    set onopen(callback: () => void) { open = callback; }
    set onmessage(callback: (e: { data: string }) => void) { send = m => callback({ data: JSON.stringify(m) }); }
    close() {}
  });
  const initial: SubagentState = {
    config: DEFAULT_SUBAGENTS, routeFallbacks: {}, accountOptionsRevision: 0,
    accounts: [{ backend: 'codex', group: 'codex', id: 'a', label: '初始' }],
  };
  const change: ServerMsg = { t: 'subagents.changed', accountPatch: {
    baseRevision: 0, revision: 1, removals: [], upserts: [{ index: 0, account: { ...initial.accounts[0], label: '新名称' } }],
  } };
  function Harness({ enabled }: { enabled: boolean }) {
    const delegation = useSubagents(vi.fn(), null, null, { enabled });
    useSubagentEvents(delegation);
    return <button>{delegation.subagents?.accounts[0]?.label}</button>;
  }
  root = createRoot(host);
  document.body.appendChild(host);
  try {
    await act(async () => root!.render(<Harness enabled={false} />));
    expect(connect).not.toHaveBeenCalled();
    socket.connect();
    open();
    send(change);
    send({ t: 'subagents.changed' });
    expect(urls()).toEqual([]);
    reply(initial);
    await act(async () => root!.render(<Harness enabled />));
    const button = host.querySelector('button')!;
    button.focus();
    await act(async () => { send(change); send(change); });
    expect(button.textContent).toBe('新名称');
    expect(document.activeElement).toBe(button);
    expect(urls()).toEqual(['/api/subagents']);
    reply({ ...initial, accountOptionsRevision: 1, accounts: [] });
    await act(async () => send({ t: 'subagents.changed' }));
    expect(button.textContent).toBe('');
    reply(initial);
    await act(async () => { open(); send(change); });
    expect(button.textContent).toBe('新名称');
    await act(async () => root!.unmount());
    root = null;
    send({ t: 'subagents.changed' });
    send(change);
    open();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(urls()).toEqual(['/api/subagents', '/api/subagents', '/api/subagents']);
  } finally {
    host.remove();
  }
});

it('proxy.state 的账号 revision 提示：未授权不读、初读在途新版本不丢失、首连同版与重连只补一次、旧服务兼容', async () => {
  let open!: () => void;
  let send!: (m: ServerMsg) => void;
  vi.stubGlobal('WebSocket', class {
    set onopen(callback: () => void) { open = callback; }
    set onmessage(callback: (e: { data: string }) => void) { send = m => callback({ data: JSON.stringify(m) }); }
    close() {}
  });
  const hint = (accountRevision?: number): ServerMsg => ({
    t: 'proxy.state', readiness: { state: 'off', since: 0 } as never,
    ...(accountRevision === undefined ? {} : { accountRevision }),
  });
  socket.connect();
  await render();
  await act(async () => { open(); send(hint(5)); });
  expect(fetcher).not.toHaveBeenCalled();

  const pending = deferred();
  fetcher.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json(snapshot(2)));
  await render('first');
  expect(urls()).toEqual([snapshotUrl]);
  await act(async () => { send(hint(2)); });
  await act(async () => { pending.resolve(Response.json(snapshot(1))); });
  await act(async () => { await Promise.resolve(); });
  expect(host.textContent).toBe('22');
  expect(fetcher).toHaveBeenCalledTimes(2);

  await act(async () => { send(hint(2)); send(hint()); });
  expect(fetcher).toHaveBeenCalledTimes(2);

  const retry = deferred();
  fetcher.mockReturnValueOnce(retry.promise);
  await act(async () => { open(); });
  expect(fetcher).toHaveBeenCalledTimes(3);
  await act(async () => { send(hint(2)); });
  await act(async () => { retry.resolve(Response.json(snapshot(2))); });
  await act(async () => { await Promise.resolve(); });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('首读失败保留重试入口，切目录丢弃旧读，登出清空且不重试', async () => {
  const pending = deferred();
  fetcher.mockReturnValueOnce(pending.promise);
  await render('first');
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await render('next');
  expect(host.textContent).toBe('-');
  reply(snapshot(1));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(host.textContent).toBe('11');
  await act(async () => pending.resolve(Response.json(snapshot(90))));
  expect(host.textContent).toBe('11');
  await render();
  window.dispatchEvent(new Event('focus'));
  expect(accountStore.getSnapshot()).toBeNull();
  expect(urls()).toEqual([snapshotUrl, snapshotUrl, snapshotUrl]);
});

it('同 homeDir 的新授权周期重新读取一次并清旧身份，卸载清空', async () => {
  reply(snapshot(1));
  await render('first', 1);
  expect(host.textContent).toBe('11');
  expect(urls()).toEqual([snapshotUrl]);
  reply(snapshot(2));
  await render('first', 2);
  expect(host.textContent).toBe('22');
  expect(urls()).toEqual([snapshotUrl, snapshotUrl]);
  await act(async () => { root!.unmount(); });
  root = null;
  expect(accountStore.getSnapshot()).toBeNull();
});

it('切身份后旧写入、专用动作及续接回执均不能交给新用户', async () => {
  reply(snapshot(2));
  await render('first');
  const tasks = [deferred(), deferred(), deferred()];
  for (const task of tasks) fetcher.mockReturnValueOnce(task.promise);
  const waiting = Promise.allSettled([client.setLabel('claude', 'a', 'A'), refreshAccount(key), client.getLogin('pi')]);
  reply(snapshot(1));
  await render('other');
  tasks[0].resolve(Response.json({ value: { ok: true }, revision: 2, delta: frame(2) }));
  tasks[1].resolve(Response.json({ revision: 2, delta: frame(2) }));
  tasks[2].resolve(Response.json(null));
  expect((await waiting).map(result => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
  expect(host.textContent).toBe('11');
  expect(fetcher).toHaveBeenCalledTimes(5);
});

it('连续回执无需 WS 或补读，跳过已交付前缀、重复版本和落后版本', async () => {
  reply(snapshot(1));
  await accountStore.ensure();
  const two = { ...frame(2), displayGroupUpserts: [{ family: 'pi', groupId: 'g', name: 'G' }] };
  const result = { revision: 3, delta: null, deltas: [two, frame(3)] };
  reply({ ...result, value: { ok: true } });
  expect(await client.setLabel('claude', 'a', 'A')).toEqual({ ok: true });
  const first = accountStore.getSnapshot();
  expect(first).toMatchObject({ revision: 3, displayGroups: two.displayGroupUpserts });
  reply(result);
  await refreshAccount(key);
  reply({ revision: 2, delta: null });
  await refreshAccount(key);
  expect(accountStore.getSnapshot()).toBe(first);
  accountStore.apply(frame(4));
  reply({ revision: 5, delta: null, deltas: [frame(4), frame(5)] });
  await refreshAccount(key);
  expect(accountStore.getSnapshot()?.revision).toBe(5);
  expect(urls().filter(url => url === snapshotUrl)).toHaveLength(1);
});

it.each([
  ['乱序', 3, [frame(3), frame(2)]],
  ['中间缺帧', 4, [frame(2), frame(4)]],
  ['缺首帧', 4, [frame(3), frame(4)]],
  ['终版不符', 4, [frame(2), frame(3)]],
  ['跳号链', 5, [{ ...frame(4), baseRevision: 2 }, frame(5)]],
  ['数组空洞', 3, sparseFrames()],
  ['未知顶层字段', 3, [{ ...frame(2), internal: 'PRIVATE' } as AccountDelta, frame(3)]],
  ['非安全版本', 3, [frame(2), { ...frame(3), baseRevision: 2.5 }]],
  ['超限', 130, Array.from({ length: 129 }, (_, i) => frame(i + 2))],
] as const)('多帧回执%s不应用半条链，只补一次', async (_, revision, deltas) => {
  reply(snapshot(1));
  await accountStore.ensure();
  const pending = deferred();
  reply({ revision, delta: null, deltas });
  fetcher.mockReturnValueOnce(pending.promise);
  await refreshAccount(key);
  expect(accountStore.getSnapshot()?.revision).toBe(1);
  pending.resolve(Response.json(snapshot(revision)));
  expect((await accountStore.ensure()).revision).toBe(revision);
  expect(urls()).toEqual([snapshotUrl, '/api/accounts/refresh', snapshotUrl]);
});

it('允许 128 个连续原帧，订阅通知中切身份时立即停止旧链', async () => {
  reply(snapshot(1));
  await accountStore.ensure();
  reply({ revision: 129, delta: null, deltas: Array.from({ length: 128 }, (_, i) => frame(i + 2)) });
  await refreshAccount(key);
  expect(accountStore.getSnapshot()?.revision).toBe(129);
  const off = accountStore.subscribe(() => {
    if (accountStore.getSnapshot()?.revision === 130) accountStore.clear();
  });
  try {
    reply({ revision: 131, delta: null, deltas: [frame(130), frame(131)], refreshed: false });
    await expect(refreshAccount(key)).rejects.toThrow('账号缓存已清空');
    expect(accountStore.getSnapshot()).toBeNull();
    expect(urls().filter(url => url === snapshotUrl)).toHaveLength(1);
  } finally {
    off();
  }
});

it('刷新未成功仍先应用失败观察，保留旧采样并提示；切用户后拒绝旧失败回执与无参数模型请求', async () => {
  reply(snapshot(1));
  await accountStore.ensure();
  const quota = { status: 'failed', checkedAt: 20, fetchedAt: 10, value: { kind: 'claude', info: { at: 10, limits: [] } } };
  const delta = { ...frame(2), upserts: [{ ...key, quota }] };
  reply({ revision: 2, delta, refreshed: false });
  await expect(refreshAccount(key)).rejects.toThrow('本次未能刷新，请稍后重试');
  reply({ revision: 2, delta: null, refreshed: false, refreshError: 'vm_not_running' });
  await expect(refreshAccount(key)).rejects.toThrow('虚拟机未运行');
  reply({ revision: 2, delta: null, refreshed: false, refreshError: 'PRIVATE' });
  await expect(refreshAccount(key)).rejects.toThrow('本次未能刷新，请稍后重试');
  expect(accountStore.getSnapshot()).toMatchObject({ revision: 2, rows: [{ ...key, quota }] });
  const old = deferred();
  for (let i = 0; i < 3; i++) fetcher.mockReturnValueOnce(old.promise.then(r => r.clone()));
  const waiting = [refreshAccount(key), api.cliModels(), api.engines()].map(p => expect(p).rejects.toThrow('账号缓存已清空'));
  accountStore.clear();
  reply(snapshot(1));
  await accountStore.ensure();
  old.resolve(Response.json({ revision: 3, delta: null, deltas: [delta, frame(3)], refreshed: false }));
  await Promise.all(waiting);
  expect(accountStore.getSnapshot()?.revision).toBe(1);
  expect(urls().slice(-3)).toEqual(['/api/models', '/api/engines', snapshotUrl]);
});

it('无增量时只补领先版本和无包络旧写；旧整表不传给探测开关调用方', async () => {
  reply(snapshot(1));
  await accountStore.ensure();
  reply({ value: { ok: true }, revision: 1, delta: null });
  await client.setDisabled('pi', 'a', true);
  reply({ revision: 1, delta: null });
  await refreshAccount(key);
  expect(fetcher).toHaveBeenCalledTimes(3);
  reply({ value: { ok: true }, revision: 2, delta: null });
  reply(snapshot(2));
  await client.setShown('agy', 'a', false);
  expect((await accountStore.ensure()).revision).toBe(2);
  reply({ revision: 3, delta: null });
  reply(snapshot(3));
  await client.changeGroup({ op: 'create', family: 'pi', name: 'Group' });
  expect((await accountStore.ensure()).revision).toBe(3);
  reply({ list: [] });
  reply(snapshot(4));
  expect(await client.runAction('claude', 'a', 'reset-probe-enabled', { enabled: true })).toEqual({ ok: true });
  expect((await accountStore.ensure()).revision).toBe(4);
  reply({ revision: 5, delta: frame(5) });
  await client.purge(key.family, key.id);
  expect(bodies().at(-1)).toEqual({ confirm: 'purge' });
  expect(urls()).toEqual([snapshotUrl, '/api/manage/accounts/pi/a/disabled', '/api/accounts/refresh',
    '/api/manage/accounts/agy/a/shown', snapshotUrl, '/api/manage/groups', snapshotUrl,
    '/api/manage/accounts/claude/a/actions/reset-probe-enabled', snapshotUrl, '/api/manage/accounts/claude/a/purge']);
});

it('仅显式续接时按流程 ID 取各族登录进度，结果不进入快照', async () => {
  reply(snapshot(1));
  await render('first');
  const before = accountStore.getSnapshot();
  const families: AccountFamily[] = ['claude', 'agy', 'codex', 'pi', 'dsh', 'codebuddy'];
  for (const family of families) {
    const flowId = `flow-${family}`;
    const result = family === 'pi' ? { flowId, family, kind: family, status: 'waiting', waiting: { input: 'none' } } : null;
    reply(result);
    expect(await client.getLogin(flowId)).toEqual(result);
    expect(fetcher.mock.calls.at(-1)?.[1]?.method).toBe('GET');
  }
  expect(accountStore.getSnapshot()).toBe(before);
  expect(urls()).toEqual([snapshotUrl, ...families.map(f => `/api/manage/logins/flow-${f}`)]);
});

it('仅显式确认才发送 force', async () => {
  fetcher.mockResolvedValueOnce(Response.json({}));
  await client.removeAccount('claude', 'a', true);
  expect(bodies()[0]).toEqual({ force: true });
});

it('普通移除保留冲突计数但不回显响应和网络原错', async () => {
  fetcher.mockResolvedValueOnce(Response.json({ error: 'mock-private', running: 2, code: 'mock-private', flowId: 'mock' }, { status: 409 }));
  const error = await client.removeAccount('claude', 'a').catch(e => e);
  expect(error.status).toBe(409);
  expect(error.data).toEqual({ running: 2 });
  expect(error.code).toBeUndefined();
  expect(error.message).not.toContain('mock-private');
  fetcher.mockRejectedValueOnce(new Error('mock-private'));
  await expect(client.getLogin('pi')).rejects.toThrow('账号管理请求失败');
  expect(bodies()[0]).toEqual({});
  expect(urls()[0]).toBe('/api/manage/accounts/claude/a/remove');
});

it('编辑保存和拉模型省略原地址，新建缺少地址在发请求前拒绝；显式空串仍保留', async () => {
  const edit = { id: 'a', authType: 'apiKey' } as const;
  const login = { kind: 'api', route: { place: 'host' }, extra: { authType: 'apiKey' } } as const;
  const invalid = { id: undefined, authType: 'apiKey' } as const;
  await expect(client.startLogin(login)).rejects.toThrow('Base URL');
  await expect(client.previewApiModels(invalid)).rejects.toThrow('Base URL');
  expect(fetcher).not.toHaveBeenCalled();
  const result = { value: { ok: true, id: 'a' }, revision: 0, delta: null };
  reply(result);
  expect(await client.startLogin({ ...login, accountId: edit.id })).toEqual(result.value);
  reply({ models: [] });
  await client.previewApiModels({ ...edit, baseUrl: undefined });
  reply(result);
  await client.startLogin({ ...login, baseUrl: '' });
  expect(bodies()).toEqual([{ ...login, accountId: edit.id }, edit, { ...login, baseUrl: '' }]);
  expect(urls()).toEqual(['/api/manage/logins', '/api/manage/api-models', '/api/manage/logins']);
});
