// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useHub, type HubSnapshot } from './hub';
import { HubComposer } from '../ui/hub/HubComposer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
let hub: ReturnType<typeof useHub>;
const http = vi.fn<typeof fetch>();
const response = (revision: number, status = 200) => new Response(JSON.stringify({ revision, items: [], flow: [], workspaces: [] }), { status });
const body = (i: number) => JSON.parse(String(http.mock.calls[i][1]?.body));
function Host({ enabled, epoch, identity }: { enabled: boolean; epoch: number; identity: string }) {
  hub = useHub(enabled, epoch, identity);
  return null;
}
async function render(epoch = 0, enabled = true, identity = 'a') {
  await act(async () => root.render(createElement(Host, { enabled, epoch, identity })));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal('fetch', http.mockReset().mockImplementation(async () => response(1)));
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('换项目接受较小版本，旧提交和 A→B→A 的旧回调均不能污染新快照', async () => {
  const a = 'aaaa0000-0000-4000-8000-000000000000', b = 'bbbb0000-0000-4000-8000-000000000000';
  const page = (scope: string, revision: number) => new Response(JSON.stringify({ scope, revision, items: [], flow: [], workspaces: [] }));
  let finish!: (response: Response) => void;
  http.mockResolvedValueOnce(page(a, 8)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(page(b, 1)).mockResolvedValueOnce(page(a, 1));
  await render();
  const old = hub.reply;
  let pending!: Promise<boolean>;
  await act(async () => { pending = old(1, '补充'); });
  expect(http.mock.calls[1][1]?.headers).toMatchObject({ 'x-cosyee-hub-scope': a });
  expect(body(1)).not.toHaveProperty('scope');
  await render(1);
  expect(hub.snapshot).toMatchObject({ scope: b, revision: 1 });
  expect(hub.busy).toBe(false);
  await act(async () => { finish(page(a, 10)); expect(await pending).toBe(false); });
  expect(hub.snapshot?.scope).toBe(b);
  await render(2);
  expect(hub.snapshot?.scope).toBe(a);
  expect(await old(1, '补充')).toBe(false);
  expect(http).toHaveBeenCalledTimes(4);
  await render(3);
  expect(hub.snapshot?.scope).toBeUndefined();
});

it('同 key 回选不能解锁确认，换版且结构有效才可显示新选择', async () => {
  const target = { kind: 'new', workspaceId: 'shop' };
  const snapshot = (revision: number, key: string, selected?: unknown) => new Response(JSON.stringify({
    revision, items: [], workspaces: [], flow: [{ kind: 'route', key, text: '修改', signal: 'new',
      workspaceIds: ['shop'], taskIds: [], selected }],
  }));
  http.mockResolvedValueOnce(snapshot(1, 'old')).mockResolvedValueOnce(snapshot(2, 'old', target))
    .mockResolvedValueOnce(snapshot(3, 'next', { kind: 'task', itemId: '2' })).mockResolvedValueOnce(snapshot(4, 'next', target));
  await render();
  await render(1);
  expect(hub.snapshot?.revision).toBe(1);
  await render(2);
  expect(hub.snapshot?.revision).toBe(1);
  await render(3);
  expect(hub.snapshot?.revision).toBe(4);
});

it('路由按版本令牌选择和确认，拦截过期、冻结改选和撤权后的回调', async () => {
  const target = { kind: 'new', workspaceId: 'shop' } as const;
  const route = (revision: number, key: string, disabled = false) => new Response(JSON.stringify({ revision, items: [],
    workspaces: [{ id: 'shop', name: '商城', path: '', aliases: [], description: '', lastUsed: '', disabled }],
    flow: [{ kind: 'route', key, text: '修改', signal: 'new', workspaceIds: ['shop'], taskIds: [],
      selected: revision > 1 ? target : undefined, frozen: revision > 2 }] }));
  const key = 'v1:/?%';
  http.mockResolvedValueOnce(route(1, key)).mockResolvedValueOnce(route(2, 'v2')).mockResolvedValueOnce(route(3, 'v3'));
  await render();
  const action = hub.action;
  const pick = { type: 'route', key, op: 'pick', target } as const;
  const confirm = { type: 'route', key, op: 'confirm' } as const;
  await act(async () => {
    expect(await action(confirm)).toBe(false);
    expect(await action(pick)).toBe(true);
    expect(await action(confirm)).toBe(false);
    expect(await action({ ...confirm, key: 'v2' })).toBe(true);
    expect(await action({ ...pick, key: 'v3' })).toBe(false);
  });
  expect(body(1)).toEqual({ clientId: expect.any(String), action: pick });
  expect(body(2)).toEqual({ clientId: expect.any(String), action: { ...confirm, key: 'v2' } });
  http.mockResolvedValueOnce(route(4, 'v3', true));
  await render(1);
  expect(await action({ ...confirm, key: 'v3' })).toBe(false);
  expect(http).toHaveBeenCalledTimes(4);
});

it('问答、新建和补充只发送原文和显式目标，未知结果跨重连沿用原号', async () => {
  await render();
  expect(http.mock.calls[0][0]).toBe('/api/hub');
  const target = { kind: 'new', workspaceId: 'shop' } as const;
  http.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(response(2));
  await act(async () => { expect(await hub.send(' 原文 ', target)).toBe(false); });
  expect(hub.error).toContain('未确认');
  expect(http.mock.calls[1][0]).toBe('/api/hub/send');
  expect(body(1)).toEqual({ clientId: expect.any(String), target, text: ' 原文 ' });
  http.mockImplementation(async () => response(3));
  await render(1);
  await act(async () => { await hub.send('问题', { kind: 'auto' }); await hub.send(' 原文 ', target); await hub.reply(7, '补充'); });
  expect(body(4).target).toEqual({ kind: 'auto' });
  expect(body(5)).toEqual(body(1));
  expect(body(6).target).toEqual({ kind: 'task', itemId: 7 });
  expect(hub.error).toBe('');
});

it('收件未结时加快只读刷新，收到答复后恢复普通间隔，不重复提交', async () => {
  await render();
  http.mockResolvedValueOnce(new Response(JSON.stringify({ revision: 2, items: [], workspaces: [],
    flow: [{ kind: 'front', key: 'f', text: '等待', waiting: true }] }))).mockResolvedValueOnce(response(3));
  await act(async () => { await hub.send('你好', { kind: 'auto' }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(hub.snapshot?.revision).toBe(3);
  expect(http.mock.calls.map(([url]) => url)).toEqual(['/api/hub', '/api/hub/send', '/api/hub']);
  await act(async () => { await vi.advanceTimersByTimeAsync(9999); });
  expect(http).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(http).toHaveBeenCalledTimes(4);
});

it('过期读取、旧身份与重复提交均不能覆盖较新结果', async () => {
  let finish!: (r: Response) => void;
  http.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  await render();
  http.mockResolvedValueOnce(response(5));
  await act(async () => {
    const write = hub.action({ type: 'intent', key: 'i', op: 'confirm' });
    expect(await hub.reply(7, '重复')).toBe(false);
    await write;
  });
  await act(async () => finish(response(2)));
  expect(hub.snapshot?.revision).toBe(5);
  expect(http).toHaveBeenCalledTimes(2);
  http.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  await render(1);
  await render(1, true, 'b');
  await act(async () => finish(response(9)));
  expect(hub.snapshot?.revision).toBe(1);
});

it('提交前按最新交付卡拦截合并，不拦截修改或放弃', async () => {
  const card = { kind: 'deliver', key: 'v', itemId: 1, summary: '交付', alsoPushed: [], unverified: [], choices: [] };
  const snapshot = (revision: number, flow: object[]) => new Response(JSON.stringify({ revision, items: [], workspaces: [], flow }));
  http.mockResolvedValueOnce(snapshot(1, [card]));
  await render();
  const action = hub.action;
  const blocked = [{ ...card, mergeAvailable: false }];
  http.mockResolvedValueOnce(snapshot(2, blocked));
  await render(1);
  expect(hub.snapshot?.flow).toEqual(blocked);
  expect(await action({ type: 'deliver', key: 'v', op: 'merge' })).toBe(false);
  expect(http).toHaveBeenCalledTimes(2);
  http.mockResolvedValueOnce(snapshot(3, blocked)).mockResolvedValueOnce(response(4));
  await act(async () => {
    expect(await hub.action({ type: 'deliver', key: 'v', op: 'revise', text: '调整' })).toBe(true);
    expect(await hub.action({ type: 'deliver', key: 'v', op: 'abandon' })).toBe(true);
  });
  expect(http).toHaveBeenCalledTimes(4);
});

it('交付冲突和未知结果不换号，禁止推送与修改路径', async () => {
  await render();
  const action = { type: 'deliver', key: 'v2', op: 'merge' } as const;
  for (const status of [503, 409, 200]) {
    http.mockResolvedValueOnce(response(3, status)).mockResolvedValueOnce(response(2));
    await act(async () => { expect(await hub.action(action)).toBe(status === 200); });
  }
  expect(http.mock.calls[1][0]).toBe('/api/hub/action');
  expect(body(1)).toEqual({ action, clientId: expect.any(String) });
  expect(body(3)).toEqual(body(1));
  expect(body(5)).toEqual(body(1));
  await act(async () => {
    expect(await hub.action({ ...action, op: 'merge-push' })).toBe(false);
    expect(await hub.action({ type: 'workspace', id: 'shop', patch: {} })).toBe(false);
    expect(await hub.action({ type: 'match', key: 'm', op: 'confirm' })).toBe(false);
  });
  expect(http).toHaveBeenCalledTimes(6);
});

it.each([400, 403, 409])('超时后重试遇到 %i，仍以原号核对，不把拒绝当作未受理证明', async status => {
  await render();
  const target = { kind: 'new', workspaceId: 'shop' } as const;
  http.mockImplementationOnce((_, init) => new Promise<Response>((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
  }));
  await act(async () => {
    const first = hub.send(' 原文 ', target);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await first).toBe(false);
  });
  expect(hub.error).toContain('未确认');
  await render(1);
  http.mockResolvedValueOnce(response(1, status));
  await act(async () => { expect(await hub.send(' 原文 ', target)).toBe(false); });
  expect(hub.failedText).toBe(' 原文 ');
  expect(hub.error).toContain(status === 409 ? '已变化' : status === 403 ? '不允许' : '请求有误');
  const posts = () => http.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)));
  http.mockImplementation(async (_, init) => init?.method === 'POST' ? response(1, 503) : response(1));
  await act(async () => {
    for (let i = 0; i < 32; i++) expect(await hub.reply(8, `其他${i}`)).toBe(false);
    expect(posts()).toHaveLength(34);
    expect(await hub.reply(8, '禁止新号')).toBe(false);
    expect(posts()).toHaveLength(34);
    // 满额时原号核对又遇 503，不得丢号或挤掉其余 32 条。
    expect(await hub.send(' 原文 ', target)).toBe(false);
    expect(posts()).toHaveLength(35);
    http.mockImplementation(async () => response(2));
    expect(await hub.send(' 原文 ', target)).toBe(true);
    expect(await hub.send(' 原文 ', target)).toBe(false);
    expect(posts()).toHaveLength(36);
    for (let i = 0; i < 32; i++) expect(await hub.reply(8, `其他${i}`)).toBe(true);
  });
  const writes = posts();
  expect(writes[0].clientId).toEqual(expect.any(String));
  expect([writes[1], writes[34], writes[35]]).toEqual(Array(3).fill(writes[0]));
  expect(writes.slice(36)).toEqual(writes.slice(2, 34));
  expect(new Set(writes.map(w => w.clientId)).size).toBe(33);
});

it('同文不同目标、卡 key、动作和空白隔离，反序核对 70 条被拒记录', async () => {
  await render();
  let status = 409;
  const ids: string[] = [];
  http.mockImplementation(async (_, init) => {
    if (init?.method !== 'POST') return response(1);
    ids.push(JSON.parse(String(init.body)).clientId);
    return response(2, status);
  });
  const writes = Array.from({ length: 65 }, (_, i) => () => hub.reply(i + 1, '相同'));
  writes.push(() => hub.reply(1, '相同 '), () => hub.send('相同', { kind: 'auto' }),
    () => hub.action({ type: 'deliver', key: 'd1', op: 'merge' }),
    () => hub.action({ type: 'deliver', key: 'd2', op: 'merge' }),
    () => hub.action({ type: 'deliver', key: 'd1', op: 'abandon' }));
  await act(async () => {
    for (const write of writes) expect(await write()).toBe(false);
    expect(new Set(ids).size).toBe(70);
    status = 200;
    for (const write of writes.reverse()) expect(await write()).toBe(true);
  });
  expect(ids.slice(70)).toEqual(ids.slice(0, 70).reverse());
});

it('切换身份、禁用、切回或重新启用后旧闭包均不发请求', async () => {
  await render();
  const rejectOld = async (old: typeof hub) => {
    const count = http.mock.calls.length;
    expect(await old.send('旧消息', { kind: 'auto' })).toBe(false);
    expect(await old.reply(1, '补充')).toBe(false);
    expect(await old.action({ type: 'intent', key: 'i', op: 'confirm' })).toBe(false);
    expect(http).toHaveBeenCalledTimes(count);
  };
  const a = hub;
  await render(0, true, 'b');
  await rejectOld(a);
  await render();
  await rejectOld(a);
  const current = hub;
  await render(0, false);
  await rejectOld(current);
  await render();
  await rejectOld(current);
  await act(async () => { expect(await hub.send('新消息', { kind: 'auto' })).toBe(true); });
});

it('损坏的数组元素不能覆盖快照或在 503 后解锁，合法载荷才恢复', async () => {
  await render();
  const previous = hub.snapshot;
  http.mockResolvedValueOnce(response(1, 503));
  await render(1);
  const item = { id: 1, title: '任务', machine: '本机', state: 'running', meta: '进行中' };
  const entry = { kind: 'user', key: 'u1', text: '提问' };
  const workspace = { id: 'w', name: '项目', path: '/work', description: '', aliases: [], disabled: false, lastUsed: '' };
  const valid = { revision: 2, items: [item], flow: [entry], workspaces: [workspace] };
  let epoch = 1;
  for (const [field, row] of [['items', { ...item, id: undefined }], ['flow', { ...entry, key: undefined }],
    ['workspaces', { ...workspace, id: undefined }]] as const) {
    for (const invalid of [null, 42, [], row]) {
      http.mockResolvedValueOnce(new Response(JSON.stringify({ ...valid, [field]: [invalid] })));
      await render(++epoch);
      expect(hub.snapshot).toBe(previous);
      expect(hub.writable).toBe(false);
      expect(await hub.reply(1, '补充')).toBe(false);
    }
  }
  http.mockResolvedValueOnce(new Response(JSON.stringify(valid)));
  await render(++epoch);
  expect(hub.snapshot).toEqual(valid);
  expect(hub.writable).toBe(true);
});

it('重复主键、残缺任务详情或卡片不覆盖快照，完整的各类卡片和任务详情才解锁', async () => {
  await render();
  const previous = hub.snapshot;
  http.mockResolvedValueOnce(response(1, 503));
  await render(1);
  const task = {
    stage: 'build',
    blocks: [{ id: 'b', title: '块', state: 'building', deps: [], files: [] }],
    members: [{ id: 'm', name: '成员', role: 'developer', tier: 'A', status: 'working', doing: '开发' }],
    modules: [{ id: 'a', name: '模块', x: 0, y: 0, change: 'new' }],
    edges: [{ from: 'a', to: 'a' }],
    revisions: [{ version: 1, what: '修改', why: '原因', affects: [], meaningChanged: false, see: '说明' }],
    messages: [{ id: 'msg', from: 'm', to: 'm', text: '进度', at: '10:00' }],
    log: [{ at: '10:00', text: '开始' }],
  } satisfies NonNullable<HubSnapshot['items'][number]['task']>;
  const valid = {
    revision: 2,
    items: [{ id: 1, title: '任务', machine: '本机', state: 'running', meta: '进行中', task }],
    workspaces: [{ id: 'w', name: '项目', path: '/work', description: '', aliases: [], disabled: false, lastUsed: '' }],
    flow: [
      { kind: 'user', key: 'w', text: '问题' },
      { kind: 'front', key: 'f', receipts: [{ title: '任务', how: '已建单' }] },
      { kind: 'choose', key: 'c', question: '选择', candidates: [{ id: 1, title: '任务' }] },
      { kind: 'result', key: 'r', itemId: 1 },
      { kind: 'match', key: 'm', workspaceId: 'w', text: '匹配', confidence: 80, seconds: 0 },
      { kind: 'intent', key: 'i', itemId: 1, goal: '目标', effects: [], seconds: 0 },
      { kind: 'decide', key: 'd', itemId: 1, question: '决定', options: [{ id: 'a', label: '同意', effect: '继续' }] },
      { kind: 'deliver', key: 'v', itemId: 1, summary: '交付', alsoPushed: [], unverified: [], choices: [] },
      { kind: 'notice', key: 'n', tone: 'info', text: '提示' },
    ],
  } satisfies HubSnapshot;
  let epoch = 1;
  async function reject(patch: object) {
    http.mockResolvedValueOnce(new Response(JSON.stringify({ ...valid, ...patch })));
    await render(++epoch);
    expect(hub.snapshot).toBe(previous);
    expect(hub.writable).toBe(false);
    expect(await hub.reply(1, '补充')).toBe(false);
  }
  await reject({ items: [...valid.items, { ...valid.items[0], title: '另一任务' }] });
  await reject({ flow: [...valid.flow, { kind: 'user', key: 'd', text: '重复' }] });
  await reject({ workspaces: [...valid.workspaces, { ...valid.workspaces[0], name: '另一项目' }] });
  for (const mergeAvailable of [true, 'false', null, 0]) {
    await reject({ flow: [{ ...valid.flow.find(e => e.kind === 'deliver'), mergeAvailable }] });
  }
  const rejectTask = (value: unknown) => reject({ items: [{ ...valid.items[0], task: value }] });
  for (const value of [null, {}, { ...task, stage: 'unknown' }, { ...task, skipped: [null] }]) await rejectTask(value);
  for (const [field, value] of Object.entries(task)) {
    await rejectTask({ ...task, [field]: undefined });
    if (Array.isArray(value)) {
      for (const child of Object.keys(value[0])) await rejectTask({ ...task, [field]: [{ ...value[0], [child]: undefined }] });
    }
  }
  for (const card of valid.flow) {
    for (const [field, value] of Object.entries(card)) {
      if (field !== 'receipts') await reject({ flow: [{ ...card, [field]: undefined }] });
      if (Array.isArray(value) && value.length) await reject({ flow: [{ ...card, [field]: [{}] }] });
    }
  }
  http.mockResolvedValueOnce(new Response(JSON.stringify(valid)));
  await render(++epoch);
  expect(hub.snapshot).toEqual(valid);
  expect(hub.writable).toBe(true);
});

it.each([503, 401, 403])('已有快照后刷新 %i 暂停全部写入口，恢复时保留输入草稿', async status => {
  function Composer() {
    hub = useHub(true, 0, 'a');
    return createElement(HubComposer, { live: true, error: hub.error, onSend: hub.writable ? hub.send : undefined });
  }
  await act(async () => root.render(createElement(Composer)));
  const stale = hub;
  const input = container.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, ' 草稿 ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  http.mockResolvedValueOnce(response(1, status)).mockRejectedValueOnce(new TypeError());
  await poll();
  expect(hub.snapshot).toBe(stale.snapshot);
  expect(hub.writable).toBe(false);
  expect(hub.error).toContain('暂停提交');
  expect(container.querySelector('textarea')?.value).toBe(' 草稿 ');
  expect(container.querySelector<HTMLButtonElement>('[aria-label="发送"]')?.disabled).toBe(true);
  expect(await stale.send('文本', { kind: 'auto' })).toBe(false);
  expect(await stale.reply(7, '补充')).toBe(false);
  expect(await stale.action({ type: 'intent', key: 'i', op: 'confirm' })).toBe(false);
  expect(http).toHaveBeenCalledTimes(2);
  await poll();
  expect(hub.writable).toBe(false);
  await poll();
  expect(hub.writable).toBe(true);
  expect(container.querySelector('textarea')?.value).toBe(' 草稿 ');
});

it('明确未启用时停止轮询并禁止提交，重连取得有效快照才恢复', async () => {
  http.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'HUB_DISABLED' }), { status: 503 }));
  await render();
  expect(hub.error).toContain('未启用管家');
  expect(hub.writable).toBe(false);
  expect(await hub.send('草稿', { kind: 'auto' })).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(http).toHaveBeenCalledTimes(1);
  await render(1);
  expect(hub.writable).toBe(true);
  expect(hub.error).toBe('');
});

