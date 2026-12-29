// @vitest-environment jsdom
// 历史缓存：切回刚看过、没变化的会话时带上版本号，后端回 unchanged 就复用上次构建好的状态。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ServerMsg } from '@cosyee/shared';

const h = vi.hoisted(() => ({
  history: vi.fn(),
  listeners: new Set<(m: ServerMsg) => void>(),
}));
vi.mock('../core/api', () => ({
  api: { browserCards: async () => ({ cards: [] }), history: h.history, context: vi.fn(async () => null) },
  socket: {
    on: (fn: (m: ServerMsg) => void) => {
      h.listeners.add(fn);
      return () => h.listeners.delete(fn);
    },
    send: vi.fn(),
    onReconnect: () => () => {},
  },
}));

import { clearHistoryCache, HISTORY_PAGE_TURNS } from '../core/historyCache';
import { useSessionStream, type SessionView } from './useSessionStream';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SID = 's1';
const CWD = 'F:\\w';
const entries = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: '你好' } },
  { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '在' }] } },
];

let root: Root | null = null;
let host: HTMLElement | null = null;
let last: SessionView | null = null;
let lastLoadOlder: (() => Promise<boolean>) | null = null;
let lastLoadAllOlder: (() => Promise<boolean>) | null = null;
let lastEnsureLoaded: ((pred: (c: SessionView['conv']) => boolean) => Promise<boolean>) | null = null;
let renderCount = 0;

function Probe({ id }: { id: string | null }) {
  renderCount++;
  const res = useSessionStream(id, CWD, false);
  last = res.view;
  lastLoadOlder = res.loadOlder;
  lastLoadAllOlder = res.loadAllOlder;
  lastEnsureLoaded = res.ensureLoaded;
  return null;
}

async function show(id: string | null) {
  if (!root) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(<Probe id={id} />));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

function emit(m: ServerMsg) {
  act(() => { for (const fn of h.listeners) fn(m); });
}

