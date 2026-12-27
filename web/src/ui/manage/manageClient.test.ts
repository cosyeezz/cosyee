// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TOPOLOGY_ROUTES as routes } from '@cosyee/shared';
import { createManageClient } from '../../core/manageClient';
import { accountStore } from '../../core/accounts';
import { socket } from '../../core/api';
import type { ManageClient } from './client';

vi.mock('../../core/accounts', async importOriginal => ({
  ...await importOriginal<typeof import('../../core/accounts')>(),
  refreshAccount: vi.fn(),
  accountStore: { getGeneration: () => 0, getSnapshot: vi.fn(() => ({ revision: 1, rows: [], removed: [] })), ensure: vi.fn(),
    subscribe: vi.fn(() => () => {}), apply: vi.fn(), reconnect: vi.fn() },
}));
vi.mock('../../core/api', () => ({ socket: { on: vi.fn(() => () => {}), onReconnect: () => () => {} },
  api: { vmPolicy: vi.fn(), saveVmPolicy: vi.fn() },
}));
const fetcher = vi.fn<typeof fetch>();
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
beforeEach(() => { vi.stubGlobal('fetch', fetcher); localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
const route = { place: 'host' } as const;
const a = 'accounts/api/a%2Fb';
const key = ['api', 'a/b'] as const;
const start = { kind: 'api', route, apiKey: 'demo-private' } as const;
const requests: [string, (c: ManageClient) => Promise<unknown>, unknown?, boolean?][] = [
  ['accounts?kind=api', c => c.listAccounts('api')], ['capabilities', c => c.getCapabilities('api')],
  ['imports?kind=api', c => c.localImports('api')], ['groups', c => c.groups()],
  ['groups', c => c.changeGroup({ op: 'create', family: 'claude', name: 'g' }), { op: 'create', family: 'claude', name: 'g' }],
  ['active', c => c.setActive('api', null), { kind: 'api', accountId: null }],
  ['delegate-default', c => c.setDelegateDefault('api', 'a/b'), { group: 'api', accountId: 'a/b' }],
  ['dedupe', c => c.dedupe('claude'), { family: 'claude' }],
  ['model-map?kind=api&id=a%2Fb', c => c.modelMap(...key)], ['model-map?tag=a%26b', c => c.groupModelMap('a&b')],
  ['model-map', c => c.saveGroupModelMap('x', null), { tag: 'x', models: null }],
  ['api-models', c => c.previewApiModels({ apiKey: 'demo-private' }), { apiKey: 'demo-private' }],
  [`${a}/label`, c => c.setLabel(...key, 'x'), { label: 'x' }], [`${a}/disabled`, c => c.setDisabled(...key, true), { disabled: true }],
  [`${a}/shown`, c => c.setShown(...key, false), { shown: false }], [`${a}/max-runs`, c => c.setMaxRuns(...key, null), { maxRuns: null }],
  [`${a}/group`, c => c.setDisplayGroup(...key, null), { groupId: null }], [`${a}/place`, c => c.confirmInitialPlace(...key, 'vm'), { place: 'vm' }],
  [`${a}/route`, c => c.setRoute(...key, route, { onDuplicate: 'use-existing' }), { route, onDuplicate: 'use-existing' }, true],
  [`${a}/removal`, c => c.previewRemove(...key)], [`${a}/remove`, c => c.removeAccount(...key), {}],
  [`${a}/purge`, c => c.purge(...key), { confirm: 'purge' }], [`${a}/test`, c => c.testAccount(...key), {}],
  [`${a}/actions/api-tag`, c => c.runAction(...key, 'api-tag', { tag: null }), { tag: null }],
  [`${a}/models?refresh=1`, c => c.models(...key, true)],
  ['logins', c => c.startLogin(start), start, true], ['logins', c => c.listLogins(), undefined, true],
  ['logins/l%2F1', c => c.getLogin('l/1'), undefined, true],
  ['logins/l/code', c => c.submitLoginCode('l', 'demo-private'), { code: 'demo-private' }, true],
  ['logins/l/answer', c => c.submitLoginAnswer('l', 'p', 'a'), { promptId: 'p', value: 'a' }, true],
  ['logins/l/install', c => c.confirmInstallVm('l'), {}, true], ['logins/l/retry', c => c.retryLogin('l'), {}, true],
  ['logins/l/cancel', c => c.cancelLogin('l'), {}, true], ['logins/l/route', c => c.updateLoginRoute('l', route), { route }, true],
  ['logins/l/duplicate', c => c.resolveDuplicate('l', 'discard'), { decision: 'discard' }, true],
];
it.each(requests)('%s 请求及结构化错误', async (path, call, body, identified) => {
  const c = createManageClient();
  fetcher.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply({ code: 'bad-request', error: 'demo-private' }, 400));
  await call(c);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url).toBe('/api/manage/' + path);
  expect(init?.method).toBe(body === undefined ? 'GET' : 'POST');
  expect(init?.body && JSON.parse(String(init.body))).toEqual(body);
  const id = new Headers(init?.headers).get('x-cosyee-ui-client');
  if (identified) expect(id).toMatch(/^[a-f0-9]{32}$/); else expect(id).toBeNull();
  await expect(call(createManageClient())).rejects.toMatchObject({ status: 400, code: 'bad-request', message: expect.not.stringContaining('demo-private') });
  expect(new Headers(fetcher.mock.calls[1]![1]?.headers).get('x-cosyee-ui-client')).toBe(id);
  expect(JSON.stringify(localStorage)).not.toContain('demo-private');
});
it.each([true, false])('快照改名后重新计算标题与备注，有邮箱：%s', hasEmail => {
  const client = createManageClient();
  const row = { family: 'codex', id: 'one', email: hasEmail ? '登录身份' : null, label: '旧备注', unifiedQuota: { windows: [] } };
  const read = vi.spyOn(accountStore, 'getSnapshot').mockReturnValue({ rows: [row] } as never);
  try {
    const meta = () => client.getAccountDisplayMeta!('codex', row.id);
    expect(meta()).toMatchObject({ title: row.email ?? '旧备注', note: hasEmail ? '旧备注' : undefined });
    read.mockReturnValue({ rows: [{ ...row, label: '新备注' }] } as never);
    expect(meta()).toMatchObject({ title: row.email ?? '新备注', note: hasEmail ? '新备注' : undefined });
  } finally { read.mockRestore(); }
});

