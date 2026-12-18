import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserCardStore } from './cards.js';
import { sessionCallerOf } from './caller.js';
import type { BrowserInstall } from './install.js';
import { BrowserManager } from './manager.js';

const CHILD = '2'.repeat(32);

describe('BrowserSession 定时器优化', () => {
  let dir: string;
  let cards: BrowserCardStore;
  const managers: BrowserManager[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-timers-'));
    cards = new BrowserCardStore(dir);
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const m of managers.splice(0)) m.dispose();
    cards.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeManager() {
    const m = new BrowserManager({
      install: { binPath: () => '/fake/agent-browser' } as unknown as BrowserInstall,
      dataDir: () => dir,
      agentHome: dir,
      headless: true,
      serverPort: () => 7890,
      interruptSession: () => true,
      cards,
      execDeps: { execFile: (_f, _a, _o, cb) => cb(null, JSON.stringify({ success: true, data: {} })) },
    });
    managers.push(m);
    return { m, s: m.session('default') };
  }

  it('onRelayCommand 的页签广播在 150ms 内合并，dispose 清理未触发定时器', () => {
    const { m, s } = makeManager();
    vi.useFakeTimers();
    const broadcastTabs = vi.spyOn(
      s as unknown as { broadcastTabs(): void },
      'broadcastTabs',
    ).mockImplementation(() => {});
    expect(typeof (s as unknown as { scheduleBroadcastTabs?: unknown }).scheduleBroadcastTabs).toBe('function');
    const caller = sessionCallerOf('timer-session');
    s.ownership.claim(CHILD, caller, 'https://child.test');
    const obs = (at: number) => ({
      profileId: 'default',
      callerId: caller,
      targetId: CHILD,
      method: 'Page.navigate',
      at,
    });
    s.onRelayCommand(obs(1));
    s.onRelayCommand(obs(2));
    expect(broadcastTabs).not.toHaveBeenCalled();
    vi.advanceTimersByTime(149);
    expect(broadcastTabs).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(broadcastTabs).toHaveBeenCalledTimes(1);

    // AI 活跃 3s 定时器到点会再调度一次页签广播；dispose 应取消尚未触发的定时器
    vi.advanceTimersByTime(2_850);
    expect(broadcastTabs).toHaveBeenCalledTimes(1);
    expect((s as unknown as { tabsBroadcastTimer: unknown }).tabsBroadcastTimer).not.toBeNull();
    m.dispose();
    managers.splice(managers.indexOf(m), 1);
    vi.advanceTimersByTime(500);
    expect(broadcastTabs).toHaveBeenCalledTimes(1);
  });

  it('子进程轮询有客户端 2s，只剩子代理页签退避 10s，无客户端无页签停止，新连接恢复 2s', async () => {
    const { s } = makeManager();
    vi.useFakeTimers();
    const refresh = vi.spyOn(
      s as unknown as { refreshChildren(): Promise<void> },
      'refreshChildren',
    ).mockResolvedValue();
    const anyS = s as unknown as {
      cast: { clients: Map<unknown, string> };
      startChildPoll(): void;
      childTimer: unknown;
    };
    const fakeWs = {};
    anyS.cast.clients.set(fakeWs, 'full');
    const caller = sessionCallerOf('poll-session');
    s.ownership.claim(CHILD, caller, 'https://child.test');

    anyS.startChildPoll();
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    // 去掉前端连接：已排程的下一次 2s 轮询完成后才切到 10s 退避
    anyS.cast.clients.clear();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(refresh).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(4);

    // 新前端连接接入：空闲退避立即恢复 2s
    anyS.cast.clients.set(fakeWs, 'full');
    anyS.startChildPoll();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledTimes(5);

    // 无客户端且无子代理页签：轮询停止，不再拉起
    anyS.cast.clients.clear();
    s.ownership.release(caller);
    await vi.advanceTimersByTimeAsync(2_000);
    const stoppedAt = refresh.mock.calls.length;
    expect(anyS.childTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(refresh).toHaveBeenCalledTimes(stoppedAt);
  });
});
