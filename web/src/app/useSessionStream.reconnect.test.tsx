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

import { clearHistoryCache } from '../core/historyCache';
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

let ensure: ReturnType<typeof useSessionStream>['ensureLoaded'];
function Probe({ id }: { id: string | null }) {
  const stream = useSessionStream(id, CWD, false);
  last = stream.view;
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
  const info = { state: 'wrapping', total: 3, remaining: 2, deadlineAt: Date.now() + 120_000 } as const;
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
  emit({ t: 'handoff', sessionId: SID2, info: { state: 'failed', error: '收尾超时' } });
  expect(last?.handoff?.error).toBe('收尾超时');
});

it('定位旧消息只补一次历史', async () => {
  h.history.mockResolvedValueOnce({ entries: twoTurnEntries.slice(2), range: { startLine: 3, startTurn: 1 }, hasMore: true })
    .mockResolvedValueOnce({ entries: oneTurnEntries, range: { startLine: 1, startTurn: 0 } });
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
