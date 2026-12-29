// @vitest-environment jsdom
// 回归测试：自动续轮（无 cosyee_user）replay 保留最后一轮、WS 断线重连后台补拉历史与其余时序检查。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DelegateJobInfo, ServerMsg } from '@cosyee/shared';

const h = vi.hoisted(() => ({
  history: vi.fn(),
  context: vi.fn(async () => null),
  listeners: new Set<(m: ServerMsg) => void>(),
  reconnectListeners: new Set<() => void>(),
  sent: [] as unknown[],
}));

vi.mock('../core/api', () => ({
  api: { browserCards: async () => ({ cards: [] }), history: h.history, context: h.context },
  socket: {
    on: (fn: (m: ServerMsg) => void) => {
      h.listeners.add(fn);
      return () => h.listeners.delete(fn);
    },
    onReconnect: (fn: () => void) => {
      h.reconnectListeners.add(fn);
      return () => h.reconnectListeners.delete(fn);
    },
    send: (m: unknown) => { h.sent.push(m); },
  },
}));

import { historyNotices } from '../core/reducer/history';
import { clearHistoryCache, getHistory } from '../core/historyCache';
import { isHiddenTurn } from '../ui/flow/format';
import { useSessionStream, type SessionView } from './useSessionStream';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SID = 's1';
const SID2 = 's2';
const CWD = 'F:\\w';

const oneTurnEntries = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: '你好' } },
  { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '在的' }] } },
];

const twoTurnEntries = [
  ...oneTurnEntries,
  { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: '继续' } },
  { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '好的' }] } },
];

const initEvent = { type: 'system', subtype: 'init', session_id: SID, model: 'claude-sonnet-4-6', cwd: CWD };
const statusOnlyEvent = { type: 'system', subtype: 'status', status: null, permissionMode: 'plan' };
const streamDeltaEvent = {
  type: 'stream_event',
  api_message_id: 'm_live',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正在处理…' } },
};
const assistantEvent = {
  type: 'assistant',
  message: { id: 'm_live', role: 'assistant', content: [{ type: 'text', text: '后台已完成' }] },
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let root: Root | null = null;
let host: HTMLElement | null = null;
let last: SessionView | null = null;

let older: ReturnType<typeof useSessionStream>['loadOlder'];
let allOlder: ReturnType<typeof useSessionStream>['loadAllOlder'];
let ensure: ReturnType<typeof useSessionStream>['ensureLoaded'];
function Probe({ id }: { id: string | null }) {
  const stream = useSessionStream(id, CWD, false);
  last = stream.view;
  older = stream.loadOlder;
  allOlder = stream.loadAllOlder;
  ensure = stream.ensureLoaded;
  return null;
}

async function flush() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function show(id: string | null) {
  if (!root) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(<Probe id={id} />));
  await flush();
}

function emit(m: ServerMsg) {
  act(() => { for (const fn of h.listeners) fn(m); });
}

function triggerReconnect() {
  act(() => { for (const fn of h.reconnectListeners) fn(); });
}

