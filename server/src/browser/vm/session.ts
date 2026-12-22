import type { BrowserStateMsg, BrowserTabOwner, BrowserTabsMsg } from '@cosyee/shared';
import { EngineFault, fault, type Link } from '../../engine/contract.js';
import { sanitize, type Action, type Input, type Page, type Picture } from './protocol.js';

export type Access = 'start' | 'new' | 'view' | 'input' | 'navigate' | 'close' | 'give' | 'control' | 'window';
export type Authorize = (actor: BrowserTabOwner, profileId: string, op: Access, targetId?: string) => boolean;

type Output = BrowserStateMsg | BrowserTabsMsg | (Picture & { type: 'frame'; seq: number; gen: number });
type ViewerInput = Input | { type: 'ack'; seq: number } | { type: 'cast_visible'; visible: boolean };
interface Tab {
  owner: BrowserTabOwner;
  origin?: BrowserTabOwner;
  paused: boolean;
  windowPaused?: boolean;
  pending?: Promise<unknown>;
}

const user: BrowserTabOwner = { kind: 'user', caller: 'main', label: '用户' };

function denied(): never {
  throw fault('AUTH_REQUIRED', '浏览器操作未授权或页签已暂停');
}

function same(a: BrowserTabOwner, b: BrowserTabOwner): boolean {
  return a.kind === b.kind && a.caller === b.caller;
}

function sanitizeInput(input: Input): Input {
  try {
    return sanitize(input);
  } catch {
    throw fault('INVALID_ARGUMENT', '无效的浏览器输入');
  }
}

/** 只在宿主可信侧使用。actor 来自会话鉴权，不能由客户端自报。 */
export class BrowserSession {
  private readonly tabs = new Map<string, Tab>();
  private readonly observers = new Set<() => void>();
  private readonly off: (() => void)[];
  private readonly pictures = new Map<string, Promise<Picture>>();
  private windows = 0;
  private disposed = false;
  private pendingCreates = 0;
  private seq = 0;

  constructor(
    private readonly link: Link,
    private readonly profileId: string,
    private readonly authorize: Authorize,
    private readonly check: () => void,
    private readonly changed: () => void,
  ) {
    this.off = [
      link.on('browser.page', p => this.add(p as Page)),
      link.on('browser.gone', id => { if (this.tabs.delete(id as string)) this.notify(); }),
    ];
  }

  async start(key: string, netns: string, signal?: AbortSignal): Promise<void> {
    const pages = await this.link.call<Page[]>('browser.start', { key, netns },
      signal ? { timeoutMs: 20000, signal } : { timeoutMs: 20000 });
    // 服务重启后不猜测旧授权。未确认状态的页签保持暂停。
    for (const page of pages) this.add(page);
  }

  private add(page: Page): void {
    if (this.tabs.has(page.targetId) || this.disposed) return;
    const source = page.openerId && this.tabs.get(page.openerId);
    this.tabs.set(page.targetId, source ? { owner: source.owner, origin: source.origin,
      paused: source.paused || this.windows > 0 } : { owner: user, paused: true });
    this.notify();
  }

  get count(): number { return this.tabs.size; }
  get busy(): boolean {
    return this.observers.size > 0 || this.pendingCreates > 0 ||
      [...this.tabs.values()].some(t => t.owner.kind !== 'user' || t.pending);
  }

  private notify(): void {
    this.changed();
    for (const listener of this.observers) listener();
  }

  private checkLink(): void {
    try {
      this.check();
    } catch {
      throw fault('EGRESS_BLOCKED', '隔离浏览器出口未核验或已阻断', { retryable: true });
    }
  }

  private allow(actor: BrowserTabOwner, op: Access, id?: string): void {
    this.checkLink();
    if (this.disposed || !this.authorize(actor, this.profileId, op, id)) denied();
  }

  private tab(actor: BrowserTabOwner, id: string, op: Access): Tab {
    this.allow(actor, op, id);
    const tab = this.tabs.get(id);
    if (!tab || (actor.kind !== 'user' && !same(tab.owner, actor))) denied();
    return tab;
  }

