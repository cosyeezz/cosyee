import { randomUUID } from 'node:crypto';
import type { AccountRef, EngineEvent, EngineSessionInfo, EngineType, OpenSession, TopologyImpact } from '@cosyee/shared';
import {
  fault, type AccountGate, type DriverProbe, type Engine, type EngineAdapter, type EngineRegistry, type EngineSession, type EngineSessionLookup,
  type HostServices, type Link, type RegistryChange, type ResourceResolver, type SessionFilter, type SessionParent,
} from '../contract.js';
import { accountKey, asFault, supported } from './common.js';
import { bindGate, RuntimeGate } from './gate.js';
import { hostOnlyRouteResolver, RuntimePlacement, type PlacementOptions } from './placement.js';
import { LocalEngine } from './engine.js';
import { accountReady } from './ready.js';
import { RemoteRegistry } from './remote.js';
import { Session } from './session.js';
import type { DeliveryLane } from './deliveryLane.js';
import { installPiReminder } from '../shared/piReminder.js';
import { Store, type RecordData } from './store.js';
import type { ReplayOptions } from './events.js';

export { hostOnlyRouteResolver, RuntimeGate, RuntimePlacement };
export { exposeRegistry } from './remote.js';
export { spawnHost } from './process.js';
export { exposeHost, connectSandbox, type SandboxClient, type SandboxOptions } from './sandbox.js';
export interface RegistryOptions extends ReplayOptions, PlacementOptions {
  createMailbox: (store: Store) => DeliveryLane;
  machine: string;
  database: string;
  resources: ResourceResolver;
  gate?: AccountGate;
  callTool?: HostServices['callTool'];
  toolResult?: HostServices['toolResult'];
  api?: HostServices['api'];
  /**
   * 每个会话事件在持久化之后同步调用一次，按会话内事件顺序；监听器异常被隔离，
   * 不影响会话、事件持久化或其他监听器。监听器收到副本，修改它不会改变事件内容。
   */
  onEvent?: (sessionId: string, event: EngineEvent) => void;
  /** 本机同一账号最后一个会话释放时通知，包含空闲回收。注册中心停机时不触发。 */
  onProcessesIdle?: (account: AccountRef) => void;
  /** 与实际会话进程同寿命；短时目录查询不持有账号清理租约。 */
  acquireSessionUse?: (account: AccountRef) => { release(): void } | null;
  /**
   * 宿主已掌握的本机 CLI 安装状态。提供后，描述引擎只读它，不建驱动、不启动 CLI 或隔离环境；
   * 真正打开会话时仍由驱动检查。
   */
  installed?: (type: EngineType) => Pick<DriverProbe, 'available' | 'reason' | 'cliVersion'>;
  /** 打开本机会话时的探测结果，供宿主更新安装状态 */
  onProbe?: (type: EngineType, probe: DriverProbe) => void;
}

const recoveryHint = '请在旧进程退出后重新打开会话继续。';

function matches(info: EngineSessionInfo, f: SessionFilter) {
  return (f.type === undefined || f.type === info.account.type)
    && (f.accountId === undefined || f.accountId === info.account.accountId)
    && (f.kind === undefined || f.kind === info.kind)
    && (f.parentId === undefined || f.parentId === info.parent?.sessionId)
    && (f.cwd === undefined || f.cwd === info.cwd);
}

export class RuntimeRegistry implements EngineRegistry, EngineSessionLookup {
  readonly machine: string;
  readonly store: Store;
  readonly mailbox: DeliveryLane;
  readonly placement: RuntimePlacement;
  readonly gate: AccountGate;
  readonly resources: ResourceResolver;
  private readonly engines = new Map<string, LocalEngine>();
  private readonly peers = new Map<string, RemoteRegistry>();
  private readonly handles = new Map<string, Session>();
  private readonly listeners = new Set<(change: RegistryChange) => void>();
  private readonly closeListeners = new Set<(id: string) => void>();
  private readonly unwatch: (() => void)[];
  private disposed?: Promise<void>;

