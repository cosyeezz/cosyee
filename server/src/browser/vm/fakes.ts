// 本组单元测试用的模拟接口，只实现 VmBrowserManager/BrowserSession 用到的部分。
import type { BrowserTabOwner, EgressInfo } from '@cosyee/shared';
import { fault, type BrowserEgress, type Link, type SandboxHandle, type VmHost, type VmStatus } from '../../engine/contract.js';
import type { BrowserNetwork, BrowserSandboxHost, BrowserSite } from './network.js';
import type { Action, Page, Picture } from './protocol.js';

type Handler = (params: unknown, ctx: { signal: AbortSignal }) => unknown;

export class FakeLink implements Link {
  readonly id: string;
  private current: Link['state'] = 'open';
  private readonly handlers = new Map<string, Handler>();
  private readonly listeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly stateListeners = new Set<(state: Link['state']) => void>();

  constructor(id = 'fake-link') {
    this.id = id;
  }

  get state(): Link['state'] {
    return this.current;
  }

  setState(state: Link['state']): void {
    if (this.current === state) return;
    this.current = state;
    for (const cb of [...this.stateListeners]) cb(state);
  }

  async call<T = unknown>(
    method: string,
    params: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    if (this.current === 'closed') throw fault('TRANSPORT_LOST', '链路已关闭');
    const handler = this.handlers.get(method);
    if (!handler) throw fault('UNSUPPORTED', '未注册此链路方法');
    const signal = options?.signal ?? new AbortController().signal;
    if (signal.aborted) throw fault('CANCELLED', '调用已取消');
    const result = Promise.resolve(handler(params, { signal }));
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(fault('CANCELLED', '调用已取消'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      result.then(value => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value as T);
      }, error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      });
    });
  }

  handle(method: string, fn: Handler): () => void {
    this.handlers.set(method, fn);
    return () => {
      if (this.handlers.get(method) === fn) this.handlers.delete(method);
    };
  }

  emit(channel: string, data: unknown): void {
    for (const cb of [...(this.listeners.get(channel) ?? [])]) cb(data);
  }

  on(channel: string, cb: (data: unknown) => void): () => void {
    let set = this.listeners.get(channel);
    if (!set) this.listeners.set(channel, set = new Set());
    set.add(cb);
    return () => set.delete(cb);
  }

  async openStream(): Promise<never> {
    throw fault('UNSUPPORTED', '模拟链路不支持字节流');
  }

  onStream(): () => void {
    return () => {};
  }

  onState(cb: (state: Link['state']) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  close(): void {
    this.setState('closed');
  }
}

export interface SimGuestOptions {
  pages?: Page[];
  startGate?: Promise<void>;
  startHook?: () => void;
  startError?: Error;
  actionImpl?: (action: Action, fallback: (action: Action) => unknown) => unknown;
  picture?: Picture;
}

export interface SimGuest {
  link: FakeLink;
  pages: Map<string, Page>;
  starts: { key: string; netns: string }[];
  startSignals: (AbortSignal | undefined)[];
  actions: Action[];
  stopCalls: number;
  fail(): void;
}

export const JPEG: Picture = { data: '/9j/AAAA', metadata: { deviceWidth: 1280, deviceHeight: 800 } };

