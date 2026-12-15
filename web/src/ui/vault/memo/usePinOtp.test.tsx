// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { SyncedPinOtp } from '../../../core/vault/memoTypes';

const socketListeners = new Set<(m: ServerMsg) => void>();
const reconnectListeners = new Set<() => void>();
const lockListeners = new Set<() => void>();

const mocks = vi.hoisted(() => ({
  copyText: vi.fn<(text: string) => Promise<boolean>>(),
  listPinOtps: vi.fn<() => Promise<SyncedPinOtp[]>>(),
}));

vi.mock('../../../core/browser', () => ({
  copyText: mocks.copyText,
}));

vi.mock('../../../core/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/api')>();
  return {
    ...actual,
    socket: {
      on: (fn: (m: ServerMsg) => void) => {
        socketListeners.add(fn);
        return () => { socketListeners.delete(fn); };
      },
      onReconnect: (fn: () => void) => {
        reconnectListeners.add(fn);
        return () => { reconnectListeners.delete(fn); };
      },
    },
  };
});

vi.mock('../../../core/vault/unlockToken', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/vault/unlockToken')>();
  return {
    ...actual,
    onVaultLocked: (fn: () => void) => {
      lockListeners.add(fn);
      return () => { lockListeners.delete(fn); };
    },
  };
});

vi.mock('../../../core/vault/memoClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../core/vault/memoClient')>();
  return {
    ...actual,
    defaultVaultMemoClient: {
      ...actual.defaultVaultMemoClient,
      listPinOtps: (...args: []) => mocks.listPinOtps(...args),
    },
  };
});

import { VaultLockedError } from '../../../core/vault/memoClient';
import { copyPinOtp, usePinOtp, useSyncedPinOtps } from './usePinOtp';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('usePinOtp', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    setVisibility('visible');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('可见期间按周期刷新，切后台暂停，回前台立即刷新，卸载后清理', async () => {
    const pinCode = vi.fn<NonNullable<VaultMemoClient['pinCode']>>()
      .mockResolvedValueOnce({ code: '111111', period: 30 })
      .mockResolvedValueOnce({ code: '222222', period: 30 })
      .mockResolvedValueOnce({ code: '333333', period: 30 });
    const client = { pinCode } as unknown as VaultMemoClient;

    let latest!: ReturnType<typeof usePinOtp>;
    function Harness() {
      latest = usePinOtp(client, 'item-1', 'pin-1', 30);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flushMicrotasks();

    expect(pinCode).toHaveBeenCalledTimes(1);
    expect(pinCode).toHaveBeenCalledWith('item-1', 'pin-1');
    expect(latest).toEqual({ code: '111111', error: '' });

    // t=10_000 -> 下一个 30s 边界在 t=30_000（20_000ms 后）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_999);
    });
    expect(pinCode).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(pinCode).toHaveBeenCalledTimes(2);
    expect(latest).toEqual({ code: '222222', error: '' });

    // 切到后台：不再按周期刷新
    act(() => {
      setVisibility('hidden');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(pinCode).toHaveBeenCalledTimes(2);

    // 回到前台：立刻刷新
    await act(async () => {
      setVisibility('visible');
    });
    await flushMicrotasks();
    expect(pinCode).toHaveBeenCalledTimes(3);
    expect(latest).toEqual({ code: '333333', error: '' });

    // 卸载后不再触发刷新
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    act(() => {
      setVisibility('hidden');
      setVisibility('visible');
    });
    expect(pinCode).toHaveBeenCalledTimes(3);
  });

  it('忽略过期响应（旧请求晚于新请求返回时不覆盖最新验证码）', async () => {
    const first = deferred<{ code: string; period: number }>();
    const second = deferred<{ code: string; period: number }>();
    const pinCode = vi.fn<NonNullable<VaultMemoClient['pinCode']>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const client = { pinCode } as unknown as VaultMemoClient;

    let latest!: ReturnType<typeof usePinOtp>;
    function Harness() {
      latest = usePinOtp(client, 'item-1', 'pin-1', 30);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(pinCode).toHaveBeenCalledTimes(1);

    // 跨过周期边界，发出第二次请求，此时第一次请求仍未返回
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(pinCode).toHaveBeenCalledTimes(2);

    // 第二次请求先返回
    second.resolve({ code: '222222', period: 30 });
    await flushMicrotasks();
    expect(latest).toEqual({ code: '222222', error: '' });

    // 第一次请求晚返回，应被忽略
    first.resolve({ code: '111111', period: 30 });
    await flushMicrotasks();
    expect(latest).toEqual({ code: '222222', error: '' });
  });
});

describe('copyPinOtp', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('点击获取最新码并复制成功返回 true', async () => {
    const pinCode = vi.fn().mockResolvedValue({ code: '654321', period: 30 });
    const client = { pinCode } as unknown as VaultMemoClient;
    mocks.copyText.mockResolvedValue(true);

    await expect(copyPinOtp(client, 'item-1', 'pin-1')).resolves.toBe(true);
    expect(pinCode).toHaveBeenCalledWith('item-1', 'pin-1');
    expect(mocks.copyText).toHaveBeenCalledWith('654321');
  });

  it('copyText 失败时抛出中文错误', async () => {
    const pinCode = vi.fn().mockResolvedValue({ code: '654321', period: 30 });
    const client = { pinCode } as unknown as VaultMemoClient;
    mocks.copyText.mockResolvedValue(false);

    await expect(copyPinOtp(client, 'item-1', 'pin-1')).rejects.toThrow(/复制失败/);
  });

  it('client 缺少 pinCode 时抛出中文错误', async () => {
    const client = {} as VaultMemoClient;
    await expect(copyPinOtp(client, 'item-1', 'pin-1')).rejects.toThrow(/不支持/);
  });
});

