import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crashFixture, SID, until } from './crashFixture.js';

describe('M10：空闲时 CLI 异常退出不登记停止', () => {
  let f: ReturnType<typeof crashFixture>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    f = crashFixture();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await f.dispose();
  });

  it('空闲时 CLI 异常退出不登记停止，推进 70 秒后不自动重启也不多跑一轮', async () => {
    const h = f.boot();
    h.send('你好', undefined, true);
    await until(() => f.received().length === 1);
    await until(() => h.manager['runners'].get(SID)?.status === 'idle');

    h.send('第二条 IDLE_EXIT');
    await until(() => f.received().length === 2);
    // 等待空闲后的异常退出使 runner 关闭清理
    await until(() => !h.manager['runners'].get(SID));

    expect(h.stop).toBeNull();
    expect(f.starts()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(70_000);
    await h.manager.coordinator.retry.poll();
    await vi.advanceTimersByTimeAsync(500);

    expect(h.stop).toBeNull();
    expect(f.starts()).toHaveLength(1);
    expect(f.received()).toHaveLength(2);
    expect(f.received().some(t => t.includes('自动重试'))).toBe(false);
  }, 30_000);

  it('执行中 CLI 异常退出仍按原样登记停止并允许到点自动重试', async () => {
    const h = f.boot();
    h.send('你好', undefined, true);
    await until(() => f.received().length === 1);
    await until(() => h.manager['runners'].get(SID)?.status === 'idle');

    h.send('第二条 BUSY_EXIT');
    await until(() => !!h.stop, '执行中异常退出应登记停止');

    expect(h.stop?.kind).toBe('transient');
    expect(h.stop?.state).toBe('waiting');
    expect(f.starts()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(70_000);
    await h.manager.coordinator.retry.poll();
    await until(() => f.starts().length === 2, '到点后应自动重启并续跑');
    await until(() => f.received().length >= 3, '应发出自动重试消息');
  }, 30_000);

  it('执行中主动关停不登记可重试的停止，到点也不自动续跑', async () => {
    const h = f.boot();
    h.send('你好', undefined, true);
    await until(() => f.received().length === 1);
    await until(() => h.manager['runners'].get(SID)?.status === 'idle');

    h.send('第二条 HOLD');
    await until(() => f.received().length === 2);
    h.manager['runners'].get(SID)!.shutdown();
    await until(() => !h.manager['runners'].get(SID));

    expect(h.stop?.state).not.toBe('waiting');
    await vi.advanceTimersByTimeAsync(70_000);
    await h.manager.coordinator.retry.poll();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.stop?.state).not.toBe('waiting');
    expect(f.starts()).toHaveLength(1);
    expect(f.received()).toHaveLength(2);
  }, 30_000);
});