export function createGuestLink(options: SimGuestOptions = {}): SimGuest {
  const link = new FakeLink();
  const pages = new Map<string, Page>();
  for (const page of options.pages ?? []) pages.set(page.targetId, page);
  const sim: SimGuest = {
    link, pages, starts: [], startSignals: [], actions: [], stopCalls: 0,
    fail: () => link.emit('browser.failed', {}),
  };
  let serial = 0;
  link.handle('browser.start', async (request, ctx) => {
    const { key, netns } = request as { key: string; netns: string };
    sim.starts.push({ key, netns });
    sim.startSignals.push(ctx.signal);
    options.startHook?.();
    if (options.startGate) await options.startGate;
    if (options.startError) throw options.startError;
    return [...pages.values()];
  });
  const fallback = (action: Action): unknown => {
    switch (action.type) {
      case 'new': {
        const targetId = 'tab-' + ++serial;
        const page = { targetId };
        pages.set(targetId, page);
        link.emit('browser.page', page);
        return targetId;
      }
      case 'close': {
        if (pages.delete(action.targetId)) link.emit('browser.gone', action.targetId);
        return;
      }
      case 'activate': return;
      case 'frame': return options.picture ?? JPEG;
      case 'navigate':
      case 'input': return;
    }
  };
  link.handle('browser.action', async request => {
    const action = request as Action;
    sim.actions.push(action);
    if (options.actionImpl) return await options.actionImpl(action, fallback);
    return fallback(action);
  });
  link.handle('browser.stop', () => {
    sim.stopCalls++;
  });
  return sim;
}

