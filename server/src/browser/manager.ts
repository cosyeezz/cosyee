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
  BrowserAgentTabItem,
  BrowserDisplay,
  BrowserHandoffResult,
  BrowserHistoryItem,
  BrowserHover,
  BrowserMarks,
  BrowserOwner,
  BrowserPickResult,
  BrowserProfile,
  BrowserProfileStatus,
  BrowserStateMsg,
  BrowserStatus,
  BrowserTabItem,
  BrowserProfileTabs,
  BrowserTabOwner,
  BrowserTabsMsg,
  BrowserTabViewMode,
  BrowserTabViewResult,
} from '@cosyee/shared';
import { killTree, listProcesses, type ProcessInfo } from '../cli/process.js';
import { cosyeeHome } from '../paths.js';
import { scheduler } from '../scheduler/index.js';
import { HttpError } from '../workspaces.js';
import type { BrowserInstall } from './install.js';
import { elementText, toElement, type RawPick } from './elements.js';
import type { BrowserCardStore } from './cards.js';
import { TakeoverOverlay } from './takeoverOverlay.js';
import { browserCallerInfo, CHILD_INFIX, isSessionCaller, sessionCallerOf, USER_BROWSER_CALLER, type BrowserCallerInfo } from './caller.js';
import { cdpCall, isBackgroundTarget, listBackgroundTargetIds } from './cdpTab.js';
import { targetInfosOf, type TargetInfo } from './children.js';
import { ChromeProcess, type ChromeProcessDeps, type RevealedClosedInfo, isHeadlessHost } from './chrome.js';
import { Cast, type CastTabItem, type StreamView } from './cast.js';
import { searchHistory } from './history.js';
import { MarksStore, TARGET_ID, type LiveTab } from './marks.js';
import { TabOwnership } from './ownership.js';
import { checkTabPermission } from './permissions.js';
import { createRelay, loadRelayTokenSync, type CdpRelay, type RelayCommandObservation } from './relay.js';
import { viewTabViaCdp } from './tabView.js';
import { readLoadedPage } from './keepLoginPage.js';
import { WindowHelper, type WindowHelperLike } from './winHelper.js';

const NAMESPACE = 'cosyee';
const SESSION = 'cosyee';
/** 默认身份：沿用最早的 profile 目录和会话名，升级后原来的登录状态还在 */
export const DEFAULT_PROFILE = 'default';
const DEFAULT_NAME = '默认';
const MAX_PROFILES = 20;
const MAX_NAME = 32;
const CMD_TIMEOUT_MS = 30_000;
/** agent-browser 守护进程已退出 / 没回包 / 连接已断的报错：移交时视为原主人已松手 */
const RELEASE_GONE =
  /EOF while parsing|no response came back|Invalid response|not running|no (such )?session|daemon (exited|closed|stopped)|connection (refused|reset|closed|aborted)|ECONNREFUSED|ECONNRESET|EPIPE|broken pipe|os error (2|109|232|10053|10054|10061)\b/i;
const AI_ACTIVE_MS = 3_000;
/** 中转指令触发的状态/页签广播合并窗口（尾沿触发） */
const TABS_BROADCAST_MS = 150;
const IDLE_CLOSE_MS = 60 * 60_000;
const UPLOAD_TTL_MS = 60 * 60_000;
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
const PROFILE_CLEANUP_POLL_MS = 200;
const PROFILE_CLEANUP_TIMEOUT_MS = 5_000;
const CHILD_POLL_MS = 2_000;
/** 没有前端面板、只剩后台子代理页签时的轮询间隔 */
const CHILD_POLL_IDLE_MS = 10_000;
const BROWSER_IDLE_JOB = 'browser.idle';
const BROWSER_UPLOAD_JOB = 'browser.upload.cleanup';
const USER_CONTROL_BUSY = '用户已接管该页签，停下来结束本轮，等用户点「继续」';

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; maxBuffer?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string | Buffer, stderr?: string | Buffer) => void,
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
  /** 虚拟机模式只复用本机身份目录，禁止辅助功能间接启动 Chrome。 */
  profilesOnly?: boolean;
  /** 这个身份不能在本机打开的原因；没给就不限制 */
  profileBlocked?: (profileId: string) => string | undefined;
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
  onProfileDeleted?: (profileId: string) => void | Promise<void>;
  onLoginTabs?: (profile: string, tabs: readonly LiveTab[]) => void;
  cards?: BrowserCardStore;
  currentTurnUserId?: (id: string) => string | undefined;
  interruptSession?: (id: string) => boolean;
  /** 主会话是否仍在运行：接管浮层随 AI 回合结束自动消失 */
  isSessionRunning?: (id: string) => boolean;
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
}

interface SessionOptions {
  profileId: string;
  profileBlocked?: BrowserManagerOptions['profileBlocked'];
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
  relay?: Pick<CdpRelay, 'hasCaller' | 'sealTarget' | 'notifyTransfer'>;
  chromeDeps?: ChromeProcessDeps;
  execDeps?: BrowserExecDeps;
  idleTimeoutMs: number;
  onTabConflict?: (info: TabConflictInfo) => void;
  onLoginTabs?: (profile: string, tabs: readonly LiveTab[]) => void;
  cards?: BrowserCardStore;
  currentTurnUserId?: (id: string) => string | undefined;
  interruptSession?: (id: string) => boolean;
  /** 主会话是否仍在运行：接管浮层随 AI 回合结束自动消失 */
  isSessionRunning?: (id: string) => boolean;
}

/** 一个身份对应的浏览器：由服务端直管 Chrome 进程、推流与控制权 */
export class BrowserSession {
  readonly chrome: ChromeProcess;
  readonly cast: Cast;
  /** 标签页归属表（落盘于 <dataDir>/owners/<profileId>.json） */
  readonly ownership: TabOwnership;

  private queue: Promise<unknown> = Promise.resolve();
  private last: { url: string | null; title: string | null } = { url: null, title: null };
  /** 按页签暂停（「我来操作」）：被暂停的 targetId 集合 */
  private get pausedTargets() { return this.ownership.paused; }
  private stoppedByUser = false;
  private picking = false;
  private pickPrevDisplay: BrowserDisplay | null = null;
  /** 按页签记录 3 秒内 AI 指令活跃态 */
  private targetAiActive = new Set<string>();
  private targetAiTimers = new Map<string, NodeJS.Timeout>();
  private pauseWaiters = new Set<(cancel?: boolean) => void>();
  private hoverBusy = false;
  private hoverNext: { x: number; y: number; resolve: (v: BrowserHover | null) => void } | null = null;