describe('按段游标回放', () => {
  const version = (dir = 'a', query = 'p') => `s4.${dir.repeat(43)}.${query.repeat(43)}`;
  const line = (seq: number) => seq * 2 ** 32 + 1;
  const gap = (seq: number) => ({ type: 'system', subtype: 'segment_unavailable', seq, reason: 'missing' });
  const rootEntries = (n: number) => [
    { type: 'user', uuid: `u${n}`, message: { role: 'user', content: `问题${n}` } },
    { type: 'assistant', uuid: `a${n}`, parentUuid: `u${n}`,
      message: { role: 'assistant', content: [{ type: 'text', text: `回答${n}` }] } },
  ];
  const page = (entries: unknown[], first: number, endLine: number, startTurn = 0, hasMore = false) => ({
    version: version(), entries, range: { startLine: line(first), endLine, startTurn }, hasMore, meta: {},
  });
  const notices = () => historyNotices(last!.conv.meta)?.map(n => [n.seq, n.beforeTurn]) ?? [];
  const ids = () => last!.conv.turns.map(t => t.userId);
  const reconnect = async () => { triggerReconnect(); await flush(); };

  it('首页从第零轮跨段，无断点或压缩标记也保留各根和答复', async () => {
    h.history.mockResolvedValueOnce(page([...oneTurnEntries, ...rootEntries(2)], 0, line(1) + 1));
    await show(SID);
    expect(ids()).toEqual(['u1', 'u2']);
    expect(last!.conv.turns.map(t => t.answer)).toEqual(['在的', '回答2']);
  });

  it('定位页跨段前插到零，保留末轮引用', async () => {
    h.history.mockResolvedValueOnce(page(rootEntries(3), 2, line(2) + 1, 2, true))
      .mockResolvedValueOnce(page([...oneTurnEntries, ...rootEntries(2)], 0, line(1) + 1));
    await show(SID);
    const tail = last!.conv.turns[0];
    await act(async () => { expect(await ensure(c => c.turns[0]?.userId === 'u1', 'u1')).toBe(true); });
    expect(ids()).toEqual(['u1', 'u2', 'u3']);
    expect(last!.conv.turns[2]).toBe(tail);
  });

  it.each([
    ['缺失变空', true, false, 3], ['空变缺失', false, true, 3],
    ['目录插入', true, true, 4], ['目录删除', true, true, 2],
  ] as const)('旧缓存已到底，%s 后重叠号与轮数相同也从新游标定位', async (_, wasMissing, missing, seq) => {
    const tail = page(rootEntries(2), 3, line(3) + 1, 1, true);
    const fresh = { ...page(rootEntries(2), seq, line(seq) + 1, 1, true), version: version('b') };
    const prefix = (broken: boolean, index: number) => broken ? [...oneTurnEntries, gap(index)] : oneTurnEntries;
    h.history.mockResolvedValueOnce(tail)
      .mockResolvedValueOnce(page(prefix(wasMissing, 2), 0, wasMissing ? line(2) : 2))
      .mockResolvedValueOnce(fresh)
      .mockResolvedValueOnce({ ...page(prefix(missing, seq - 1), 0, missing ? line(seq - 1) : 2), version: version('b', 'r') });
    await show(SID);
    await act(async () => { await ensure(c => c.turns.length === 2); });
    expect(last!.hasMore).toBe(false);
    await show(null);
    await show(SID);
    expect(h.history.mock.calls[2]![2].since).toBe(tail.version);
    expect(ids()).toEqual(['u2']);
    expect(notices()).toEqual([]);
    expect(last!.hasMore).toBe(true);
    expect(last!.startLine).toBe(line(seq));
    await act(async () => { expect(await ensure(c => c.turns[0]?.userId === 'u1', 'u1')).toBe(true); });
    expect(h.history.mock.calls[3]![2]).toMatchObject({ before: line(seq), locate: 'u1', turns: 1 });
    expect(notices()).toEqual(missing ? [[seq - 1, 1]] : []);
    expect(last!.hasMore).toBe(false);
  });

  it('版本缺失时不能用同一轮编号续接纯断点前缀', async () => {
    const tail = { ...page(rootEntries(2), 1, line(1) + 1, 0, true), version: undefined };
    h.history.mockResolvedValueOnce(tail).mockResolvedValueOnce(page([gap(0)], 0, 1))
      .mockResolvedValueOnce(tail).mockResolvedValueOnce(tail);
    await show(SID);
    await act(async () => { await ensure(c => !!historyNotices(c.meta)); });
    await reconnect();
    expect(notices()).toEqual([]);
    expect(last!.hasMore).toBe(true);
  });

  it('旧 locate 在新首页后完成，同一最大安全游标也不能回填或清除新请求', async () => {
    const max = Number.MAX_SAFE_INTEGER;
    const tail = { ...page(rootEntries(2), 0, max, 1, true), range: { startLine: max, endLine: max, startTurn: 1 } };
    const late = deferred<unknown>();
    const current = deferred<unknown>();
    h.history.mockResolvedValueOnce(tail).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ ...tail, version: version('a', 'q') }).mockReturnValueOnce(current.promise);
    await show(SID);
    let stale!: Promise<boolean>;
    let pending!: Promise<boolean>;
    const find = () => ensure(c => c.turns[0]?.userId === 'u1', 'u1');
    act(() => { stale = find(); });
    expect(h.history.mock.calls[1]![2]).toMatchObject({ before: max, locate: 'u1' });
    await reconnect();
    act(() => { pending = find(); });
    expect(h.history.mock.calls[3]![2]).toMatchObject({ before: max, locate: 'u1' });
    await act(async () => {
      late.resolve(page([...oneTurnEntries, gap(1)], 0, line(1)));
      expect(await stale).toBe(false);
    });
    expect(ids()).toEqual(['u2']);
    expect(last!.loadingMore).toBe(true);
    await act(async () => { current.resolve(page(oneTurnEntries, 0, 2)); expect(await pending).toBe(true); });
    expect(ids()).toEqual(['u1', 'u2']);
    expect(notices()).toEqual([]);
  });

  it.each([false, true])('首页校验失败不是读完；恢复后全量只用新游标，旧缓存到底=%s', async (done) => {
    const tail = page(rootEntries(2), 2, line(2) + 1, 1, true);
    const fresh = { ...page(rootEntries(2), 3, line(3) + 1, 1, true), version: version('a', 'q') };
    h.history.mockResolvedValueOnce(tail);
    await show(SID);
    if (done) {
      h.history.mockResolvedValueOnce(page([...oneTurnEntries, gap(1)], 0, line(1)));
      await act(async () => { expect(await allOlder()).toBe(true); });
    }
    const before = last!.conv;
    h.history.mockRejectedValueOnce(new Error('断线')).mockRejectedValueOnce(new Error('仍不可用'))
      .mockResolvedValueOnce(fresh).mockResolvedValueOnce(page(oneTurnEntries, 0, 2));
    await reconnect();
    expect(last!.hasMore).toBe(!done);
    await act(async () => { expect(await allOlder()).toBe(false); });
    expect(last!.conv).toBe(before);
    expect(h.history.mock.calls.at(-1)![2]).toMatchObject({ since: tail.version, turns: 1 });
    expect(h.history.mock.calls.at(-1)![2].before).toBeUndefined();
    await act(async () => { expect(await allOlder()).toBe(true); });
    expect(h.history.mock.calls.at(-1)![2]).toMatchObject({ turns: 'all', before: line(3) });
    expect(ids()).toEqual(['u1', 'u2']);
    expect(notices()).toEqual([]);
    expect(last!.hasMore).toBe(false);
  });

  it('缓存校验失败后普通翻页先重试首页；校验期间不发旧 locate 或全量请求', async () => {
    const tail = page(rootEntries(2), 1, line(1) + 1, 1, true);
    const check = deferred<unknown>();
    h.history.mockResolvedValueOnce(tail).mockRejectedValueOnce(new Error('断线'))
      .mockReturnValueOnce(check.promise).mockResolvedValueOnce(page(oneTurnEntries, 0, 2));
    await show(SID);
    await show(null);
    await show(SID);
    let pending!: Promise<boolean>;
    act(() => { pending = older(); });
    await act(async () => {
      expect(await allOlder()).toBe(false);
      expect(await ensure(c => c.turns.length === 2, 'u1')).toBe(false);
    });
    expect(h.history).toHaveBeenCalledTimes(3);
    expect(h.history.mock.calls[2]![2].before).toBeUndefined();
    await act(async () => {
      check.resolve({ version: tail.version, unchanged: true });
      expect(await pending).toBe(true);
    });
    expect(h.history.mock.calls[3]![2].before).toBe(line(1));
    expect(ids()).toEqual(['u1', 'u2']);
  });

  it('旧缓存已到底但首页未核验，定位可重试并命中新首页', async () => {
    h.history.mockResolvedValueOnce(page(rootEntries(2), 1, line(1) + 1))
      .mockRejectedValueOnce(new Error('断线'))
      .mockResolvedValueOnce({ ...page(oneTurnEntries, 0, 2), version: version('a', 'q') });
    await show(SID);
    await reconnect();
    expect(last!.hasMore).toBe(false);
    await act(async () => {
      expect(await ensure(c => c.turns[0]?.userId === 'u1', 'u1')).toBe(true);
    });
    expect(ids()).toEqual(['u1']);
    expect(h.history).toHaveBeenCalledTimes(3);
    expect(h.history.mock.calls[2]![2].before).toBeUndefined();
  });

  it.each([false, true])('重连隔离普通翻页和真实定位请求，旧 locate=%s', async (oldLocate) => {
    const { api } = await vi.importActual<typeof import('../core/api')>('../core/api');
    const tail = page(rootEntries(2), 1, line(1) + 1, 1, true);
    const late = deferred<Response>();
    const current = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(late.promise).mockReturnValueOnce(current.promise);
    const response = (entries: unknown[]) => ({ ok: true, status: 200, json: async () => page(entries, 0, 2) }) as Response;
    vi.stubGlobal('fetch', fetchMock);
    try {
      h.history.mockResolvedValueOnce(tail).mockImplementationOnce(api.history)
        .mockResolvedValueOnce({ ...tail, version: version('a', 'q') }).mockImplementationOnce(api.history);
      await show(SID);
      const locate = () => ensure(c => c.turns[0]?.userId === 'u1', 'u1');
      let prior!: Promise<boolean>;
      let next!: Promise<boolean>;
      act(() => { prior = oldLocate ? locate() : older(); });
      await reconnect();
      act(() => { next = oldLocate ? older() : locate(); });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
      const queries = fetchMock.mock.calls.map(([url]) => new URL(String(url), window.location.href).searchParams);
      expect(queries.map(q => q.get('locate'))).toEqual(oldLocate ? ['u1', null] : [null, 'u1']);
      expect(queries.map(q => q.get('before'))).toEqual([String(line(1)), String(line(1))]);
      await act(async () => { late.resolve(response([...oneTurnEntries, gap(0)])); expect(await prior).toBe(false); });
      expect(last!.loadingMore).toBe(true);
      expect(ids()).toEqual(['u2']);
      await act(async () => { current.resolve(response(oneTurnEntries)); expect(await next).toBe(true); });
      expect(ids()).toEqual(['u1', 'u2']);
      expect(notices()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('普通单文件尾部追加仍保留已加载旧轮', async () => {
    const tail = { ...page(twoTurnEntries.slice(2), 0, 4, 1, true), range: { startLine: 3, startTurn: 1, endLine: 4 } };
    h.history.mockResolvedValueOnce({ ...tail, version: '6.100.1000' })
      .mockResolvedValueOnce({ ...page(oneTurnEntries, 0, 2), version: '6.100.1000' })
      .mockResolvedValueOnce({ ...tail, version: '6.120.1001.5' });
    await show(SID);
    await act(async () => { await ensure(c => c.turns.length === 2); });
    const old = last!.conv.turns[0];
    await reconnect();
    expect(ids()).toEqual(['u1', 'u2']);
    expect(last!.conv.turns[0]).toBe(old);
  });

  it('不重连：[A,B,C] 前插 X，旧 before 仍在界内却跳过 B；只恢复首页，下一次从新游标读 B', async () => {
    const tail = page(rootEntries(3), 2, line(2) + 1, 2, true);
    const fresh = { ...page(rootEntries(3), 3, line(3) + 1, 3, true), version: version('b') };
    h.history.mockResolvedValueOnce(tail)
      .mockResolvedValueOnce({ ...page([...oneTurnEntries, gap(0)], 1, line(1) + 1, 1, true), version: version('b', 'q') })
      .mockResolvedValueOnce(fresh)
      .mockResolvedValueOnce({ ...page(rootEntries(2), 2, line(2) + 1, 2, true), version: version('b', 'r') });
    await show(SID);
    await act(async () => { expect(await older()).toBe(false); });
    expect(h.history).toHaveBeenCalledTimes(3);
    expect(h.history.mock.calls[2]![2]).toMatchObject({ turns: 1, bypassPrefetch: true });
    expect(h.history.mock.calls[2]![2].since).toBeUndefined();
    expect(ids()).toEqual(['u3']);
    expect(notices()).toEqual([]);
    expect(getHistory(CWD, SID)?.version).toBe(fresh.version);
    await act(async () => { expect(await older()).toBe(true); });
    expect(h.history.mock.calls[3]![2].before).toBe(line(3));
    expect(ids()).toEqual(['u2', 'u3']);
    expect(h.history).toHaveBeenCalledTimes(4);
    expect(getHistory(CWD, SID)?.version).toBe(fresh.version);
  });

  it.each(['删除后空定位', '目录不符', '旧页无证', '旧版43位', '摘要截断', '越界拒绝'])('%s：不拼页，恢复失败不报成功、不循环', async mode => {
    const old = '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU';
    const tail = { ...page(rootEntries(3), 2, line(2) + 1, 2, true), version: mode === '旧版43位' ? old : version() };
    const stamp = mode === '旧页无证' ? undefined : mode === '旧版43位' ? old
      : mode === '摘要截断' ? version().slice(0, -1) : version('b');
    h.history.mockResolvedValueOnce(tail);
    if (mode === '越界拒绝') h.history.mockRejectedValueOnce(new Error('分段历史游标无效'));
    else h.history.mockResolvedValueOnce({ ...page(mode === '删除后空定位' ? [] : oneTurnEntries, 0, 2), version: stamp });
    h.history.mockRejectedValueOnce(new Error('离线'));
    await show(SID);
    await act(async () => {
      const ok = mode === '删除后空定位' ? await ensure(c => c.turns[0]?.userId === 'u1', 'u1') : await allOlder();
      expect(ok).toBe(false);
    });
    expect(h.history).toHaveBeenCalledTimes(3);
    expect(h.history.mock.calls[2]![2].before).toBeUndefined();
    expect(h.history.mock.calls[2]![2].bypassPrefetch).toBe(true);
    expect(ids()).toEqual(['u3']);
    expect(last!.hasMore).toBe(true);
    expect(getHistory(CWD, SID)).toBeUndefined();
  });

  it('全量遇到跨目录，恢复首页也无证：不报到底，下一次显式请求才重试', async () => {
    const invalid = { ...page(oneTurnEntries, 0, 2), version: undefined };
    h.history.mockResolvedValueOnce(page(rootEntries(3), 2, line(2) + 1, 2, true))
      .mockResolvedValueOnce({ ...page(oneTurnEntries, 0, 2), version: version('b') })
      .mockResolvedValueOnce(invalid).mockResolvedValueOnce(invalid);
    await show(SID);
    for (const count of [3, 4]) {
      await act(async () => { expect(await allOlder()).toBe(false); });
      expect(h.history).toHaveBeenCalledTimes(count);
      expect(h.history.mock.calls.at(-1)![2].bypassPrefetch).toBe(true);
      expect(ids()).toEqual(['u3']);
      expect(last!.hasMore).toBe(true);
    }
  });

  it('异步恢复期间重放 WS，失效页与等待它的定位都不能回填', async () => {
    const late = deferred<unknown>();
    const head = deferred<unknown>();
    h.history.mockResolvedValueOnce(page(rootEntries(3), 2, line(2) + 1, 2, true))
      .mockReturnValueOnce(late.promise).mockReturnValueOnce(head.promise);
    await show(SID);
    let first!: Promise<boolean>;
    let waiting!: Promise<boolean>;
    act(() => { first = older(); waiting = ensure(c => c.turns[0]?.userId === 'u1', 'u1'); });
    subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u4', text: '实时', at: 1 }]);
    await act(async () => { late.resolve({ ...page(oneTurnEntries, 0, 2), version: version('b', 'r') }); });
    expect(h.history).toHaveBeenCalledTimes(3);
    emit({ t: 'event', sessionId: SID, e: assistantEvent } as ServerMsg);
    await act(async () => {
      head.resolve({ ...page(rootEntries(3), 1, line(1) + 1, 1, true), version: version('b') });
      expect(await first).toBe(false);
      expect(await waiting).toBe(false);
    });
    expect(ids()).toEqual(['u3', 'u4']);
    expect(last!.conv.turns.at(-1)?.answer).toBe('后台已完成');
    expect(h.history).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])('目录恢复失败后保留翻页及重试间的 WS，重试成功只重放一次；单文件切分段=%s', async single => {
    const tail = single
      ? { ...page(rootEntries(3), 0, 6, 2, true), version: '6.100.1', range: { startLine: 5, endLine: 6, startTurn: 2 } }
      : page(rootEntries(3), 2, line(2) + 1, 2, true);
    const late = deferred<unknown>();
    h.history.mockResolvedValueOnce(tail).mockReturnValueOnce(late.promise)
      .mockRejectedValueOnce(new Error('暂时离线'))
      .mockResolvedValueOnce({ ...page(rootEntries(3), 1, line(1) + 1, 1, true), version: version('b') })
      .mockResolvedValueOnce({ ...page(rootEntries(2), 0, 2), version: version('b', 'q') });
    await show(SID);
    let request!: Promise<boolean>;
    act(() => { request = allOlder(); });
    subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u4', text: '实时', at: 1 }]);
    await act(async () => {
      late.resolve({ ...page(oneTurnEntries, 0, 2), version: version('b', 'r') });
      expect(await request).toBe(false);
    });
    expect(ids()).toEqual(['u3', 'u4']);
    expect(h.history).toHaveBeenCalledTimes(3);
    emit({ t: 'event', sessionId: SID, e: assistantEvent } as ServerMsg);
    emit({ t: 'status', sessionId: SID, status: 'running' } as ServerMsg);
    await act(async () => { expect(await allOlder()).toBe(true); });
    expect(h.history.mock.calls[3]![2].bypassPrefetch).toBe(true);
    expect(h.history.mock.calls[4]![2].before).toBe(line(1));
    expect(ids()).toEqual(['u2', 'u3', 'u4']);
    expect(last!.conv.turns.at(-1)?.answer).toBe('后台已完成');
  });

  it.each(['hasMore', 'range'])('合法 s4 和正文缺 %s：旧页、恢复首页、显式重试都不能报读全', async field => {
    const bad = { ...page(oneTurnEntries, 0, 2), version: version('a', 'q'), [field]: undefined };
    h.history.mockResolvedValueOnce(page(rootEntries(3), 2, line(2) + 1, 2, true))
      .mockResolvedValueOnce(bad).mockResolvedValueOnce(bad).mockResolvedValueOnce(bad);
    await show(SID);
    for (const count of [3, 4]) {
      await act(async () => { expect(await allOlder()).toBe(false); });
      expect(h.history).toHaveBeenCalledTimes(count);
      expect(ids()).toEqual(['u3']);
      expect(last!.hasMore).toBe(true);
      expect(getHistory(CWD, SID)).toBeUndefined();
    }
  });

  it.each(['hasMore', 'range'])('初始 s4 首页缺 %s 也不能让全量短路成功', async field => {
    const bad = { ...page(oneTurnEntries, 0, 2), [field]: undefined };
    h.history.mockResolvedValueOnce(bad).mockResolvedValueOnce(bad);
    await show(SID);
    await act(async () => { expect(await allOlder()).toBe(false); });
    expect(h.history).toHaveBeenCalledTimes(2);
    expect(getHistory(CWD, SID)).toBeUndefined();
  });

  it('同目录定位仅比较目录摘要，首页重连仍比较完整版本', async () => {
    const tail = page(rootEntries(2), 1, line(1) + 1, 1, true);
    h.history.mockResolvedValueOnce(tail).mockResolvedValueOnce({ ...page(oneTurnEntries, 0, 2), version: version('a', 'r') })
      .mockResolvedValueOnce({ ...tail, version: version('a', 'q') });
    await show(SID);
    await act(async () => { expect(await ensure(c => c.turns[0]?.userId === 'u1', 'u1')).toBe(true); });
    expect(h.history).toHaveBeenCalledTimes(2);
    await reconnect();
    expect(h.history.mock.calls[2]![2].since).toBe(tail.version);
    expect(ids()).toEqual(['u2']);
    expect(last!.hasMore).toBe(true);
  });

  it('传统单段仍按末叶裁掉废弃的用户根', async () => {
    h.history.mockResolvedValueOnce(page([...oneTurnEntries, ...rootEntries(2)], 0, 4));
    await show(SID);
    expect(ids()).toEqual(['u2']);
  });

  it('重连保留边界前断点，替换尾部提示；同段恢复后不保留旧提示', async () => {
    const tail = page([...rootEntries(2), gap(3)], 2, line(3), 1, true);
    h.history.mockResolvedValueOnce(tail)
      .mockResolvedValueOnce(page([...oneTurnEntries, gap(1)], 0, line(1)))
      .mockResolvedValueOnce(tail)
      .mockResolvedValueOnce({ ...page([...rootEntries(2), ...rootEntries(3)], 2, line(3) + 1, 1, true), version: version('a', 'q') })
      .mockResolvedValueOnce(page([...oneTurnEntries, gap(1)], 0, line(1)));
    await show(SID);
    await act(async () => { await ensure(c => c.turns.length === 2); });
    const old = last!.conv;
    await reconnect();
    expect(notices()).toEqual([[1, 1], [3, 2]]);
    await reconnect();
    expect(notices()).toEqual([]);
    expect(ids()).toEqual(['u2', 'u3']);
    await act(async () => { await ensure(c => c.turns.length === 3); });
    expect(notices()).toEqual([[1, 1]]);
    expect(ids()).toEqual(['u1', 'u2', 'u3']);
    expect(historyNotices(old.meta)).toHaveLength(2);
  });

  it('零轮偏移仍能在重连后翻到纯断点页，读完不再开放翻页', async () => {
    const tail = page(rootEntries(2), 3, line(3) + 1, 1, true);
    h.history.mockResolvedValueOnce(tail)
      .mockResolvedValueOnce(page(oneTurnEntries, 2, line(2) + 1, 0, true))
      .mockResolvedValueOnce(tail)
      .mockResolvedValueOnce(page([gap(1)], 1, line(1)))
      .mockResolvedValueOnce(tail);
    await show(SID);
    await act(async () => { await ensure(c => c.turns.length === 2); });
    await reconnect();
    expect(last!.startLine).toBe(line(2));
    expect(last!.hasMore).toBe(true);
    await act(async () => { expect(await ensure(c => !!historyNotices(c.meta))).toBe(true); });
    expect(h.history.mock.calls[3]![2].before).toBe(line(2));
    await reconnect();
    expect(last!.startLine).toBe(line(1));
    expect(last!.hasMore).toBe(false);
    expect(notices()).toEqual([[1, 0]]);
    expect(ids()).toEqual(['u1', 'u2']);
  });

  it('只前插过断点，同版本且重叠轮一致才保留；整页恢复清掉断点', async () => {
    const tail = page(rootEntries(2), 1, line(1) + 1, 0, true);
    h.history.mockResolvedValueOnce(tail).mockResolvedValueOnce(page([gap(0)], 0, 1))
      .mockResolvedValueOnce(tail)
      .mockResolvedValueOnce({ ...page([...oneTurnEntries, ...rootEntries(2)], 0, line(1) + 1), version: version('a', 'q') });
    await show(SID);
    await act(async () => { await ensure(c => !!historyNotices(c.meta)); });
    await reconnect();
    expect(notices()).toEqual([[0, 0]]);
    expect(last!.hasMore).toBe(false);
    await reconnect();
    expect(notices()).toEqual([]);
    expect(ids()).toEqual(['u1', 'u2']);
  });
});

it('重连成功清除首次加载错误', async () => {
  h.history.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ entries: oneTurnEntries });
  await show(SID);
  expect(last?.loadError).toBe('offline');
  triggerReconnect();
  await flush();
  expect(last?.loadError).toBeUndefined();
});