  private call<T>(action: Action): Promise<T> {
    return this.link.call<T>('browser.action', action, { timeoutMs: 10000 });
  }

  list(actor: BrowserTabOwner, viewing: string | null = null): BrowserTabsMsg {
    this.allow(actor, 'view');
    const tabs: BrowserTabsMsg['tabs'] = [];
    for (const [targetId, t] of this.tabs) {
      if ((actor.kind === 'user' || same(t.owner, actor)) && this.authorize(actor, this.profileId, 'view', targetId)) {
        tabs.push({ targetId, title: '', url: '', paused: t.paused, owner: { ...t.owner }, ai: false,
          active: targetId === viewing });
      }
    }
    return { type: 'cosyee_tabs', tabs, viewing: tabs.some(t => t.active) ? viewing : null };
  }

  async create(actor: BrowserTabOwner): Promise<string> {
    this.allow(actor, 'new');
    if (this.windows || this.pendingCreates >= 8) denied();
    this.pendingCreates++;
    try {
      const id = await this.call<string>(actor.kind === 'user' ? { type: 'new' } :
        { type: 'new', context: `${actor.kind}:${actor.caller}` });
      this.allow(actor, 'new');
      const tab = this.tabs.get(id);
      if (!tab || this.windows || tab.owner !== user) denied();
      tab.owner = { ...actor };
      tab.paused = actor.kind === 'user';
      return id;
    } finally {
      this.pendingCreates--;
      this.notify();
    }
  }

  /** 先锁定该页，再等待已发出的操作完成；移交、接管期间不允许新的自动操作插队。 */
  async control(actor: BrowserTabOwner, id: string, owner: 'ai' | 'user'): Promise<void> {
    const tab = this.tab(actor, id, 'control');
    if (actor.kind !== 'user' || (owner !== 'ai' && owner !== 'user') || (owner === 'ai' && this.windows)) denied();
    tab.paused = owner === 'user';
    tab.windowPaused = undefined;
    this.notify();
    await tab.pending?.catch(() => {});
  }

  async give(actor: BrowserTabOwner, id: string, to: BrowserTabOwner): Promise<void> {
    const t = this.tab(actor, id, 'give');
    this.allow(to, 'view', id);
    if ((t.paused && actor.kind !== 'user') || this.windows) denied();
    const from = t.owner;
    t.origin = to.kind === 'delegate' ? t.origin ?? from : undefined;
    t.owner = { ...to };
    this.notify();
    await t.pending?.catch(() => {});
  }

  release(actor: BrowserTabOwner): void {
    if (actor.kind === 'user') return;
    for (const t of this.tabs.values()) {
      if (t.origin && same(t.origin, actor)) t.origin = undefined;
      if (!same(t.owner, actor)) continue;
      // 归还保留当前暂停状态，完整窗口关闭时也不替新主人恢复操作。
      t.owner = t.origin && this.authorize(t.origin, this.profileId, 'view') ? t.origin : user;
      t.origin = undefined;
      t.windowPaused = undefined;
    }
    this.notify();
  }

  async operate(actor: BrowserTabOwner, id: string, op: Input | { type: 'navigate'; url: string } | { type: 'close' },
    window = false): Promise<void> {
    const action = op.type === 'navigate' || op.type === 'close' ? op.type : 'input';
    const tab = this.tab(actor, id, action);
    if (window) {
      this.allow(actor, 'window', id);
      if (actor.kind !== 'user' || !this.windows || action !== 'input') denied();
    }
    if (actor.kind === 'user' ? !tab.paused : tab.paused || this.windows) denied();
    if (tab.pending) throw fault('CONFLICT', '请等待上一个页签操作完成', { retryable: true });
    const request: Action = op.type === 'navigate' ? { type: 'navigate', targetId: id, url: op.url }
      : op.type === 'close' ? { type: 'close', targetId: id }
      : { type: 'input', targetId: id, window, input: sanitizeInput(op) };
    const work = tab.pending = this.call(request);
    try {
      await work;
    } catch (error) {
      if (op.type === 'navigate' && error instanceof EngineFault && error.code === 'EGRESS_BLOCKED' &&
          error.error.detail?.navigation === true) {
        // 先核对这个身份的出口；出口正常时只是目标站点不可达。
        this.checkLink();
        throw fault('ENGINE_UNAVAILABLE', '目标站点无法访问', { retryable: true });
      }
      throw error;
    } finally {
      tab.pending = undefined;
    }
  }