export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export class FakeVmHost implements VmHost {
  readonly execs: string[][] = [];
  ensureCalls = 0;
  ensureOptions: ({ onProgress?: (s: VmStatus) => void; signal?: AbortSignal } | undefined)[] = [];
  execOptions: ({ input?: string | Uint8Array; timeoutMs?: number; signal?: AbortSignal } | undefined)[] = [];
  private vmStatus: VmStatus = { kind: 'wsl2', state: 'running' };
  private readonly listeners = new Set<(s: VmStatus) => void>();
  ensureImpl?: (o?: { onProgress?: (s: VmStatus) => void; signal?: AbortSignal }) => Promise<void>;
  execImpl?: (argv: readonly string[], o?: {
    input?: string | Uint8Array; timeoutMs?: number; signal?: AbortSignal;
  }) => Promise<{ code: number; stdout: string; stderr: string }>;
  readonly paths = {} as VmHost['paths'];

  async status(): Promise<VmStatus> {
    return { ...this.vmStatus };
  }

  async ensure(o?: { onProgress?: (s: VmStatus) => void; signal?: AbortSignal }): Promise<void> {
    this.ensureCalls++;
    this.ensureOptions.push(o);
    await this.ensureImpl?.(o);
  }

  async exec(argv: readonly string[], o?: {
    input?: string | Uint8Array; timeoutMs?: number; signal?: AbortSignal;
  }): Promise<{ code: number; stdout: string; stderr: string }> {
    this.execs.push([...argv]);
    this.execOptions.push(o);
    if (this.execImpl) return await this.execImpl(argv, o);
    if (argv[0] === 'nsenter') return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  }

  spawn(): never {
    throw new Error('模拟 VmHost 不支持 spawn');
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }

  drain(): Promise<void> {
    return Promise.resolve();
  }

  onState(cb: (s: VmStatus) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  setStatus(status: VmStatus): void {
    this.vmStatus = status;
    for (const cb of [...this.listeners]) cb(status);
  }
}

export class FakeEgress implements BrowserEgress {
  private readonly namespaces = new Map<string, string | null>();
  private readonly infos = new Map<string, EgressInfo>();
  private readonly listeners = new Set<(ids: string[]) => void>();

  namespaceOf(profileId: string): string | null {
    return this.namespaces.get(profileId) ?? null;
  }

  info(profileId: string): EgressInfo {
    const info = this.infos.get(profileId);
    if (info) return { ...info };
    return this.namespaceOf(profileId) ? { mode: 'proxy', state: 'ok' } : { mode: 'direct', state: 'ok' };
  }

  onChange(cb: (profileIds: string[]) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  set(profileId: string, namespaceId: string | null, info?: Partial<EgressInfo>): void {
    this.namespaces.set(profileId, namespaceId);
    this.infos.set(profileId, namespaceId
      ? { mode: 'proxy', state: 'ok', label: namespaceId, ...info }
      : { mode: 'direct', state: 'ok', ...info });
    for (const cb of [...this.listeners]) cb([profileId]);
  }

  setInfo(profileId: string, info: Partial<EgressInfo>): void {
    const current = this.info(profileId);
    this.infos.set(profileId, { ...current, ...info });
    for (const cb of [...this.listeners]) cb([profileId]);
  }

  emit(profileIds: string[]): void {
    for (const cb of [...this.listeners]) cb(profileIds);
  }
}

export class FakeNetwork implements BrowserNetwork {
  readonly ensureCalls: string[] = [];
  readonly attachCalls: (BrowserSite & { parentNetns: string; allowDirect: false })[] = [];
  closedLeases = 0;
  verified = true;
  private readonly states = new Map<string, EgressInfo['state']>();
  private readonly listeners = new Set<(namespaceId: string, state: EgressInfo['state']) => void>();
  ensureImpl?: (namespaceId: string) => Promise<{ netns: string }>;
  attachImpl?: (spec: BrowserSite & { parentNetns: string; allowDirect: false }) =>
    Promise<{ verified: boolean; close(): Promise<void> }>;

  async ensure(namespaceId: string): Promise<{ netns: string }> {
    this.ensureCalls.push(namespaceId);
    if (this.ensureImpl) return await this.ensureImpl(namespaceId);
    this.setLocal(namespaceId, 'ok');
    return { netns: '/run/netns/ns-' + namespaceId };
  }

  state(namespaceId: string): EgressInfo['state'] {
    return this.states.get(namespaceId) ?? 'idle';
  }

  onState(cb: (namespaceId: string, state: EgressInfo['state']) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private setLocal(namespaceId: string, state: EgressInfo['state']): void {
    this.states.set(namespaceId, state);
  }

  setState(namespaceId: string, state: EgressInfo['state']): void {
    this.states.set(namespaceId, state);
    for (const cb of [...this.listeners]) cb(namespaceId, state);
  }

  async attachBrowser(spec: BrowserSite & { parentNetns: string; allowDirect: false }): Promise<{
    verified: boolean;
    close(): Promise<void>;
  }> {
    this.attachCalls.push(spec);
    if (this.attachImpl) return await this.attachImpl(spec);
    return {
      verified: this.verified,
      close: async () => { this.closedLeases++; },
    };
  }
}

export interface FakeSandboxHandle extends SandboxHandle {
  closes: number;
}

export class FakeSandboxHost implements BrowserSandboxHost {
  readonly openCalls: (BrowserSite & { dataDir: string; onProgress?(message: string): void })[] = [];
  closeCalls = 0;
  openImpl?: (spec: BrowserSite & { dataDir: string; onProgress?(message: string): void }) => Promise<SandboxHandle>;
  linkImpl?: (spec: BrowserSite & { dataDir: string; onProgress?(message: string): void }) => FakeLink | Link;
  closeImpl?: () => Promise<void>;
  readonly links: Link[] = [];

  async open(): Promise<SandboxHandle> {
    throw new Error('仅支持浏览器沙箱');
  }

  async openBrowser(spec: BrowserSite & { dataDir: string; onProgress?(message: string): void }): Promise<SandboxHandle> {
    this.openCalls.push(spec);
    if (this.openImpl) return await this.openImpl(spec);
    const link = this.linkImpl?.(spec) ?? createGuestLink().link;
    this.links.push(link);
    const handle: FakeSandboxHandle = {
      link,
      closes: 0,
      mount: async () => {},
      close: async () => {
        handle.closes++;
        this.closeCalls++;
        if (this.closeImpl) await this.closeImpl();
        if (link instanceof FakeLink) link.close();
      },
    };
    return handle;
  }
}

export function userActor(): BrowserTabOwner {
  return { kind: 'user', caller: 'main', label: '用户' };
}

export function sessionActor(caller = 'sess-1', label = '会话 1'): BrowserTabOwner {
  return { kind: 'session', caller, label, sessionId: 'session-' + caller };
}
