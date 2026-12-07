// 内置浏览器：用 agent-browser 驱动 cosyee 专用的 Chrome（无界面，登录状态长期保存）。
// 支持多个「身份」：每个身份一个独立的 profile 目录和 agent-browser 会话（各自一个 Chrome，可同时运行），
// 同一个网站可以在不同身份里登录不同账号。
// 画面靠 agent-browser 自带的 stream（WebSocket 推 JPEG 帧、收鼠标键盘输入），本进程转发给前端；
// 视口 / 悬停 / 抓取元素走 CLI（每条约 100ms，主要是起进程；首次启动浏览器约 4s），打开地址直接走 CDP（见 open）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { WebSocket } from 'ws';
import type { BrowserHistoryItem, BrowserHover, BrowserMarks, BrowserProfile, BrowserProfileStatus, BrowserStatus } from '@cosyee/shared';
import { killTree, listProcesses, type ProcessInfo } from '../claude/bin.js';
import { cosyeeHome } from '../paths.js';
import { HttpError } from '../workspaces.js';
import type { BrowserInstall } from './install.js';
import { parseRawPick, pickScript, type RawPick } from './elements.js';
import { CHILD_INFIX } from './caller.js';
import { cdpCall, hasBackgroundTargets, isBackgroundTarget } from './cdpTab.js';
import { classifyOwned, pagesOf, shownChildTabs, tabsOfSession, targetInfosOf, type ChildTab, type RawTab } from './children.js';
import { searchHistory } from './history.js';
import { MarksStore, placeholderTitle, TARGET_ID, type LiveTab } from './marks.js';
import { chromeArgs } from './skill.js';
import { findChrome, LoginWindow, WINDOW_MARKER } from './window.js';

const NAMESPACE = 'cosyee';
const SESSION = 'cosyee';
/** 默认身份：沿用最早的 profile 目录和会话名，升级后原来的登录状态还在 */
export const DEFAULT_PROFILE = 'default';
const DEFAULT_NAME = '默认';
const MAX_PROFILES = 20;
const MAX_NAME = 32;
const CMD_TIMEOUT_MS = 30_000;
const OPEN_TIMEOUT_MS = 60_000;
const KEEPALIVE_MS = 5 * 60_000;
/** 页面跳转后隔多久去取标题（等页面加载出标题），还是占位就再等一轮 */
const TITLE_DELAYS_MS = [1500, 4000];
/** 前端可以发给浏览器的消息类型（其余丢弃） */
const INPUT_TYPES = new Set(['input_mouse', 'input_keyboard', 'input_touch', 'ack']);
const CLIENT_MSG_MAX = 64 * 1024;
/** 窗口模式期间面板和 Claude 的浏览器命令都要等窗口关掉 */
const WINDOW_BUSY = '这个身份正在独立的 Chrome 窗口里登录，在面板上点「登录完成」后会回到内置浏览器';
const PROFILE_CLEANUP_POLL_MS = 200;
const PROFILE_CLEANUP_TIMEOUT_MS = 5_000;
/** 有人在看面板时，多久刷新一次子代理的标签页 */
const CHILD_POLL_MS = 2_000;
const WATCH_DEBOUNCE_MS = 200;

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
  /** 数据目录（profile、UA、抓取的元素），默认 <cosyee 目录>/browser */
  dataDir?: () => string;
  namespace?: string;
  /** 固定给 agent-browser 的 HOME / USERPROFILE（默认取当前服务进程的 os.homedir()） */
  agentHome?: string;
  /** 仅测试注入：替换 execFile / 进程列举 / killTree / 读 pid */
  execDeps?: BrowserExecDeps;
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
 * - 跳过父进程为规范守护进程或当前服务进程（登录窗口）的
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
 * 传给 agent-browser 的 --profile：Windows 上统一成正斜杠，和包装脚本里的写法逐字一致；
 * 两边字符串不同时 agent-browser 会认为换了 profile 而重启浏览器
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

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(v)));

/** 只连本机的 CDP（地址来自 agent-browser） */
const LOCAL_CDP = /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//;
/** 连 CDP、接上页面的时限：超时就退回 CLI */
const CDP_CONNECT_MS = 5_000;
/** 导航发出后最多等服务器响应这么久；超时不算失败，页面照常继续加载 */
const CDP_NAV_WAIT_MS = 15_000;

/**
 * 用 CDP 让页面 targetId 跳到 url：Page.navigate 在服务器开始响应（或出错）时返回，不等整页 load。
 * 导航没发出去（连不上、接不上页面、命令被拒）返回 null，调用方改用别的方式；发出去了返回 Chrome 报的错误（没有就是 null）。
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

interface SessionOptions {
  install: BrowserInstall;
  namespace: string;
  /** agent-browser 会话名 */
  session: string;
  profileDir: string;
  /** 固定给 agent-browser 的 HOME / USERPROFILE */
  agentHome: string;
  /** 改好的 UA（各身份共用一份） */
  uaFile: string;
  /** 这个身份的收藏夹和固定的标签页 */
  marks: MarksStore;
  execDeps?: BrowserExecDeps;
  onTabConflict?: (info: TabConflictInfo) => void;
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

/**
 * 推流消息里的标签页信息：tabs 是整个列表，url 是活动页的主框架跳转（页面里点链接只有这条，没有 tabs）。
 * 画面帧很大，先按字符串粗筛再解析
 */
function tabsMessage(s: string): { tabs: ReturnType<typeof liveTabs> } | { url: string } | null {
  if (s.length > 64 * 1024 || !/"type":\s*"(tabs|url)"/.test(s)) return null;
  try {
    const m = JSON.parse(s) as { type?: unknown; tabs?: unknown; url?: unknown };
    if (m.type === 'tabs') return { tabs: liveTabs(m.tabs) };
    if (m.type === 'url' && typeof m.url === 'string') return { url: m.url };
  } catch { /* 不是 JSON */ }
  return null;
}

/** ws://127.0.0.1:端口/devtools/browser/… → http://127.0.0.1:端口 */
export function cdpHttpBase(cdpUrl: string): string {
  const u = new URL(cdpUrl);
  return `http://${u.host}`;
}

