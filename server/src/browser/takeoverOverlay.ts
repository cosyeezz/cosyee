import { scheduler } from '../scheduler/index.js';
import type { CdpConn } from './cdpConn.js';

const BROWSER_TAKEOVER_JOB = 'browser.takeover.poll';

export const pingOverlay = `(() => {
  const existing = document.getElementById('__cosyeeAiOverlay');
  if (existing) { existing.lastPing = Date.now(); return; }
  const host = document.createElement('div');
  host.id = '__cosyeeAiOverlay';
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;transition:opacity .2s';
  const root = host.attachShadow({mode:'closed'});
  const border = document.createElement('div');
  border.style.cssText = 'position:absolute;inset:0;pointer-events:none;box-shadow:inset 0 0 0 2px rgba(255,140,60,.9),inset 0 0 40px rgba(255,140,60,.45)';
  const button = document.createElement('button');
  button.textContent = '⏸ 接管任务';
  button.tabIndex = -1;
  button.style.cssText = 'position:absolute;top:12px;left:50%;transform:translateX(-50%);pointer-events:auto;background:#262322;color:white;border:1px solid #ff963e;border-radius:99px;padding:9px 18px;cursor:pointer;font:600 14px system-ui';
  window.__cosyeeTakeover = 0;
  button.onclick = e => { if (e.isTrusted) window.__cosyeeTakeover = Date.now(); };
  root.append(border, button);
  document.documentElement.append(host);
  host.lastPing = Date.now();
  const timer = setInterval(() => {
    const age = Date.now() - host.lastPing;
    if (!host.isConnected || age >= 4200) { clearInterval(timer); host.remove(); }
    else host.style.opacity = age >= 4000 ? '0' : '1';
  }, 100);
})()`;

const poll = '(() => { const at = window.__cosyeeTakeover; window.__cosyeeTakeover = 0; return at; })()';
const remove = "document.getElementById('__cosyeeAiOverlay')?.remove(); window.__cosyeeTakeover = 0";

export function acceptClick(at: number, pressed?: number) {
  return Number.isFinite(at) && at > 0 && (pressed === undefined || pressed > at || at - pressed > 600);
}

// 在 Chrome 自有连接上短暂附着，独立于正在投屏的 sessionId。
export class TakeoverOverlay {
  private lastPing = 0;
  private pressed?: number;
  private session?: string;
  private busy = false;
  private stopped = false;
  private readonly jobId: string;

  constructor(private cdp: CdpConn, profileId: string, private targetId: string, private click: () => void, private expire: () => void) {
    this.jobId = scheduler.upsertKeyed({
      id: BROWSER_TAKEOVER_JOB,
      owner: 'browser:takeover',
      title: '轮询网页接管按钮',
      group: 'browser',
      lane: 'memory',
      cost: 'low',
      schedule: { kind: 'interval', everyMs: 500 },
      run: () => this.tick(false),
    }, `${profileId}:${targetId}`);
  }

  ping(pressed?: number) {
    if (pressed !== undefined) this.pressed = pressed;
    if (Date.now() - this.lastPing >= 1000) void this.tick(true);
  }

  private async tick(inject: boolean) {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      if (inject) this.lastPing = Date.now();
      if (!this.session) {
        const attached = await this.cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: this.targetId, flatten: true });
        this.session = attached.sessionId;
      }
      if (!this.session || this.stopped) return;
      const result = await this.cdp.send<{ result?: { value?: number } }>('Runtime.evaluate',
        { expression: inject ? pingOverlay : poll, returnByValue: true }, this.session);
      if (!this.stopped && !inject && acceptClick(result.result?.value ?? 0, this.pressed)) this.click();
    } catch {
      // 页面跳转、关闭或调试连接断开，下一条操作可重新附着。
    } finally {
      this.busy = false;
      if (this.stopped) void this.detach();
      else if (Date.now() - this.lastPing >= 4300) this.expire();
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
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
