import type { BrowserTabOwner } from '@cosyee/shared';
import type WebSocket from 'ws';
import { EngineFault, type BrowserEgress, type NamespaceNetwork, type SandboxHost, type VmHost, type VmUseTracker } from '../../engine/contract.js';
import { loginProfileAccount, loginProfileId, loginProfileName, type LoginProfileType } from '../../egress/loginProfile.js';
import { scheduler } from '../../scheduler/index.js';
import { HttpError } from '../../workspaces.js';
import { browserCallerInfo, resolveTransferTarget } from '../caller.js';
import { BrowserFacade, mapBrowserError } from '../facade.js';
import { DEFAULT_PROFILE, normalizeUrl, type BrowserManager } from '../manager.js';
import { checkTabPermission } from '../permissions.js';
import { VmBrowserManager } from './manager.js';
import type { BrowserSession } from './session.js';

export interface VmBrowserServices {
  vm: VmHost;
  vmUse: VmUseTracker;
  network: NamespaceNetwork;
  sandbox: SandboxHost;
  browserEgress: BrowserEgress;
}

const user: BrowserTabOwner = { kind: 'user', caller: 'main', label: '用户' };
const unsupported = () => new HttpError(422, '虚拟机浏览器暂不支持此操作。可使用打开网址、切换或关闭标签页、鼠标、键盘、输入文字和截图。');
const noExit = () => new HttpError(403, '虚拟机浏览器没有可用出口，请先绑定账号网络并检查连接。');

function lookup(caller: unknown): BrowserTabOwner {
  if (typeof caller !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(caller)) throw new HttpError(400, '浏览器调用方标识无效');
  const info = browserCallerInfo(caller);
  if (!info) throw new HttpError(403, '浏览器调用方未登记或已失效');
  const { kind, label, sessionId } = info;
  return { caller, kind, label, sessionId };
}

function asHttp(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof EngineFault) {
    if (error.code === 'EGRESS_BLOCKED') return noExit();
    if (error.code === 'UNSUPPORTED') return unsupported();
    // 安装错误只转发本地固定文案，不透出命令输出或客体异常。
    if (/^(Chrome 安装源(配置失败|公钥指纹不匹配)|浏览器运行环境(准备失败|安装失败|安装后校验失败|版本标记写入失败)|无法识别虚拟机发行版)$/.test(error.message)) {
      return new HttpError(503, `${error.message}，请检查虚拟机网络和磁盘空间后重试。`);
    }
  }
  const mapped = mapBrowserError(error);
  return new HttpError(mapped.status, mapped.message);
}

type Body = Record<string, unknown>;
type Watcher = Awaited<ReturnType<BrowserFacade['watch']>>;

/** 正在进行的账号登录。真实登录地址只在这里取用，不返回给界面。 */
interface LoginIdentity {
  machine?: Machine;
  namespaceId: string | null;
  name: string;
  flowId: string;
  page(): string | null;
}

/** 界面拿到的登录地址，指向本服务自己。 */
export const loginPagePath = (flowId: string) => `/api/manage/logins/${flowId}/open`;

interface Machine {
  services: VmBrowserServices;
  manager: VmBrowserManager;
  facade: BrowserFacade;
}

/** 登录身份随账号，普通身份按实时网络绑定分流。 */
export class VmBrowserEntry {
  readonly facade?: BrowserFacade;
  private readonly primary?: Machine;
  private readonly machines = new Map<VmHost, Machine>();
  private sequence = 0;
  private closed = false;
  private readonly logins = new Map<string, LoginIdentity>();
  private readonly viewing = new Map<string, Map<string, string>>();
  private readonly streams = new Set<{ id: string; machine: Machine; refresh(): void; fail(): void }>();
  /** 正在等待浏览器打开的画面连接，只用于转发安装进度。 */
  private readonly waiting = new Set<{ id: string; machine: Machine; progress(message: string): void }>();

  constructor(private readonly local: BrowserManager, private readonly services?: VmBrowserServices, private readonly problem?: string,
    private readonly resolve?: (profileId: string) => VmBrowserServices | undefined) {
    if (services) this.primary = this.machine(services);
    this.facade = this.primary?.facade;
  }

