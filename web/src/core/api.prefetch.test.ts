// @vitest-environment jsdom
// history 多槽预取：按 cwd+id 缓存多条、匹配 since 消费、15s TTL 过期、超 8 槽 LRU 淘汰与中止。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, clearHistoryPrefetch } from './api';
import { HISTORY_PAGE_TURNS } from './historyCache';

const CWD = 'F:\\proj';

function okJson(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response;
}

describe('api.prefetchHistory 多槽预取', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    clearHistoryPrefetch();
  });

  afterEach(() => {
    clearHistoryPrefetch();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('真实 history 请求：定位绕过预取，最大安全 before 按十进制原样发送', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ entries: [] })).mockResolvedValueOnce(okJson({ entries: [{ uuid: 'old' }] }));
    api.prefetchHistory('s1', CWD);
    const locate = 'tool+1/#&';
    const result = await api.history('s1', CWD, { turns: HISTORY_PAGE_TURNS, before: Number.MAX_SAFE_INTEGER, locate });
    expect(result.entries).toEqual([{ uuid: 'old' }]);
    const url = new URL(String(fetchMock.mock.calls[1]![0]), window.location.href);
    expect(url.pathname).toBe('/api/sessions/s1/history');
    expect(Object.fromEntries(url.searchParams)).toEqual({ cwd: CWD, turns: '1', before: '9007199254740991', locate });
  });

  it('重建首页取消同槽旧预取，不消费、不留给下一次打开，也不增加查询字段', async () => {
    fetchMock.mockResolvedValueOnce(okJson({ version: 'old' })).mockResolvedValueOnce(okJson({ version: 'fresh' }))
      .mockResolvedValueOnce(okJson({ version: 'again' }));
    api.prefetchHistory('s1', CWD);
    const opts = { turns: HISTORY_PAGE_TURNS, bypassPrefetch: true };
    expect((await api.history('s1', CWD, opts)).version).toBe('fresh');
    expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(fetchMock.mock.calls[1]![0]).toBe(fetchMock.mock.calls[0]![0]);
    expect((await api.history('s1', CWD, { turns: HISTORY_PAGE_TURNS })).version).toBe('again');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])('消费方可中止历史请求，预取=%s', (prefetch) => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    if (prefetch) api.prefetchHistory('s1', CWD);
    void api.history('s1', CWD, { turns: HISTORY_PAGE_TURNS, signal: controller.signal });
    controller.abort();
    expect(fetchMock.mock.calls[0]![1].signal?.aborted).toBe(true);
  });

  it('多个会话并行预取各自独立消费（含带 since 与不带 since）', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson({ version: 'v1', entries: [] }))
      .mockResolvedValueOnce(okJson({ version: 'v2', unchanged: true }));

    api.prefetchHistory('s1', CWD);
    api.prefetchHistory('s2', CWD, 'v2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain('since=');
    expect(String(fetchMock.mock.calls[1]![0])).toContain('since=v2');

    // s1 不带 since 消费
    const r1 = await api.history('s1', CWD, { turns: HISTORY_PAGE_TURNS });
    expect(r1.version).toBe('v1');
    // s2 带相同 since 消费
    const r2 = await api.history('s2', CWD, { since: 'v2', turns: HISTORY_PAGE_TURNS });
    expect(r2.unchanged).toBe(true);
    // 均命中预取，没有额外发 fetch
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 一次性消费：再调一次会发新请求
    fetchMock.mockResolvedValueOnce(okJson({ version: 'v2', unchanged: true }));
    await api.history('s2', CWD, { since: 'v2', turns: HISTORY_PAGE_TURNS });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('since 不匹配时不消费预取，重新发起请求', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson({ version: 'v1', unchanged: true }))
      .mockResolvedValueOnce(okJson({ version: 'v2', entries: [] }));

    api.prefetchHistory('s1', CWD, 'v1');
    const r = await api.history('s1', CWD, { since: 'v2', turns: HISTORY_PAGE_TURNS });
    expect(r.version).toBe('v2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('超过 15s TTL 过期并中止未消费的预取请求', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise(() => { /* pending */ });
    });

    api.prefetchHistory('s1', CWD, 'v1');
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    vi.advanceTimersByTime(15_000);
    expect(signals[0]!.aborted).toBe(true);

    // 过期后调用 api.history 会发新请求（且普通请求不带预取超时 signal）
    fetchMock.mockResolvedValueOnce(okJson({ version: 'v1', unchanged: true }));
    const r = await api.history('s1', CWD, { since: 'v1', turns: HISTORY_PAGE_TURNS });
    expect(r.unchanged).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1]![1] as RequestInit | undefined)?.signal).toBeUndefined();
  });

  it('最多保留 8 个槽位，第 9 个淘汰并中止最早未消费的预取', () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise(() => { /* pending */ });
    });

    for (let i = 1; i <= 8; i++) {
      api.prefetchHistory(`s${i}`, CWD);
    }
    expect(signals.every((s) => !s.aborted)).toBe(true);

    api.prefetchHistory('s9', CWD);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals.slice(1).every((s) => !s.aborted)).toBe(true);
  });
});