it.each([403, 503])('首次读取 %i 明示原因，轮询恢复后清除提示', async status => {
  http.mockResolvedValueOnce(response(0, status));
  await render();
  expect(hub.snapshot).toBeUndefined();
  expect(hub.error).toContain(status === 403 ? '登录状态和访问权限' : '服务暂不可用');
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(hub.snapshot?.revision).toBe(1);
  expect(hub.error).toBe('');
});


it('超过 64 个冲突仍同号；改目标、成功后再发、换身份都用新号', async () => {
  await render();
  const ids: string[] = [];
  let status = 409;
  http.mockImplementation(async (_, init) => {
    if (init?.method !== 'POST') return response(1);
    ids.push(JSON.parse(String(init.body)).clientId);
    return response(2, status);
  });
  await act(async () => {
    for (let i = 0; i < 65; i++) expect(await hub.reply(7, `冲突${i}`)).toBe(false);
    expect(new Set(ids).size).toBe(65);
    status = 200;
    expect(await hub.reply(8, '冲突0')).toBe(true);
    expect(ids[65]).not.toBe(ids[0]);
    expect(await hub.send('冲突0', { itemId: 7, kind: 'task' })).toBe(true);
    expect(ids[66]).toBe(ids[0]);
    expect(await hub.reply(7, '冲突0')).toBe(true);
    expect(ids[67]).not.toBe(ids[0]);
  });
  await render(0, true, 'b');
  await act(async () => { expect(await hub.reply(7, '冲突1')).toBe(true); });
  expect(ids[68]).not.toBe(ids[1]);
});

