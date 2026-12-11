// 内置浏览器：由服务端直接启动并管理真实有界面 Chrome（无显示器 Linux 退回 --headless=new），
// 通过本机回环 CDP 中转给 agent-browser（AI）使用，并通过直连 CDP 推流给前端面板。
// 支持多个「身份」：每个身份一个独立的 profile 目录和 Chrome 实例（可同时运行），
// 同一个网站可以在不同身份里登录不同账号。
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { execFile } from 'node:child_process';
import { WebSocket } from 'ws';
import type {
  BrowserDisplay,
  BrowserHistoryItem,
  BrowserHover,
  BrowserMarks,
  BrowserOwner,
  BrowserPickResult,
  BrowserProfile,
  BrowserProfileStatus,
  BrowserStateMsg,
  BrowserStatus,
} from '@cosyee/shared';
import { killTree, listProcesses, type ProcessInfo } from '../claude/bin.js';
import { cosyeeHome } from '../paths.js';
import { HttpError } from '../workspaces.js';
import type { BrowserInstall } from './install.js';
import { elementText, toElement, type RawPick } from './elements.js';
import { CHILD_INFIX, isSessionCaller, USER_BROWSER_CALLER } from './caller.js';
import { cdpCall, isBackgroundTarget, listBackgroundTargetIds } from './cdpTab.js';
import { targetInfosOf, type ChildTab, type RawTab } from './children.js';
import { ChromeProcess, type ChromeProcessDeps, isHeadlessHost } from './chrome.js';
import { Cast, type CastTabItem, type StreamView } from './cast.js';
import { searchHistory } from './history.js';
import { MarksStore, TARGET_ID, type LiveTab } from './marks.js';
import { TabOwnership } from './ownership.js';
import { createRelay, loadRelayTokenSync, type CdpRelay, type RelayCommandObservation } from './relay.js';
import { WindowHelper, type WindowHelperLike } from './winHelper.js';

const NAMESPACE = 'cosyee';
const SESSION = 'cosyee';
/** 默认身份：沿用最早的 profile 目录和会话名，升级后原来的登录状态还在 */
export const DEFAULT_PROFILE = 'default';
const DEFAULT_NAME = '默认';
const MAX_PROFILES = 20;
const MAX_NAME = 32;
const CMD_TIMEOUT_MS = 30_000;
const AI_ACTIVE_MS = 3_000;
const IDLE_CLOSE_MS = 60 * 60_000;
const UPLOAD_TTL_MS = 60 * 60_000;
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
const PROFILE_CLEANUP_POLL_MS = 200;
const PROFILE_CLEANUP_TIMEOUT_MS = 5_000;
const CHILD_POLL_MS = 2_000;
const USER_CONTROL_BUSY = '用户正在操作浏览器，等用户点「交还」后再继续';

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; maxBuffer?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string | Buffer) => void,
) => unknown;

export interface BrowserExecDeps {
  execFile?: ExecFileFn;
  listProcesses?: () => Promise<ProcessInfo[]>;
  killTree?: (pid: number) => void;
  readDaemonPid?: (pidFile: string) => number | null;
  sleep?: (ms: number) => Promise<void>;
  currentPid?: number;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
}

export interface BrowserManagerOptions {
  install: BrowserInstall;
  /** 数据目录（profile、抓取的元素、中转令牌），默认 <cosyee 目录>/browser */
  dataDir?: () => string;
  namespace?: string;
  /** 固定给 agent-browser 的 HOME / USERPROFILE（默认取当前服务进程的 os.homedir()） */
  agentHome?: string;
  /** 服务监听端口（拼给 agent-browser 的本机回环 CDP 中转地址） */
  serverPort?: () => number;
  /** 判断 HTTP/WS 请求是否来自本机（传给 CDP 中转） */
  fromLocal?: (req: IncomingMessage) => boolean;
  /** 仅测试注入：替换 execFile / 进程列举 / killTree / 读 pid */
  execDeps?: BrowserExecDeps;
  /** 仅测试注入：覆盖是否无界面主机 */
  headless?: boolean;
  /** 仅测试注入：替换 Windows 窗口助手 */
  winHelper?: WindowHelperLike | null;
  /** 仅测试注入：替换 Chrome 启动依赖 */
  chromeDeps?: ChromeProcessDeps;
  /** 仅测试注入：空闲自动关闭时长 */
  idleTimeoutMs?: number;
  /** 主会话当前活动页被子会话占用（随后会自动切回）；同一页同一占用方只通知一次 */
  onTabConflict?: (info: TabConflictInfo) => void;
}

/** 标签页冲突信息：浏览器层只认 agent-browser 会话名与 caller，拿不到 Cosyee 会话 id */
export interface TabConflictInfo {
  /** 主会话的 agent-browser 会话名 */
  session: string;
  /** 占用该页的子会话名 */
  owner: string;
  caller?: string;
  targetId: string;
  url?: string;
  title?: string;
  at: number;
}

/** 传给 agent-browser 的环境变量：固定 HOME / USERPROFILE 到规范 home，清除外部 namespace / session */
export function agentBrowserEnv(agentHome: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    HOME: agentHome,
    USERPROFILE: agentHome,
    AGENT_BROWSER_NAMESPACE: undefined,
    AGENT_BROWSER_SESSION: undefined,
  };
}

/** 判断错误信息是否为 Chrome profile 被占用（exit code 21 / PROFILE_IN_USE） */
export function isProfileInUseError(msg: string): boolean {
  return /exit code:\s*21\b|PROFILE_IN_USE/i.test(msg);
}

/** 读取规范 home 下的 agent-browser 守护进程 pid 文件；读不到或无效返回 null */
export function readDaemonPid(pidFile: string): number | null {
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function normalizePathKey(p: string): string {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return (s || '/').toLowerCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 命令行是否为占用指定 profileDir 的 Chrome 主进程（含 --user-data-dir=<profileDir>，不含 --type=） */
function isChromeMainForProfile(cmd: string, profileDir: string): boolean {
  if (!cmd || /(?:^|\s)--type=/i.test(cmd)) return false;
  const normCmd = cmd.replace(/\\/g, '/').toLowerCase();
  const normDir = normalizePathKey(profileDir);
  const esc = escapeRegExp(normDir);
  const re = new RegExp(`(?:^|\\s)--user-data-dir=(?:"${esc}\\/?"|'${esc}\\/?'|${esc}\\/?(?=\\s|$))`);
  return re.test(normCmd);
}

/** 命令行可执行文件是否为 agent-browser（含 .exe） */
function isAgentBrowserProcess(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  let exe: string;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    exe = end > 0 ? trimmed.slice(1, end) : trimmed.slice(1);
  } else if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    exe = end > 0 ? trimmed.slice(1, end) : trimmed.slice(1);
  } else {
    exe = trimmed.split(/\s+/, 1)[0] ?? '';
  }
  return /(?:^|[/\\])agent-browser(?:\.exe)?$/i.test(exe);
}

/**
 * 找出占用 profileDir 的外来进程 kill 目标：
 * - 匹配 Chrome 主进程（含 --user-data-dir=<profileDir>、不含 --type=）
 * - 跳过父进程为规范守护进程或当前服务进程的
 * - 其余若父进程是 agent-browser 可执行文件则杀父进程，否则杀该 Chrome
 */
export function findForeignProfileKillTargets(
  procs: readonly ProcessInfo[],
  opts: { profileDir: string; canonicalDaemonPid: number | null; currentPid: number },
): { killPids: number[]; chromePids: number[] } {
  const byPid = new Map<number, ProcessInfo>();
  for (const p of procs) byPid.set(p.pid, p);
  const killSet = new Set<number>();
  const chromePids: number[] = [];
  for (const p of procs) {
    if (!isChromeMainForProfile(p.cmd, opts.profileDir)) continue;
    if (opts.canonicalDaemonPid !== null && p.ppid === opts.canonicalDaemonPid) continue;
    if (p.ppid === opts.currentPid) continue;
    chromePids.push(p.pid);
    const parent = byPid.get(p.ppid);
    if (parent && isAgentBrowserProcess(parent.cmd)) killSet.add(parent.pid);
    else killSet.add(p.pid);
  }
  return { killPids: [...killSet], chromePids };
}

/**
 * 传给 agent-browser 的 --profile：Windows 上统一成正斜杠，和包装脚本里的写法逐字一致
 */
export function agentProfilePath(dir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? dir.replace(/\\/g, '/') : dir;
}