/**
 * Chrome 写在 profile 目录里的 DevToolsActivePort：首行端口，第二行 /devtools/browser/<uuid>。
 * agent-browser 守护进程卡死时 CLI 拿不到 cdp-url，但 Chrome 本身还活着，用它拼出调试地址。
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
  // 端口可能是上次运行留下的：确认是这个 Chrome 在响应，否则交给下一轮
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

/** 一个身份对应的浏览器：命令串行执行，画面推流转发给前端 */
export class BrowserSession {
  private queue: Promise<unknown> = Promise.resolve();
  private started = false;
  private ua: string | null = null;
  private lastViewport = '';
  /** 推流里最后看到的活动标签页：换了就把视口重设一遍（新开的标签页不一定沿用视口） */
  private activeTab: string | null = null;
  /**
   * 标签页标题：agent-browser 的 tabs 消息里标题一直是去掉协议的地址，url 消息不带标题，
   * 所以另外从 Chrome 的 DevTools 列表（/json/list）取，用 cosyee_titles 消息推给面板
   */
  private titlesTimer: NodeJS.Timeout | null = null;
  private cdpHttp: string | null = null;
  private cdpLookupAt = 0;
  private hoverBusy = false;
  private hoverNext: { x: number; y: number; resolve: (v: BrowserHover | null) => void } | null = null;
  private clients = new Set<WebSocket>();
  private keepalive: NodeJS.Timeout | null = null;
  private last: { url: string | null; title: string | null } = { url: null, title: null };
  /** 登录窗口（窗口模式）；为 null 时用无界面浏览器 */
  private win: LoginWindow | null = null;
  /** 窗口关掉后是否切回无界面并打开最后的地址（停止 / 删除身份时不切） */
  private restoreAfterWindow = true;
  /** 子代理会话的标签页归属（targetId → 子会话名）、面板上显示的子代理标签、主会话自己的标签页 */
  private owned = new Map<string, string>();
  private childTabs: ChildTab[] = [];
  private mainTabs: RawTab[] = [];
  private childSig = '';
  private childTimer: NodeJS.Timeout | null = null;
  private childBusy = false;
  private childAgain = false;
  private hasChildren = false;
  /** 面板正在看的子会话（null = 主会话） */
  private viewing: string | null = null;
  private retargets = new Set<() => void>();
  /** 主会话最后一个不属于子代理的活动页（子代理弹窗被主会话接管时切回它） */
  private lastMain: string | null = null;
  /** 上一次已通知的标签页冲突（targetId|owner），状态恢复后清空 */
  private lastConflict = '';

  /** 浏览器级 CDP 连接：订阅 Target.targetCreated，子代理页被主会话接管时立刻触发守护 */
  private watchWs: WebSocket | null = null;
  private watchUrl: string | null = null;
  private watchDebounce: NodeJS.Timeout | null = null;

  constructor(private readonly opts: SessionOptions) {
    // 子代理守护不依赖面板：定时看登记目录，没有子会话时不跑任何命令
    this.startChildPoll();
  }

  inWindow(): boolean {
    return this.win !== null;
  }

  /** 是否处于「窗口登录」模式 */
  isWindowMode(): boolean {
    return this.inWindow();
  }

  /** 程序路径（写进元素描述，让 Claude 能接着操作同一个浏览器） */
  binPath(): string | null {
    return this.opts.install.binPath();
  }

  /** 正在看画面的窗口数 */
  busy(): number {
    return this.clients.size;
  }

  /** 启动参数：每条命令都要一致，否则 agent-browser 会重启浏览器 */
  private launchArgs(withUa: boolean): string[] {
    return [
      '--namespace', this.opts.namespace,
      '--session', this.opts.session,
      '--profile', agentProfilePath(this.opts.profileDir),
      '--idle-timeout', '1h',
      '--args', chromeArgs(withUa ? this.ua : null),
    ];
  }

  private baseArgs(withUa: boolean): string[] {
    return ['--json', ...this.launchArgs(withUa)];
  }

  /** 跑一条命令，返回 data；失败抛 HttpError(502)；遇 profile 占用（exit code 21）时清理外来进程后重试一次 */
  private async exec(args: string[], timeoutMs = CMD_TIMEOUT_MS, withUa = true): Promise<Record<string, unknown>> {
    const bin = this.binPath();
    if (!bin) throw new HttpError(409, '内置浏览器未安装，请在浏览器面板或客户端「本机服务」里安装');
    fs.mkdirSync(this.opts.profileDir, { recursive: true, mode: 0o700 });
    try {
      return await this.execOnce(bin, args, timeoutMs, withUa);
    } catch (e) {
      if (!(e instanceof HttpError) || !isProfileInUseError(e.message) || this.inWindow()) throw e;
      const cleaned = await this.cleanupForeignProfileHolders();
      if (!cleaned) throw e;
      return this.execOnce(bin, args, timeoutMs, withUa);
    }
  }

  private execOnce(bin: string, args: string[], timeoutMs: number, withUa: boolean, argv?: string[]): Promise<Record<string, unknown>> {
    const runFile = this.opts.execDeps?.execFile ?? execFile;
    return new Promise((resolve, reject) => {
      runFile(
        bin,
        argv ?? [...this.baseArgs(withUa), ...args],
        {
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          env: agentBrowserEnv(this.opts.agentHome),
        },
        (err, stdout) => {
          type Out = { success?: unknown; data?: unknown; error?: unknown };
          let j: Out | null = null;
          try {
            j = JSON.parse(String(stdout).trim().split('\n').pop() ?? '') as Out;
          } catch { /* 下面按失败处理 */ }
          if (j && j.success === true) {
            this.started = true;
            return resolve((j.data && typeof j.data === 'object' ? j.data : {}) as Record<string, unknown>);
          }
          const msg = j && typeof j.error === 'string' && j.error ? j.error : err ? err.message : '没有输出';
          reject(new HttpError(502, `浏览器命令失败：${msg.split('\n')[0]!.slice(0, 300)}`));
        },
      );
    });
  }

  private daemonPidFile(): string {
    return path.join(this.opts.agentHome, '.agent-browser', 'namespaces', this.opts.namespace, 'run', `${this.opts.session}.pid`);
  }

  /** 清理占用当前身份 profile 的外来进程（分裂守护进程或孤儿 Chrome）；实际执行了清理则返回 true */
  private async cleanupForeignProfileHolders(): Promise<boolean> {
    if (this.inWindow()) return false;
    const deps = this.opts.execDeps;
    const listProcs = deps?.listProcesses ?? listProcesses;
    const kill = deps?.killTree ?? killTree;
    const readPid = deps?.readDaemonPid ?? readDaemonPid;
    const wait = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const currentPid = deps?.currentPid ?? process.pid;
    const pollIntervalMs = deps?.pollIntervalMs ?? PROFILE_CLEANUP_POLL_MS;
    const pollTimeoutMs = deps?.pollTimeoutMs ?? PROFILE_CLEANUP_TIMEOUT_MS;

    const canonicalDaemonPid = readPid(this.daemonPidFile());
    const procs = await listProcs();
    const { killPids, chromePids } = findForeignProfileKillTargets(procs, {
      profileDir: this.opts.profileDir,
      canonicalDaemonPid,
      currentPid,
    });
    if (killPids.length === 0) return false;

    console.warn(
      `[browser] 身份 ${this.opts.session} profile 被外来进程占用 (exit 21)，清理 PID=${killPids.join(',')}（Chrome=${chromePids.join(',')}）后重试`,
    );
    for (const pid of killPids) kill(pid);

    const watchPids = new Set<number>([...killPids, ...chromePids]);
    const deadline = Date.now() + pollTimeoutMs;
    while (Date.now() < deadline) {
      await wait(pollIntervalMs);
      const latest = await listProcs();
      if (latest.length === 0 || !latest.some((p) => watchPids.has(p.pid))) break;
    }
    return true;
  }

