// 真实有界面 Chrome 进程管理（无显示器主机退回 --headless=new）。
// 负责启动、重启接管、Windows 透明后台/前台切换、保活窗口、关闭前清理辅助窗口与状态持久化。
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { BrowserDisplay } from '@cosyee/shared';
import { isBackgroundTarget } from './cdpTab.js';
import { CdpConn } from './cdpConn.js';
import { CHROME_DISABLE_FEATURES, CHROME_HEADED_DISABLE_FEATURES, CHROME_SCREEN_INFO, resolveBrowserLang } from './skill.js';
import type { WinHelperEvent, WindowHelperLike } from './winHelper.js';
import { attachCdpOverrides, cdpOverrides, chromeProxyArgs, chromeProxySig } from '../proxy/chrome.js';
import { proxyPending, waitProxyReady, onProxyRuntimeChange, proxyActive, setChromeRestartProbe } from '../proxy/runtime.js';

const START_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
const DEFAULT_BOUNDS: ChromeBounds = { left: 100, top: 80, width: 1280, height: 860 };
/** Windows 启动时临时停靠在屏幕外的坐标（DIP），助手透明化后再移回工作区 */
const OFFSCREEN_PARK_LEFT = -4400;
const OFFSCREEN_PARK_TOP = 100;
const OFFSCREEN_PARK_TOLERANCE = 300;

export interface ChromeBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TargetWindowInfo {
  targetId: string;
  windowId: number;
  hwnd: number;
  isMain: boolean;
  isKeepalive: boolean;
}

export interface FrontWindowInfo {
  targetId: string | null;
  windowId: number | null;
  hwnd: number;
  isMain: boolean;
}

export interface RevealedClosedInfo {
  hwnd: number;
  windowId: number | null;
  targetId: string | null;
}

export interface ChromeStateFile {
  port: number;
  wsUrl: string;
  pid: number | null;
  bounds?: ChromeBounds;
  tabs?: string[];
  keepaliveTargetId?: string | null;
  startupTargetId?: string;
  restoreStartupTab?: boolean;
  /** 启动时的代理参数签名（见 proxy/chrome.ts chromeProxySig） */
  proxySig?: string;
}

export interface ChromeEnsureResult {
  port: number;
  wsUrl: string;
  pid: number | null;
}

export interface ChromeProcessDeps {
  findChrome?: () => string | null;
  freePort?: () => Promise<number>;
  spawn?: typeof spawn;
  fetch?: typeof fetch;
  connectCdp?: (wsUrl: string) => Promise<CdpConn>;
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => Promise<void>;
  readChromeVersion?: (chromePath: string) => string | null;
  cleanupForeignProfile?: () => Promise<boolean>;
}

