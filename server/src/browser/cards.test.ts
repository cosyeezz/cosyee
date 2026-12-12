import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { BrowserCardStore } from './cards.js';
import type { CdpConn } from './cdpConn.js';
import { acceptClick, pingOverlay, TakeoverOverlay } from './takeoverOverlay.js';

it('按回合和页签合并，结束、继续和重新操作后状态正确，原子落盘保留最近 200 张', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cards-'));
  const store = new BrowserCardStore(dir);
  try {
    const tab = { turnUserId: 't', targetId: 'a', profile: 'default', title: '', url: '', at: 1 };
    store.touch('s', tab);
    const card = store.touch('s', { ...tab, at: 2, title: '标题' });
    expect(store.list('s')).toEqual([expect.objectContaining({ id: 's:t:a', at: 1, title: '标题', updatedAt: 2 })]);
    store.endTurn('s');
    expect(store.list('s')[0]?.state).toBe('done');
    expect(store.touch('s', tab).state).toBe('ai');
    store.markUser(card, 'ai', ['登录']);
    store.endTurn('s');
    expect(store.list('s')[0]).toMatchObject({ state: 'user', steps: ['登录'] });
    store.markDoneByTarget('default', 'a');
    expect(store.list('s')[0]?.state).toBe('done');
    for (let n = 0; n < 201; n++) store.touch('s', { ...tab, turnUserId: String(n) });
    store.flush();
    const saved = new BrowserCardStore(dir).list('s');
    expect(saved).toHaveLength(200);
    expect(saved[0]?.turnUserId).toBe('1');
  } finally {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('单独附着目标页签，限频注入，接管后停止轮询并移除浮层', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async (method: string, params: { expression?: string }, _session?: string) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'attached' };
    return { result: { value: params.expression?.includes('const at =') ? Date.now() : 0 } };
  });
  const click = vi.fn();
  const overlay = new TakeoverOverlay({ send } as unknown as CdpConn, 'target', click, vi.fn());
  try {
    overlay.ping(Date.now());
    await vi.advanceTimersByTimeAsync(550);
    expect(click).not.toHaveBeenCalled();
    overlay.ping();
    await vi.advanceTimersByTimeAsync(500);
    expect(click).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('Target.attachToTarget', { targetId: 'target', flatten: true });
    expect(send.mock.calls.filter(([, params]) => params.expression === pingOverlay)).toHaveLength(1);
    overlay.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(click).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith('Target.detachFromTarget', { sessionId: 'attached' });
  } finally {
    overlay.stop();
    vi.useRealTimers();
  }
});

it('按点击时间排除 AI 鼠标按下后 600ms 内的事件', () => {
  expect(acceptClick(0)).toBe(false);
  expect(acceptClick(1600, 1000)).toBe(false);
  expect(acceptClick(1601, 1000)).toBe(true);
  expect(acceptClick(1000, 1100)).toBe(true);
});
