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
          setTimeout(() => proc.emit('exit', 0, null), 10);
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
          setTimeout(() => proc.emit('exit', 0, null), 10);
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
        const m = JSON.parse(String(data)) as { id: number; method: string };
        if (m.method === 'Target.getTargets') {
          ws.send(JSON.stringify({ id: m.id, result: { targetInfos: [{ targetId: 'T1', type: 'page', url: 'about:blank' }] } }));
        } else if (m.method === 'Browser.getWindowForTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { windowId: 2 } }));
        } else if (m.method === 'Target.createTarget') {
          createdSeq++;
          ws.send(JSON.stringify({ id: m.id, result: { targetId: `NEW_TARGET_${createdSeq}` } }));
        } else if (m.method === 'Browser.close') {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
          setTimeout(() => proc.emit('exit', 0, null), 10);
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
    await cp.adoptNewMainWindow('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
    expect(cp.display()).toBe('hidden');
    expect(manageCount).toBeGreaterThan(before2);

    await cp.close();
  });
});