export interface ChromeProcessOptions {
  profileId: string;
  profileDir: string;
  dataDir: string;
  helper: WindowHelperLike | null;
  headless: boolean;
  deps?: ChromeProcessDeps;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 本主机是否只能无界面运行（Windows / macOS 有桌面，Linux 看 DISPLAY / WAYLAND_DISPLAY） */
export function isHeadlessHost(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.COSYEE_BROWSER_HEADLESS === '1') return true;
  if (platform === 'win32' || platform === 'darwin') return false;
  return !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** 本机的 Google Chrome；找不到返回 null */
export function findChrome(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync,
): string | null {
  const list: string[] = [];
  if (platform === 'darwin') {
    const app = 'Google Chrome.app/Contents/MacOS/Google Chrome';
    list.push(path.posix.join('/Applications', app));
    if (env.HOME) list.push(path.posix.join(env.HOME, 'Applications', app));
  } else if (platform === 'win32') {
    for (const k of ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA']) {
      const base = env[k];
      if (base) list.push(path.win32.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return list.find((p) => exists(p)) ?? null;
}

/** 本机一个空闲端口 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      srv.close(() => (a && typeof a === 'object' ? resolve(a.port) : reject(new Error('没有空闲端口'))));
    });
  });
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function isStartupUrl(url: string): boolean {
  return url === 'about:blank' || url === 'chrome://newtab/' || url === 'chrome://new-tab-page/';
}

/** 可恢复的标签页地址：只要 http(s)，跳过「登录 Chrome」同步页和 Google 拒绝页 */
export function restorableUrl(url: string): boolean {
  if (!/^https?:/i.test(url)) return false;
  if (!/^https:\/\/accounts\.google\.com\//i.test(url)) return true;
  const u = decodeURIComponentSafe(url);
  return !/signin\/chrome\/|\/signin\/rejected|flowName=GlifDesktopChrome/i.test(u);
}

/** 按当前 Chrome 版本生成无界面模式用的 UA（不再读 ua.txt） */
export function buildHeadlessUa(version: string | null, platform: NodeJS.Platform = process.platform): string {
  const ver = version && /^\d+(?:\.\d+){1,3}$/.test(version) ? version : '136.0.0.0';
  const osPart =
    platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
}

/** 读取 Chrome 版本号（无界面模式每次启动生成 UA 用） */
export function readChromeVersion(chromePath: string): string | null {
  try {
    const out = execFileSync(chromePath, ['--version'], { encoding: 'utf8', timeout: 3_000, windowsHide: true });
    const m = /(\d+\.\d+\.\d+\.\d+)/.exec(out);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

// 所有 ChromeProcess 实例（弱引用），供代理状态判断「运行中的浏览器需要重启」
const liveChromes = new Set<WeakRef<ChromeProcess>>();
setChromeRestartProbe(() => {
  for (const ref of liveChromes) {
    const c = ref.deref();
    if (!c) liveChromes.delete(ref);
    else if (c.proxyArgsStale()) return true;
  }
  return false;
});

/** 代理生效时关闭 Secure DNS（Local State 的 dns_over_https.mode=off）；仅在 Chrome 未运行时调用 */
export function disableSecureDns(profileDir: string): boolean {
  const file = path.join(profileDir, 'Local State');
  let data: Record<string, unknown> = {};
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      data = parsed as Record<string, unknown>;
    } else {
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    }
    const cur = data.dns_over_https;
    const doh = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...(cur as Record<string, unknown>) } : {};
    if (doh.mode === 'off') return true;
    doh.mode = 'off';
    data.dns_over_https = doh;
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    console.warn('[browser] 写入 Local State（关闭 Secure DNS）失败:', file, e);
    return false;
  }
}

/** 构造 Chrome 启动参数 */
export function chromeLaunchArgs(opts: {
  profileDir: string;
  port: number;
  headless: boolean;
  lang?: string;
  acceptLang?: string;
  headlessUa?: string | null;
  bounds?: ChromeBounds | null;
  platform?: NodeJS.Platform;
  restoreSession?: boolean;
  /** 代理与防泄露参数（proxy/chrome.ts chromeProxyArgs） */
  proxyArgs?: string[];
}): string[] {
  const { lang, acceptLang } = opts.lang && opts.acceptLang
    ? { lang: opts.lang, acceptLang: opts.acceptLang }
    : resolveBrowserLang();
  const platform = opts.platform ?? process.platform;
  const args = [
    `--user-data-dir=${opts.profileDir}`,
    `--remote-debugging-port=${opts.port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
    '--password-store=basic',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--deny-permission-prompts',
    '--hide-crash-restore-bubble',
    '--mute-audio',
    `--lang=${lang}`,
    `--accept-lang=${acceptLang}`,
  ];
  if (opts.restoreSession !== false) args.push('--restore-last-session');
  if (opts.proxyArgs?.length) args.push(...opts.proxyArgs);

  if (opts.headless) {
    args.push(
      '--headless=new',
      CHROME_DISABLE_FEATURES,
      '--disable-blink-features=AutomationControlled',
      CHROME_SCREEN_INFO,
    );
    if (opts.headlessUa) args.push(`--user-agent=${opts.headlessUa}`);
  } else {
    args.push(CHROME_HEADED_DISABLE_FEATURES);
    const w = opts.bounds?.width ?? DEFAULT_BOUNDS.width;
    const h = opts.bounds?.height ?? DEFAULT_BOUNDS.height;
    if (platform === 'win32') {
      // Windows 先在屏幕外启动，助手设好透明后再移入主屏工作区
      args.push(`--window-position=${OFFSCREEN_PARK_LEFT},${OFFSCREEN_PARK_TOP}`, `--window-size=${w},${h}`);
    } else {
      args.push(`--window-size=${w},${h}`);
    }
  }
  return args;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 等 profile 释放（macOS / Linux 上 SingletonLock 为悬空软链接） */
export async function waitUnlocked(profileDir: string, sleep: (ms: number) => Promise<void> = defaultSleep, timeoutMs = 5_000): Promise<void> {
  const lock = path.join(profileDir, 'SingletonLock');
  const until = Date.now() + timeoutMs;
  for (;;) {
    let target: string;
    try {
      target = fs.readlinkSync(lock);
    } catch {
      return;
    }
    if (!pidAlive(Number(target.split('-').pop()))) return;
    if (Date.now() >= until) throw new Error('这个身份的浏览器没能关掉（profile 还被占用）');
    await sleep(200);
  }
}

/**
 * 仅在 Chrome 未运行时调用：确保 <profileDir>/Default/Preferences 的
 * session.restore_on_startup = 1，配合 --restore-last-session 跨重启保留会话 Cookie。
 * 文件不存在则创建；JSON 解析失败时放弃不覆盖并记日志。
 */
export function ensureRestoreOnStartup(profileDir: string): boolean {
  const defaultDir = path.join(profileDir, 'Default');
  const prefPath = path.join(defaultDir, 'Preferences');
  let data: Record<string, unknown> = {};
  if (fs.existsSync(prefPath)) {
    let raw: string;
    try {
      raw = fs.readFileSync(prefPath, 'utf8');
    } catch (e) {
      console.warn('[browser] 读取 Preferences 失败，跳过写入 restore_on_startup:', prefPath, e);
      return false;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.warn('[browser] Preferences 顶层不是 JSON 对象，跳过写入 restore_on_startup:', prefPath);
        return false;
      }
      data = parsed as Record<string, unknown>;
    } catch (e) {
      console.warn('[browser] Preferences JSON 解析失败，跳过写入 restore_on_startup:', prefPath, e);
      return false;
    }
  } else {
    try {
      fs.mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
    } catch (e) {
      console.warn('[browser] 创建 Default 目录失败，跳过写入 restore_on_startup:', defaultDir, e);
      return false;
    }
  }

  const existingSession = data.session;
  const sessionObj: Record<string, unknown> =
    existingSession && typeof existingSession === 'object' && !Array.isArray(existingSession)
      ? { ...(existingSession as Record<string, unknown>) }
      : {};
  sessionObj.restore_on_startup = 1;
  data.session = sessionObj;

  const tmp = `${prefPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, prefPath);
    return true;
  } catch (e) {
    console.warn('[browser] 写入 Preferences 失败:', prefPath, e);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  }
}

/** 等 Chrome 调试端口就绪，返回 browser 级 WebSocket 地址 */
export async function waitReady(
  port: number,
  isExited: () => boolean,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = defaultSleep,
  timeoutMs = START_TIMEOUT_MS,
): Promise<string> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (isExited()) throw new Error('Chrome 启动后马上退出了（这个身份的浏览器可能还开着）');
    try {
      const r = await fetchFn(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) });
      if (r.ok) {
        const j = (await r.json()) as { webSocketDebuggerUrl?: unknown };
        const ws = typeof j.webSocketDebuggerUrl === 'string' ? j.webSocketDebuggerUrl : '';
        if (/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\//.test(ws)) return ws;
      }
    } catch { /* 还没起来 */ }
    await sleep(200);
  }
  throw new Error('Chrome 启动超时');
}

export class ChromeProcess {
  private proc: ChildProcess | null = null;
  private pid: number | null = null;
  private port = 0;
  private wsUrl: string | null = null;
  private conn: CdpConn | null = null;
  private _keepaliveTargetId: string | null = null;
  private _keepaliveWindowId: number | null = null;
  private startupTargetId: string | null = null;
  private restoreStartupTab = false;
  /** 运行中 Chrome 的代理参数签名；未运行为 null */
  private proxySig: string | null = null;
  private cdpOverridesOff: (() => void) | null = null;
  private _mainWindowId: number | null = null;
  private _mainHwnd = 0;
  private _mainWindowClosed = false;
  private _frontWindow: FrontWindowInfo | null = null;
  private windowIdToHwnd = new Map<number, number>();
  private hwndToWindowId = new Map<number, number>();
  private windowProbeQueue: Promise<unknown> = Promise.resolve();
  private recoveringMain = false;
  private _display: BrowserDisplay;
  private _running = false;
  private exited = true;
  private ensuring: Promise<ChromeEnsureResult> | null = null;
  private closing: Promise<void> | null = null;
  private tabSnapshot: string[] = [];
  private savedBounds: ChromeBounds = { ...DEFAULT_BOUNDS };
  private followingWindowId: number | null = null;
  private preFollowBounds = new Map<number, ChromeBounds>();
  private exitListeners = new Set<() => void>();
  private displayListeners = new Set<(d: BrowserDisplay) => void>();
  private revealedClosedListeners = new Set<(info: RevealedClosedInfo) => void>();
  private helperUnsub: (() => void) | null = null;
  private stoleFocusCount = 0;

  constructor(private readonly opts: ChromeProcessOptions) {
    liveChromes.add(new WeakRef(this));
    this._display = opts.headless ? 'headless' : 'closed';
    const saved = this.readState();
    if (saved?.bounds) this.savedBounds = saved.bounds;
    if (Array.isArray(saved?.tabs)) this.tabSnapshot = saved.tabs.filter(restorableUrl);
    if (opts.helper) {
      this.helperUnsub = opts.helper.onEvent((ev) => this.onHelperEvent(ev));
    }
  }

  private platform(): NodeJS.Platform {
    return this.opts.deps?.platform ?? process.platform;
  }

  private sleep(ms: number): Promise<void> {
    return (this.opts.deps?.sleep ?? defaultSleep)(ms);
  }

  private fetchFn(): typeof fetch {
    return this.opts.deps?.fetch ?? fetch;
  }

  private stateFile(): string {
    return path.join(this.opts.dataDir, 'chrome', `${this.opts.profileId}.json`);
  }

