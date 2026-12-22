// 服务端直连 Chrome 的推流、远程输入与不可见原生界面接管（提示框、下拉框、选文件、HTTP 登录框、弹窗）。
// 同时支持 view=full（远程画面+交互）与 view=state（本机窄栏，只收状态与标签，不开 screencast）。
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import type {
  BrowserAuthMsg,
  BrowserClientMsg,
  BrowserDialogMsg,
  BrowserDismissMsg,
  BrowserFileMsg,
  BrowserSelectMsg,
  BrowserSelectOption,
} from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';
import type { CdpConn } from './cdpConn.js';
import { isBackgroundTarget } from './cdpTab.js';
import { parseRawPick, pickScript, type RawPick } from './elements.js';

const CLIENT_MSG_MAX = 64 * 1024;
const INPUT_TEXT_MAX = 16_000;
const ACK_FALLBACK_MS = 1_500;
const VISIBILITY_POLL_MS = 1_000;
/** 左键前探测 <select> 的最长等待；页面卡住时超时按普通点击处理 */
const SELECT_PROBE_TIMEOUT_MS = 150;
const SCREENCAST_QUALITY = 70;
/** 截屏宽高上限变化超过这个比例才重启 screencast */
const SCREENCAST_RESIZE_RATIO = 0.1;
/** 画面帧发送积压阈值：超过时丢帧，避免慢连接堆积内存 */
const FRAME_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

export type StreamView = 'full' | 'state';

export interface CastTabItem {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
  favicon?: string;
  loading?: boolean;
}

export interface CastHost {
  keepaliveTargetId: () => string | null;
  isHiddenTarget: (targetId: string) => boolean;
  shouldInterceptFiles: () => boolean;
  consumeUploadFiles: (id: string) => string[];
  cleanupUpload: (id: string) => void;
  onTabsChanged?: (tabs: CastTabItem[]) => void;
  onUrlChanged?: (url: string, targetId: string) => void;
  onPanelSize?: (width: number, height: number) => void;
  onPanelGone?: () => void;
  onFrameViewport?: (width: number, height: number) => void;
  onSessionContext?: (sessionId: string | null) => void;
  onTargetDestroyed?: (targetId: string) => void;
  onTargetCreated?: () => void;
}

interface TargetMeta {
  targetId: string;
  url: string;
  title: string;
  openerId?: string;
  favicon?: string;
  loading: boolean;
}

interface FrameSlot {
  sending: boolean;
  pending: string | null;
}

interface PendingDialog {
  msg: BrowserDialogMsg;
  sessionId: string;
}

interface PendingSelect {
  id: string;
  sessionId: string;
  x: number;
  y: number;
  multiple: boolean;
  options: BrowserSelectOption[];
}

interface PendingFile {
  id: string;
  sessionId: string;
  backendNodeId: number;
}

interface PendingAuth {
  id: string;
  sessionId: string;
  requestId: string;
}

const SELECT_PROBE_JS = (x: number, y: number) => `(() => {
  const el = document.elementFromPoint(${x}, ${y});
  const sel = el && (el.tagName === 'SELECT' ? el : el.closest && el.closest('select'));
  if (!sel || sel.disabled) return null;
  const r = sel.getBoundingClientRect();
  const options = [];
  for (const opt of sel.options) {
    const grp = opt.parentElement && opt.parentElement.tagName === 'OPTGROUP' ? opt.parentElement.label : undefined;
    options.push({
      label: opt.text || opt.label || '',
      disabled: !!opt.disabled || !!(opt.parentElement && opt.parentElement.disabled),
      selected: !!opt.selected,
      ...(grp ? { group: grp } : {}),
    });
  }
  return {
    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    multiple: !!sel.multiple,
    selectedIndex: sel.selectedIndex,
    options,
  };
})()`;

