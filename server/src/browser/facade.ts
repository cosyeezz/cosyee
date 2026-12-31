// 宿主浏览器门面：按出口绑定把浏览器身份分流到本机 BrowserManager 或隔离 VmBrowserManager。
// 绑定 Namespace 的身份只走虚拟机且失败绝不回退本机；未绑定的本机身份行为保持不变。
import type { BrowserTabOwner, EngineErrorCode, TopologyImpact } from '@cosyee/shared';
import {
  EngineFault, fault,
  type BrowserEgress, type BrowserProfileLookup,
} from '../engine/contract.js';
import type { BrowserSession as LocalBrowserSession } from './manager.js';
import type { BrowserSession as VmBrowserSession } from './vm/session.js';

export type BrowserBackend = 'local' | 'vm';

export interface BrowserProfileSummary {
  profileId: string;
  label: string;
  tabs: number;
}

/** 本机 BrowserManager 中门面用到的公开方法（真实 BrowserManager 结构满足）。 */
export interface LocalBrowserBackend {
  allTabs(): readonly {
    id: string;
    name: string;
    running: boolean;
    tabs: readonly unknown[];
  }[];
  stopProfile(id: string): Promise<void>;
  session(id?: string): LocalBrowserSession;
}

type BrowserImpact = TopologyImpact['browsers'][number];
type VmWatcher = Awaited<ReturnType<VmBrowserSession['watch']>>;
type VmWatchSend = Parameters<VmBrowserSession['watch']>[2];

/** 隔离 VmBrowserManager 中门面用到的方法（真实 VmBrowserManager 结构满足）。 */
export interface VmBrowserBackend {
  list(): Promise<readonly BrowserProfileSummary[]>;
  byProfiles(profileIds: string[]): Promise<readonly BrowserImpact[]>;
  stop(profileId: string): Promise<void>;
  onChange(cb: () => void): () => void;
  open(profileId: string, actor: BrowserTabOwner): Promise<VmBrowserSession>;
}

export interface BrowserFacadeOptions {
  local: LocalBrowserBackend;
  vm: VmBrowserBackend;
  egress: BrowserEgress;
  /** 虚拟机身份即使未绑定出口也不能启动本机浏览器。 */
  requireVm?: boolean;
}

export type OpenedBrowserSession =
  | { backend: 'local'; profileId: string; namespaceId: null; session: LocalBrowserSession }
  | { backend: 'vm'; profileId: string; namespaceId: string; session: VmBrowserSession };

export const BROWSER_CAPABILITY_IDS = [
  'tabs.list',
  'tabs.create',
  'tabs.activate',
  'tabs.close',
  'tabs.metadata',
  'view.page',
  'view.window',
  'input.text',
  'input.keyboard',
  'input.mouse',
  'input.navigate',
  'navigation.history',
  'hover',
  'focus-text',
  'takeover.pause',
  'takeover.give',
  'takeover.handoff',
  'panel.size',
  'session.context',
  'dialog',
  'file-upload',
  'pick',
  'marks',
  'history',
  'keep-login',
  'window.display',
  'cards',
  'agent-cdp',
  'agent-tabs',
  'ai-activity',
] as const;

export type BrowserCapabilityId = (typeof BROWSER_CAPABILITY_IDS)[number];
export type BrowserCapabilityFlags = Record<BrowserCapabilityId, boolean>;

export interface BrowserProfileCapabilities {
  backend: BrowserBackend;
  /** 仅绑定 Namespace 的 VM 身份带此字段。 */
  namespaceId?: string;
  capabilities: BrowserCapabilityFlags;
}

/**
 * 当前隔离 BrowserSession 尚未实现的旧能力。
 * 后续 CDP 桥会补齐 agent-browser / 旧面板能力，本包只如实描述现状。
 */