  constructor(readonly options: RegistryOptions) {
    this.machine = options.machine;
    this.store = new Store(options.database);
    installPiReminder(this.store, () => '[宿主提醒，非用户消息] 请核对当前目标、约束和已完成的工作；如有重要决定或未决事项，请及时更新纪要。');
    this.mailbox = options.createMailbox(this.store);
    this.mailbox.runtime = {
      refresh: id => this.handles.get(id)?.refreshQueue(),
      // 只让已登记的当前实例接管。恢复负责人在结清后决定是否继续，不能在这里启动驱动。
      resolve: async (id, key, choice) => this.handles.get(id)?.resolveUnknown(key, choice) ?? false,
    };
    const bound = bindGate(options.gate ?? new RuntimeGate(), (account) => this.placement.releaseAccount(account));
    this.gate = options.onProcessesIdle || options.acquireSessionUse ? this.watchProcesses(bound.gate) : bound.gate;
    this.resources = options.resources;
    this.placement = new RuntimePlacement(options, (type) => this.local(type).adapter, (ref) => this.host(ref), this.gate);
    this.unwatch = [
      bound.off,
      this.placement.onChange(({ account, egress }) => {
        for (const s of this.handles.values()) {
          if (accountKey(s.record.account) === accountKey(account)) s.egress(egress);
        }
      }),
      this.resources.watch(({ type, cwd }) => {
        for (const s of this.handles.values()) {
          if (s.live && (!type || type === s.engine.type) && (!cwd || cwd === s.record.cwd)) s.refresh();
        }
      }),
    ];
  }

  private watchProcesses(gate: AccountGate): AccountGate {
    const { acquireSessionUse, onProcessesIdle: onIdle } = this.options;
    return {
      holders: ref => gate.holders(ref),
      exclusive: (ref, reason, fn) => gate.exclusive(ref, reason, fn),
      enter: async (ref, holder, signal) => {
        const leave = await gate.enter(ref, holder, signal);
        // 登记会话、查模型等短操作没有 sessionId，不代表会话进程。
        if (holder.sessionId === undefined) return leave;
        let lease;
        try {
          lease = acquireSessionUse?.(ref);
          if (lease === null) throw fault('ACCOUNT_UNAVAILABLE', '账号不可用或正在移除');
        } catch (error) {
          leave();
          throw error;
        }
        let left = false;
        return () => {
          if (left) return;
          left = true;
          try { lease?.release(); } finally { leave(); }
          if (!onIdle || this.disposed || gate.holders(ref).some(h => h.sessionId !== undefined)) return;
          try { onIdle({ ...ref }); }
          catch { this.options.log?.('warn', '账号进程归零监听器执行失败'); }
        };
      },
    };
  }

  private host(ref: AccountRef): HostServices {
    const target = this.placement.resolve(ref);
    const check = (id: string) => {
      const s = this.handles.get(id);
      if (!s || !s.owns(ref)) throw fault('SESSION_CLOSED', '该账号未持有会话');
      return s;
    };
    const run = async <T>(fn: () => Promise<T>, signal?: AbortSignal) => {
      if (signal?.aborted) throw fault('CANCELLED', '宿主请求已取消');
      this.placement.check(ref, target);
      try { return await fn(); } catch (e) { throw asFault(e); }
    };
    return {
      callTool: (call, o) => run(() => {
        const s = check(call.sessionId);
        supported(s.tools.has(call.name) && s.acceptsAgentCall(call) && this.options.callTool);
        return this.options.callTool(call, o);
      }, o?.signal),
      toolResult: async (output, o) => {
        const { toolResult } = this.options;
        if (!toolResult) return null;
        return run(() => { check(output.sessionId); return toolResult(output, o); }, o?.signal);
      },
      api: (id) => run(() => {
        check(id);
        supported(this.options.api);
        return this.options.api(id);
      }),
      call: (op, payload, o) => run(() => {
        if (op === 'capability.active') {
          return o?.sessionId ? check(o.sessionId).authorizeCapability(payload) : Promise.resolve(false);
        }
        if (o?.sessionId !== undefined) check(o.sessionId);
        const adapter = this.local(ref.type).adapter;
        supported(adapter.hostCall);
        return adapter.hostCall(op, payload, { accountId: ref.accountId, sessionId: o?.sessionId });
      }, o?.signal),
    };
  }

  private check() {
    if (this.disposed) throw fault('ENGINE_UNAVAILABLE', '注册中心已关闭');
  }

  private peer(machine: string) {
    const remote = this.peers.get(machine);
    if (!remote) throw fault('TRANSPORT_LOST', '远程机器未连接');
    return remote;
  }

  connectRemote(machine: string, link: Link) {
    this.check();
    if (!machine || machine === this.machine || this.peers.has(machine)) throw fault('CONFLICT', '机器名已占用');
    if (link.state === 'closed') throw fault('TRANSPORT_LOST', '远程机器未连接');
    const remote = new RemoteRegistry(machine, link, (change) => this.notify(change), () => {
      this.peers.delete(machine);
      this.notify({ kind: 'engines', machine });
    });
    this.peers.set(machine, remote);
    this.notify({ kind: 'engines', machine });
    return () => remote.dispose();
  }

