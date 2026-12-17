import { scheduler } from '../scheduler/index.js';
import type { CdpConn } from './cdpConn.js';

const BROWSER_TAKEOVER_JOB = 'browser.takeover.poll';
/** 按下后迟迟没有松开时的兜底恢复时间 */
const INPUT_HOLD_MS = 1_000;

export const pingOverlay = `(() => {
  window.__cosyeeAiPass = window.__cosyeeAiPass === true;
  if (document.getElementById('__cosyeeAiOverlay')) return;
  const host = document.createElement('div');
  host.id = '__cosyeeAiOverlay';
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const root = host.attachShadow({mode:'closed'});
  const shield = document.createElement('div');
  shield.style.cssText = 'position:absolute;inset:0;pointer-events:auto;background:transparent;cursor:not-allowed';
  const border = document.createElement('div');
  border.style.cssText = 'position:absolute;inset:0;pointer-events:none;box-shadow:inset 0 0 0 2px rgba(255,140,60,.9),inset 0 0 40px rgba(255,140,60,.45)';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '⏸ 接管任务';
  button.tabIndex = -1;
  button.style.cssText = 'position:absolute;top:12px;left:50%;transform:translateX(-50%);pointer-events:auto;z-index:1;background:#262322;color:white;border:1px solid #ff963e;border-radius:99px;padding:9px 18px;cursor:pointer;font:600 14px system-ui';
  const applyPass = () => {
    const pass = window.__cosyeeAiPass === true;
    shield.style.pointerEvents = pass ? 'none' : 'auto';
    button.style.pointerEvents = pass ? 'none' : 'auto';
  };
  const stopEvent = e => { e.preventDefault(); e.stopImmediatePropagation(); };
  const blockTypes = ['pointerdown','pointerup','mousedown','mouseup','click','dblclick','auxclick','contextmenu','wheel','touchstart','touchmove','touchend','dragstart','selectstart'];
  for (const type of blockTypes) shield.addEventListener(type, stopEvent, { passive: false });
  const blockKey = e => {
    if (window.__cosyeeAiPass === true || !e.isTrusted) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const keyTypes = ['keydown','keypress','keyup'];
  for (const type of keyTypes) window.addEventListener(type, blockKey, true);
  window.__cosyeeOverlayPass = applyPass;
  window.__cosyeeOverlayCleanup = () => {
    for (const type of blockTypes) shield.removeEventListener(type, stopEvent);
    for (const type of keyTypes) window.removeEventListener(type, blockKey, true);
  };
  window.__cosyeeTakeover = 0;
  button.onclick = e => {
    e.stopPropagation();
    if (e.isTrusted && window.__cosyeeAiPass !== true) window.__cosyeeTakeover = Date.now();
  };
  root.append(shield, border, button);
  document.documentElement.append(host);
  applyPass();
})()`;

// 轻量探测：浮层在则只读一次待处理的接管点击并清零，不在时返回 -1 由调用方重建。
// 不调用 Runtime.enable / addBinding，避免额外暴露页面可检测的全局对象。
const probeOverlay = `(() => {
  const at = window.__cosyeeTakeover;
  window.__cosyeeTakeover = 0;
  if (typeof window.__cosyeeOverlayPass !== 'function' || !document.getElementById('__cosyeeAiOverlay')) return -1;
  return at;
})()`;
const setPassthrough = (on: boolean) => `(() => {
  window.__cosyeeAiPass = ${on ? 'true' : 'false'};
  try { window.__cosyeeOverlayPass?.(); } catch {}
})()`;
const remove = `(() => {
  window.__cosyeeAiPass = false;
  try { window.__cosyeeOverlayCleanup?.(); } catch {}
  window.__cosyeeOverlayCleanup = undefined;
  window.__cosyeeOverlayPass = undefined;
  document.getElementById('__cosyeeAiOverlay')?.remove();
  window.__cosyeeTakeover = 0;
})()`;

// 在 Chrome 自有连接上短暂附着，独立于正在投屏的 sessionId。
// 浮层在 AI 控制期间一直保留；遮罩拦截用户操作，AI 自己的 CDP 输入短暂放行。
export class TakeoverOverlay {
  private lastTick = 0;
  private session?: string;
  private attaching?: Promise<string | undefined>;
  private busy = false;
  private stopped = false;
  private passOpen = false;
  private pendingInputs = 0;
  private gestureHeld = false;
  private holdTimer?: NodeJS.Timeout;
  private readonly jobId: string;