  /** 最近一次轮询得到的全部可见页签（含用户、主会话、子代理） */
  private liveTabsCache: TargetInfo[] = [];
  private viewingChildTarget: string | null = null;
  private lastMain: string | null = null;
  private childTimer: NodeJS.Timeout | null = null;
  private childBusy = false;
  private childAgain = false;
  private childPollActive = false;
  private tabsBroadcastTimer: NodeJS.Timeout | null = null;
  private windowSyncTimer: NodeJS.Timeout | null = null;
  /** Chrome 空闲退出后主会话按网址重建页签的并发去重表 */
  private preparingAgentWindow?: Promise<void>;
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
    // 老版本只在卡片中记录接管，冷启动也要先恢复中转拦截。
    for (const caller of this.ownership.owners()) {
      for (const card of opts.cards?.pendingForCaller(caller, opts.profileId) ?? []) {
        if (this.ownership.ownerOf(card.targetId) === caller) this.pausedTargets.set(card.targetId, Symbol());
      }
    }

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
      if (d === 'closed') {
        void this.cast.setViewportOverride(null);
        this.cancelPanelFollowTimer();
      } else if (this.panelSize && this.cast.fullViewerCount() > 0) {
        this.schedulePanelFollow();
      }
    });
    this.chrome.onExit(() => {
      this.cancelPanelFollowTimer();
      this.cancelWindowSync();
      this.cast.unbind();
      this.opts.disconnectRelay();
      this.clearAllAiTimers();
      this.wakePauseWaiters(true);
      this.liveTabsCache = [];
      this.lastTabsSig = '';
      this.viewingChildTarget = null;
      this.lastMain = null;
      if (this.picking) {
        this.picking = false;
        this.pickPrevDisplay = null;
      }
      this.broadcastState();
      this.broadcastTabs();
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
      onSessionContext: (sid) => void this.serial(() => this.applySessionContext(sid)).catch(() => {}),
      onTargetDestroyed: (tid) => this.onTabDestroyed(tid),
      onTargetCreated: () => this.scheduleWindowSync(),
    });
    this.chrome.onRevealedClosed((info) => void this.onRevealedWindowClosed(info));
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
    const profileId = this.opts.profileId;
    const id = `${BROWSER_IDLE_JOB}:${profileId}`;
    scheduler.unregister(id);
    if (!this.chrome.running()) return;
    scheduler.upsertKeyed({
      id: BROWSER_IDLE_JOB,
      owner: `browser:${profileId}`,
      title: '关闭空闲浏览器',
      group: 'browser',
      lane: 'process',
      cost: 'medium',
      schedule: { kind: 'once', at: Date.now() + this.opts.idleTimeoutMs },
      run: () => {
        if (this.cast.clientCount() > 0 || this.pausedTargets.size > 0 || this.chrome.display() === 'front') {
          this.touchIdle();
          return;
        }
        return this.close();
      },
    }, profileId);
  }

  /** 确保 Chrome 已启动且 Cast 已绑定 CDP 连接 */
  async ensureStarted(): Promise<void> {
    const blocked = this.opts.profileBlocked?.(this.opts.profileId);
    if (blocked) throw new HttpError(409, blocked);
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

  /** 当前查看页签是否被暂停（无页签时看是否有任意页签暂停） */
  ownerState(): BrowserOwner {
    const viewing = this.viewingTargetId();
    if (viewing) return this.pausedTargets.has(viewing) ? 'user' : 'ai';
    return this.pausedTargets.size > 0 ? 'user' : 'ai';
  }

  /** 是否有任意页签正被用户暂停（供 keepLogin 与空闲关闭判断） */
  isUserControl(): boolean {
    return this.pausedTargets.size > 0;
  }

  /** 指定页签是否正被用户暂停 */
  isTabPaused(targetId: string): boolean {
    return this.pausedTargets.has(targetId);
  }

  /** 当前面板正在查看的页签 targetId */
  viewingTargetId(): string | null {
    return this.viewingChildTarget ?? this.cast.currentTargetId() ?? this.lastMain;
  }

  status(): { running: boolean; display: BrowserDisplay; owner: BrowserOwner; url: string | null; title: string | null; viewers: number } {
    return {
      running: this.chrome.running(),
      display: this.chrome.display(),
      owner: this.ownerState(),
      url: this.last.url,
      title: this.last.title,
      viewers: this.cast.clientCount(),
    };
  }

  busy(): number {
    return this.cast.clientCount();
  }

  private ownerInfoOf(caller: string): BrowserTabOwner {
    const info = browserCallerInfo(caller);
    if (info) {
      return {
        kind: info.kind,
        caller: info.caller,
        label: info.label,
        ...(info.sessionId ? { sessionId: info.sessionId } : {}),
      };
    }
    if (caller === USER_BROWSER_CALLER) {
      return { kind: 'user', caller: USER_BROWSER_CALLER, label: '用户' };
    }
    if (isSessionCaller(caller)) {
      return { kind: 'session', caller, label: caller };
    }
    return { kind: 'delegate', caller, label: caller };
  }

  private callerInfoForPermission(caller: string): BrowserCallerInfo {
    const info = browserCallerInfo(caller);
    if (info) return info;
    if (caller === USER_BROWSER_CALLER) {
      return { caller: USER_BROWSER_CALLER, kind: 'user', label: '用户' };
    }
    if (isSessionCaller(caller)) {
      return { caller, kind: 'session', label: caller };
    }
    return { caller, kind: 'delegate', label: caller };
  }

  stateMessage(): BrowserStateMsg {
    const viewing = this.viewingTargetId();
    const paused = Boolean(viewing && this.pausedTargets.has(viewing));
    const ownerCaller = viewing ? this.ownership.ownerOf(viewing) : null;
    const tabOwner = ownerCaller ? this.ownerInfoOf(ownerCaller) : null;
    const active = Boolean(viewing && this.targetAiActive.has(viewing));
    const ai = active
      ? {
          active: true,
          ...(tabOwner && tabOwner.kind !== 'user' ? { caller: tabOwner.caller, label: tabOwner.label } : {}),
        }
      : { active: false };
    return {
      type: 'cosyee_state',
      display: this.chrome.display(),
      viewing,
      paused,
      tabOwner,
      ai,
      picking: this.picking,
    };
  }

  private broadcastState(): void {
    this.cast.broadcast(this.stateMessage(), false);
  }

  private clearAllAiTimers(): void {
    for (const id of this.overlays.keys()) this.stopOverlay(id);
    for (const id of this.ownership.ownedTargetIds()) {
      if (!this.pausedTargets.has(id)) this.opts.cards?.markDoneByTarget(this.opts.profileId, id);
    }
    for (const timer of this.targetAiTimers.values()) clearTimeout(timer);
    this.targetAiTimers.clear();
    this.targetAiActive.clear();
  }

  private wakePauseWaiters(cancel = false): void {
    const waiters = [...this.pauseWaiters];
    for (const w of waiters) w(cancel);
  }

  /**
   * 调出的代理窗口被用户点 × 关掉：不当主窗口关闭，按 targetDestroyed 清掉窗口里已关闭页签的归属与暂停。
   * HWND 销毁可能先于 CDP 的 targetDestroyed，按存活目标核对几次；移到其他窗口的页签保留。
   */
  private async onRevealedWindowClosed(info: RevealedClosedInfo): Promise<void> {
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) return;
    const candidates = (): string[] => {
      const ids = new Set(this.ownership.ownedTargetIds());
      if (info.targetId) ids.add(info.targetId);
      return [...ids];
    };
    for (let attempt = 0; attempt < 10; attempt++) {
      let live: Set<string>;
      try {
        live = new Set((await this.readPageTargets()).map((t) => t.targetId));
      } catch {
        return;
      }
      if (this.chrome.cdp() !== cdp) return;
      const gone = candidates().filter((id) => !live.has(id));
      for (const id of gone) this.onTabDestroyed(id);
      if (!info.targetId || !live.has(info.targetId)) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    void this.refreshChildren();
  }

  private onTabDestroyed(targetId: string): void {
    this.stopOverlay(targetId);
    this.opts.cards?.markDoneByTarget(this.opts.profileId, targetId);
    let changed = this.pausedTargets.has(targetId);
    const timer = this.targetAiTimers.get(targetId);
    if (timer) {
      clearTimeout(timer);
      this.targetAiTimers.delete(targetId);
    }
    if (this.targetAiActive.delete(targetId)) changed = true;
    if (this.ownership.forget(targetId)) changed = true;
    if (this.viewingChildTarget === targetId) {
      this.viewingChildTarget = null;
      changed = true;
    }
    const before = this.liveTabsCache.length;
    this.liveTabsCache = this.liveTabsCache.filter((t) => t.targetId !== targetId);
    if (this.liveTabsCache.length !== before) changed = true;
    if (this.lastMain === targetId) {
      this.lastMain = null;
      changed = true;
    }
    if (changed) {
      this.wakePauseWaiters();
      this.broadcastState();
      this.broadcastTabs();
    }
  }

  private canFollowPanel(): boolean {
    return this.chrome.display() !== 'closed';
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

  private async applyPanelSize(calibration?: { width: number; height: number }): Promise<void> {
    const target = this.panelSize;
    if (!target || this.cast.fullViewerCount() === 0 || !this.canFollowPanel() || !this.chrome.running()) return;
    const viewing = this.viewingTargetId();
    // 模拟帧无法用于推算真实窗口边框，解除模拟后用下一帧校准。
    const inner = this.cast.hasViewportOverride() ? null : calibration ?? this.cast.lastFrameViewport();
    const result = await this.chrome.followViewport(target.width, target.height, inner, viewing ?? undefined).catch(() => null);
    if (!result) return;
    if (this.panelSize === target && this.viewingTargetId() === viewing && this.canFollowPanel() && this.cast.fullViewerCount() > 0) {
      this.pendingCalibrate = !calibration && !result.clamped ? target : null;
      await this.cast.setViewportOverride(result.clamped ? target : null);
    }
  }

  private onFrameViewport(vw: number, vh: number): void {
    const target = this.pendingCalibrate;
    if (!target || this.cast.hasViewportOverride()) return;
    this.pendingCalibrate = null;
    if (this.cast.fullViewerCount() === 0 || !this.canFollowPanel() || !this.chrome.running()) return;
    if (Math.abs(vw - target.width) <= 2 && Math.abs(vh - target.height) <= 2) return;
    void this.applyPanelSize({ width: vw, height: vh });
  }

  private onPanelGone(): void {
    this.panelSize = null;
    this.cancelPanelFollowTimer();
    void this.cast.setViewportOverride(null);
    void this.chrome.stopFollow().catch(() => {});
  }

  /** 切换 Chrome 窗口前后台（仅本机允许）；front 调出 targetId 所在窗口，缺省为面板当前查看的页签 */
  display(action: 'front' | 'hide', targetId?: string): Promise<void> {
    if (targetId !== undefined && !TARGET_ID.test(targetId)) {
      return Promise.reject(new HttpError(400, '标签页无效'));
    }
    if (this.opts.headless) {
      return Promise.reject(new HttpError(409, '当前主机没有桌面环境，只能以无界面模式运行'));
    }
    return this.serial(async () => {
      if (action === 'front') {
        await this.ensureStarted();
        if (targetId && !(await this.readPageTargets()).some((t) => t.targetId === targetId)) {
          throw new HttpError(404, '标签页不存在');
        }
        // 同窗可能有多张任务页，用户主动调出时还需选中对应标签。
        const selected = targetId ?? (this.opts.helper ? this.viewingTargetId() ?? undefined : undefined);
        if (this.opts.helper || !selected) await this.chrome.front(selected);
        if (selected) await this.chrome.cdp()?.send('Target.activateTarget', { targetId: selected });
      } else {
        if (this.chrome.running()) await this.chrome.hide();
      }
      if (this.panelSize && this.cast.fullViewerCount() > 0 && this.canFollowPanel()) {
        this.schedulePanelFollow();
      }
      this.broadcastState();
      await this.cast.syncFileIntercept();
      this.touchIdle();
    });
  }

  private overlays = new Map<string, TakeoverOverlay>();

  private stopOverlay(id: string) {
    this.overlays.get(id)?.stop();
    this.overlays.delete(id);
  }

  private touchCard(sessionId: string, targetId: string, at: number) {
    const tab = this.liveTabsCache.find(t => t.targetId === targetId) ?? this.cast.tabs().find(t => t.targetId === targetId);
    return this.opts.cards?.touch(sessionId, {
      turnUserId: this.opts.currentTurnUserId?.(sessionId), profile: this.opts.profileId,
      targetId, title: tab?.title ?? '', url: tab?.url ?? '', at,
    });
  }

  async takeOver(targetId: string) {
    const caller = this.ownership.ownerOf(targetId);
    const info = browserCallerInfo(caller);
    if (info?.kind !== 'session' || !info.sessionId) throw new HttpError(403, '只能接管主会话的页签');
    if (this.pausedTargets.has(targetId)) return;
    await this.setOwner('user', targetId, 'card');
    const card = this.opts.cards?.list(info.sessionId).reverse().find(c =>
      c.profile === this.opts.profileId && c.targetId === targetId);
    if (card) this.opts.cards?.markUser(card, 'user');
    this.opts.interruptSession?.(info.sessionId);
  }

  async handoffToUser(caller: string, steps: string[], targetId?: string) {
    const info = browserCallerInfo(caller);
    const tid = targetId ?? this.ownership.currentOf(caller);
    if (!tid) throw new HttpError(404, '没有最近操作的页签');
    if (info?.kind !== 'session' || !info.sessionId || this.ownership.ownerOf(tid) !== caller) {
      throw new HttpError(403, '只能交出主会话自己的页签');
    }
    if (this.pausedTargets.has(tid)) throw new HttpError(409, USER_CONTROL_BUSY);
    const card = this.touchCard(info.sessionId, tid, Date.now());
    await this.setOwner('user', tid, 'card');
    if (card) this.opts.cards?.markUser(card, 'ai', steps);
  }

  /** 按页签切换操作权（user = 我来操作/暂停该页签；ai = 交还）；targetId 缺省为面板当前查看的页签 */
  async setOwner(owner: BrowserOwner, targetId?: string, source: 'panel' | 'card' = 'panel'): Promise<void> {
    const tid = targetId === undefined ? this.viewingTargetId() : targetId.trim();
    if (targetId !== undefined && !tid) throw new HttpError(400, '请选择标签页');
    if (owner === 'user') {
      if (!tid) return;
      const paused = this.pausedTargets.has(tid);
      if (!paused) {
        if (tid === this.chrome.keepaliveTargetId() || isBackgroundTarget(tid)) throw new HttpError(404, '标签页不存在');
        if (!this.ownership.hasSeen(tid) && this.viewingTargetId() !== tid &&
            (!this.chrome.running() || !(await this.readPageTargets()).some(t => t.targetId === tid))) {
          throw new HttpError(404, '标签页不存在');
        }
      }
      const saved = this.ownership.savePauseSync(tid);
      if (!paused) {
        this.stopOverlay(tid);
        this.onControlChanged();
      }
      if (!saved && source === 'panel') throw new HttpError(500, '当前已暂停，但未能保存暂停状态，请重试');
    } else {
      if (!tid) throw new HttpError(400, '请选择要继续的标签页');
      const version = this.pausedTargets.get(tid);
      const pendingCaller = () => this.ownership.pendingCaller(tid, caller =>
        this.opts.cards?.pendingForCaller(caller, this.opts.profileId).some(c => c.targetId === tid) ?? false);
      if (!this.chrome.running() && (version || pendingCaller())) {
        if (this.ownership.chromeInstance() || pendingCaller()) await this.ensureStarted();
        else if (targetId !== undefined) throw new HttpError(409, '标签页状态未知，请刷新后重试');
      }
      const pending = !this.pausedTargets.has(tid) && pendingCaller();
      if (pending) {
        await this.serial(() => this.restoreSessionTabs(pending));
        throw new HttpError(409, '标签页已重建，请在新标签页上继续');
      }
      if (!version || this.pausedTargets.get(tid) !== version) throw new HttpError(409, '标签页已关闭或未暂停');
      if (this.chrome.running() || this.ownership.chromeInstance()) {
        const targets = await this.readPageTargets();
        if (!targets.some(t => t.targetId === tid) || this.pausedTargets.get(tid) !== version) {
          throw new HttpError(409, '标签页已变化，请刷新后重试');
        }
      }
      this.opts.cards?.markDoneByTarget(this.opts.profileId, tid);
      this.pausedTargets.delete(tid);
      // 无来源的旧快照无法逐卡认领。最后一页确认后结束该会话遗留的接管卡，保留原 target。
      const caller = this.ownership.ownerOf(tid);
      if (isSessionCaller(caller) && !this.ownership.pendingTabs(caller).length &&
          !this.ownership.tabsOf(caller).some(id => this.pausedTargets.has(id))) {
        for (const card of this.opts.cards?.pendingForCaller(caller, this.opts.profileId) ?? []) {
          if (this.ownership.ownerOf(card.targetId) !== caller) this.opts.cards?.finishUserCard(card);
        }
      }
      this.ownership.saveSync();
      this.wakePauseWaiters();
      this.onControlChanged();
    }
  }

  private onControlChanged(): void {
    this.broadcastState();
    this.broadcastTabs();
    this.touchIdle();
  }

  /** 判断某调用方是否拥有页签且其页签全部被暂停 */
  isCallerAllPaused(caller: string): boolean {
    const clean = caller || USER_BROWSER_CALLER;
    if (clean === USER_BROWSER_CALLER) {
      const source = this.liveTabsCache.length > 0 ? this.liveTabsCache : this.cast.tabs();
      const userTabs = source.filter(
        (t) =>
          t.targetId !== this.chrome.keepaliveTargetId() &&
          !isBackgroundTarget(t.targetId) &&
          this.ownership.ownerOf(t.targetId) === USER_BROWSER_CALLER,
      );
      return userTabs.length > 0 && userTabs.every((t) => this.pausedTargets.has(t.targetId));
    }
    const tabs = this.ownership.tabsOf(clean);
    return tabs.length > 0 && tabs.every((tid) => this.pausedTargets.has(tid));
  }

  /** 若该调用方的页签全部被暂停，等待最多 timeoutMs 直到至少一张恢复；返回 true 表示可继续 */
  waitForAiControl(timeoutMs = 30_000, caller: string = USER_BROWSER_CALLER): Promise<boolean> {
    if (!this.isCallerAllPaused(caller)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pauseWaiters.delete(check);
        resolve(ok);
      };
      const check = (cancel = false): void => {
        if (cancel) finish(false);
        else if (!this.isCallerAllPaused(caller)) finish(true);
      };
      const timer = setTimeout(() => finish(!this.isCallerAllPaused(caller)), timeoutMs);
      timer.unref?.();
      this.pauseWaiters.add(check);
    });
  }

  /** 供包装脚本取回环 CDP 中转地址（GET /api/browser/agent/cdp） */
  async agentCdpUrl(caller: string): Promise<string> {
    const cleanCaller = caller || USER_BROWSER_CALLER;
    if (!/^[A-Za-z0-9_.-]+$/.test(cleanCaller)) {
      throw new HttpError(400, 'caller 不合法');
    }
    await this.ensureStarted();
    // 重建后才能判断控制权。等待期间不能占用串行队列，否则面板和释放都会被阻塞。
    if (this.ownership.pendingTabs(cleanCaller).length || this.isCallerAllPaused(cleanCaller)) {
      await this.serial(async () => {
        if (this.ownership.pendingTabs(cleanCaller).length) await this.restoreSessionTabs(cleanCaller);
        else if (this.isCallerAllPaused(cleanCaller)) await this.readPageTargets();
      });
    }
    if (!await this.waitForAiControl(30_000, cleanCaller)) throw new HttpError(409, USER_CONTROL_BUSY);
    const port = this.opts.serverPort();
    if (!port) throw new HttpError(503, '服务端口未就绪');
    const url = `ws://127.0.0.1:${port}/api/browser/cdp/${this.opts.relayToken}/${this.opts.profileId}/${cleanCaller}`;
    if (cleanCaller !== USER_BROWSER_CALLER) {
      let pending = this.restoringCallers.get(cleanCaller);
      if (!pending && !this.hasAgentConnection(cleanCaller) &&
          this.ownership.currentOf(cleanCaller)) {
        pending = this.serial(async () => {
          if (this.hasAgentConnection(cleanCaller)) return;
          await this.readPageTargets();
          const preferred = this.ownership.currentOf(cleanCaller);
          const current = preferred && !this.pausedTargets.has(preferred) ? preferred :
            this.ownership.tabsOf(cleanCaller).find(t => !this.pausedTargets.has(t));
          if (current && !this.hasAgentConnection(cleanCaller)) {
            await this.closeDisconnectedAgent(cleanCaller);
            await this.bindAgentTab(cleanCaller, current);
          }
        }).finally(() => this.restoringCallers.delete(cleanCaller));
        this.restoringCallers.set(cleanCaller, pending);
      }
      if (pending) await pending;
    }
    if (this.isCallerAllPaused(cleanCaller)) throw new HttpError(409, USER_CONTROL_BUSY);
    return url;
  }

  /** Chrome 退出后主会话再次请求 CDP 时，按保存的网址清单重建其页签并用 --no-pin-tab 绑定当前页 */
  private async restoreSessionTabs(caller: string): Promise<void> {
    const tabs = this.ownership.pendingTabs(caller);
    if (!tabs.length) return;
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
    await this.prepareAgentWindow();
    const cards = this.opts.cards?.pendingForCaller(caller, this.opts.profileId) ?? [];
    const unresolved = cards.some(c => !tabs.some(t => t.source === c.targetId) &&
      this.ownership.ownerOf(c.targetId) !== caller);
    // pendingTabs 最多 5 页。每页独立落盘，全部收尾后才释放串行队列。
    const created: string[] = [];
    const results = await Promise.allSettled(tabs.map(async (tab, index) => {
      const { url, source } = tab;
      const card = cards.find(c => c.targetId === source);
      // 旧网址清单无法判定哪一页被接管，保守暂停，由面板逐页确认。
      const paused = tab.paused || card || unresolved;
      try {
        const res = await cdp.send<{ targetId?: string }>('Target.createTarget', {
          url,
          newWindow: false,
          background: true,
        });
        const tid = res?.targetId;
        if (!tid || typeof tid !== 'string' || this.chrome.cdp() !== cdp || !cdp.isOpen()) throw new Error();
        this.ownership.claim(tid, caller, url);
        if (paused) this.ownership.pause(tid);
        if (card && source) this.opts.cards?.rebindUser(card.sessionId, this.opts.profileId, source, tid);
        created[index] = tid;
        // 回包顺序不定，逐页快照也以原清单中最靠前的成功页为当前页。
        this.ownership.touch(caller, created.find(Boolean)!);
      } catch {
        if (paused) throw new HttpError(409, '暂停的标签页重建失败，请重试');
      }
      this.ownership.finishRestore(caller, tab);
    }));
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    if (!created.length) return;
    await this.chrome.removeStartupTab((id) => !this.ownership.isNonUser(id));
    this.scheduleWindowSync();
    void this.refreshChildren();
  }

  /** Windows 只剩保活窗时合并并发建页请求，先恢复一个后台主窗。 */
  private async prepareAgentWindow(): Promise<void> {
    if (!this.opts.helper || this.chrome.display() !== 'closed') return;
    this.preparingAgentWindow ??= (async () => {
      if ((await this.readPageTargets()).length > 0 || this.chrome.display() !== 'closed') return;
      if (!this.chrome.running() || !await this.chrome.ensureMainWindow('about:blank')) {
        throw new HttpError(502, '无法创建浏览器主窗口');
      }
    })().finally(() => { this.preparingAgentWindow = undefined; });
    await this.preparingAgentWindow;
  }

  /** 给中转读取当前身份的视图 */
  relayView() {
    return {
      wsUrl: this.chrome.wsEndpoint(),
      headless: this.opts.headless,
      keepaliveTargetId: this.chrome.keepaliveTargetId(),
      isPaused: (targetId: string) => this.pausedTargets.has(targetId),
      canSeeTarget: (callerId: string, targetId: string) => this.canCallerSeeTarget(callerId, targetId),
      beforeChildCreate: () => this.prepareAgentWindow(),
      beforeMainCreate: () => this.activateMainTabForCreate(),
      onChildTargetCreated: (callerId: string, targetId: string, url?: string) => this.noteRelayChildTarget(callerId, targetId, url),
      onTargetSeen: (targetId: string, openerId?: string, url?: string) => this.noteRelayTargetSeen(targetId, openerId, url),
      beforeAiInput: async (_callerId: string, targetId: string, method: string, inputType?: string) => {
        await this.overlays.get(targetId)?.beginInput(method, inputType);
      },
      afterAiInput: (_callerId: string, targetId: string, method: string, inputType?: string) => {
        this.overlays.get(targetId)?.endInput(method, inputType);
      },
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
    this.scheduleWindowSync();
    void this.refreshChildren();
  }

  private noteRelayTargetSeen(targetId: string, openerId?: string, url = ''): void {
    if (openerId) {
      const owner = this.ownership.inherit(targetId, openerId, url);
      if (owner && owner !== USER_BROWSER_CALLER) {
        this.scheduleWindowSync();
      }
    } else {
      this.ownership.markSeen(targetId);
    }
  }

  private cancelWindowSync(): void {
    if (this.windowSyncTimer) clearTimeout(this.windowSyncTimer);
    this.windowSyncTimer = null;
  }

  private scheduleWindowSync(): void {
    if (this.opts.headless || !this.opts.helper || this.windowSyncTimer) return;
    // 留给中转登记代理窗口归属的时间。Ctrl+N 等原生操作只会触发 Cast 发现事件。
    this.windowSyncTimer = setTimeout(() => void this.syncExtraWindows(), 150);
    this.windowSyncTimer.unref?.();
  }

  private async syncExtraWindows(): Promise<void> {
    this.windowSyncTimer = null;
    try {
      const targets = await this.readPageTargets();
      await this.chrome.excludeExtraWindows(
        targets.filter((t) => this.ownership.isNonUser(t.targetId)).map((t) => t.targetId),
        targets.filter((t) => !this.ownership.isNonUser(t.targetId)).map((t) => t.targetId),
      );
    } catch { /* 窗口可能刚关闭 */ }
  }

  /** 中转收到一条 AI 发往 Chrome 的指令（按页签记录 3 秒内活跃态） */
  onRelayCommand(obs: RelayCommandObservation): void {
    const targetId = obs.targetId;
    // 接收方自动附着新页时会初始化 CDP 域，当前页由后续实际操作更新。
    if (targetId &&
        this.ownership.ownerOf(targetId) === obs.callerId &&
        !obs.method.endsWith('.enable') &&
        obs.method !== 'Runtime.runIfWaitingForDebugger' &&
        obs.method !== 'Target.attachToTarget' &&
        obs.method !== 'Target.detachFromTarget' &&
        obs.method !== 'Target.setAutoAttach') {
      this.ownership.touch(obs.callerId, targetId);
      const info = browserCallerInfo(obs.callerId);
      if (info?.kind === 'session' && info.sessionId && !this.pausedTargets.has(targetId)) {
        const sessionId = info.sessionId;
        this.touchCard(sessionId, targetId, obs.at);
        const cdp = this.chrome.cdp();
        if (cdp && !this.overlays.has(targetId)) {
          const isRunning = this.opts.isSessionRunning;
          this.overlays.set(targetId, new TakeoverOverlay(cdp, this.opts.profileId, targetId, () => {
            if (this.ownership.ownerOf(targetId) === obs.callerId) void this.takeOver(targetId).catch(() => {});
          }, () => this.stopOverlay(targetId),
          isRunning
            ? () => isRunning(sessionId) && this.ownership.ownerOf(targetId) === obs.callerId && !this.pausedTargets.has(targetId)
            : undefined));
        }
        if (cdp) this.overlays.get(targetId)?.ping();
      }
      const wasActive = this.targetAiActive.has(targetId);
      this.targetAiActive.add(targetId);
      const prevTimer = this.targetAiTimers.get(targetId);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        this.targetAiTimers.delete(targetId);
        if (this.targetAiActive.delete(targetId)) {
          this.broadcastState();
          this.scheduleBroadcastTabs();
        }
      }, AI_ACTIVE_MS);
      timer.unref?.();
      this.targetAiTimers.set(targetId, timer);
      if (!wasActive) {
        this.broadcastState();
        this.scheduleBroadcastTabs();
      }
    }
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

    const entry = this.uploads.get(id);
    if (entry) {
      if (!entry.files.includes(filePath)) entry.files.push(filePath);
    } else {
      this.uploads.set(id, { dir, files: [filePath] });
    }
    const profileId = this.opts.profileId;
    const key = `${profileId}:${id}`;
    scheduler.unregister(`${BROWSER_UPLOAD_JOB}:${key}`);
    scheduler.upsertKeyed({
      id: BROWSER_UPLOAD_JOB,
      owner: `browser:${profileId}`,
      title: '清理过期上传文件',
      group: 'browser',
      lane: 'disk',
      cost: 'low',
      schedule: { kind: 'once', at: Date.now() + UPLOAD_TTL_MS },
      run: () => this.cleanupUpload(id),
    }, key);
    return filePath;
  }

  consumeUploadFiles(id: string): string[] {
    return [...(this.uploads.get(id)?.files ?? [])];
  }

  cleanupUpload(id: string): void {
    const entry = this.uploads.get(id);
    if (!entry) return;
    scheduler.unregister(`${BROWSER_UPLOAD_JOB}:${this.opts.profileId}:${id}`);
    this.uploads.delete(id);
    try {
      fs.rmSync(entry.dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }

  /** 只读当前运行实例，后台观察不得拉起已关闭的浏览器。 */
  runningCdpUrl(): string | undefined {
    return this.chrome.wsEndpoint() ?? undefined;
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
  async cookies(runningOnly = false): Promise<BrowserCookie[]> {
    if (!runningOnly) await this.ensureStarted();
    const cdp = this.chrome.cdp();
    if (runningOnly && !cdp?.isOpen()) return [];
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
      const previous = this.viewingTargetId();
      const owner = this.ownership.ownerOf(targetId);
      if (owner !== USER_BROWSER_CALLER) {
        this.viewingChildTarget = targetId;
      } else {
        this.viewingChildTarget = null;
        this.lastMain = targetId;
      }
      await this.cast.setTarget(targetId);
      // 窗口已显露时改显露新页签所在窗口，旧窗口藏回并把位置尺寸交给新窗口（chrome.front 内处理）。
      const front = Boolean(this.opts.helper) && this.chrome.display() === 'front';
      if (front) {
        await this.chrome.front(targetId);
      }
      if ((front || previous !== targetId) && this.panelSize && this.cast.fullViewerCount() > 0 && this.canFollowPanel()) {
        this.pendingCalibrate = null;
        this.schedulePanelFollow();
      }
      // 用户页签照旧在主窗口里激活；代理页签只在其窗口已显露时激活，避免后台窗口抢焦点。
      if (front || owner === USER_BROWSER_CALLER) {
        await this.chrome.cdp()?.send('Target.activateTarget', { targetId }).catch(() => {});
      }
      this.broadcastState();
      this.broadcastTabs();
    });
  }

  /** 关掉标签页（允许关闭用户标签页与代理标签页）；用户最后一个主标签关闭前先开一个空白页 */
  closeTab(targetId: string): Promise<void> {
    if (!TARGET_ID.test(targetId)) return Promise.reject(new HttpError(400, '标签页无效'));
    return this.serial(async () => {
      await this.ensureStarted();
      if (targetId === this.chrome.keepaliveTargetId() || isBackgroundTarget(targetId)) {
        throw new HttpError(404, '标签页不存在');
      }
      const cdp = this.chrome.cdp();
      if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
      const isAgentTab = this.ownership.isNonUser(targetId);
      if (!isAgentTab) {
        await this.cast.syncTargets();
        const tabs = this.cast.tabs();
        if (!tabs.some((t) => t.targetId === targetId)) return;
        if (tabs.length <= 1) {
          await cdp.send('Target.createTarget', { url: 'about:blank' });
        }
      }
      await cdp.send('Target.closeTarget', { targetId });
      this.onTabDestroyed(targetId);
      await this.cast.syncTargets();
      await this.refreshChildren();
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

  /** 前端画面/状态 WebSocket 连接（可带当前会话 id，首次优先显示该会话当前页） */
  async attach(client: WebSocket, view: StreamView = 'full', sessionId?: string | null): Promise<void> {
    const pending = new Map<string, Record<string, unknown>>();
    const remember = (data: unknown, binary: boolean) => {
      if (binary) return;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (m?.type === 'cast_visible' || m?.type === 'panel_size' || m?.type === 'session_context') {
        pending.delete(m.type);
        pending.set(m.type, m);
      }
    };
    const stopListening = () => {
      client.off('message', remember);
      pending.clear();
    };
    client.on('message', remember);
    client.once('close', stopListening);
    client.once('error', stopListening);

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

    await this.serial(async () => {
      if (sessionId !== undefined && this.cast.fullViewerCount() === 0) {
        await this.applySessionContext(sessionId).catch(() => {});
      }
      if (client.readyState === WebSocket.OPEN) {
        this.cast.addClient(client, view);
        for (const m of pending.values()) this.cast.replayState(client, m);
      }
      stopListening();
    });
    if (client.readyState !== WebSocket.OPEN) return;
    // 补发最新状态与全量标签列表
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(this.stateMessage()));
      client.send(JSON.stringify(this.tabsMessage()));
    }
    this.startChildPoll();
    client.once('close', () => {
      if (this.cast.clientCount() === 0 && !this.ownership.hasNonUserTabs()) {
        this.stopChildPoll();
      }
      this.touchIdle();
    });
  }

  /** 根据前端当前会话 id 切换默认查看页签：优先该会话当前页，没有则回退到用户当前页 */
  async applySessionContext(sessionId: string | null): Promise<void> {
    const viewing = this.viewingTargetId();
    if (!this.chrome.running() || (viewing && this.pausedTargets.has(viewing))) return;
    const sid = sessionId?.trim() || '';
    if (sid) {
      const caller = sessionCallerOf(sid);
      const liveIds = new Set(this.liveTabsCache.map((t) => t.targetId));
      const cur = this.ownership.currentOf(caller);
      const candidates = this.ownership.tabsOf(caller);
      const pick = (cur && (liveIds.size === 0 || liveIds.has(cur)) ? cur : null)
        ?? candidates.find((id) => liveIds.size === 0 || liveIds.has(id))
        ?? null;
      if (pick) {
        this.viewingChildTarget = pick;
        await this.cast.setTarget(pick).catch(() => {});
        this.broadcastState();
        this.broadcastTabs();
        return;
      }
    }
    // 该会话没有页签时，若当前正在看某个代理页签则回退到用户当前页
    if (this.viewingChildTarget !== null) {
      this.viewingChildTarget = null;
      const fallback = [this.lastMain, this.ownership.currentOf(USER_BROWSER_CALLER), ...this.cast.tabs().map((t) => t.targetId)]
        .find((id) => id && this.ownership.ownerOf(id) === USER_BROWSER_CALLER) ?? null;
      await this.cast.setTarget(fallback).catch(() => {});
      this.broadcastState();
      this.broadcastTabs();
    }
  }

  private onCastTabsChanged(tabs: CastTabItem[]): void {
    this.opts.onLoginTabs?.(this.opts.profileId, tabs);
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
    this.broadcastState();
  }

  // ───── 标签页归属、移交、只读查看与释放 ─────

  private callersDir(): string {
    return path.join(this.opts.dataDir, 'callers');
  }

  private childMarker(session: string): string {
    return path.join(this.callersDir(), session);
  }

  private agentSessionName(caller: string): string {
    return caller === USER_BROWSER_CALLER ? this.opts.session : `${this.opts.session}${CHILD_INFIX}${caller}`;
  }

  tabsMessage(): BrowserTabsMsg {
    const viewing = this.viewingTargetId();
    const source: Array<{ targetId: string; url: string; title: string }> = this.liveTabsCache.length > 0
      ? this.liveTabsCache
      : this.cast.tabs().map((t) => ({ targetId: t.targetId, url: t.url, title: t.title }));
    const tabs: BrowserTabItem[] = source.map((t) => {
      const ownerCaller = this.ownership.ownerOf(t.targetId);
      return {
        targetId: t.targetId,
        url: t.url,
        title: t.title,
        owner: this.ownerInfoOf(ownerCaller),
        paused: this.pausedTargets.has(t.targetId),
        ai: this.targetAiActive.has(t.targetId),
        active: t.targetId === viewing,
      };
    });
    return {
      type: 'cosyee_tabs',
      viewing,
      tabs,
      pinned: this.opts.marks.get().pins,
    };
  }

  /** 上次广播的 cosyee_tabs（序列化后）：内容没变就不重推；新连接的首包走独立路径不受影响 */
  private lastTabsSig = '';

  async loadedLoginPage(targetId: string) {
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen() || isBackgroundTarget(targetId) || targetId === this.chrome.keepaliveTargetId()) return;
    return readLoadedPage(cdp, targetId);
  }

  private broadcastTabs(): void {
    const msg = this.tabsMessage();
    const sig = JSON.stringify(msg);
    if (sig === this.lastTabsSig) return;
    this.lastTabsSig = sig;
    this.opts.onLoginTabs?.(this.opts.profileId, msg.tabs);
    this.cast.broadcast(msg, false);
  }

  /** 中转指令频繁触发活跃态变化时合并页签广播，150ms 内只发最后一次 */
  private scheduleBroadcastTabs(): void {
    if (this.tabsBroadcastTimer) return;
    this.tabsBroadcastTimer = setTimeout(() => {
      this.tabsBroadcastTimer = null;
      this.broadcastTabs();
    }, TABS_BROADCAST_MS);
    this.tabsBroadcastTimer.unref?.();
  }

  private cancelTabsBroadcast(): void {
    if (!this.tabsBroadcastTimer) return;
    clearTimeout(this.tabsBroadcastTimer);
    this.tabsBroadcastTimer = null;
  }

  private startChildPoll(): void {
    if (this.childPollActive) {
      // 已有轮询从空闲退避中恢复：新前端连接接入后立即改回 2s 节奏
      if (this.childTimer) {
        clearTimeout(this.childTimer);
        this.childTimer = null;
      }
      this.scheduleChildPoll();
      return;
    }
    this.childPollActive = true;
    scheduler.observe({
      id: `browser.children.poll:${this.opts.profileId}`,
      title: '浏览器子进程和标签轮询',
      group: 'browser',
      // 有前端面板时 2s；只剩后台子代理页签时自适应退避到 10s（见 scheduleChildPoll）
      intervalMs: CHILD_POLL_MS,
      note: '未收编：强实时轮询',
      owner: `browser:${this.opts.profileId}`,
    });
    void this.refreshChildren();
    this.scheduleChildPoll();
  }

  private scheduleChildPoll(): void {
    if (!this.childPollActive || this.childTimer) return;
    const delay = this.cast.clientCount() > 0
      ? CHILD_POLL_MS
      : this.ownership.hasNonUserTabs()
        ? CHILD_POLL_IDLE_MS
        : null;
    if (delay === null) {
      this.stopChildPoll();
      return;
    }
    this.childTimer = setTimeout(() => {
      this.childTimer = null;
      void this.refreshChildren().finally(() => {
        if (this.childPollActive && !this.childTimer) this.scheduleChildPoll();
      });
    }, delay);
    this.childTimer.unref?.();
  }

  private stopChildPoll(): void {
    this.childPollActive = false;
    if (this.childTimer) {
      clearTimeout(this.childTimer);
      this.childTimer = null;
    }
    scheduler.unobserve(`browser.children.poll:${this.opts.profileId}`);
  }

  /** 刷新标签页存活状态、标题与网址变化并广播面板（暂停期间照常刷新）；归属由归属表唯一维护 */
  private async readPageTargets(): Promise<TargetInfo[]> {
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
    const revision = this.ownership.snapshotRevision();
    const r = await cdp.send<{ targetInfos?: unknown }>('Target.getTargets');
    if (this.chrome.cdp() !== cdp || !cdp.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
    const targets = targetInfosOf(r.targetInfos).filter(
      (t) => t.targetId !== this.chrome.keepaliveTargetId() && !isBackgroundTarget(t.targetId),
    );
    const removed = this.ownership.prune(new Set(targets.map((t) => t.targetId)), revision);
    for (const tid of removed) this.opts.cards?.markDoneByTarget(this.opts.profileId, tid);
    if (removed.length) this.wakePauseWaiters();
    this.ownership.inheritFromTargets(targets);
    return targets;
  }

  private async refreshChildren(): Promise<void> {
    if (this.childBusy) {
      this.childAgain = true;
      return;
    }
    if (!this.chrome.running()) return;
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) return;

    this.childBusy = true;
    try {
      const pauseCount = this.pausedTargets.size;
      const aiTimers = new Map(this.targetAiTimers);
      const targets = await this.readPageTargets();
      if (this.chrome.cdp() !== cdp) return;
      const liveIds = new Set(targets.map((t) => t.targetId));

      const pauseChanged = this.pausedTargets.size !== pauseCount;
      for (const [tid, timer] of aiTimers) {
        if (!liveIds.has(tid) && this.targetAiTimers.get(tid) === timer) {
          clearTimeout(timer);
          this.targetAiTimers.delete(tid);
          this.targetAiActive.delete(tid);
        }
      }

      const visible: TargetInfo[] = [];
      for (const t of targets) {
        if (t.targetId === this.chrome.keepaliveTargetId() || isBackgroundTarget(t.targetId)) continue;
        visible.push(t);
        if (this.ownership.isNonUser(t.targetId)) {
          this.ownership.updateUrl(t.targetId, t.url);
        }
      }

      this.liveTabsCache = visible;
      this.wakePauseWaiters();
      if (this.viewingChildTarget && !visible.some((t) => t.targetId === this.viewingChildTarget)) {
        this.viewingChildTarget = null;
        await this.cast.setTarget(null);
        this.broadcastState();
      } else if (pauseChanged) {
        this.broadcastState();
      }
      this.broadcastTabs();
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
    if (!bin && !this.opts.execDeps?.execFile) return Promise.resolve();
    const fn = this.opts.execDeps?.execFile ?? execFile;
    return new Promise((resolve) => {
      fn(
        bin ?? 'agent-browser',
        args,
        { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: agentBrowserEnv(this.opts.agentHome) },
        () => resolve(),
      );
    });
  }

  private execAgentBrowserChecked(args: string[], timeoutMs = CMD_TIMEOUT_MS): Promise<void> {
    const bin = this.binPath();
    if (!bin && !this.opts.execDeps?.execFile) {
      return Promise.reject(new HttpError(503, 'agent-browser 未安装'));
    }
    const fn = this.opts.execDeps?.execFile ?? execFile;
    return new Promise((resolve, reject) => {
      fn(
        bin ?? 'agent-browser',
        args,
        { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: agentBrowserEnv(this.opts.agentHome) },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = typeof stderr === 'string' ? stderr.trim() : Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : '';
            const e = new Error(detail || err.message || 'agent-browser 执行失败') as Error & { timedOut?: boolean };
            const raw = err as Error & { killed?: boolean; signal?: string | null };
            if (raw.killed || raw.signal) e.timedOut = true;
            reject(e);
          } else {
            resolve();
          }
        },
      );
    });
  }

  private hasAgentConnection(caller: string): boolean {
    return this.opts.relay?.hasCaller(this.opts.profileId, caller) ?? false;
  }

  private async closeDisconnectedAgent(caller: string): Promise<void> {
    const name = this.agentSessionName(caller);
    if (fs.existsSync(this.childMarker(name))) {
      await this.execAgentBrowser(['--namespace', this.opts.namespace, '--session', name, 'close'], 5_000);
    }
  }

  private async bindAgentTab(caller: string, targetId: string): Promise<void> {
    const name = this.agentSessionName(caller);
    const session = ['--namespace', this.opts.namespace, '--session', name];
    const args = [...session];
    const cold = !this.hasAgentConnection(caller);
    if (cold) {
      const port = this.opts.serverPort();
      if (!port) throw new HttpError(503, '服务端口未就绪');
      const url = `ws://127.0.0.1:${port}/api/browser/cdp/${this.opts.relayToken}/${this.opts.profileId}/${caller}`;
      args.push('--cdp', url, '--no-pin-tab', '--idle-timeout', '1h', '--input-mode', 'human');
    }
    await this.execAgentBrowserChecked([...args, 'tab', targetId], 15_000);
    // 冷绑避免新开空白页，绑好后恢复 pin，避免后续发现新页时抢走当前页。
    if (cold) await this.execAgentBrowserChecked([...session, '--pin-tab', 'tab', 'list']);
    this.ownership.touch(caller, targetId);
    try {
      fs.mkdirSync(this.callersDir(), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.childMarker(name), '');
    } catch { /* ignore */ }
  }

  private callerLabel(caller: string): string {
    return this.callerInfoForPermission(caller).label;
  }

  /**
   * 移交第 2 步：让原主人的 agent-browser 守护进程松手（切到保留页，或只有这一页时 close）。
   * 守护进程在回包前退出（EOF）、超时、或连接已断开都视为已松手：守护进程没了就不再持有页签，
   * 之后由归属表和中转的合成事件保证它碰不到这个页签。其他明确的报错才算没松手，归属不变并返回原因。
   */
  private async releaseOwner(from: string, command: string[]): Promise<void> {
    if (!this.binPath() && !this.opts.execDeps?.execFile) return;
    try {
      await this.execAgentBrowserChecked(
        ['--namespace', this.opts.namespace, '--session', this.agentSessionName(from), ...command], 10_000,
      );
    } catch (err) {
      const e = err as Error & { timedOut?: boolean };
      const detail = e?.message ?? String(err);
      if (e?.timedOut || RELEASE_GONE.test(detail) || !this.hasAgentConnection(from)) {
        console.warn(`[browser] 移交时原主人 ${from} 的守护进程未回包，按已松手处理 (profile=${this.opts.profileId}): ${detail}`);
        return;
      }
      throw new HttpError(409, `原主人「${this.callerLabel(from)}」没有松开这个页签，归属未变（agent-browser：${detail}）`);
    }
  }

  /** 同一浏览器身份内串行移交。 */
  handoff(
    targetId: string,
    toCaller: string,
    by: string,
    opts?: { action?: 'give' | 'take'; viaAgent?: boolean },
  ): Promise<BrowserHandoffResult> {
    if (!TARGET_ID.test(targetId)) return Promise.reject(new HttpError(400, '标签页无效'));
    const cleanTo = toCaller.trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(cleanTo)) {
      return Promise.reject(new HttpError(400, '移交目标不合法'));
    }
    return this.serial(async () => {
      await this.ensureStarted();
      return this.transferTab(targetId, cleanTo, by.trim() || USER_BROWSER_CALLER, opts);
    });
  }

  private async transferTab(
    targetId: string,
    to: string,
    by: string,
    opts?: { action?: 'give' | 'take'; viaAgent?: boolean; returning?: boolean },
  ): Promise<BrowserHandoffResult> {
    const targets = await this.readPageTargets();
    const target = targets.find((t) => t.targetId === targetId);
    if (!target) throw new HttpError(404, '标签页不存在');
    const from = this.ownership.ownerOf(targetId);
    const toInfo = this.callerInfoForPermission(to);
    const checkPermission = (): void => {
      if (opts?.returning) return;
      const perm = checkTabPermission({
        action: opts?.action ?? 'give',
        actor: this.callerInfoForPermission(by),
        tabOwner: this.callerInfoForPermission(from),
        target: toInfo,
        paused: this.pausedTargets.has(targetId),
        targetId,
        viaAgent: opts?.viaAgent,
      });
      if (!perm.allowed) throw new HttpError(403, perm.reason);
    };
    checkPermission();

    if (from === to) {
      const bound = to !== USER_BROWSER_CALLER && opts?.action === 'take';
      if (bound) await this.bindAgentTab(to, targetId);
      return { targetId, from, to, changed: false, bound };
    }

    const profileId = this.opts.profileId;
    const relay = this.opts.relay;
    const prev = this.ownership.recordOf(targetId);
    const fromCurrent = this.ownership.currentOf(from);
    const toCurrent = this.ownership.currentOf(to);
    const fromLive = this.hasAgentConnection(from);
    const toLive = this.hasAgentConnection(to);
    const otherTabs = (owner: string) => targets.filter(
      (t) => t.targetId !== targetId && this.ownership.ownerOf(t.targetId) === owner,
    );
    const hasOtherTabs = otherTabs(to).length > 0;
    const keepCurrent = opts?.action !== 'take' && hasOtherTabs && (toLive || opts?.returning === true);
    const bound = to !== USER_BROWSER_CALLER && !keepCurrent && (!opts?.returning || toLive);
    const info = { ...target, type: 'page', attached: false, canAccessOpener: Boolean(target.openerId) };
    const unseal = await relay?.sealTarget(profileId, targetId, 2_000);
    let changed = false;
    let released = false;
    try {
      checkPermission();
      if (fromLive) {
        const retained = otherTabs(from);
        const keep = retained.find((t) => t.targetId === fromCurrent) ?? retained[0];
        await this.releaseOwner(from, keep ? ['tab', keep.targetId] : ['close']);
        released = true;
      } else {
        await this.closeDisconnectedAgent(from);
      }
      if (!this.ownership.hasSeen(targetId)) throw new HttpError(404, '标签页不存在');
      checkPermission();
      this.ownership.transfer(targetId, to, {
        recordOrigin: toInfo.kind === 'delegate' && prev?.origin !== to && !opts?.returning,
        url: target.url,
        keepCurrent,
      });
      changed = true;
      this.stopOverlay(targetId);
      this.opts.cards?.markDoneByTarget(profileId, targetId);
      const oldAi = this.targetAiTimers.get(targetId);
      if (oldAi) clearTimeout(oldAi);
      this.targetAiTimers.delete(targetId);
      this.targetAiActive.delete(targetId);
      await relay?.notifyTransfer(profileId, info, from, to);
      unseal?.();
      if (bound) {
        try {
          await this.bindAgentTab(to, targetId);
        } catch (e) {
          if (e instanceof HttpError) throw e;
          const detail = e instanceof Error ? e.message : String(e);
          throw new HttpError(409, `接收方「${this.callerLabel(to)}」没能接住这个页签，已还原归属（agent-browser：${detail}）`);
        }
      }
      if (!this.ownership.hasSeen(targetId)) throw new HttpError(404, '移交时标签页已关闭');
    } catch (err) {
      if (changed && this.ownership.hasSeen(targetId)) {
        this.ownership.restoreRecord(targetId, prev, { from, fromCurrent, to, toCurrent });
        await relay?.notifyTransfer(profileId, info, to, from).catch(() => {});
      }
      unseal?.();
      if (released && this.ownership.hasSeen(targetId) && (fromCurrent === targetId || otherTabs(from).length === 0)) {
        await this.bindAgentTab(from, targetId).catch(() => {});
      }
      if (err instanceof HttpError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new HttpError(409, changed ? `移交未完成，已还原标签页归属：${detail}` : `移交未完成，归属未变：${detail}`);
    } finally {
      unseal?.();
      this.wakePauseWaiters();
    }

    if (this.viewingChildTarget === targetId && to === USER_BROWSER_CALLER) {
      this.viewingChildTarget = null;
      this.lastMain = targetId;
    }
    if (this.lastMain === targetId && to !== USER_BROWSER_CALLER) this.lastMain = null;
    this.broadcastState();
    this.broadcastTabs();
    this.scheduleWindowSync();
    void this.refreshChildren();
    return { targetId, from, to, changed: true, bound };
  }

  /** 供代理侧列出全部可见标签页（过滤保活页与后台内部页） */
  async agentListTabs(caller: string): Promise<BrowserAgentTabItem[]> {
    await this.ensureStarted();
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');
    const targets = await this.readPageTargets();

    const viewing = this.viewingTargetId();
    const out: BrowserAgentTabItem[] = [];
    for (const t of targets) {
      if (t.targetId === this.chrome.keepaliveTargetId() || isBackgroundTarget(t.targetId)) continue;
      const ownerCaller = this.ownership.ownerOf(t.targetId);
      out.push({
        targetId: t.targetId,
        url: t.url,
        title: t.title,
        owner: this.ownerInfoOf(ownerCaller),
        mine: ownerCaller === caller,
        paused: this.pausedTargets.has(t.targetId),
        active: t.targetId === viewing,
      });
    }
    return out;
  }

  /** 供代理侧只读查看任意标签页（临时附着、读完立即分离，不干扰主人的 @eN） */
  async agentViewTab(
    caller: string,
    targetId: string,
    mode: BrowserTabViewMode,
    screenshotPath?: string,
  ): Promise<BrowserTabViewResult> {
    if (!TARGET_ID.test(targetId)) throw new HttpError(400, '标签页无效');
    await this.ensureStarted();
    if (targetId === this.chrome.keepaliveTargetId() || isBackgroundTarget(targetId)) {
      throw new HttpError(404, '标签页不存在');
    }
    const cdp = this.chrome.cdp();
    if (!cdp?.isOpen()) throw new HttpError(502, '浏览器 CDP 连接已断开');

    const r = await cdp.send<{ targetInfos?: unknown }>('Target.getTargets');
    const targets = targetInfosOf(r.targetInfos);
    if (!targets.some((t) => t.targetId === targetId)) {
      throw new HttpError(404, '标签页不存在');
    }

    const ownerCaller = this.ownership.ownerOf(targetId);
    const perm = checkTabPermission({
      action: 'view',
      actor: this.callerInfoForPermission(caller),
      tabOwner: this.callerInfoForPermission(ownerCaller),
      paused: this.pausedTargets.has(targetId),
      targetId,
    });
    if (!perm.allowed) {
      throw new HttpError(403, perm.reason ?? '没有权限查看这个标签页');
    }

    return viewTabViaCdp(cdp, targetId, mode, screenshotPath);
  }

  /**
   * 委派结束或主会话永久删除：
   * - 借来的页签（有 origin）：走移交流程归还原主人（原主人已不存在则归用户）；
   * - 自己开的页签（无 origin）：关闭它及尚未登记的派生弹窗；
   * - 交出去的页签（归属已不是该 caller）：不动；
   * - 无论 Chrome 是否运行，始终清理该 caller 的归属记录与 sessionUrls 清单。
   */
  async releaseCaller(caller: string): Promise<void> {
    if (!/^[A-Za-z0-9_.-]+$/.test(caller) || caller === USER_BROWSER_CALLER) return;
    return this.serial(async () => {
      const name = this.agentSessionName(caller);
      const marker = this.childMarker(name);
      const cdp = this.chrome.cdp();
      try {
        // 先补齐从未登记的弹窗，保留已移交给用户的旧弹窗。
        const targets = cdp?.isOpen() ? await this.readPageTargets().catch(() => []) : [];
        for (const rec of this.ownership.recordsOf(caller)) {
          if (rec.origin) {
            const to = browserCallerInfo(rec.origin) ? rec.origin : USER_BROWSER_CALLER;
            if (cdp?.isOpen()) {
              try {
                await this.transferTab(rec.targetId, to, caller, { returning: true });
                continue;
              } catch { /* 归属仍需清理 */ }
            }
            if (this.ownership.ownerOf(rec.targetId) === caller) {
              this.ownership.transfer(rec.targetId, to, { keepCurrent: true });
              const target = targets.find((t) => t.targetId === rec.targetId);
              if (target && cdp?.isOpen()) {
                await this.opts.relay?.notifyTransfer(this.opts.profileId, {
                  ...target, type: 'page', attached: false, canAccessOpener: Boolean(target.openerId),
                }, caller, to).catch(() => {});
              }
            }
          } else if (cdp?.isOpen()) {
            await cdp.send('Target.closeTarget', { targetId: rec.targetId }).catch(() => {});
            this.onTabDestroyed(rec.targetId);
          }
        }
        if (fs.existsSync(marker) || this.hasAgentConnection(caller)) {
          await this.execAgentBrowser(['--namespace', this.opts.namespace, '--session', name, 'close'], 5_000);
        }
      } finally {
        try {
          fs.rmSync(marker, { force: true });
        } catch { /* ignore */ }
        for (const card of this.opts.cards?.pendingForCaller(caller, this.opts.profileId) ?? []) {
          this.opts.cards?.finishUserCard(card);
        }
        for (const rec of this.ownership.release(caller)) {
          this.opts.cards?.markDoneByTarget(this.opts.profileId, rec.targetId);
        }
        this.ownership.flush();
        this.wakePauseWaiters();
        this.broadcastState();
        this.broadcastTabs();
      }
    });
  }

  /** 关闭浏览器（更新程序前、停止或删除身份、服务退出时调用） */
  async close(opts?: { keepClients?: boolean; userStopped?: boolean }): Promise<void> {
    if (opts?.userStopped) this.stoppedByUser = true;
    scheduler.unregister(`${BROWSER_IDLE_JOB}:${this.opts.profileId}`);
    this.clearAllAiTimers();
    this.picking = false;
    this.pickPrevDisplay = null;
    this.cancelPanelFollowTimer();
    this.cancelWindowSync();
    this.cancelTabsBroadcast();
    await this.cast.setViewportOverride(null);
    if (!opts?.keepClients) this.panelSize = null;
    this.stopChildPoll();

    // 唤醒所有等待控制权的 AI 请求
    this.wakePauseWaiters(true);

    // 关闭 Chrome 前先刷新并保存主会话页签网址；同时把全部非用户页签传入 chrome.close，避免进入 chrome.ts 的 tabSnapshot 造成重复恢复
    const cdp = this.chrome.cdp();
    if (cdp?.isOpen()) {
      try {
        const r = await cdp.send<{ targetInfos?: unknown }>('Target.getTargets');
        const targets = targetInfosOf(r.targetInfos);
        this.ownership.inheritFromTargets(targets);
        for (const t of targets) {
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
    const runningUrl = this.runningCdpUrl();
    if (runningUrl) for (const id of listBackgroundTargetIds(runningUrl)) extraTargets.add(id);
    await this.chrome.close([...extraTargets]);
    this.liveTabsCache = [];
    this.viewingChildTarget = null;
    this.lastMain = null;
    if (opts?.keepClients) {
      this.cast.broadcast({ type: 'tabs', tabs: [] }, false);
      this.broadcastState();
      this.broadcastTabs();
    }
  }

  dispose(): void {
    scheduler.unregister(`${BROWSER_IDLE_JOB}:${this.opts.profileId}`);
    this.clearAllAiTimers();
    this.wakePauseWaiters(true);
    this.stopChildPoll();
    this.cancelWindowSync();
    this.cancelTabsBroadcast();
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
    if (this.opts.profilesOnly) throw new HttpError(422, '虚拟机浏览器不支持此本机功能');
    this.find(id);
    let s = this.sessions.get(id);
    if (!s) {
      const ownsHelper = this.injectedHelper === undefined && !this.isHeadless && process.platform === 'win32';
      const helper = this.injectedHelper !== undefined
        ? this.injectedHelper
        : (ownsHelper ? new WindowHelper() : null);
      s = new BrowserSession({
        profileId: id,
        profileBlocked: this.opts.profileBlocked,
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
        relay: this.relay,
        chromeDeps: this.opts.chromeDeps,
        execDeps: this.opts.execDeps,
        idleTimeoutMs: this.opts.idleTimeoutMs ?? IDLE_CLOSE_MS,
        onTabConflict: this.opts.onTabConflict,
        onLoginTabs: this.opts.onLoginTabs,
        cards: this.opts.cards,
        currentTurnUserId: this.opts.currentTurnUserId,
        interruptSession: this.opts.interruptSession,
        isSessionRunning: this.opts.isSessionRunning,
      });
      this.sessions.set(id, s);
    }
    return s;
  }

  /** 仅查看已有会话的页签快照，不能因查看列表而启动浏览器。 */
  allTabs(): BrowserProfileTabs[] {
    return this.list().map(({ id, name }) => {
      const session = this.sessions.get(id);
      if (!session?.status().running) return { id, name, running: false, tabs: [] };
      return { id, name, running: true, tabs: session.tabsMessage().tabs };
    });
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
    await this.opts.onProfileDeleted?.(id);
  }

  binPath(): string | null {
    return this.opts.install.binPath();
  }

  /** 把文本填入指定身份（默认身份）当前焦点输入框；未运行时抛 409，绝不自动启动 Chrome */
  insertTextAtFocus(text: string, profile?: string): Promise<{ host: string }> {
    if (this.opts.profilesOnly) throw new HttpError(422, '虚拟机浏览器不支持向焦点填入敏感信息');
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

  /** 委派结束或会话永久删除：释放该调用方在各身份里的页签与磁盘残留（不实例化未启动的身份） */
  async releaseCaller(caller: string): Promise<void> {
    if (!/^[A-Za-z0-9_.-]+$/.test(caller) || caller === USER_BROWSER_CALLER) return;
    await Promise.all(
      this.list().map(async (p) => {
        const active = this.sessions.get(p.id);
        if (active) {
          await active.releaseCaller(caller);
          return;
        }
        // 未实例化该身份时直接清理磁盘上的 owners 文件与 marker，不拉起 WindowHelper/BrowserSession
        const ownersFile = path.join(this.dataDir(), 'owners', `${p.id}.json`);
        if (fs.existsSync(ownersFile)) {
          const store = new TabOwnership({ filePath: ownersFile });
          try {
            store.load();
            for (const card of this.opts.cards?.pendingForCaller(caller, p.id) ?? []) {
              this.opts.cards?.finishUserCard(card);
            }
            store.release(caller);
            store.flush();
          } catch { /* ignore */ } finally {
            store.dispose();
          }
        }
        const sessionName = p.id === DEFAULT_PROFILE ? SESSION : `${SESSION}-${p.id}`;
        const marker = path.join(this.dataDir(), 'callers', `${sessionName}${CHILD_INFIX}${caller}`);
        try {
          fs.rmSync(marker, { force: true });
        } catch { /* ignore */ }
      }),
    );
  }

  /** 前端画面/状态连接；身份不存在时回一条错误再断开 */
  async attach(client: WebSocket, id: string | null, view: StreamView = 'full', sessionId?: string | null): Promise<void> {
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
    return s.attach(client, view, sessionId);
  }

  dispose(): void {
    for (const s of this.sessions.values()) s.dispose();
    this.relay.close();
  }
}