export const VM_UNSUPPORTED_CAPABILITIES = [
  'tabs.activate',
  'tabs.metadata',
  'navigation.history',
  'hover',
  'focus-text',
  'takeover.handoff',
  'panel.size',
  'session.context',
  'dialog',
  'file-upload',
  'pick',
  'marks',
  'history',
  'keep-login',
  'window.display',
  'cards',
  'agent-cdp',
  'agent-tabs',
  'ai-activity',
] as const satisfies readonly BrowserCapabilityId[];

/** 旧本机推流只推页面视口，没有完整窗口画面。 */
export const LOCAL_UNSUPPORTED_CAPABILITIES = ['view.window'] as const satisfies readonly BrowserCapabilityId[];

function capabilityFlags(unsupported: readonly BrowserCapabilityId[]): BrowserCapabilityFlags {
  const flags = {} as BrowserCapabilityFlags;
  const missing = new Set<BrowserCapabilityId>(unsupported);
  for (const id of BROWSER_CAPABILITY_IDS) flags[id] = !missing.has(id);
  return flags;
}

export const LOCAL_BROWSER_CAPABILITIES: Readonly<BrowserCapabilityFlags> =
  Object.freeze(capabilityFlags(LOCAL_UNSUPPORTED_CAPABILITIES));
export const VM_BROWSER_CAPABILITIES: Readonly<BrowserCapabilityFlags> =
  Object.freeze(capabilityFlags(VM_UNSUPPORTED_CAPABILITIES));

export interface MappedBrowserError {
  status: number;
  code: EngineErrorCode;
  /** 固定安全文案，绝不透传内部错误或对端错误文本。 */
  message: string;
  retryable: boolean;
  retryAt?: number;
}

const BROWSER_ERROR_TABLE: Record<string, { status: number; message: string }> = {
  EGRESS_BLOCKED: { status: 403, message: '该浏览器身份的出口被阻断或未就绪' },
  AUTH_REQUIRED: { status: 403, message: '没有权限执行该浏览器操作' },
  ENGINE_UNAVAILABLE: { status: 503, message: '隔离浏览器服务暂不可用' },
  INVALID_ARGUMENT: { status: 400, message: '浏览器请求参数无效' },
  CONFLICT: { status: 409, message: '浏览器操作冲突，请稍后重试' },
  UNSUPPORTED: { status: 422, message: '当前浏览器身份不支持该操作' },
  QUOTA_EXCEEDED: { status: 429, message: '浏览器操作额度已用尽' },
  RATE_LIMITED: { status: 429, message: '浏览器操作过于频繁，请稍后重试' },
  MODEL_UNAVAILABLE: { status: 422, message: '当前浏览器身份不支持该操作' },
  ACCOUNT_NOT_FOUND: { status: 404, message: '没有找到对应账号' },
  ACCOUNT_UNAVAILABLE: { status: 409, message: '账号当前不可用' },
  SESSION_NOT_FOUND: { status: 404, message: '没有找到对应会话' },
  SESSION_CLOSED: { status: 409, message: '会话已关闭' },
  TIMEOUT: { status: 504, message: '浏览器操作超时' },
  TRANSPORT_LOST: { status: 503, message: '与隔离浏览器的连接已断开' },
  INTERNAL: { status: 500, message: '浏览器操作失败' },
};

const UNKNOWN_ERROR: MappedBrowserError = {
  status: 500,
  code: 'INTERNAL',
  message: '浏览器操作失败',
  retryable: false,
};

/** EngineFault → HTTP 状态与固定安全文案；未知错误/非 EngineFault 统一 500 兜底。 */
export function mapBrowserError(error: unknown): MappedBrowserError {
  if (error instanceof EngineFault) {
    const code = String(error.code);
    const known = Object.prototype.hasOwnProperty.call(BROWSER_ERROR_TABLE, code)
      ? BROWSER_ERROR_TABLE[code] : undefined;
    if (known) {
      const mapped: MappedBrowserError = {
        status: known.status,
        code: code as EngineErrorCode,
        message: known.message,
        retryable: error.error.retryable === true,
      };
      if (typeof error.error.retryAt === 'number' && Number.isFinite(error.error.retryAt)) {
        mapped.retryAt = error.error.retryAt;
      }
      return mapped;
    }
  }
  return { ...UNKNOWN_ERROR };
}