  private machine(services: VmBrowserServices): Machine | undefined {
    const local = this.local;
    const { vm, vmUse, network, sandbox, browserEgress: egress } = services;
    if (!network.attachBrowser || !sandbox.openBrowser || !egress) return;
    const existing = this.machines.get(vm);
    if (existing) return existing.services.browserEgress === egress ? existing : undefined;
    const key = ++this.sequence;
    const manager = new VmBrowserManager({ vm, vmUse, egress,
      network: { ensure: network.ensure.bind(network), state: network.state.bind(network), onState: network.onState.bind(network),
        attachBrowser: network.attachBrowser.bind(network) },
      sandbox: { open: sandbox.open.bind(sandbox), openBrowser: sandbox.openBrowser.bind(sandbox) },
      profiles: () => [...(this.primary === machine ? local.allTabs().map(p => ({ profileId: p.id, label: p.name })) : []),
        ...this.activeLogins().filter(([, l]) => l.machine === machine).map(([profileId, l]) => ({ profileId, label: l.name }))],
      authorize: (actor, id) => {
        // 登录页里有账号凭据，只有用户能看和操作。
        if (this.route(id) !== machine || (loginProfileAccount(id) && actor.kind !== 'user')) return false;
        try {
          const current = lookup(actor.caller);
          return current.kind === actor.kind && current.sessionId === actor.sessionId;
        } catch { return false; }
      },
      scheduleIdle(id, close) {
        const idleKey = `${key}:${id}`;
        const job = `browser.idle:${idleKey}`;
        scheduler.upsertKeyed({ id: 'browser.idle', owner: `browser:${id}`, group: 'browser', title: '关闭空闲浏览器',
          lane: 'process', cost: 'medium', schedule: { kind: 'once', at: Date.now() + 3600000 },
          run: async () => { scheduler.unregister(job); await close(); } }, idleKey);
        return () => scheduler.unregister(job);
      },
      onFailure: id => { for (const stream of this.streams) if (stream.id === id && stream.machine === machine) stream.fail(); },
      onProgress: (id, message) => { for (const w of this.waiting) if (w.id === id && w.machine === machine) w.progress(message); },
    });
    // 门面在出口从空变为已绑定时会清理本机残留。登录身份和其他机器不能触碰本机。
    const facade = new BrowserFacade({ vm: manager, egress, requireVm: true, local: {
      allTabs: () => this.primary === machine ? local.allTabs() : [],
      session: () => { throw noExit(); },
      stopProfile: async id => {
        if (this.primary === machine && !loginProfileAccount(id)) await local.stopProfile(id);
      },
    } });
    const machine: Machine = { services, manager, facade };
    this.machines.set(vm, machine);
    facade.onChange(() => {
      for (const id of this.viewing.keys()) if (this.route(id) === machine && !manager.current(id)) this.viewing.delete(id);
      for (const stream of this.streams) if (stream.machine === machine) stream.refresh();
    });
    return machine;
  }

  private resolveServices(id: string) {
    // 已接入账号分派时，解析失败绝不能使用默认机。
    try { return this.resolve ? this.resolve(id) : this.services; } catch { return undefined; }
  }

  private route(id: string): Machine | undefined {
    if (this.closed) return;
    if (!loginProfileAccount(id)) {
      if (!this.resolve) return this.primary;
      const services = this.resolveServices(id);
      return services && services.vm === this.primary?.services.vm ? this.primary : undefined;
    }
    const login = this.logins.get(id);
    if (!login?.machine || !login.namespaceId) return;
    const current = this.resolveServices(id);
    const original = login.machine.services;
    if (current?.vm === original.vm && current.browserEgress === original.browserEgress &&
        current.browserEgress.namespaceOf(id) === login.namespaceId) return login.machine;
  }

  usesGuest(id: string): boolean {
    return !!loginProfileAccount(id) || this.services?.browserEgress.namespaceOf(id) != null;
  }

