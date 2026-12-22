import { mkdir, readlink, lstat } from 'node:fs/promises';
import type { ChildProcess, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { EngineFault, fault, type Link } from '../../engine/contract.js';
import { JsonPipe, PipeTimeoutError } from './pipe.js';
import { sanitize, type Action, type Page, type Picture } from './protocol.js';
import { windowHelper, WindowInputError, WindowInputTranslator } from './window.js';

const home = '/home/browser';
const chromeDir = home + '/profile';

export interface GuestDeps {
  uid?: number;
  mkdir?: typeof mkdir;
  lstat?: typeof lstat;
  readlink?: (path: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  pageTimeoutMs?: number;
  xvfb?: string;
  chrome?: string;
  python?: string;
}

function waitDisplay(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = () => done(new Error('虚拟显示启动失败'));
    const timer = setTimeout(fail, 8000);
    let data = '';
    function read(chunk: Buffer) {
      data += chunk.toString();
      if (/^\d{1,5}\n$/.test(data)) done();
      else if (data.length > 6) fail();
    }
    function done(error?: Error) {
      clearTimeout(timer);
      child.off('exit', fail).off('error', fail);
      child.stdout!.off('data', read);
      if (error) reject(error);
      else resolve(':' + data.trim());
    }
    child.once('exit', fail).once('error', fail);
    child.stdout!.on('data', read);
  });
}

function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

/** 每个浏览器沙箱内只创建一个，Link 必须由受信宿主独占，不能注册到引擎驱动的链路。 */
export class BrowserGuest {
  private readonly children = new Set<ChildProcess>();
  private readonly contexts = new Map<string, { id: Promise<string>; pending: number; tabs: Set<string> }>();
  private readonly pages = new Map<string, Page>();
  private readonly sessions = new Map<string, Promise<string>>();
  private readonly waiters = new Map<string, {
    resolve(): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
  }>();
  private readonly env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  private cdp?: JsonPipe;
  private desktop?: JsonPipe;
  private readonly windowInput = new WindowInputTranslator();
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private link?: Link;

  constructor(
    private readonly key: string,
    private readonly run: typeof spawn,
    private readonly deps: GuestDeps = {},
  ) {}

  bind(link: Link): () => void {
    if (this.link) throw new Error('浏览器控制链路已占用');
    this.link = link;
    const off = [
      link.handle('browser.start', async request => {
        const { key, netns } = request as { key: string; netns: string };
        const ns = await (this.deps.readlink ?? readlink)('/proc/self/ns/net');
        if (key !== this.key || netns !== ns || this.stopping) {
          throw new Error('浏览器身份或网络不匹配');
        }
        this.starting ??= this.launch().catch(async () => {
          await this.close();
          throw new Error('隔离浏览器启动失败');
        });
        await this.starting;
        await this.cdp!.call('Browser.getVersion');
        return [...this.pages.values()];
      }),
      link.handle('browser.action', async request => {
        if (this.link !== link || !this.cdp || this.stopping) throw new Error('浏览器未就绪');
        try {
          return await this.action(request as Action);
        } catch (error) {
          if (error instanceof EngineFault) throw error;
          if (error instanceof WindowInputError) throw fault('INVALID_ARGUMENT', error.message);
          if ((error as { code?: string }).code === 'INVALID_ARGUMENT') {
            throw fault('INVALID_ARGUMENT', error instanceof Error ? error.message : '无效的浏览器输入');
          }
          if (error instanceof Error && error.message === '无效的浏览器输入') {
            throw fault('INVALID_ARGUMENT', '无效的浏览器输入');
          }
          throw new Error('浏览器操作失败');
        }
      }),
      link.handle('browser.stop', () => this.close()),
    ];
    return () => {
      for (const dispose of off) dispose();
      if (this.link === link) this.link = undefined;
    };
  }

  private child(exe: string, args: string[], pipes: ('pipe' | 'ignore')[]): ChildProcess {
    if (this.stopping) throw new Error('浏览器正在停止');
    const child = this.run(exe, args, { env: this.env, cwd: home, stdio: pipes });
    this.children.add(child);
    child.once('error', this.failed).once('exit', this.failed);
    return child;
  }

  private readonly failed = () => {
    if (this.stopping) return;
    void this.close();
    this.link?.emit('browser.failed', {});
  };