function actorKey(actor: BrowserTabOwner): string {
  return `${actor.kind}\0${actor.caller}`;
}

interface VmSessionEntry {
  profileId: string;
  namespaceId: string;
  session: VmBrowserSession;
  watchers: Set<{ close(): void }>;
}

interface CloseFailure {
  backend: BrowserBackend;
  error: unknown;
}

/**
 * 宿主浏览器门面。实现 BrowserProfileLookup，可直接注入 TopologyService。
 * VM 身份的会话表与观察者由宿主自己维护，避免与旧本机 caller.ts 混用。
 */
export class BrowserFacade implements BrowserProfileLookup {
  private readonly bindings = new Map<string, string | null>();
  /** 每个 profile 的绑定版本：每次已知绑定值变化（含 ABA）都递增，用于识别等待期间的改绑。 */
  private readonly bindingVersions = new Map<string, number>();
  /** 同一 profile 的 VM open 可以乱序结束，最新一次失败时仍可能有其它 open 在途。 */
  private readonly openTokens = new Map<string, Set<number>>();
  /** 等待更新的 open 结束后再补 stop，只记已返回的最新过期序号，不持有会话句柄。 */
  private readonly pendingVmStops = new Map<string, number>();
  private openSequence = 0;
  /** 只为有在途请求的 actor 保留释放代次，最后一个请求结束即移除。 */
  private readonly openingActors = new Map<string, { generation: number; pending: number }>();
  private readonly sessions = new Map<string, Map<string, VmSessionEntry>>();
  private readonly listeners = new Set<() => void>();
  private readonly closeChains = new Map<string, Promise<void>>();
  private readonly closeErrors = new Map<string, CloseFailure>();
  private readonly off: (() => void)[];
  private disposed = false;

  constructor(private readonly options: BrowserFacadeOptions) {
    this.off = [
      options.egress.onChange(ids => this.handleEgressChange(ids)),
      options.vm.onChange(() => this.emitChange()),
    ];
  }

  private get local(): LocalBrowserBackend { return this.options.local; }
  private get vm(): VmBrowserBackend { return this.options.vm; }
  private get egress(): BrowserEgress { return this.options.egress; }

  private emitChange(): void {
    for (const cb of [...this.listeners]) {
      try { cb(); } catch { /* 监听者异常不能影响分流或清理 */ }
    }
  }

  /** 本机身份列表/改名/删除后由接线方调用，通知拓扑刷新。 */
  notifyChanged(): void {
    this.emitChange();
  }

  backendOf(profileId: string): BrowserBackend {
    return this.readBinding(profileId) === null ? 'local' : 'vm';
  }

  capabilitiesOf(profileId: string): BrowserProfileCapabilities {
    const namespaceId = this.readBinding(profileId);
    if (namespaceId === null) {
      return { backend: 'local', capabilities: { ...LOCAL_BROWSER_CAPABILITIES } };
    }
    return { backend: 'vm', namespaceId, capabilities: { ...VM_BROWSER_CAPABILITIES } };
  }

  // ───────────────────────── 绑定变化与旧会话清理 ─────────────────────────

  /** 读取当前绑定；发现与上次记录不同时立即按旧/新后端安排关闭旧会话。 */
  private readBinding(profileId: string): string | null {
    const current = this.egress.namespaceOf(profileId);
    const previous = this.bindings.get(profileId);
    if (previous === undefined) {
      this.bindings.set(profileId, current);
      return current;
    }
    if (previous !== current) {
      this.bindings.set(profileId, current);
      this.bumpBindingVersion(profileId);
      this.beginTransition(profileId, previous, current);
    }
    return current;
  }