it('跨轮重连补回断线时的未完成回答', async () => {
  h.history.mockResolvedValueOnce({ entries: oneTurnEntries.slice(0, 1) })
    .mockResolvedValueOnce({ entries: twoTurnEntries.slice(2), range: { startLine: 3, startTurn: 1 }, hasMore: true })
    .mockResolvedValueOnce({ version: 'v2', entries: twoTurnEntries, range: { startLine: 1, startTurn: 0 } })
    .mockResolvedValueOnce({ version: 'v2', unchanged: true });
  await show(SID);
  subscribeBurst(SID, [initEvent, streamDeltaEvent]);
  triggerReconnect();
  emit({ t: 'status', sessionId: SID, status: 'idle' } as ServerMsg);
  await flush();
  expect(last?.conv.turns[0]?.answer).toBe('在的');
  await show(null);
  await show(SID);
  expect(h.history.mock.calls[3]![2].since).toBe('v2');
  expect(last?.conv.turns[0]?.answer).toBe('在的');
  expect(last?.hasMore).toBe(false);
});

it('切换会话取消未完成的历史请求', async () => {
  h.history.mockImplementation(() => new Promise(() => {}));
  await show(SID);
  await show(SID2);
  expect(h.history.mock.calls[0]![2].signal?.aborted).toBe(true);
});