  private async launch(): Promise<void> {
    const uid = this.deps.uid ?? process.getuid?.();
    if (!uid) throw new Error('需要普通用户沙箱');
    const makeDir = this.deps.mkdir ?? mkdir;
    const stat = this.deps.lstat ?? lstat;
    await makeDir(chromeDir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const dir = await stat(chromeDir);
    if (!dir.isDirectory() || dir.uid !== uid || dir.mode & 0o077) throw new Error('身份目录不安全');

    const x = this.child(this.deps.xvfb ?? '/usr/bin/Xvfb', ['-displayfd', '1', '-screen', '0', '1280x800x24',
      '-nolisten', 'tcp', '-noreset'], ['ignore', 'pipe', 'ignore']);
    this.env.DISPLAY = await waitDisplay(x);
    const chrome = this.child(this.deps.chrome ?? '/opt/google/chrome/chrome', [
      '--ozone-platform=x11', '--user-data-dir=' + chromeDir, '--remote-debugging-pipe',
      '--window-position=0,0', '--window-size=1280,800', '--force-device-scale-factor=1',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--disable-sync', '--disable-component-update', 'about:blank',
    ], ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']);
    this.cdp = new JsonPipe(chrome.stdio[3] as Writable, chrome.stdio[4] as Readable, (method, params) => {
      if (method === 'Target.targetCreated') {
        const { type, targetId, openerId } = params.targetInfo;
        if (type !== 'page') return;
        const page = { targetId, openerId };
        this.pages.set(targetId, page);
        for (const ctx of this.contexts.values()) {
          if (openerId && ctx.tabs.has(openerId)) ctx.tabs.add(targetId);
        }
        const waiter = this.waiters.get(targetId);
        if (waiter) {
          this.waiters.delete(targetId);
          clearTimeout(waiter.timer);
          waiter.resolve();
        }
        this.link?.emit('browser.page', page);
      } else if (method === 'Target.targetDestroyed' && this.pages.delete(params.targetId)) {
        this.sessions.delete(params.targetId);
        for (const [key, ctx] of this.contexts) {
          if (ctx.tabs.delete(params.targetId)) this.dropEmptyContext(key);
        }
        this.link?.emit('browser.gone', params.targetId);
      }
    }, this.failed);
    await this.cdp.call('Target.setDiscoverTargets', { discover: true });
  }

  private dropEmptyContext(key: string): void {
    const ctx = this.contexts.get(key);
    if (!ctx || ctx.pending || ctx.tabs.size) return;
    this.contexts.delete(key);
    void ctx.id.then(browserContextId => this.cdp?.call('Target.disposeBrowserContext', { browserContextId })).catch(() => {});
  }

  private session(targetId: string): Promise<string> {
    const existing = this.sessions.get(targetId);
    if (existing) return existing;
    const session = this.cdp!.call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
      .then(r => r.sessionId).catch(error => { this.sessions.delete(targetId); throw error; });
    this.sessions.set(targetId, session);
    return session;
  }

  private waitPage(targetId: string): Promise<void> {
    if (this.pages.has(targetId)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(targetId);
        reject(new Error('页签未就绪'));
      }, this.deps.pageTimeoutMs ?? 2000);
      this.waiters.set(targetId, { resolve, reject, timer });
    });
  }

  private window(): JsonPipe {
    if (!this.desktop) {
      const proc = this.child(this.deps.python ?? '/usr/bin/python3', ['-I', '-c', windowHelper],
        ['pipe', 'pipe', 'ignore']);
      this.desktop = new JsonPipe(proc.stdin!, proc.stdout!, () => {}, this.failed);
    }
    return this.desktop;
  }

  private async action(a: Action): Promise<Picture | string | void> {
    const cdp = this.cdp!;
    if (a.type === 'release') {
      const ops = this.windowInput.releaseExplicit();
      if (ops.length > 0 && this.desktop) await this.desktop.call('input', ops);
      return;
    }
    if (a.type === 'new') {
      // 页签归属只能隔离操作权限，Cookie 和站点存储还需独立的浏览器上下文。
      const key = a.context;
      let ctx = key ? this.contexts.get(key) : undefined;
      if (key && !ctx) {
        const id = cdp.call<{ browserContextId: string }>('Target.createBrowserContext', { disposeOnDetach: true })
          .then(r => { if (!r.browserContextId) throw new Error('隔离上下文创建失败'); return r.browserContextId; });
        this.contexts.set(key, ctx = { id, pending: 0, tabs: new Set() });
      }
      if (ctx) ctx.pending++;
      try {
        const { targetId } = await cdp.call<Page>('Target.createTarget', { url: 'about:blank', background: true,
          ...(ctx ? { browserContextId: await ctx.id } : {}) });
        await this.waitPage(targetId);
        ctx?.tabs.add(targetId);
        return targetId;
      } finally {
        if (ctx && key) { ctx.pending--; this.dropEmptyContext(key); }
      }
    }
    const { targetId } = a;
    if (!this.pages.has(targetId)) throw new Error('页签已关闭');
    if (a.type === 'close' || a.type === 'activate') {
      await cdp.call(a.type === 'close' ? 'Target.closeTarget' : 'Target.activateTarget', { targetId });
      return;
    }
    if (a.type === 'frame' && a.window) return this.window().call<Picture>('frame');
    if (a.type === 'input' && a.window) {
      const ops = this.windowInput.translate(sanitize(a.input));
      await this.window().call('input', ops);
      return;
    }
    const sid = await this.session(targetId);
    switch (a.type) {
      case 'navigate': {
        let url: URL;
        try {
          url = new URL(a.url);
        } catch {
          throw fault('INVALID_ARGUMENT', '网址无效');
        }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
          throw fault('INVALID_ARGUMENT', '网址无效');
        }
        let result: { errorText?: string };
        try {
          result = await cdp.call<{ errorText?: string }>('Page.navigate', { url: url.href }, sid);
        } catch (error) {
          if (error instanceof PipeTimeoutError) {
            throw fault('EGRESS_BLOCKED', '页面网络不可达', {
              retryable: true, detail: { navigation: true },
            });
          }
          throw error;
        }
        if (result.errorText) {
          if (result.errorText.startsWith('net::ERR_')) {
            throw fault('EGRESS_BLOCKED', '页面网络不可达', {
              retryable: true, detail: { navigation: true },
            });
          }
          throw fault('ENGINE_UNAVAILABLE', '目标站点无法访问', { retryable: true });
        }
        return;
      }
      case 'frame': {
        // 导航切换渲染进程期间 Chrome 偶尔暂时没有可读的表面。
        const capture = async () => {
          let lastError: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const [shot, metrics] = await Promise.all([
                cdp.call<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 70 }, sid),
                cdp.call<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>(
                  'Page.getLayoutMetrics', {}, sid),
              ]);
              if (typeof shot?.data !== 'string' || shot.data.length === 0 ||
                  !Number.isFinite(metrics?.cssVisualViewport?.clientWidth) ||
                  !Number.isFinite(metrics?.cssVisualViewport?.clientHeight) ||
                  metrics.cssVisualViewport.clientWidth <= 0 || metrics.cssVisualViewport.clientHeight <= 0) {
                throw new Error('画面为空');
              }
              return [shot, metrics] as const;
            } catch (error) {
              lastError = error;
              if (attempt < 2) {
                const sleep = this.deps.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
                await sleep(150);
              }
            }
          }
          throw lastError instanceof Error ? lastError : new Error('画面为空');
        };
        const [shot, metrics] = await capture();
        const { clientWidth, clientHeight } = metrics.cssVisualViewport;
        return { data: shot.data, metadata: { deviceWidth: clientWidth, deviceHeight: clientHeight } };
      }
      case 'input': {
        const input = sanitize(a.input);
        if (input.type === 'input_text') {
          await cdp.call('Input.insertText', { text: input.text }, sid);
        } else if (input.type === 'input_keyboard') {
          await cdp.call('Input.dispatchKeyEvent', { ...input, type: input.eventType }, sid);
        } else {
          if ((input.eventType === 'mousePressed' || input.eventType === 'mouseReleased') &&
              input.button === 'none') {
            throw fault('INVALID_ARGUMENT', '按下或松开鼠标事件必须指定按键');
          }
          const buttons = { left: 1, right: 2, middle: 4, none: 0 }[input.button];
          const held = input.eventType === 'mousePressed' || input.eventType === 'mouseMoved' && buttons;
          await cdp.call('Input.dispatchMouseEvent', { ...input, type: input.eventType,
            ...(held ? { buttons, force: 0.5 } : {}) }, sid);
        }
        return;
      }
      default: throw new Error('不支持的操作');
    }
  }

  close(): Promise<void> {
    // 先结束 Chrome 以便刷入登录态，再关 Xvfb。沙箱由宿主兜底清空整个进程树。
    return this.stopping ??= Promise.resolve().then(async () => {
      for (const waiter of this.waiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('浏览器通道已关闭'));
      }
      this.waiters.clear();
      for (const child of [...this.children].reverse()) await terminate(child);
      this.cdp?.close();
      this.desktop?.close();
      this.sessions.clear();
      this.pages.clear();
      this.contexts.clear();
    });
  }
}