  private handleEgressChange(ids: readonly string[]): void {
    let changed = false;
    for (const raw of ids) {
      const id = String(raw);
      const next = this.egress.namespaceOf(id);
      const previous = this.bindings.get(id);
      if (previous === undefined) {
        this.bindings.set(id, next);
        changed = true;
        continue;
      }
      if (previous === next) continue;
      this.bindings.set(id, next);
      this.bumpBindingVersion(id);
      this.beginTransition(id, previous, next);
      changed = true;
    }
    if (changed) this.emitChange();
  }

  private bumpBindingVersion(profileId: string): void {
    this.bindingVersions.set(profileId, this.bindingVersionOf(profileId) + 1);
  }

  private bindingVersionOf(profileId: string): number {
    return this.bindingVersions.get(profileId) ?? 0;
  }

  private beginTransition(profileId: string, previous: string | null, next: string | null): void {
    const closeLocal = previous === null && next !== null;
    const closeVm = previous !== null && (next === null || next !== previous);
    if (!closeLocal && !closeVm) return;

    // 先同步关闭观察者并清空会话表，再异步等旧后端彻底停止；期间 open 会等待清理链。
    this.dropProfileSessions(profileId);

    const earlier = this.closeChains.get(profileId) ?? Promise.resolve();
    const run = earlier.then(async () => {
      if (closeLocal) {
        try {
          await this.local.stopProfile(profileId);
          this.clearCloseError(profileId, 'local');
        } catch (error) {
          this.closeErrors.set(profileId, { backend: 'local', error });
        }
      }
      if (closeVm) {
        try {
          await this.vm.stop(profileId);
          this.clearCloseError(profileId, 'vm');
        } catch (error) {
          this.closeErrors.set(profileId, { backend: 'vm', error });
        }
      }
    });
    const tracked = run.finally(() => {
      if (this.closeChains.get(profileId) === tracked) this.closeChains.delete(profileId);
    });
    this.closeChains.set(profileId, tracked);
  }

  private clearCloseError(profileId: string, backend: BrowserBackend): void {
    if (this.closeErrors.get(profileId)?.backend === backend) this.closeErrors.delete(profileId);
  }

  private async settleTransitions(profileId: string): Promise<void> {
    for (;;) {
      const chain = this.closeChains.get(profileId);
      if (chain) {
        await chain;
        continue;
      }
      const failure = this.closeErrors.get(profileId);
      if (!failure) return;
      try {
        if (failure.backend === 'local') await this.local.stopProfile(profileId);
        else await this.vm.stop(profileId);
      } catch (error) {
        throw fault('EGRESS_BLOCKED', '浏览器出口绑定已变更，旧会话尚未关闭', {
          retryable: true, cause: error,
        });
      }
      if (!this.closeChains.has(profileId) && this.closeErrors.get(profileId) === failure) {
        this.closeErrors.delete(profileId);
        return;
      }
    }
  }

  /** 等绑定稳定且旧后端清理完成，期间若又改绑则继续处理。 */
  private async currentBinding(profileId: string): Promise<string | null> {
    for (;;) {
      const namespaceId = this.readBinding(profileId);
      await this.settleTransitions(profileId);
      if (this.egress.namespaceOf(profileId) === namespaceId &&
          !this.closeChains.has(profileId) && !this.closeErrors.has(profileId)) {
        return namespaceId;
      }
    }
  }

  private dropProfileSessions(profileId: string): void {
    for (const [key, byProfile] of this.sessions) {
      const entry = byProfile.get(profileId);
      if (!entry) continue;
      byProfile.delete(profileId);
      this.closeEntryWatchers(entry);
      if (byProfile.size === 0) this.sessions.delete(key);
    }
  }

  private closeEntryWatchers(entry: VmSessionEntry): void {
    for (const watcher of [...entry.watchers]) {
      try { watcher.close(); } catch { /* 单个观察者关闭失败不能阻止其余清理 */ }
    }
    entry.watchers.clear();
  }

