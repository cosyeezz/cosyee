import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  TOPOLOGY_ROUTES, topologyMemberKey as key,
  type AccountRef, type EgressInfo, type EngineAccountInfo, type EngineVmStatus,
  type ServerMsg,
  type TopologyApply, type TopologyImpact, type TopologyMember, type TopologyMemberInfo, type TopologyNode,
  type TopologyRequest, type TopologyView,
} from '@cosyee/shared';
import {
  EngineFault, fault, type AccountGate, type BrowserEgress, type BrowserProfileLookup,
  type EgressBindings, type EngineSessionLookup, type VmHost,
} from '../engine/contract.js';
import { plan } from './changes.js';
import { vmGateways, type GatewayDriver } from './gateway.js';
import { changedSpaces, NamespaceNetworks } from './network.js';
import { legacySource, publicNode, publicSubscription, validId, type LegacySource } from './nodes.js';
import { loginProfileAccount, loginProfileId, loginProfileType } from './loginProfile.js';
import { check, TopologyStore, type Configuration } from './store.js';
import type { KiroMove, KiroPool } from './kiro.js';

export interface TopologyAccount extends EngineAccountInfo {
  groupLabel: string;
  /** Claude 的 Kiro 账号和 Kiro CLI 都提供同一个实际分组 ID。 */
  kiroId?: string;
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
  subscriptionFetch: typeof fetch;
  legacy?: LegacySource;
  gateways?: GatewayDriver;
  readOnly?: boolean;
  /** 这次不能运行的原因；有值时只能查看 */
  blocked?: string;
  kiro?: KiroPool;
  push?(event: Extract<ServerMsg, { t: 'engine.topology' }>): void;
}

interface Entry extends Awaited<ReturnType<typeof plan>> {
  catalogId: string;
  spaces: Set<string>;
  stop: TopologyMember[];
  migrations: Map<string, KiroMove>;
  scope: string;
  impact: TopologyImpact;
  expires: number;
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

/** 只改节点和订阅本身，不产生账号或浏览器与节点的对应关系，本机模式也能做。 */
const nodeOps = new Set<unknown>(['node.add', 'node.rename', 'node.remove',
  'subscription.add', 'subscription.refresh', 'subscription.remove', 'legacy.import']);

/** 本机模式下选了节点的账号不能用，所以按白名单放行，不让新增绑定。 */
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
  /** 本机模式下正在借用虚拟机的安装和测速数 */
  private borrowed = 0;
  private returning: Promise<void> = Promise.resolve();
  /** 正在执行的主动停机次数，用于区分主动停机和异常退出 */
  private stopping = 0;
  /** 用户已经手动开关过，启动时的自动打开不再插手 */
  private manual = false;
  private readonly auto = new AbortController();

  static async open(options: TopologyOptions, store = new TopologyStore(options.home)) {
    return new TopologyService(options, store, await store.read());
  }