  private local(type: string) {
    const engine = this.engines.get(type);
    if (!engine) throw fault('ENGINE_UNAVAILABLE', '引擎未注册');
    engine.check();
    return engine;
  }

  /** 只问账号能不能用，不打开会话。不能用时抛出带 setup 的错误；不填账号按引擎默认。 */
  async checkAccount(type: string, accountId?: string) {
    await this.local(type).account(accountId ? { machine: this.machine, type, accountId } : undefined);
  }

  register(adapter: EngineAdapter) {
    this.check();
    const type = adapter.type;
    if (this.engines.has(type)) throw fault('CONFLICT', '该引擎已注册');
    const engine = new LocalEngine(this, adapter);
    this.engines.set(type, engine);
    this.notify({ kind: 'engines', machine: this.machine });
    return () => engine.unregister();
  }

  unregister(type: string) { return this.localOrClosing(type).unregister(); }
  private localOrClosing(type: string) {
    const engine = this.engines.get(type);
    if (!engine) throw fault('ENGINE_UNAVAILABLE', '引擎未注册');
    return engine;
  }

  async detach(engine: LocalEngine) {
    const sessions = [...this.handles.values()].filter((s) => s.engine === engine);
    await Promise.all(sessions.map((s) => s.shutdown()));
    await this.placement.release(engine.type);
    await engine.adapter.dispose?.();
    for (const s of sessions) {
      s.invalidate();
      this.handles.delete(s.sessionId);
    }
    this.engines.delete(engine.type);
    this.notify({ kind: 'engines', machine: this.machine });
  }

  async machines() { this.check(); return [this.machine, ...this.peers.keys()]; }
  async list(machine = this.machine) {
    this.check();
    if (machine !== this.machine) return this.peer(machine).list();
    return Promise.all([...this.engines.values()].filter((e) => !e.closing).map((e) => e.describe()));
  }
  get(type: string): Promise<LocalEngine>;
  get(type: string, machine?: string): Promise<Engine>;
  async get(type: string, machine = this.machine): Promise<Engine> {
    this.check();
    return machine === this.machine ? this.local(type) : this.peer(machine).get(type);
  }

  add(engine: LocalEngine, o: Omit<OpenSession, 'parent'> & { account: AccountRef; model: string; parent?: SessionParent },
      extra?: Partial<RecordData>) {
    this.check();
    engine.check();
    const sessionId = o.sessionId ?? randomUUID();
    if (this.handles.has(sessionId) || this.store.get(sessionId)) throw fault('CONFLICT', '会话 ID 已存在');
    const record: RecordData = structuredClone({ ...o, sessionId, kind: o.kind ?? 'chat',
      createdAt: Date.now(), lastActiveAt: Date.now(), revision: 0, ...extra });
    this.store.save(record);
    const s = new Session(engine, record, recoveryHint);
    this.handles.set(sessionId, s);
    s.changed();
    return s;
  }

  forget(s: Session) {
    if (this.handles.get(s.sessionId) !== s) return;
    this.handles.delete(s.sessionId);
    s.invalidate();
    if (!s.record.ephemeral) this.notify({ kind: 'session.removed', machine: this.machine, sessionId: s.sessionId });
  }

  isCurrent(session: Session) {
    return this.handles.get(session.sessionId) === session;
  }

  noteSessionClose(session: Session) {
    if (!this.isCurrent(session)) return;
    for (const notify of this.closeListeners) notify(session.sessionId);
  }

  watchSessionClose(notify: (id: string) => void) {
    this.check();
    this.closeListeners.add(notify);
    return () => { this.closeListeners.delete(notify); };
  }

  /** 查询冷会话期间只看已存在的句柄，不能把一次查询变成常驻会话。 */
  peekLocal(id: string) {
    this.check();
    return this.handles.get(id);
  }

  /** 本机持有账号占用（进程在或正在启动）的会话句柄 */
  liveSessions(type?: string, accountId?: string) {
    this.check();
    return [...this.handles.values()].filter((s) => s.owns(s.record.account)
      && (type === undefined || s.record.account.type === type)
      && (accountId === undefined || s.record.account.accountId === accountId));
  }

  /** 只取已登记的本机会话。同步固定句柄，不接管原生会话、不启动驱动。 */
  localSession(id: string) {
    const existing = this.peekLocal(id);
    if (existing && !existing.canReacquire) return existing;
    const record = this.store.get(id);
    if (existing && (!record || record.sessionId !== id || record.ephemeral || record.account.machine !== this.machine
        || record.createdAt !== existing.record.createdAt || record.kind !== existing.record.kind)) {
      throw fault('SESSION_CLOSED', '原会话已不存在或已变更，无法重新打开。');
    }
    if (record) {
      const s = new Session(this.local(record.account.type), record, recoveryHint);
      // 构造期间可能同步重入，只有仍持有原句柄且已归还占用时才能接管。
      if (existing && (!this.isCurrent(existing) || !existing.canReacquire)) {
        throw fault('SESSION_CLOSED', '会话状态已变更，请稍后重新打开会话。');
      }
      this.handles.set(id, s);
      existing?.invalidate();
      return s;
    }
  }