  // ───────────────────────── 打开与宿主会话表 ─────────────────────────

  open(profileId: string, actor: BrowserTabOwner): Promise<OpenedBrowserSession> {
    return this.openSession(profileId, actor, false);
  }

  private async openSession(
    profileId: string, actor: BrowserTabOwner, vmOnly: boolean,
  ): Promise<OpenedBrowserSession> {
    if (this.disposed) throw fault('SESSION_CLOSED', '浏览器门面已关闭');
    if (typeof actor?.caller !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(actor.caller)) {
      throw fault('INVALID_ARGUMENT', '浏览器调用方标识无效');
    }
    const key = actorKey(actor);
    const state = this.openingActors.get(key) ?? { generation: 0, pending: 0 };
    const generation = state.generation;
    if (state.pending++ === 0) this.openingActors.set(key, state);
    try {
      const namespaceId = await this.currentBinding(profileId);
      if (this.disposed) throw fault('SESSION_CLOSED', '浏览器门面已关闭');
      if (namespaceId === null) {
        if (this.options.requireVm) throw fault('EGRESS_BLOCKED', '请先给浏览器身份绑定网络出口');
        if (vmOnly) throw fault('UNSUPPORTED', '本机浏览器身份不使用隔离浏览器观察');
        // 本机 caller 仍由 BrowserManager 管理。
        return { backend: 'local', profileId, namespaceId, session: this.local.session(profileId) };
      }
      if (state.generation !== generation) throw fault('SESSION_CLOSED', '浏览器会话已释放');
      return await this.openVmSession(profileId, actor, namespaceId, generation);
    } finally {
      if (--state.pending === 0) this.openingActors.delete(key);
    }
  }

  private async openVmSession(
    profileId: string, actor: BrowserTabOwner, namespaceId: string, generation: number,
  ): Promise<OpenedBrowserSession> {
    const bindingVersion = this.bindingVersionOf(profileId);
    const openToken = ++this.openSequence;
    const tokens = this.openTokens.get(profileId) ?? new Set<number>();
    tokens.add(openToken);
    this.openTokens.set(profileId, tokens);

    let session: VmBrowserSession;
    try {
      session = await this.vm.open(profileId, actor);
    } catch (error) {
      this.finishVmOpen(profileId, openToken);
      const pending = this.pendingVmStops.get(profileId);
      if (!this.disposed && pending !== undefined) await this.discardStaleVmSession(profileId, pending);
      // VM 报错原样传播；绝不调用本机浏览器，也绝不直连。
      throw error;
    }
    this.finishVmOpen(profileId, openToken);
    // dispose 后由宿主负责后端生命周期，迟到的结果不能再读绑定、登记或 stop。
    if (this.disposed) throw fault('SESSION_CLOSED', '浏览器门面已关闭');
    if (this.openingActors.get(actorKey(actor))?.generation !== generation) {
      // release 只使当前 actor 过期。其它 actor 更早发起的 open 也可能有效，序号从 1 开始。
      await this.discardStaleVmSession(profileId, 0);
      throw fault('SESSION_CLOSED', '浏览器会话已释放');
    }

    // 先同步漏掉的绑定变化（按值更新版本），再按版本判断是否发生过改绑（包括 ns1→ns2→ns1 的 ABA）。
    this.readBinding(profileId);
    if (this.bindingVersionOf(profileId) !== bindingVersion) {
      await this.discardStaleVmSession(profileId, openToken);
      throw fault('EGRESS_BLOCKED', '浏览器出口绑定已变更，已关闭旧会话', { retryable: true });
    }

    this.trackVmSession(actor, profileId, namespaceId, session);
    return { backend: 'vm', profileId, namespaceId, session };
  }