it('交接快照不等历史，重连补发覆盖断线前的进度，切换会话隔离旧推送', async () => {
  const hist = deferred<{ entries: unknown[] }>();
  h.history.mockResolvedValueOnce({ entries: oneTurnEntries }).mockReturnValueOnce(hist.promise)
    .mockResolvedValueOnce({ entries: oneTurnEntries });
  await show(SID);
  expect(last?.handoff).toBeNull();
  const info = { state: 'wrapping', total: 3, remaining: 2 } as const;
  emit({ t: 'handoff', sessionId: SID, info });
  expect(last?.handoff).toEqual(info);
  triggerReconnect();
  emit({ t: 'handoff', sessionId: SID, info: { ...info, remaining: 0 } });
  expect(last?.handoff?.remaining).toBe(0);
  hist.resolve({ entries: twoTurnEntries });
  await flush();
  expect(last?.handoff).toEqual({ ...info, remaining: 0 });
  emit({ t: 'handoff', sessionId: SID, info: null });
  expect(last?.handoff).toBeNull();
  emit({ t: 'handoff', sessionId: SID, info: { state: 'preparing' } });
  await show(SID2);
  expect(last?.handoff).toBeNull();
  emit({ t: 'handoff', sessionId: SID, info: { state: 'done', newSessionId: 'next' } });
  expect(last?.handoff).toBeNull();
  emit({ t: 'handoff', sessionId: SID2, info: { state: 'failed', error: '整理账号不可用' } });
  expect(last?.handoff?.error).toBe('整理账号不可用');
});