  constructor(
    private cdp: CdpConn,
    profileId: string,
    private targetId: string,
    private click: () => void,
    private expire: () => void,
    private alive?: () => boolean,
  ) {
    this.jobId = scheduler.upsertKeyed({
      id: BROWSER_TAKEOVER_JOB,
      owner: 'browser:takeover',
      title: '轮询网页接管按钮',
      group: 'browser',
      lane: 'memory',
      cost: 'low',
      schedule: { kind: 'interval', everyMs: 200 },
      run: () => this.tick(),
    }, `${profileId}:${targetId}`);
  }

  /** AI 指令到达时尽快注入/刷新浮层（定时轮询仍会持续保持） */
  ping() {
    if (Date.now() - this.lastTick >= 400) void this.tick();
  }

  private ensureSession(): Promise<string | undefined> {
    if (this.stopped) return Promise.resolve(undefined);
    if (this.session) return Promise.resolve(this.session);
    this.attaching ??= this.cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: this.targetId, flatten: true })
      .then((attached) => {
        if (!this.stopped) this.session = attached.sessionId;
        return this.session;
      })
      .finally(() => { this.attaching = undefined; });
    return this.attaching;
  }

  /** AI 即将向网页发输入：临时禁用遮罩的命中检测，让 AI 的点击/按键落到网页元素上 */
  async beginInput(method: string, inputType?: string): Promise<void> {
    if (this.stopped) return;
    // Input.insertText 直接写入当前焦点编辑区，不经过遮罩命中检测，无需放行遮罩
    if (method === 'Input.insertText') return;
    this.pendingInputs++;
    if (inputType === 'mousePressed' || inputType === 'touchStart' || inputType === 'keyDown' || inputType === 'rawKeyDown') {
      this.gestureHeld = true;
      if (this.holdTimer) clearTimeout(this.holdTimer);
      this.holdTimer = setTimeout(() => {
        this.holdTimer = undefined;
        this.gestureHeld = false;
        this.releaseIfIdle();
      }, INPUT_HOLD_MS);
      this.holdTimer.unref?.();
    }
    if (this.passOpen) return;
    this.passOpen = true;
    try {
      const sessionId = await this.ensureSession();
      if (!sessionId || this.stopped) return;
      await this.cdp.send('Runtime.evaluate', { expression: setPassthrough(true), returnByValue: true }, sessionId);
    } catch {
      // 页面可能在跳转；下一条指令或轮询会重新附着。
    }
  }

  /** AI 输入已回包：松开/抬起或普通指令回包后立即恢复遮罩，按压期间保持放行 */
  endInput(method: string, inputType?: string): void {
    if (this.stopped) return;
    if (method === 'Input.insertText') return;
    if (this.pendingInputs > 0) this.pendingInputs--;
    if (inputType === 'mouseReleased' || inputType === 'touchEnd' || inputType === 'touchCancel' || inputType === 'keyUp') {
      this.gestureHeld = false;
      if (this.holdTimer) {
        clearTimeout(this.holdTimer);
        this.holdTimer = undefined;
      }
    }
    this.releaseIfIdle();
  }

  private releaseIfIdle(): void {
    if (this.stopped || !this.passOpen || this.pendingInputs > 0 || this.gestureHeld) return;
    this.passOpen = false;
    const sessionId = this.session;
    if (!sessionId) return;
    void this.cdp.send('Runtime.evaluate', { expression: setPassthrough(false), returnByValue: true }, sessionId).catch(() => {});
  }

  private async tick() {
    if (this.busy || this.stopped) return;
    if (this.alive && !this.alive()) {
      this.stop();
      this.expire();
      return;
    }
    this.busy = true;
    this.lastTick = Date.now();
    try {
      const sessionId = await this.ensureSession();
      if (!sessionId || this.stopped) return;
      const result = await this.cdp.send<{ result?: { value?: number } }>('Runtime.evaluate',
        { expression: probeOverlay, returnByValue: true }, sessionId);
      let at = result.result?.value ?? 0;
      if (at === -1) {
        // 浮层不在（首次注入或页面跳转后重建）：注入后立刻按 Node 侧当前放行状态同步遮罩
        const inject = `${pingOverlay};\nwindow.__cosyeeAiPass = ${this.passOpen ? 'true' : 'false'};\nwindow.__cosyeeOverlayPass?.();`;
        await this.cdp.send('Runtime.evaluate', { expression: inject, returnByValue: true }, sessionId);
        at = 0;
      }
      if (!this.stopped && Number.isFinite(at) && at > 0) this.click();
    } catch {
      // 页面跳转、关闭或调试连接断开，下一条操作可重新附着。
    } finally {
      this.busy = false;
      if (this.stopped) void this.detach();
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
    scheduler.unregister(this.jobId);
    if (!this.busy) void this.detach();
  }

  private async detach() {
    const sessionId = this.session;
    if (!sessionId) return;
    this.session = undefined;
    await this.cdp.send('Runtime.evaluate', { expression: remove }, sessionId).catch(() => {});
    await this.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}