  private constructor(private o: TopologyOptions, private store: TopologyStore, private config: Configuration) {
    this.index();
    this.network = new NamespaceNetworks(o.gateways ?? vmGateways(o.vm), () => this.config);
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
        return lookup(login ? { kind: 'account', ...login } : { kind: 'browser', profileId });
      },
      info: id => info(this.browserEgress.namespaceOf(id)),
      onChange: this.browserEvents.on,
    };
    this.release.push(
      this.network.onState(id => this.notify(this.config.bindings.filter(b => b.namespaceId === id))),
      o.vm.onState(s => {
        // 本机模式没有业务流量走虚拟机，测速后的停机不算出口故障。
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

  private index() {
    this.bindingsByKey = new Map(this.config.bindings.map(b => [key(b), b.namespaceId]));
  }

  private ref(m: Account): AccountRef {
    return { machine: this.o.machine, type: m.type, accountId: m.accountId };
  }

  private notify(members: TopologyMember[]) {
    this.accountEvents.emit(members.filter(account).map(m => this.ref(m)));
    this.browserEvents.emit([...members.filter(browser).map(m => m.profileId),
      ...members.filter(account).flatMap(m => loginProfileType(m.type) ? [loginProfileId(m.type, m.accountId)] : [])]);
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
          const view = await this.view();
          if (!this.closed) this.o.push?.({ t: 'engine.topology', view });
        }
      } catch { /* 瞬时查询失败不影响已提交的绑定 */ }
      finally { this.pending = false; }
    });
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
    const kiro = new Map<string, string>();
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
      if (a.kiroId) kiro.set(key(member), a.kiroId);
      const login = a.loginId || (a.kiroId && 'kiro:' + a.kiroId);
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
    return { members, kiro };
  }

  async view(): Promise<TopologyView> {
    const vm = await this.o.vm.status();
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
      namespaces: c.namespaces.map(n => this.network.view(n.id)),
      nodes: c.nodes.map(n => this.tests.get(n.id) ?? publicNode(n)),
      subscriptions: c.subscriptions.map(publicSubscription),
      importable: { subscriptions: legacy.length, nodes: legacy.reduce((count, row) => count + row.nodes.length, 0) },
    };
  }

  private version(request: TopologyRequest) {
    check(request && Number.isSafeInteger(request.version) && Array.isArray(request.changes) &&
      request.changes.length > 0 && request.changes.length <= 128, '无效的拓扑变更');
    if (request.version !== this.config.version || this.applying) throw fault('CONFLICT', '拓扑已变化，请重新预览');
  }

  /** 不从客户端接收候选配置。只留有时限、数量受限的一次性快照，应用时不再次下载订阅。 */
  private async prepare(request: TopologyRequest, previous?: Entry): Promise<Entry> {
    this.version(request);
    const { members, kiro } = await this.catalog(await this.o.vm.status());
    const catalogId = digest([members.map(({ active, ...m }) => m), [...kiro]]);
    const reuse = previous && previous.catalogId === catalogId;
    const { next, moves, blocked } = reuse ? previous : await plan(this.config, request.changes, members, {
      fetch: this.o.subscriptionFetch, legacy: await this.legacy(),
    });
    const spaces = changedSpaces(this.config, next);
    const effects = new Map<string, 'stop' | 'reconnect'>();
    const migrations = new Map<string, KiroMove>();
    for (const move of moves) {
      effects.set(key(move.member), 'stop');
      const id = kiro.get(key(move.member));
      if (id && !this.o.readOnly) migrations.set(id, { id, from: move.from, to: move.to });
    }
    const restart = new Set([...migrations.values()].flatMap(m => [m.from, m.to]));
    for (const { member, namespaceId } of members) {
      const k = key(member);
      if (kiro.has(k) && restart.has(namespaceId)) effects.set(k, 'stop');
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
      blocked: blocked || (migrations.size && !this.o.kiro ? 'Kiro 服务尚未就绪，无法安全移交凭据' : undefined),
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
          ? [this.o.readOnly ? '解除后该账号走本机网络' : '解除后该账号将无法联网，切回本机模式后走本机网络'] : []),
        ...(moves.some(m => m.from !== null && m.to === null && m.member.kind === 'browser')
          ? [this.o.readOnly ? '解除后该浏览器走本机网络' : '解除后该浏览器将无法联网，切回本机模式后走本机网络'] : []),
      ],
    };
    const stop = affected.filter(m => effects.get(key(m)) === 'stop').sort((a, b) => key(a).localeCompare(key(b)));
    const holders = stop.filter(account).map(m => this.o.gate.holders(this.ref(m)));
    const scope = digest([{ ...impact, token: '' }, holders, stop, [...migrations]]);
    this.version(request);
    return {
      next, moves, blocked, catalogId, spaces, stop, migrations, scope, impact,
      expires: Date.now() + 120_000, requestId: digest([request.version, request.changes]),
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
          await this.network.switch(p.spaces, () => p.migrations.size ?
            this.o.kiro!.transfer([...p.migrations.values()], publish) : publish());
        };
        // 固定顺序嵌套，最后一个账号也排空后才允许改变绑定。
        const lock = (i: number): Promise<void> => i === refs.length ? apply() :
          this.o.gate.exclusive(refs[i], '网络出口变更', () => lock(i + 1));
        await lock(0);
      });
    } finally {
      this.applying = false;
    }
    return this.view();
  }

  /** 本机模式不常驻虚拟机：安装或测速时启动，最后一个用完就停。 */
  private async borrow<T>(use: () => Promise<T>): Promise<T> {
    if (!this.o.readOnly) return use();
    this.borrowed++;
    try {
      await this.returning;
      return await use();
    } finally {
      // 失败时保留故障原因，不用停机状态覆盖；没有进程的发行版会由 WSL 自己关掉。
      if (--this.borrowed === 0 && (await this.o.vm.status()).state !== 'fault') {
        if (this.borrowed === 0) this.returning = this.stopVm().catch(() => {});
        await this.returning;
      }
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

  private async stopVm() {
    const done = this.beginIntentionalStop();
    try { await this.o.vm.stop(); } finally { done(); }
  }

  private async rememberVm(on: boolean) {
    this.manual = true;
    try { await this.store.writeVmOn(on); } catch { throw new Shown('开关状态保存失败'); }
  }

  /** 服务启动后在后台调用：上次开着就打开。绝不抛错，也绝不安装；失败原因留在虚拟机状态里。 */
  async autoStart(): Promise<void> {
    if (this.o.readOnly) return;
    try {
      if (!await this.store.readVmOn()) return;
      const { state, version } = await this.o.vm.status();
      // 没有版本就是没装过或没装完。running 也要认领：上次异常退出留下的虚拟机，不认领就关不掉。
      if (!version || (state !== 'stopped' && state !== 'running')) return;
      // 与 ensure 之间不能有 await，否则刚点的关闭可能被这里重新打开。
      if (this.closed || this.manual) return;
      await this.o.vm.ensure({ onProgress: () => this.changed(), signal: this.auto.signal });
    } catch { /* 页面显示原因和“重试” */ }
    this.changed();
  }

  private async startForTest() {
    const { state, version, reason } = await this.o.vm.status();
    if (state === 'missing' || (state === 'stopped' && !version)) throw new Shown('请先安装虚拟机');
    try {
      await this.o.vm.ensure({ onProgress: () => this.changed() });
    } catch {
      throw new Shown((await this.o.vm.status()).reason || reason || '虚拟机启动失败');
    }
  }

  async test(nodeId: string) {
    validId(nodeId);
    const node = this.config.nodes.find(n => n.id === nodeId);
    check(node, '节点不存在');
    check(this.testing < 4 && this.tests.get(nodeId)?.state !== 'testing', '测速正在进行，请稍后重试');
    const result = publicNode(node);
    result.state = 'testing';
    this.testing++;
    this.tests.set(nodeId, result);
    this.changed();
    try {
      Object.assign(result, await this.borrow(async () => {
        if (this.o.readOnly) await this.startForTest();
        return this.network.test(node.proxy);
      }));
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
      this.changed();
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
          return { status: 403, body: { error: fault('UNSUPPORTED', '当前是本机模式，切换到虚拟机模式后才能操作').error } };
        }
      }
      check(method === 'POST' && body && typeof body === 'object');
      if (path === routes.preview) return { status: 200, body: await this.preview(body as TopologyRequest) };
      if (path === routes.apply) return { status: 200, body: await this.apply(body as TopologyApply) };
      if (path === routes.test) return { status: 200, body: await this.test((body as { nodeId: string }).nodeId) };
      check(path === routes.vm);
      const { action } = body as { action: string };
      check(action === 'stop' || action === 'install' || action === 'start');
      // 先记下再操作：操作失败或中途退出，下次启动仍按用户的选择。
      if (!this.o.readOnly) await this.rememberVm(action !== 'stop');
      if (action === 'stop') await this.stopVm();
      else {
        try {
          await this.borrow(() => this.o.vm.ensure({ onProgress: () => this.changed() }));
        } catch (cause) {
          // 要重启不是失败，页面按状态显示下一步；其余原因由虚拟机宿主写定，可以直接给用户看。
          const { needs, reason } = await this.o.vm.status();
          if (needs !== 'restart') throw reason ? new Shown(reason) : cause;
        }
      }
      return { status: 200, body: await this.o.vm.status() };
    } catch (e) {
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
    this.auto.abort();
    for (const fn of this.release) fn();
    this.previews.clear();
    await this.o.kiro?.close();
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