it('真实订阅合并展示增量；认证变化与全量替换仍通知管理视图重读', async () => {
  const c = createManageClient();
  const listener = vi.fn();
  const row = { family: 'codex', id: 'one', label: '旧', login: { status: 'loggedIn' } };
  let snapshot = { rows: [row], families: {}, removed: [], displayGroups: [] };
  const read = vi.spyOn(accountStore, 'getSnapshot').mockImplementation(() => snapshot as never);
  vi.spyOn(c.topology!, 'connect').mockReturnValue(() => {});
  vi.useFakeTimers();
  const off = c.subscribeState(listener);
  try {
    const update = vi.mocked(accountStore.subscribe).mock.calls.at(-1)![0];
    snapshot = { ...snapshot, rows: [{ ...row, login: { ...row.login }, label: '新' }] };
    update(); update();
    await vi.advanceTimersByTimeAsync(100);
    expect(listener.mock.calls).toEqual([[undefined, true]]);
    snapshot = { ...snapshot, rows: [{ ...row, login: { status: 'loggedOut' } }] };
    update(); await vi.advanceTimersByTimeAsync(100);
    expect(listener).toHaveBeenLastCalledWith(undefined, false);
    snapshot = { ...snapshot, families: {}, rows: [...snapshot.rows] };
    update(); await vi.advanceTimersByTimeAsync(100);
    expect(listener.mock.calls[2]).toEqual([undefined, false]);
  } finally { off(); read.mockRestore(); vi.useRealTimers(); }
});
it('登录不存在返回 null，非发起者取消只返回状态', async () => {
  const c = createManageClient();
  fetcher.mockResolvedValueOnce(reply({}, 404)).mockResolvedValueOnce(reply({ status: 'failed' }));
  await expect(c.getLogin('l')).resolves.toBeNull();
  await expect(c.cancelLogin('l')).resolves.toStrictEqual({ status: 'failed' });
});
it('登录接回、其他界面拒绝及广播', async () => {
  const c = createManageClient();
  fetcher.mockResolvedValueOnce(reply({ code: 'login-in-progress', flowId: 'l' }, 409))
    .mockResolvedValueOnce(reply({ code: 'login-owned-elsewhere' }, 403));
  await expect(c.startLogin(start)).rejects.toMatchObject({ info: { flowId: 'l' } });
  await expect(c.getLogin('l')).rejects.toMatchObject({ code: 'login-owned-elsewhere' });
  const receive = vi.fn();
  const off = c.subscribeLoginEvents(receive);
  const event = { flowId: 'l', kind: 'api', family: 'claude', route, mode: 'add', status: 'waiting', accountId: null,
    stopping: false, hasWaitingPrompt: false, hasDuplicate: false, updatedAt: 1 } as const;
  vi.mocked(socket.on).mock.calls[0]![0]({ t: 'accounts.login', event });
  expect(receive).toHaveBeenCalledWith(event); off();
});
it('写回执交付账号缓存，缺帧触发补读', async () => {
  const delta = { baseRevision: 1, revision: 2 };
  fetcher.mockResolvedValueOnce(reply({ revision: 2, delta, value: 'ok' })).mockResolvedValueOnce(reply({ revision: 4, delta: null }));
  const c = createManageClient();
  await expect(c.setShown(...key, true)).resolves.toBe('ok');
  expect(accountStore.apply).toHaveBeenCalledWith(delta);
  await c.setShown(...key, false);
  expect(accountStore.reconnect).toHaveBeenCalledOnce();
});
it('拓扑修改带版本与令牌，删除需确认；测速及虚拟机操作不走预览', async () => {
  const c = createManageClient();
  const view = { machine: 'demo', version: 1, nodes: [{ id: 'n', name: 'N' }], subscriptions: [{ id: 's', name: 'S' }], namespaces: [], vm: { state: 'running' } };
  fetcher.mockImplementation(async path => reply(path === routes.preview ? { token: 't', sessions: [], browsers: [], moves: [], warnings: [] }
    : path === routes.test ? view.nodes[0] : path === routes.vm ? view.vm : view));
  await c.getEnvironment();
  await c.refreshSubscription('s');
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([routes.view, routes.preview, routes.apply]);
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body))).toEqual({ version: 1, changes: [{ op: 'subscription.refresh', id: 's' }], token: 't' });
  for (const request of [() => c.removeNode('n'), () => c.removeSubscription('s')]) {
    const pending = request();
    await vi.waitFor(() => expect(c.topology!.snapshot().review?.impact).toBeTruthy());
    await c.topology!.confirm(); await pending;
  }
  await c.addNodes([{ op: 'node.add', id: 'new', uri: 'demo' }]);
  await c.testNodes(['n']); await c.vmAction('stop');
  expect(fetcher.mock.calls.slice(-2).map(([url]) => url)).toEqual([routes.test, routes.vm]);
});