  /** 串行执行（同一个会话上的命令互不打断） */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => { /* 不影响后面的命令 */ });
    return p;
  }

  /**
   * 无界面 Chrome 的 UA 带 HeadlessChrome，不少网站会拦。首次运行读出真实 UA 改成 Chrome 存下来，
   * 之后每条命令都通过 Chrome 的 --user-agent 启动参数（拼在 --args 里）固定传入（值一变 agent-browser 就会重启浏览器，所以必须固定）。
   */
  private async ensureUa(): Promise<void> {
    if (this.ua) return;
    const file = this.opts.uaFile;
    try {
      const s = fs.readFileSync(file, 'utf8').trim();
      if (s && s.length < 500 && !/[\r\n]/.test(s)) {
        this.ua = s;
        return;
      }
    } catch { /* 没有：现读 */ }
    const d = await this.exec(['eval', '-b', Buffer.from('navigator.userAgent').toString('base64')], OPEN_TIMEOUT_MS, false);
    const real = typeof d.result === 'string' ? d.result : '';
    if (!real) return;
    const ua = real.replace(/HeadlessChrome\//g, 'Chrome/');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, ua + '\n', { mode: 0o600 });
    this.ua = ua;
  }

  private async run(args: string[], timeoutMs = CMD_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (this.win) throw new HttpError(409, WINDOW_BUSY);
    await this.ensureUa();
    return this.exec(args, timeoutMs);
  }

  private async evalJs(js: string): Promise<unknown> {
    const d = await this.run(['eval', '-b', Buffer.from(js, 'utf8').toString('base64')]);
    return d.result;
  }

  private remember(d: Record<string, unknown>): void {
    if (typeof d.url === 'string') this.last.url = d.url;
    if (typeof d.title === 'string') this.last.title = d.title;
  }

  status(): { running: boolean; window: boolean; url: string | null; title: string | null; viewers: number } {
    // started 只在面板启动过的进程里为 true；服务重启后 daemon / Chrome 还在跑，按「进程在」算运行中
    return { running: this.started || this.mainAlive(), window: this.win !== null, url: this.last.url, title: this.last.title, viewers: this.clients.size };
  }

  /**
   * 切到窗口模式：关掉无界面 Chrome，用同一个 profile 打开有界面的 Chrome（见 window.ts），带上当前地址。
   * 用户点「登录完成」（或自己退出 Chrome）后切回无界面，打开窗口里最后停留的地址。
   */
  openWindow(): Promise<void> {
    return this.serial(async () => {
      if (this.win) return;
      const chrome = findChrome();
      if (!chrome) throw new HttpError(409, '没有找到 Google Chrome：登录窗口需要本机装有 Chrome');
      if (this.started) {
        try {
          this.remember(await this.run(['get', 'url']));
        } catch { /* 用记下的地址 */ }
      }
      const url = this.last.url;
      const w = new LoginWindow(chrome, this.opts.profileDir);
      this.win = w;
      this.restoreAfterWindow = true;
      for (const c of this.clients) {
        if (c.readyState === WebSocket.OPEN) c.send(JSON.stringify({ type: 'cosyee_window' }));
        c.close(1000, 'window');
      }
      // 不看 started：服务重启后 agent-browser 的后台进程和无界面 Chrome 还在，started 却是 false。没在运行时 close 也是成功
      await this.exec(['close'], CMD_TIMEOUT_MS).catch(() => ({}));
      this.started = false;
      this.cdpHttp = null;
      this.lastViewport = '';
      try {
        await w.start(url);
      } catch (e) {
        this.win = null;
        throw new HttpError(502, `打开登录窗口失败：${e instanceof Error ? e.message : String(e)}`);
      }
      void w.done.then(async (last) => {
        if (this.win !== w) return;
        this.win = null;
        if (last) this.last = { url: last, title: null };
        if (this.restoreAfterWindow && last) await this.open(last).catch(() => { /* 面板重连时会再启动 */ });
      });
    });
  }

  /** 「登录完成」：正常关掉登录窗口（Cookie 写盘），等切回无界面 */
  async closeWindow(): Promise<void> {
    const w = this.win;
    if (!w) return;
    await w.close();
    await w.done;
  }

  /** 启动（或复用）浏览器，确保画面推流已开，返回推流端口 */
  streamPort(): Promise<number> {
    return this.serial(async () => {
      let d = await this.run(['stream', 'status'], OPEN_TIMEOUT_MS);
      if (d.enabled !== true) d = await this.run(['stream', 'enable']);
      if (d.port === undefined) d = await this.run(['stream', 'status']);
      const port = Number(d.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new HttpError(502, '浏览器画面推流没有开启');
      return port;
    });
  }

  /**
   * 打开地址。agent-browser 的 open 要等整页 load 才返回（慢的网站好几秒），期间排队的视口、后退等命令都被堵住，
   * 所以优先直接用 CDP 的 Page.navigate 跳转：服务器开始响应就返回，加载过程照常推画面。连不上 CDP 时退回 CLI 的 open。
   */
  async open(input: string): Promise<{ url: string | null; title: string | null }> {
    this.setViewing(null);
    const url = normalizeUrl(input);
    const viaCli = () =>
      this.serial(async () => {
        this.remember(await this.run(['open', '--', url], OPEN_TIMEOUT_MS));
        return { ...this.last };
      });
    // 只有查活动页和 CDP 地址在队列里（各约 10ms），跳转本身不占队列
    const target = await this.serial(() => this.cdpTarget()).catch(() => null);
    if (!target) return viaCli();
    return this.navigate(target, url, viaCli);
  }

  /** 让指定的标签页跳到 url（已规范化）；CDP 没发出去时调 fallback */
  private async navigate(
    target: { cdpUrl: string; targetId: string },
    url: string,
    fallback: () => Promise<{ url: string | null; title: string | null }>,
  ): Promise<{ url: string | null; title: string | null }> {
    const r = await cdpNavigate(target.cdpUrl, target.targetId, url);
    if (!r) return fallback();
    this.last = { url, title: null };
    // ERR_ABORTED：被紧接着的另一次跳转顶掉了，不算失败
    if (r.errorText && !/ERR_ABORTED/.test(r.errorText)) throw new HttpError(502, `打开失败：${r.errorText.slice(0, 200)}`);
    return { ...this.last };
  }

  private async fetchCdpUrl(): Promise<string | null> {
    const cdpUrl = (await this.run(['get', 'cdp-url'], OPEN_TIMEOUT_MS)).cdpUrl;
    return typeof cdpUrl === 'string' && LOCAL_CDP.test(cdpUrl) ? cdpUrl : null;
  }

  /** 读不到 CLI 的 cdp 地址时，直接从 Chrome 写的 DevToolsActivePort 拼：首行端口，第二行 /devtools/browser/<uuid> */
  private devToolsCdpUrl(): Promise<string | null> {
    return cdpUrlFromDevTools(path.join(this.opts.profileDir, 'DevToolsActivePort'));
  }

  /** 浏览器级 CDP WebSocket 地址（仅允许本机）；浏览器未运行时会先启动 */
  cdpUrl(): Promise<string> {
    return this.serial(async () => {
      if (!this.started) await this.run(['tab', 'list'], OPEN_TIMEOUT_MS);
      const url = (await this.fetchCdpUrl().catch(() => null)) ?? (await this.devToolsCdpUrl());
      if (!url) throw new HttpError(502, '无法获取浏览器 CDP 地址');
      return url;
    });
  }

  /** 读取当前身份的全部 Cookie（走浏览器级 CDP Storage.getCookies，确保 httpOnly / expires 齐全） */
  async cookies(): Promise<BrowserCookie[]> {
    const url = await this.cdpUrl();
    const res = await cdpCall<{ cookies?: unknown }>(url, 'Storage.getCookies');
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

  /** 读取浏览器 UA：优先读 <dataDir>/ua.txt，没有则通过 CDP Browser.getVersion 获取 */
  async userAgent(): Promise<string | null> {
    try {
      const s = fs.readFileSync(this.opts.uaFile, 'utf8').trim();
      if (s && s.length < 500 && !/[\r\n]/.test(s)) return s;
    } catch { /* 没有 ua.txt：改走 CDP */ }
    if (this.ua) return this.ua;
    try {
      const url = await this.cdpUrl();
      if (this.ua) return this.ua;
      const res = await cdpCall<{ userAgent?: unknown }>(url, 'Browser.getVersion');
      const ua = typeof res.userAgent === 'string' ? res.userAgent.trim() : '';
      return ua ? ua.replace(/HeadlessChrome\//g, 'Chrome/') : null;
    } catch {
      return null;
    }
  }

  /** 活动页的 targetId 和浏览器的 CDP 地址（tab list 会在浏览器没启动时先启动它） */
  private async cdpTarget(): Promise<{ cdpUrl: string; targetId: string } | null> {
    const tabs = (await this.run(['tab', 'list'], OPEN_TIMEOUT_MS)).tabs;
    const list = Array.isArray(tabs) ? (tabs as Record<string, unknown>[]) : [];
    const isUserPage = (t: Record<string, unknown> | undefined): boolean =>
      !!t && t.type === 'page' && typeof t.targetId === 'string' && !!t.targetId && !isBackgroundTarget(t.targetId);
    const active = list.find((t) => isUserPage(t) && t.active === true) ?? list.find((t) => isUserPage(t));
    const targetId = active?.targetId;
    if (typeof targetId !== 'string' || !targetId) return null;
    const cdpUrl = await this.fetchCdpUrl();
    if (!cdpUrl) return null;
    this.cdpHttp = cdpHttpBase(cdpUrl);
    return { cdpUrl, targetId };
  }

  /** 所有标签页（tab list 会在浏览器没启动时先启动它） */
  listTabs(): Promise<LiveTab[]> {
    return this.serial(async () => liveTabs((await this.run(['tab', 'list'], OPEN_TIMEOUT_MS)).tabs));
  }

  /**
   * 新标签页（成为活动页）。tab new 带地址时要等整页加载完才返回，所以先开空白页，再用 CDP 让这个标签页跳过去。
   * 返回新标签页的 targetId
   */
  async newTab(input?: string): Promise<string> {
    this.setViewing(null);
    const url = input ? normalizeUrl(input) : null;
    const { targetId, cdpUrl } = await this.serial(async () => {
      const d = await this.run(['tab', 'new'], OPEN_TIMEOUT_MS);
      const id = typeof d.targetId === 'string' && TARGET_ID.test(d.targetId) ? d.targetId : null;
      if (!id) throw new HttpError(502, '新建标签页失败');
      const cdp = url ? (await this.run(['get', 'cdp-url'])).cdpUrl : null;
      const cdpUrl = typeof cdp === 'string' && LOCAL_CDP.test(cdp) ? cdp : null;
      if (cdpUrl) this.cdpHttp = cdpHttpBase(cdpUrl);
      return { targetId: id, cdpUrl };
    });
    if (url) {
      const viaCli = () =>
        this.serial(async () => {
          await this.run(['tab', targetId]);
          this.remember(await this.run(['open', '--', url], OPEN_TIMEOUT_MS));
          return { ...this.last };
        });
      if (cdpUrl) await this.navigate({ cdpUrl, targetId }, url, viaCli);
      else await viaCli();
    }
    return targetId;
  }

  /** 切到标签页 */
  switchTab(targetId: string): Promise<void> {
    if (!TARGET_ID.test(targetId)) return Promise.reject(new HttpError(400, '标签页无效'));
    // 子代理的标签页：只切面板看的画面，不动子会话（它绑定的标签页不能被换掉）
    const child = this.childTabs.find((t) => t.targetId === targetId);
    if (child) {
      this.setViewing(child.session);
      return Promise.resolve();
    }
    this.setViewing(null);
    return this.serial(async () => {
      this.remember(await this.run(['tab', targetId]));
    });
  }

  /** 关掉标签页；是最后一个时先开一个空白页（浏览器里总要留一个标签页） */
  closeTab(targetId: string): Promise<void> {
    if (!TARGET_ID.test(targetId)) return Promise.reject(new HttpError(400, '标签页无效'));
    if (this.owned.has(targetId)) return Promise.reject(new HttpError(409, '这是子代理正在使用的标签页，委派结束后会自动关闭'));
    return this.serial(async () => {
      const tabs = liveTabs((await this.run(['tab', 'list'], OPEN_TIMEOUT_MS)).tabs);
      if (!tabs.some((t) => t.targetId === targetId)) return;
      if (tabs.length <= 1) await this.run(['tab', 'new']);
      await this.run(['tab', 'close', targetId]);
    });
  }

  nav(action: 'back' | 'forward' | 'reload'): Promise<void> {
    return this.serial(async () => {
      try {
        this.remember(await this.run([action]));
      } catch (e) {
        // 后退 / 前进时页面换了，agent-browser 会报「target navigated or closed」，实际已经成功
        if (!(e instanceof Error && /navigated or closed/i.test(e.message))) throw e;
      }
    });
  }

  /** 视口跟随前端面板大小；scale 是设备像素比（高分屏画面才清楚） */
  viewport(width: number, height: number, scale: number): Promise<void> {
    const w = clamp(width, 320, 3840);
    const h = clamp(height, 240, 2160);
    const s = scale >= 1.5 ? 2 : 1;
    const key = `${w}x${h}@${s}`;
    if (key === this.lastViewport) return Promise.resolve();
    return this.serial(async () => {
      await this.run(['set', 'viewport', '--', String(w), String(h), String(s)]);
      this.lastViewport = key;
    });
  }

  /** 按记下的视口再设一遍（切换 / 新开标签页之后） */
  private reapplyViewport(): void {
    const m = /^(\d+)x(\d+)@(\d)$/.exec(this.lastViewport);
    if (!m || this.win) return;
    void this.serial(() => this.run(['set', 'viewport', '--', m[1], m[2], m[3]])).catch(() => { /* 下次面板改大小时再设 */ });
  }

  /** 抓取模式悬停：返回指针下元素的矩形；只保留一个进行中的请求，新的顶掉旧的 */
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
          const r = parseRawPick(await this.serial(() => this.evalJs(pickScript(x, y, true))));
          resolve(r ? { rect: r.rect, label: r.label } : null);
        } catch {
          resolve(null);
        }
      }
    } finally {
      this.hoverBusy = false;
    }
  }

  /** 抓取 (x, y) 处的元素 */
  pick(x: number, y: number): Promise<RawPick> {
    return this.serial(async () => {
      const raw = parseRawPick(await this.evalJs(pickScript(x, y, false)));
      if (!raw) throw new HttpError(404, '这个位置没有元素');
      this.last.url = raw.url;
      this.last.title = raw.title;
      return raw;
    });
  }

  /** 关闭浏览器（更新程序前、停止或删除身份时调用） */
  async close(): Promise<void> {
    for (const c of this.clients) c.close(1001, 'closing');
    if (this.win) {
      this.restoreAfterWindow = false;
      await this.closeWindow();
    }
    if (!this.started || !this.binPath()) return;
    await this.serial(() => this.exec(['close'], CMD_TIMEOUT_MS).catch(() => ({})));
    this.started = false;
    this.cdpHttp = null;
    this.lastViewport = '';
  }

  /** 前端画面连接：接到 agent-browser 的推流上，双向转发（前端只能发输入类消息） */
  async attach(client: WebSocket): Promise<void> {
    if (this.win) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: 'cosyee_window' }));
        client.close(1000, 'window');
      }
      return;
    }
    this.clients.add(client);
    this.syncKeepalive();
    let upstream: WebSocket | null = null;
    let done = false;
    let retarget: () => void = () => {};
    const cleanup = (): void => {
      if (done) return;
      done = true;
      this.clients.delete(client);
      this.retargets.delete(retarget);
      this.syncKeepalive();
      this.syncChildPoll();
      upstream?.close();
      if (client.readyState === WebSocket.OPEN) client.close();
    };
    client.on('close', cleanup);
    client.on('error', cleanup);
    let gen = 0;
    const connect = async (): Promise<void> => {
      const my = ++gen;
      const old = upstream;
      upstream = null;
      old?.close();
      let port: number;
      try {
        port = this.viewing ? await this.childStreamPort(this.viewing) : await this.streamPort();
      } catch (e) {
        if (my !== gen || done) return;
        if (this.viewing) {
          // 子会话的画面开不起来：退回主会话
          this.setViewing(null);
          return;
        }
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: 'cosyee_error', message: e instanceof Error ? e.message : String(e) }));
        }
        return cleanup();
      }
      if (my !== gen || done) return;
      if (client.readyState !== WebSocket.OPEN) return cleanup();
      const up = new WebSocket(`ws://127.0.0.1:${port}/?maxFps=30&pacing=ack`, { maxPayload: 32 * 1024 * 1024 });
      upstream = up;
      const child = this.viewing !== null;
      up.on('message', (data, isBinary) => {
        if (up !== upstream) return;
        if (isBinary) {
          if (client.readyState === WebSocket.OPEN) client.send(data, { binary: true });
          return;
        }
        const raw = String(data);
        // 看子会话时：它的 tabs / url 消息是整个浏览器的，不转发（标签栏由 cosyee_children 消息带）
        if (child && tabsMessage(raw)) return;
        if (!child) this.noteMainTabs(raw);
        // 后台标签（视频理解等临时开的）和子代理的标签不给前端看，也不记到固定页签上
        const s = hasBackgroundTargets() || this.owned.size > 0 ? filterStreamTabsMessage(raw, (id) => this.owned.has(id)) : raw;
        if (client.readyState === WebSocket.OPEN) client.send(s, { binary: false });
        if (!child) this.trackTabs(s);
      });
      up.on('close', () => up === upstream && cleanup());
      up.on('error', () => up === upstream && cleanup());
    };
    retarget = (): void => {
      if (!done) void connect();
    };
    this.retargets.add(retarget);
    this.startChildPoll();
    client.on('message', (data, isBinary) => {
      if (isBinary || !upstream || upstream.readyState !== WebSocket.OPEN) return;
      const s = String(data);
      if (s.length > CLIENT_MSG_MAX) return;
      let m: unknown;
      try {
        m = JSON.parse(s);
      } catch {
        return;
      }
      if (!m || typeof m !== 'object' || !INPUT_TYPES.has(String((m as { type?: unknown }).type))) return;
      upstream.send(s);
    });
    await connect();
    if (!done && this.childTabs.length > 0 && client.readyState === WebSocket.OPEN) client.send(this.childrenMessage());
  }

  // ───── 委派子代理的浏览器会话（见 children.ts）─────

  private callersDir(): string {
    return path.join(path.dirname(this.opts.uaFile), 'callers');
  }

  /** 包装脚本登记过的子会话名（<会话>-c-<调用方>） */
  private childSessions(): string[] {
    const prefix = `${this.opts.session}${CHILD_INFIX}`;
    try {
      return fs.readdirSync(this.callersDir()).filter((n) => n.startsWith(prefix) && n.length > prefix.length && /^[A-Za-z0-9_-]+$/.test(n));
    } catch {
      return [];
    }
  }

  private callerOf(session: string): string {
    return session.slice(this.opts.session.length + CHILD_INFIX.length);
  }

  private childMarker(session: string): string {
    return path.join(this.callersDir(), session);
  }

  /** 子会话的后台进程还在（没在的不能再发命令：会重新起一个会话） */
  private childAlive(session: string): boolean {
    const pid = (this.opts.execDeps?.readDaemonPid ?? readDaemonPid)(path.join(path.dirname(this.daemonPidFile()), `${session}.pid`));
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** 在子会话里跑命令（附着参数和包装脚本一致，免得 agent-browser 当成换了启动参数） */
  private execChild(session: string, cdpUrl: string, args: string[], timeoutMs = CMD_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const bin = this.binPath();
    if (!bin) return Promise.reject(new HttpError(409, '内置浏览器未安装'));
    const argv = ['--json', '--namespace', this.opts.namespace, '--session', session, '--cdp', cdpUrl, '--pin-tab', ...args];
    return this.execOnce(bin, args, timeoutMs, false, argv);
  }

  private async childStreamPort(session: string): Promise<number> {
    const cdpUrl = await this.serial(() => this.fetchCdpUrl());
    if (!cdpUrl || !this.childAlive(session)) throw new HttpError(502, '子代理的浏览器会话已经结束');
    let d = await this.execChild(session, cdpUrl, ['stream', 'status']);
    if (d.enabled !== true) d = await this.execChild(session, cdpUrl, ['stream', 'enable']);
    if (d.port === undefined) d = await this.execChild(session, cdpUrl, ['stream', 'status']);
    const port = Number(d.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new HttpError(502, '子代理的浏览器画面推流没有开启');
    return port;
  }

  /** 给前端的子代理标签页消息：viewing 非空时前端的主会话标签都不是活动页，main 是主会话自己的标签页（看子会话时推流不再带它） */
  private childrenMessage(): string {
    return JSON.stringify({
      type: 'cosyee_children',
      viewing: this.viewing,
      tabs: this.childTabs.map((t) => ({ targetId: t.targetId, url: t.url, title: t.title, active: t.session === this.viewing, session: t.session, caller: t.caller })),
      ...(this.viewing ? { main: this.mainTabs.map((t) => ({ ...t, active: false })) } : {}),
    });
  }

  private broadcastChildren(): void {
    const sig = this.childrenMessage();
    if (sig === this.childSig) return;
    this.childSig = sig;
    for (const c of this.clients) if (c.readyState === WebSocket.OPEN) c.send(sig);
  }

  /** 切换面板正在看的会话（null = 主会话）；所有连着的窗口把画面接到对应的推流上 */
  private setViewing(session: string | null): void {
    if (this.viewing === session) return;
    this.viewing = session;
    for (const r of this.retargets) r();
    this.broadcastChildren();
  }

  /** 推流里主会话的标签页变了：活动页换了而且不是已知的子代理页，可能是子代理弹窗被主会话接管，马上查一次 */
  private noteMainTabs(raw: string): void {
    if (!this.hasChildren) return;
    const msg = tabsMessage(raw);
    if (!msg || !('tabs' in msg)) return;
    const active = msg.tabs.find((t) => t.active)?.targetId;
    if (active && !this.owned.has(active) && active !== this.lastMain) void this.refreshChildren();
  }

  private startChildPoll(): void {
    if (this.childTimer) return;
    this.childTimer = setInterval(() => void this.refreshChildren(), CHILD_POLL_MS);
    this.childTimer.unref?.();
  }

  /** 守护定时器常驻（没有子会话时每轮只读一次登记目录），不再随面板连接停止 */
  private syncChildPoll(): void {
    this.startChildPoll();
  }

  /** 主会话的后台进程在跑（面板没 start 过也算：服务重启后 daemon 仍在） */
  private mainAlive(): boolean {
    if (this.started) return true;
    const pid = (this.opts.execDeps?.readDaemonPid ?? readDaemonPid)(this.daemonPidFile());
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** 连浏览器 CDP 订阅 page 创建事件；已连着同一地址就不动 */
  private ensureWatch(cdpUrl: string): void {
    if (this.watchWs && this.watchUrl === cdpUrl) return;
    this.stopWatch();
    let ws: WebSocket;
    try {
      ws = new WebSocket(cdpUrl, { perMessageDeflate: false });
    } catch {
      return;
    }
    this.watchWs = ws;
    this.watchUrl = cdpUrl;
    const drop = (): void => {
      if (this.watchWs === ws) {
        this.watchWs = null;
        this.watchUrl = null; // 下一轮轮询会重连
      }
    };
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Target.setDiscoverTargets', params: { discover: true } })));
    ws.on('message', (data) => {
      let m: { method?: unknown; params?: { targetInfo?: { type?: unknown } } };
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (m.method !== 'Target.targetCreated' || m.params?.targetInfo?.type !== 'page') return;
      // 稍等一下，让子会话先完成 pin 再判断
      if (this.watchDebounce) clearTimeout(this.watchDebounce);
      this.watchDebounce = setTimeout(() => {
        this.watchDebounce = null;
        void this.refreshChildren();
      }, WATCH_DEBOUNCE_MS);
      this.watchDebounce.unref?.();
    });
    ws.on('close', drop);
    ws.on('error', () => {
      drop();
      ws.terminate();
    });
  }

  private stopWatch(): void {
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    this.watchDebounce = null;
    const ws = this.watchWs;
    this.watchWs = null;
    this.watchUrl = null;
    if (!ws) return;
    ws.removeAllListeners('message');
    ws.on('error', () => { /* 关闭中忽略 */ });
    if (ws.readyState === WebSocket.OPEN) ws.close();
    else ws.terminate();
  }

  /**
   * 刷新子代理标签页：归属、面板标签、弹窗被主会话接管时切回原来的活动页。
   * 没有子会话时什么命令都不跑；浏览器没启动时不去启动它
   */
  private async refreshChildren(): Promise<void> {
    if (this.childBusy) {
      this.childAgain = true;
      return;
    }
    this.childBusy = true;
    try {
      const sessions = this.childSessions();
      this.hasChildren = sessions.length > 0;
      const live = sessions.filter((s) => this.childAlive(s));
      for (const s of sessions) if (!live.includes(s)) fs.rmSync(this.childMarker(s), { force: true }); // 会话已经没了
      if (live.length === 0) {
        this.stopWatch();
        this.applyChildren([], [], new Map());
        return;
      }
      if (this.win || !this.mainAlive()) return;
      const cdpUrl = (await this.serial(() => this.fetchCdpUrl().catch(() => null))) ?? (await this.devToolsCdpUrl());
      if (!cdpUrl) return;
      this.ensureWatch(cdpUrl);
      this.cdpHttp = cdpHttpBase(cdpUrl);
      const main = pagesOf((await this.serial(() => this.run(['tab', 'list'], OPEN_TIMEOUT_MS))).tabs).filter((t) => !isBackgroundTarget(t.targetId));
      const lists = new Map<string, RawTab[]>();
      await Promise.all(
        live.map(async (s) => {
          try {
            lists.set(s, pagesOf((await this.execChild(s, cdpUrl, ['tab', 'list'])).tabs));
          } catch { /* 这一轮读不到：下一轮再说 */ }
        }),
      );
      const targets = targetInfosOf((await cdpCall<{ targetInfos?: unknown }>(cdpUrl, 'Target.getTargets')).targetInfos);
      const owned = classifyOwned(this.owned, new Set(main.map((t) => t.targetId)), lists, targets, this.mainKeep());
      const shown = shownChildTabs(owned, lists, targets, (s) => this.callerOf(s));
      // 子代理页面里 target=_blank 弹出的新标签页会被主会话接管成它的活动页（面板画面被切走）：切回原来的
      const active = main.find((t) => t.active)?.targetId;
      const owner = active ? owned.get(active) : undefined;
      const back =
        active && owned.has(active)
          ? this.lastMain && main.some((t) => t.targetId === this.lastMain && !owned.has(t.targetId))
            ? this.lastMain
            : main.find((t) => !owned.has(t.targetId))?.targetId
          : undefined;
      if (active && owner) {
        if (back) {
          this.lastConflict = '';
          await this.serial(() => this.run(['tab', back])).catch(() => { /* 切不回去：下一轮再试 */ });
        } else {
          // 没有可切回的页面（整窗只剩子代理的页）才上报；能自动切回属于正常流程，不打扰用户
          const key = `${active}|${owner}`;
          if (key !== this.lastConflict) {
            this.lastConflict = key;
            const tab = main.find((t) => t.targetId === active);
            try {
              this.opts.onTabConflict?.({
                session: this.opts.session,
                owner,
                caller: this.callerOf(owner),
                targetId: active,
                ...(tab?.url ? { url: tab.url } : {}),
                ...(tab?.title ? { title: tab.title } : {}),
                at: Date.now(),
              });
            } catch { /* 上报异常不影响接管切回 */ }
          }
        }
      } else {
        this.lastConflict = '';
        if (active) this.lastMain = active;
      }
      this.applyChildren(shown, main.filter((t) => !owned.has(t.targetId)), owned);
    } catch { /* 浏览器忙或已退出：保持上一轮的结果 */ } finally {
      this.childBusy = false;
      if (this.childAgain) {
        this.childAgain = false;
        void this.refreshChildren();
      }
    }
  }

  private mainKeep(): Set<string> {
    return this.lastMain ? new Set([this.lastMain]) : new Set();
  }

  private applyChildren(shown: ChildTab[], main: RawTab[], owned: Map<string, string>): void {
    this.owned = owned;
    this.childTabs = shown;
    this.mainTabs = main;
    if (this.viewing && !shown.some((t) => t.session === this.viewing)) this.setViewing(null);
    this.broadcastChildren();
  }

  /**
   * 委派结束：关掉这个调用方的子会话开的全部标签页（含它弹出的），再关会话。没登记过（没用过浏览器）什么都不做。
   * 标签页走 CDP /json/close 关：对附着会话执行 close 只会结束会话、不会关它开的标签页
   */
  async releaseCaller(caller: string): Promise<void> {
    const session = `${this.opts.session}${CHILD_INFIX}${caller}`;
    const marker = this.childMarker(session);
    if (!/^[A-Za-z0-9_-]+$/.test(caller) || !fs.existsSync(marker)) return;
    try {
      if (this.childAlive(session)) {
        let cdpUrl: string | null = null;
        try {
          cdpUrl = (await this.serial(() => this.fetchCdpUrl().catch(() => null))) ?? (await this.devToolsCdpUrl()); // get cdp-url 不会启动浏览器
        } catch { /* 主会话浏览器已退出 */ }
        if (cdpUrl) {
          try {
            const main = pagesOf((await this.serial(() => this.run(['tab', 'list'], OPEN_TIMEOUT_MS))).tabs);
            const lists = new Map([[session, pagesOf((await this.execChild(session, cdpUrl, ['tab', 'list'])).tabs)]]);
            const targets = targetInfosOf((await cdpCall<{ targetInfos?: unknown }>(cdpUrl, 'Target.getTargets')).targetInfos);
            const owned = classifyOwned(this.owned, new Set(main.map((t) => t.targetId)), lists, targets, this.mainKeep());
            const base = cdpHttpBase(cdpUrl);
            for (const id of tabsOfSession(owned, session)) {
              await fetch(`${base}/json/close/${id}`, { signal: AbortSignal.timeout(3000) }).catch(() => { /* 关不掉：随浏览器退出 */ });
            }
            if (this.viewing === session) this.setViewing(null);
          } catch { /* 关标签失败也要结束会话 */ }
          await this.execChild(session, cdpUrl, ['close']).catch(() => { /* 会话自己会在空闲后退出 */ });
        }
      }
    } finally {
      fs.rmSync(marker, { force: true });
      for (const [id, s] of this.owned) if (s === session) this.owned.delete(id);
      this.childTabs = this.childTabs.filter((t) => t.session !== session);
      if (this.viewing === session) this.setViewing(null);
      this.broadcastChildren();
    }
  }

  /** 标签页列表变了：固定的标签页跟着记下最后的地址和标题（多个窗口在看时每条消息都会收到多份，内容没变不写盘） */
  private trackTabs(s: string): void {
    const msg = tabsMessage(s);
    if (!msg) return;
    if ('url' in msg) {
      if (!this.activeTab) return;
      try {
        this.opts.marks.track([{ targetId: this.activeTab, url: msg.url, title: '' }]);
      } catch { /* 写盘失败：下次再记 */ }
      this.titlesSoon(TITLE_DELAYS_MS);
      return;
    }
    const tabs = msg.tabs;
    const active = tabs.find((t) => t.active)?.targetId ?? null;
    if (active && active !== this.activeTab) {
      const first = this.activeTab === null;
      this.activeTab = active;
      if (!first) this.reapplyViewport();
    }
    try {
      this.opts.marks.track(tabs);
    } catch { /* 写盘失败：下次再记 */ }
    this.titlesSoon([200]);
  }

  /** 过一会儿取一次标题；delays 后面的是标题还没出来时的重试（新的消息会顶掉还没到点的） */
  private titlesSoon(delays: number[]): void {
    if (this.titlesTimer) clearTimeout(this.titlesTimer);
    const [ms, ...more] = delays;
    if (ms === undefined) return;
    this.titlesTimer = setTimeout(() => {
      this.titlesTimer = null;
      void this.pushTitles().then((pending) => {
        if (pending && more.length && !this.titlesTimer) this.titlesSoon(more);
      });
    }, ms);
    this.titlesTimer.unref?.();
  }

  /** 从 Chrome 取标签页标题推给面板、记到固定的标签页上；返回是否还有页面没出标题 */
  private async pushTitles(): Promise<boolean> {
    if (this.clients.size === 0 || this.win) return false;
    if (!this.cdpHttp) {
      // get cdp-url 本身也会让推流发 tabs 消息，限一下频率，免得来回触发
      if (Date.now() - this.cdpLookupAt < 10_000) return false;
      this.cdpLookupAt = Date.now();
      try {
        const u = (await this.serial(() => this.run(['get', 'cdp-url']))).cdpUrl;
        if (typeof u === 'string' && LOCAL_CDP.test(u)) this.cdpHttp = cdpHttpBase(u);
        else {
          const fallback = await this.devToolsCdpUrl();
          if (fallback) this.cdpHttp = cdpHttpBase(fallback);
        }
      } catch {
        const fallback = await this.devToolsCdpUrl();
        if (fallback) this.cdpHttp = cdpHttpBase(fallback);
      }
      if (!this.cdpHttp) return false;
    }
    let pages: LiveTab[];
    try {
      const r = await fetch(`${this.cdpHttp}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) throw new Error(String(r.status));
      pages = cdpPages(await r.json()).filter((p) => !isBackgroundTarget(p.targetId) && !this.owned.has(p.targetId));
    } catch {
      this.cdpHttp = null; // 浏览器重启过，端口变了
      return false;
    }
    const msg = JSON.stringify({ type: 'cosyee_titles', tabs: pages });
    for (const c of this.clients) if (c.readyState === WebSocket.OPEN) c.send(msg);
    try {
      this.opts.marks.track(pages);
    } catch { /* 写盘失败：下次再记 */ }
    return pages.some((p) => /^https?:/i.test(p.url) && placeholderTitle(p.title, p.url));
  }

  /** 有人在看时定期跑一条轻命令，免得 agent-browser 空闲 1 小时后自己退出 */
  private syncKeepalive(): void {
    if (this.clients.size > 0 && !this.keepalive) {
      this.keepalive = setInterval(() => {
        void this.serial(() => this.run(['get', 'url']).then((d) => this.remember(d))).catch(() => { /* ignore */ });
      }, KEEPALIVE_MS);
      this.keepalive.unref?.();
    } else if (this.clients.size === 0 && this.keepalive) {
      clearInterval(this.keepalive);
      this.keepalive = null;
    }
  }

  dispose(): void {
    this.win?.kill();
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    if (this.titlesTimer) clearTimeout(this.titlesTimer);
    this.titlesTimer = null;
    if (this.childTimer) clearInterval(this.childTimer);
    this.childTimer = null;
    this.stopWatch();
    for (const c of this.clients) c.terminate();
    this.clients.clear();
  }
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

/** 内置浏览器：管理多个身份，每个身份一个 BrowserSession（按需创建，可同时运行） */
export class BrowserManager {
  private sessions = new Map<string, BrowserSession>();
  private marksStores = new Map<string, MarksStore>();
  private profiles: BrowserProfile[] | null = null;

  private guardTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: BrowserManagerOptions) {
    this.clearWindowMarkers();
    // 服务重启后会话对象还没创建，但子代理会话可能还活着：登记目录里有东西就把各身份的会话建出来，它们自带守护
    this.guardTimer = setInterval(() => {
      try {
        if (fs.readdirSync(path.join(this.dataDir(), 'callers')).length === 0) return;
        for (const p of this.list()) this.session(p.id);
      } catch { /* 没有登记目录 */ }
    }, CHILD_POLL_MS);
    this.guardTimer.unref?.();
  }

  /** 上次服务退出时没收尾的窗口标记：不清掉的话包装脚本会一直以为在窗口模式 */
  private clearWindowMarkers(): void {
    try {
      for (const p of this.list()) fs.rmSync(path.join(this.profileDir(p.id), WINDOW_MARKER), { force: true });
    } catch { /* 数据目录还没有 */ }
  }

  private dataDir(): string {
    return this.opts.dataDir ? this.opts.dataDir() : path.join(cosyeeHome(), 'browser');
  }

  private listFile(): string {
    return path.join(this.dataDir(), 'profiles.json');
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
    // 收藏的排在前面（最多 3 条），历史里同一个地址不再重复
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
      s = new BrowserSession({
        install: this.opts.install,
        namespace: this.opts.namespace ?? NAMESPACE,
        session: id === DEFAULT_PROFILE ? SESSION : `${SESSION}-${id}`,
        profileDir: this.profileDir(id),
        agentHome: this.opts.agentHome ?? os.homedir(),
        uaFile: path.join(this.dataDir(), 'ua.txt'),
        marks: this.marksOf(id),
        execDeps: this.opts.execDeps,
        onTabConflict: this.opts.onTabConflict,
      });
      this.sessions.set(id, s);
    }
    return s;
  }

  private profileStatus(p: BrowserProfile): BrowserProfileStatus {
    const s = this.sessions.get(p.id)?.status();
    return { id: p.id, name: p.name, running: s?.running ?? false, window: s?.window ?? false, url: s?.url ?? null, title: s?.title ?? null, viewers: s?.viewers ?? 0 };
  }

  status(): BrowserStatus {
    return { installed: this.binPath() !== null, profiles: this.list().map((p) => this.profileStatus(p)) };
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

  /** 关掉这个身份的浏览器（登录状态保留） */
  async stopProfile(id: string): Promise<void> {
    this.find(id);
    await this.sessions.get(id)?.close();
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

  /** 正在看画面的窗口数（组件面板「使用中」） */
  busy(): number {
    let n = 0;
    for (const s of this.sessions.values()) n += s.busy();
    return n;
  }

  /** 关闭所有身份的浏览器（更新程序前调用） */
  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
  }

  /** 委派结束：关掉这个调用方在各身份里开的浏览器会话和标签页 */
  async releaseCaller(caller: string): Promise<void> {
    await Promise.all(this.list().map((p) => this.session(p.id).releaseCaller(caller)));
  }

  /** 前端画面连接；身份不存在时回一条错误再断开 */
  async attach(client: WebSocket, id: string | null): Promise<void> {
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
    return s.attach(client);
  }

  dispose(): void {
    if (this.guardTimer) clearInterval(this.guardTimer);
    this.guardTimer = null;
    for (const s of this.sessions.values()) s.dispose();
  }
}