/** 地址栏输入 → 可打开的地址；不接受 http(s) / about:blank 以外的协议 */
export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (!s) throw new HttpError(400, '地址为空');
  if (s.length > 4000) throw new HttpError(400, '地址过长');
  if (s === 'about:blank') return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^\s:/]+:\d+(?:[/?#]|$)/.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      throw new HttpError(400, '地址无效');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, '只支持 http / https 地址');
    return u.href;
  }
  // 没写协议：像域名 / IP / localhost 就补协议，否则当搜索词
  if (!/\s/.test(s) && /^(?:localhost|[\w-]+(?:\.[\w-]+)+|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#].*)?$/i.test(s)) {
    const local = /^(?:localhost|127\.|10\.|192\.168\.|\[)/i.test(s);
    try {
      return new URL(`${local ? 'http' : 'https'}://${s}`).href;
    } catch {
      throw new HttpError(400, '地址无效');
    }
  }
  return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
}

const CDP_CONNECT_MS = 5_000;
const CDP_NAV_WAIT_MS = 15_000;

/**
 * 用 CDP 让页面 targetId 跳到 url：Page.navigate 在服务器开始响应（或出错）时返回，不等整页 load。
 * 导航没发出去（连不上、接不上页面、命令被拒）返回 null；发出去了返回 Chrome 报的错误（没有就是 null）。
 */
export function cdpNavigate(
  cdpUrl: string,
  targetId: string,
  url: string,
  timeouts: { connectMs?: number; navMs?: number } = {},
): Promise<{ errorText: string | null } | null> {
  return new Promise((resolve) => {
    let sent = false;
    let done = false;
    const ws = new WebSocket(cdpUrl, { perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
    const finish = (r: { errorText: string | null } | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeAllListeners('message');
      ws.on('error', () => { /* 关闭中的错误不管 */ });
      if (ws.readyState === WebSocket.OPEN) ws.close();
      else ws.terminate();
      resolve(r);
    };
    let timer = setTimeout(() => finish(null), timeouts.connectMs ?? CDP_CONNECT_MS);
    ws.on('error', () => finish(sent ? { errorText: null } : null));
    ws.on('close', () => finish(sent ? { errorText: null } : null));
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Target.attachToTarget', params: { targetId, flatten: true } })));
    ws.on('message', (data) => {
      let m: { id?: unknown; result?: Record<string, unknown>; error?: unknown };
      try {
        m = JSON.parse(String(data)) as typeof m;
      } catch {
        return;
      }
      if (m.id === 1) {
        const sessionId = m.result?.sessionId;
        if (m.error || typeof sessionId !== 'string') return finish(null);
        ws.send(JSON.stringify({ id: 2, sessionId, method: 'Page.navigate', params: { url } }));
        sent = true;
        clearTimeout(timer);
        timer = setTimeout(() => finish({ errorText: null }), timeouts.navMs ?? CDP_NAV_WAIT_MS);
      } else if (m.id === 2) {
        if (m.error) return finish(null);
        const e = m.result?.errorText;
        finish({ errorText: typeof e === 'string' && e ? e : null });
      }
    });
  });
}

/** 推流 / tab list 里的标签页 → 只留页面（不含 worker 之类） */
export function liveTabs(tabs: unknown): (LiveTab & { active: boolean })[] {
  if (!Array.isArray(tabs)) return [];
  return (tabs as Record<string, unknown>[])
    .filter((t) => t && (t.type === undefined || t.type === 'page') && typeof t.targetId === 'string' && TARGET_ID.test(t.targetId))
    .map((t) => ({
      targetId: String(t.targetId),
      url: typeof t.url === 'string' ? t.url : '',
      title: typeof t.title === 'string' ? t.title : '',
      active: t.active === true,
    }));
}

/** ws://127.0.0.1:端口/devtools/browser/… → http://127.0.0.1:端口 */
export function cdpHttpBase(cdpUrl: string): string {
  const u = new URL(cdpUrl);
  return `http://${u.host}`;
}

/**
 * Chrome 写在 profile 目录里的 DevToolsActivePort：首行端口，第二行 /devtools/browser/<uuid>。
 */
export async function cdpUrlFromDevTools(file: string, timeoutMs = 1500): Promise<string | null> {
  let port = 0;
  let suffix = '';
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    port = Number(lines[0]?.trim());
    suffix = lines[1]?.trim() ?? '';
  } catch {
    return null;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!/^\/devtools\/browser\/[A-Za-z0-9-]{8,}$/.test(suffix)) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
  } catch {
    return null;
  }
  return `ws://127.0.0.1:${port}${suffix}`;
}

/** Chrome /json/list 里的页面（标题是 Chrome 自己的，加载完就是真标题） */
export function cdpPages(list: unknown): LiveTab[] {
  if (!Array.isArray(list)) return [];
  return (list as Record<string, unknown>[]).flatMap((t) =>
    t && t.type === 'page' && typeof t.id === 'string' && TARGET_ID.test(t.id) && typeof t.url === 'string'
      ? [{ targetId: t.id, url: t.url, title: typeof t.title === 'string' ? t.title : '' }]
      : [],
  );
}

/** 过滤推流里混入的后台标签（如视频理解临时打开的 CDP 后台页），避免前端标签栏闪烁 */
export function filterStreamTabsMessage(raw: string, hide?: (targetId: string) => boolean): string {
  if (!raw.includes('"tabs"')) return raw;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return raw;
  }
  if (m.type !== 'tabs' || !Array.isArray(m.tabs)) return raw;
  const orig = m.tabs as Record<string, unknown>[];
  const kept = orig.filter((t) => !(t && typeof t === 'object' && typeof t.targetId === 'string' && (isBackgroundTarget(t.targetId) || hide?.(t.targetId))));
  if (kept.length === orig.length) return raw;
  if (kept.length > 0 && !kept.some((t) => t && t.active === true)) {
    kept[0] = { ...kept[0], active: true };
  }
  return JSON.stringify({ ...m, tabs: kept });
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** 过期时间（Unix 时间戳秒），会话 cookie 为 -1 */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
}

interface UploadEntry {
  dir: string;
  files: string[];
  timer: NodeJS.Timeout;
}

interface SessionOptions {
  profileId: string;
  install: BrowserInstall;
  namespace: string;
  /** agent-browser 会话名 */
  session: string;
  profileDir: string;
  dataDir: string;
  /** 固定给 agent-browser 的 HOME / USERPROFILE */
  agentHome: string;
  marks: MarksStore;
  headless: boolean;
  helper: WindowHelperLike | null;
  /** 是否由本 session 独占并负责 dispose 该 helper */
  ownsHelper?: boolean;
  relayToken: string;
  serverPort: () => number;
  disconnectRelay: () => void;
  chromeDeps?: ChromeProcessDeps;
  execDeps?: BrowserExecDeps;
  idleTimeoutMs: number;
  onTabConflict?: (info: TabConflictInfo) => void;
}

/** 一个身份对应的浏览器：由服务端直管 Chrome 进程、推流与控制权 */
export class BrowserSession {
  readonly chrome: ChromeProcess;
  readonly cast: Cast;
  /** 标签页归属表（落盘于 <dataDir>/owners/<profileId>.json） */
  readonly ownership: TabOwnership;

  private queue: Promise<unknown> = Promise.resolve();
  private last: { url: string | null; title: string | null } = { url: null, title: null };
  private owner: BrowserOwner = 'ai';
  private stoppedByUser = false;
  private picking = false;
  private pickPrevDisplay: BrowserDisplay | null = null;
  private aiActive = false;
  private aiCaller: string | undefined;
  private aiTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private ownerWaiters = new Set<() => void>();
  private hoverBusy = false;
  private hoverNext: { x: number; y: number; resolve: (v: BrowserHover | null) => void } | null = null;

  /** 面板可见的非用户标签页与用户主标签页 */
  private childTabs: ChildTab[] = [];
  private mainTabs: RawTab[] = [];
  private viewingChild: string | null = null;
  private viewingChildTarget: string | null = null;
  private lastMain: string | null = null;
  private lastConflict = '';
  private childTimer: NodeJS.Timeout | null = null;
  private childBusy = false;
  private childAgain = false;
  /** Chrome 空闲退出后主会话按网址重建页签的并发去重表 */
  private restoringCallers = new Map<string, Promise<void>>();

  /** 前端 full 面板上报的最新内容区尺寸与跟随防抖/校准状态 */
  private panelSize: { width: number; height: number } | null = null;
  private panelSizeTimer: NodeJS.Timeout | null = null;
  private pendingCalibrate: { width: number; height: number } | null = null;

  /** 文件上传暂存（按 fileChooser id 隔离，1 小时后自动清理） */
  private uploads = new Map<string, UploadEntry>();

  constructor(private readonly opts: SessionOptions) {
    this.ownership = new TabOwnership({
      filePath: path.join(opts.dataDir, 'owners', `${opts.profileId}.json`),
    });
    this.ownership.load();

    this.chrome = new ChromeProcess({
      profileId: opts.profileId,
      profileDir: opts.profileDir,
      dataDir: opts.dataDir,
      helper: opts.helper,
      headless: opts.headless,
      deps: {
        ...opts.chromeDeps,
        cleanupForeignProfile: opts.chromeDeps?.cleanupForeignProfile ?? (() => this.cleanupForeignProfile()),
      },
    });

    this.chrome.onDisplayChange((d) => {
      this.broadcastState();
      void this.cast.syncFileIntercept();
      if (d === 'front' || d === 'closed') {
        this.cancelPanelFollowTimer();
      } else if (this.panelSize && this.cast.fullViewerCount() > 0) {
        this.schedulePanelFollow();
      }
    });
    this.chrome.onExit(() => {
      this.cancelPanelFollowTimer();
      this.cast.unbind();
      this.opts.disconnectRelay();
      if (this.picking) {
        this.picking = false;
        this.pickPrevDisplay = null;
      }
      this.broadcastState();
    });

    this.cast = new Cast({
      keepaliveTargetId: () => this.chrome.keepaliveTargetId(),
      isHiddenTarget: (targetId) => this.ownership.isNonUser(targetId),
      shouldInterceptFiles: () => this.chrome.display() === 'hidden' || this.chrome.display() === 'headless',
      consumeUploadFiles: (id) => this.consumeUploadFiles(id),
      cleanupUpload: (id) => this.cleanupUpload(id),
      onTabsChanged: (tabs) => this.onCastTabsChanged(tabs),
      onUrlChanged: (url, targetId) => {
        this.last.url = url;
        try {
          this.opts.marks.track([{ targetId, url, title: this.last.title ?? '' }]);
        } catch { /* 写盘失败忽略 */ }
      },
      onPanelSize: (w, h) => this.onPanelSize(w, h),
      onPanelGone: () => this.onPanelGone(),
      onFrameViewport: (w, h) => this.onFrameViewport(w, h),
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private binPath(): string | null {
    return this.opts.install.binPath();
  }

  /** 清理占用本身份 profileDir 的外来 Chrome / agent-browser 进程 */
  async cleanupForeignProfile(): Promise<boolean> {
    const listFn = this.opts.execDeps?.listProcesses ?? listProcesses;
    const killFn = this.opts.execDeps?.killTree ?? killTree;
    const sleepFn = this.opts.execDeps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const readPid = this.opts.execDeps?.readDaemonPid ?? readDaemonPid;
    const currentPid = this.opts.execDeps?.currentPid ?? process.pid;
    const pollMs = this.opts.execDeps?.pollIntervalMs ?? PROFILE_CLEANUP_POLL_MS;
    const timeoutMs = this.opts.execDeps?.pollTimeoutMs ?? PROFILE_CLEANUP_TIMEOUT_MS;

    const pidFile = path.join(this.opts.agentHome, '.agent-browser', `${this.opts.namespace}-${this.opts.session}.pid`);
    const canonicalDaemonPid = readPid(pidFile);
    const procs = await listFn().catch(() => [] as ProcessInfo[]);
    const { killPids } = findForeignProfileKillTargets(procs, {
      profileDir: this.opts.profileDir,
      canonicalDaemonPid,
      currentPid,
    });
    if (killPids.length === 0) return false;
    for (const pid of killPids) {
      try {
        killFn(pid);
      } catch { /* 已退出 */ }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleepFn(pollMs);
      const cur = await listFn().catch(() => [] as ProcessInfo[]);
      const left = findForeignProfileKillTargets(cur, {
        profileDir: this.opts.profileDir,
        canonicalDaemonPid,
        currentPid,
      });
      if (left.chromePids.length === 0) return true;
    }
    return true;
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.chrome.running()) {
      this.idleTimer = null;
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.cast.clientCount() > 0) return this.touchIdle();
      if (this.owner === 'user') return this.touchIdle();
      if (this.chrome.display() === 'front') return this.touchIdle();
      void this.close().catch(() => {});
    }, this.opts.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  /** 确保 Chrome 已启动且 Cast 已绑定 CDP 连接 */
  async ensureStarted(): Promise<void> {
    this.stoppedByUser = false;
    await this.chrome.ensure();
    const instanceId = this.chrome.wsEndpoint() ?? (this.chrome.processPid() ? `pid:${this.chrome.processPid()}` : null);
    if (instanceId) {
      this.ownership.bindChromeInstance(instanceId);
    }
    const cdp = this.chrome.cdp();
    if (cdp && cdp.isOpen()) {
      await this.cast.bind(cdp);
    }
    this.touchIdle();
  }

  displayState(): BrowserDisplay {
    return this.chrome.display();
  }

  ownerState(): BrowserOwner {
    return this.owner;
  }

  isUserControl(): boolean {
    return this.owner === 'user';
  }

  status(): { running: boolean; display: BrowserDisplay; owner: BrowserOwner; url: string | null; title: string | null; viewers: number } {
    return {
      running: this.chrome.running(),
      display: this.chrome.display(),
      owner: this.owner,
      url: this.last.url,
      title: this.last.title,
      viewers: this.cast.clientCount(),
    };
  }

  busy(): number {
    return this.cast.clientCount();
  }

  stateMessage(): BrowserStateMsg {
    return {
      type: 'cosyee_state',
      display: this.chrome.display(),
      owner: this.owner,
      ai: this.aiActive
        ? { active: true, ...(this.aiCaller ? { caller: this.aiCaller } : {}) }
        : { active: false },
      picking: this.picking,
    };
  }

  private broadcastState(): void {
    this.cast.broadcast(this.stateMessage(), false);
  }

  private canFollowPanel(): boolean {
    const d = this.chrome.display();
    return d === 'hidden' || d === 'normal' || d === 'headless';
  }

  private cancelPanelFollowTimer(): void {
    this.pendingCalibrate = null;
    if (this.panelSizeTimer) {
      clearTimeout(this.panelSizeTimer);
      this.panelSizeTimer = null;
    }
  }

  private onPanelSize(width: number, height: number): void {
    this.panelSize = { width, height };
    this.pendingCalibrate = null;
    if (!this.canFollowPanel()) return;
    this.schedulePanelFollow();
  }

  private schedulePanelFollow(delayMs = 200): void {
    if (this.panelSizeTimer) clearTimeout(this.panelSizeTimer);
    this.panelSizeTimer = setTimeout(() => {
      this.panelSizeTimer = null;
      void this.applyPanelSize();
    }, delayMs);
    this.panelSizeTimer.unref?.();
  }

  private async applyPanelSize(): Promise<void> {
    const target = this.panelSize;
    if (!target || this.cast.fullViewerCount() === 0 || !this.canFollowPanel() || !this.chrome.running()) return;
    await this.chrome.followViewport(target.width, target.height, this.cast.lastFrameViewport()).catch(() => {});
    if (this.panelSize === target && this.canFollowPanel() && this.cast.fullViewerCount() > 0) {
      this.pendingCalibrate = { width: target.width, height: target.height };
    }
  }

  private onFrameViewport(vw: number, vh: number): void {
    const target = this.pendingCalibrate;
    if (!target) return;
    this.pendingCalibrate = null;
    if (this.cast.fullViewerCount() === 0 || !this.canFollowPanel() || !this.chrome.running()) return;
    if (Math.abs(vw - target.width) <= 2 && Math.abs(vh - target.height) <= 2) return;
    void this.chrome.followViewport(target.width, target.height, { width: vw, height: vh }).catch(() => {});
  }

  private onPanelGone(): void {
    this.panelSize = null;
    this.cancelPanelFollowTimer();
    void this.chrome.stopFollow().catch(() => {});
  }

  /** 切换 Chrome 窗口前后台（仅本机允许） */
  async display(action: 'front' | 'hide'): Promise<void> {
    if (this.opts.headless) {
      throw new HttpError(409, '当前主机没有桌面环境，只能以无界面模式运行');
    }
    if (action === 'front') {
      this.cancelPanelFollowTimer();
      await this.ensureStarted();
      await this.chrome.front();
    } else {
      if (this.chrome.running()) await this.chrome.hide();
      if (this.panelSize && this.cast.fullViewerCount() > 0 && this.canFollowPanel()) {
        this.schedulePanelFollow();
      }
    }
    this.broadcastState();
    await this.cast.syncFileIntercept();
    this.touchIdle();
  }

  /** 切换操作权（user = 我来操作；ai = 交还给 AI） */
  async setOwner(owner: BrowserOwner): Promise<void> {
    if (this.owner === owner) return;
    this.owner = owner;
    if (owner === 'ai') {
      const waiters = [...this.ownerWaiters];
      this.ownerWaiters.clear();
      for (const w of waiters) w();
    }
    this.broadcastState();
    this.touchIdle();
  }

  /** 若当前是用户在操作，等待最多 timeoutMs 直到用户交还；返回 true 表示 AI 可继续 */
  waitForAiControl(timeoutMs = 30_000): Promise<boolean> {
    if (this.owner !== 'user') return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.ownerWaiters.delete(onReturn);
        resolve(ok);
      };
      const onReturn = (): void => finish(true);
      const timer = setTimeout(() => finish(this.owner !== 'user'), timeoutMs);
      timer.unref?.();
      this.ownerWaiters.add(onReturn);
    });
  }

  /** 供包装脚本取回环 CDP 中转地址（GET /api/browser/agent/cdp） */
  async agentCdpUrl(caller: string): Promise<string> {
    const cleanCaller = caller || USER_BROWSER_CALLER;
    if (!/^[A-Za-z0-9_.-]+$/.test(cleanCaller)) {
      throw new HttpError(400, 'caller 不合法');
    }
    const ok = await this.waitForAiControl(30_000);
    if (!ok) {
      throw new HttpError(409, USER_CONTROL_BUSY);
    }
    await this.ensureStarted();
    const port = this.opts.serverPort();
    if (!port) throw new HttpError(503, '服务端口未就绪');
    const url = `ws://127.0.0.1:${port}/api/browser/cdp/${this.opts.relayToken}/${this.opts.profileId}/${cleanCaller}`;
    if (isSessionCaller(cleanCaller) && this.ownership.tabsOf(cleanCaller).length === 0) {
      let pending = this.restoringCallers.get(cleanCaller);
      if (!pending && this.ownership.pendingRestoreUrls(cleanCaller).length > 0) {
        pending = this.restoreSessionTabs(cleanCaller, url).finally(() => {
          this.restoringCallers.delete(cleanCaller);
        });
        this.restoringCallers.set(cleanCaller, pending);
      }
      if (pending) await pending;
    }
    return url;
  }

  /** Chrome 退出后主会话再次请求 CDP 时，按保存的网址清单重建其页签并用 --no-pin-tab 绑定当前页 */
  private async restoreSessionTabs(caller: string, cdpUrl: string): Promise<void> {
    const urls = this.ownership.consumeRestoreUrls(caller);
    if (urls.length === 0) return;
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) return;
    const created: string[] = [];
    for (const url of urls) {
      try {
        const res = await cdp.send<{ targetId?: string }>('Target.createTarget', {
          url,
          newWindow: true,
          background: true,
        });
        if (typeof res?.targetId === 'string' && res.targetId) {
          this.ownership.claim(res.targetId, caller, url);
          created.push(res.targetId);
        }
      } catch { /* 单个网址重建失败跳过 */ }
    }
    if (created.length === 0) return;
    const currentId = created[0]!;
    this.ownership.touch(caller, currentId);
    void this.chrome.excludeExtraWindows().catch(() => {});
    const childSession = `${this.opts.session}${CHILD_INFIX}${caller}`;
    await this.execAgentBrowser(
      ['--namespace', this.opts.namespace, '--session', childSession, '--cdp', cdpUrl, '--no-pin-tab', 'tab', currentId],
      10_000,
    ).catch(() => {});
    void this.refreshChildren();
  }

  /** 给中转读取当前身份的视图 */
  relayView() {
    return {
      wsUrl: this.chrome.wsEndpoint(),
      headless: this.opts.headless,
      keepaliveTargetId: this.chrome.keepaliveTargetId(),
      userControl: this.owner === 'user',
      canSeeTarget: (callerId: string, targetId: string) => this.canCallerSeeTarget(callerId, targetId),
      beforeMainCreate: () => this.activateMainTabForCreate(),
      onChildTargetCreated: (callerId: string, targetId: string, url?: string) => this.noteRelayChildTarget(callerId, targetId, url),
      onTargetInherited: (targetId: string, openerId: string, url?: string) => this.noteRelayInheritedTarget(targetId, openerId, url),
      onCommandTarget: (callerId: string, targetId: string) => this.ownership.touch(callerId, targetId),
    };
  }

  private canCallerSeeTarget(callerId: string, targetId: string): boolean {
    if (targetId === this.chrome.keepaliveTargetId()) return false;
    if (isBackgroundTarget(targetId)) return false;
    return this.ownership.ownerOf(targetId) === callerId;
  }

  /** 主会话创建新标签前，先激活主窗口活动标签，确保新标签落在主窗口而非子代理窗口 */
  private async activateMainTabForCreate(): Promise<void> {
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) return;
    const tabs = this.cast.tabs();
    const active = tabs.find((t) => t.active)?.targetId ?? tabs[0]?.targetId ?? this.lastMain;
    if (active) {
      await cdp.send('Target.activateTarget', { targetId: active }).catch(() => {});
    }
  }

  private noteRelayChildTarget(callerId: string, targetId: string, url = ''): void {
    this.ownership.claim(targetId, callerId, url);
    void this.chrome.excludeExtraWindows().catch(() => {});
    void this.refreshChildren();
  }

  private noteRelayInheritedTarget(targetId: string, openerId: string, url = ''): void {
    const owner = this.ownership.inherit(targetId, openerId, url);
    if (owner && owner !== USER_BROWSER_CALLER) {
      void this.chrome.excludeExtraWindows().catch(() => {});
    }
  }

  /** 中转收到一条 AI 发往 Chrome 的指令 */
  onRelayCommand(obs: RelayCommandObservation): void {
    const caller = obs.callerId === 'main' ? undefined : obs.callerId;
    const changed = !this.aiActive || this.aiCaller !== caller;
    this.aiActive = true;
    this.aiCaller = caller;
    if (this.aiTimer) clearTimeout(this.aiTimer);
    this.aiTimer = setTimeout(() => {
      this.aiTimer = null;
      if (this.aiActive) {
        this.aiActive = false;
        this.aiCaller = undefined;
        this.broadcastState();
      }
    }, AI_ACTIVE_MS);
    this.aiTimer.unref?.();
    if (changed) this.broadcastState();
    this.touchIdle();
  }

  /** 本机抓取元素开关（仅本机调用） */
  async setPickMode(on: boolean, profileInfo: { id: string; name: string }): Promise<void> {
    if (!on) {
      if (!this.picking) return;
      this.picking = false;
      const prev = this.pickPrevDisplay;
      this.pickPrevDisplay = null;
      await this.cast.cancelLocalPick().catch(() => {});
      if (prev === 'hidden' && this.chrome.display() === 'front') {
        await this.chrome.hide().catch(() => {});
      }
      this.broadcastState();
      return;
    }

    if (this.opts.headless) {
      throw new HttpError(409, '无界面模式下请使用远程画面点选抓取');
    }
    await this.ensureStarted();
    const prevDisplay = this.chrome.display();
    this.pickPrevDisplay = prevDisplay;
    if (prevDisplay !== 'front') {
      await this.chrome.front();
    }
    this.picking = true;
    this.broadcastState();

    void this.cast.runLocalPick().then(
      (raw) => {
        if (raw) {
          const result: BrowserPickResult = {
            text: elementText(raw, profileInfo),
            element: toElement(raw),
          };
          this.last.url = raw.url;
          this.last.title = raw.title;
          this.cast.broadcast({ type: 'cosyee_picked', result }, false);
        }
      },
      () => { /* 取消或页面关闭 */ },
    ).finally(async () => {
      const wasPicking = this.picking;
      const restore = this.pickPrevDisplay;
      this.picking = false;
      this.pickPrevDisplay = null;
      if (restore === 'hidden' && this.chrome.display() === 'front') {
        await this.chrome.hide().catch(() => {});
      }
      if (wasPicking) this.broadcastState();
    });
  }

  /** 保存远程用户上传的文件（供 Page.fileChooserOpened 填回页面），上限 200 MB，1 小时后自动清理 */
  saveUploadFile(id: string, rawName: string, data: Buffer): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, 'id 不合法');
    const base = path.basename(rawName || '').trim();
    if (!base || base === '.' || base === '..') throw new HttpError(400, '文件名不合法');
    if (data.length > UPLOAD_MAX_BYTES) throw new HttpError(413, '文件超过 200 MB 上限');

    const dir = path.join(this.opts.dataDir, 'uploads', id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, base);
    fs.writeFileSync(filePath, data, { mode: 0o600 });

    let entry = this.uploads.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      if (!entry.files.includes(filePath)) entry.files.push(filePath);
    } else {
      entry = { dir, files: [filePath], timer: setTimeout(() => {}, 0) };
      this.uploads.set(id, entry);
    }
    entry.timer = setTimeout(() => this.cleanupUpload(id), UPLOAD_TTL_MS);
    entry.timer.unref?.();
    return filePath;
  }

  consumeUploadFiles(id: string): string[] {
    return [...(this.uploads.get(id)?.files ?? [])];
  }

  cleanupUpload(id: string): void {
    const entry = this.uploads.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.uploads.delete(id);
    try {
      fs.rmSync(entry.dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }

  /** 浏览器级 CDP WebSocket 地址（仅本机）；未运行时会先启动 */
  async cdpUrl(): Promise<string> {
    return this.serial(async () => {
      await this.ensureStarted();
      const url = this.chrome.wsEndpoint();
      if (!url) throw new HttpError(502, '无法获取浏览器 CDP 地址');
      return url;
    });
  }

  /** 读取当前身份的全部 Cookie（浏览器级 Storage.getCookies） */
  async cookies(): Promise<BrowserCookie[]> {
    await this.ensureStarted();
    const cdp = this.chrome.cdp();
    const res = cdp?.isOpen()
      ? await cdp.send<{ cookies?: unknown }>('Storage.getCookies')
      : await cdpCall<{ cookies?: unknown }>(await this.cdpUrl(), 'Storage.getCookies');
    const raw = Array.isArray(res.cookies) ? res.cookies : [];
    const out: BrowserCookie[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      if (typeof c.name !== 'string') continue;
      const session = c.session === true;
      const exp = typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0 ? c.expires : -1;
      out.push({
        name: c.name,
        value: typeof c.value === 'string' ? c.value : '',
        domain: typeof c.domain === 'string' ? c.domain : '',
        path: typeof c.path === 'string' ? c.path : '/',
        expires: session ? -1 : exp,
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
      });
    }
    return out;
  }

  /** 读取浏览器 UA：直接走 CDP Browser.getVersion */
  async userAgent(): Promise<string | null> {
    try {
      await this.ensureStarted();
      const cdp = this.chrome.cdp();
      const res = cdp?.isOpen()
        ? await cdp.send<{ userAgent?: unknown }>('Browser.getVersion')
        : await cdpCall<{ userAgent?: unknown }>(await this.cdpUrl(), 'Browser.getVersion');
      const ua = typeof res.userAgent === 'string' ? res.userAgent.trim() : '';
      return ua ? ua.replace(/HeadlessChrome\//g, 'Chrome/') : null;
    } catch {
      return null;
    }
  }

  /** 所有可见主标签页（未启动时先启动） */
  listTabs(): Promise<LiveTab[]> {
    return this.serial(async () => {
      await this.ensureStarted();
      await this.cast.syncTargets();
      return this.cast.tabs().map((t) => ({ targetId: t.targetId, url: t.url, title: t.title }));
    });
  }

  /** 在当前活动标签打开地址（直连 CDP） */
  open(rawUrl: string): Promise<{ url: string; title: string }> {
    const url = normalizeUrl(rawUrl);
    return this.serial(async () => {
      await this.ensureStarted();
      const cdp = this.chrome.cdp();
      if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
      let targetId = this.cast.currentTargetId();
      if (!targetId || this.chrome.display() === 'closed') {
        targetId = await this.chrome.ensureMainWindow(url);
        if (!targetId) throw new HttpError(502, '无法创建浏览器主窗口');
        await this.cast.syncTargets();
        await this.cast.setTarget(targetId);
        this.last.url = url;
        return { url, title: this.last.title ?? '' };
      }
      const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      const navRes = await cdp.send<{ errorText?: string }>('Page.navigate', { url }, sessionId).catch((e) => {
        throw new HttpError(502, e instanceof Error ? e.message : String(e));
      });
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      if (navRes?.errorText) {
        throw new HttpError(502, `打开页面失败：${navRes.errorText}`);
      }
      this.last.url = url;
      return { url, title: this.last.title ?? '' };
    });
  }

  /** 新建主窗口标签页 */
  newTab(rawUrl?: string): Promise<string> {
    const url = rawUrl ? normalizeUrl(rawUrl) : 'about:blank';
    return this.serial(async () => {
      await this.ensureStarted();
      const cdp = this.chrome.cdp();
      if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
      if (this.chrome.display() === 'closed') {
        const targetId = await this.chrome.ensureMainWindow(url);
        if (!targetId) throw new HttpError(502, '无法创建浏览器主窗口');
        await this.cast.syncTargets();
        await this.cast.setTarget(targetId);
        return targetId;
      }
      await this.activateMainTabForCreate();
      const res = await cdp.send<{ targetId: string }>('Target.createTarget', { url });
      await this.cast.setTarget(res.targetId);
      return res.targetId;
    });
  }

  /** 切换标签页（支持用户主标签与查看代理标签） */
  switchTab(targetId: string): Promise<void> {
    if (!TARGET_ID.test(targetId)) return Promise.reject(new HttpError(400, '标签页无效'));
    return this.serial(async () => {
      await this.ensureStarted();
      const owner = this.ownership.ownerOf(targetId);
      if (owner !== USER_BROWSER_CALLER) {
        this.viewingChild = `${this.opts.session}${CHILD_INFIX}${owner}`;
        this.viewingChildTarget = targetId;
        await this.cast.setTarget(targetId);
        this.broadcastChildren();
        return;
      }
      this.viewingChild = null;
      this.viewingChildTarget = null;
      const cdp = this.chrome.cdp();
      if (cdp?.isOpen()) {
        await cdp.send('Target.activateTarget', { targetId }).catch(() => {});
      }
      await this.cast.setTarget(targetId);
      this.lastMain = targetId;
      this.broadcastChildren();
    });
  }

  /** 关掉主标签页；是最后一个时先开一个空白页 */
  closeTab(targetId: string): Promise<void> {
    if (!TARGET_ID.test(targetId)) return Promise.reject(new HttpError(400, '标签页无效'));
    if (this.ownership.isNonUser(targetId)) {
      return Promise.reject(new HttpError(409, '这是子代理正在使用的标签页，委派结束后会自动关闭'));
    }
    return this.serial(async () => {
      await this.ensureStarted();
      const cdp = this.chrome.cdp();
      if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
      await this.cast.syncTargets();
      const tabs = this.cast.tabs();
      if (!tabs.some((t) => t.targetId === targetId)) return;
      if (tabs.length <= 1) {
        await cdp.send('Target.createTarget', { url: 'about:blank' });
      }
      await cdp.send('Target.closeTarget', { targetId });
      await this.cast.syncTargets();
    });
  }

  /** 后退 / 前进 / 刷新（直连 CDP） */
  nav(action: 'back' | 'forward' | 'reload'): Promise<void> {
    return this.serial(async () => {
      await this.ensureStarted();
      const cdp = this.chrome.cdp();
      const targetId = this.cast.currentTargetId();
      if (!cdp?.isOpen() || !targetId) throw new HttpError(502, '没有活动的标签页');
      const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      try {
        if (action === 'reload') {
          await cdp.send('Page.reload', {}, sessionId);
        } else {
          const hist = await cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory', {}, sessionId);
          const idx = action === 'back' ? hist.currentIndex - 1 : hist.currentIndex + 1;
          const entry = hist.entries[idx];
          if (entry) {
            await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, sessionId);
          }
        }
      } finally {
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
    });
  }

  /**
   * 把文本直接填入当前活动标签页的焦点输入框（直连 CDP Input.insertText）。
   * 仅由界面会话按钮触发；未运行或无活动标签页时抛 409，绝不自动启动 Chrome；
   * 日志与错误信息绝不含要填入的文本。
   */
  insertTextAtFocus(text: string): Promise<{ host: string }> {
    return this.serial(async () => {
      if (!this.status().running) {
        throw new HttpError(409, '先打开内置浏览器并点中输入框');
      }
      const cdp = this.chrome.cdp();
      const targetId = this.cast.currentTargetId();
      if (!cdp?.isOpen() || !targetId) {
        throw new HttpError(409, '先打开内置浏览器并点中输入框');
      }
      const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      try {
        const evalRes = await cdp.send<{
          result?: { value?: { ok?: boolean; reason?: string; host?: string } };
          exceptionDetails?: unknown;
        }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const el = document.activeElement;
              if (!el) return { ok: false, reason: 'no_focus' };
              const tag = (el.tagName || '').toUpperCase();
              if (tag === 'IFRAME' || tag === 'FRAME') return { ok: false, reason: 'iframe' };
              const nonTextInput = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
              const isInput = tag === 'INPUT' && !nonTextInput.has((el.type || '').toLowerCase());
              const isTextArea = tag === 'TEXTAREA';
              if ((!isInput && !isTextArea) || el.disabled || el.readOnly) {
                return { ok: false, reason: 'not_input' };
              }
              return { ok: true, host: location.hostname || location.host || '' };
            })()`,
            returnByValue: true,
          },
          sessionId,
        );
        const val = evalRes?.result?.value;
        if (evalRes?.exceptionDetails || !val || !val.ok) {
          if (val?.reason === 'iframe') {
            throw new HttpError(409, '当前焦点在 iframe 内，请复制后手动粘贴');
          }
          throw new HttpError(409, '先打开内置浏览器并点中输入框');
        }
        try {
          await cdp.send('Input.insertText', { text }, sessionId);
        } catch {
          throw new HttpError(502, '向浏览器输入框填入文本失败');
        }
        return { host: typeof val.host === 'string' ? val.host : '' };
      } finally {
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
    });
  }

  /** 远程悬停抓取（直连 CDP Runtime.evaluate） */
  hover(x: number, y: number): Promise<BrowserHover | null> {
    return new Promise((resolve) => {
      if (this.hoverNext) this.hoverNext.resolve(null);
      this.hoverNext = { x, y, resolve };
      void this.pumpHover();
    });
  }

  private async pumpHover(): Promise<void> {
    if (this.hoverBusy) return;
    this.hoverBusy = true;
    try {
      while (this.hoverNext) {
        const { x, y, resolve } = this.hoverNext;
        this.hoverNext = null;
        try {
          await this.ensureStarted();
          const r = await this.cast.hover(x, y);
          resolve(r ? { rect: r.rect, label: r.label } : null);
        } catch {
          resolve(null);
        }
      }
    } finally {
      this.hoverBusy = false;
    }
  }

  /** 远程点击抓取（直连 CDP Runtime.evaluate） */
  pick(x: number, y: number): Promise<RawPick> {
    return this.serial(async () => {
      await this.ensureStarted();
      const raw = await this.cast.pick(x, y);
      if (!raw) throw new HttpError(404, '这个位置没有元素');
      this.last.url = raw.url;
      this.last.title = raw.title;
      return raw;
    });
  }

  /** 前端画面/状态 WebSocket 连接 */
  async attach(client: WebSocket, view: StreamView = 'full'): Promise<void> {
    // 连接建立时先发一次 cosyee_state
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(this.stateMessage()));
    }

    if (view === 'full' && (!this.stoppedByUser || this.chrome.running())) {
      try {
        await this.ensureStarted();
      } catch (e) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: 'cosyee_error', message: e instanceof Error ? e.message : String(e) }));
          client.close();
        }
        return;
      }
    } else if (this.chrome.running()) {
      const cdp = this.chrome.cdp();
      if (cdp?.isOpen()) await this.cast.bind(cdp).catch(() => {});
    }

    if (client.readyState !== WebSocket.OPEN) return;

    this.cast.addClient(client, view);
    // 补发最新状态与子代理标签
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(this.stateMessage()));
      if (this.childTabs.length > 0) client.send(this.childrenMessage());
    }
    this.startChildPoll();
    client.once('close', () => {
      if (this.cast.clientCount() === 0 && !this.ownership.hasNonUserTabs()) {
        this.stopChildPoll();
      }
      this.touchIdle();
    });
  }

  private onCastTabsChanged(tabs: CastTabItem[]): void {
    if (tabs.length > 0 && this.chrome.running() && this.chrome.display() === 'closed') {
      void this.chrome.adoptNewMainWindow(tabs[0]!.targetId).catch(() => {});
    }
    const active = tabs.find((t) => t.active);
    if (active) {
      this.last.url = active.url;
      this.last.title = active.title;
      if (!this.ownership.isNonUser(active.targetId)) {
        this.lastMain = active.targetId;
      }
    }
    try {
      this.opts.marks.track(tabs.map((t) => ({ targetId: t.targetId, url: t.url, title: t.title })));
    } catch { /* 写盘失败忽略 */ }
  }

  // ───── 委派子代理的标签页归属与释放 ─────

  private callersDir(): string {
    return path.join(this.opts.dataDir, 'callers');
  }

  private childMarker(session: string): string {
    return path.join(this.callersDir(), session);
  }

  private callerOf(childSession: string): string | undefined {
    const prefix = `${this.opts.session}${CHILD_INFIX}`;
    return childSession.startsWith(prefix) ? childSession.slice(prefix.length) : undefined;
  }

  private childrenMessage(): string {
    const main = this.mainTabs.length > 0
      ? this.mainTabs
      : this.cast.tabs().map((t) => ({ targetId: t.targetId, url: t.url, title: t.title, active: t.active }));
    const tabs = this.childTabs.map((t) => ({ ...t, active: t.targetId === this.viewingChildTarget }));
    return JSON.stringify({
      type: 'cosyee_children',
      viewing: this.viewingChild,
      main,
      tabs,
    });
  }

  private broadcastChildren(): void {
    this.cast.broadcast(this.childrenMessage(), false);
  }

  private startChildPoll(): void {
    if (this.childTimer) return;
    this.childTimer = setInterval(() => void this.refreshChildren(), CHILD_POLL_MS);
    this.childTimer.unref?.();
    void this.refreshChildren();
  }

  private stopChildPoll(): void {
    if (this.childTimer) clearInterval(this.childTimer);
    this.childTimer = null;
  }

  /** 刷新标签页存活状态、标题与网址变化并广播面板；归属由归属表唯一维护 */
  private async refreshChildren(): Promise<void> {
    if (this.childBusy) {
      this.childAgain = true;
      return;
    }
    if (this.isUserControl() || !this.chrome.running()) return;
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) return;

    this.childBusy = true;
    try {
      const r = await cdp.send<{ targetInfos?: unknown }>('Target.getTargets');
      const targets = targetInfosOf(r.targetInfos);
      const liveIds = new Set(targets.map((t) => t.targetId));

      // 轮询仅负责清理已消失的页签、补齐遗漏的弹窗继承与同步标题/网址变化
      this.ownership.prune(liveIds);
      this.ownership.inheritFromTargets(targets);

      const shown: ChildTab[] = [];
      const main: RawTab[] = [];
      for (const t of targets) {
        if (t.targetId === this.chrome.keepaliveTargetId() || isBackgroundTarget(t.targetId)) continue;
        const owner = this.ownership.ownerOf(t.targetId);
        if (owner === USER_BROWSER_CALLER) {
          main.push({ targetId: t.targetId, url: t.url, title: t.title, active: t.targetId === this.lastMain });
        } else {
          this.ownership.updateUrl(t.targetId, t.url);
          shown.push({
            targetId: t.targetId,
            url: t.url,
            title: t.title,
            active: t.targetId === this.viewingChildTarget,
            session: `${this.opts.session}${CHILD_INFIX}${owner}`,
            caller: owner,
          });
        }
      }

      this.childTabs = shown;
      this.mainTabs = main;
      if (this.viewingChildTarget && !shown.some((t) => t.targetId === this.viewingChildTarget)) {
        this.viewingChild = null;
        this.viewingChildTarget = null;
        await this.cast.setTarget(null);
      }
      this.broadcastChildren();
    } catch { /* Chrome 正忙或已退出 */ } finally {
      this.childBusy = false;
      if (this.childAgain) {
        this.childAgain = false;
        void this.refreshChildren();
      }
    }
  }

  private execAgentBrowser(args: string[], timeoutMs = CMD_TIMEOUT_MS): Promise<void> {
    const bin = this.binPath();
    if (!bin) return Promise.resolve();
    const fn = this.opts.execDeps?.execFile ?? execFile;
    return new Promise((resolve) => {
      fn(
        bin,
        args,
        { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: agentBrowserEnv(this.opts.agentHome) },
        () => resolve(),
      );
    });
  }

  /** 委派结束：关掉该调用方开的标签页与子会话 */
  async releaseCaller(caller: string): Promise<void> {
    if (!/^[A-Za-z0-9_.-]+$/.test(caller) || caller === USER_BROWSER_CALLER) return;
    const childSession = `${this.opts.session}${CHILD_INFIX}${caller}`;
    const marker = this.childMarker(childSession);
    const ownedTabs = this.ownership.tabsOf(caller);
    const hasOwned = ownedTabs.length > 0;
    const hasMarker = fs.existsSync(marker);
    if (!hasOwned && !hasMarker) return;

    try {
      const cdp = this.chrome.cdp();
      const toClose = new Set<string>(ownedTabs);

      if (cdp?.isOpen()) {
        // 顺带把尚未登记但由这些 target 弹出的派生页也关掉
        try {
          const r = await cdp.send<{ targetInfos?: unknown }>('Target.getTargets');
          const targets = targetInfosOf(r.targetInfos);
          let added = true;
          while (added) {
            added = false;
            for (const t of targets) {
              if (!toClose.has(t.targetId) && t.openerId && toClose.has(t.openerId)) {
                toClose.add(t.targetId);
                added = true;
              }
            }
          }
        } catch { /* ignore */ }

        for (const targetId of toClose) {
          await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
        }
      }

      // 通知对应调用方的 agent-browser 会话关闭（不留僵尸守护进程）
      if (hasMarker || hasOwned) {
        await this.execAgentBrowser(['--namespace', this.opts.namespace, '--session', childSession, 'close'], 5_000).catch(() => {});
      }
    } finally {
      try {
        fs.rmSync(marker, { force: true });
      } catch { /* ignore */ }
      this.ownership.release(caller);
      this.childTabs = this.childTabs.filter((t) => t.session !== childSession);
      if (this.viewingChild === childSession) {
        this.viewingChild = null;
        this.viewingChildTarget = null;
        void this.cast.setTarget(null).catch(() => {});
      }
      this.broadcastChildren();
    }
  }

  /** 关闭浏览器（更新程序前、停止或删除身份、服务退出时调用） */
  async close(opts?: { keepClients?: boolean; userStopped?: boolean }): Promise<void> {
    if (opts?.userStopped) this.stoppedByUser = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.aiTimer) clearTimeout(this.aiTimer);
    this.aiTimer = null;
    this.aiActive = false;
    this.aiCaller = undefined;
    this.picking = false;
    this.pickPrevDisplay = null;
    this.cancelPanelFollowTimer();
    if (!opts?.keepClients) this.panelSize = null;
    this.stopChildPoll();

    // 唤醒所有等待控制权的 AI 请求
    const waiters = [...this.ownerWaiters];
    this.ownerWaiters.clear();
    for (const w of waiters) w();

    // 关闭 Chrome 前先刷新主会话页签网址并保存清单；同时把全部非用户页签传入 chrome.close，避免进入 chrome.ts 的 tabSnapshot 造成重复恢复
    const cdp = this.chrome.cdp();
    if (cdp?.isOpen() && this.ownership.hasNonUserTabs()) {
      try {
        const r = await cdp.send<{ targetInfos?: unknown }>('Target.getTargets');
        for (const t of targetInfosOf(r.targetInfos)) {
          if (this.ownership.isNonUser(t.targetId)) {
            this.ownership.updateUrl(t.targetId, t.url);
          }
        }
      } catch { /* ignore */ }
    }
    this.ownership.snapshotSessionUrls();
    this.ownership.saveSync();

    this.opts.disconnectRelay();
    if (!opts?.keepClients) {
      this.cast.closeAllClients(1001, 'closing');
    }
    this.cast.unbind();
    const extraTargets = new Set<string>(this.ownership.ownedTargetIds());
    for (const id of listBackgroundTargetIds()) extraTargets.add(id);
    await this.chrome.close([...extraTargets]);
    if (opts?.keepClients) {
      this.cast.broadcast({ type: 'tabs', tabs: [] }, false);
      this.broadcastState();
    }
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.aiTimer) clearTimeout(this.aiTimer);
    this.aiTimer = null;
    this.stopChildPoll();
    this.ownership.dispose();
    for (const id of [...this.uploads.keys()]) this.cleanupUpload(id);
    this.cast.closeAllClients(1001, 'disposing');
    this.cast.unbind();
    this.chrome.dispose();
    if (this.opts.ownsHelper) this.opts.helper?.dispose();
  }
}

/** 身份名：去掉首尾空白，不能为空、不能有控制字符 */
export function normalizeProfileName(input: unknown): string {
  if (typeof input !== 'string') throw new HttpError(400, '缺少名称');
  const s = input.trim();
  if (!s) throw new HttpError(400, '名称不能为空');
  if ([...s].length > MAX_NAME) throw new HttpError(400, `名称不能超过 ${MAX_NAME} 个字`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new HttpError(400, '名称含有不可见字符');
  return s;
}

const PROFILE_ID = /^[0-9a-f]{8}$/;

/** 内置浏览器：管理多个身份、按身份隔离 Windows 窗口助手与本机回环 CDP 中转 */
export class BrowserManager {
  private sessions = new Map<string, BrowserSession>();
  private marksStores = new Map<string, MarksStore>();
  private profiles: BrowserProfile[] | null = null;
  private readonly isHeadless: boolean;
  private readonly injectedHelper: WindowHelperLike | null | undefined;
  private readonly relayToken: string;
  private readonly relay: CdpRelay;

  constructor(private readonly opts: BrowserManagerOptions) {
    this.isHeadless = opts.headless ?? isHeadlessHost();
    this.injectedHelper = opts.winHelper;

    this.relayToken = loadRelayTokenSync(this.dataDir());
    this.relay = createRelay({
      token: this.relayToken,
      fromLocal: opts.fromLocal ?? (() => true),
      getProfile: (profileId) => {
        const s = this.sessions.get(profileId);
        return s ? s.relayView() : null;
      },
      onCommand: (obs) => {
        this.sessions.get(obs.profileId)?.onRelayCommand(obs);
      },
    });
  }

  private dataDir(): string {
    return this.opts.dataDir ? this.opts.dataDir() : path.join(cosyeeHome(), 'browser');
  }

  private listFile(): string {
    return path.join(this.dataDir(), 'profiles.json');
  }

  /** 这台主机是否只能无界面运行 */
  headless(): boolean {
    return this.isHeadless;
  }

  /** 处理发往 /api/browser/cdp/... 的本机回环 WebSocket 升级 */
  handleRelayUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    return this.relay.handleUpgrade(req, socket, head);
  }

  /** 身份的 profile 目录：默认身份沿用 <数据目录>/profile */
  profileDir(id: string): string {
    return id === DEFAULT_PROFILE ? path.join(this.dataDir(), 'profile') : path.join(this.dataDir(), 'profiles', id);
  }

  /** 身份列表，默认身份总在第一个 */
  private list(): BrowserProfile[] {
    if (this.profiles) return this.profiles;
    let saved: BrowserProfile[] = [];
    try {
      const j = JSON.parse(fs.readFileSync(this.listFile(), 'utf8')) as { profiles?: unknown };
      if (Array.isArray(j.profiles)) {
        saved = j.profiles.filter((p): p is BrowserProfile =>
          !!p && typeof p === 'object' && typeof (p as BrowserProfile).name === 'string'
          && ((p as BrowserProfile).id === DEFAULT_PROFILE || PROFILE_ID.test(String((p as BrowserProfile).id))));
      }
    } catch { /* 没有文件：只有默认身份 */ }
    const def = saved.find((p) => p.id === DEFAULT_PROFILE) ?? { id: DEFAULT_PROFILE, name: DEFAULT_NAME };
    this.profiles = [def, ...saved.filter((p) => p.id !== DEFAULT_PROFILE)].map((p) => ({ id: p.id, name: p.name }));
    return this.profiles;
  }

  private save(list: BrowserProfile[]): void {
    fs.mkdirSync(this.dataDir(), { recursive: true, mode: 0o700 });
    const tmp = `${this.listFile()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ profiles: list }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.listFile());
    this.profiles = list;
  }

  private find(id: string): BrowserProfile {
    const p = this.list().find((x) => x.id === id);
    if (!p) throw new HttpError(404, '没有这个浏览器身份');
    return p;
  }

  /** 身份的 id 和名字（写进抓取元素的定位文字） */
  profile(id: string = DEFAULT_PROFILE): { id: string; name: string } {
    const p = this.find(id);
    return { id: p.id, name: p.name };
  }

  /** 地址栏的历史联想：这个身份的 Chrome 访问过、和输入匹配的网址 */
  history(query: string, id: string = DEFAULT_PROFILE): BrowserHistoryItem[] {
    this.find(id);
    const marked = this.marksOf(id).search(query, 3);
    const seen = new Set(marked.map((x) => x.url));
    return [...marked, ...searchHistory(this.profileDir(id), query).filter((x) => !seen.has(x.url))].slice(0, 8);
  }

  private marksOf(id: string): MarksStore {
    let m = this.marksStores.get(id);
    if (!m) {
      m = new MarksStore(this.profileDir(id));
      this.marksStores.set(id, m);
    }
    return m;
  }

  /** 收藏夹和固定的标签页 */
  marks(id: string = DEFAULT_PROFILE): BrowserMarks {
    this.find(id);
    return this.marksOf(id).get();
  }

  addBookmark(id: string = DEFAULT_PROFILE, url: unknown, title: unknown): BrowserMarks {
    this.find(id);
    return this.marksOf(id).addBookmark(url, title);
  }

  removeBookmark(id: string = DEFAULT_PROFILE, bookmarkId: unknown): BrowserMarks {
    this.find(id);
    return this.marksOf(id).removeBookmark(bookmarkId);
  }

  addPin(id: string = DEFAULT_PROFILE, targetId: unknown, url: unknown, title: unknown): BrowserMarks {
    this.find(id);
    return this.marksOf(id).addPin(targetId, url, title);
  }

  removePin(id: string = DEFAULT_PROFILE, pinId: unknown): BrowserMarks {
    this.find(id);
    return this.marksOf(id).removePin(pinId);
  }

  /** 打开固定的标签页：对应的标签页还在就切过去，不在了（浏览器重启过）就按最后的地址新开一个 */
  async openPin(id: string = DEFAULT_PROFILE, pinId: unknown): Promise<BrowserMarks> {
    const store = this.marksOf(this.find(id).id);
    const pin = store.pin(pinId);
    const s = this.session(id);
    if (pin.targetId && (await s.listTabs()).some((t) => t.targetId === pin.targetId)) {
      await s.switchTab(pin.targetId);
      return store.get();
    }
    const targetId = await s.newTab(pin.url);
    return store.setPinTarget(pin.id, targetId);
  }

  /** 身份对应的浏览器；没传身份用默认身份 */
  session(id: string = DEFAULT_PROFILE): BrowserSession {
    this.find(id);
    let s = this.sessions.get(id);
    if (!s) {
      const ownsHelper = this.injectedHelper === undefined && !this.isHeadless && process.platform === 'win32';
      const helper = this.injectedHelper !== undefined
        ? this.injectedHelper
        : (ownsHelper ? new WindowHelper() : null);
      s = new BrowserSession({
        profileId: id,
        install: this.opts.install,
        namespace: this.opts.namespace ?? NAMESPACE,
        session: id === DEFAULT_PROFILE ? SESSION : `${SESSION}-${id}`,
        profileDir: this.profileDir(id),
        dataDir: this.dataDir(),
        agentHome: this.opts.agentHome ?? os.homedir(),
        marks: this.marksOf(id),
        headless: this.isHeadless,
        helper,
        ownsHelper,
        relayToken: this.relayToken,
        serverPort: this.opts.serverPort ?? (() => 0),
        disconnectRelay: () => this.relay.disconnectProfile(id),
        chromeDeps: this.opts.chromeDeps,
        execDeps: this.opts.execDeps,
        idleTimeoutMs: this.opts.idleTimeoutMs ?? IDLE_CLOSE_MS,
        onTabConflict: this.opts.onTabConflict,
      });
      this.sessions.set(id, s);
    }
    return s;
  }

  private profileStatus(p: BrowserProfile): BrowserProfileStatus {
    const s = this.sessions.get(p.id)?.status();
    return {
      id: p.id,
      name: p.name,
      running: s?.running ?? false,
      display: s?.display ?? 'closed',
      owner: s?.owner ?? 'ai',
      url: s?.url ?? null,
      title: s?.title ?? null,
      viewers: s?.viewers ?? 0,
    };
  }

  status(): BrowserStatus {
    return {
      installed: this.binPath() !== null,
      headless: this.isHeadless,
      profiles: this.list().map((p) => this.profileStatus(p)),
    };
  }

  private checkName(name: string, except?: string): void {
    const k = name.toLowerCase();
    if (this.list().some((p) => p.id !== except && p.name.toLowerCase() === k)) throw new HttpError(409, '已经有同名的身份');
  }

  createProfile(input: unknown): BrowserProfileStatus {
    const name = normalizeProfileName(input);
    const list = this.list();
    if (list.length >= MAX_PROFILES) throw new HttpError(409, `最多 ${MAX_PROFILES} 个身份`);
    this.checkName(name);
    let id: string;
    do id = crypto.randomBytes(4).toString('hex');
    while (list.some((p) => p.id === id));
    const p = { id, name };
    this.save([...list, p]);
    return this.profileStatus(p);
  }

  renameProfile(id: string, input: unknown): BrowserProfileStatus {
    const name = normalizeProfileName(input);
    this.find(id);
    this.checkName(name, id);
    const list = this.list().map((p) => (p.id === id ? { ...p, name } : p));
    this.save(list);
    return this.profileStatus(this.find(id));
  }

  /** 关掉这个身份的浏览器（登录状态保留；保持推流连接不自动拉起新 Chrome） */
  async stopProfile(id: string): Promise<void> {
    this.find(id);
    await this.sessions.get(id)?.close({ keepClients: true, userStopped: true });
  }

  /** 删除身份：关掉浏览器并删掉它的 profile 目录（登录状态一起删）；默认身份不能删 */
  async deleteProfile(id: string): Promise<void> {
    if (id === DEFAULT_PROFILE) throw new HttpError(400, '默认身份不能删除');
    this.find(id);
    const s = this.sessions.get(id);
    if (s) {
      await s.close();
      s.dispose();
      this.sessions.delete(id);
    }
    this.marksStores.delete(id);
    this.save(this.list().filter((p) => p.id !== id));
    fs.rmSync(this.profileDir(id), { recursive: true, force: true });
  }

  binPath(): string | null {
    return this.opts.install.binPath();
  }

  /** 把文本填入指定身份（默认身份）当前焦点输入框；未运行时抛 409，绝不自动启动 Chrome */
  insertTextAtFocus(text: string, profile?: string): Promise<{ host: string }> {
    const id = profile?.trim() || DEFAULT_PROFILE;
    this.find(id);
    const s = this.sessions.get(id);
    if (!s || !s.status().running) {
      return Promise.reject(new HttpError(409, '先打开内置浏览器并点中输入框'));
    }
    return s.insertTextAtFocus(text);
  }

  /** 正在看画面的窗口数（组件面板「使用中」） */
  busy(): number {
    let n = 0;
    for (const s of this.sessions.values()) n += s.busy();
    return n;
  }

  /** 关闭所有身份的浏览器（更新程序前、服务退出时调用） */
  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
  }

  /** 委派结束：关掉这个调用方在各身份里开的浏览器会话和标签页 */
  async releaseCaller(caller: string): Promise<void> {
    await Promise.all(this.list().map((p) => this.session(p.id).releaseCaller(caller)));
  }

  /** 前端画面/状态连接；身份不存在时回一条错误再断开 */
  async attach(client: WebSocket, id: string | null, view: StreamView = 'full'): Promise<void> {
    let s: BrowserSession;
    try {
      s = this.session(id || DEFAULT_PROFILE);
    } catch (e) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: 'cosyee_error', message: e instanceof Error ? e.message : String(e) }));
        client.close();
      }
      return;
    }
    return s.attach(client, view);
  }

  dispose(): void {
    for (const s of this.sessions.values()) s.dispose();
    this.relay.close();
  }
}
