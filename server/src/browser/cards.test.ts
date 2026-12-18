import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { scheduler } from '../scheduler/index.js';
import { BrowserCardStore } from './cards.js';
import type { CdpConn } from './cdpConn.js';
import { pingOverlay, TakeoverOverlay } from './takeoverOverlay.js';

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

it('推送按会话 250ms 合并，只有 updatedAt 变化不推送，flush 立即发出', () => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cards-'));
  const pushed: Array<{ id: string; cards: unknown[] }> = [];
  const store = new BrowserCardStore(dir, (id, cards) => pushed.push({ id, cards }));
  try {
    const tab = { turnUserId: 't', targetId: 'a', profile: 'default', title: 'A', url: 'https://a', at: 1 };
    store.touch('s', tab);
    store.touch('s', { ...tab, at: 2, title: 'B' });
    store.touch('x', tab);
    expect(pushed).toEqual([]);
    vi.advanceTimersByTime(250);
    expect(pushed.map(p => p.id).sort()).toEqual(['s', 'x']);
    expect(pushed.find(p => p.id === 's')?.cards).toEqual([expect.objectContaining({ title: 'B', updatedAt: 2 })]);

    // 同一页连续操作：只更新 updatedAt，不推送，但内存与落盘是新的
    pushed.length = 0;
    store.touch('s', { ...tab, at: 3, title: 'B' });
    // fake timers 下先同步 flush，避免推进时间触发异步写盘后目录被提前清理
    store.flush();
    vi.advanceTimersByTime(1000);
    expect(pushed).toEqual([]);
    expect(store.list('s')[0]?.updatedAt).toBe(3);

    // 状态变化（结束回合）推送；flush 不等合并窗口
    store.endTurn('s');
    expect(pushed).toEqual([]);
    store.flush();
    expect(pushed).toEqual([{ id: 's', cards: [expect.objectContaining({ state: 'done' })] }]);
    vi.advanceTimersByTime(1000);
    expect(pushed).toHaveLength(1);
    expect(new BrowserCardStore(dir).list('s')[0]).toMatchObject({ state: 'done', title: 'B' });
  } finally {
    store.flush();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('防抖异步落盘最终一致且不残留临时文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cards-'));
  const store = new BrowserCardStore(dir);
  try {
    const tab = { turnUserId: 't', targetId: 'a', profile: 'default', title: '', url: '', at: 1 };
    for (let n = 1; n <= 10; n++) store.touch('s', { ...tab, at: n, title: '标题' + n });
    const file = path.join(dir, 'browser-cards', encodeURIComponent('s') + '.json');
    expect(fs.existsSync(file)).toBe(false);
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    expect(new BrowserCardStore(dir).list('s')[0]).toMatchObject({ title: '标题10', updatedAt: 10 });
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  } finally {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('异步防抖写盘期间同步保存后旧快照不覆盖新状态并清理 tmp', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cards-'));
  const store = new BrowserCardStore(dir);
  const file = path.join(dir, 'browser-cards', encodeURIComponent('s') + '.json');
  let releaseWrite!: () => void;
  let markStarted!: () => void;
  let markWritten!: () => void;
  const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const written = new Promise<void>(resolve => { markWritten = resolve; });
  let first = true;
  const writeFile = fs.promises.writeFile.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (p, data, opts) => {
    if (first && String(p).startsWith(file + '.')) {
      first = false;
      markStarted();
      await gate;
      await writeFile(p, data, opts);
      markWritten();
      return;
    }
    return writeFile(p, data, opts);
  });
  try {
    const tab = { turnUserId: 't', targetId: 'a', profile: 'default', title: '旧', url: '', at: 1 };
    const card = store.touch('s', tab);
    await started;
    store.markUser(card, 'user');
    expect(new BrowserCardStore(dir).list('s')[0]).toMatchObject({ state: 'user', by: 'user' });
    releaseWrite();
    await written;
    await vi.waitFor(() => expect(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp'))).toEqual([]));
    const saved = new BrowserCardStore(dir).list('s')[0];
    expect(saved).toMatchObject({ state: 'user', by: 'user', title: '旧' });
  } finally {
    releaseWrite();
    spy.mockRestore();
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('同会话异步写盘串行且只补写最新快照', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cards-'));
  const store = new BrowserCardStore(dir);
  const file = path.join(dir, 'browser-cards', encodeURIComponent('s') + '.json');
  let releaseWrite!: () => void;
  let markStarted!: () => void;
  const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let first = true;
  const writeFile = fs.promises.writeFile.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (p, data, opts) => {
    if (first && String(p).startsWith(file + '.')) {
      first = false;
      markStarted();
      await gate;
    }
    return writeFile(p, data, opts);
  });
  try {
    const tab = { turnUserId: 't', targetId: 'a', profile: 'default', title: '旧', url: '', at: 1 };
    store.touch('s', tab);
    const firstSave = store.saveAsync('s');
    await started;
    store.touch('s', { ...tab, at: 2, title: '新' });
    const queued = store.saveAsync('s');
    releaseWrite();
    await Promise.all([firstSave, queued]);
    expect(new BrowserCardStore(dir).list('s')).toMatchObject([{ title: '新', updatedAt: 2 }]);
    expect(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  } finally {
    releaseWrite();
    spy.mockRestore();
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('浮层附着目标页签并轻量轮询，不因 AI 指令停顿消失，点击接管后停止并移除', async () => {
  vi.useFakeTimers();
  scheduler.startForTest();
  let pollValue = 0;
  let present = false;
  const send = vi.fn(async (method: string, params: { expression?: string }, _session?: string) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'attached' };
    if (method === 'Runtime.evaluate' && params.expression?.includes('typeof window.__cosyeeOverlayPass')) {
      return { result: { value: present ? pollValue : -1 } };
    }
    if (method === 'Runtime.evaluate' && params.expression?.includes(pingOverlay)) present = true;
    return { result: { value: 0 } };
  });
  const click = vi.fn();
  const expire = vi.fn();
  const overlay = new TakeoverOverlay({ send } as unknown as CdpConn, 'profile', 'target', click, expire);
  const registered = () => scheduler.snapshot().some(job => job.id === 'browser.takeover.poll:profile:target');
  const probes = () => send.mock.calls.filter(([, params]) => params.expression?.includes('typeof window.__cosyeeOverlayPass')).length;
  try {
    expect(registered()).toBe(true);
    overlay.ping();
    await vi.advanceTimersByTimeAsync(200);
    expect(send).toHaveBeenCalledWith('Target.attachToTarget', { targetId: 'target', flatten: true });
    expect(send.mock.calls.some(([, params]) => params.expression?.includes(pingOverlay))).toBe(true);
    const firstProbes = probes();
    expect(firstProbes).toBeGreaterThan(0);
    // 长时间没有新的 AI 指令：仍每 200ms 轻量探测，不重复注入整段脚本，不自动过期
    const injections = () => send.mock.calls.filter(([, params]) => params.expression?.includes(pingOverlay)).length;
    const injected = injections();
    await vi.advanceTimersByTimeAsync(2000);
    expect(probes()).toBeGreaterThan(firstProbes + 8);
    expect(injections()).toBe(injected);
    expect(expire).not.toHaveBeenCalled();
    expect(registered()).toBe(true);
    expect(click).not.toHaveBeenCalled();

    // 点击标记在下一次轻量轮询即被读取，感知延迟约 200ms 以内
    pollValue = Date.now();
    await vi.advanceTimersByTimeAsync(200);
    expect(click).toHaveBeenCalledTimes(1);

    // 页面跳转后浮层丢失：下一次轮询重新注入
    present = false;
    await vi.advanceTimersByTimeAsync(200);
    expect(injections()).toBe(injected + 1);

    overlay.stop();
    expect(registered()).toBe(false);
    const before = probes();
    await vi.advanceTimersByTimeAsync(2000);
    expect(probes()).toBe(before);
    expect(click).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.some(([method, params]) => method === 'Runtime.evaluate' && params.expression?.includes('__cosyeeAiPass = false'))).toBe(true);
    expect(send).toHaveBeenLastCalledWith('Target.detachFromTarget', { sessionId: 'attached' });
  } finally {
    overlay.stop();
    await scheduler.shutdown();
    vi.useRealTimers();
  }
});

it('AI 输入前临时关闭网页遮罩，按压到松开期间保持放行，松开回包后立即恢复', async () => {
  vi.useFakeTimers();
  scheduler.startForTest();
  const send = vi.fn(async (method: string, params: { expression?: string }, _session?: string) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'attached' };
    if (method === 'Runtime.evaluate' && params.expression?.includes('typeof window.__cosyeeOverlayPass')) return { result: { value: 0 } };
    return { result: { value: 0 } };
  });
  const overlay = new TakeoverOverlay({ send } as unknown as CdpConn, 'profile', 'target', vi.fn(), vi.fn());
  const passValues = () => send.mock.calls
    .filter(([method, params]) => method === 'Runtime.evaluate' && /^\(\(\) => \{\n  window\.__cosyeeAiPass = (?:true|false);\n  try/.test(params.expression ?? ''))
    .map(([, params]) => params.expression?.includes('window.__cosyeeAiPass = true') ?? false);
  try {
    await overlay.beginInput('Input.dispatchMouseEvent', 'mouseMoved');
    expect(passValues().at(-1)).toBe(true);
    overlay.endInput('Input.dispatchMouseEvent', 'mouseMoved');
    expect(passValues().at(-1)).toBe(false);
    // 文本直插不经过遮罩命中检测，不需要放行遮罩
    const evals = send.mock.calls.filter(([method]) => method === 'Runtime.evaluate').length;
    await overlay.beginInput('Input.insertText');
    overlay.endInput('Input.insertText');
    expect(send.mock.calls.filter(([method]) => method === 'Runtime.evaluate').length).toBe(evals);
    await overlay.beginInput('Input.dispatchMouseEvent', 'mousePressed');
    overlay.endInput('Input.dispatchMouseEvent', 'mousePressed');
    await vi.advanceTimersByTimeAsync(500);
    expect(passValues().at(-1)).toBe(true);
    await overlay.beginInput('Input.dispatchMouseEvent', 'mouseReleased');
    overlay.endInput('Input.dispatchMouseEvent', 'mouseReleased');
    expect(passValues().at(-1)).toBe(false);
    // 只有按下、没有松开时，兜底计时结束后恢复遮罩
    await overlay.beginInput('Input.dispatchMouseEvent', 'mousePressed');
    overlay.endInput('Input.dispatchMouseEvent', 'mousePressed');
    await vi.advanceTimersByTimeAsync(1100);
    expect(passValues().at(-1)).toBe(false);
  } finally {
    overlay.stop();
    await scheduler.shutdown();
    vi.useRealTimers();
  }
});

it('主会话回合结束或页签不再归该会话时浮层自动过期并移除', async () => {
  vi.useFakeTimers();
  scheduler.startForTest();
  const send = vi.fn(async (method: string) => method === 'Target.attachToTarget' ? { sessionId: 'attached' } : { result: { value: 0 } });
  let alive = true;
  const expire = vi.fn();
  const overlay = new TakeoverOverlay({ send } as unknown as CdpConn, 'profile', 'target', vi.fn(), expire, () => alive);
  const registered = () => scheduler.snapshot().some(job => job.id === 'browser.takeover.poll:profile:target');
  try {
    overlay.ping();
    await vi.advanceTimersByTimeAsync(500);
    expect(expire).not.toHaveBeenCalled();
    alive = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(registered()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(expire).toHaveBeenCalledTimes(1);
  } finally {
    overlay.stop();
    await scheduler.shutdown();
    vi.useRealTimers();
  }
});
