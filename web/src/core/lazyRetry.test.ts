// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lazyRetryPage, loadWithRetry } from './lazyRetry';

const MARK = 'cz-chunk-reload:k';

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('loadWithRetry', () => {
  it('失败一次后重试成功，清掉防循环标记', async () => {
    sessionStorage.setItem(MARK, '1');
    const load = vi.fn().mockRejectedValueOnce(new Error('net')).mockResolvedValueOnce('ok');
    const p = loadWithRetry(load, 'k');
    await vi.advanceTimersByTimeAsync(300);
    await expect(p).resolves.toBe('ok');
    expect(load).toHaveBeenCalledTimes(2);
    expect(sessionStorage.getItem(MARK)).toBeNull();
  });

  it('两次都失败：写标记并整页刷新一次，promise 不再 resolve', async () => {
    const reload = vi.spyOn(lazyRetryPage, 'reload').mockImplementation(() => {});
    const load = vi.fn().mockRejectedValue(new Error('net'));
    let settled = false;
    void loadWithRetry(load, 'k').then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(MARK)).not.toBeNull();
    expect(settled).toBe(false);
  });

  it('已刷新过（标记存在）还失败：直接抛出原错误，不再刷新', async () => {
    sessionStorage.setItem(MARK, '1');
    const reload = vi.spyOn(lazyRetryPage, 'reload').mockImplementation(() => {});
    const err = new Error('net');
    const load = vi.fn().mockRejectedValue(err);
    const p = loadWithRetry(load, 'k');
    const check = expect(p).rejects.toBe(err);
    await vi.advanceTimersByTimeAsync(300);
    await check;
    expect(reload).not.toHaveBeenCalled();
  });
});