beforeEach(() => {
  clearHistoryCache();
  h.history.mockReset();
  last = null;
  lastLoadOlder = null;
  lastLoadAllOlder = null;
  lastEnsureLoaded = null;
  renderCount = 0;
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

describe('useSessionStream 历史缓存', () => {
  it('第二次打开带上版本号；unchanged 时复用同一份状态', async () => {
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    expect(h.history).toHaveBeenLastCalledWith(SID, CWD, { signal: expect.any(AbortSignal), since: undefined, turns: HISTORY_PAGE_TURNS });
    const first = last!.conv;
    expect(first.turns).toHaveLength(1);

    await show(null);
    h.history.mockResolvedValueOnce({ version: 'v1', unchanged: true });
    await show(SID);
    expect(h.history).toHaveBeenLastCalledWith(SID, CWD, { signal: expect.any(AbortSignal), since: 'v1', turns: HISTORY_PAGE_TURNS });
    expect(last!.loading).toBe(false);
    expect(last!.conv).toBe(first);
  });

  it('版本变了：用新条目重建并更新缓存', async () => {
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    await show(null);
    const more = [...entries, { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: '再来' } }];
    h.history.mockResolvedValueOnce({ version: 'v2', entries: more });
    await show(SID);
    expect(last!.conv.turns).toHaveLength(2);
    await show(null);
    h.history.mockResolvedValueOnce({ version: 'v2', unchanged: true });
    await show(SID);
    expect(h.history).toHaveBeenLastCalledWith(SID, CWD, { signal: expect.any(AbortSignal), since: 'v2', turns: HISTORY_PAGE_TURNS });
    expect(last!.conv.turns).toHaveLength(2);
  });

  it('unchanged 但进程在跑：不用缓存（最后一轮要保持未结束），重新拉完整历史', async () => {
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    await show(null);
    let resolveFirst!: (v: unknown) => void;
    h.history.mockReturnValueOnce(new Promise((r) => (resolveFirst = r)));
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    emit({ t: 'status', sessionId: SID, status: 'running' } as ServerMsg);
    await act(async () => { resolveFirst({ version: 'v1', unchanged: true }); await new Promise((r) => setTimeout(r, 0)); });
    expect(h.history).toHaveBeenCalledTimes(3);
    expect(h.history).toHaveBeenLastCalledWith(SID, CWD, { signal: expect.any(AbortSignal), turns: HISTORY_PAGE_TURNS });
    expect(last!.conv.turns[0]!.status).toBe('running');
  });

  it('旧版后端（没有 version）照常加载，不缓存', async () => {
    h.history.mockResolvedValueOnce({ entries });
    await show(SID);
    expect(last!.conv.turns).toHaveLength(1);
    await show(null);
    h.history.mockResolvedValueOnce({ entries });
    await show(SID);
    expect(h.history).toHaveBeenLastCalledWith(SID, CWD, { signal: expect.any(AbortSignal), since: undefined, turns: HISTORY_PAGE_TURNS });
  });

  it('历史响应携带 replies 时写入 view.replies，unchanged:true 时也更新', async () => {
    const r1 = { u2: [{ msgId: 'u1', exact: '在' }] };
    const r2 = { u2: [{ msgId: 'u1', exact: '在' }], u3: [{ msgId: 'u1', exact: '在' }] };
    h.history.mockResolvedValueOnce({ version: 'v1', entries, replies: r1 });
    await show(SID);
    expect(last!.replies).toEqual(r1);

    await show(null);
    h.history.mockResolvedValueOnce({ version: 'v1', unchanged: true, replies: r2 });
    await show(SID);
    expect(last!.replies).toEqual(r2);
  });

  it('缓存命中时首次提交即 loading=false 且 conv 为缓存内容；校验 unchanged 时不替换且不额外触发渲染', async () => {
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    const cachedConv = last!.conv;
    await show(null);

    let resolveValidate!: (v: unknown) => void;
    h.history.mockReturnValueOnce(new Promise((r) => (resolveValidate = r)));

    const snapshots: Array<{ loading: boolean; conv: SessionView['conv'] }> = [];
    function Recorder({ id }: { id: string | null }) {
      const res = useSessionStream(id, CWD, false);
      if (res.view) snapshots.push({ loading: res.view.loading, conv: res.view.conv });
      last = res.view;
      return null;
    }

    await act(async () => root!.render(<Recorder id={SID} />));
    // 校验尚未返回：首次提交就已经是 loading=false 且 conv 直接命中缓存
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(snapshots[0]!.loading).toBe(false);
    expect(snapshots[0]!.conv).toBe(cachedConv);
    expect(snapshots.every((s) => !s.loading)).toBe(true);

    const countBeforeValidate = snapshots.length;
    await act(async () => {
      resolveValidate({ version: 'v1', unchanged: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    // unchanged 且无 replies/translations 变更：不替换 conv，也不触发多余提交
    expect(last!.conv).toBe(cachedConv);
    expect(snapshots.length).toBe(countBeforeValidate);
  });

  it('缓存命中后后台校验 changed：静默替换且整个过程 loading 一直不为 true', async () => {
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    const cachedConv = last!.conv;
    await show(null);

    let resolveValidate!: (v: unknown) => void;
    h.history.mockReturnValueOnce(new Promise((r) => (resolveValidate = r)));

    const loadingHistory: boolean[] = [];
    function Recorder({ id }: { id: string | null }) {
      const res = useSessionStream(id, CWD, false);
      if (res.view) loadingHistory.push(res.view.loading);
      last = res.view;
      return null;
    }

    await act(async () => root!.render(<Recorder id={SID} />));
    expect(last!.loading).toBe(false);
    expect(last!.conv).toBe(cachedConv);

    const updated = [
      ...entries,
      { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: '新问题' } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '新回答' }] } },
    ];
    await act(async () => {
      resolveValidate({ version: 'v2', entries: updated });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(loadingHistory.every((v) => v === false)).toBe(true);
    expect(last!.conv).not.toBe(cachedConv);
    expect(last!.conv.turns).toHaveLength(2);
    expect(last!.conv.turns[1]!.answer).toBe('新回答');
  });

  it('超大 pending replay 分片应用后与一次性应用结果完全一致，且先提交 loading=false', async () => {
    let resolveHist!: (v: unknown) => void;
    h.history.mockReturnValueOnce(new Promise((r) => (resolveHist = r)));
    await show(SID);
    expect(last!.loading).toBe(true);

    // 构造超过 200 条事件的 replay（250 个 text_delta）
    const deltaCount = 250;
    const replayEvents: unknown[] = [
      { type: 'cosyee_user', id: 'u2', text: '长输出' },
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm-long' } } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      ...Array.from({ length: deltaCount }, (_, i) => ({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `${i},` } },
      })),
    ];
    emit({ t: 'replay', sessionId: SID, events: replayEvents, status: 'running' } as ServerMsg);

    await act(async () => {
      resolveHist({ version: 'v1', entries });
      await Promise.resolve();
    });
    // 分片让出后全部完成
    await act(async () => {
      for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    });
    const expectedAnswer = Array.from({ length: deltaCount }, (_, i) => `${i},`).join('');
    expect(last!.loading).toBe(false);
    expect(last!.conv.turns).toHaveLength(2);
    expect(last!.conv.turns[1]!.answer).toBe(expectedAnswer);
    expect(last!.status).toBe('running');
  });
});