it('连续冲突不占未知名额，冲突同号重试也不会挤掉真正的 503', async () => {
  await render();
  const writes: { clientId: string; text: string }[] = [];
  let status = 503;
  http.mockImplementation(async (_, init) => {
    if (init?.method !== 'POST') return response(1);
    writes.push(JSON.parse(String(init.body)));
    return response(2, status);
  });
  await act(async () => {
    for (let i = 0; i < 31; i++) expect(await hub.reply(7, `未明${i}`)).toBe(false);
    status = 409;
    for (let i = 0; i < 70; i++) expect(await hub.reply(7, `冲突${i}`)).toBe(false);
    status = 503;
    expect(await hub.reply(7, '冲突0')).toBe(false);
    expect(writes).toHaveLength(102);
    expect(writes[101]).toEqual(writes[31]);
    expect(await hub.reply(7, '新补充')).toBe(false);
    expect(writes).toHaveLength(102);
    status = 200;
    for (let i = 0; i < 31; i++) expect(await hub.reply(7, `未明${i}`)).toBe(true);
    expect(await hub.reply(7, '冲突0')).toBe(true);
    expect(writes.slice(102)).toEqual(writes.slice(0, 32));
  });
});

it('32 个真实未明结果仍禁止换号挤出，原号查证成功后才恢复名额', async () => {
  await render();
  http.mockImplementation(async (_, init) => init?.method === 'POST' ? response(1, 503) : response(1));
  await act(async () => {
    for (let i = 0; i < 32; i++) expect(await hub.reply(7, `未明${i}`)).toBe(false);
    const calls = http.mock.calls.length;
    expect(await hub.reply(7, '新补充')).toBe(false);
    expect(http).toHaveBeenCalledTimes(calls);
    http.mockImplementation(async () => response(2));
    expect(await hub.reply(7, '未明0')).toBe(true);
    expect(body(calls)).toEqual(body(1));
    expect(await hub.reply(7, '新补充')).toBe(true);
  });
});

it('只在管家可见时刷新，恢复连接立即补读', async () => {
  await render(0, false);
  expect(http).not.toHaveBeenCalled();
  await render();
  await render(1);
  expect(http).toHaveBeenCalledTimes(2);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(http).toHaveBeenCalledTimes(2);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(http).toHaveBeenCalledTimes(3);
});
