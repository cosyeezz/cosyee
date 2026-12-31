import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  DIRECT_NAMESPACE_ID, TOPOLOGY_ROUTES, topologyMemberKey as key, type Route, type TopologyChange,
  type AccountRef, type EgressInfo, type EngineAccountInfo, type EngineVmStatus,
  type ServerMsg,
  type TopologyApply, type TopologyImpact, type TopologyMember, type TopologyMemberInfo, type TopologyNode,
  type TopologyRequest, type TopologyView,
} from '@cosyee/shared';
import {
  EngineFault, fault, type AccountGate, type BrowserEgress, type BrowserProfileLookup,
  type EgressBindings, type EngineSessionLookup, type VmHost,
} from '../engine/contract.js';
import type { ActiveLogin, BindingWrite, NetworkRouteCheckResult, RawNetworkBinding } from '../accounts/loginTargets.js';
import { plan } from './changes.js';
import { vmGateways, type GatewayDriver } from './gateway.js';
import { changedSpaces, expired, expiredReason, NamespaceNetworks } from './network.js';
import { legacySource, publicNode, publicSubscription, validId, type LegacySource } from './nodes.js';
import { loginProfileAccount, loginProfileId, loginProfileType } from './loginProfile.js';
import { check, TopologyStore, type Configuration } from './store.js';
import { createVmLifecycle, type VmLifecycle } from '../vm/lifecycle.js';
import { isInstallRequiredError } from '../vm/vm.js';

export interface TopologyAccount extends EngineAccountInfo {
  groupLabel: string;
  /** 这种账号还不能在虚拟机里运行的原因；有值时也不能绑定。 */
  unsupported?: string;
  /** 只能选直连的原因；这种账号在本机运行。 */
  directOnly?: string;
}
export interface TopologyOptions {
  machine: string;
  home: string;
  accounts(): Promise<TopologyAccount[]>;
  sessions: EngineSessionLookup;
  browsers: BrowserProfileLookup;
  gate: AccountGate;
  vm: VmHost;
  instanceName?(): string;
  instanceId?: string;
  subscriptionFetch: typeof fetch;
  legacy?: LegacySource;
  gateways?: GatewayDriver;
  readOnly?: boolean;
  /** 这次不能运行的原因；有值时只能查看 */
  blocked?: string;
  push?(event: Extract<ServerMsg, { t: 'engine.topology' }>): void;
}

interface Entry extends Awaited<ReturnType<typeof plan>> {
  catalogId: string;
  spaces: Set<string>;
  stop: TopologyMember[];
  scope: string;
  impact: TopologyImpact;
  expires: number;
  lineVersion?: number;
  requestId: string;
}
type Account = Extract<TopologyMember, { kind: 'account' }>;
const account = (m: TopologyMember): m is Account => m.kind === 'account';
const browser = (m: TopologyMember): m is Extract<TopologyMember, { kind: 'browser' }> => m.kind === 'browser';

function events<T>() {
  const listeners = new Set<(items: T[]) => void>();
  return {
    on(cb: (items: T[]) => void) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    emit(items: T[]) {
      if (items.length) for (const cb of listeners) {
        try { cb(items); } catch { /* 监听者异常不能回滚已落盘的绑定 */ }
      }
    },
  };
}

/** 只改节点和订阅本身，不产生账号或浏览器与节点的对应关系，只读降级时也能做。 */
const nodeOps = new Set<unknown>(['node.add', 'node.rename', 'node.remove',
  'subscription.add', 'subscription.refresh', 'subscription.remove', 'legacy.import']);

/** 降级时不能安全地绑定网络，所以按白名单放行，不让新增绑定。 */
function allowedInReadOnly(path: string, body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  if (path === TOPOLOGY_ROUTES.test) return true;
  if (path === TOPOLOGY_ROUTES.vm) return (body as { action?: unknown }).action === 'install';
  if (path !== TOPOLOGY_ROUTES.preview && path !== TOPOLOGY_ROUTES.apply) return false;
  if (isReadOnlyUnbindRequest(body)) return true;
  const { changes } = body as { changes?: unknown };
  return Array.isArray(changes) && changes.length > 0 &&
    changes.every(c => !!c && typeof c === 'object' && nodeOps.has((c as { op?: unknown }).op));
}

function isReadOnlyUnbindRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const changes = (body as { changes?: unknown }).changes;
  if (!Array.isArray(changes) || changes.length === 0) return false;
  return changes.every(c => {
    if (!c || typeof c !== 'object') return false;
    const change = c as { op?: unknown; namespaceId?: unknown; nodeId?: unknown; direct?: unknown; member?: unknown };
    if (!(change.op === 'bind' && change.namespaceId === null) && !(change.op === 'assign' && change.nodeId === null && change.direct === undefined)) return false;
    const m = change.member as { kind?: unknown; type?: unknown; accountId?: unknown; profileId?: unknown } | null | undefined;
    if (!m || typeof m !== 'object') return false;
    if (m.kind === 'account') return typeof m.type === 'string' && typeof m.accountId === 'string';
    if (m.kind === 'browser') return typeof m.profileId === 'string';
    return false;
  });
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class TopologyService {
  readonly lifecycle: ReturnType<typeof createVmLifecycle>;
  readonly network: NamespaceNetworks;
  readonly bindings: EgressBindings;
  readonly browserEgress: BrowserEgress;
  private readonly accountEvents = events<AccountRef>();
  private readonly browserEvents = events<string>();
  private readonly release: (() => void)[] = [];
  private readonly tests = new Map<string, TopologyNode>();
  private readonly previews = new Map<string, Entry>();
  private bindingsByKey = new Map<string, string>();
  private imported?: ReturnType<LegacySource['list']>;
  private pending = false;
  private dirty = false;
  private closed = false;
  private applying = false;
  private testing = 0;
  /** 正在执行的主动停机次数，用于区分主动停机和异常退出 */
  private stopping = 0;
  /** 最近一次用户主动探测或宿主推送得到的虚拟机状态；未安装过虚拟机时推送路径复用它，不跑命令 */
  private lastKnownVmStatus?: EngineVmStatus;

  static async open(options: TopologyOptions, store = new TopologyStore(options.home)) {
    const allowed = await store.readWakeAllowed().catch(() => false);
    return new TopologyService(options, store, await store.read(), allowed);
  }

  private constructor(private o: TopologyOptions, private store: TopologyStore, private config: Configuration, allowed: boolean) {
    this.index();
    this.lifecycle = createVmLifecycle({
      vm: o.vm,
      wake: { name: o.instanceName ?? (() => '引擎虚拟机'), allowed, save: value => store.writeVmOn(value) },
      policyStore: {
        read: () => store.readVmPolicy(),
        write: p => store.writeVmPolicy(p),
      },
      beforeStop: () => this.beginIntentionalStop(),
      onSessionsChanged: () => this.changed(),
    });
    this.network = new NamespaceNetworks(o.gateways ?? vmGateways(o.vm, this.lifecycle), () => this.config,
      target => this.loginChanged(target));
    const lookup = (m: TopologyMember) => this.bindingsByKey.get(key(m)) ?? null;
    const info = (id: string | null): EgressInfo => {
      if (id === null) return { mode: 'direct', state: 'ok' };
      const { name, kind, state, reason } = this.network.view(id);
      return { ...(kind === 'direct' ? { mode: 'direct', placement: 'vm' } as const : { mode: 'proxy' } as const),
        label: name, state, reason };
    };
    this.bindings = {
      namespaceOf: a => {
        check(a.machine === o.machine, '请在账号所属机器查询出口');
        return lookup({ kind: 'account', type: a.type, accountId: a.accountId });
      },
      info: a => info(this.bindings.namespaceOf(a)),
      onChange: this.accountEvents.on,
    };
    this.browserEgress = {
      namespaceOf: profileId => {
        const login = loginProfileAccount(profileId);
        if (!login) return lookup({ kind: 'browser', profileId });
        return this.loginTargets.lookup({ machine: o.machine, ...login })?.namespaceId || null;
      },
      info: id => {
        const namespaceId = this.browserEgress.namespaceOf(id);
        return !namespaceId && loginProfileAccount(id) ? { mode: 'proxy', state: 'blocked' } : info(namespaceId);
      },
      onChange: this.browserEvents.on,
    };
    this.release.push(
      this.network.onState(id => {
        const login = this.network.loginTarget(id);
        if (login) this.loginChanged(login);
        else if (!id.startsWith('login:')) this.notify(this.config.bindings.filter(b => b.namespaceId === id));
      }),
      this.lifecycle.onStatus(() => this.changed()),
      o.vm.onState(s => {
        this.lastKnownVmStatus = { ...s };
        // 只读降级时没有业务流量走虚拟机，测速后的停机不算出口故障。
        if (o.readOnly) return this.changed();
        // VmHost.onState 本身不区分主动停机和异常退出，靠 stopping 计数判断。
        if (s.state === 'stopped') this.network.reset(this.stopping > 0 ? 'idle' : 'fault');
        else if (s.state === 'missing') this.network.reset('fault');
        if (s.state === 'running') this.network.ready();
        this.changed();
      }),
      o.browsers.onChange(() => this.changed()),
    );
  }

  get loginTargets() { return this.network.loginTargets; }

  fleet?: import('../engine/host/vmFleet.js').VmFleet;
  lines?: import('./lines.js').LineService;

  lineSource() {
    return { config: this.config, name: this.o.instanceName?.() ?? '原虚拟机', fetch: this.o.subscriptionFetch,
      legacy: () => this.legacy(), members: async () => (await this.catalog(this.lifecycle.status())).members };
  }

  async lineImpact(next: Configuration) {
    const spaces = changedSpaces(this.config, { ...this.config, nodes: next.nodes, subscriptions: next.subscriptions });
    const affected: TopologyMember[] = this.config.bindings.filter(b => spaces.has(b.namespaceId));
    const refs = affected.filter(account).map(a => this.ref(a));
    const profiles = affected.filter(browser).map(b => b.profileId);
    const [sessions, browsers] = await Promise.all([
      refs.length ? this.o.sessions.byAccounts(refs) : [], profiles.length ? this.o.browsers.byProfiles(profiles) : [],
    ]);
    return {
      sessions: sessions.map(({ sessionId, title, kind, type, accountId, running }) =>
        ({ sessionId, title, kind, type, accountId, running, effect: 'reconnect' as const })),
      browsers: browsers.map(({ profileId, label, tabs }) => ({ profileId, label, tabs, effect: 'reconnect' as const })),
    };
  }

  /** 所有实例先暂停受影响出口，最内层原子提交并同步发布所有内存快照后才恢复。 */
  async switchLines(lines: Configuration, expected: Configuration, run: (publish: () => void) => Promise<void>) {
    if (this.closed || this.applying || this.config !== expected) throw fault('CONFLICT', '拓扑已变化');
    const next = { ...expected, nodes: lines.nodes, subscriptions: lines.subscriptions, deleted: lines.deleted };
    const spaces = this.network.lineChanges(expected, next);
    this.applying = true;
    try {
      await this.network.switch(spaces, () => run(() => {
        this.config = next;
        this.previews.clear();
        this.tests.clear();
        this.notify(next.bindings.filter(b => spaces.has(b.namespaceId)));
      }));
    } finally { this.applying = false; }
  }
  forVm(id: string): TopologyService {
    if (this.fleet) return this.fleet.forVm(id).topology;
    if (id !== 'legacy') throw fault('EGRESS_BLOCKED', '指定虚拟机不存在');
    return this;
  }
  forAccount(ref: AccountRef): TopologyService {
    return this.fleet ? this.fleet.forAccount(ref).topology : this;
  }

  private loginChanged(target: ActiveLogin) {
    if (loginProfileType(target.type)) this.browserEvents.emit([loginProfileId(target.type, target.accountId)]);
  }

  private index() {
    this.bindingsByKey = new Map(this.config.bindings.map(b => [key(b), b.namespaceId]));
  }

  private ref(m: Account): AccountRef {
    return { machine: this.o.machine, type: m.type, accountId: m.accountId };
  }

  private notify(members: TopologyMember[]) {
    this.accountEvents.emit(members.filter(account).map(m => this.ref(m)));
    this.browserEvents.emit(members.filter(browser).map(m => m.profileId));
    this.changed();
  }

  /** 同一轮进度、账号和状态变化合并推送。接线处的账号目录/会话变动也调用这里。 */
  changed() {
    if (!this.o.push || this.closed) return;
    this.dirty = true;
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(async () => {
      try {
        while (this.dirty && !this.closed) {
          this.dirty = false;
          // 推送路径不得在未安装过虚拟机时跑外部命令，仅使用上次主动探测结果或按未安装处理。
          const view = await this.view({ probeVm: false });
          if (!this.closed) this.o.push?.({ t: 'engine.topology', view });
        }
      } catch { /* 瞬时查询失败不影响已提交的绑定 */ }
      finally { this.pending = false; }
    });
  }

  private async currentVmStatus(probeVm: boolean): Promise<EngineVmStatus> {
    const known = probeVm ? null : this.o.vm.knownStatus?.();
    if (known) return { ...(this.lastKnownVmStatus ?? known) };
    const status = await this.o.vm.status();
    this.lastKnownVmStatus = { ...status };
    return status;
  }

  nodeIdOf(namespaceId: string): string | null {
    const ns = this.config.namespaces.find(n => n.id === namespaceId);
    if (!ns || !ns.nodeId) return null;
    if (this.config.deleted?.includes(ns.nodeId)) throw fault('EGRESS_BLOCKED', '线路已删除');
    if (expired(this.config, ns.nodeId)) throw fault('EGRESS_BLOCKED', expiredReason);
    return this.config.nodes.some(n => n.id === ns.nodeId) ? ns.nodeId : null;
  }

  readonly checkRoute = async (route: Route, signal: AbortSignal): Promise<NetworkRouteCheckResult> => {
    if (signal.aborted) return { ok: false, reason: '已取消核验' };
    if (route.place === 'host') return { ok: true };
    if (this.o.instanceId && route.vmId !== this.o.instanceId) return { ok: false, code: 'config-broken', reason: '所选虚拟机不匹配' };
    if (route.via === 'unset') return { ok: false, code: 'unset', reason: '请先选择网络出口' };
    if (this.closed || this.o.blocked !== undefined || this.o.readOnly)
      return { ok: false, code: 'config-broken', reason: '网络配置不可用' };
    if (route.via === 'node' && expired(this.config, route.nodeId)) return { ok: false, code: 'config-broken', reason: expiredReason };
    const proxy = route.via === 'direct' ? 'direct' : this.config.nodes.find(n => n.id === route.nodeId)?.proxy;
    if (!proxy) return { ok: false, code: 'config-broken',
      reason: route.via === 'node' && this.config.deleted?.includes(route.nodeId) ? '线路已删除' : '所选节点不存在' };
    const snapshot = this.config;
    try {
      await this.network.test(proxy, signal);
      if (route.via === 'node' && expired(snapshot, route.nodeId)) return { ok: false, code: 'config-broken', reason: expiredReason };
      if (snapshot !== this.config || this.closed) return { ok: false, reason: '网络配置已变化，请重试' };
      if (!signal.aborted) return { ok: true };
    } catch { /* 不透传驱动异常 */ }
    return signal.aborted ? { ok: false, reason: '已取消核验' }
      : { ok: false, code: 'node-down', reason: '所选网络出口核验失败' };
  };

  // 读结果本身是一次性写入凭据，不把内部快照或节点配置交给调用方。
  private readonly snapshots = new WeakMap<RawNetworkBinding, {
    member: string; before: Configuration; after?: Configuration; used?: boolean;
  }>();

  readonly readNetworkBinding = async (ref: AccountRef): Promise<RawNetworkBinding> => {
    const unreadable: RawNetworkBinding = { status: 'unreadable', reason: '网络出口配置不可读' };
    if (this.closed || this.o.blocked !== undefined || ref.machine !== this.o.machine) return unreadable;
    try {
      const before = this.config;
      if (digest(await this.store.read()) !== digest(before) || before !== this.config) return unreadable;
      const id = this.bindings.namespaceOf(ref);
      let result: RawNetworkBinding = { status: 'none' };
      if (id !== null) {
        const nodeId = this.config.namespaces.find(n => n.id === id)?.nodeId;
        // 强删保留原路由供登录回滚；运行时由 nodeIdOf 阻断，不能当成未配置或文件损坏。
        if (!nodeId && id !== DIRECT_NAMESPACE_ID) return unreadable;
        const vmId = this.o.instanceId ?? 'legacy';
        result = { status: 'bound', route: nodeId ? { place: 'vm', vmId, via: 'node', nodeId } : { place: 'vm', vmId, via: 'direct' } };
      }
      this.snapshots.set(result, { member: key({ kind: 'account', type: ref.type, accountId: ref.accountId }), before });
      return result;
    } catch { return unreadable; }
  };

  readonly setNetworkBinding = async (ref: AccountRef, route: Route, write: BindingWrite) => {
    if (route.place !== 'vm' || (this.o.instanceId && route.vmId !== this.o.instanceId) ||
        (route.via !== 'direct' && (route.via !== 'node' || !route.nodeId)))
      throw fault('CONFLICT', '请先选择网络出口');
    await this.writeBinding(ref, route, write);
  };

  readonly clearNetworkBinding = async (ref: AccountRef, write: BindingWrite) => {
    await this.writeBinding(ref, null, write);
  };

  private async writeBinding(ref: AccountRef, route: Route | null, write: BindingWrite) {
    const member: Account = { kind: 'account', type: ref.type, accountId: ref.accountId };
    const conflict = () => fault('CONFLICT', '账号或网络出口已变化，请重新确认');
    const snapshot = this.snapshots.get(write.expected);
    if (!snapshot || ref.machine !== this.o.machine || snapshot.member !== key(member)) throw conflict();
    if (write.rollback && !snapshot.after) return;
    if (this.closed || this.o.blocked !== undefined || (this.o.readOnly && route) ||
        this.config !== (write.rollback ? snapshot.after : snapshot.before)) throw conflict();
    if (!write.rollback && snapshot.used) throw conflict();
    snapshot.used = true;
    const changes: TopologyChange[] = [];
    if (write.rollback) {
      const oldId = snapshot.before.bindings.find(b => key(b) === key(member))?.namespaceId ?? null;
      const old = snapshot.before.namespaces.find(n => n.id === oldId);
      if (old && old.kind !== 'direct' && !this.config.namespaces.some(n => n.id === old.id))
        changes.push({ op: 'namespace.create', id: old.id, name: old.name, nodeId: old.nodeId });
      changes.push({ op: 'bind', member, namespaceId: oldId });
    } else if (!route) {
      if (!this.bindings.namespaceOf(ref)) return;
      changes.push({ op: 'assign', member, nodeId: null });
    } else if (route.place === 'vm' && route.via === 'node') {
      changes.push({ op: 'assign', member, nodeId: route.nodeId });
    } else changes.push({ op: 'assign', member, direct: true });
    const request = { version: this.config.version, changes };
    const staged = this.loginTargets.permitsCommit(ref, write.permit) ? member : undefined;
    const preview = await this.prepare(request, undefined, staged, true);
    const p = await this.prepare(request, preview, staged, true);
    if (preview.expires <= Date.now() || preview.scope !== p.scope || preview.catalogId !== p.catalogId ||
        p.blocked || p.moves.some(m => key(m.member) !== key(member)) || p.impact.browsers.length ||
        p.impact.sessions.some(s => s.running) || (p.moves.length && this.o.gate.holders(ref).length) ||
        (staged && !this.loginTargets.permitsCommit(ref, write.permit))) throw conflict();
    if (!p.moves.length) return;
    try {
      await this.publishPlan(p, true);
    } catch (err) {
      if (err instanceof EngineFault && err.code === 'CONFLICT') throw conflict();
      throw fault('INTERNAL', '网络出口保存失败');
    } finally {
      if (this.config === p.next && !write.rollback) snapshot.after = p.next;
    }
  }

  invalidateLegacy() {
    this.imported = undefined;
    this.changed();
  }

  private async legacy() {
    this.imported ??= (this.o.legacy ?? legacySource(this.o.home)).list().catch(() => {
      this.imported = undefined;
      return [];
    });
    const imported = new Set(this.config.subscriptions.map(s => s.legacyId));
    return (await this.imported).filter(x => !imported.has(x.subscription.id));
  }

  private async catalog(vm: EngineVmStatus) {
    const [accounts, profiles] = await Promise.all([this.o.accounts(), this.o.browsers.list()]);
    const members: TopologyMemberInfo[] = [];
    const groups = new Map<string, TopologyMemberInfo[]>();
    const unsupported = this.o.blocked ?? (this.o.readOnly ? '未启用虚拟机执行环境' :
      vm.state === 'unsupported' ? vm.reason || '本机不支持虚拟机' : undefined);
    const seen = new Set<string>();
    for (const a of accounts) {
      const { type, accountId, machine } = a.ref;
      if (machine !== this.o.machine) continue;
      const member: Account = { kind: 'account', type, accountId };
      const namespaceId = this.bindings.namespaceOf(a.ref);
      const info: TopologyMemberInfo = {
        member, label: a.label, groupLabel: a.groupLabel, icon: a.icon, 
        // 只能直连的账号在本机运行，与虚拟机能不能用无关。
        locked: a.locked || a.unsupported || (a.directOnly && !this.o.readOnly ? undefined : unsupported),
        ...(a.unsupported ? { unsupported: a.unsupported } : {}),
        ...(a.directOnly ? { directOnly: a.directOnly } : {}),
        ...(this.o.readOnly && namespaceId !== null && !a.locked ? { unbindOnly: true } : {}),
        namespaceId, active: 0,
      };
      const login = a.loginId;
      if (login) {
        const group = groups.get(login) ?? [];
        group.push(info);
        groups.set(login, group);
      }
      seen.add(key(member));
      members.push(info);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const locked = group.find(m => m.locked)?.locked;
      for (const m of group) {
        m.linked = group.filter(other => m !== other).map(other => other.member);
        m.locked ??= locked;
      }
    }
    for (const { profileId, label, tabs } of profiles) {
      if (loginProfileAccount(profileId)) continue;
      const member: TopologyMember = { kind: 'browser', profileId };
      const namespaceId = this.browserEgress.namespaceOf(profileId);
      seen.add(key(member));
      members.push({
        member, label, groupLabel: '浏览器', active: tabs,
        namespaceId, locked: unsupported,
        ...(this.o.readOnly && namespaceId !== null ? { unbindOnly: true } : {}),
      });
    }
    // 账号或浏览器配置已删除、只剩绑定记录的残留绑定：允许页面看到并解除绑定，不允许绑定到 Namespace。
    for (const b of this.config.bindings) {
      const member: TopologyMember = b.kind === 'account'
        ? { kind: 'account', type: b.type, accountId: b.accountId }
        : { kind: 'browser', profileId: b.profileId };
      const k = key(member);
      if (seen.has(k)) continue;
      seen.add(k);
      members.push(b.kind === 'account'
        ? {
          member, label: `${b.type}:${b.accountId}（已删除）`, groupLabel: b.type,
          namespaceId: b.namespaceId, locked: '账号已删除，只能解除绑定', unbindOnly: true, missing: true, active: 0,
        }
        : {
          member, label: `浏览器 ${b.profileId}（已删除）`, groupLabel: '浏览器',
          namespaceId: b.namespaceId, locked: '浏览器配置已删除，只能解除绑定', unbindOnly: true, missing: true, active: 0,
        });
    }
    return { members };
  }

  async view(o?: { probeVm?: boolean }): Promise<TopologyView> {
    const vm = await this.currentVmStatus(o?.probeVm !== false);
    const [{ members }, legacy] = await Promise.all([this.catalog(vm), this.legacy()]);
    const refs = members.map(m => m.member).filter(account).map(a => this.ref(a));
    const counts = new Map<string, number>();
    if (refs.length) for (const s of await this.o.sessions.byAccounts(refs)) {
      const k = key({ kind: 'account', type: s.type, accountId: s.accountId });
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const m of members) {
      m.namespaceId = this.bindingsByKey.get(key(m.member)) ?? null;
      if (account(m.member)) m.active = counts.get(key(m.member)) ?? 0;
      // 不能运行时一切修改都被拒绝，不给解除入口
      if (this.o.blocked !== undefined) delete m.unbindOnly;
    }
    const c = this.config;
    return {
      machine: this.o.machine, hostName: hostname(), version: c.version, ...(this.o.readOnly ? { readOnly: true } : {}),
      ...(this.o.blocked !== undefined ? { blocked: this.o.blocked } : {}), vm, members,
      vmSessions: this.lifecycle.activeSessions(),
      manuallyStopped: this.lifecycle.manuallyStopped(),
      vmUses: this.lifecycle.occupants(),
      namespaces: c.namespaces.map(n => this.network.view(n.id)),
      nodes: c.nodes.map(n => this.lines?.results.has(n.id) || !this.tests.has(n.id) ? this.lines?.node(n) ?? publicNode(n) : this.tests.get(n.id)!),
      subscriptions: c.subscriptions.map(publicSubscription),
      importable: { subscriptions: legacy.length, nodes: legacy.reduce((count, row) => count + row.nodes.length, 0) },
    };
  }

  private version(request: TopologyRequest) {
    check(request && Number.isSafeInteger(request.version) && Array.isArray(request.changes) &&
      request.changes.length > 0 && request.changes.length <= 128, '无效的拓扑变更');
    check(!request.changes.some(c => nodeOps.has(c?.op)), '请使用全局线路库');
    if (request.version !== this.config.version || this.applying) throw fault('CONFLICT', '拓扑已变化，请重新预览');
  }

  /** 不从客户端接收候选配置。只留有时限、数量受限的一次性快照，应用时不再次下载订阅。 */
  private async prepare(request: TopologyRequest, previous?: Entry, staged?: Account, internal = false): Promise<Entry> {
    this.version(request);
    const snapshot = this.config;
    const { members } = await this.catalog(this.lifecycle.status());
    if (staged) {
      const prior = members.find(m => key(m.member) === key(staged));
      if (prior && !prior.missing) throw fault('CONFLICT', '账号已变化，请重新确认');
      if (prior) members.splice(members.indexOf(prior), 1);
      members.push({ member: staged, label: '待提交账号', groupLabel: staged.type,
        namespaceId: prior?.namespaceId ?? null, active: 0 });
    }
    const catalogId = digest(members.map(({ active, ...m }) => m));
    if (previous && previous.lineVersion !== this.lines?.config.version) throw fault('CONFLICT', '线路已变化');
    const reuse = previous && previous.catalogId === catalogId;
    const { next, moves, blocked } = reuse ? previous : await plan(this.config, request.changes, members, {
      fetch: this.o.subscriptionFetch, legacy: [], internal,
    });
    const spaces = changedSpaces(this.config, next);
    const effects = new Map<string, 'stop' | 'reconnect'>();
    for (const move of moves) effects.set(key(move.member), 'stop');
    for (const { member, namespaceId } of members) {
      const k = key(member);
      if (!effects.has(k) && namespaceId && spaces.has(namespaceId)) effects.set(k, 'reconnect');
    }
    const affected = members.map(m => m.member).filter(m => effects.has(key(m)));
    const refs = affected.filter(account).map(a => this.ref(a));
    const profiles = affected.filter(browser).map(m => m.profileId);
    const [sessions, browsers] = await Promise.all([
      refs.length ? this.o.sessions.byAccounts(refs) : [],
      profiles.length ? this.o.browsers.byProfiles(profiles) : [],
    ]);
    const impact: TopologyImpact = {
      token: randomUUID(), moves,
      blocked,
      sessions: sessions.map(({ sessionId, title, kind, type, accountId, running }) => ({
        sessionId, title, kind, type, accountId, running,
        effect: effects.get(key({ kind: 'account', type, accountId }))!,
      })).sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
      browsers: browsers.map(({ profileId, label, tabs }) => ({
        profileId, label, tabs, effect: effects.get(key({ kind: 'browser', profileId }))!,
      })).sort((a, b) => a.profileId.localeCompare(b.profileId)),
      warnings: [
        ...next.namespaces.filter(n => !n.nodeId && n.kind !== 'direct' &&
          (spaces.has(n.id) || moves.some(m => m.to === n.id) || !this.config.namespaces.some(prev => prev.id === n.id)))
          .map(n => n.name + ' 没有节点，成员将无法联网'),
        ...(moves.some(m => m.from !== null && m.to === null && m.member.kind === 'account')
          ? [this.o.readOnly ? '解除后该账号走本机网络' : '解除后虚拟机账号将无法联网'] : []),
        ...(moves.some(m => m.from !== null && m.to === null && m.member.kind === 'browser')
          ? ['解除后该浏览器走本机网络'] : []),
      ],
    };
    const stop = affected.filter(m => effects.get(key(m)) === 'stop').sort((a, b) => key(a).localeCompare(key(b)));
    const holders = stop.filter(account).map(m => this.o.gate.holders(this.ref(m)));
    const scope = digest([{ ...impact, token: '' }, holders, stop]);
    this.version(request);
    if (snapshot !== this.config) throw fault('CONFLICT', '线路已变化');
    return {
      next, moves, blocked, catalogId, spaces, stop, scope, impact,
      lineVersion: this.lines?.config.version, expires: Date.now() + 120_000, requestId: digest([request.version, request.changes]),
    };
  }

  async preview(request: TopologyRequest) {
    const entry = await this.prepare(request);
    for (const [token, old] of this.previews) if (old.expires <= Date.now()) this.previews.delete(token);
    while (this.previews.size >= 8) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(entry.impact.token, entry);
    return structuredClone(entry.impact);
  }

  async apply(request: TopologyApply) {
    this.version(request);
    const preview = this.previews.get(request.token);
    this.previews.delete(request.token);
    if (!preview || preview.expires <= Date.now() || preview.requestId !== digest([request.version, request.changes])) {
      throw fault('CONFLICT', '预览已失效，请重新预览');
    }
    const p = await this.prepare(request, preview);
    if (p.scope !== preview.scope || p.catalogId !== preview.catalogId) {
      this.previews.set(p.impact.token, p);
      throw new ImpactConflict(p.impact);
    }
    await this.publishPlan(p);
    return this.view();
  }

  /** idle：没有经用户确认的改动，取得独占时账号必须空闲，不能停掉刚进入的会话。 */
  private async publishPlan(p: Entry, idle = false) {
    if (this.closed || this.applying || this.config.version + 1 !== p.next.version || this.lines?.config.version !== p.lineVersion) throw fault('CONFLICT', '拓扑已变化，请重新预览');
    check(!p.impact.blocked, '当前变更无法应用');
    this.applying = true;
    try {
      await this.store.write(p.next, async commit => {
        const refs = p.stop.filter(account).map(m => this.ref(m));
        const apply = async () => {
          for (const m of p.stop.filter(browser)) await this.o.browsers.stop(m.profileId);
          const publish = async () => {
            await commit();
            const before = this.config;
            this.config = p.next;
            this.index();
            this.previews.clear();
            this.tests.clear();
            const renamed = new Set(p.next.namespaces.filter(n =>
              before.namespaces.some(old => old.id === n.id && old.name !== n.name)).map(n => n.id));
            this.notify([...p.moves.map(m => m.member), ...p.next.bindings.filter(b =>
              p.spaces.has(b.namespaceId) || renamed.has(b.namespaceId))]);
          };
          await this.network.switch(p.spaces, publish);
        };
        // 固定顺序嵌套，最后一个账号也排空后才允许改变绑定。
        const lock = async (i: number): Promise<void> => {
          if (i === refs.length) return apply();
          // 与 exclusive 设屏障之间不能有 await，否则又会漏进新的使用者。
          if (idle && this.o.gate.holders(refs[i]).length) throw fault('CONFLICT', '账号正在使用');
          return this.o.gate.exclusive(refs[i], '网络出口变更', () => lock(i + 1));
        };
        await lock(0);
      });
    } finally {
      this.applying = false;
    }
  }

  /** 标记即将主动停止虚拟机，使期间收到的 stopped 回到 idle；返回的释放函数幂等。 */
  beginIntentionalStop(): () => void {
    let active = true;
    this.stopping++;
    return () => {
      if (!active) return;
      active = false;
      this.stopping--;
    };
  }

  async test(nodeId: string, signal = new AbortController().signal, background = false) {
    validId(nodeId);
    const node = this.config.nodes.find(n => n.id === nodeId);
    check(node, '节点不存在');
    check(this.testing < 4 && this.tests.get(nodeId)?.state !== 'testing', '测速正在进行，请稍后重试');
    const result = publicNode(node);
    result.state = 'testing';
    this.testing++;
    this.tests.set(nodeId, result);
    if (!background) this.changed();
    try {
      let lease: Awaited<ReturnType<VmLifecycle['acquire']>>;
      try {
        lease = await this.lifecycle.acquire({ kind: 'node-test', id: `node-test:${nodeId}` }, { start: false });
      } catch (err) {
        if (isInstallRequiredError(err)) throw new Shown('请先安装虚拟机');
        const reason = this.lifecycle.status().reason;
        throw new Shown(reason || (err instanceof EngineFault ? err.message : '虚拟机启动失败'));
      }
      try {
        Object.assign(result, await this.network.test(node.proxy, signal));
        result.region = result.exit?.country ?? result.region;
      } finally {
        lease.release();
      }
      result.state = 'ok';
    } catch (cause) {
      // 没测成是虚拟机的问题，不能记成节点故障。
      if (cause instanceof Shown) {
        this.tests.delete(nodeId);
        throw cause;
      }
      result.state = 'failed';
      result.latencyMs = null;
      result.error = '节点出口核验失败';
    } finally {
      result.checkedAt = Date.now();
      this.testing--;
      if (!background) this.changed();
    }
    return result;
  }

  /** 第 2 步由已鉴权的 HTTP 路由调用。错误永远不回显请求、内部异常或外部服务的响应正文。 */
  async handle(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    try {
      if (this.closed) throw fault('ENGINE_UNAVAILABLE', '拓扑已关闭');
      const routes = TOPOLOGY_ROUTES;
      if (path === routes.view && method === 'GET') return { status: 200, body: await this.view() };
      if (this.o.blocked !== undefined) return { status: 403, body: { error: fault('UNSUPPORTED', this.o.blocked).error } };
      if (this.o.readOnly) {
        if (method !== 'POST' || !allowedInReadOnly(path, body)) {
          return { status: 403, body: { error: fault('UNSUPPORTED', '网络配置当前只读，暂时不能操作').error } };
        }
      }
      check(method === 'POST' && body && typeof body === 'object');
      if (path === routes.preview) return { status: 200, body: await this.preview(body as TopologyRequest) };
      if (path === routes.apply) return { status: 200, body: await this.apply(body as TopologyApply) };
      if (path === routes.test) {
        const { nodeId } = body as { nodeId: string };
        return { status: 200, body: this.lines ? await this.lines.test({ nodeId, vmId: this.o.instanceId }) : await this.test(nodeId) };
      }
      check(path === routes.vm);
      const { action, force } = body as { action: string; force?: boolean };
      check(action === 'stop' || action === 'sleep' || action === 'install' || action === 'start');
      if (action === 'stop' || action === 'sleep') {
        if (this.lifecycle.activeUses() && (action === 'sleep' || force !== true)) {
          throw new Shown('虚拟机仍有占用，请先结束任务或确认强制停止');
        }
        if (action === 'sleep') await this.lifecycle.sleep();
        else await this.lifecycle.stop();
      } else {
        try {
          await this.lifecycle.start();
        } catch (cause) {
          // 要重启不是失败，页面按状态显示下一步；其余原因由虚拟机宿主写定，可以直接给用户看。
          const status = await this.currentVmStatus(true).catch(() => this.lifecycle.status());
          if (status.needs !== 'restart') throw status.reason ? new Shown(status.reason) : cause;
        }
      }
      return { status: 200, body: await this.currentVmStatus(true) };
    } catch (e) {
      if (e instanceof EngineFault && e.code === 'ACCOUNT_ROUTE_FIXED') return { status: 409, body: { error: e.error } };
      if (e instanceof EngineFault && e.code === 'CONFLICT') {
        try {
          const view = await this.view();
          return { status: 409, body: { error: fault('CONFLICT', '拓扑或影响范围已变化，请重新确认').error,
            view, impact: e instanceof ImpactConflict ? e.impact : undefined } };
        } catch { /* 不透出查询错误 */ }
      }
      if (e instanceof Shown) return { status: 503, body: { error: e.error } };
      const bad = e instanceof EngineFault && e.code === 'INVALID_ARGUMENT';
      return { status: bad ? 400 : 503, body: { error: bad ? fault('INVALID_ARGUMENT', '拓扑变更无效，请检查输入').error :
        fault('ENGINE_UNAVAILABLE', '拓扑操作失败，请检查虚拟机、节点或订阅', { retryable: true }).error } };
    }
  }

  async close() {
    this.closed = true;
    for (const fn of this.release) fn();
    this.previews.clear();
    await this.network.close();
  }
}

/** 文案由本程序写定、不含内部信息，可以原样返回；其余错误一律换成通用文案。 */
class Shown extends EngineFault {
  constructor(message: string) { super(fault('ENGINE_UNAVAILABLE', message, { retryable: true }).error); }
}

class ImpactConflict extends EngineFault {
  constructor(readonly impact: TopologyImpact) {
    super(fault('CONFLICT', '影响范围已变化，请重新确认').error);
  }
}