describe('useSessionStream 分页加载与 rAF 流式合并', () => {
  it('首页带 range/hasMore/meta，loadOlder 向上翻页 prepend 且保持已有轮引用不变', async () => {
    const page1 = {
      version: '6.100.1',
      entries: [
        { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: '第二问' } },
        { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '第二答' }] } },
      ],
      hasMore: true,
      range: { startLine: 5, endLine: 6, startTurn: 1, endTurn: 2, totalEntries: 4, totalTurns: 2 },
      meta: {
        cache: [
          { id: 'm1', turn: 0, input: 10, create: 0, read: 90, rate: 90 },
          { id: 'm2', turn: 1, input: 10, create: 0, read: 90, rate: 90 },
        ],
      },
    };
    const page2 = {
      version: '6.100.1',
      entries: [
        { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: '第一问' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '第一答' }] } },
      ],
      hasMore: false,
      range: { startLine: 1, endLine: 2, startTurn: 0, endTurn: 1, totalEntries: 4, totalTurns: 2 },
    };
    h.history.mockResolvedValueOnce(page1);
    await show(SID);
    expect(last!.hasMore).toBe(true);
    expect(last!.conv.turnOffset).toBe(1);
    expect(last!.conv.turns).toHaveLength(1);
    expect(last!.conv.turns[0]!.id).toBe('t1');
    expect(last!.conv.meta.cache).toHaveLength(2);
    const keepTurn1 = last!.conv.turns[0]!;

    h.history.mockResolvedValueOnce(page2);
    const ok = await act(async () => lastLoadOlder!());
    expect(ok).toBe(true);
    expect(h.history).toHaveBeenLastCalledWith(SID, CWD, { signal: expect.any(AbortSignal), turns: HISTORY_PAGE_TURNS, before: 5 });
    expect(last!.hasMore).toBe(false);
    expect(last!.conv.turnOffset).toBeUndefined();
    expect(last!.conv.turns.map((t) => t.id)).toEqual(['t0', 't1']);
    expect(last!.conv.turns[1]).toBe(keepTurn1);
  });

  it('loadAllOlder 使用 turns=all 一次拉回全部更早轮并更新缓存', async () => {
    h.history.mockResolvedValueOnce({
      version: '6.100.1',
      entries: [{ type: 'user', uuid: 'u3', message: { role: 'user', content: '三' } }],
      hasMore: true,
      range: { startLine: 7, endLine: 8, startTurn: 2, endTurn: 3, totalEntries: 6, totalTurns: 3 },
    });
    await show(SID);
    expect(last!.hasMore).toBe(true);

    h.history.mockResolvedValueOnce({
      version: '6.100.1',
      entries: [
        { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: '一' } },
        { type: 'user', uuid: 'u2', parentUuid: 'u1', message: { role: 'user', content: '二' } },
      ],
      hasMore: false,
      range: { startLine: 1, endLine: 6, startTurn: 0, endTurn: 2, totalEntries: 6, totalTurns: 3 },
    });
    const ok = await act(async () => lastLoadAllOlder!());
    expect(ok).toBe(true);
    expect(h.history).toHaveBeenLastCalledWith(SID, CWD, { signal: expect.any(AbortSignal), turns: 'all', before: 7 });
    expect(last!.hasMore).toBe(false);
    expect(last!.conv.turns.map((t) => t.id)).toEqual(['t0', 't1', 't2']);

    // 切回后复用缓存（hasMore 仍为 false，且含全部 3 轮）
    await show(null);
    h.history.mockResolvedValueOnce({ version: '6.100.1', unchanged: true });
    await show(SID);
    expect(last!.hasMore).toBe(false);
    expect(last!.conv.turns.map((t) => t.id)).toEqual(['t0', 't1', 't2']);
  });

  it('ensureLoaded 循环翻页直到目标轮出现', async () => {
    h.history.mockResolvedValueOnce({
      version: '6.100.1',
      entries: [{ type: 'user', uuid: 'u2', message: { role: 'user', content: '二' } }],
      hasMore: true,
      range: { startLine: 3, endLine: 4, startTurn: 1, endTurn: 2, totalEntries: 4, totalTurns: 2 },
    });
    await show(SID);
    h.history.mockResolvedValueOnce({
      version: '6.100.1',
      entries: [{ type: 'user', uuid: 'u1', message: { role: 'user', content: '一' } }],
      hasMore: false,
      range: { startLine: 1, endLine: 2, startTurn: 0, endTurn: 1, totalEntries: 4, totalTurns: 2 },
    });
    const ok = await act(async () => lastEnsureLoaded!((c) => (c.turnOffset ?? 0) <= 0));
    expect(ok).toBe(true);
    expect(last!.conv.turns.map((t) => t.id)).toEqual(['t0', 't1']);
  });

  it('同一帧内连续多条流式 event 经 rAF 合并为一次 commit，非 event 消息前先同步排空', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
    try {
      h.history.mockResolvedValueOnce({ version: 'v1', entries });
      await show(SID);
      const baseRenders = renderCount;

      emit({ t: 'event', sessionId: SID, e: { type: 'cosyee_user', id: 'u-live', text: '流式测试' } } as ServerMsg);
      emit({ t: 'event', sessionId: SID, e: { type: 'stream_event', event: { type: 'message_start', message: { id: 'm-live' } } } } as ServerMsg);
      emit({ t: 'event', sessionId: SID, e: { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } } } as ServerMsg);
      emit({ t: 'event', sessionId: SID, e: { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } } } } as ServerMsg);
      emit({ t: 'event', sessionId: SID, e: { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } } } } as ServerMsg);
      emit({ t: 'event', sessionId: SID, e: { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '世界' } } } } as ServerMsg);

      // rAF 尚未触发，不应每次 delta 都提交渲染
      expect(renderCount).toBe(baseRenders);
      expect(rafQueue).toHaveLength(1);

      act(() => { rafQueue.shift()!(16); });
      expect(renderCount).toBe(baseRenders + 1);
      expect(last!.conv.turns[1]!.answer).toBe('你好世界');

      // 下一批 delta 紧跟一条 status：status 到达前同步排空 delta，保持顺序且不丢字
      emit({ t: 'event', sessionId: SID, e: { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '！' } } } } as ServerMsg);
      emit({ t: 'status', sessionId: SID, status: 'idle' } as ServerMsg);
      expect(last!.conv.turns[1]!.answer).toBe('你好世界！');
      expect(last!.conv.turns[1]!.status).toBe('done');
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  it('收到 t:waiting 时写入 view.waiting，收到 null 或 status:idle 时清空', async () => {
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    expect(last!.waiting).toBeNull();

    emit({ t: 'waiting', sessionId: SID, waiting: { delegates: 2, awaited: 1, queued: 0 } } as ServerMsg);
    expect(last!.waiting).toEqual({ delegates: 2, awaited: 1, queued: 0 });

    emit({ t: 'waiting', sessionId: SID, waiting: null } as ServerMsg);
    expect(last!.waiting).toBeNull();

    emit({ t: 'waiting', sessionId: SID, waiting: { delegates: 0, awaited: 1, queued: 1 } } as ServerMsg);
    expect(last!.waiting).toEqual({ delegates: 0, awaited: 1, queued: 1 });

    emit({ t: 'status', sessionId: SID, status: 'idle' } as ServerMsg);
    expect(last!.waiting).toBeNull();
  });

  it('收到 t:account-switch 时写入 view.accountSwitch，done/cancelled 后清空，忽略全局 * 事件', async () => {
    h.history.mockResolvedValueOnce({ version: 'v1', entries });
    await show(SID);
    expect(last!.accountSwitch).toBeNull();

    emit({ t: 'account-switch', sessionId: '*', state: 'waiting', waiting: 2 } as ServerMsg);
    expect(last!.accountSwitch).toBeNull();

    emit({ t: 'account-switch', sessionId: SID, state: 'waiting', from: 'default', to: 'acca', phase: 'tool-running' } as ServerMsg);
    expect(last!.accountSwitch).toEqual({ state: 'waiting', from: 'default', to: 'acca', phase: 'tool-running' });

    emit({ t: 'account-switch', sessionId: SID, state: 'failed', from: 'default', to: 'acca', error: '目标账号已失效' } as ServerMsg);
    expect(last!.accountSwitch).toEqual({ state: 'failed', from: 'default', to: 'acca', error: '目标账号已失效' });

    emit({ t: 'account-switch', sessionId: SID, state: 'done', from: 'default', to: 'acca', forced: false } as ServerMsg);
    expect(last!.accountSwitch).toBeNull();

    emit({ t: 'account-switch', sessionId: SID, state: 'waiting', from: 'acca', to: 'default' } as ServerMsg);
    expect(last!.accountSwitch?.state).toBe('waiting');
    emit({ t: 'account-switch', sessionId: SID, state: 'cancelled', from: 'acca', to: 'default' } as ServerMsg);
    expect(last!.accountSwitch).toBeNull();
  });
});