it('定位旧消息只补一次历史', async () => {
  h.history.mockResolvedValueOnce({ version: '6.100.1', entries: twoTurnEntries.slice(2), range: { startLine: 3, startTurn: 1 }, hasMore: true })
    .mockResolvedValueOnce({ version: '6.100.1', entries: oneTurnEntries, range: { startLine: 1, startTurn: 0 } });
  await show(SID);
  await act(async () => {
    expect(await ensure(c => c.turns.some(t => t.userId === 'u1'), 'u1')).toBe(true);
  });
  expect(h.history).toHaveBeenCalledTimes(2);
  expect(h.history.mock.calls[1]![2].locate).toBe('u1');
});

function visibleTurns(v: SessionView | null) {
  if (!v) return [];
  return v.conv.turns.filter((t) => !isHiddenTurn(t));
}

function subscribeBurst(sid: string, replayEvents: unknown[], delegates: DelegateJobInfo[] = []) {
  emit({ t: 'status', sessionId: sid, status: 'running' } as ServerMsg);
  emit({ t: 'stop', sessionId: sid, info: null } as ServerMsg);
  if (replayEvents.length > 0) {
    emit({ t: 'replay', sessionId: sid, events: replayEvents, status: 'running' } as ServerMsg);
  }
  emit({ t: 'queue', sessionId: sid, items: [] } as ServerMsg);
  emit({ t: 'prompts', sessionId: sid, items: [] } as ServerMsg);
  emit({ t: 'delegates', sessionId: sid, jobs: delegates } as ServerMsg);
}

