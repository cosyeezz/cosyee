import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { ChromeProcess } from './chrome.js';
import type { WindowHelperLike } from './winHelper.js';

describe('ChromeProcess', () => {
  let dir: string;
  let wss: WebSocketServer | null = null;
  let cp: ChromeProcess | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-chrome-'));
  });
  afterEach(async () => {
    cp?.dispose();
    cp = null;
    if (wss) {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss!.close(() => r()));
      wss = null;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function mockHelper() {
    const calls: string[] = [];
    const helper: WindowHelperLike = {
      manage: vi.fn(async (pid: number) => { calls.push('manage'); return { pid, mainHwnd: 101, hideFailures: [] }; }),
      hide: vi.fn(async () => { calls.push('hide'); return { hideFailures: [], fgHwnd: 99, elapsedMs: 5 }; }),
      front: vi.fn(async () => { calls.push('front'); return { hwnd: 101, fgHwnd: 101, foregroundOk: true, attempts: [], elapsedMs: 5 }; }),
      state: vi.fn(async (pid = 54321) => ({ pid, mode: 'background' as const, mainHwnd: 101, fgHwnd: 99, windows: [], showEvents: [] })),
      exclude: vi.fn(async (hwnd: number) => { calls.push('exclude'); return { hwnd }; }),
      quit: vi.fn(async () => {}),
      onEvent: vi.fn(() => () => {}),
      dispose: vi.fn(),
    };
    return { helper, calls };
  }

  it('无界面模式：启动 --headless=new、写状态文件、关闭前先清辅助目标再 Browser.close', async () => {
    const methods: string[] = [];
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/fake-id`;

    const proc = new EventEmitter() as ChildProcess & { pid: number; kill: () => boolean };
    proc.pid = 98765;
    proc.kill = () => { proc.emit('exit', 0, null); return true; };

    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        methods.push(m.method);
        if (m.method === 'Target.getTargets') {
          ws.send(JSON.stringify({ id: m.id, result: { targetInfos: [{ targetId: 'MAIN1', type: 'page', url: 'https://example.com' }] } }));
        } else if (m.method === 'Browser.close') {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
          proc.emit('exit', 0, null);
        } else {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        }
      });
    });

    const spawnSpy = vi.fn(() => proc);
    cp = new ChromeProcess({
      profileId: 'default',
      profileDir: path.join(dir, 'profile'),
      dataDir: dir,
      helper: null,
      headless: true,
      deps: {
        findChrome: () => '/usr/bin/google-chrome',
        freePort: async () => port,
        spawn: spawnSpy as unknown as typeof import('node:child_process').spawn,
        fetch: vi.fn(async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: wsUrl }) })) as unknown as typeof fetch,
        platform: 'linux',
        sleep: async () => {},
        readChromeVersion: () => '135.0.0.0',
      },
    });

    const info = await cp.ensure();
    expect(info.port).toBe(port);
    expect(cp.running()).toBe(true);
    expect(cp.display()).toBe('headless');
    expect(fs.existsSync(path.join(dir, 'chrome', 'default.json'))).toBe(true);

    const spawnedArgs = (spawnSpy.mock.calls[0] as unknown as [string, string[]])[1];
    expect(spawnedArgs).toContain('--headless=new');

    await cp.close(['EXTRA1']);
    expect(cp.running()).toBe(false);
    expect(cp.display()).toBe('closed');
    expect(methods).toContain('Target.closeTarget');
    expect(methods).toContain('Browser.close');
  });

  it('Windows 有界面模式：启动时 windowsHide:false，先 manage+hide 再移回工作区，支持 front/hide 切换', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/win-id`;

    const proc = new EventEmitter() as ChildProcess & { pid: number; kill: () => boolean };
    proc.pid = 54321;
    proc.kill = () => { proc.emit('exit', 0, null); return true; };

    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string };
        if (m.method === 'Target.getTargets') {
          ws.send(JSON.stringify({ id: m.id, result: { targetInfos: [{ targetId: 'T1', type: 'page', url: 'about:blank' }] } }));
        } else if (m.method === 'Browser.getWindowForTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { windowId: 1, bounds: { left: -32000, top: -32000, width: 1280, height: 860 } } }));
        } else if (m.method === 'Target.createTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { targetId: 'KEEPALIVE1' } }));
        } else if (m.method === 'Browser.close') {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
          proc.emit('exit', 0, null);
        } else {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        }
      });
    });

    const { helper, calls } = mockHelper();
    const spawnSpy = vi.fn(() => proc);
    cp = new ChromeProcess({
      profileId: 'default',
      profileDir: path.join(dir, 'profile'),
      dataDir: dir,
      helper,
      headless: false,
      deps: {
        findChrome: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        freePort: async () => port,
        spawn: spawnSpy as unknown as typeof import('node:child_process').spawn,
        fetch: vi.fn(async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: wsUrl }) })) as unknown as typeof fetch,
        platform: 'win32',
        sleep: async () => {},
        readChromeVersion: () => '140.0.0.0',
      },
    });

    await cp.ensure();
    const spawnOpts = (spawnSpy.mock.calls[0] as unknown as [string, string[], { windowsHide?: boolean }])[2];
    expect(spawnOpts.windowsHide).toBe(false);
    expect(cp.display()).toBe('hidden');
    expect(calls).toContain('manage');

    await cp.front();
    expect(cp.display()).toBe('front');
    expect(calls).toContain('front');

    await cp.hide();
    expect(cp.display()).toBe('hidden');
    expect(calls).toContain('hide');

    await cp.close();
    expect(cp.display()).toBe('closed');
  });

  it('点 × 关主窗（mainClosed）后，ensureMainWindow(url) 与 adoptNewMainWindow 都会恢复为 hidden 并重新 manage', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/close-reopen`;

    const proc = new EventEmitter() as ChildProcess & { pid: number; kill: () => boolean };
    proc.pid = 54321;
    proc.kill = () => { proc.emit('exit', 0, null); return true; };

    let createdSeq = 0;
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: { targetId?: string } };
        if (m.method === 'Target.getTargets') {
          ws.send(JSON.stringify({ id: m.id, result: { targetInfos: [{ targetId: 'T1', type: 'page', url: 'about:blank' }] } }));
        } else if (m.method === 'Browser.getWindowForTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { windowId: m.params?.targetId === 'NEW_TARGET_1' ? 3 : 2 } }));
        } else if (m.method === 'Target.createTarget') {
          createdSeq++;
          ws.send(JSON.stringify({ id: m.id, result: { targetId: `NEW_TARGET_${createdSeq}` } }));
        } else if (m.method === 'Browser.close') {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
          proc.emit('exit', 0, null);
        } else {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        }
      });
    });

    let manageCount = 0;
    let helperCb: ((ev: import('./winHelper.js').WinHelperEvent) => void) | undefined;
    const helper: WindowHelperLike = {
      manage: async (pid) => {
        manageCount++;
        return { pid, mainHwnd: 100 + manageCount, hideFailures: [] };
      },
      hide: async () => ({ hideFailures: [], fgHwnd: 1, elapsedMs: 1 }),
      front: async () => ({ hwnd: 101, fgHwnd: 101, foregroundOk: true, attempts: [], elapsedMs: 1 }),
      state: async (pid) => ({ pid: pid ?? 1, mode: 'background', mainHwnd: 101, fgHwnd: 1, windows: [], showEvents: [] }),
      exclude: async (hwnd) => ({ hwnd }),
      quit: async () => {},
      onEvent: (cb) => {
        helperCb = cb;
        return () => { helperCb = undefined; };
      },
      dispose: () => {},
    };

    cp = new ChromeProcess({
      profileId: 'default',
      profileDir: path.join(dir, 'p-reopen'),
      dataDir: dir,
      helper,
      headless: false,
      deps: {
        findChrome: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        freePort: async () => port,
        spawn: (() => proc) as unknown as typeof import('node:child_process').spawn,
        fetch: vi.fn(async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: wsUrl }) })) as unknown as typeof fetch,
        platform: 'win32',
        sleep: async () => {},
        readChromeVersion: () => '140.0.0.0',
      },
    });

    await cp.ensure();
    await cp.front();
    expect(cp.display()).toBe('front');

    // 1. 模拟用户点 × 关主窗：进程存活，display 变 closed
    helperCb?.({ event: 'mainClosed', pid: 54321, hwnd: 101 });
    expect(cp.running()).toBe(true);
    expect(cp.display()).toBe('closed');

    // 2. 通过 ensureMainWindow(url) 恢复（对应 /api/browser/open 或 newTab）
    const before1 = manageCount;
    const tid = await cp.ensureMainWindow('https://example.com');
    expect(tid).toBeTruthy();
    expect(cp.display()).toBe('hidden');
    expect(manageCount).toBeGreaterThan(before1);

    // 3. 再次点 × 后由外部（AI 中转建页）出现新主标签：adoptNewMainWindow 恢复 hidden 并重新 manage
    helperCb?.({ event: 'mainClosed', pid: 54321, hwnd: 102 });
    expect(cp.display()).toBe('closed');
    const before2 = manageCount;
    await cp.adoptNewMainWindow('NEW_TARGET_1');
    expect(cp.display()).toBe('closed');
    expect(manageCount).toBe(before2);
    await cp.adoptNewMainWindow('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
    expect(cp.display()).toBe('hidden');
    expect(manageCount).toBeGreaterThan(before2);

    await cp.close();
  });

  it('followViewport 跟随期间 hide() 不污染 savedBounds，front() 先恢复 savedBounds 再调前台', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/follow-bounds`;

    const proc = new EventEmitter() as ChildProcess & { pid: number; kill: () => boolean };
    proc.pid = 54322;
    proc.kill = () => { proc.emit('exit', 0, null); return true; };

    let curBounds = { left: 100, top: 80, width: 1280, height: 860, windowState: 'normal' };
    const events: string[] = [];
    const setBoundsCalls: Array<Record<string, unknown>> = [];

    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        if (m.method === 'Target.getTargets') {
          ws.send(JSON.stringify({ id: m.id, result: { targetInfos: [{ targetId: 'T1', type: 'page', url: 'about:blank' }] } }));
        } else if (m.method === 'Browser.getWindowForTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { windowId: 1, bounds: curBounds } }));
        } else if (m.method === 'Browser.getWindowBounds') {
          ws.send(JSON.stringify({ id: m.id, result: { bounds: curBounds } }));
        } else if (m.method === 'Browser.setWindowBounds') {
          const b = (m.params?.bounds ?? {}) as Record<string, unknown>;
          setBoundsCalls.push(b);
          events.push(`setBounds:${b.width ?? ''}x${b.height ?? ''}`);
          curBounds = {
            left: typeof b.left === 'number' ? b.left : curBounds.left,
            top: typeof b.top === 'number' ? b.top : curBounds.top,
            width: typeof b.width === 'number' ? b.width : curBounds.width,
            height: typeof b.height === 'number' ? Math.min(b.height, 1326) : curBounds.height,
            windowState: typeof b.windowState === 'string' ? b.windowState : curBounds.windowState,
          };
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        } else if (m.method === 'Target.createTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { targetId: 'KEEPALIVE1' } }));
        } else if (m.method === 'Browser.close') {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
          proc.emit('exit', 0, null);
        } else {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        }
      });
    });

    const base = mockHelper();
    const helper: WindowHelperLike = {
      ...base.helper,
      front: async (pid, hwnd) => {
        events.push('helper.front');
        return base.helper.front(pid, hwnd);
      },
      hide: async (pid) => {
        events.push('helper.hide');
        return base.helper.hide(pid);
      },
    };

    cp = new ChromeProcess({
      profileId: 'default',
      profileDir: path.join(dir, 'p-follow'),
      dataDir: dir,
      helper,
      headless: false,
      deps: {
        findChrome: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        freePort: async () => port,
        spawn: (() => proc) as unknown as typeof import('node:child_process').spawn,
        fetch: vi.fn(async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: wsUrl }) })) as unknown as typeof fetch,
        platform: 'win32',
        sleep: async () => {},
        readChromeVersion: () => '140.0.0.0',
      },
    });

    await cp.ensure();
    const statePath = path.join(dir, 'chrome', 'default.json');
    const savedBefore = JSON.parse(fs.readFileSync(statePath, 'utf8')).bounds;
    expect(savedBefore).toEqual({ left: 100, top: 80, width: 1280, height: 860 });

    // 跟随竖屏面板：外框 1280x860，视口 1264x772 → dx=16, dy=88 → 目标外框 416x888
    await cp.followViewport(400, 800, { width: 1264, height: 772 });
    expect(cp.isFollowing()).toBe(true);
    expect(curBounds.width).toBe(416);
    expect(curBounds.height).toBe(888);

    // 跟随期间 hide() 不应把 416x888 写进 savedBounds
    await cp.hide();
    const savedAfterHide = JSON.parse(fs.readFileSync(statePath, 'utf8')).bounds;
    expect(savedAfterHide).toEqual({ left: 100, top: 80, width: 1280, height: 860 });

    // front() 应先恢复 savedBounds (1280x860) 再调 helper.front
    events.length = 0;
    await cp.front();
    expect(cp.isFollowing()).toBe(false);
    expect(curBounds.width).toBe(1280);
    expect(curBounds.height).toBe(860);
    const restoreIdx = events.indexOf('setBounds:1280x860');
    const frontIdx = events.indexOf('helper.front');
    expect(restoreIdx).toBeGreaterThanOrEqual(0);
    expect(frontIdx).toBeGreaterThan(restoreIdx);

    const result = await cp.followViewport(830, 2500, { width: 1264, height: 772 });
    expect(result).toEqual({ clamped: true, actual: { width: 846, height: 1326 } });
    await cp.hide();
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).bounds).toEqual(savedBefore);
    await cp.stopFollow();
    await cp.front();

    // 停止跟随后，用户自己在前台调整窗口并 hide()，应保存新尺寸
    curBounds = { left: 120, top: 90, width: 1100, height: 750, windowState: 'normal' };
    await cp.hide();
    const savedAfterUserHide = JSON.parse(fs.readFileSync(statePath, 'utf8')).bounds;
    expect(savedAfterUserHide).toEqual({ left: 120, top: 90, width: 1100, height: 750 });

    await cp.close();
  });

  /** 多窗口模拟夹具：支持自定义 DPI 缩放、同标题同尺寸多窗口与事件注入 */
  async function createMultiWindowRig(opts: {
    dpiScale?: number;
    platform?: NodeJS.Platform;
    headless?: boolean;
    noHelper?: boolean;
    mirrorHwnd?: number; // 若设置，让该 HWND 跟随目标窗口一起移动，用于测试“无唯一匹配”
    failSetBoundsFor?: number;
    startupTab?: boolean;
  } = {}) {
    const dpiScale = opts.dpiScale ?? 1;
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/multi-win`;

    const proc = new EventEmitter() as ChildProcess & { pid: number; kill: () => boolean };
    proc.pid = 60001;
    proc.kill = () => { proc.emit('exit', 0, null); return true; };

    type FakeWin = {
      windowId: number;
      hwnd: number;
      className: string;
      title: string;
      left: number;
      top: number;
      width: number;
      height: number;
      windowState: string;
      excluded: boolean;
      alpha: number;
    };
    const windows = new Map<number, FakeWin>([
      [1, { windowId: 1, hwnd: 1001, className: 'Chrome_WidgetWin_1', title: 'Same Title', left: 100, top: 80, width: 1000, height: 700, windowState: 'normal', excluded: false, alpha: 0 }],
      [2, { windowId: 2, hwnd: 1002, className: 'Chrome_WidgetWin_1', title: 'Same Title', left: 100, top: 80, width: 1000, height: 700, windowState: 'normal', excluded: true, alpha: 0 }],
      [3, { windowId: 3, hwnd: 1003, className: 'Chrome_WidgetWin_1', title: 'Same Title', left: 100, top: 80, width: 1000, height: 700, windowState: 'normal', excluded: true, alpha: 0 }],
      [4, { windowId: 4, hwnd: 1004, className: 'Chrome_WidgetWin_1', title: 'Same Title', left: 100, top: 80, width: 1000, height: 700, windowState: 'normal', excluded: true, alpha: 0 }],
    ]);
    const targetToWin = new Map<string, number>([
      ['MAIN_T', 1],
      ['AGENT1_T', 2],
      ['AGENT2_T', 3],
      ['KEEPALIVE_T', 4],
    ]);
    if (opts.startupTab) {
      targetToWin.delete('AGENT1_T');
      targetToWin.delete('AGENT2_T');
      windows.delete(2);
      windows.delete(3);
    }

    const setBoundsLog: Array<{ windowId: number; bounds: Record<string, unknown> }> = [];
    const frontLog: Array<{ pid?: number; hwnd?: number; opts?: { allowExcluded?: boolean }; seq: string }> = [];
    const timeline: string[] = [];
    let keepaliveCreated = false;

    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        if (m.method === 'Target.getTargets') {
          const infos = [...targetToWin.keys()]
            .filter((tid) => keepaliveCreated || tid !== 'KEEPALIVE_T')
            .map((tid) => ({
              targetId: tid,
              type: 'page',
              url: opts.startupTab && (tid === 'MAIN_T' || tid === 'USER_BLANK') ? 'about:blank' : 'https://example.com/' + tid,
              title: 'Same Title',
            }));
          ws.send(JSON.stringify({ id: m.id, result: { targetInfos: infos } }));
        } else if (m.method === 'Target.closeTarget') {
          targetToWin.delete(String(m.params?.targetId));
          ws.send(JSON.stringify({ id: m.id, result: { success: true } }));
        } else if (m.method === 'Target.createTarget') {
          if (!keepaliveCreated) {
            keepaliveCreated = true;
            ws.send(JSON.stringify({ id: m.id, result: { targetId: 'KEEPALIVE_T' } }));
          } else {
            const nextWinId = 10 + windows.size;
            const nextHwnd = 5000 + nextWinId;
            const nextTid = `REBUILT_${nextWinId}`;
            windows.set(nextWinId, {
              windowId: nextWinId,
              hwnd: nextHwnd,
              className: 'Chrome_WidgetWin_1',
              title: 'Rebuilt Main',
              left: 100,
              top: 80,
              width: 1000,
              height: 700,
              windowState: 'normal',
              excluded: false,
              alpha: 0,
            });
            targetToWin.set(nextTid, nextWinId);
            ws.send(JSON.stringify({ id: m.id, result: { targetId: nextTid } }));
          }
        } else if (m.method === 'Browser.getWindowForTarget') {
          const tid = String(m.params?.targetId ?? '');
          const wid = targetToWin.get(tid);
          if (wid === undefined) {
            ws.send(JSON.stringify({ id: m.id, error: { code: -32000, message: 'No target' } }));
          } else {
            ws.send(JSON.stringify({ id: m.id, result: { windowId: wid } }));
          }
        } else if (m.method === 'Browser.getWindowBounds') {
          const wid = Number(m.params?.windowId);
          const w = windows.get(wid);
          if (!w) {
            ws.send(JSON.stringify({ id: m.id, error: { code: -32000, message: 'No window' } }));
          } else {
            ws.send(JSON.stringify({
              id: m.id,
              result: { bounds: { left: w.left, top: w.top, width: w.width, height: w.height, windowState: w.windowState } },
            }));
          }
        } else if (m.method === 'Browser.setWindowBounds') {
          const wid = Number(m.params?.windowId);
          const b = (m.params?.bounds ?? {}) as Record<string, unknown>;
          if (opts.failSetBoundsFor === wid) {
            ws.send(JSON.stringify({ id: m.id, error: { code: -32000, message: 'setWindowBounds failed' } }));
            return;
          }
          setBoundsLog.push({ windowId: wid, bounds: b });
          timeline.push(`setBounds:${wid}:${b.left ?? ''},${b.top ?? ''},${b.width ?? ''}x${b.height ?? ''}`);
          const w = windows.get(wid);
          if (w) {
            if (typeof b.left === 'number') w.left = b.left;
            if (typeof b.top === 'number') w.top = b.top;
            if (typeof b.width === 'number') w.width = b.width;
            if (typeof b.height === 'number') w.height = b.height;
            if (typeof b.windowState === 'string') w.windowState = b.windowState;
            if (opts.mirrorHwnd) {
              for (const other of windows.values()) {
                if (other.hwnd === opts.mirrorHwnd) {
                  if (typeof b.left === 'number') other.left = b.left;
                  if (typeof b.top === 'number') other.top = b.top;
                }
              }
            }
          }
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        } else if (m.method === 'Browser.close') {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
          proc.emit('exit', 0, null);
        } else {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        }
      });
    });

    let helperCb: ((ev: import('./winHelper.js').WinHelperEvent) => void) | undefined;
    let mode: 'background' | 'foreground' = 'background';
    let revealedHwnd = 0;

    const helper: WindowHelperLike | null = opts.noHelper
      ? null
      : {
          manage: vi.fn(async (pid: number) => {
            const mainWin = [...windows.values()].find((w) => !w.excluded);
            return { pid, mainHwnd: mainWin?.hwnd ?? 0, hideFailures: [] };
          }),
          hide: vi.fn(async () => {
            timeline.push('helper.hide');
            mode = 'background';
            revealedHwnd = 0;
            for (const w of windows.values()) w.alpha = 0;
            return { hideFailures: [], fgHwnd: 99, elapsedMs: 3 };
          }),
          front: vi.fn(async (pid?: number, hwnd?: number, fOpts?: { allowExcluded?: boolean }) => {
            const targetHwnd = hwnd ?? 1001;
            const win = [...windows.values()].find((w) => w.hwnd === targetHwnd);
            if (!win || (!fOpts?.allowExcluded && win.excluded)) {
              throw new Error('no eligible main HWND');
            }
            frontLog.push({ pid, hwnd: targetHwnd, opts: fOpts, seq: `front:${targetHwnd}` });
            timeline.push(`helper.front:${targetHwnd}:${fOpts?.allowExcluded ? 'allowExcluded' : 'mainOnly'}`);
            mode = 'foreground';
            for (const w of windows.values()) w.alpha = w.hwnd === targetHwnd ? 255 : 0;
            revealedHwnd = targetHwnd;
            return { hwnd: targetHwnd, fgHwnd: targetHwnd, foregroundOk: true, attempts: [], elapsedMs: 4 };
          }),
          state: vi.fn(async (pid = 60001) => ({
            pid,
            mode,
            mainHwnd: 1001,
            revealedHwnd,
            fgHwnd: revealedHwnd || 99,
            windows: [
              // 非 Chrome_WidgetWin_1 噪声窗口
              { hwnd: 9999, className: 'Chrome_WidgetWin_0', title: '', left: 0, top: 0, width: 0, height: 0, alpha: 0, exStyle: 0, iconic: false, excluded: false },
              ...[...windows.values()]
                .filter((w) => keepaliveCreated || w.windowId !== 4)
                .map((w) => ({
                  hwnd: w.hwnd,
                  className: w.className,
                  title: w.title,
                  left: Math.round(w.left * dpiScale),
                  top: Math.round(w.top * dpiScale),
                  width: Math.round(w.width * dpiScale),
                  height: Math.round(w.height * dpiScale),
                  alpha: w.alpha,
                  exStyle: 0,
                  iconic: false,
                  excluded: w.excluded,
                })),
            ],
            showEvents: [],
          })),
          exclude: vi.fn(async (hwnd: number) => {
            for (const w of windows.values()) if (w.hwnd === hwnd) w.excluded = true;
            return { hwnd };
          }),
          quit: vi.fn(async () => {}),
          onEvent: (cb) => {
            helperCb = cb;
            return () => { helperCb = undefined; };
          },
          dispose: vi.fn(),
        };

    cp = new ChromeProcess({
      profileId: 'default',
      profileDir: path.join(dir, 'p-multi'),
      dataDir: dir,
      helper,
      headless: opts.headless ?? false,
      deps: {
        findChrome: () => 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        freePort: async () => port,
        spawn: (() => proc) as unknown as typeof import('node:child_process').spawn,
        fetch: vi.fn(async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: wsUrl }) })) as unknown as typeof fetch,
        platform: opts.platform ?? 'win32',
        sleep: async () => {},
        readChromeVersion: () => '140.0.0.0',
      },
    });
    await cp.ensure();

    return {
      cp,
      windows,
      targetToWin,
      setBoundsLog,
      frontLog,
      timeline,
      helper,
      emitHelperEvent: (ev: import('./winHelper.js').WinHelperEvent) => helperCb?.(ev),
    };
  }

  it('只排除代理专用窗口，用户的新窗及与代理共用的窗口正常显示', async () => {
    const rig = await createMultiWindowRig();
    const agent = rig.windows.get(2)!;
    const mixed = rig.windows.get(3)!;
    agent.excluded = false;
    mixed.excluded = false;
    const user = { ...mixed, windowId: 5, hwnd: 1005, alpha: 255 };
    rig.windows.set(5, user);
    rig.targetToWin.set('USER_NEW', 5);
    rig.targetToWin.set('USER_SHARED', 3);
    vi.mocked(rig.helper!.exclude).mockClear();

    await expect(rig.cp.excludeExtraWindows(
      ['AGENT1_T', 'AGENT2_T'], ['MAIN_T', 'USER_NEW', 'USER_SHARED'],
    )).resolves.toEqual([agent.hwnd]);
    expect(rig.helper!.exclude).toHaveBeenCalledTimes(1);
    expect(rig.helper!.exclude).toHaveBeenCalledWith(agent.hwnd, 60001);
    expect(user.alpha).toBe(255);
    expect(mixed.excluded).toBe(false);
  });

  it('用户页窗口尚未解析时不隐藏可能共享的窗口', async () => {
    const rig = await createMultiWindowRig();
    rig.windows.get(2)!.excluded = false;
    vi.mocked(rig.helper!.exclude).mockClear();
    await rig.cp.excludeExtraWindows(['AGENT1_T'], ['MAIN_T', 'PENDING_USER']);
    expect(rig.helper!.exclude).not.toHaveBeenCalled();
  });

  it('清理启动占位页时保留用户随后打开的 about:blank', async () => {
    const rig = await createMultiWindowRig({ startupTab: true, headless: true });
    rig.targetToWin.set('USER_BLANK', 1);
    await rig.cp.removeStartupTab(() => true);
    expect([...rig.targetToWin.keys()].filter((id) => id !== 'KEEPALIVE_T')).toEqual(['USER_BLANK']);
  });

  it('windowOf：同标题同尺寸多窗口与 150% DPI 缩放下仅移动位置即可唯一匹配并恢复原位置，且缓存命中不再移动', async () => {
    const rig = await createMultiWindowRig({ dpiScale: 1.5 });
    rig.setBoundsLog.length = 0;

    // 并发调用两次 windowOf（分别针对两个代理窗口），应串行执行互不干扰
    const [a1, a2] = await Promise.all([rig.cp.windowOf('AGENT1_T'), rig.cp.windowOf('AGENT2_T')]);
    expect(a1).toEqual({ targetId: 'AGENT1_T', windowId: 2, hwnd: 1002, isMain: false, isKeepalive: false });
    expect(a2).toEqual({ targetId: 'AGENT2_T', windowId: 3, hwnd: 1003, isMain: false, isKeepalive: false });

    // 验证探测全程只改位置、不改宽高，且最终恢复原始 DIP 坐标
    for (const call of rig.setBoundsLog) {
      expect(call.bounds.width).toBeUndefined();
      expect(call.bounds.height).toBeUndefined();
    }
    expect(rig.windows.get(2)?.left).toBe(100);
    expect(rig.windows.get(2)?.top).toBe(80);
    expect(rig.windows.get(3)?.left).toBe(100);
    expect(rig.windows.get(3)?.top).toBe(80);

    // 主窗口和保活窗口也能正确识别
    const mainInfo = await rig.cp.windowOf('MAIN_T');
    expect(mainInfo).toEqual({ targetId: 'MAIN_T', windowId: 1, hwnd: 1001, isMain: true, isKeepalive: false });
    const keepaliveInfo = await rig.cp.windowOf('KEEPALIVE_T');
    expect(keepaliveInfo).toEqual({ targetId: 'KEEPALIVE_T', windowId: 4, hwnd: 1004, isMain: false, isKeepalive: true });

    // 缓存命中：不再调用 setWindowBounds
    rig.setBoundsLog.length = 0;
    const cached = await rig.cp.windowOf('AGENT1_T');
    expect(cached?.hwnd).toBe(1002);
    expect(rig.setBoundsLog.length).toBe(0);

    // 缓存失效：窗口 HWND 消失并换新 HWND 后重新探测
    rig.windows.get(2)!.hwnd = 2002;
    const reprobed = await rig.cp.windowOf('AGENT1_T');
    expect(reprobed?.hwnd).toBe(2002);
    expect(rig.setBoundsLog.length).toBeGreaterThan(0);

    await rig.cp.close();
  });

  it('windowOf：无唯一匹配时抛错且恢复原始 bounds', async () => {
    // 让 1003 同步跟随 1002 移动，制造两个匹配窗口
    const rig = await createMultiWindowRig({ mirrorHwnd: 1003 });
    rig.setBoundsLog.length = 0;

    await expect(rig.cp.windowOf('AGENT1_T')).rejects.toThrow(/未能唯一匹配窗口 HWND/);
    // 原坐标必须已恢复
    expect(rig.windows.get(2)?.left).toBe(100);
    expect(rig.windows.get(2)?.top).toBe(80);

    await rig.cp.close();
  });

  it('front(targetId?) 切换顺序、沿用旧窗口位置与尺寸、frontTargetWindow 与 hide', async () => {
    const rig = await createMultiWindowRig();

    // 1. 调出代理 1
    await rig.cp.front('AGENT1_T');
    expect(rig.cp.display()).toBe('front');
    expect(rig.cp.frontTargetWindow()).toEqual({ targetId: 'AGENT1_T', windowId: 2, hwnd: 1002, isMain: false });
    expect(rig.frontLog[0]).toMatchObject({ hwnd: 1002, opts: { allowExcluded: true } });

    // 用户在前台把代理 1 拖到新位置和尺寸
    rig.windows.get(2)!.left = 320;
    rig.windows.get(2)!.top = 180;
    rig.windows.get(2)!.width = 1120;
    rig.windows.get(2)!.height = 760;

    // 2. 切到代理 2：先沿用代理 1 的 bounds，再调用 helper.front(1003, { allowExcluded: true })
    rig.timeline.length = 0;
    await rig.cp.front('AGENT2_T');
    expect(rig.cp.frontTargetWindow()).toEqual({ targetId: 'AGENT2_T', windowId: 3, hwnd: 1003, isMain: false });
    expect(rig.windows.get(3)).toMatchObject({ left: 320, top: 180, width: 1120, height: 760 });
    const copyIdx = rig.timeline.findIndex((x) => x.startsWith('setBounds:3:320,180,1120x760'));
    const frontIdx = rig.timeline.indexOf('helper.front:1003:allowExcluded');
    expect(copyIdx).toBeGreaterThanOrEqual(0);
    expect(frontIdx).toBeGreaterThan(copyIdx);

    // 3. 切回主窗口（无参 front()）：沿用代理 2 的 bounds 并调出主窗口
    rig.timeline.length = 0;
    await rig.cp.front();
    expect(rig.cp.frontTargetWindow()).toEqual({ targetId: null, windowId: 1, hwnd: 1001, isMain: true });
    expect(rig.windows.get(1)).toMatchObject({ left: 320, top: 180, width: 1120, height: 760 });
    expect(rig.timeline).toContain('helper.front:1001:mainOnly');

    // 4. hide() 藏回并清空 frontTargetWindow
    await rig.cp.hide();
    expect(rig.cp.display()).toBe('hidden');
    expect(rig.cp.frontTargetWindow()).toBeNull();

    await rig.cp.close();
  });

  it('代理窗口被用户点 × 关闭（revealedClosed）：变 hidden、不清空主窗口、不触发主窗口重建', async () => {
    const rig = await createMultiWindowRig();
    const closedEvents: Array<{ hwnd: number; windowId: number | null; targetId: string | null }> = [];
    rig.cp.onRevealedClosed((info) => closedEvents.push(info));

    await rig.cp.front('AGENT1_T');
    expect(rig.cp.display()).toBe('front');
    expect(rig.cp.mainWindowId()).toBe(1);

    rig.emitHelperEvent({ event: 'revealedClosed', pid: 60001, hwnd: 1002 });
    expect(rig.cp.display()).toBe('hidden');
    expect(rig.cp.frontTargetWindow()).toBeNull();
    expect(rig.cp.mainWindowId()).toBe(1);
    expect(closedEvents).toEqual([{ hwnd: 1002, windowId: 2, targetId: 'AGENT1_T' }]);

    // ensureMainWindow 不应重建主窗口
    const manageBefore = (rig.helper!.manage as ReturnType<typeof vi.fn>).mock.calls.length;
    await rig.cp.ensureMainWindow();
    expect((rig.helper!.manage as ReturnType<typeof vi.fn>).mock.calls.length).toBe(manageBefore);

    await rig.cp.close();
  });

  it('显露代理窗口时主窗口被关闭（mainClosed）：保持 front，随后 hide() 变 hidden，front() 能重建主窗口并显露', async () => {
    const rig = await createMultiWindowRig();

    await rig.cp.front('AGENT1_T');
    expect(rig.cp.display()).toBe('front');
    expect(rig.cp.frontTargetWindow()).toMatchObject({ targetId: 'AGENT1_T', hwnd: 1002, isMain: false });

    // 模拟主窗口被关闭（从窗口列表移除并触发 mainClosed）
    rig.windows.delete(1);
    rig.emitHelperEvent({ event: 'mainClosed', pid: 60001, hwnd: 1001 });

    // 代理窗口仍在前台，display 保持 front，主窗口字段已清空
    expect(rig.cp.display()).toBe('front');
    expect(rig.cp.frontTargetWindow()).toMatchObject({ targetId: 'AGENT1_T', hwnd: 1002, isMain: false });
    expect(rig.cp.mainWindowId()).toBeNull();

    // hide() 正常藏回
    await rig.cp.hide();
    expect(rig.cp.display()).toBe('hidden');
    expect(rig.cp.frontTargetWindow()).toBeNull();

    // front() 重建主窗口并显露
    const manageBefore = (rig.helper!.manage as ReturnType<typeof vi.fn>).mock.calls.length;
    await rig.cp.front();
    expect((rig.helper!.manage as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(manageBefore);
    expect(rig.cp.display()).toBe('front');
    expect(rig.cp.mainWindowId()).not.toBeNull();
    expect(rig.cp.frontTargetWindow()).toMatchObject({ targetId: null, isMain: true });

    await rig.cp.close();
  });

  it('屏幕外停靠位识别：停靠在 -4400±300 DIP 调出前移回工作区，左侧副屏 left=-1920 不算屏幕外且 hide 正常保留位置', async () => {
    const rig = await createMultiWindowRig();

    // 1. 代理 1 停靠在启动屏幕外位置（-4400, 100）：首次 front 应移回 savedBounds (100, 80)
    rig.windows.get(2)!.left = -4380;
    rig.windows.get(2)!.top = 120;
    await rig.cp.front('AGENT1_T');
    expect(rig.windows.get(2)?.left).toBe(100);
    expect(rig.windows.get(2)?.top).toBe(80);
    await rig.cp.hide();

    // 2. 代理 2 放在左侧副屏（left=-1920, top=100）：不算屏幕外，front 不重置坐标，hide 也正常保存
    rig.windows.get(3)!.left = -1920;
    rig.windows.get(3)!.top = 100;
    rig.windows.get(3)!.width = 1100;
    rig.windows.get(3)!.height = 750;
    await rig.cp.front('AGENT2_T');
    expect(rig.windows.get(3)?.left).toBe(-1920);
    expect(rig.windows.get(3)?.top).toBe(100);
    await rig.cp.hide();

    const statePath = path.join(dir, 'chrome', 'default.json');
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')).bounds;
    expect(saved).toEqual({ left: -1920, top: 100, width: 1100, height: 750 });

    await rig.cp.close();
  });

  it('followViewport / stopFollow 支持 targetId，前台窗口也跟随', async () => {
    const rig = await createMultiWindowRig();

    // 代理 1 在后台时跟随面板尺寸
    await rig.cp.followViewport(420, 780, { width: 984, height: 612 }, 'AGENT1_T');
    expect(rig.cp.isFollowing()).toBe(true);
    expect(rig.windows.get(2)?.width).toBe(436);
    expect(rig.windows.get(2)?.height).toBe(868);

    // 停止跟随（传 targetId）后恢复原尺寸
    await rig.cp.stopFollow('AGENT1_T');
    expect(rig.cp.isFollowing()).toBe(false);
    expect(rig.windows.get(2)?.width).toBe(1000);
    expect(rig.windows.get(2)?.height).toBe(700);

    await rig.cp.front('AGENT1_T');
    const result = await rig.cp.followViewport(390, 700, { width: 984, height: 612 }, 'AGENT1_T');
    expect(result).toEqual({ clamped: false, actual: { width: 406, height: 788 } });
    await rig.cp.stopFollow();
    expect(rig.windows.get(2)).toMatchObject({ width: 1000, height: 700 });

    await rig.cp.close();
  });

  it('非 Windows（无助手）与无界面主机：front(targetId) 不做窗口操作且不报错，windowOf 返回 null', async () => {
    const macRig = await createMultiWindowRig({ platform: 'darwin', noHelper: true, headless: false });
    expect(await macRig.cp.windowOf('AGENT1_T')).toBeNull();
    macRig.setBoundsLog.length = 0;
    await expect(macRig.cp.front('AGENT1_T')).resolves.toBeUndefined();
    expect(macRig.setBoundsLog.length).toBe(0);
    await macRig.cp.close();

    const headlessRig = await createMultiWindowRig({ platform: 'linux', noHelper: true, headless: true });
    expect(await headlessRig.cp.windowOf('AGENT1_T')).toBeNull();
    headlessRig.setBoundsLog.length = 0;
    await expect(headlessRig.cp.front('AGENT1_T')).resolves.toBeUndefined();
    expect(headlessRig.setBoundsLog.length).toBe(0);
    await headlessRig.cp.close();
  });
});