  session(id: string): Promise<Session>;
  session(id: string, machine?: string): Promise<EngineSession>;
  async session(id: string, machine = this.machine): Promise<EngineSession> {
    if (machine !== this.machine) {
      this.check();
      return this.peer(machine).session(id);
    }
    const existing = this.localSession(id);
    if (existing) return existing;
    for (const e of this.engines.values()) {
      const adopted = await e.adapter.adopt?.(id);
      if (adopted) {
        const { accountId, native, createdAt, model, ...o } = adopted;
        const account = { machine: this.machine, type: e.type, accountId };
        // 认领写库前先校验账号，避免校验失败后在 store / handles 留下孤立认领记录阻塞后续正确账号接管。
        const bound = (await e.accounts()).find(({ ref }) =>
          ref.machine === this.machine && ref.type === e.type && ref.accountId === accountId);
        const missing = accountReady({ type: e.type, accountId }, bound);
        if (missing) throw missing;
        // 与新开会话一致：由会话属性决定是否无人值守与临时，透传已保存的 ephemeral、unattended、resources。
        const spec = e.specFor({
          ...o,
          sessionId: id,
          account,
          model: model ?? '',
          ephemeral: o.ephemeral,
          unattended: o.unattended,
          resources: o.resources,
        });
        return this.localSession(id) ?? this.add(e, {
          ...o, sessionId: id, account, model: model ?? '',
          unattended: !spec.policy.interactive,
          ephemeral: spec.persistence === 'ephemeral',
        }, { native, createdAt: createdAt ?? Date.now() });
      }
    }
    throw fault('SESSION_NOT_FOUND', '会话不存在');
  }

  async sessions(filter: SessionFilter = {}, machine = this.machine) {
    this.check();
    if (machine !== this.machine) return this.peer(machine).sessions(filter);
    const list: EngineSessionInfo[] = [];
    const records = filter.live ? Array.from(this.handles.values(), (s) => s.record) : this.store.records();
    for (const r of records) {
      const s = this.handles.get(r.sessionId);
      if (r.ephemeral || (filter.live && !s?.live)) continue;
      const info = s?.describe() ?? {
        sessionId: r.sessionId, account: r.account, cwd: r.cwd, kind: r.kind, parent: r.parent as EngineSessionInfo['parent'],
        title: r.title, status: 'exited' as const, model: r.model, effort: r.effort,
        createdAt: r.createdAt, lastActiveAt: r.lastActiveAt, resumable: this.engines.has(r.account.type),
        epoch: '', lastSeq: 0, egress: this.placement.egress(r.account),
        ...(r.resources !== undefined ? { resources: r.resources } : {}), paths: r.paths,
      };
      if (matches(info, filter)) list.push(info);
    }
    return list;
  }

  async byAccounts(accounts: AccountRef[]): Promise<TopologyImpact['sessions']> {
    this.check();
    const keys = new Set(accounts.map(accountKey));
    const result: TopologyImpact['sessions'] = [];
    for (const s of this.handles.values()) {
      const { account, sessionId, title, kind, ephemeral } = s.record;
      if (ephemeral || !keys.has(accountKey(account)) || !s.owns(account)) continue;
      result.push({ effect: 'stop', sessionId, title, kind, type: account.type, accountId: account.accountId,
        running: s.busy });
    }
    return result;
  }

  watch(cb: (change: RegistryChange) => void) {
    this.check();
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  notify(change: RegistryChange) {
    for (const cb of this.listeners) {
      try { cb(structuredClone(change)); } catch { this.options.log?.('warn', '引擎监听器执行失败'); }
    }
  }

  dispose() {
    return this.disposed ??= Promise.resolve().then(async () => {
      this.mailbox.dispose();
      for (const remote of this.peers.values()) remote.dispose();
      for (const off of this.unwatch) off();
      await Promise.all([...this.engines.values()].map((e) => e.unregister()));
      this.listeners.clear();
      this.closeListeners.clear();
      this.store.close();
    }).catch((e) => { throw asFault(e); });
  }
}

export function createEngineRegistry(options: RegistryOptions) { return new RuntimeRegistry(options); }