beforeEach(() => {
  clearHistoryCache();
  h.history.mockReset();
  h.context.mockReset().mockResolvedValue(null);
  h.sent.length = 0;
  last = null;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

describe('useSessionStream 自动续轮与断线重连回归测试', () => {
  describe('1. 自动续轮 replay（无 cosyee_user 但含开轮事件）保留最后一轮并置为进行中', () => {
    it('1 轮历史 + 先收到无 cosyee_user 但含开轮事件的 replay，后返回历史 → 保留 1 轮且最后一轮为 running', async () => {
      const hist = deferred<{ version: string; entries: unknown[] }>();
      h.history.mockReturnValueOnce(hist.promise);

      await show(SID);
      // 服务端 subscribe 推送（早于 history 返回）：后台子代理完成或注入通知自动续轮时，buffer 里没有 cosyee_user
      subscribeBurst(SID, [initEvent, streamDeltaEvent, assistantEvent]);

      await act(async () => {
        hist.resolve({ version: 'v1', entries: oneTurnEntries });
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBeUndefined();
      expect(last!.status).toBe('running');
      const turns = visibleTurns(last);
      expect(turns).toHaveLength(1);
      expect(turns[turns.length - 1].status).toBe('running');
    });

    it('1 轮历史 + history 先返回、WS status/replay 后到达且仅含 system/init → 保留 1 轮且最后一轮为 running', async () => {
      h.history.mockResolvedValueOnce({ version: 'v1', entries: oneTurnEntries });
      await show(SID);
      expect(visibleTurns(last)).toHaveLength(1);

      subscribeBurst(SID, [initEvent]);

      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBeUndefined();
      expect(last!.status).toBe('running');
      const turns = visibleTurns(last);
      expect(turns).toHaveLength(1);
      expect(turns[turns.length - 1].status).toBe('running');
    });

    it('2 轮历史 + 多次重放同一份无 cosyee_user 的 replay → 轮数保持为 2、最后一轮为 running 且幂等', async () => {
      h.history.mockResolvedValueOnce({ version: 'v1', entries: twoTurnEntries });
      await show(SID);
      expect(visibleTurns(last)).toHaveLength(2);

      // 首次订阅 replay
      subscribeBurst(SID, [initEvent, assistantEvent]);
      const afterFirst = visibleTurns(last);
      expect(afterFirst).toHaveLength(2);
      expect(afterFirst[afterFirst.length - 1].status).toBe('running');

      // 重复重放同一份 replay（幂等，不再吃掉轮次也不重复内容）
      subscribeBurst(SID, [initEvent, assistantEvent]);
      subscribeBurst(SID, [initEvent, assistantEvent]);

      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBeUndefined();
      expect(last!.status).toBe('running');
      const afterRepeat = visibleTurns(last);
      expect(afterRepeat).toHaveLength(2);
      expect(afterRepeat[afterRepeat.length - 1].status).toBe('running');
      expect(afterRepeat).toEqual(afterFirst);
    });
  });

  describe('2. WS 断线重连（onReconnect）后台补拉历史', () => {
    it('已加载完的会话触发 onReconnect → 重拉历史、期间 loading 保持 false 且 turns 不清空；新历史返回后重建并正确接上带 id 的 replay 不重复', async () => {
      h.history.mockResolvedValueOnce({ version: 'v1', entries: oneTurnEntries });
      await show(SID);
      expect(h.history).toHaveBeenCalledTimes(1);
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last)).toHaveLength(1);

      // 断线重连：后台再次拉历史，期间画面保持不动
      const rehist = deferred<{ version: string; entries: unknown[] }>();
      h.history.mockReturnValueOnce(rehist.promise);

      triggerReconnect();
      expect(h.history).toHaveBeenCalledTimes(2);
      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBeUndefined();
      expect(visibleTurns(last)).toHaveLength(1);

      // 断线期间多出一轮的新历史返回
      await act(async () => {
        rehist.resolve({ version: 'v2', entries: twoTurnEntries });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBeUndefined();
      expect(visibleTurns(last)).toHaveLength(2);

      // 之后收到带 cosyee_user id 命中最后一轮的 replay，正确接上不重复
      subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u2', text: '继续', at: 1 }, assistantEvent]);
      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBeUndefined();
      expect(last!.status).toBe('running');
      expect(visibleTurns(last)).toHaveLength(2);
    });

    it('重连补拉历史 reject 时 → 保留当前 turns，loading 保持 false 且 loadError 仍为 undefined', async () => {
      h.history.mockResolvedValueOnce({ version: 'v1', entries: oneTurnEntries });
      await show(SID);
      const before = visibleTurns(last);
      expect(before).toHaveLength(1);

      h.history.mockRejectedValueOnce(new Error('reconnect network error'));
      triggerReconnect();
      await flush();

      expect(h.history).toHaveBeenCalledTimes(2);
      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBeUndefined();
      expect(visibleTurns(last)).toEqual(before);
    });

    it('运行中重连时已知会话在跑：直接不带 since 拉历史，不触发串行二次请求', async () => {
      h.history.mockResolvedValueOnce({ version: 'v1', entries: oneTurnEntries });
      await show(SID);
      // 此时缓存里有 v1，随后会话进入 running 状态
      subscribeBurst(SID, [initEvent]);
      expect(last!.status).toBe('running');

      h.history.mockResolvedValueOnce({ version: 'v2', entries: twoTurnEntries });
      triggerReconnect();
      await flush();

      expect(h.history).toHaveBeenCalledTimes(2);
      const secondOpts = h.history.mock.calls[1]![2] as { since?: string; turns?: number } | undefined;
      expect(secondOpts?.since).toBeUndefined();
      expect(visibleTurns(last)).toHaveLength(2);
    });
  });

  describe('3. 其余时序矩阵回归检查', () => {
    it('history 早于 / 晚于 WS status+replay（含 cosyee_user 带 id、命中历史）→ 正常不空', async () => {
      // 早于 WS
      h.history.mockResolvedValueOnce({ version: 'v1', entries: twoTurnEntries });
      await show(SID);
      subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u2', text: '继续', at: 1 }, assistantEvent]);
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(2);

      // 晚于 WS
      await show(null);
      const hist = deferred<{ version: string; entries: unknown[] }>();
      h.history.mockReturnValueOnce(hist.promise);
      await show(SID);
      subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u2', text: '继续', at: 1 }, assistantEvent]);
      await act(async () => { hist.resolve({ version: 'v2', entries: twoTurnEntries }); await new Promise((r) => setTimeout(r, 0)); });
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(2);
    });

    it('replay 中 cosyee_user 不带 id / id 在历史中找不到 / 只有 system/status 零散事件 → 正常不空', async () => {
      // 不带 id，文案相同
      h.history.mockResolvedValueOnce({ version: 'v1', entries: oneTurnEntries });
      await show(SID);
      subscribeBurst(SID, [{ type: 'cosyee_user', text: '你好', at: 1 }, assistantEvent]);
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(1);

      // id 找不到
      await show(null);
      h.history.mockResolvedValueOnce({ version: 'v2', entries: oneTurnEntries });
      await show(SID);
      subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u_new', text: '新消息', at: 2 }, assistantEvent]);
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(2);

      // 只有 system/status 零散事件
      await show(null);
      h.history.mockResolvedValueOnce({ version: 'v3', entries: oneTurnEntries });
      await show(SID);
      subscribeBurst(SID, [statusOnlyEvent]);
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(1);
    });

    it('historyCache 命中（unchanged）：不在跑 / 在跑 / status 晚到 → 正常不空', async () => {
      // 先落缓存
      h.history.mockResolvedValueOnce({ version: 'v1', entries: twoTurnEntries });
      await show(SID);
      await show(null);

      // unchanged + status 晚到
      h.history.mockResolvedValueOnce({ version: 'v1', unchanged: true });
      await show(SID);
      subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u2', text: '继续', at: 1 }, assistantEvent]);
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(2);

      // unchanged + 在跑（重拉完整历史）
      await show(null);
      const firstReq = deferred<{ version: string; unchanged: true }>();
      h.history.mockReturnValueOnce(firstReq.promise);
      h.history.mockResolvedValueOnce({ version: 'v1', entries: twoTurnEntries });
      await show(SID);
      subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u2', text: '继续', at: 1 }, assistantEvent]);
      await act(async () => { firstReq.resolve({ version: 'v1', unchanged: true }); await new Promise((r) => setTimeout(r, 0)); });
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(2);
    });

    it('A -> B -> A 快速切换（effect 清理与重新订阅）→ 正常不空且不卡 loading', async () => {
      const hA1 = deferred<{ version: string; entries: unknown[] }>();
      const hB = deferred<{ version: string; entries: unknown[] }>();
      const hA2 = deferred<{ version: string; entries: unknown[] }>();
      h.history
        .mockReturnValueOnce(hA1.promise)
        .mockReturnValueOnce(hB.promise)
        .mockReturnValueOnce(hA2.promise);

      await show(SID);
      await show(SID2);
      await show(SID);

      // 旧请求晚到不应污染新订阅
      await act(async () => {
        hA1.resolve({ version: 'v1', entries: [] });
        hB.resolve({ version: 'v1', entries: oneTurnEntries });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(last!.loading).toBe(true);

      subscribeBurst(SID, [{ type: 'cosyee_user', id: 'u2', text: '继续', at: 1 }, assistantEvent]);
      await act(async () => {
        hA2.resolve({ version: 'v2', entries: twoTurnEntries });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(last!.loading).toBe(false);
      expect(visibleTurns(last).length).toBe(2);
    });

    it('api.history 抛错时设置 loadError（非空白，有错误提示）且不卡 loading', async () => {
      h.history.mockRejectedValueOnce(new Error('network error'));
      await show(SID);
      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBe('network error');
    });

    it('unchanged 且在跑时第二次 api.history 异常返回无 entries → 设置 loadError 而非静默空白', async () => {
      // 落缓存
      h.history.mockResolvedValueOnce({ version: 'v1', entries: twoTurnEntries });
      await show(SID);
      await show(null);

      // 第二次切入：先收到 status=running，第一次 history 回 unchanged，第二次未带 since 若后端也未给 entries
      const firstReq = deferred<{ version: string; unchanged: true }>();
      h.history.mockReturnValueOnce(firstReq.promise);
      h.history.mockResolvedValueOnce({ version: 'v1' }); // 无 entries
      await show(SID);
      emit({ t: 'status', sessionId: SID, status: 'running' } as ServerMsg);
      await act(async () => { firstReq.resolve({ version: 'v1', unchanged: true }); await new Promise((r) => setTimeout(r, 0)); });
      expect(last!.loading).toBe(false);
      expect(last!.loadError).toBe('历史记录为空');
    });
  });
});