  private finishVmOpen(profileId: string, openToken: number): void {
    const tokens = this.openTokens.get(profileId);
    if (tokens?.delete(openToken) && tokens.size === 0) this.openTokens.delete(profileId);
  }

  /** stop 会影响整个 profile。新会话登记时取消补停，更新的 open 全部失败时再补停一次。 */
  private async discardStaleVmSession(profileId: string, openToken: number): Promise<void> {
    if (this.hasTrackedVmSession(profileId)) return;
    const staleToken = Math.max(openToken, this.pendingVmStops.get(profileId) ?? 0);
    for (const token of this.openTokens.get(profileId) ?? []) {
      if (token > staleToken) {
        this.pendingVmStops.set(profileId, staleToken);
        return;
      }
    }
    this.pendingVmStops.delete(profileId);
    try { await this.vm.stop(profileId); } catch { /* 清理失败不覆盖原错误 */ }
  }

  private hasTrackedVmSession(profileId: string): boolean {
    for (const byProfile of this.sessions.values()) {
      if (byProfile.has(profileId)) return true;
    }
    return false;
  }

  private trackVmSession(
    actor: BrowserTabOwner,
    profileId: string,
    namespaceId: string,
    session: VmBrowserSession,
  ): VmSessionEntry {
    this.pendingVmStops.delete(profileId);
    const key = actorKey(actor);
    let byProfile = this.sessions.get(key);
    if (!byProfile) {
      byProfile = new Map();
      this.sessions.set(key, byProfile);
    }
    const existing = byProfile.get(profileId);
    if (existing && existing.session === session && existing.namespaceId === namespaceId) return existing;
    if (existing) {
      this.closeEntryWatchers(existing);
      if (existing.session !== session) {
        try { existing.session.release(actor); } catch { /* 旧会话可能已关闭 */ }
      }
    }
    const entry: VmSessionEntry = { profileId, namespaceId, session, watchers: new Set() };
    byProfile.set(profileId, entry);
    return entry;
  }

  /** 为 VM 身份建立受控观察；连接关闭用 watcher.close()/releaseWatcher()，release(actor) 也会一并关闭。 */
  async watch(
    profileId: string,
    actor: BrowserTabOwner,
    targetId: string,
    send: VmWatchSend,
    window = false,
  ): Promise<VmWatcher> {
    const opened = await this.openSession(profileId, actor, true);
    if (opened.backend !== 'vm') {
      throw fault('UNSUPPORTED', '本机浏览器身份不使用隔离浏览器观察');
    }
    const entry = this.sessions.get(actorKey(actor))?.get(profileId);
    if (!entry || entry.session !== opened.session || entry.namespaceId !== opened.namespaceId) {
      // open 返回到建立观察之间可能已被释放或替换，不得重新登记旧会话。
      throw fault('SESSION_CLOSED', '浏览器会话已关闭');
    }
    const raw = await entry.session.watch(actor, targetId, send, window);
    if (this.sessions.get(actorKey(actor))?.get(profileId) !== entry) {
      try { raw.close(); } catch { /* 已失效 */ }
      throw fault('EGRESS_BLOCKED', '浏览器出口绑定已变更，观察已关闭', { retryable: true });
    }
    let closed = false;
    const watcher: VmWatcher = {
      close: () => {
        if (closed) return;
        closed = true;
        entry.watchers.delete(watcher);
        try { raw.close(); } catch { /* 已关闭 */ }
      },
      receive: msg => raw.receive(msg),
    };
    entry.watchers.add(watcher);
    return watcher;
  }

  /** 连接级释放：只关闭该连接自己的 watcher（幂等），不影响其它连接、actor 的页签和会话表；WS close/error 调用。 */
  releaseWatcher(watcher: VmWatcher): void {
    try { watcher.close(); } catch { /* 已关闭或绑定变化已清理 */ }
  }