  private readState(): ChromeStateFile | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')) as Partial<ChromeStateFile>;
      if (!raw || typeof raw !== 'object') return null;
      return {
        port: typeof raw.port === 'number' ? raw.port : 0,
        wsUrl: typeof raw.wsUrl === 'string' ? raw.wsUrl : '',
        pid: typeof raw.pid === 'number' && raw.pid > 0 ? raw.pid : null,
        ...(raw.bounds && typeof raw.bounds.width === 'number' ? { bounds: raw.bounds } : {}),
        ...(Array.isArray(raw.tabs) ? { tabs: raw.tabs.filter((x): x is string => typeof x === 'string') } : {}),
        ...(typeof raw.keepaliveTargetId === 'string' ? { keepaliveTargetId: raw.keepaliveTargetId } : {}),
        ...(typeof raw.startupTargetId === 'string' ? { startupTargetId: raw.startupTargetId } : {}),
        restoreStartupTab: raw.restoreStartupTab === true,
        ...(typeof raw.proxySig === 'string' ? { proxySig: raw.proxySig } : {}),
      };
    } catch {
      return null;
    }
  }

  private writeState(): void {
    const file = this.stateFile();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const data: ChromeStateFile = {
        port: this.port,
        wsUrl: this.wsUrl ?? '',
        pid: this.pid,
        bounds: this.savedBounds,
        tabs: this.tabSnapshot,
        keepaliveTargetId: this._keepaliveTargetId,
        ...(this.startupTargetId ? { startupTargetId: this.startupTargetId } : {}),
        restoreStartupTab: this.restoreStartupTab,
        ...(this.proxySig !== null ? { proxySig: this.proxySig } : {}),
      };
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* 写盘失败不影响运行 */ }
  }

  private setDisplay(d: BrowserDisplay): void {
    if (this._display === d) return;
    this._display = d;
    for (const cb of [...this.displayListeners]) {
      try {
        cb(d);
      } catch { /* ignore */ }
    }
  }

  running(): boolean {
    return this._running && this.conn !== null && this.conn.isOpen();
  }

  display(): BrowserDisplay {
    if (!this._running) return 'closed';
    return this.opts.headless ? 'headless' : this._display;
  }

  keepaliveTargetId(): string | null {
    return this._keepaliveTargetId;
  }

  mainWindowId(): number | null {
    return this._mainWindowId;
  }

  isFollowing(): boolean {
    return this.followingWindowId !== null;
  }

  /** 当前显露在前台的窗口/页签信息（后台或已关闭时为 null） */
  frontTargetWindow(): FrontWindowInfo | null {
    if (this._display !== 'front' || !this._frontWindow) return null;
    return { ...this._frontWindow };
  }

  private cacheWindowHwnd(windowId: number, hwnd: number): void {
    if (!Number.isFinite(windowId) || !Number.isFinite(hwnd) || hwnd <= 0) return;
    const prevHwnd = this.windowIdToHwnd.get(windowId);
    if (prevHwnd !== undefined && prevHwnd !== hwnd) this.hwndToWindowId.delete(prevHwnd);
    const prevWin = this.hwndToWindowId.get(hwnd);
    if (prevWin !== undefined && prevWin !== windowId) this.windowIdToHwnd.delete(prevWin);
    this.windowIdToHwnd.set(windowId, hwnd);
    this.hwndToWindowId.set(hwnd, windowId);
  }

  private invalidateWindowId(windowId: number): void {
    const hwnd = this.windowIdToHwnd.get(windowId);
    this.windowIdToHwnd.delete(windowId);
    if (hwnd !== undefined && this.hwndToWindowId.get(hwnd) === windowId) {
      this.hwndToWindowId.delete(hwnd);
    }
  }

  private invalidateHwnd(hwnd: number): void {
    const windowId = this.hwndToWindowId.get(hwnd);
    this.hwndToWindowId.delete(hwnd);
    if (windowId !== undefined && this.windowIdToHwnd.get(windowId) === hwnd) {
      this.windowIdToHwnd.delete(windowId);
    }
  }

  private clearWindowCache(): void {
    this.windowIdToHwnd.clear();
    this.hwndToWindowId.clear();
  }

  cdp(): CdpConn | null {
    return this.conn && this.conn.isOpen() ? this.conn : null;
  }

  wsEndpoint(): string | null {
    return this.running() ? this.wsUrl : null;
  }

  processPid(): number | null {
    return this.pid;
  }

  snapshotTabs(urls: string[]): void {
    const next = urls.filter(restorableUrl);
    if (next.length > 0) {
      this.tabSnapshot = next;
      this.writeState();
    }
  }

  onExit(cb: () => void): () => void {
    this.exitListeners.add(cb);
    return () => this.exitListeners.delete(cb);
  }

  onDisplayChange(cb: (d: BrowserDisplay) => void): () => void {
    this.displayListeners.add(cb);
    return () => this.displayListeners.delete(cb);
  }

  onRevealedClosed(cb: (info: RevealedClosedInfo) => void): () => void {
    this.revealedClosedListeners.add(cb);
    return () => this.revealedClosedListeners.delete(cb);
  }

  private onHelperEvent(ev: WinHelperEvent): void {
    if (this.pid && ev.pid !== this.pid) return;
    if (ev.event === 'minimized') {
      this._frontWindow = null;
      this.setDisplay('hidden');
    } else if (ev.event === 'mainClosed') {
      const closedMainWinId = this._mainWindowId;
      this.invalidateHwnd(ev.hwnd);
      if (closedMainWinId !== null) {
        this.invalidateWindowId(closedMainWinId);
        this.preFollowBounds.delete(closedMainWinId);
      }
      const wasFrontMain =
        this._display === 'front' &&
        (this._frontWindow === null || this._frontWindow.isMain || this._frontWindow.hwnd === ev.hwnd);
      const otherFrontActive = this._display === 'front' && !wasFrontMain;
      this._mainWindowId = null;
      this._mainHwnd = 0;
      this._mainWindowClosed = true;
      if (wasFrontMain) {
        this._frontWindow = null;
      }
      if (this.followingWindowId === closedMainWinId) {
        this.followingWindowId = null;
      }
      if (!otherFrontActive) {
        this.setDisplay('closed');
      }
    } else if (ev.event === 'revealedClosed') {
      const prevFront = this._frontWindow;
      const mappedWinId = this.hwndToWindowId.get(ev.hwnd) ?? (prevFront?.hwnd === ev.hwnd ? prevFront.windowId : null);
      const targetId = prevFront?.hwnd === ev.hwnd ? prevFront.targetId : null;
      this.invalidateHwnd(ev.hwnd);
      if (mappedWinId !== null) {
        this.preFollowBounds.delete(mappedWinId);
        if (this.followingWindowId === mappedWinId) this.followingWindowId = null;
      }
      if (this._frontWindow?.hwnd === ev.hwnd) {
        this._frontWindow = null;
        if (this._display === 'front') this.setDisplay('hidden');
      }
      const info: RevealedClosedInfo = { hwnd: ev.hwnd, windowId: mappedWinId, targetId };
      for (const cb of [...this.revealedClosedListeners]) {
        try {
          cb(info);
        } catch { /* ignore */ }
      }
    } else if (ev.event === 'stoleFocus') {
      this.stoleFocusCount++;
      if (!ev.restored) {
        console.warn(`[browser] Chrome 窗口抢占焦点且未能归还 (profile=${this.opts.profileId}, hwnd=${ev.hwnd}, count=${this.stoleFocusCount})`);
      }
    }
  }

  /** 确保 Chrome 在运行（并发调用合并） */
  ensure(): Promise<ChromeEnsureResult> {
    if (this.running() && this.wsUrl && this.port) {
      return Promise.resolve({ port: this.port, wsUrl: this.wsUrl, pid: this.pid });
    }
    if (this.ensuring) return this.ensuring;
    this.ensuring = this.doEnsure().finally(() => {
      this.ensuring = null;
    });
    return this.ensuring;
  }

  private async doEnsure(): Promise<ChromeEnsureResult> {
    if (this.closing) await this.closing.catch(() => {});
    // 1. 尝试接管服务重启前留下的同身份 Chrome
    const adopted = await this.tryAdopt();
    if (adopted) return adopted;

    // 2. 启动新 Chrome
    const chromeBin = (this.opts.deps?.findChrome ?? (() => findChrome(this.platform())))();
    if (!chromeBin) throw new Error('没有找到 Google Chrome：请在本机安装 Chrome');

    const freshProfile = !fs.existsSync(path.join(this.opts.profileDir, 'Default', 'Preferences'));
    const expectStartupTab = freshProfile || this.readState()?.restoreStartupTab === true;
    fs.mkdirSync(this.opts.profileDir, { recursive: true, mode: 0o700 });
    await this.opts.deps?.cleanupForeignProfile?.().catch(() => false);
    await waitUnlocked(this.opts.profileDir, (ms) => this.sleep(ms));
    ensureRestoreOnStartup(this.opts.profileDir);
    if (proxyPending()) await waitProxyReady();
    const proxyArgs = chromeProxyArgs();
    if (proxyArgs.length) disableSecureDns(this.opts.profileDir);
    const ov = cdpOverrides();

    const port = await (this.opts.deps?.freePort ?? freePort)();
    let headlessUa: string | null = null;
    if (this.opts.headless) {
      const ver = (this.opts.deps?.readChromeVersion ?? readChromeVersion)(chromeBin);
      headlessUa = buildHeadlessUa(ver, this.platform());
    }

    const args = chromeLaunchArgs({
      profileDir: this.opts.profileDir,
      port,
      headless: this.opts.headless,
      headlessUa,
      bounds: this.savedBounds,
      platform: this.platform(),
      proxyArgs,
      ...(ov?.acceptLanguage && ov.locale ? { lang: ov.locale, acceptLang: ov.acceptLanguage } : {}),
    });
    this.proxySig = proxyArgs.join('\n');

    const spawnFn = this.opts.deps?.spawn ?? spawn;
    this.exited = false;
    const proc = spawnFn(chromeBin, args, {
      stdio: 'ignore',
      windowsHide: this.opts.headless,
    });
    this.proc = proc;
    this.pid = proc.pid ?? null;

    proc.once('exit', () => {
      this.exited = true;
      if (this.proc === proc) this.handleExit();
    });
    proc.once('error', () => {
      this.exited = true;
      if (this.proc === proc) this.handleExit();
    });

    let wsUrl: string;
    try {
      wsUrl = await waitReady(port, () => this.exited, this.fetchFn(), (ms) => this.sleep(ms));
    } catch (e) {
      this.killProcess();
      throw e;
    }

    const connect = this.opts.deps?.connectCdp ?? ((u: string) => CdpConn.connect(u));
    let conn: CdpConn;
    try {
      conn = await connect(wsUrl);
    } catch (e) {
      this.killProcess();
      throw e;
    }

    this.port = port;
    this.wsUrl = wsUrl;
    this.conn = conn;
    this._running = true;
    conn.onClose(() => {
      if (this.conn === conn) this.handleExit();
    });

    this.attachProxyOverrides(conn);
    try {
      await this.setupAfterConnect(conn, expectStartupTab);
    } catch (e) {
      console.warn(`[browser] Chrome 启动后窗口初始化异常 (profile=${this.opts.profileId}):`, e);
    }

    this.writeState();
    return { port: this.port, wsUrl: this.wsUrl, pid: this.pid };
  }

  /** 运行中的 Chrome 代理参数与当前设置不一致（需要重启生效） */
  proxyArgsStale(): boolean {
    return this.proxySig !== null && this.proxySig !== chromeProxySig();
  }

  /** 代理生效时在自己的 CDP 连接上下发时区/语言覆盖 */
  private attachProxyOverrides(conn: CdpConn): void {
    this.cdpOverridesOff?.();
    this.cdpOverridesOff = null;
    if (!proxyActive()) return;
    try {
      this.cdpOverridesOff = attachCdpOverrides(conn, (fn) => onProxyRuntimeChange(() => fn()));
    } catch (e) {
      console.warn('[browser] 下发代理时区/语言覆盖失败:', e);
    }
  }

  private async tryAdopt(): Promise<ChromeEnsureResult | null> {
    const saved = this.readState();
    if (!saved || !saved.port || !saved.wsUrl) return null;
    try {
      const r = await this.fetchFn()(`http://127.0.0.1:${saved.port}/json/version`, { signal: AbortSignal.timeout(1_500) });
      if (!r.ok) return null;
      const j = (await r.json()) as { webSocketDebuggerUrl?: unknown };
      const liveWs = typeof j.webSocketDebuggerUrl === 'string' ? j.webSocketDebuggerUrl : '';
      if (!liveWs || liveWs !== saved.wsUrl) return null;

      const connect = this.opts.deps?.connectCdp ?? ((u: string) => CdpConn.connect(u));
      const conn = await connect(liveWs);
      this.port = saved.port;
      this.wsUrl = liveWs;
      this.pid = saved.pid;
      this.conn = conn;
      this._running = true;
      this.exited = false;
      this._keepaliveTargetId = saved.keepaliveTargetId ?? null;
      this.startupTargetId = saved.startupTargetId ?? null;
      this.proxySig = saved.proxySig ?? '';
      this.attachProxyOverrides(conn);
      conn.onClose(() => {
        if (this.conn === conn) this.handleExit();
      });

      await this.setupAdopted(conn);
      this.writeState();
      return { port: this.port, wsUrl: this.wsUrl, pid: this.pid };
    } catch {
      return null;
    }
  }

  private async setupAdopted(conn: CdpConn): Promise<void> {
    const targets = await this.getPageTargets(conn);
    if (this._keepaliveTargetId && !targets.some((t) => t.targetId === this._keepaliveTargetId)) {
      this._keepaliveTargetId = null;
    }
    if (this.opts.headless) {
      this.setDisplay('headless');
      return;
    }
    if (this.opts.helper && this.pid && pidAlive(this.pid)) {
      const m = await this.opts.helper.manage(this.pid).catch(() => null);
      if (m) {
        this._mainHwnd = m.mainHwnd;
        this._mainWindowClosed = !m.mainHwnd;
      }
      if (!this._keepaliveTargetId) await this.createKeepalive(conn);
      const st = await this.opts.helper.state(this.pid).catch(() => null);
      this.setDisplay(st?.mode === 'foreground' ? 'front' : st && st.mainHwnd ? 'hidden' : 'closed');
    } else {
      this.setDisplay('normal');
    }
    const mainPage = targets.find((t) => t.targetId !== this._keepaliveTargetId);
    if (mainPage) {
      const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId: mainPage.targetId }).catch(() => null);
      if (typeof w?.windowId === 'number') {
        this._mainWindowId = w.windowId;
        if (this._mainHwnd > 0) this.cacheWindowHwnd(this._mainWindowId, this._mainHwnd);
      }
    }
    if (this._keepaliveTargetId) {
      const kw = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId: this._keepaliveTargetId }).catch(() => null);
      if (typeof kw?.windowId === 'number') this._keepaliveWindowId = kw.windowId;
    }
  }

  private async setupAfterConnect(conn: CdpConn, expectStartupTab: boolean): Promise<void> {
    const pages = await this.getPageTargets(conn);
    const firstPage = pages[0];
    this.restoreStartupTab = false;
    this.startupTargetId = expectStartupTab && pages.length === 1 && firstPage && isStartupUrl(firstPage.url)
      ? firstPage.targetId
      : null;
    if (this.opts.headless) {
      this.setDisplay('headless');
      return;
    }
    if (firstPage) {
      const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId: firstPage.targetId }).catch(() => null);
      if (typeof w?.windowId === 'number') this._mainWindowId = w.windowId;
    }

    if (!this.opts.helper || !this.pid) {
      this.setDisplay('normal');
      return;
    }

    // Windows 透明后台初始化：先托管隐藏，建保活窗并排除，再把主窗移回工作区
    const managed = await this.opts.helper.manage(this.pid);
    this._mainHwnd = managed.mainHwnd;
    this._mainWindowClosed = false;
    if (this._mainWindowId !== null && this._mainHwnd > 0) {
      this.cacheWindowHwnd(this._mainWindowId, this._mainHwnd);
    }
    await this.createKeepalive(conn);

    if (this._mainWindowId !== null) {
      await conn.send('Browser.setWindowBounds', {
        windowId: this._mainWindowId,
        bounds: {
          left: this.savedBounds.left,
          top: this.savedBounds.top,
          width: this.savedBounds.width,
          height: this.savedBounds.height,
          windowState: 'normal',
        },
      }).catch(() => {});
    }
    this.setDisplay('hidden');
  }

  private async createKeepalive(conn: CdpConn): Promise<void> {
    if (!this.opts.helper || !this.pid) return;
    const beforeState = await this.opts.helper.state(this.pid).catch(() => null);
    const beforeHwnds = new Set((beforeState?.windows ?? []).map((w) => w.hwnd));

    const created = await conn.send<{ targetId?: string }>('Target.createTarget', {
      url: 'about:blank',
      newWindow: true,
      background: true,
    });
    if (typeof created.targetId !== 'string' || !created.targetId) return;
    this._keepaliveTargetId = created.targetId;
    const kw = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId: created.targetId }).catch(() => null);
    if (typeof kw?.windowId === 'number') this._keepaliveWindowId = kw.windowId;

    // 轮询找到新出现的保活窗 HWND 并 exclude
    for (let i = 0; i < 10; i++) {
      const afterState = await this.opts.helper.state(this.pid).catch(() => null);
      const added = (afterState?.windows ?? []).find(
        (w) => !beforeHwnds.has(w.hwnd) && w.className === 'Chrome_WidgetWin_1' && w.hwnd !== this._mainHwnd,
      );
      if (added) {
        await this.opts.helper.exclude(added.hwnd, this.pid).catch(() => {});
        if (this._keepaliveWindowId !== null) this.cacheWindowHwnd(this._keepaliveWindowId, added.hwnd);
        break;
      }
      await this.sleep(50);
    }
  }

  /** 仅排除代理专用窗口；同一窗口有用户页时保留用户窗口。 */
  async excludeExtraWindows(agentTargetIds: string[], userTargetIds: string[]): Promise<number[]> {
    const { helper } = this.opts;
    const pid = this.pid;
    const conn = this.cdp();
    if (!helper || !pid || !conn) return [];
    const userWindows = new Map<number, string>();
    const resolved = await Promise.all(userTargetIds.map(async (id) => {
      const windowId = await this.resolveWindowIdForTarget(conn, id);
      if (windowId !== null) userWindows.set(windowId, id);
      return windowId;
    }));
    // 用户页可能还在创建，无法确定归属窗口时跳过本轮整窗隐藏。
    const canExclude = !resolved.includes(null);
    const st = await helper.state(pid).catch(() => null);
    if (!st) return [];
    const windowState = new Map(st.windows.map((w) => [w.hwnd, w]));
    const agentWindows = new Set<number>();
    const excluded: number[] = [];
    for (const id of agentTargetIds) {
      if (!canExclude) break;
      const info = await this.windowOf(id).catch(() => null);
      if (!info || info.isMain || info.isKeepalive || userWindows.has(info.windowId)) continue;
      agentWindows.add(info.hwnd);
      if (windowState.get(info.hwnd)?.excluded || excluded.includes(info.hwnd)) continue;
      if (this.cdp() !== conn) return excluded;
      const result = await helper.exclude(info.hwnd, pid).catch(() => null);
      if (result) excluded.push(info.hwnd);
    }
    for (const [windowId, id] of userWindows) {
      if (this.cdp() !== conn) return excluded;
      if (windowId === this._mainWindowId || windowId === this._keepaliveWindowId) continue;
      const hwnd = this.windowIdToHwnd.get(windowId);
      const wasExcluded = hwnd !== undefined && windowState.get(hwnd)?.excluded;
      const moved = await this.ensureOnScreenBeforeFront(conn, windowId);
      if (!wasExcluded && !moved) continue;
      const info = await this.windowOf(id).catch(() => null);
      if (this.cdp() === conn && info && !agentWindows.has(info.hwnd)) {
        await helper.include?.(info.hwnd, pid).catch(() => {});
      }
    }
    return excluded;
  }

  /** 只有已确认是 Chrome 启动占位的页签才会被关闭。 */
  async removeStartupTab(canRemove: (targetId: string) => boolean): Promise<void> {
    const conn = this.cdp();
    const targetId = this.startupTargetId;
    if (!conn || !targetId) return;
    const pages = await this.getPageTargets(conn);
    if (this.cdp() !== conn) return;
    if (canRemove(targetId) && pages.some((t) => t.targetId === targetId && isStartupUrl(t.url))) {
      await conn.send('Target.closeTarget', { targetId }).catch(() => {});
    }
    this.startupTargetId = null;
    this.writeState();
  }

  private async getPageTargets(conn: CdpConn): Promise<Array<{ targetId: string; url: string; title: string }>> {
    const r = await conn.send<{ targetInfos?: Array<{ targetId?: string; type?: string; url?: string; title?: string }> }>('Target.getTargets').catch(() => ({ targetInfos: [] }));
    const list = Array.isArray(r.targetInfos) ? r.targetInfos : [];
    return list
      .filter((t) => t && t.type === 'page' && typeof t.targetId === 'string' && !isBackgroundTarget(t.targetId, this.wsUrl ?? undefined))
      .map((t) => ({ targetId: t.targetId!, url: String(t.url ?? ''), title: String(t.title ?? '') }));
  }

  private async manageMainWindow(): Promise<void> {
    if (!this.opts.helper || !this.pid) return;
    for (let i = 0; i < 6; i++) {
      const m = await this.opts.helper.manage(this.pid).catch(() => null);
      if (m) {
        this._mainHwnd = m.mainHwnd;
        if (m.mainHwnd) {
          if (this._mainWindowId !== null) this.cacheWindowHwnd(this._mainWindowId, m.mainHwnd);
          return;
        }
      }
      await this.sleep(50);
    }
  }

  /** 若主窗口被用户点 × 关掉，按指定地址或标签快照重建主窗口并重新交给窗口助手托管 */
  async ensureMainWindow(initialUrl?: string): Promise<string | null> {
    await this.ensure();
    const conn = this.cdp();
    if (!conn) return null;
    const pages = (await this.getPageTargets(conn)).filter((p) => p.targetId !== this._keepaliveTargetId);
    if (pages.length > 0 && this._display !== 'closed' && !this._mainWindowClosed) {
      if (this._mainWindowId === null) {
        const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId: pages[0]!.targetId }).catch(() => null);
        if (typeof w?.windowId === 'number') this._mainWindowId = w.windowId;
      }
      return pages[0]!.targetId;
    }

    this.recoveringMain = true;
    try {
      const urls = initialUrl ? [initialUrl] : (this.tabSnapshot.length > 0 ? this.tabSnapshot : ['about:blank']);
      const first = await conn.send<{ targetId?: string }>('Target.createTarget', {
        url: urls[0]!,
        newWindow: true,
        background: this.opts.helper !== null,
      });
      const firstId = typeof first.targetId === 'string' ? first.targetId : null;
      if (!firstId) return null;
      const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId: firstId }).catch(() => null);
      if (typeof w?.windowId === 'number') {
        this._mainWindowId = w.windowId;
        await conn.send('Browser.setWindowBounds', {
          windowId: this._mainWindowId,
          bounds: { ...this.savedBounds, windowState: 'normal' },
        }).catch(() => {});
      }
      if (urls.length > 1) {
        await conn.send('Target.activateTarget', { targetId: firstId }).catch(() => {});
        for (const u of urls.slice(1)) {
          await conn.send('Target.createTarget', { url: u, background: true }).catch(() => {});
        }
      }
      if (this.opts.helper && this.pid) {
        await this.manageMainWindow();
        this._mainWindowClosed = false;
        if (this._display === 'closed') this.setDisplay('hidden');
      } else if (!this.opts.headless) {
        this._mainWindowClosed = false;
        this.setDisplay('normal');
      }
      return firstId;
    } finally {
      this.recoveringMain = false;
    }
  }

  /** 主窗口曾被关掉后，由外部（如 AI 经中转建页）出现新主标签时重新接管窗口并恢复显示状态 */
  async adoptNewMainWindow(targetId: string): Promise<void> {
    if (isBackgroundTarget(targetId, this.wsUrl ?? undefined)) return;
    if (this.recoveringMain || !this.running() || this.opts.headless || (this._display !== 'closed' && !this._mainWindowClosed)) return;
    const conn = this.cdp();
    if (!conn) return;
    this.recoveringMain = true;
    try {
      const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId }).catch(() => null);
      if (typeof w?.windowId !== 'number' || w.windowId === this._keepaliveWindowId || this.cdp() !== conn) return;
      this._mainWindowId = w.windowId;
      if (this.opts.helper && this.pid) {
        await this.manageMainWindow();
        this._mainWindowClosed = false;
        if (this._display === 'closed') this.setDisplay('hidden');
      } else {
        this._mainWindowClosed = false;
        this.setDisplay('normal');
      }
    } finally {
      this.recoveringMain = false;
    }
  }

  private async resolveMainWindowId(conn: CdpConn): Promise<number | null> {
    if (this._mainWindowId !== null) return this._mainWindowId;
    const pages = (await this.getPageTargets(conn)).filter((p) => p.targetId !== this._keepaliveTargetId);
    const first = pages[0];
    if (!first) return null;
    const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId: first.targetId }).catch(() => null);
    if (typeof w?.windowId === 'number') this._mainWindowId = w.windowId;
    return this._mainWindowId;
  }

  private async resolveWindowIdForTarget(conn: CdpConn, targetId?: string): Promise<number | null> {
    if (!targetId) return this.resolveMainWindowId(conn);
    const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId }).catch(() => null);
    return typeof w?.windowId === 'number' ? w.windowId : null;
  }

  private buildTargetWindowInfo(targetId: string, windowId: number, hwnd: number): TargetWindowInfo {
    const isMain =
      (this._mainWindowId !== null && windowId === this._mainWindowId) ||
      (this._mainHwnd > 0 && hwnd === this._mainHwnd);
    const isKeepalive =
      (this._keepaliveTargetId !== null && targetId === this._keepaliveTargetId) ||
      (this._keepaliveWindowId !== null && windowId === this._keepaliveWindowId);
    return { targetId, windowId, hwnd, isMain, isKeepalive };
  }

  /**
   * 定位 targetId 对应的 CDP windowId 与 Windows HWND（串行执行并缓存）。
   * 无界面、无助手或进程未运行时返回 null；Windows 助手存在但无法唯一匹配时抛错并恢复原 bounds。
   */
  windowOf(targetId: string): Promise<TargetWindowInfo | null> {
    const run = this.windowProbeQueue.then(
      () => this.doWindowOf(targetId),
      () => this.doWindowOf(targetId),
    );
    this.windowProbeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async doWindowOf(targetId: string): Promise<TargetWindowInfo | null> {
    if (this.opts.headless || !this.opts.helper || !this.pid || !this.running()) return null;
    const conn = this.cdp();
    if (!conn) return null;

    const w = await conn.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId });
    if (typeof w?.windowId !== 'number') {
      throw new Error(`无法获取页签所在窗口 (targetId=${targetId})`);
    }
    const windowId = w.windowId;

    const st = await this.opts.helper.state(this.pid);
    const liveHwnds = new Set(
      st.windows.filter((win) => win.className === 'Chrome_WidgetWin_1').map((win) => win.hwnd),
    );

    // 1. 优先命中缓存或已知主窗/当前前台窗（并校验 HWND 仍存活）
    const cached = this.windowIdToHwnd.get(windowId);
    if (cached !== undefined) {
      if (liveHwnds.has(cached)) {
        return this.buildTargetWindowInfo(targetId, windowId, cached);
      }
      this.invalidateWindowId(windowId);
    }
    if (this._mainWindowId !== null && windowId === this._mainWindowId && this._mainHwnd > 0 && liveHwnds.has(this._mainHwnd)) {
      this.cacheWindowHwnd(windowId, this._mainHwnd);
      return this.buildTargetWindowInfo(targetId, windowId, this._mainHwnd);
    }
    if (this._frontWindow && this._frontWindow.windowId === windowId && this._frontWindow.hwnd > 0 && liveHwnds.has(this._frontWindow.hwnd)) {
      this.cacheWindowHwnd(windowId, this._frontWindow.hwnd);
      return this.buildTargetWindowInfo(targetId, windowId, this._frontWindow.hwnd);
    }

    // 2. 两次仅移动位置（不改宽高）的探测，兼容任意 DPI 缩放，避免触发页面 resize
    const hwnd = await this.probeWindowHwnd(conn, windowId, st.windows);
    return this.buildTargetWindowInfo(targetId, windowId, hwnd);
  }

  private async probeWindowHwnd(
    conn: CdpConn,
    windowId: number,
    initialWindows: Array<{ hwnd: number; className: string; left: number; top: number }>,
  ): Promise<number> {
    const helper = this.opts.helper!;
    const pid = this.pid!;
    const cur = await conn.send<{
      bounds?: { left?: number; top?: number; width?: number; height?: number; windowState?: string };
    }>('Browser.getWindowBounds', { windowId });
    const prior = cur?.bounds ?? {};
    const baseLeft = typeof prior.left === 'number' ? prior.left : DEFAULT_BOUNDS.left;
    const baseTop = typeof prior.top === 'number' ? prior.top : DEFAULT_BOUNDS.top;
    const priorState = typeof prior.windowState === 'string' ? prior.windowState : undefined;
    const changedState = Boolean(priorState && priorState !== 'normal');

    let moved = false;
    try {
      if (changedState) {
        await conn.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      }
      const beforeList = changedState ? (await helper.state(pid)).windows : initialWindows;
      const beforeMap = new Map(
        beforeList.filter((w) => w.className === 'Chrome_WidgetWin_1').map((w) => [w.hwnd, w]),
      );

      // 第一次移动：向右下 (+37, +29) DIP，不改宽高
      moved = true;
      await conn.send('Browser.setWindowBounds', {
        windowId,
        bounds: { left: baseLeft + 37, top: baseTop + 29 },
      });

      const step1Map = new Map<number, { hwnd: number; left: number; top: number }>();
      for (let i = 0; i < 40; i++) {
        const st1 = await helper.state(pid);
        for (const w of st1.windows) {
          if (w.className !== 'Chrome_WidgetWin_1') continue;
          const prev = beforeMap.get(w.hwnd);
          if (prev && w.left > prev.left && w.top > prev.top) {
            step1Map.set(w.hwnd, { hwnd: w.hwnd, left: w.left, top: w.top });
          }
        }
        if (step1Map.size > 0) break;
        await this.sleep(25);
      }
      if (step1Map.size === 0) {
        this.invalidateWindowId(windowId);
        throw new Error(`未能唯一匹配窗口 HWND (windowId=${windowId}, step=1, matches=0)`);
      }

      // 第二次移动：向左下 (-24, +32) DIP（相对起点 +13, +61），不改宽高
      await conn.send('Browser.setWindowBounds', {
        windowId,
        bounds: { left: baseLeft + 13, top: baseTop + 61 },
      });

      const step2Matched: number[] = [];
      for (let i = 0; i < 40; i++) {
        const st2 = await helper.state(pid);
        step2Matched.length = 0;
        for (const w of st2.windows) {
          if (w.className !== 'Chrome_WidgetWin_1') continue;
          const mid = step1Map.get(w.hwnd);
          if (mid && w.left < mid.left && w.top > mid.top) {
            step2Matched.push(w.hwnd);
          }
        }
        if (step2Matched.length > 0) break;
        await this.sleep(25);
      }

      if (step2Matched.length !== 1) {
        this.invalidateWindowId(windowId);
        throw new Error(`未能唯一匹配窗口 HWND (windowId=${windowId}, step=2, matches=${step2Matched.length})`);
      }
      const matchedHwnd = step2Matched[0]!;
      this.cacheWindowHwnd(windowId, matchedHwnd);
      return matchedHwnd;
    } catch (err) {
      this.invalidateWindowId(windowId);
      throw err;
    } finally {
      if (moved) {
        await conn.send('Browser.setWindowBounds', {
          windowId,
          bounds: { left: baseLeft, top: baseTop },
        }).catch(() => {});
      }
      if (changedState && priorState) {
        await conn.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: priorState },
        }).catch(() => {});
      }
    }
  }

  private async restoreFollowedWindow(conn: CdpConn, winId: number): Promise<void> {
    const restoreBounds =
      winId === this._mainWindowId
        ? this.savedBounds
        : (this.preFollowBounds.get(winId) ?? this.savedBounds);
    this.preFollowBounds.delete(winId);
    const cur = await conn
      .send<{ bounds?: { windowState?: string } }>('Browser.getWindowBounds', { windowId: winId })
      .catch(() => null);
    if (cur?.bounds?.windowState && cur.bounds.windowState !== 'normal') {
      await conn.send('Browser.setWindowBounds', {
        windowId: winId,
        bounds: { windowState: 'normal' },
      }).catch(() => {});
    }
    await conn.send('Browser.setWindowBounds', {
      windowId: winId,
      bounds: { ...restoreBounds, windowState: 'normal' },
    }).catch(() => {});
  }

  /** 让 Chrome 指定页签所在窗口（不传则主窗口）视口跟随前端面板内容区尺寸 */
  async followViewport(
    width: number,
    height: number,
    inner: { width: number; height: number } | null,
    targetId?: string,
  ): Promise<{ clamped: boolean; actual: { width: number; height: number } | null } | null> {
    const conn = this.cdp();
    if (!conn || this._display === 'closed') return null;
    const windowId = await this.resolveWindowIdForTarget(conn, targetId);
    if (windowId === null) return null;

    if (this.followingWindowId !== null && this.followingWindowId !== windowId) {
      await this.stopFollow();
    }

    const cur = await conn
      .send<{ bounds?: { left?: number; top?: number; width?: number; height?: number; windowState?: string } }>(
        'Browser.getWindowBounds',
        { windowId },
      )
      .catch(() => null);
    const b = cur?.bounds;
    if (b?.windowState && b.windowState !== 'normal') {
      await conn.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'normal' },
      }).catch(() => {});
    }

    if (windowId !== this._mainWindowId && !this.preFollowBounds.has(windowId) && b && typeof b.width === 'number' && b.width > 100) {
      this.preFollowBounds.set(windowId, {
        left: typeof b.left === 'number' ? b.left : this.savedBounds.left,
        top: typeof b.top === 'number' ? b.top : this.savedBounds.top,
        width: b.width,
        height: typeof b.height === 'number' ? b.height : this.savedBounds.height,
      });
    }

    let dx = 0;
    let dy = 0;
    if (inner && inner.width > 0 && inner.height > 0 && typeof b?.width === 'number' && typeof b?.height === 'number') {
      dx = Math.max(0, b.width - inner.width);
      dy = Math.max(0, b.height - inner.height);
    }
    const nextW = Math.max(100, Math.round(width + dx));
    const nextH = Math.max(100, Math.round(height + dy));

    const anchor = windowId === this._mainWindowId
      ? this.savedBounds
      : (this.preFollowBounds.get(windowId) ?? {
          left: typeof b?.left === 'number' ? b.left : this.savedBounds.left,
          top: typeof b?.top === 'number' ? b.top : this.savedBounds.top,
        });

    this.followingWindowId = windowId;
    await conn.send('Browser.setWindowBounds', {
      windowId,
      bounds: {
        left: anchor.left,
        top: anchor.top,
        width: nextW,
        height: nextH,
        windowState: 'normal',
      },
    }).catch(() => {});
    const result = await conn.send<{ bounds?: { width?: number; height?: number } }>(
      'Browser.getWindowBounds', { windowId },
    ).catch(() => null);
    const actual = result?.bounds;
    if (typeof actual?.width !== 'number' || typeof actual.height !== 'number') {
      return { clamped: false, actual: null };
    }
    return {
      clamped: Math.abs(actual.width - nextW) > 2 || nextH - actual.height > 2,
      actual: { width: actual.width, height: actual.height },
    };
  }

  /** 停止跟随面板尺寸，恢复窗口原尺寸；传 targetId 时仅在该页签所在窗口正在跟随时恢复 */
  async stopFollow(targetId?: string): Promise<void> {
    if (this.followingWindowId === null) return;
    const conn = this.cdp();
    if (!conn) {
      this.followingWindowId = null;
      return;
    }
    if (targetId) {
      const windowId = await this.resolveWindowIdForTarget(conn, targetId);
      if (windowId === null || windowId !== this.followingWindowId) return;
    }
    const winId = this.followingWindowId;
    this.followingWindowId = null;
    await this.restoreFollowedWindow(conn, winId);
  }

  /** 仅识别启动参数停靠位（OFFSCREEN_PARK_LEFT/TOP ±300 DIP），避免误判左侧副屏（如 left=-1920） */
  private isOffscreenBounds(b: { left?: number; top?: number } | null | undefined): boolean {
    if (!b || typeof b.left !== 'number') return false;
    if (Math.abs(b.left - OFFSCREEN_PARK_LEFT) > OFFSCREEN_PARK_TOLERANCE) return false;
    if (typeof b.top === 'number' && Math.abs(b.top - OFFSCREEN_PARK_TOP) > OFFSCREEN_PARK_TOLERANCE) return false;
    return true;
  }

  private async copyBoundsIfSwitching(conn: CdpConn, fromWindowId: number, toWindowId: number): Promise<boolean> {
    // 切换窗口时只交接原始尺寸，避免把面板尺寸带到新窗口。
    if (this.followingWindowId === fromWindowId) await this.stopFollow();
    const prev = await conn
      .send<{ bounds?: { left?: number; top?: number; width?: number; height?: number } }>('Browser.getWindowBounds', {
        windowId: fromWindowId,
      })
      .catch(() => null);
    const b = prev?.bounds;
    if (!b || typeof b.width !== 'number' || b.width <= 100 || typeof b.height !== 'number' || b.height <= 100) {
      return false;
    }
    const targetBounds = this.isOffscreenBounds(b)
      ? { ...this.savedBounds, windowState: 'normal' as const }
      : {
          left: typeof b.left === 'number' ? b.left : this.savedBounds.left,
          top: typeof b.top === 'number' ? b.top : this.savedBounds.top,
          width: b.width,
          height: b.height,
          windowState: 'normal' as const,
        };
    await conn.send('Browser.setWindowBounds', {
      windowId: toWindowId,
      bounds: targetBounds,
    }).catch(() => {});
    return true;
  }

  private async ensureOnScreenBeforeFront(conn: CdpConn, windowId: number): Promise<boolean> {
    const cur = await conn
      .send<{ bounds?: { left?: number; top?: number } }>('Browser.getWindowBounds', { windowId })
      .catch(() => null);
    if (!this.isOffscreenBounds(cur?.bounds)) return false;
    return conn.send('Browser.setWindowBounds', {
      windowId,
      bounds: { ...this.savedBounds, windowState: 'normal' },
    }).then(() => true, () => false);
  }

  /** 调到前台显示：不传 targetId 调出主窗口，传入 targetId 调出该页签所在窗口 */
  async front(targetId?: string): Promise<void> {
    if (this.opts.headless) return;
    if (targetId === undefined) {
      await this.ensureMainWindow();
      const conn = this.cdp();
      const prevFront = this._display === 'front' ? this._frontWindow : null;
      const switchingFromOther = Boolean(
        prevFront && prevFront.windowId !== null && this._mainWindowId !== null && prevFront.windowId !== this._mainWindowId,
      );
      if (switchingFromOther && conn && this._mainWindowId !== null) {
        if (this.followingWindowId === this._mainWindowId) this.followingWindowId = null;
        await this.copyBoundsIfSwitching(conn, prevFront!.windowId!, this._mainWindowId);
      } else {
        await this.stopFollow();
      }
      if (!this.opts.helper || !this.pid) {
        this.setDisplay('normal');
        return;
      }
      const res = await this.opts.helper.front(this.pid, this._mainHwnd || undefined);
      if (res.hwnd) {
        this._mainHwnd = res.hwnd;
        if (this._mainWindowId !== null) this.cacheWindowHwnd(this._mainWindowId, res.hwnd);
      }
      this._frontWindow = {
        targetId: null,
        windowId: this._mainWindowId,
        hwnd: res.hwnd || this._mainHwnd,
        isMain: true,
      };
      this.setDisplay('front');
      return;
    }

    // 无助手（Mac / Linux 等非 Windows 环境）不做窗口操作，不报错
    if (!this.opts.helper) return;
    await this.ensure();
    if (!this.pid || !this.running()) return;
    const conn = this.cdp();
    if (!conn) return;

    let info = await this.windowOf(targetId);
    if (!info) return;

    const prevFront = this._display === 'front' ? this._frontWindow : null;
    const switchingFromOther = Boolean(
      prevFront && prevFront.windowId !== null && prevFront.windowId !== info.windowId,
    );
    if (switchingFromOther) {
      if (this.followingWindowId === info.windowId) {
        this.followingWindowId = null;
        this.preFollowBounds.delete(info.windowId);
      }
      await this.copyBoundsIfSwitching(conn, prevFront!.windowId!, info.windowId);
    } else if (this.followingWindowId === info.windowId) {
      await this.stopFollow(targetId);
    } else {
      // 旧版代理独立窗口可能继承启动时的屏幕外坐标，首次调出前先移回工作区
      await this.ensureOnScreenBeforeFront(conn, info.windowId);
    }

    let res;
    try {
      res = await this.opts.helper.front(
        this.pid,
        info.hwnd,
        info.isMain ? undefined : { allowExcluded: true },
      );
    } catch {
      // 缓存的 HWND 可能刚失效，失效后重探一次
      this.invalidateWindowId(info.windowId);
      info = await this.windowOf(targetId);
      if (!info) return;
      res = await this.opts.helper.front(
        this.pid,
        info.hwnd,
        info.isMain ? undefined : { allowExcluded: true },
      );
    }
    if (info.isMain && res.hwnd) {
      this._mainHwnd = res.hwnd;
      this.cacheWindowHwnd(info.windowId, res.hwnd);
    }
    this._frontWindow = {
      targetId,
      windowId: info.windowId,
      hwnd: res.hwnd || info.hwnd,
      isMain: info.isMain,
    };
    this.setDisplay('front');
  }

  /** 收起到透明后台（藏回当前显露的那个窗口） */
  async hide(): Promise<void> {
    if (this.opts.headless || !this.running()) return;
    if (!this.opts.helper || !this.pid) return;
    // 收起前记下窗口位置，下次重启保持位置；跟随面板尺寸期间不覆盖用户保存的窗口尺寸
    const activeWinId = this._frontWindow?.windowId ?? this._mainWindowId;
    if (!this.isFollowing() && activeWinId !== null && this.conn?.isOpen()) {
      const b = await this.conn.send<{ bounds?: { left?: number; top?: number; width?: number; height?: number } }>('Browser.getWindowBounds', {
        windowId: activeWinId,
      }).catch(() => null);
      if (!this.isFollowing() && b?.bounds && typeof b.bounds.width === 'number' && b.bounds.width > 200 && !this.isOffscreenBounds(b.bounds)) {
        this.savedBounds = {
          left: typeof b.bounds.left === 'number' ? b.bounds.left : this.savedBounds.left,
          top: typeof b.bounds.top === 'number' ? b.bounds.top : this.savedBounds.top,
          width: b.bounds.width,
          height: typeof b.bounds.height === 'number' ? b.bounds.height : this.savedBounds.height,
        };
        this.writeState();
      }
    }
    await this.opts.helper.hide(this.pid);
    this._frontWindow = null;
    this.setDisplay('hidden');
  }

  /** 正常关闭 Chrome（先清理保活窗与辅助窗，再 Browser.close，10 秒不退再按 PID 结束） */
  async close(extraTargetIdsToClose: string[] = []): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.doClose(extraTargetIdsToClose).finally(() => {
      this.closing = null;
    });
    return this.closing;
  }

  private async doClose(extraTargetIdsToClose: string[]): Promise<void> {
    const conn = this.conn;
    const pid = this.pid;
    if (conn && conn.isOpen()) {
      // 保存主标签快照，然后先关闭保活窗和子窗口，避免 --restore-last-session 恢复辅助窗口
      const pages = await this.getPageTargets(conn);
      const excludeSet = new Set(extraTargetIdsToClose);
      if (this._keepaliveTargetId) excludeSet.add(this._keepaliveTargetId);
      const mainPages = pages.filter((p) => !excludeSet.has(p.targetId));
      const startup = mainPages.find((p) => p.targetId === this.startupTargetId && isStartupUrl(p.url));
      this.restoreStartupTab = false;
      if (startup && mainPages.length > 1) {
        excludeSet.add(startup.targetId);
      } else if (startup) {
        this.restoreStartupTab = true;
      } else if (mainPages.length === 0) {
        // 保留一个正常窗口到 Browser.close，避免最后关闭的辅助窗进入 Chrome 的恢复清单。
        const created = await conn.send<{ targetId?: string }>('Target.createTarget', {
          url: 'about:blank', newWindow: true, background: true,
        }).catch(() => null);
        this.restoreStartupTab = Boolean(created?.targetId);
      }
      this.snapshotTabs(mainPages.map((p) => p.url));
      this.writeState();
      for (const tid of excludeSet) {
        await conn.send('Target.closeTarget', { targetId: tid }).catch(() => {});
      }
      // closeTarget 的回包表示已请求关闭，等标签退出后再让 Chrome 写入恢复清单。
      for (let attempt = 0; attempt < 10 && excludeSet.size > 0 && conn.isOpen(); attempt++) {
        if (!(await this.getPageTargets(conn)).some((p) => excludeSet.has(p.targetId))) break;
        await this.sleep(50);
      }
      await conn.send('Browser.close').catch(() => {});
    }

    const until = Date.now() + CLOSE_TIMEOUT_MS;
    while (!this.exited && Date.now() < until) {
      if (pid && !pidAlive(pid)) {
        this.exited = true;
        break;
      }
      await this.sleep(200);
    }
    if (!this.exited) this.killProcess();
    this.conn?.close();
    this.conn = null;
    await this.opts.helper?.quit().catch(() => {});
    this.handleExit();
    ensureRestoreOnStartup(this.opts.profileDir);
  }

  private killProcess(): void {
    // 绝不按进程名杀 chrome，只按自己启动的进程句柄/PID 结束
    if (this.proc && !this.exited) {
      try {
        this.proc.kill();
      } catch { /* ignore */ }
    } else if (this.pid && pidAlive(this.pid)) {
      try {
        process.kill(this.pid);
      } catch { /* ignore */ }
    }
    this.exited = true;
  }

  private handleExit(): void {
    const wasRunning = this._running;
    this._running = false;
    this.proxySig = null;
    this.cdpOverridesOff?.();
    this.cdpOverridesOff = null;
    this.proc = null;
    this.conn = null;
    this.wsUrl = null;
    this.port = 0;
    this._keepaliveTargetId = null;
    this._keepaliveWindowId = null;
    this.startupTargetId = null;
    this._mainWindowId = null;
    this._mainHwnd = 0;
    this._mainWindowClosed = false;
    this._frontWindow = null;
    this.followingWindowId = null;
    this.preFollowBounds.clear();
    this.clearWindowCache();
    this.setDisplay(this.opts.headless ? 'headless' : 'closed');
    if (wasRunning) {
      for (const cb of [...this.exitListeners]) {
        try {
          cb();
        } catch { /* ignore */ }
      }
    }
  }

  dispose(): void {
    this.helperUnsub?.();
    this.helperUnsub = null;
    this.conn?.close();
    this.conn = null;
    this.opts.helper?.dispose();
    this.killProcess();
    this.handleExit();
  }
}