describe('useSyncedPinOtps', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    socketListeners.clear();
    reconnectListeners.clear();
    lockListeners.clear();
    mocks.listPinOtps.mockReset();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it('enabled 为 false 时不发网络请求并清空列表', async () => {
    let latest!: ReturnType<typeof useSyncedPinOtps>;
    function Harness({ enabled }: { enabled: boolean }) {
      latest = useSyncedPinOtps(enabled);
      return null;
    }

    await act(async () => {
      root.render(<Harness enabled={false} />);
    });
    await flushMicrotasks();

    expect(mocks.listPinOtps).not.toHaveBeenCalled();
    expect(latest).toEqual({ pins: [], error: '' });
  });

  it('挂载与 vault 更新时刷新，忽略过期响应，处理锁定清空', async () => {
    const p1: SyncedPinOtp = { itemId: 'i1', id: 'a', label: 'A', period: 30, title: 'T1' };
    const p2: SyncedPinOtp = { itemId: 'i2', id: 'b', label: 'B', period: 30, title: 'T2' };
    const d1 = deferred<SyncedPinOtp[]>();
    const d2 = deferred<SyncedPinOtp[]>();
    const d3 = deferred<SyncedPinOtp[]>();
    mocks.listPinOtps
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise)
      .mockReturnValueOnce(d3.promise)
      .mockRejectedValueOnce(new VaultLockedError());

    let latest!: ReturnType<typeof useSyncedPinOtps>;
    function Harness({ enabled }: { enabled: boolean }) {
      latest = useSyncedPinOtps(enabled);
      return null;
    }

    await act(async () => {
      root.render(<Harness enabled={true} />);
    });
    expect(mocks.listPinOtps).toHaveBeenCalledTimes(1);

    // vault.changed 触发第二次刷新
    act(() => {
      for (const fn of socketListeners) fn({ t: 'vault.changed' } as ServerMsg);
    });
    expect(mocks.listPinOtps).toHaveBeenCalledTimes(2);

    // 第二次先返回，第一次晚返回应被忽略
    d2.resolve([p2]);
    await flushMicrotasks();
    expect(latest).toEqual({ pins: [p2], error: '' });

    d1.resolve([p1]);
    await flushMicrotasks();
    expect(latest).toEqual({ pins: [p2], error: '' });

    // 重连触发第三次请求，期间发生锁定：应立即清空且忽略未返回的第三次响应
    act(() => {
      for (const fn of reconnectListeners) fn();
    });
    expect(mocks.listPinOtps).toHaveBeenCalledTimes(3);

    act(() => {
      for (const fn of lockListeners) fn();
    });
    expect(latest).toEqual({ pins: [], error: '' });

    d3.resolve([p1]);
    await flushMicrotasks();
    expect(latest).toEqual({ pins: [], error: '' });

    // 再次收到 vault.changed，服务端返回 VaultLockedError 时清空且不报红
    act(() => {
      for (const fn of socketListeners) fn({ t: 'vault.changed' } as ServerMsg);
    });
    await flushMicrotasks();
    expect(latest).toEqual({ pins: [], error: '' });
  });
});