  release(caller: string): void {
    for (const selection of this.viewing.values()) selection.delete(caller);
    for (const kind of ['session', 'delegate'] as const) this.facade?.release({ caller, kind, label: '' });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const stream of this.streams) stream.fail();
    this.logins.clear();
    const machines = [...this.machines.values()];
    this.machines.clear();
    await Promise.all(machines.map(({ facade, manager }) => { facade.dispose(); return manager.dispose(); }));
  }

  private activeLogins() {
    return [...this.logins].filter(([id]) => this.route(id));
  }

  private async stopLogin(id: string, login: LoginIdentity) {
    this.viewing.delete(id);
    for (const stream of this.streams) if (stream.id === id) stream.fail();
    const machine = login.machine;
    if (!machine) return;
    try {
      // 只清理登记时的机器，即使账号已换机或解绑。
      await machine.facade.stopVm(id);
      machine.facade.notifyChanged();
    } finally {
      if (machine !== this.primary && this.machines.get(machine.services.vm) === machine &&
          ![...this.logins.values()].some(l => l.machine === machine)) {
        this.machines.delete(machine.services.vm);
        machine.facade.dispose();
        await machine.manager.dispose();
      }
    }
  }

  /** 登记一次账号登录，它的浏览器身份随即出现在身份列表里。返回的函数结束登录并关掉这个浏览器。 */
  beginLogin(type: LoginProfileType, accountId: string, label: string, flowId: string, page: () => string | null): () => Promise<void> {
    const id = loginProfileId(type, accountId);
    if (this.closed) throw noExit();
    const services = this.resolveServices(id);
    const previous = this.logins.get(id);
    const login: LoginIdentity = { name: loginProfileName(type, label), flowId, page,
      namespaceId: services?.browserEgress.namespaceOf(id) ?? null, machine: services && this.machine(services) };
    this.logins.set(id, login);
    if (previous) void this.stopLogin(id, previous).catch(() => {});
    login.machine?.facade.notifyChanged();
    return async () => {
      if (this.logins.get(id) !== login) return;
      this.logins.delete(id);
      await this.stopLogin(id, login);
    };
  }

  /** 在登录身份里打开真正的登录页，返回身份名称供提示用。 */
  async openLogin(flowId: string): Promise<{ profile: string; name: string; targetId: string }> {
    try {
      const found = [...this.logins].find(([, l]) => l.flowId === flowId);
      if (found && !this.route(found[0])) throw noExit();
      const url = found?.[1].page();
      if (!found || !url) throw new HttpError(404, '登录已结束，请重新登录');
      const [id, { name }] = found;
      const s = await this.open(id, user);
      const target = this.target(id, s, user) ?? await s.create(user);
      if (this.logins.get(id) !== found[1] || !this.route(id)) throw noExit();
      this.select(id, user, target);
      await s.operate(user, target, { type: 'navigate', url });
      return { profile: id, name, targetId: target };
    } catch (error) { throw asHttp(error); }
  }

  /** 界面从登录框打开的是本服务的登录地址，虚拟机浏览器访问不到，换成真正的登录页。 */
  private loginOf(url: string | undefined): [string, LoginIdentity] | undefined {
    if (!url || !this.logins.size) return;
    const { pathname } = new URL(url);
    return [...this.logins].find(([, l]) => pathname === loginPagePath(l.flowId));
  }

  private async open(id: string, actor: BrowserTabOwner): Promise<BrowserSession> {
    const machine = this.route(id);
    if (!machine) throw this.problem ? new HttpError(503, `虚拟机不可用：${this.problem}`) : noExit();
    const login = this.logins.get(id);
    const opened = await machine.facade.open(id, actor);
    if (opened.backend !== 'vm' || this.route(id) !== machine || this.logins.get(id) !== login) throw noExit();
    return opened.session;
  }

  private select(id: string, actor: BrowserTabOwner, target: string): void {
    const selection = this.viewing.get(id) ?? new Map<string, string>();
    selection.set(actor.caller, target);
    this.viewing.set(id, selection);
    if (actor.kind !== 'user') return;
    for (const stream of this.streams) if (stream.id === id) stream.refresh();
  }

  private target(id: string, s: BrowserSession, actor: BrowserTabOwner): string | undefined {
    const tabs = s.list(actor).tabs;
    return tabs.find(t => t.targetId === this.viewing.get(id)?.get(actor.caller))?.targetId ?? tabs[0]?.targetId;
  }

  async request(method: string, path: string, body: Body, agent: boolean, allowLoginPage?: (id: string) => boolean): Promise<unknown> {
    try {
      if (method === 'GET' && path === '/api/browser') {
        const status = this.local.status();
        return { ...status, profiles: status.profiles.map(p => {
          if (!this.usesGuest(p.id)) return p;
          const running = !!this.route(p.id)?.manager.current(p.id);
          return { ...p, running, display: running ? 'hidden' : 'closed' };
        }).concat(agent ? [] : this.activeLogins().map(([id, l]) => {
          const running = !!l.machine?.manager.current(id);
          return { ...status.profiles[0], id, name: l.name, url: null, title: null, running, display: running ? 'hidden' : 'closed' };
        })) };
      }
      if (method === 'GET' && path === '/api/browser/profile-tabs') {
        return { profiles: this.local.allTabs().map(p => {
          if (!this.usesGuest(p.id)) return p;
          const s = this.route(p.id)?.manager.current(p.id);
          return { ...p, running: !!s, tabs: s?.list(user, this.viewing.get(p.id)?.get(user.caller)).tabs ?? [] };
        }).concat(agent ? [] : this.activeLogins().map(([id, l]) => {
          const s = l.machine?.manager.current(id);
          return { id, name: l.name, running: !!s, tabs: s?.list(user, this.viewing.get(id)?.get(user.caller)).tabs ?? [] };
        })) };
      }
      if (method === 'POST' && agent && path === '/api/browser/agent/vm' && body.action === 'location') {
        return { guest: this.usesGuest(String(body.profile ?? DEFAULT_PROFILE)) };
      }
      if (method !== 'POST') throw unsupported();
      if (agent !== (path === '/api/browser/agent/vm')) throw new HttpError(403, '请使用对应的浏览器入口');
      const stop = /^\/api\/browser\/profiles\/([^/]+)\/stop$/.exec(path);
      if (stop) {
        const id = decodeURIComponent(stop[1]);
        const machine = this.route(id);
        if (!machine) throw noExit();
        await machine.facade.stopVm(id);
        return { ok: true };
      }
      const isAgent = path === '/api/browser/agent/vm';
      if (!isAgent && !['/api/browser/tab', '/api/browser/open', '/api/browser/control'].includes(path)) throw unsupported();
      const actor = agent ? lookup(body.caller) : user;
      if (agent && actor.kind === 'user') throw new HttpError(403, '代理不能以用户身份操作浏览器');
      const id = String(body.profile ?? DEFAULT_PROFILE);
      const action = isAgent || path === '/api/browser/tab' ? body.action : path.slice('/api/browser/'.length);
      if (!['open', 'new', 'switch', 'close', 'control', 'give', 'input', 'screenshot', 'list'].includes(String(action))) throw unsupported();
      const url = action === 'open' || (action === 'new' && body.url) ? normalizeUrl(typeof body.url === 'string' ? body.url : '') : undefined;
      if ((action === 'switch' || action === 'give' || (!agent && action === 'close')) &&
          (typeof body.targetId !== 'string' || !body.targetId)) throw new HttpError(400, '缺少标签页标识');
      const login = agent ? undefined : this.loginOf(url);
      if (login) {
        if (!allowLoginPage?.(login[1].flowId)) throw new HttpError(403, '仅允许发起登录的界面打开');
        if (login[0] !== id) throw new HttpError(409, `请先把浏览器身份切换为「${login[1].name}」，再打开登录页`);
        const { targetId } = await this.openLogin(login[1].flowId);
        return { targetId, url, title: '' };
      }
      const s = await this.open(id, actor);
      let target = typeof body.targetId === 'string' && body.targetId || this.target(id, s, actor);
      if (action === 'list') return s.list(actor, target);
      if (action === 'new' || (action === 'open' && !target)) target = await s.create(actor);
      if (!target || !s.list(actor).tabs.some(t => t.targetId === target)) throw new HttpError(404, '没有可操作的标签页，请先打开网址');
      switch (action) {
        case 'open': case 'new': case 'switch':
          this.select(id, actor, target);
          if (url) await s.operate(actor, target, { type: 'navigate', url });
          return { targetId: target, url, title: '' };
        case 'close': await s.operate(actor, target, { type: 'close' }); break;
        case 'input': {
          const input = body.input as Parameters<BrowserSession['operate']>[2];
          if (!input || !['input_mouse', 'input_keyboard', 'input_text'].includes(input.type)) throw unsupported();
          await s.operate(actor, target, input); break;
        }
        case 'screenshot': return s.screenshot(actor, target);
        case 'control':
          if (body.owner !== 'ai' && body.owner !== 'user') throw new HttpError(400, '操作权无效');
          await s.control(actor, target, body.owner); break;
        case 'give': {
          const to = lookup(resolveTransferTarget(String(body.to ?? ''), actor.caller));
          // 移交接收方可能从未打开过面板，也必须登记，以便委派结束时归还。
          if (await this.open(id, to) !== s) throw noExit();
          const tab = s.list(actor).tabs.find(t => t.targetId === target);
          if (!tab) throw new HttpError(404, '标签页已关闭或移交');
          const from = tab.owner.caller;
          const permission = checkTabPermission({ action: 'give', targetId: target, paused: tab.paused, viaAgent: agent,
            actor: browserCallerInfo(actor.caller)!, target: browserCallerInfo(to.caller)!, tabOwner: tab.owner });
          if (!permission.allowed) throw new HttpError(403, permission.reason);
          await s.give(actor, target, to);
          return { ok: true, targetId: target, from, to: to.caller, changed: from !== to.caller, bound: false };
        }
        default: throw unsupported();
      }
      return { ok: true, targetId: target };
    } catch (error) { throw asHttp(error); }
  }

  async attach(ws: WebSocket, id: string, view: 'state' | 'full'): Promise<void> {
    let watcher: Watcher | undefined;
    let visible = false, closed = false, generation = 0;
    let watching: string | undefined;
    const send = (msg: unknown) => { if (!closed && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
    const error = (message: string) => send({ type: 'cosyee_error', message });
    const machine = this.route(id);
    if (!machine) { error(noExit().message); ws.close(); return; }
    const login = this.logins.get(id);
    const valid = () => this.logins.get(id) === login && this.route(id) === machine;
    const close = () => {
      closed = true;
      generation++;
      this.streams.delete(stream);
      watcher?.close();
    };
    const stream = { id, machine, fail: () => {
      error('虚拟机浏览器已退出或网络已断开，请重新打开。');
      close(); ws.close();
    }, refresh: () => {
      if (closed) return;
      if (!valid()) { stream.fail(); return; }
      const s = machine.manager.current(id);
      let next: string | undefined;
      try { next = s && this.target(id, s, user); } catch { return; }
      if (view === 'state' && s) {
        const tabs = s.list(user, next);
        send(tabs);
        const tab = tabs.tabs.find(t => t.active);
        send({ type: 'cosyee_state', display: 'hidden', viewing: next ?? null, paused: tab?.paused ?? false,
          tabOwner: tab?.owner ?? null, ai: { active: false } });
        watching = next;
        return;
      }
      if (next === watching) return;
      watching = next;
      const version = ++generation;
      watcher?.close(); watcher = undefined;
      if (!next) { send({ type: 'cosyee_tabs', tabs: [], viewing: null }); return; }
      void machine.facade.watch(id, user, next, msg => {
        if (generation !== version) return;
        if (!valid()) { stream.fail(); return; }
        send(msg);
      }).then(async w => {
        if (generation !== version) { w.close(); return; }
        watcher = w;
        if (visible) await w.receive({ type: 'cast_visible', visible });
      }).catch(e => { if (generation === version) error(asHttp(e).message); });
    } };
    ws.once('close', close); ws.once('error', close);
    // 按顺序提交按下/松开事件，防止第二个事件撞上客体仍在处理的第一个事件。
    let inputs = Promise.resolve();
    let pending = 0;
    ws.on('message', async data => {
      if (closed || view === 'state') return;
      if (!valid()) { stream.fail(); return; }
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'cast_visible' || msg.type === 'ack') {
          if (msg.type === 'cast_visible') visible = msg.visible === true;
          await watcher?.receive(msg);
          return;
        }
        if (!['input_mouse', 'input_keyboard', 'input_text'].includes(msg.type)) throw unsupported();
        if (!watcher || !visible) throw new HttpError(409, '请等待浏览器画面就绪');
        if (pending >= 64) throw new HttpError(429, '输入过快，请稍后重试');
        const current = watcher;
        pending++;
        inputs = inputs.then(async () => {
          if (!closed && current === watcher) await current.receive(msg);
        }).catch(e => error(asHttp(e).message)).finally(() => { pending--; });
      } catch (e) { error(asHttp(e).message); }
    });
    try {
      if (view === 'full') {
        const progress = (message: string) => send({ type: 'cosyee_state', display: 'closed', progress: message });
        if (!machine.manager.current(id)) progress('正在检查账号出口并准备虚拟机浏览器，首次安装可能需要几分钟。');
        const waiter = { id, machine, progress };
        this.waiting.add(waiter);
        const s = await this.open(id, user).finally(() => this.waiting.delete(waiter));
        if (!closed && !s.count) await s.create(user);
      }
      if (!closed) { this.streams.add(stream); stream.refresh(); }
    } catch (e) { error(asHttp(e).message); close(); ws.close(); }
  }
}