const SELECT_APPLY_JS = (x: number, y: number, index: number) => `(() => {
  const el = document.elementFromPoint(${x}, ${y});
  const sel = el && (el.tagName === 'SELECT' ? el : el.closest && el.closest('select'));
  if (!sel || sel.disabled || !sel.options[${index}]) return false;
  sel.focus();
  if (sel.multiple) {
    sel.options[${index}].selected = !sel.options[${index}].selected;
  } else {
    sel.selectedIndex = ${index};
  }
  sel.dispatchEvent(new Event('input', { bubbles: true }));
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;

const SELECT_FOCUS_JS = (x: number, y: number) => `(() => {
  const el = document.elementFromPoint(${x}, ${y});
  const sel = el && (el.tagName === 'SELECT' ? el : el.closest && el.closest('select'));
  if (!sel || sel.disabled) return null;
  sel.focus();
  return sel.selectedIndex;
})()`;

const FAVICON_JS = `(() => {
  const l = document.querySelector('link[rel~="icon"], link[rel="shortcut icon"]');
  if (l && l.href) return String(l.href);
  if (location.protocol === 'http:' || location.protocol === 'https:') return location.origin + '/favicon.ico';
  return '';
})()`;

/** 本机抓取元素高亮脚本：不依赖 Runtime.enable，返回 Promise<RawPick | null> */
function localPickOverlayScript(): string {
  // 复用 pickScript 里的定位逻辑：点中时用 (clientX, clientY) 调一次定位
  return `new Promise((resolve) => {
    if (window.__cosyeePickCleanup) window.__cosyeePickCleanup(null);
    const box = document.createElement('div');
    box.setAttribute('data-cosyee-pick', '1');
    Object.assign(box.style, {
      position: 'fixed', left: '0', top: '0', width: '0', height: '0',
      border: '2px solid #3b82f6', background: 'rgba(59,130,246,0.14)',
      pointerEvents: 'none', zIndex: '2147483647', boxSizing: 'border-box',
      transition: 'all 40ms ease-out',
    });
    const tip = document.createElement('div');
    tip.setAttribute('data-cosyee-pick', '1');
    Object.assign(tip.style, {
      position: 'fixed', left: '0', top: '0', padding: '2px 6px',
      background: '#1e293b', color: '#f8fafc', fontSize: '12px',
      fontFamily: 'monospace', borderRadius: '4px', pointerEvents: 'none',
      zIndex: '2147483647', whiteSpace: 'nowrap', display: 'none',
    });
    document.documentElement.appendChild(box);
    document.documentElement.appendChild(tip);

    const cleanup = (val) => {
      if (window.__cosyeePickCleanup !== cleanup) return;
      window.__cosyeePickCleanup = null;
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      box.remove();
      tip.remove();
      resolve(val);
    };
    window.__cosyeePickCleanup = cleanup;

    const onMove = (e) => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el.hasAttribute('data-cosyee-pick')) return;
      const r = el.getBoundingClientRect();
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = r.width + 'px';
      box.style.height = r.height + 'px';
      const tag = el.tagName.toLowerCase();
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
      tip.textContent = tag + (el.id ? '#' + el.id : '') + cls.map((c) => '.' + c).join('');
      tip.style.display = 'block';
      tip.style.left = Math.max(4, Math.min(window.innerWidth - 200, r.left)) + 'px';
      tip.style.top = Math.max(4, r.top > 24 ? r.top - 24 : r.bottom + 4) + 'px';
    };
    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const x = e.clientX, y = e.clientY;
      cleanup({ x, y });
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup(null);
      }
    };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  })`;
}

export class Cast {
  private cdp: CdpConn | null = null;
  private cdpUnsubs: Array<() => void> = [];
  private clients = new Map<WebSocket, StreamView>();
  private panelSizes = new Map<WebSocket, { width: number; height: number; dpr: number }>();
  /** 报告页面不可见（切后台 / 最小化）的 full 连接：不给它推帧，全部隐藏时停截屏 */
  private hiddenClients = new Set<WebSocket>();
  /** 当前 screencast 用的宽高上限（null = 未限制） */
  private screencastCap: { width: number; height: number } | null = null;
  private viewportOverride: { width: number; height: number } | null = null;
  private lastViewport: { width: number; height: number } | null = null;
  private targets = new Map<string, TargetMeta>();
  private popupOpener = new Map<string, string>();
  private activeTargetId: string | null = null;
  private overrideTargetId: string | null = null;
  private attachedTargetId: string | null = null;
  private sessionId: string | null = null;
  private screencastOn = false;
  private fetchOn = false;
  private fileInterceptOn = false;
  private attachGen = 0;
  private attaching?: { targetId: string | null; task: Promise<void> };
  private mouseQueues = new Map<WebSocket, Array<Record<string, unknown>>>();
  private frameSlots = new Map<WebSocket, FrameSlot>();
  private frameSeq = 0;
  private gen = 0;
  private pendingAck: { seq: number; frameSid: number; cdpSid: string } | null = null;
  private ackTimer: NodeJS.Timeout | null = null;
  private visibilityProbe: Promise<void> | null = null;
  private visibilityTimer: NodeJS.Timeout | null = null;
  private dialogs = new Map<string, PendingDialog>();
  private selects = new Map<string, PendingSelect>();
  private files = new Map<string, PendingFile>();
  private auths = new Map<string, PendingAuth>();
  private lastTabsSig = '';

  private readonly visibilityJobId = `browser.cast.visibility:${crypto.randomUUID()}`;

  constructor(private readonly host: CastHost) {}

  /** 绑定（或重新绑定）浏览器级 CDP 连接 */
  async bind(cdp: CdpConn): Promise<void> {
    if (this.cdp === cdp && cdp.isOpen()) return;
    this.unbind();
    this.cdp = cdp;

    this.cdpUnsubs.push(
      cdp.on('Target.targetCreated', (p) => this.onTargetCreated(p)),
      cdp.on('Target.targetInfoChanged', (p) => this.onTargetInfoChanged(p)),
      cdp.on('Target.targetDestroyed', (p) => this.onTargetDestroyed(p)),
      cdp.on('Page.screencastFrame', (p, sid) => this.onScreencastFrame(p, sid)),
      cdp.on('Page.screencastVisibilityChanged', (p, sid) => this.onVisibilityChanged(p, sid)),
      cdp.on('Page.frameNavigated', (p, sid) => this.onFrameNavigated(p, sid)),
      cdp.on('Page.frameStartedLoading', (p, sid) => this.onLoadingChange(p, sid, true)),
      cdp.on('Page.frameStoppedLoading', (p, sid) => this.onLoadingChange(p, sid, false)),
      cdp.on('Page.javascriptDialogOpening', (p, sid) => this.onDialogOpening(p, sid)),
      cdp.on('Page.javascriptDialogClosed', (_p, sid) => this.onDialogClosed(sid)),
      cdp.on('Page.fileChooserOpened', (p, sid) => void this.onFileChooserOpened(p, sid)),
      cdp.on('Fetch.requestPaused', (p, sid) => this.onFetchPaused(p, sid)),
      cdp.on('Fetch.authRequired', (p, sid) => this.onFetchAuthRequired(p, sid)),
      cdp.onClose(() => {
        if (this.cdp === cdp) this.unbind();
      }),
    );

    await cdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
    if (this.cdp !== cdp) return;
    await this.syncTargets();
    if (this.cdp !== cdp) return;
    await this.ensureAttached();
    if (this.cdp === cdp) this.startVisibilityPoll();
  }

  unbind(): void {
    this.attachGen++;
    this.attaching = undefined;
    this.mouseQueues.clear();
    void this.setViewportOverride(null);
    if (this.cdp && this.sessionId) void this.detach(this.cdp, this.sessionId);
    for (const u of this.cdpUnsubs) u();
    this.cdpUnsubs = [];
    if (this.visibilityTimer) {
      clearInterval(this.visibilityTimer);
      this.visibilityTimer = null;
      scheduler.unobserve(this.visibilityJobId);
    }
    this.clearPendingAck();
    this.cdp = null;
    this.sessionId = null;
    this.attachedTargetId = null;
    this.activeTargetId = null;
    this.overrideTargetId = null;
    this.targets.clear();
    this.lastViewport = null;
    this.screencastOn = false;
    this.screencastCap = null;
    this.fetchOn = false;
    this.fileInterceptOn = false;
    this.dialogs.clear();
    this.selects.clear();
    this.files.clear();
    this.auths.clear();
  }

  fullViewerCount(): number {
    let n = 0;
    for (const v of this.clients.values()) if (v === 'full') n++;
    return n;
  }

  /** 页面可见的 full 观众数：只有它们需要画面 */
  visibleFullViewerCount(): number {
    let n = 0;
    for (const [ws, v] of this.clients) if (v === 'full' && !this.hiddenClients.has(ws)) n++;
    return n;
  }

  clientCount(): number {
    return this.clients.size;
  }

  hasViewportOverride(): boolean {
    return this.viewportOverride !== null;
  }

  async setViewportOverride(size: { width: number; height: number } | null): Promise<void> {
    if (!size && !this.viewportOverride) return;
    this.viewportOverride = size;
    if (!this.cdp?.isOpen() || !this.sessionId) return;
    if (size) {
      await this.cdp.send('Emulation.setDeviceMetricsOverride', {
        ...size, deviceScaleFactor: 0, mobile: false,
      }, this.sessionId).catch(() => {});
    } else {
      await this.cdp.send('Emulation.clearDeviceMetricsOverride', {}, this.sessionId).catch(() => {});
    }
  }

  lastFrameViewport(): { width: number; height: number } | null {
    return this.lastViewport ? { ...this.lastViewport } : null;
  }

  currentTargetId(): string | null {
    return this.overrideTargetId ?? this.activeTargetId;
  }

  targetMeta(targetId: string): { favicon?: string; loading: boolean } | null {
    const t = this.targets.get(targetId);
    return t ? { ...(t.favicon ? { favicon: t.favicon } : {}), loading: t.loading } : null;
  }

  tabs(): CastTabItem[] {
    const active = this.currentTargetId();
    const out: CastTabItem[] = [];
    for (const t of this.targets.values()) {
      if (!this.isVisibleMainTarget(t.targetId)) continue;
      out.push({
        targetId: t.targetId,
        url: t.url,
        title: t.title,
        active: t.targetId === active,
        ...(t.favicon ? { favicon: t.favicon } : {}),
        loading: t.loading,
      });
    }
    if (out.length > 0 && !out.some((t) => t.active)) {
      out[0]!.active = true;
    }
    return out;
  }

  /** 添加一个前端推流连接 */
  addClient(ws: WebSocket, view: StreamView): () => void {
    this.clients.set(ws, view);
    const cleanup = (): void => {
      const wasFull = this.clients.get(ws) === 'full';
      if (!this.clients.delete(ws)) return;
      this.mouseQueues.delete(ws);
      this.frameSlots.delete(ws);
      this.panelSizes.delete(ws);
      this.hiddenClients.delete(ws);
      void this.syncCapabilities();
      if (wasFull && this.fullViewerCount() === 0) {
        this.host.onPanelGone?.();
      }
    };
    ws.once('close', cleanup);
    ws.once('error', cleanup);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const s = String(data);
      if (s.length > CLIENT_MSG_MAX) return;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(s) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'session_context') {
        this.replayState(ws, m);
        return;
      }
      if (view === 'full') {
        if (m.type === 'input_mouse') {
          this.onMouse(ws, m);
        } else {
          void this.handleClientMessage(m, ws);
        }
      }
    });

    if (view === 'full' && ws.readyState === WebSocket.OPEN) {
      for (const dialog of this.dialogs.values()) {
        if (dialog.sessionId === this.sessionId) ws.send(JSON.stringify(dialog.msg));
      }
    }

    // 立即发送当前标签列表与地址
    const list = this.tabs();
    if (list.length > 0 && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'tabs', tabs: list }));
      const cur = list.find((t) => t.active);
      if (view === 'full' && cur?.url) {
        ws.send(JSON.stringify({ type: 'url', url: cur.url }));
      }
    }

    void this.syncCapabilities();
    return cleanup;
  }

  replayState(ws: WebSocket, m: Record<string, unknown>): void {
    if (m.type === 'session_context') {
      const sid = typeof m.sessionId === 'string' && m.sessionId.trim() ? m.sessionId.trim() : null;
      this.host.onSessionContext?.(sid);
    } else if (this.clients.get(ws) === 'full' && (m.type === 'cast_visible' || m.type === 'panel_size')) {
      void this.handleClientMessage(m, ws);
    }
  }

  broadcast(msg: unknown, onlyFull = false): void {
    const raw = typeof msg === 'string' ? msg : JSON.stringify(msg);
    for (const [ws, view] of this.clients.entries()) {
      if (onlyFull && view !== 'full') continue;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(raw);
        } catch { /* ignore */ }
      }
    }
  }

  /** 画面帧只发给页面可见的 full 连接 */
  private broadcastFrame(msg: unknown): void {
    const raw = JSON.stringify(msg);
    for (const [ws, view] of this.clients.entries()) {
      if (view !== 'full' || this.hiddenClients.has(ws)) continue;
      let slot = this.frameSlots.get(ws);
      if (!slot) {
        slot = { sending: false, pending: null };
        this.frameSlots.set(ws, slot);
      }
      slot.pending = raw;
      this.pumpFrame(ws, slot);
    }
  }

  private pumpFrame(ws: WebSocket, slot: FrameSlot): void {
    if (slot.sending || !slot.pending || ws.readyState !== WebSocket.OPEN) return;
    // 慢连接积压太多：丢弃这一帧，不关连接；后续新帧到来时再尝试（保持 latest-only）
    if (ws.bufferedAmount > FRAME_BACKPRESSURE_BYTES) {
      slot.pending = null;
      return;
    }
    const raw = slot.pending;
    slot.pending = null;
    slot.sending = true;
    try {
      ws.send(raw, (error) => {
        if (this.frameSlots.get(ws) !== slot) return;
        slot.sending = false;
        if (error) this.frameSlots.delete(ws);
        else this.pumpFrame(ws, slot);
      });
    } catch {
      this.frameSlots.delete(ws);
    }
  }

  closeAllClients(code = 1001, reason = 'closing'): void {
    this.clearPendingAck();
    for (const ws of [...this.clients.keys()]) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code, reason);
        }
      } catch { /* ignore */ }
    }
    this.frameSlots.clear();
    this.clients.clear();
    this.mouseQueues.clear();
    this.panelSizes.clear();
    this.hiddenClients.clear();
  }

  /** 切换当前推流目标（null 回到主窗口活动标签；子代理目标时传入 childTargetId） */
  async setTarget(targetId: string | null): Promise<void> {
    if (targetId === null) {
      this.overrideTargetId = null;
    } else if (this.targets.has(targetId) && this.isVisibleMainTarget(targetId)) {
      this.overrideTargetId = null;
      this.activeTargetId = targetId;
    } else {
      this.overrideTargetId = targetId;
    }
    await this.ensureAttached();
    this.broadcastTabs(true);
  }

  /** 窗口前后台状态改变时更新文件选择拦截 */
  async syncFileIntercept(): Promise<void> {
    if (!this.cdp?.isOpen() || !this.sessionId) return;
    const want = this.host.shouldInterceptFiles();
    if (want === this.fileInterceptOn) return;
    this.fileInterceptOn = want;
    await this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: want }, this.sessionId).catch(() => {});
  }

  /** 在当前活动页执行 JS */
  async evalInCurrent<T = unknown>(expression: string, awaitPromise = false): Promise<T | undefined> {
    await this.ensureAttached();
    if (!this.cdp?.isOpen() || !this.sessionId) throw new Error('没有可用的页面会话');
    const r = await this.cdp.send<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise },
      this.sessionId,
    );
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.text ?? '页面脚本执行失败');
    }
    return r.result?.value;
  }

  /** 远程悬停抓取 */
  async hover(x: number, y: number): Promise<RawPick | null> {
    const val = await this.evalInCurrent<unknown>(pickScript(x, y, true));
    return parseRawPick(val);
  }

  /** 远程点击抓取 */
  async pick(x: number, y: number): Promise<RawPick | null> {
    const val = await this.evalInCurrent<unknown>(pickScript(x, y, false));
    return parseRawPick(val);
  }

  /** 本机抓取元素：在当前活动标签注入点选高亮，等待点击或 Esc */
  async runLocalPick(): Promise<RawPick | null> {
    await this.ensureAttached();
    if (!this.cdp?.isOpen() || !this.sessionId) return null;
    const pt = await this.evalInCurrent<{ x: number; y: number } | null>(localPickOverlayScript(), true).catch(() => null);
    if (!pt || typeof pt.x !== 'number' || typeof pt.y !== 'number') return null;
    return this.pick(pt.x, pt.y);
  }

  /** 取消本机抓取元素的高亮层 */
  async cancelLocalPick(): Promise<void> {
    if (!this.cdp?.isOpen() || !this.sessionId) return;
    await this.cdp.send(
      'Runtime.evaluate',
      { expression: 'window.__cosyeePickCleanup && window.__cosyeePickCleanup(null)', returnByValue: true },
      this.sessionId,
    ).catch(() => {});
  }

  private isVisibleMainTarget(targetId: string): boolean {
    if (targetId === this.host.keepaliveTargetId()) return false;
    if (isBackgroundTarget(targetId)) return false;
    if (this.host.isHiddenTarget(targetId)) return false;
    return true;
  }

  async syncTargets(): Promise<void> {
    if (!this.cdp?.isOpen()) return;
    const cdp = this.cdp;
    const r = await cdp.send<{ targetInfos?: Array<Record<string, unknown>> }>('Target.getTargets').catch(() => null);
    if (this.cdp !== cdp || !r || !Array.isArray(r.targetInfos)) return;
    const seen = new Set<string>();
    for (const info of r.targetInfos) {
      if (info.type !== 'page' || typeof info.targetId !== 'string') continue;
      const tid = info.targetId;
      seen.add(tid);
      const prev = this.targets.get(tid);
      this.targets.set(tid, {
        targetId: tid,
        url: typeof info.url === 'string' ? info.url : prev?.url ?? '',
        title: typeof info.title === 'string' ? info.title : prev?.title ?? '',
        openerId: typeof info.openerId === 'string' ? info.openerId : prev?.openerId,
        favicon: prev?.favicon,
        loading: prev?.loading ?? false,
      });
    }
    for (const tid of [...this.targets.keys()]) {
      if (!seen.has(tid)) this.targets.delete(tid);
    }
    if (!this.activeTargetId || !this.targets.has(this.activeTargetId) || !this.isVisibleMainTarget(this.activeTargetId)) {
      const first = [...this.targets.values()].find((t) => this.isVisibleMainTarget(t.targetId));
      const previous = this.currentTargetId();
      this.activeTargetId = first?.targetId ?? null;
      if (previous !== this.currentTargetId() && (this.sessionId || this.attaching)) await this.ensureAttached();
    }
    this.broadcastTabs(false);
  }

  private onTargetCreated(params: Record<string, unknown>): void {
    const info = params.targetInfo as Record<string, unknown> | undefined;
    if (!info || info.type !== 'page' || typeof info.targetId !== 'string') return;
    const tid = info.targetId;
    const openerId = typeof info.openerId === 'string' ? info.openerId : undefined;
    this.targets.set(tid, {
      targetId: tid,
      url: typeof info.url === 'string' ? info.url : '',
      title: typeof info.title === 'string' ? info.title : '',
      openerId,
      loading: false,
    });
    this.host.onTargetCreated?.();
    // 网站弹窗（第三方登录等）：有 openerId 且来自当前主标签，自动切过去
    if (openerId && openerId === this.activeTargetId && this.isVisibleMainTarget(tid)) {
      this.popupOpener.set(tid, openerId);
      this.activeTargetId = tid;
      void this.ensureAttached();
    } else if (!this.activeTargetId && this.isVisibleMainTarget(tid)) {
      this.activeTargetId = tid;
      void this.ensureAttached();
    }
    this.broadcastTabs(false);
  }

  private onTargetInfoChanged(params: Record<string, unknown>): void {
    const info = params.targetInfo as Record<string, unknown> | undefined;
    if (!info || info.type !== 'page' || typeof info.targetId !== 'string') return;
    const tid = info.targetId;
    const prev = this.targets.get(tid);
    const url = typeof info.url === 'string' ? info.url : prev?.url ?? '';
    if (url && !prev?.url) this.host.onTargetCreated?.();
    const title = typeof info.title === 'string' ? info.title : prev?.title ?? '';
    this.targets.set(tid, {
      targetId: tid,
      url,
      title,
      openerId: typeof info.openerId === 'string' ? info.openerId : prev?.openerId,
      favicon: prev?.favicon,
      loading: prev?.loading ?? false,
    });
    if (tid === this.currentTargetId() && url && url !== prev?.url) {
      this.broadcast({ type: 'url', url }, true);
      this.host.onUrlChanged?.(url, tid);
    }
    this.broadcastTabs(false);
  }

  private onTargetDestroyed(params: Record<string, unknown>): void {
    const tid = typeof params.targetId === 'string' ? params.targetId : '';
    if (!tid) return;
    this.targets.delete(tid);
    const wasCurrent = this.currentTargetId() === tid;
    const opener = this.popupOpener.get(tid);
    this.popupOpener.delete(tid);
    if (this.overrideTargetId === tid) {
      this.overrideTargetId = null;
    }
    if (this.activeTargetId === tid) {
      if (opener && this.targets.has(opener) && this.isVisibleMainTarget(opener)) {
        this.activeTargetId = opener;
      } else {
        const next = [...this.targets.values()].find((t) => this.isVisibleMainTarget(t.targetId));
        this.activeTargetId = next?.targetId ?? null;
      }
    }
    this.host.onTargetDestroyed?.(tid);
    if (wasCurrent) void this.ensureAttached();
    this.broadcastTabs(false);
  }

  private async detach(cdp: CdpConn, sid: string): Promise<void> {
    if (cdp.isOpen()) await cdp.send('Fetch.disable', {}, sid).catch(() => {});
    if (cdp.isOpen()) await cdp.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
  }

  private ensureAttached(): Promise<void> {
    const cdp = this.cdp;
    const targetId = this.currentTargetId();
    if (!cdp?.isOpen()) return Promise.resolve();
    if (this.attaching?.targetId === targetId) return this.attaching.task;
    if (this.attachedTargetId === targetId && this.sessionId) return this.syncCapabilities();

    const gen = ++this.attachGen;
    const task = this.attach(cdp, targetId, gen).finally(() => {
      if (this.attachGen === gen) this.attaching = undefined;
    });
    this.attaching = { targetId, task };
    return task;
  }

  private async attach(cdp: CdpConn, targetId: string | null, gen: number): Promise<void> {
    const current = () => this.attachGen === gen && this.cdp === cdp && cdp.isOpen() && this.currentTargetId() === targetId;
    this.mouseQueues.clear();
    this.clearPendingAck();
    // 清理旧会话
    this.lastViewport = null;
    if (this.sessionId) {
      const oldSid = this.sessionId;
      this.onDialogClosed(oldSid);
      this.sessionId = null;
      this.attachedTargetId = null;
      this.screencastOn = false;
      this.screencastCap = null;
      this.fetchOn = false;
      this.fileInterceptOn = false;
      for (const [id, auth] of this.auths) {
        if (auth.sessionId !== oldSid) continue;
        this.auths.delete(id);
        this.emitDismiss(id);
      }
      void cdp.send('Page.stopScreencast', {}, oldSid).catch(() => {});
      await this.detach(cdp, oldSid);
    }

    if (!targetId || !current()) return;
    const attached = await cdp.send<{ sessionId?: string }>('Target.attachToTarget', { targetId, flatten: true }).catch(() => null);
    const sid = attached?.sessionId;
    if (!sid) return;
    if (!current()) return this.detach(cdp, sid);
    this.sessionId = sid;
    this.attachedTargetId = targetId;
    if (this.viewportOverride) await this.setViewportOverride(this.viewportOverride);
    if (!current()) return;
    await cdp.send('Page.enable', {}, sid).catch(() => {});
    if (!current()) return;
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sid).catch(() => {});
    if (!current()) return;
    await this.syncCapabilities();
    if (!current()) return;
    void this.refreshFavicon(targetId, sid);

    const meta = this.targets.get(targetId);
    if (meta?.url) {
      this.broadcast({ type: 'url', url: meta.url }, true);
    }
  }

  private async syncCapabilities(): Promise<void> {
    const cdp = this.cdp;
    const sid = this.sessionId;
    if (!cdp?.isOpen() || !sid) return;
    // 画面只推给看得见的人；Fetch（认证拦截、弹层）只要有 full 连接就开着，隐藏期间照常
    const hasFull = this.fullViewerCount() > 0;
    const wantCast = this.visibleFullViewerCount() > 0;

    if (wantCast && !this.screencastOn) {
      await this.startScreencast(cdp, sid);
    } else if (!wantCast && this.screencastOn) {
      this.screencastOn = false;
      this.screencastCap = null;
      this.clearPendingAck();
      await cdp.send('Page.stopScreencast', {}, sid).catch(() => {});
    } else if (wantCast && this.capChanged()) {
      // 面板尺寸明显变了：按新上限重启
      this.clearPendingAck();
      await cdp.send('Page.stopScreencast', {}, sid).catch(() => {});
      if (this.sessionId === sid && this.screencastOn) await this.startScreencast(cdp, sid);
    }

    if (this.cdp !== cdp || this.sessionId !== sid || hasFull !== (this.fullViewerCount() > 0)) return;
    if (hasFull && !this.fetchOn) {
      this.fetchOn = true;
      await cdp.send(
        'Fetch.enable',
        { patterns: [{ urlPattern: '*', resourceType: 'Document' }], handleAuthRequests: true },
        sid,
      ).catch(() => {
        if (this.cdp === cdp && this.sessionId === sid) this.fetchOn = false;
      });
    } else if (!hasFull && this.fetchOn) {
      this.fetchOn = false;
      await cdp.send('Fetch.disable', {}, sid).catch(() => {});
    }

    if (this.cdp !== cdp || this.sessionId !== sid) return;
    const wantFile = this.host.shouldInterceptFiles();
    if (wantFile !== this.fileInterceptOn) {
      this.fileInterceptOn = wantFile;
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: wantFile }, sid).catch(() => {});
    }
  }

  /** 可见 full 观众面板的最大物理像素（dpr 上限 2）；都没报尺寸时为 null */
  private wantedCap(): { width: number; height: number } | null {
    let width = 0;
    let height = 0;
    for (const [ws, v] of this.clients) {
      if (v !== 'full' || this.hiddenClients.has(ws)) continue;
      const p = this.panelSizes.get(ws);
      if (!p) continue;
      width = Math.max(width, Math.round(p.width * p.dpr));
      height = Math.max(height, Math.round(p.height * p.dpr));
    }
    return width > 0 && height > 0 ? { width, height } : null;
  }

  private capChanged(): boolean {
    const want = this.wantedCap();
    const cur = this.screencastCap;
    if (!want || !cur) return want !== cur;
    const off = (a: number, b: number) => Math.abs(a - b) / b > SCREENCAST_RESIZE_RATIO;
    return off(want.width, cur.width) || off(want.height, cur.height);
  }

  private async startScreencast(cdp: CdpConn, sid: string): Promise<void> {
    const cap = this.wantedCap();
    this.screencastOn = true;
    this.screencastCap = cap;
    await cdp.send('Page.startScreencast', {
      format: 'jpeg', quality: SCREENCAST_QUALITY, everyNthFrame: 1,
      ...(cap ? { maxWidth: cap.width, maxHeight: cap.height } : {}),
    }, sid).catch(() => {
      if (this.cdp !== cdp || this.sessionId !== sid) return;
      this.screencastOn = false;
      this.screencastCap = null;
    });
  }

  private onScreencastFrame(params: Record<string, unknown>, sid?: string): void {
    if (!sid || sid !== this.sessionId) return;
    const frameSessionId = typeof params.sessionId === 'number' ? params.sessionId : null;
    const data = typeof params.data === 'string' ? params.data : '';
    const metadata = params.metadata ?? {};
    if (frameSessionId === null) return;

    const meta = (metadata && typeof metadata === 'object' ? metadata : {}) as Record<string, unknown>;
    const dw = Number(meta.deviceWidth);
    const dh = Number(meta.deviceHeight);
    if (Number.isFinite(dw) && Number.isFinite(dh) && dw > 0 && dh > 0) {
      this.lastViewport = { width: Math.round(dw), height: Math.round(dh) };
      this.host.onFrameViewport?.(this.lastViewport.width, this.lastViewport.height);
    }

    if (this.visibleFullViewerCount() === 0) {
      void this.cdp?.send('Page.screencastFrameAck', { sessionId: frameSessionId }, sid).catch(() => {});
      return;
    }

    this.flushAck();
    const seq = ++this.frameSeq;
    this.pendingAck = { seq, frameSid: frameSessionId, cdpSid: sid };
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      this.flushAck();
    }, ACK_FALLBACK_MS);
    this.ackTimer.unref?.();

    this.broadcastFrame({ type: 'frame', data, metadata, seq, gen: this.gen });
  }

  private clearPendingAck(): void {
    this.gen++;
    for (const slot of this.frameSlots.values()) slot.pending = null;
    this.pendingAck = null;
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
  }

  private flushAck(): void {
    const pending = this.pendingAck;
    if (!pending) return;
    this.pendingAck = null;
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (pending.cdpSid !== this.sessionId || !this.cdp?.isOpen()) return;
    void this.cdp.send('Page.screencastFrameAck', { sessionId: pending.frameSid }, pending.cdpSid).catch(() => {});
  }

  private onVisibilityChanged(params: Record<string, unknown>, sid?: string): void {
    if (!sid || sid !== this.sessionId) return;
    if (params.visible === false && !this.overrideTargetId) {
      void this.detectVisibleTab();
    }
  }

  private startVisibilityPoll(): void {
    if (this.visibilityTimer) return;
    this.visibilityTimer = setInterval(() => {
      if (this.clients.size === 0 || this.overrideTargetId || !this.cdp?.isOpen()) return;
      const visibleTabs = [...this.targets.values()].filter((t) => this.isVisibleMainTarget(t.targetId));
      if (visibleTabs.length > 1) void this.detectVisibleTab();
    }, VISIBILITY_POLL_MS);
    this.visibilityTimer.unref?.();
    scheduler.observe({
      id: this.visibilityJobId,
      title: '浏览器可见标签轮询',
      group: 'browser',
      intervalMs: VISIBILITY_POLL_MS,
      note: '未收编：强实时轮询',
    });
  }

  /** 通过 document.visibilityState 找主窗口当前活动标签 */
  private detectVisibleTab(): Promise<void> {
    if (this.overrideTargetId) return Promise.resolve();
    if (!this.visibilityProbe) {
      this.visibilityProbe = this.probeVisibleTab(this.gen).finally(() => {
        this.visibilityProbe = null;
      });
    }
    return this.visibilityProbe;
  }

  private async probeVisibleTab(gen: number): Promise<void> {
    const stale = () => this.gen !== gen || !!this.overrideTargetId;
    const cdp = this.cdp;
    if (!cdp?.isOpen()) return;
    const candidates = [...this.targets.values()].filter((t) => this.isVisibleMainTarget(t.targetId));
    if (candidates.length <= 1) return;
    // 先查当前附着的标签是否仍可见
    if (this.sessionId && this.attachedTargetId) {
      const cur = await cdp.send<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        { expression: 'document.visibilityState', returnByValue: true },
        this.sessionId,
        2000,
      ).catch(() => null);
      if (stale()) return;
      if (cur?.result?.value === 'visible') return;
    }
    for (const t of candidates) {
      if (stale()) return;
      if (t.targetId === this.attachedTargetId) continue;
      const att = await cdp.send<{ sessionId?: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true }).catch(() => null);
      if (!att?.sessionId) continue;
      const r = await cdp.send<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        { expression: 'document.visibilityState', returnByValue: true },
        att.sessionId,
        2000,
      ).catch(() => null);
      await cdp.send('Target.detachFromTarget', { sessionId: att.sessionId }).catch(() => {});
      if (stale()) return;
      if (this.targets.has(t.targetId) && r?.result?.value === 'visible') {
        this.activeTargetId = t.targetId;
        await this.ensureAttached();
        this.broadcastTabs(false);
        return;
      }
    }
  }

  private onFrameNavigated(params: Record<string, unknown>, sid?: string): void {
    if (!sid || sid !== this.sessionId || !this.attachedTargetId) return;
    const frame = params.frame as { parentId?: unknown; url?: unknown } | undefined;
    if (!frame || frame.parentId) return;
    const url = typeof frame.url === 'string' ? frame.url : '';
    if (!url) return;
    const meta = this.targets.get(this.attachedTargetId);
    if (meta) {
      meta.url = url;
      void this.refreshFavicon(this.attachedTargetId, sid);
    }
    this.broadcast({ type: 'url', url }, true);
    this.host.onUrlChanged?.(url, this.attachedTargetId);
    this.broadcastTabs(false);
  }

  private onLoadingChange(params: Record<string, unknown>, sid: string | undefined, loading: boolean): void {
    if (!sid || sid !== this.sessionId || !this.attachedTargetId) return;
    const meta = this.targets.get(this.attachedTargetId);
    if (!meta || meta.loading === loading) return;
    meta.loading = loading;
    if (!loading) void this.refreshFavicon(this.attachedTargetId, sid);
    this.broadcastTabs(false);
  }

  private async refreshFavicon(targetId: string, sid: string): Promise<void> {
    if (!this.cdp?.isOpen() || this.sessionId !== sid) return;
    const r = await this.cdp.send<{ result?: { value?: unknown } }>(
      'Runtime.evaluate',
      { expression: FAVICON_JS, returnByValue: true },
      sid,
    ).catch(() => null);
    const fav = typeof r?.result?.value === 'string' && r.result.value ? r.result.value : undefined;
    const meta = this.targets.get(targetId);
    if (meta && meta.favicon !== fav) {
      meta.favicon = fav;
      this.broadcastTabs(false);
    }
  }

  private broadcastTabs(force: boolean): void {
    const list = this.tabs();
    const sig = JSON.stringify(list);
    if (!force && sig === this.lastTabsSig) return;
    this.lastTabsSig = sig;
    this.broadcast({ type: 'tabs', tabs: list }, false);
    this.host.onTabsChanged?.(list);
  }

  // ───── 不可见原生界面处理 ─────

  private onDialogOpening(params: Record<string, unknown>, sid?: string): void {
    if (!sid || sid !== this.sessionId) return;
    const id = crypto.randomBytes(6).toString('hex');
    const rawType = String(params.type ?? 'alert');
    const kind = (['alert', 'confirm', 'prompt', 'beforeunload'].includes(rawType) ? rawType : 'alert') as BrowserDialogMsg['kind'];
    const msg: BrowserDialogMsg = {
      type: 'cosyee_dialog',
      id,
      kind,
      message: typeof params.message === 'string' ? params.message : '',
      ...(typeof params.defaultPrompt === 'string' && kind === 'prompt' ? { defaultValue: params.defaultPrompt } : {}),
      url: typeof params.url === 'string' ? params.url : '',
    };
    this.dialogs.set(id, { msg, sessionId: sid });
    this.broadcast(msg, true);
  }

  private onDialogClosed(sid?: string): void {
    if (!sid) return;
    for (const [id, d] of [...this.dialogs.entries()]) {
      if (d.sessionId === sid) {
        this.dialogs.delete(id);
        this.emitDismiss(id);
      }
    }
  }

  private async onFileChooserOpened(params: Record<string, unknown>, sid?: string): Promise<void> {
    if (!sid || sid !== this.sessionId || !this.cdp?.isOpen()) return;
    const backendNodeId = typeof params.backendNodeId === 'number' ? params.backendNodeId : 0;
    if (!backendNodeId) return;
    const multiple = params.mode === 'selectMultiple';
    let accept: string | undefined;
    try {
      const desc = await this.cdp.send<{ node?: { attributes?: string[] } }>('DOM.describeNode', { backendNodeId }, sid);
      const attrs = desc.node?.attributes;
      if (Array.isArray(attrs)) {
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          if (attrs[i] === 'accept' && attrs[i + 1]) {
            accept = attrs[i + 1];
            break;
          }
        }
      }
    } catch { /* ignore */ }
    const id = crypto.randomBytes(6).toString('hex');
    this.files.set(id, { id, sessionId: sid, backendNodeId });
    const msg: BrowserFileMsg = {
      type: 'cosyee_file',
      id,
      multiple,
      ...(accept ? { accept } : {}),
    };
    this.broadcast(msg, true);
  }

  private onFetchPaused(params: Record<string, unknown>, sid?: string): void {
    if (!sid || sid !== this.sessionId || !this.cdp?.isOpen()) return;
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!requestId) return;
    void this.cdp.send('Fetch.continueRequest', { requestId }, sid).catch(() => {});
  }

  private onFetchAuthRequired(params: Record<string, unknown>, sid?: string): void {
    if (!sid || sid !== this.sessionId) return;
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    if (!requestId) return;
    const challenge = params.authChallenge as { origin?: unknown; realm?: unknown } | undefined;
    const id = crypto.randomBytes(6).toString('hex');
    this.auths.set(id, { id, sessionId: sid, requestId });
    const msg: BrowserAuthMsg = {
      type: 'cosyee_auth',
      id,
      origin: typeof challenge?.origin === 'string' ? challenge.origin : '',
      ...(typeof challenge?.realm === 'string' && challenge.realm ? { realm: challenge.realm } : {}),
    };
    this.broadcast(msg, true);
  }

  private emitDismiss(id: string): void {
    const msg: BrowserDismissMsg = { type: 'cosyee_dismiss', id };
    this.broadcast(msg, true);
  }

  // ───── 前端输入消息分发 ─────

  private onMouse(ws: WebSocket, message: Record<string, unknown>): void {
    if (!this.clients.has(ws) || !this.sessionId) return;
    const queue = this.mouseQueues.get(ws);
    if (queue) {
      const tail = queue.at(-1);
      if (tail && (tail.eventType ?? tail.event) === 'mouseMoved' &&
          (message.eventType ?? message.event) === 'mouseMoved' &&
          tail.buttons === message.buttons && tail.button === message.button && tail.modifiers === message.modifiers) {
        queue[queue.length - 1] = message;
      } else {
        queue.push(message);
      }
      return;
    }
    const pending = [message];
    this.mouseQueues.set(ws, pending);
    void this.drainMouse(ws, pending);
  }

  private async drainMouse(ws: WebSocket, queue: Array<Record<string, unknown>>): Promise<void> {
    while (this.mouseQueues.get(ws) === queue) {
      const next = queue.shift();
      if (!next) {
        this.mouseQueues.delete(ws);
        return;
      }
      await this.handleClientMessage(next, ws).catch(() => {});
    }
  }

  private async handleClientMessage(m: Record<string, unknown>, ws: WebSocket): Promise<void> {
    const type = String(m.type ?? '');
    if (type === 'ack') {
      if (this.pendingAck && m.seq === this.pendingAck.seq) this.flushAck();
      return;
    }
    if (type === 'cast_visible') {
      if (typeof m.visible !== 'boolean') return;
      const was = !this.hiddenClients.has(ws);
      if (m.visible) this.hiddenClients.delete(ws);
      else {
        this.hiddenClients.add(ws);
        this.frameSlots.delete(ws);
      }
      if (!was && m.visible) void this.detectVisibleTab();
      if (was !== m.visible) await this.syncCapabilities();
      return;
    }
    if (type === 'panel_size') {
      const w = Math.round(Number(m.width));
      const h = Math.round(Number(m.height));
      if (!Number.isFinite(w) || !Number.isFinite(h) || w < 100 || h < 100) return;
      const width = Math.min(w, 7680);
      const height = Math.min(h, 4320);
      const rawDpr = Number(m.dpr);
      const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(Math.max(rawDpr, 1), 2) : 1;
      this.panelSizes.set(ws, { width, height, dpr });
      this.host.onPanelSize?.(width, height);
      if (this.screencastOn && this.capChanged()) await this.syncCapabilities();
      return;
    }
    const cdp = this.cdp;
    const sid = this.sessionId;
    if (!cdp?.isOpen() || !sid) return;

    if (type === 'input_mouse') {
      const eventType = String(m.eventType ?? m.event ?? '');
      const x = Number(m.x);
      const y = Number(m.y);
      if (!eventType || !Number.isFinite(x) || !Number.isFinite(y)) return;
      const button = typeof m.button === 'string' ? m.button : 'none';
      const buttons = typeof m.buttons === 'number' ? m.buttons : undefined;

      // 左键点在 <select> 上时：取出选项发给前端自绘，不弹出不可见的原生下拉窗
      if (eventType === 'mousePressed' && button === 'left') {
        type Probe = { result?: { value?: { rect: { x: number; y: number; w: number; h: number }; multiple: boolean; options: BrowserSelectOption[] } | null } };
        let probeTimer: NodeJS.Timeout | undefined;
        const probe = await Promise.race([
          cdp.send<Probe>('Runtime.evaluate', { expression: SELECT_PROBE_JS(x, y), returnByValue: true }, sid).catch(() => null),
          // 页面卡住时不拖住点击：超时按普通点击处理
          new Promise<null>((resolve) => { probeTimer = setTimeout(() => resolve(null), SELECT_PROBE_TIMEOUT_MS); }),
        ]);
        clearTimeout(probeTimer);
        if (!this.clients.has(ws) || this.cdp !== cdp || this.sessionId !== sid) return;
        const sel = probe?.result?.value;
        if (sel && Array.isArray(sel.options)) {
          const id = crypto.randomBytes(6).toString('hex');
          this.selects.set(id, { id, sessionId: sid, x, y, multiple: sel.multiple, options: sel.options });
          const msg: BrowserSelectMsg = {
            type: 'cosyee_select',
            id,
            rect: sel.rect,
            multiple: sel.multiple,
            options: sel.options,
          };
          this.broadcast(msg, true);
          return;
        }
      }

      const heldButtons = buttons !== undefined ? buttons : button === 'left' ? 1 : button === 'right' ? 2 : button === 'middle' ? 4 : 0;
      const params: Record<string, unknown> = {
        type: eventType,
        x,
        y,
        button,
        ...(typeof m.clickCount === 'number' ? { clickCount: m.clickCount } : {}),
        ...(typeof m.modifiers === 'number' ? { modifiers: m.modifiers } : {}),
        ...(typeof m.deltaX === 'number' ? { deltaX: m.deltaX } : {}),
        ...(typeof m.deltaY === 'number' ? { deltaY: m.deltaY } : {}),
        ...(buttons !== undefined ? { buttons } : eventType === 'mouseMoved' && heldButtons > 0 ? { buttons: heldButtons } : {}),
      };
      if (eventType === 'mousePressed' || (eventType === 'mouseMoved' && heldButtons > 0)) {
        params.force = 0.5;
      }
      // 发送后不等待回包：同一 CDP 连接上的消息保序，连续移动/滚轮/点击可以直接流水发下去，
      // 不再每个事件串行等一次往返；左键按下前的下拉框探测仍在上面等待，保证顺序。
      void cdp.send('Input.dispatchMouseEvent', params, sid).catch(() => {});
      return;
    }

    if (type === 'input_keyboard') {
      const eventType = String(m.eventType ?? m.event ?? '');
      if (!eventType) return;
      const params: Record<string, unknown> = {
        type: eventType,
        ...(typeof m.key === 'string' ? { key: m.key } : {}),
        ...(typeof m.code === 'string' ? { code: m.code } : {}),
        ...(typeof m.text === 'string' ? { text: m.text } : {}),
        ...(typeof m.modifiers === 'number' ? { modifiers: m.modifiers } : {}),
        ...(typeof m.windowsVirtualKeyCode === 'number' ? { windowsVirtualKeyCode: m.windowsVirtualKeyCode } : {}),
        ...(typeof m.nativeVirtualKeyCode === 'number' ? { nativeVirtualKeyCode: m.nativeVirtualKeyCode } : {}),
      };
      await cdp.send('Input.dispatchKeyEvent', params, sid).catch(() => {});
      return;
    }

    if (type === 'input_text') {
      const text = typeof m.text === 'string' ? m.text : '';
      if (!text || [...text].length > INPUT_TEXT_MAX) return;
      await cdp.send('Input.insertText', { text }, sid).catch(() => {});
      return;
    }

    const cm = m as unknown as BrowserClientMsg;
    if (cm.type === 'answer_dialog') {
      const pending = this.dialogs.get(cm.id);
      if (!pending) return;
      this.dialogs.delete(cm.id);
      await cdp.send(
        'Page.handleJavaScriptDialog',
        { accept: Boolean(cm.accept), ...(typeof cm.text === 'string' ? { promptText: cm.text } : {}) },
        pending.sessionId,
      ).catch(() => {});
      this.emitDismiss(cm.id);
      return;
    }

    if (cm.type === 'answer_select') {
      const pending = this.selects.get(cm.id);
      if (!pending) return;
      this.selects.delete(cm.id);
      if (
        typeof cm.index === 'number'
        && cm.index >= 0
        && cm.index < pending.options.length
        && !pending.options[cm.index]?.disabled
      ) {
        if (!pending.multiple) {
          // 优先用真实键盘（Home + ArrowDown * 可用项偏移 + Enter）提交：
          // Home 落在第一个可用项上，ArrowDown 会跳过 disabled 项
          const focused = await cdp.send<{ result?: { value?: number | null } }>(
            'Runtime.evaluate',
            { expression: SELECT_FOCUS_JS(pending.x, pending.y), returnByValue: true },
            pending.sessionId,
          ).catch(() => null);
          if (focused?.result?.value !== null && focused?.result?.value !== undefined) {
            let steps = 0;
            for (let i = 0; i < cm.index; i++) {
              if (!pending.options[i]?.disabled) steps++;
            }
            await this.pressKey(cdp, pending.sessionId, 'Home', 'Home', 36);
            for (let i = 0; i < steps; i++) {
              await this.pressKey(cdp, pending.sessionId, 'ArrowDown', 'ArrowDown', 40);
            }
            await this.pressKey(cdp, pending.sessionId, 'Enter', 'Enter', 13, '\r');
          } else {
            await cdp.send('Runtime.evaluate', { expression: SELECT_APPLY_JS(pending.x, pending.y, cm.index), returnByValue: true }, pending.sessionId).catch(() => {});
          }
        } else {
          await cdp.send('Runtime.evaluate', { expression: SELECT_APPLY_JS(pending.x, pending.y, cm.index), returnByValue: true }, pending.sessionId).catch(() => {});
        }
      }
      this.emitDismiss(cm.id);
      return;
    }

    if (cm.type === 'answer_auth') {
      const pending = this.auths.get(cm.id);
      if (!pending) return;
      this.auths.delete(cm.id);
      // 严禁把 username / password 写进任何日志
      const authChallengeResponse =
        'cancel' in cm && cm.cancel
          ? { response: 'CancelAuth' }
          : {
              response: 'ProvideCredentials',
              username: 'username' in cm ? String(cm.username ?? '') : '',
              password: 'password' in cm ? String(cm.password ?? '') : '',
            };
      await cdp.send('Fetch.continueWithAuth', { requestId: pending.requestId, authChallengeResponse }, pending.sessionId).catch(() => {});
      this.emitDismiss(cm.id);
      return;
    }

    if (cm.type === 'answer_file') {
      const pending = this.files.get(cm.id);
      if (!pending) return;
      this.files.delete(cm.id);
      if ('cancel' in cm && cm.cancel) {
        this.host.cleanupUpload(cm.id);
      } else if ('done' in cm && cm.done) {
        const paths = this.host.consumeUploadFiles(cm.id);
        if (paths.length > 0) {
          await cdp.send('DOM.setFileInputFiles', { files: paths, backendNodeId: pending.backendNodeId }, pending.sessionId).catch(() => {});
        }
      }
      this.emitDismiss(cm.id);
    }
  }

  private async pressKey(cdp: CdpConn, sid: string, key: string, code: string, vk: number, text?: string): Promise<void> {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) }, sid).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }, sid).catch(() => {});
  }
}
