import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserGuest, type GuestDeps } from './guest.js';
import { FakeLink, JPEG } from './fakes.js';
import type { Action, Page } from './protocol.js';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly stdio: (PassThrough | null)[];
  readonly stdin: PassThrough | null;
  readonly stdout: PassThrough | null;
  constructor(readonly pid: number, pipes: string[]) {
    super();
    this.stdio = pipes.map(mode => mode === 'pipe' ? new PassThrough() : null);
    this.stdin = this.stdio[0];
    this.stdout = this.stdio[1];
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.killed = true;
    this.signalCode = signal;
    queueMicrotask(() => this.emit('exit', null, signal));
    return true;
  }
}

interface CdpCall {
  method: string;
  params: any;
  sessionId?: string;
}

interface RigState {
  emitCreated: boolean;
  navigateErrorText?: string;
  screenshot: (attempt: number) => { data?: string; error?: boolean };
  windowErrorNext?: { reason: string; code?: string };
  windowPicture: typeof JPEG;
  hangMethod?: string;
  metrics?: { clientWidth: number; clientHeight: number };
}

function rig(options: Partial<RigState> = {}) {
  const state: RigState = {
    emitCreated: options.emitCreated ?? true,
    navigateErrorText: options.navigateErrorText,
    screenshot: options.screenshot ?? (() => ({ data: JPEG.data })),
    windowErrorNext: options.windowErrorNext,
    windowPicture: options.windowPicture ?? JPEG,
    hangMethod: options.hangMethod,
    metrics: options.metrics,
  };
  const cdpCalls: CdpCall[] = [];
  const windowCalls: { method: string; params: any }[] = [];
  const windowInputs: any[][] = [];
  const spawnCalls: { exe: string; args: string[]; env: NodeJS.ProcessEnv; stdio: string[] }[] = [];
  const children: FakeChild[] = [];
  let pid = 100;
  let targetSerial = 0;
  let screenshotAttempt = 0;

  const wire = (child: FakeChild, inputIndex: number, outputIndex: number,
    handle: (msg: any, send: (msg: any) => void) => void) => {
    const input = child.stdio[inputIndex]!;
    const output = child.stdio[outputIndex]!;
    let buffer = '';
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      buffer += chunk;
      let pos: number;
      while ((pos = buffer.indexOf('\0')) !== -1) {
        const raw = buffer.slice(0, pos);
        buffer = buffer.slice(pos + 1);
        const msg = JSON.parse(raw);
        handle(msg, reply => output.write(JSON.stringify(reply) + '\0'));
      }
    });
  };

  const wireCdp = (child: FakeChild) => {
    wire(child, 3, 4, (msg, send) => {
      const { id, method, params, sessionId } = msg;
      cdpCalls.push({ method, params, sessionId });
      if (state.hangMethod === method) return;
      const reply = (result: unknown) => send({ id, result });
      const fail = () => send({ id, error: { message: 'surface unavailable' } });
      switch (method) {
        case 'Target.createTarget': {
          const targetId = 'target-' + ++targetSerial;
          reply({ targetId });
          if (state.emitCreated) {
            send({ method: 'Target.targetCreated',
              params: { targetInfo: { type: 'page', targetId } } });
          }
          break;
        }
        case 'Target.attachToTarget':
          reply({ sessionId: 'session-1' });
          break;
        case 'Page.navigate':
          reply(state.navigateErrorText ? { errorText: state.navigateErrorText } : {});
          break;
        case 'Page.captureScreenshot': {
          const next = state.screenshot(++screenshotAttempt);
          if (next.error) fail();
          else reply({ data: next.data ?? '' });
          break;
        }
        case 'Page.getLayoutMetrics':
          reply({ cssVisualViewport: state.metrics ?? { clientWidth: 1280, clientHeight: 800 } });
          break;
        case 'Browser.getVersion':
          reply({ product: 'Chrome/Test' });
          break;
        default:
          reply({});
      }
    });
  };

  const wireWindow = (child: FakeChild) => {
    wire(child, 0, 1, (msg, send) => {
      windowCalls.push({ method: msg.method, params: msg.params });
      if (msg.method === 'frame') {
        send({ id: msg.id, result: state.windowPicture });
      } else if (msg.method === 'input') {
        windowInputs.push(msg.params);
        if (state.windowErrorNext) {
          const error = state.windowErrorNext;
          state.windowErrorNext = undefined;
          send({ id: msg.id, error: true, code: error.code, reason: error.reason });
        } else {
          send({ id: msg.id, result: null });
        }
      } else {
        send({ id: msg.id, error: true, reason: '未知方法' });
      }
    });
  };

  const spawnFn = ((exe: string, args: string[], opts: {
    env?: NodeJS.ProcessEnv; stdio?: string[];
  }) => {
    const stdio = opts.stdio ?? [];
    const child = new FakeChild(++pid, stdio);
    children.push(child);
    spawnCalls.push({ exe, args: [...args], env: { ...(opts.env ?? {}) }, stdio });
    if (exe === '/usr/bin/Xvfb') {
      queueMicrotask(() => child.stdout?.write('99\n'));
    } else if (exe === '/opt/google/chrome/chrome') {
      wireCdp(child);
    } else if (exe === '/usr/bin/python3') {
      wireWindow(child);
    }
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  const deps = {
    uid: 1000,
    mkdir: async () => undefined,
    lstat: async () => ({ isDirectory: () => true, uid: 1000, mode: 0o700 }),
    readlink: async () => 'net:[1]',
    sleep: async () => {},
    pageTimeoutMs: 40,
  } as unknown as GuestDeps;

  const guest = new BrowserGuest('key-1', spawnFn, deps);
  const link = new FakeLink();
  guest.bind(link);
  const start = () => link.call<Page[]>('browser.start', { key: 'key-1', netns: 'net:[1]' });
  const action = <T = unknown>(a: Action) => link.call<T>('browser.action', a);
  return {
    guest, link, state, deps, spawnFn, cdpCalls, windowCalls, windowInputs,
    spawnCalls, children, start, action,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BrowserGuest 沙箱内浏览器', () => {
  it('启动校验身份和 netns；Xvfb 后启动 Chrome 并注入 DISPLAY；拒绝错误身份和目录', async () => {
    const r = rig();
    await expect(r.link.call('browser.start', { key: 'wrong', netns: 'net:[1]' }))
      .rejects.toThrow('浏览器身份或网络不匹配');
    await expect(r.link.call('browser.start', { key: 'key-1', netns: 'net:[2]' }))
      .rejects.toThrow('浏览器身份或网络不匹配');
    expect(r.spawnCalls).toHaveLength(0);

    const pages = await r.start();
    expect(pages).toEqual([]);
    expect(r.spawnCalls.map(c => c.exe)).toEqual(['/usr/bin/Xvfb', '/opt/google/chrome/chrome']);
    expect(r.spawnCalls[0].args).toContain('-displayfd');
    expect(r.spawnCalls[1].args).toContain('--remote-debugging-pipe');
    expect(r.spawnCalls[1].env.DISPLAY).toBe(':99');
    expect(r.cdpCalls.some(c => c.method === 'Target.setDiscoverTargets')).toBe(true);
    expect(r.cdpCalls.some(c => c.method === 'Browser.getVersion')).toBe(true);

    const insecure = rig();
    insecure.deps.uid = 1000;
    // 通过替换 lstat 模拟不安全的身份目录
    (insecure.deps as any).lstat = async () => ({ isDirectory: () => true, uid: 1000, mode: 0o755 });
    await expect(insecure.start()).rejects.toThrow('隔离浏览器启动失败');
    expect(insecure.spawnCalls).toHaveLength(0);
    await expect(insecure.guest.close()).resolves.toBeUndefined();
    await r.link.call('browser.stop', {});
    await expect(r.guest.close()).resolves.toBeUndefined();
    await r.guest.close();
  });

  it('新页签等待 Target.targetCreated；超时拒绝；关闭事件通知宿主', async () => {
    const r = rig();
    await r.start();
    const seen: Page[] = [];
    const gone: string[] = [];
    r.link.on('browser.page', p => seen.push(p as Page));
    r.link.on('browser.gone', id => gone.push(id as string));
    const targetId = await r.action<string>({ type: 'new' });
    expect(targetId).toBe('target-1');
    expect(seen).toEqual([{ targetId: 'target-1', openerId: undefined }]);
    expect(await r.action<{ data: string }>({
      type: 'frame', targetId, window: false,
    })).toMatchObject({ data: JPEG.data, metadata: { deviceWidth: 1280, deviceHeight: 800 } });
    r.cdpCalls.length = 0;
    // 模拟 Chrome 关闭目标事件，清掉页签并通知宿主
    const output = r.children[1].stdio[4]!;
    output.write(JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId } }) + '\0');
    await new Promise(resolve => setImmediate(resolve));
    expect(gone).toEqual([targetId]);
    await expect(r.action({ type: 'close', targetId })).rejects.toThrow('浏览器操作失败');

    const timeout = rig({ emitCreated: false });
    await timeout.start();
    await expect(timeout.action({ type: 'new' })).rejects.toThrow('浏览器操作失败');
    await timeout.guest.close();
    await r.guest.close();
  });

  it('截图失败重试三次；空画面不得返回成功；超限仍拒绝', async () => {
    const r = rig();
    await r.start();
    const targetId = await r.action<string>({ type: 'new' });
    let attempts = 0;
    r.state.screenshot = () => {
      attempts++;
      return attempts < 3 ? { error: true } : { data: JPEG.data };
    };
    await expect(r.action<{ data: string }>({ type: 'frame', targetId, window: false }))
      .resolves.toMatchObject({ data: JPEG.data });
    expect(attempts).toBe(3);

    attempts = 0;
    r.state.screenshot = () => {
      attempts++;
      return { data: '' };
    };
    await expect(r.action({ type: 'frame', targetId, window: false }))
      .rejects.toThrow('浏览器操作失败');
    expect(attempts).toBe(3);

    attempts = 0;
    r.state.screenshot = () => {
      attempts++;
      return { error: true };
    };
    await expect(r.action({ type: 'frame', targetId, window: false }))
      .rejects.toThrow('浏览器操作失败');
    expect(attempts).toBe(3);

    for (const metrics of [
      { clientWidth: 0, clientHeight: 800 },
      { clientWidth: Number.NaN, clientHeight: 800 },
      { clientWidth: 1280, clientHeight: -1 },
    ]) {
      r.state.metrics = metrics;
      attempts = 0;
      r.state.screenshot = () => {
        attempts++;
        return { data: JPEG.data };
      };
      await expect(r.action({ type: 'frame', targetId, window: false }))
        .rejects.toThrow('浏览器操作失败');
      expect(attempts).toBe(3);
    }
    await r.guest.close();
  });

  it('导航 CDP 超时映射为带 navigation 的可重试 EGRESS_BLOCKED', async () => {
    vi.useFakeTimers();
    const r = rig({ hangMethod: 'Page.navigate' });
    await r.start();
    const targetId = await r.action<string>({ type: 'new' });
    const pending = r.action({ type: 'navigate', targetId, url: 'https://example.test/' });
    const assertion = expect(pending).rejects.toMatchObject({
      error: { code: 'EGRESS_BLOCKED', retryable: true, detail: { navigation: true } },
    });
    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    await r.guest.close();
  });

  it('导航网络错误统一标记可重试 EGRESS_BLOCKED，无效网址和站点错误分别报已有错误码', async () => {
    const r = rig();
    await r.start();
    const targetId = await r.action<string>({ type: 'new' });
    for (const errorText of [
      'net::ERR_INTERNET_DISCONNECTED', 'net::ERR_ADDRESS_UNREACHABLE',
      'net::ERR_NAME_NOT_RESOLVED', 'net::ERR_TUNNEL_CONNECTION_FAILED',
    ]) {
      r.state.navigateErrorText = errorText;
      await expect(r.action({ type: 'navigate', targetId, url: 'https://example.test/' }))
        .rejects.toMatchObject({
          error: { code: 'EGRESS_BLOCKED', retryable: true, detail: { navigation: true } },
        });
    }
    r.state.navigateErrorText = 'net::ERR_ABORTED';
    await expect(r.action({ type: 'navigate', targetId, url: 'https://example.test/' }))
      .rejects.toMatchObject({ error: { code: 'EGRESS_BLOCKED', retryable: true } });
    r.state.navigateErrorText = 'other failure';
    await expect(r.action({ type: 'navigate', targetId, url: 'https://example.test/' }))
      .rejects.toMatchObject({ error: { code: 'ENGINE_UNAVAILABLE', retryable: true } });
    r.state.navigateErrorText = undefined;
    await expect(r.action({ type: 'navigate', targetId, url: 'https://example.test/' }))
      .resolves.toBeUndefined();
    await expect(r.action({ type: 'navigate', targetId, url: 'javascript:alert(1)' }))
      .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await expect(r.action({ type: 'navigate', targetId, url: 'https://u:p@example.test/' }))
      .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    await r.guest.close();
  });

  it('完整窗口帧和输入走窗口助手；修饰键/点击/文本翻译成动作；受控拒绝原因穿透', async () => {
    const r = rig();
    await r.start();
    const targetId = await r.action<string>({ type: 'new' });
    const frame = await r.action<{ data: string }>({ type: 'frame', targetId, window: true });
    expect(frame).toEqual(JPEG);
    expect(r.windowCalls.find(c => c.method === 'frame')).toBeTruthy();

    await r.action({
      type: 'input', targetId, window: true,
      input: { type: 'input_keyboard', eventType: 'keyDown', key: 'Shift', code: 'ShiftLeft', modifiers: 8 },
    });
    await r.action({
      type: 'input', targetId, window: true,
      input: { type: 'input_keyboard', eventType: 'keyDown', key: 'A', code: 'KeyA', modifiers: 8, text: 'A' },
    });
    expect(r.windowInputs[0]).toEqual([{ t: 'key', sym: 'Shift_L', down: true }]);
    expect(r.windowInputs[1]).toEqual([{ t: 'key', sym: 'A', down: true }]);

    await r.action({
      type: 'input', targetId, window: true,
      input: { type: 'input_mouse', eventType: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 2 },
    });
    expect(r.windowInputs[2]).toEqual([
      { t: 'move', x: 10, y: 20 },
      { t: 'button', button: 1, down: true },
      { t: 'button', button: 1, down: false },
      { t: 'pause', ms: 15 },
      { t: 'button', button: 1, down: true },
    ]);
    await r.action({
      type: 'input', targetId, window: true,
      input: { type: 'input_text', text: '文本' },
    });
    expect(r.windowInputs[3]).toEqual([{ t: 'type', text: '文本' }]);
    expect(r.windowCalls.filter(c => c.method === 'input')).toHaveLength(4);

    await expect(r.action({
      type: 'input', targetId, window: true,
      input: { type: 'input_mouse', eventType: 'mousePressed', x: 1, y: 2, button: 'none' },
    })).rejects.toMatchObject({
      error: { code: 'INVALID_ARGUMENT', message: '按下或松开鼠标事件必须指定按键', retryable: false },
    });
    expect(r.windowCalls.filter(c => c.method === 'input')).toHaveLength(4);

    await expect(r.action({
      type: 'input', targetId, window: true,
      input: { type: 'input_keyboard', eventType: 'keyDown', key: '\u0001', code: '', modifiers: 2 },
    })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(r.windowCalls.filter(c => c.method === 'input')).toHaveLength(4);
    expect(r.windowInputs).toHaveLength(4);

    // 已按下但未松开的显式 Shift_L 由 release 动作释放。
    await r.action({ type: 'release' });
    expect(r.windowInputs[4]).toEqual([{ t: 'key', sym: 'Shift_L', down: false }]);
    await r.action({ type: 'release' });
    expect(r.windowInputs).toHaveLength(5);

    r.state.windowErrorNext = { reason: '连击次数无效', code: 'INVALID_ARGUMENT' };
    await expect(r.action({
      type: 'input', targetId, window: true,
      input: { type: 'input_text', text: 'x' },
    })).rejects.toMatchObject({
      error: { code: 'INVALID_ARGUMENT', message: '连击次数无效' },
    });
    await r.guest.close();
  });

  it('页面输入走 CDP；按钮 none 的按下/松开被拒绝；输入文本与键鼠字段正确转发', async () => {
    const r = rig();
    await r.start();
    const targetId = await r.action<string>({ type: 'new' });
    await expect(r.action({
      type: 'input', targetId, window: false,
      input: { type: 'input_mouse', eventType: 'mousePressed', x: 1, y: 2, button: 'none' },
    })).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(r.cdpCalls.some(c => c.method === 'Input.dispatchMouseEvent')).toBe(false);

    await r.action({ type: 'input', targetId, window: false, input: { type: 'input_text', text: 'hello' } });
    expect(r.cdpCalls.find(c => c.method === 'Input.insertText')?.params).toEqual({ text: 'hello' });
    await r.action({
      type: 'input', targetId, window: false,
      input: { type: 'input_keyboard', eventType: 'keyDown', key: 'A', code: 'KeyA', text: 'A', modifiers: 8 },
    });
    expect(r.cdpCalls.find(c => c.method === 'Input.dispatchKeyEvent')?.params).toMatchObject({
      type: 'keyDown', key: 'A', code: 'KeyA', text: 'A', modifiers: 8,
    });
    await r.action({
      type: 'input', targetId, window: false,
      input: { type: 'input_mouse', eventType: 'mousePressed', x: 5, y: 6, button: 'left', clickCount: 2 },
    });
    expect(r.cdpCalls.find(c => c.method === 'Input.dispatchMouseEvent')?.params)
      .toMatchObject({ type: 'mousePressed', button: 'left', x: 5, y: 6, clickCount: 2, buttons: 1 });
    await r.guest.close();
  });

  it('子进程退出或错误触发一次 browser.failed，关闭全部子进程并拒绝后续操作', async () => {
    const r = rig();
    await r.start();
    const targetId = await r.action<string>({ type: 'new' });
    await r.action({ type: 'frame', targetId, window: true });
    const failed = vi.fn();
    r.link.on('browser.failed', failed);
    const chrome = r.children[1];
    chrome.exitCode = 1;
    chrome.emit('exit', 1, null);
    expect(failed).toHaveBeenCalledTimes(1);
    await r.guest.close();
    const xvfb = r.children[0];
    const python = r.children[2];
    expect(xvfb.killed).toBe(true);
    expect(python.killed).toBe(true);
    expect(chrome.killed).toBe(false);
    await expect(r.action({ type: 'new' })).rejects.toThrow('浏览器未就绪');
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('关闭会结束 Chrome/Python/Xvfb 并拒绝等待中的页签与在途 CDP 调用，重复关闭幂等', async () => {
    const r = rig();
    await r.start();
    const targetId = await r.action<string>({ type: 'new' });
    await r.action({ type: 'input', targetId, window: true, input: { type: 'input_text', text: 'x' } });
    r.state.hangMethod = 'Page.navigate';
    const pending = r.action({ type: 'navigate', targetId, url: 'https://example.test/' });
    await new Promise(resolve => setTimeout(resolve, 10));
    const first = r.guest.close();
    const second = r.guest.close();
    expect(first).toBe(second);
    await first;
    await expect(pending).rejects.toThrow('浏览器操作失败');
    expect(r.children.every(child => child.exitCode !== null || child.signalCode !== null)).toBe(true);
    await expect(r.action({ type: 'new' })).rejects.toThrow('浏览器未就绪');

    const wait = rig({ emitCreated: false });
    (wait.deps as unknown as { pageTimeoutMs: number }).pageTimeoutMs = 5000;
    await wait.start();
    const newTab = wait.action({ type: 'new' });
    await new Promise(resolve => setTimeout(resolve, 20));
    await wait.guest.close();
    await expect(newTab).rejects.toThrow('浏览器操作失败');
  });
});