  /** 会话删除或委派结束时移除该 actor 的 VM 表项、关闭观察者并交还页签归属。连接关闭不用此方法。 */
  release(actor: BrowserTabOwner): void {
    const key = actorKey(actor);
    const opening = this.openingActors.get(key);
    if (opening) opening.generation++;
    const byProfile = this.sessions.get(key);
    if (!byProfile) return;
    this.sessions.delete(key);
    for (const entry of byProfile.values()) {
      this.closeEntryWatchers(entry);
      try { entry.session.release(actor); } catch { /* 会话已销毁时忽略 */ }
    }
  }

  // ───────────────────────── BrowserProfileLookup ─────────────────────────

  async list(): Promise<{ profileId: string; label: string; tabs: number }[]> {
    const localRows = this.local.allTabs();
    const vmRows = await this.vm.list();
    const order: string[] = [];
    const localById = new Map<string, BrowserProfileSummary>();
    for (const row of localRows) {
      if (!row?.id || localById.has(row.id)) continue;
      localById.set(row.id, {
        profileId: row.id,
        label: row.name,
        tabs: Array.isArray(row.tabs) ? row.tabs.length : 0,
      });
      order.push(row.id);
    }
    const vmById = new Map<string, BrowserProfileSummary>();
    for (const row of vmRows) {
      if (!row?.profileId || vmById.has(row.profileId)) continue;
      vmById.set(row.profileId, {
        profileId: row.profileId, label: row.label, tabs: row.tabs,
      });
      if (!localById.has(row.profileId)) order.push(row.profileId);
    }
    return order.map(id => {
      const namespaceId = this.readBinding(id);
      if (namespaceId === null) {
        return {
          profileId: id,
          label: localById.get(id)?.label ?? vmById.get(id)?.label ?? id,
          tabs: localById.get(id)?.tabs ?? 0,
        };
      }
      return {
        profileId: id,
        label: vmById.get(id)?.label ?? localById.get(id)?.label ?? id,
        tabs: vmById.get(id)?.tabs ?? 0,
      };
    });
  }

  async byProfiles(profileIds: string[]): Promise<TopologyImpact['browsers']> {
    const localIds = new Set<string>();
    const vmIds: string[] = [];
    for (const id of profileIds) {
      if (this.readBinding(id) === null) localIds.add(id);
      else vmIds.push(id);
    }
    const vmRows = vmIds.length ? await this.vm.byProfiles(vmIds) : [];
    const localRows: TopologyImpact['browsers'] = [];
    if (localIds.size > 0) {
      const seen = new Set<string>();
      for (const row of this.local.allTabs()) {
        if (!row?.running || !localIds.has(row.id) || seen.has(row.id)) continue;
        seen.add(row.id);
        localRows.push({
          profileId: row.id,
          label: row.name,
          tabs: Array.isArray(row.tabs) ? row.tabs.length : 0,
          effect: 'stop',
        });
      }
    }
    return [...localRows, ...vmRows.map(row => ({ ...row }))];
  }

  /** VM 专用入口清理登记时的会话，解绑后也不能触碰宿主。 */
  async stopVm(profileId: string): Promise<void> {
    this.dropProfileSessions(profileId);
    await this.vm.stop(profileId);
  }

  async stop(profileId: string): Promise<void> {
    const namespaceId = await this.currentBinding(profileId);
    this.dropProfileSessions(profileId);
    if (namespaceId === null) await this.local.stopProfile(profileId);
    else await this.vm.stop(profileId);
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /** 取消门面订阅并关闭观察者；不处置由外部持有的本机/VM 后端。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.off.splice(0)) {
      try { off(); } catch { /* ignore */ }
    }
    this.listeners.clear();
    for (const byProfile of this.sessions.values()) {
      for (const entry of byProfile.values()) this.closeEntryWatchers(entry);
    }
    this.sessions.clear();
    this.bindings.clear();
    this.bindingVersions.clear();
    this.openingActors.clear();
    this.openTokens.clear();
    this.pendingVmStops.clear();
  }
}