  private pauseForWindow(): void {
    for (const t of this.tabs.values()) {
      if (!t.paused) {
        t.paused = true;
        t.windowPaused = true;
      }
    }
  }

  private restoreWindow(): void {
    for (const t of this.tabs.values()) {
      if (!t.windowPaused) continue;
      t.windowPaused = undefined;
      if (t.paused) t.paused = false;
    }
  }

  async screenshot(actor: BrowserTabOwner, id: string): Promise<Picture> {
    this.tab(actor, id, 'view');
    const result = await this.picture(id, false);
    this.tab(actor, id, 'view');
    return result;
  }

  private picture(id: string, window: boolean): Promise<Picture> {
    const key = window ? 'window' : 'page:' + id;
    const existing = this.pictures.get(key);
    if (existing) return existing;
    const work = this.call<Picture>({ type: 'frame', targetId: id, window })
      .finally(() => this.pictures.delete(key));
    this.pictures.set(key, work);
    return work;
  }

  /** 一个订阅固定一个页签。每次只留一帧在途，收到 ack 后再取，隐藏和断开均不轮询。 */
  async watch(actor: BrowserTabOwner, id: string, send: (message: Output) => void, window = false) {
    this.tab(actor, id, 'view');
    if (window) {
      this.allow(actor, 'window', id);
      if (actor.kind !== 'user' || this.windows) denied();
      this.windows++;
      this.pauseForWindow();
      this.notify();
      try {
        await Promise.allSettled([...this.tabs.values()].map(t => t.pending));
        this.tab(actor, id, 'window');
        await this.call({ type: 'release' });
        await this.call({ type: 'activate', targetId: id });
      } catch (error) {
        this.windows--;
        this.restoreWindow();
        this.notify();
        throw error;
      }
    }

    let visible = false;
    let closed = false;
    let gen = 0;
    let waiting = 0;
    let timer: NodeJS.Timeout | undefined;
    const checkView = () => {
      if (closed) denied();
      if (window) this.allow(actor, 'window', id);
      return this.tab(actor, id, 'view');
    };
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      this.observers.delete(state);
      if (window) {
        this.windows--;
        this.restoreWindow();
        this.notify();
        void this.call({ type: 'release' }).catch(() => {});
      } else {
        this.changed();
      }
    };
    const state = () => {
      try {
        const tab = checkView();
        send(this.list(actor, id));
        send({ type: 'cosyee_state', display: 'hidden', viewing: id, paused: tab.paused,
          tabOwner: { ...tab.owner }, ai: { active: false } });
      } catch { close(); }
    };
    const frame = async () => {
      const version = gen;
      try {
        checkView();
        const { data, metadata } = await this.picture(id, window);
        if (closed || !visible || version !== gen) return;
        checkView();
        waiting = ++this.seq;
        send({ type: 'frame', seq: waiting, gen, data,
          metadata: { deviceWidth: metadata.deviceWidth, deviceHeight: metadata.deviceHeight } });
      } catch { close(); }
    };
    this.observers.add(state);
    state();
    this.changed();
    return {
      close,
      receive: async (msg: ViewerInput) => {
        checkView();
        if (msg.type === 'ack') {
          if (waiting && msg.seq === waiting) {
            waiting = 0;
            timer = setTimeout(frame, 100);
          }
        } else if (msg.type === 'cast_visible') {
          if (typeof msg.visible !== 'boolean' || msg.visible === visible) return;
          clearTimeout(timer);
          visible = msg.visible;
          waiting = 0;
          gen++;
          if (visible) await frame();
        } else {
          if (!visible) denied();
          await this.operate(actor, id, sanitizeInput(msg), window);
        }
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.off) off();
    for (const observer of this.observers) observer();
    this.tabs.clear();
  }
}
