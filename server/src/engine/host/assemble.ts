import { mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexAccountEnv } from '../../accounts/codex-env.js';
import type { CodexAccountInfo } from '../adapters/codex/protocol.js';
import { isBackendDirect } from '../../proxy/env.js';
import { onProxyRuntimeChange, proxyPending, waitProxyReady } from '../../proxy/runtime.js';
import { claudeEnv, resolveClaude } from '../../claude/bin.js';
import { readCodexVersion, resolveCodexInfo } from '../../delegate/codex.js';
import { baseClaudeHome, cosyeeHome } from '../../paths.js';
import { isSafeId } from '../shared/pathIds.js';
import { importPiFile } from '../adapters/acp/migrate.js';
import { locateAgy, locateCodeBuddy, locateDsh } from './cliFiles.js';
import { createAgyHost } from '../adapters/agy/host.js';
import { createAgyAdapter } from './codexFamily.js';
import { createCodeBuddyHost as projectCodeBuddy, type CodeBuddyHostOptions } from '../adapters/codebuddy/host.js';
import { createCodeBuddyAdapter } from '../adapters/codebuddy/index.js';
import { createDshHost } from '../adapters/dsh/host.js';
import { createDshAdapter } from '../adapters/dsh/index.js';
import { claudeDirectories, fileAccountSites, managedApi } from './claudeAccounts.js';
import { AccountSites } from '../adapters/claude/accounts.js';
import { isIsolatedDir } from '../../accounts/isolated.js';
import { loginSandbox } from '../../accounts/loginSandbox.js';
import { createKiroCliAdapter } from '../adapters/kirocli/index.js';
import { drainCleanup } from '../runtime/cancellation.js';
import { CLOSE_WAIT_MS } from './delegateBackend.js';
import { createKiroHost } from './kiro.js';
import { delegateLaunch } from '../adapters/claude/delegate.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { createCodexAdapter } from './codexFamily.js';
import { ADAPTER_DECLARATIONS, hostPolicy, storageFor } from '../adapters/declarations.js';
import type { CodexPool } from '../adapters/codex/pool.js';
import { isMainEngineId, type AccountRef, type EngineQueueItem, type SessionConfig } from '@cosyee/shared';
import { EngineFault, fault, type EngineAdapter, type EngineSession } from '../contract.js';
import { accountKey } from '../runtime/common.js';
import { isAcpEngine } from '../types.js';
import { migrateWithGate, withAccount } from '../runtime/gate.js';
import { SessionMailbox, type MailboxEnvPort } from '../../session/mailbox.js';
import { hostOnlyRouteResolver, RuntimeRegistry } from '../runtime/index.js';
import type { Session } from '../runtime/session.js';
import type { RecordData } from '../runtime/store.js';
import { HandoffStore } from '../../session/coordinator/handoffStore.js';
import { nativeEvidence, nativeFile, nativeOutputEvidence } from '../runtime/nativeEvidence.js';
import { SEARCH_TOOL } from '../../toolResults/recall.js';
import { rtkRewrite } from '../../toolkit/rtk.js';
import { localSpawn } from './localProcess.js';
import { resolveSpawnDirect, withoutDirectScope } from './directScope.js';
import { runnerTools } from './appTools.js';
import type { LocalDualContext, LocalDualOptions, LocalDualRuntime, MainBinding, MainMailboxOwners } from './localTypes.js';

export type { LocalDualContext, LocalDualOptions, LocalDualRuntime } from './localTypes.js';
const machine = 'local';
const conflict = () => fault('CONFLICT', '会话、账号、原生编号或工作目录已变更');
const unavailable = () => fault('ACCOUNT_UNAVAILABLE', '指定账号不可用');

function localAdapter(adapter: EngineAdapter, o: LocalDualOptions, type: 'claude' | 'codex',
    locate: () => string | undefined, versionOf?: (command: string) => Promise<string | undefined | null>): EngineAdapter {
  const sdk = ADAPTER_DECLARATIONS[type].host.spawn === 'sdk';
  return { ...adapter, async createDriver(ctx) {
    const command = locate();
    if (!command) throw fault('ENGINE_UNAVAILABLE', '找不到本机引擎');
    const version = versionOf ? await versionOf(command) : undefined;
    const driver = await adapter.createDriver({ ...ctx, cli: { command, ...(version && { version }) } });
    if (o.models) driver.models = (a, opts) => o.models!(type, a.accountId, opts?.fresh);
    if (sdk) {
      const normal = driver.models.bind(driver);
      driver.models = (account, opts) => {
        const scoped = delegateLaunch.getStore();
        return scoped?.models && scoped.accountId === account.accountId ? scoped.models() : normal(account, opts);
      };
    }
    return driver;
  } };
}

type Owner = { context: LocalDualContext; session: Session; unregister(): void; reported?: string };

// 仅在宿主已经开始准备环境时暂扣。停止、故障和缺安装仍走原启动/报错路径。
export function mailboxVmEnv(options: NonNullable<LocalDualOptions['mailboxVm']>): MailboxEnvPort {
  if ('vmIdOf' in options) {
    // 生命周期已有同步状态缓存；目录查询不探测宿主，也不取得启动租约。
    type Lifecycle = NonNullable<ReturnType<typeof options.lifecycle>>;
    const watches = new Map<string, { source: Lifecycle; off(): void; preparing: boolean }>();
    const held = new Map<string, string>();
    let ready: ((id: string) => void) | undefined;
    let waiting: (() => void) | undefined;
    const busy = (state: ReturnType<Lifecycle['status']>['state']) => state === 'starting' || state === 'installing';
    const release = (vmId: string) => {
      // 回调会重新查询绑定；只唤醒曾等待这台机器的会话。
      for (const [id, key] of [...held]) {
        if (key !== vmId) continue;
        held.delete(id);
        ready?.(id);
      }
    };
    return {
      needsWait(id, openingOf) {
        const vmId = options.vmIdOf(id, openingOf);
        const source = vmId && options.lifecycle(vmId);
        if (held.get(id) !== vmId) held.delete(id);
        if (!vmId || !source || !ready) return false;
        let watch = watches.get(vmId);
        if (watch?.source !== source) {
          watch?.off();
          const off = source.onStatus(({ state }) => {
            const current = watches.get(vmId);
            if (!current || current !== watch || current.preparing === busy(state)) return;
            current.preparing = busy(state);
            if (current.preparing) waiting?.();
            else release(vmId);
          });
          watch = { source, off, preparing: busy(source.status().state) };
          watches.set(vmId, watch);
        }
        if (!watch.preparing) return false;
        held.set(id, vmId);
        return true;
      },
      onReady(notify, onWaiting) {
        ready = notify;
        waiting = onWaiting;
        const unsubscribe = options.onChange(() => {
          for (const [key, watch] of [...watches]) {
            if (options.lifecycle(key) === watch.source) continue;
            watches.delete(key);
            watch.off();
            release(key);
          }
        });
        return () => {
          ready = waiting = undefined;
          unsubscribe();
          for (const watch of watches.values()) watch.off();
          watches.clear();
          held.clear();
        };
      },
    };
  }
  const { host, usesVm } = options;
  let waiting = false;
  let probed = false;
  let probe: (() => void) | undefined;
  return {
    needsWait(id, openingOf) {
      if (!waiting && probed) return false;
      if (!usesVm(id, openingOf)) return false;
      if (!probed && probe) {
        probed = true;
        probe();
      }
      return waiting;
    },
    onReady(notify, onWaiting) {
      let observed = false;
      const update = ({ state }: Awaited<ReturnType<typeof host.status>>) => {
        const next = state === 'starting' || state === 'installing';
        if (waiting === next) return;
        waiting = next;
        if (waiting) onWaiting?.();
        else notify();
      };
      const off = host.onState(status => { observed = true; update(status); });
      // 探测可能晚于状态推送，不能用过期的 starting 覆盖 running。
      probe = () => { void host.status().then(status => { if (!observed) update(status); }, () => {}); };
      return () => { observed = true; probe = undefined; off(); };
    },
  };
}

function deliveryConfig(value: unknown): SessionConfig | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || !('model' in value) || typeof value.model !== 'string'
      || !('effort' in value) || typeof value.effort !== 'string') throw fault('INVALID_ARGUMENT', '待发消息配置不完整');
  return value as SessionConfig;
}

export function createLocalMailbox(store: RuntimeRegistry['store'], registry: () => RuntimeRegistry,
    env?: MailboxEnvPort, main?: MainMailboxOwners) {
  // 裸引擎没有主会话宿主。只有 DualApplication 的主会话需要等启动导入与恢复分流。
  const prepared = new WeakMap<EngineQueueItem, { session: Session; current(): boolean }>();
  function binding(id: string): MainBinding {
    const row = store.get(id);
    const first = store.opening(id);
    if (!row) {
      if (!first || first.machine !== machine) throw conflict();
      return first;
    }
    const { type: engine, accountId } = row.account;
    if (row.kind !== 'chat' || row.ephemeral || row.account.machine !== machine || !isMainEngineId(engine)) throw conflict();
    return { engine, machine, accountId, cwd: row.cwd, isNew: first?.isNew ?? false };
  }
  return new SessionMailbox({ store, env, startClosed: !!main,
    ...(main && {
      onQueueChange: id => main.host().onQueueChange(id),
      onQueueEmpty: id => main.host().onQueueEmpty(id),
      deliveryGuard: id => main.host().deliveryGuard?.(id),
      onDeliveryDeferred: (id, key, error, cause, current) => main.host().onDeliveryDeferred(id, key, error, cause, current),
      onDeliveryUnknown: (id, key, error, current) => main.host().onDeliveryUnknown(id, key, error, current),
    }),
    delivery: {
      async prepare(id, item, opts) {
        if (!main) {
          const session = registry().peekLocal(id);
          if (!session) return { status: 'deferred', error: '会话未打开' };
          const result = await session.prepareDelivery(item, opts?.urgent);
          if (result.status === 'ready') prepared.set(item, { session, current: () => registry().isCurrent(session) });
          return result;
        }
        const host = main.host();
        const expected = binding(id);
        const epoch = store.bindingEpoch(id);
        let registered = store.get(id) ? epoch : undefined;
        const next = deliveryConfig(item.meta?.config);
        if (proxyPending()) await waitProxyReady({ signal: main.signal });
        const retiring = main.retiring(id);
        const old = main.owner(id);
        if (old?.closing) retiring.push(old.whenClosed());
        if (retiring.length) await Promise.all(retiring);
        main.signal.throwIfAborted();
        if (!store.inputState(id, item.messageId).item) return { status: 'busy' };
        if (epoch !== store.bindingEpoch(id) || !host.matches(id, expected)) throw conflict();
        if (old?.closing) {
          // 旧句柄退出会 detach 当前准备代次，下一次唤醒才能使用新端口。
          registry().mailbox.wakeHead(id);
          return { status: 'busy' };
        }
        const existing = main.owner(id);
        const owner = existing ?? host.create(id, expected, next);
        const runner = main.owner(id);
        if (!runner || runner !== owner) throw conflict();
        const current = () => !main.signal.aborted && !runner.closing && main.owner(id) === runner && runner.engine === expected.engine
          && runner.accountId === expected.accountId && runner.cwd === expected.cwd && host.matches(id, expected);
        try {
          if (!current()) throw conflict();
          const result = await runner.prepareMainDelivery(item, next, !!opts?.urgent, () => {
            // 首次登记会生成绑定代次。应用配置和启动进程前记住它，防止换号再换回。
            registered ??= store.bindingEpoch(id);
            if (!current() || registered !== store.bindingEpoch(id)) throw conflict();
            return !!store.inputState(id, item.messageId).item;
          }, () => opts?.bind?.(runner));
          if (result.status !== 'ready') return result;
          const session = registry().peekLocal(id);
          if (!session || !current() || registered !== store.bindingEpoch(id) || !store.matchesSession(session.record)) throw conflict();
          if (!store.inputState(id, item.messageId).item) {
            if (!existing && !session.busy && !store.pending(id, true, 1).length) runner.shutdown();
            return { status: 'busy' };
          }
          prepared.set(item, { session, current: () => current() && registry().isCurrent(session)
            && registered === store.bindingEpoch(id) });
          return result;
        } catch (error) {
          if (!existing && !registry().peekLocal(id)?.busy) runner.shutdown();
          throw error;
        }
      },
      async deliver(id, item, claim) {
        const target = prepared.get(item);
        prepared.delete(item);
        if (!target || target.session.sessionId !== id || !target.current()) return { status: 'deferred', error: '会话已变更' };
        return target.session.deliverReserved(item, claim);
      },
    },
  });
}

export function createCodeBuddyHost(o: Omit<CodeBuddyHostOptions, 'locate'>) {
  return projectCodeBuddy({ ...o, locate: locateCodeBuddy });
}

export function createLocalDualRuntime(o: LocalDualOptions, main?: MainMailboxOwners): LocalDualRuntime {
  if (o.piAdapter && o.piAdapter.type !== 'pi') throw fault('INVALID_ARGUMENT', 'Pi 适配器类型不符');
  const routing = o.routing;
  if (routing && (routing.machine !== machine || !routing.gate || !routing.bindings || !routing.route ||
      (o.gate && routing.gate !== o.gate))) {
    throw fault('INVALID_ARGUMENT', '账号门控与执行环境不一致');
  }
  const database = o.database ?? path.join(cosyeeHome(), 'engine-local-dual.sqlite');
  if (!path.isAbsolute(database)) throw fault('INVALID_ARGUMENT', '需要独立引擎数据库绝对路径');
  mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
  const tools = o.createAppTools({ gate: routing?.gate ?? o.gate, recall: o.toolResults?.recall });
  const piHomes = new Map<string, string>();
  const owners = new Map<string, Owner>();
  const pending = new Map<string, Promise<void>>();
  const claims = new Map<string, LocalDualContext>();
  const codexPools = new Set<CodexPool>();
  let codexIncompatible: string | null = null;
  /** 等会话进程退出后再换代的账号 */
  const stale = new Map<string, AccountRef>();
  let codexDirect = isBackendDirect('codex');
  let disposed: Promise<void> | undefined;
  let mailbox!: SessionMailbox;
  const registry: RuntimeRegistry = new RuntimeRegistry({ machine, database, gate: tools.gate, resources: tools.resources,
    createMailbox: store => mailbox = createLocalMailbox(store, () => registry, o.mailboxVm && mailboxVmEnv(o.mailboxVm), main),
    // 委派会话不登记宿主工具，只有回查可用；归属和启用清单已由运行时核对。
    callTool: (call, options) => withoutDirectScope(() =>
      o.toolResults && call.name === SEARCH_TOOL && registry.peekLocal(call.sessionId)?.record.kind === 'delegate'
        ? o.toolResults.recall(call, options) : tools.callTool(call, options)),
    toolResult: o.toolResults?.toolResult, api: tools.api, spawnFor: ref => localSpawn(o, id => owners.get(id)?.context, piOwner, ref.type),
    onProcessesIdle: account => {
      const ref = stale.get(accountKey(account));
      if (ref) renew(ref);
      o.onProcessesIdle?.(account);
    },
    sandbox: routing?.sandbox, forAccount: routing?.forAccount, forVm: routing?.forVm,
    route: routing ? routing.route : hostOnlyRouteResolver(), onEvent: o.onEvent, acquireSessionUse: o.acquireSessionUse, installed: o.installed, onProbe: o.onProbe,
    bindings: routing?.bindings ?? { namespaceOf: () => null, info: () => ({ mode: 'direct', state: 'ok' }), onChange: () => () => {} },
    async fetch() { throw fault('UNSUPPORTED', '本机宿主未开放任意网络请求'); },
  });
  // 引擎库打不开会重试，监听要等它打开后再加，不能越积越多。
  const stopProxyWatch = onProxyRuntimeChange(() => {
    const next = isBackendDirect('codex');
    if (next === codexDirect) return;
    codexDirect = next;
    for (const pool of codexPools) {
      pool.retire(['delegate', 'text']);
      if (!next) pool.retire(['probe'], { direct: true });
    }
  });
  function piOwner(id: string): { accountId: string; cwd: string } | undefined {
    const session = registry.peekLocal(id);
    if (!session) return;
    session.check();
    const { account, cwd, sessionId } = session.record;
    if (sessionId === id && account.machine === machine && account.type === 'pi') return { accountId: account.accountId, cwd };
  }
  const { store } = registry;
  const handoffs = store.attach((db, durable) => new HandoffStore(db, durable));
  const { accounts, codexAccounts } = o;
  const claude = createClaudeAdapter({ machine, accounts, guest: o.claudeGuest,
    watchAccounts: o.watchClaudeAccounts,
    ...claudeDirectories(), resolveApi: managedApi((id, dir) => accounts.resolveApi(id, dir)),
    async version() { throw fault('UNSUPPORTED', '本机引擎不提供沙箱安装'); },
    legacy: id => {
      const c = claims.get(id);
      if (c?.engine === 'claude') return { accountId: c.accountId, cwd: c.init.cwd, kind: 'chat' };
      return undefined;
    },
    placement: () => registry.placement,
    toolGate: sessionId => owners.get(sessionId)?.context.toolGate?.() ?? null,
    toolBatch: (sessionId, calls) => owners.get(sessionId)?.context.toolBatch?.(calls) ?? null,
    async rewriteCommand(sessionId, input) {
      // 托管的 rtk 装在宿主机，虚拟机里没有
      const init = routing?.sandbox ? undefined : owners.get(sessionId)?.context.init;
      const bin = init?.rtkBin?.();
      return bin ? rtkRewrite(bin, input, { cwd: init!.cwd }) : null;
    },
    async bindBridge({ claude, upstream }) {
      // 桥接服务在本机，会绕过账号的节点
      if (routing?.sandbox) throw fault('ACCOUNT_UNAVAILABLE', '桥接账号不能在虚拟机里使用');
      const dir = accounts.dirFor(claude.accountId);
      if (!dir) throw unavailable();
      claudeEnv(dir); // server's existing per-account Kiro / CodeBuddy hook updates the port.
      const api = accounts.resolveApi(claude.accountId, dir);
      if (!api || (api.codebuddy ? api.codebuddy.accountId !== upstream.accountId || upstream.type !== 'codebuddy'
        : !api.kiro || upstream.type !== 'kirocli' || upstream.accountId !== claude.accountId)) throw unavailable();
      return api.baseUrl;
    },
  });
  const refOf = (type: string, accountId: string): AccountRef => ({ machine, type, accountId });
  registry.register(localAdapter(claude, o, 'claude', () => resolveClaude()));
  registry.register(localAdapter(createCodexAdapter({ machine, guest: o.codexGuest,
    watchAccounts: o.watchCodexAccounts,
    directKey: () => resolveSpawnDirect('codex').direct,
    onPool: pool => { codexPools.add(pool); },
    onRateLimits: (id, raw, generation) => o.onCodexRateLimits?.(id, raw, generation),
    onProtocolIncompatible: (id, reason) => {
      if (disposed || registry.placement.resolve(refOf('codex', id)).mode !== 'host') return;
      if (codexIncompatible === reason) return;
      codexIncompatible = reason;
      o.onCodexProtocolChange?.(reason);
    },
    accounts: { list: () => codexAccounts.list({ probe: false }), accountFor: id => codexAccounts.accountFor(id) },
    async legacy(id) {
      const c = claims.get(id);
      if (c?.engine !== 'codex' || !c.nativeId) return null;
      return { engine: c.engine, accountId: c.accountId, nativeId: c.nativeId, cwd: c.init.cwd, kind: 'chat' };
    },
  }), o, 'codex', () => resolveCodexInfo()?.execPath, command => readCodexVersion(command, codexAccountEnv(null))));

  if (o.piAdapter) registry.register(o.piAdapter);
  // 四家各自定位 CLI，不能经过只区分 Claude 与 Codex 的 localAdapter。
  const agyProcReady = o.agy?.onProcReady;
  const agy = o.agy && createAgyHost({ locate: locateAgy, ...o.agy, machine, placement: () => registry.placement,
    onProcReady: agyProcReady && ((id, pid) => {
      if (!disposed && registry.placement.resolve(refOf('agy', id)).mode === 'host') agyProcReady(id, pid);
    }),
  });
  if (agy) {
    agy.legacy = async id => {
      const c = claims.get(id);
      if (c?.engine !== 'agy' || !c.nativeId) return null;
      return { engine: 'agy', accountId: c.accountId, cwd: c.init.cwd, nativeId: c.nativeId, kind: 'chat' };
    };
  }
  const agyAdapter = agy && createAgyAdapter(agy);
  if (agyAdapter) registry.register(agyAdapter);
  const sites = new Map<string, EngineAdapter>();
  for (const adapter of [o.piAdapter, agyAdapter]) if (adapter) sites.set(adapter.type, adapter);
  if (o.codebuddy) registry.register(createCodeBuddyAdapter(createCodeBuddyHost({ ...o.codebuddy, machine })));
  if (o.dsh) registry.register(createDshAdapter(createDshHost({ locate: locateDsh, ...o.dsh, machine })));
  const kiroAdapter = o.kirocli && createKiroCliAdapter({ machine, ...createKiroHost({ ...o.kirocli, vm: !!routing?.sandbox }) });
  if (kiroAdapter) registry.register(kiroAdapter);

  // 主会话由会话层管，这里只算委派、一次性、压缩等其余会话。
  const workers = (type: string, accountId?: string) => disposed ? []
    : registry.liveSessions(type, accountId).filter(s => !owners.has(s.sessionId));
  const residents = (type: string, accountId?: string) =>
    hostPolicy(type).cancel === 'pool' ? [...codexPools].reduce((n, pool) => n + pool.residents(accountId), 0) : 0;
  /** 没有会话进程时独占账号一次：等短操作结束、释放驱动和常驻进程，之后按新凭据重建。 */
  function renew(ref: AccountRef, force = false) {
    const key = accountKey(ref);
    if (disposed) { stale.delete(key); return; }
    const sessions = registry.gate.holders(ref).filter(h => h.sessionId !== undefined);
    if (sessions.length && (!force || sessions.some(h => owners.has(h.sessionId!)))) { stale.set(key, ref); return; }
    stale.delete(key);
    // 换代失败不影响调用方，下次使用时按原因报错
    void registry.gate.exclusive(ref, '账号换代', async () => {}).catch(() => {});
  }
  function reset(type: string, accountId: string) {
    if (hostPolicy(type).cancel === 'pool') for (const pool of codexPools) pool.retire(undefined, { accountId });
    renew(refOf(type, accountId));
  }
  function retire(type: string) {
    if (disposed) return;
    if (hostPolicy(type).cancel === 'pool') for (const pool of codexPools) pool.retire();
    for (const ref of registry.placement.accounts(type)) renew(ref);
  }
  async function inspectCodex<T>(accountId: string, op: 'account' | 'rateLimits', signal?: AbortSignal): Promise<T> {
    if (disposed) throw fault('ENGINE_UNAVAILABLE', '本机引擎已关闭');
    const ref = refOf('codex', accountId);
    return withAccount(registry.gate, ref, '查询 Codex 账号', async () => {
      try {
        return await registry.placement.withDriver(ref, { startVm: false, signal }, async site => {
          if (!site.driver.inspect) throw fault('UNSUPPORTED', '驱动不支持账号探测');
          return await site.driver.inspect(site.account, op, signal) as T;
        });
      } catch (err) {
        if (err instanceof EngineFault && (err.code === 'vm_not_running' || err.code === 'EGRESS_BLOCKED')) return null as T;
        throw err;
      }
    }, signal);
  }

  function serial<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (disposed) return Promise.reject(fault('ENGINE_UNAVAILABLE', '本机引擎已关闭'));
    const result = (pending.get(id) ?? Promise.resolve()).then(run);
    const end = () => { if (pending.get(id) === tail) pending.delete(id); };
    const tail = result.then(end, end);
    pending.set(id, tail);
    return result;
  }
  registry.watch(change => {
    if (change.kind === 'accounts' && storageFor(change.type)?.kind === 'file' && change.machine === machine) piHomes.clear();
  });
  function nativeId(id: string) {
    const row = store.get(id);
    if (!row?.native || row.account.machine !== machine || row.kind !== 'chat') return;
    const storage = storageFor(row.account.type);
    if (!storage || row.native.kind !== storage.kind) return;
    if ('transcript' in storage && !storage.transcript(row.native.id, row.cwd, baseClaudeHome)) return;
    if ('published' in storage && !storage.published(piHomes.get(row.account.accountId), row.native.id)) return;
    return row.native.id;
  }
  function report(owner: Owner) {
    const id = owner.session.record.native?.id;
    if (!id || owner.reported === id || nativeId(owner.session.sessionId) !== id) return;
    owner.context.onNativeId(id);
    owner.reported = id;
  }
  registry.watch(change => {
    if (change.kind !== 'session') return;
    const owner = owners.get(change.info.sessionId);
    if (owner) report(owner);
  });
  async function directory(engine: string, id: string) {
    if (!isSafeId(id)) throw unavailable();
    const source = isMainEngineId(engine) && ADAPTER_DECLARATIONS[engine].directory;
    if (source === 'bound') {
      const dir = accounts.dirFor(id);
      if (dir === undefined) throw unavailable();
      return dir;
    }
    if (source === 'site') {
      const adapter = isAcpEngine(engine) ? (await registry.get(engine)).adapter : sites.get(engine);
      if (!adapter) throw unavailable();
      const inVm = registry.placement.resolve(refOf(engine, id)).mode === 'vm';
      const site = await adapter.site(id, inVm ? 'sandbox' : 'host');
      if (inVm && site.guestAccount && 'engine' in site.guestAccount) {
        if (site.isolatedRoot !== undefined) throw unavailable();
        const { guestSessionRoot } = await import('../../accounts/guestSessions.js');
        return guestSessionRoot(site.guestAccount);
      }
      if (inVm && site.isolatedRoot !== undefined) {
        if (!isIsolatedDir(site.isolatedRoot, engine)) throw unavailable();
        return site.isolatedRoot;
      }
      const home = inVm ? site.mounts?.find(m => m.guest === site.home)?.host : site.home;
      if (!home || !path.isAbsolute(home)) throw unavailable();
      return home;
    }
    const entry = codexAccounts.accountFor(id);
    if (source !== 'directory' || !entry?.dir || entry.id !== id) throw unavailable();
    return entry.dir;
  }
  async function recordFile(row: RecordData) {
    const { type, accountId } = row.account;
    const storage = storageFor(type);
    if (storage && 'transcript' in storage) return storage.transcript(row.native?.id ?? row.sessionId, row.cwd, baseClaudeHome) ?? null;
    const dir = await directory(type, accountId);
    return dir ? nativeFile(row, dir) : undefined;
  }
  // 非阻塞补记：不创建回合、不重发。每个未决会话只读一次原生尾部，异步返回后复核绑定。
  async function recoverOutputEvidence(active: () => boolean) {
    const groups = new Map<string, string[][]>();
    for (const { sessionId, ids } of store.receipts.lifecycle.unobserved()) {
      const attempts = groups.get(sessionId) ?? [];
      attempts.push(ids);
      groups.set(sessionId, attempts);
    }
    for (const [id, attempts] of groups) {
      if (!active()) return;
      try {
        const row = store.get(id);
        if (!row || row.kind !== 'chat' || row.account.machine !== machine) continue;
        const epoch = store.bindingEpoch(id);
        const file = await recordFile(row);
        if (!file || !active()) continue;
        const observed = await nativeOutputEvidence(file, row.account.type, attempts);
        if (!observed.length || !active() || epoch !== store.bindingEpoch(id) || !store.matchesSession(row)) continue;
        store.receipts.lifecycle.observe(id, observed);
      } catch (error) {
        if (active()) console.warn('[delivery] 无法核实原生输出，保留待确认', id, error);
      }
    }
  }
  async function evidence(id: string, ids: readonly string[]) {
    try {
      const row = store.get(id);
      if (!row || row.kind !== 'chat' || row.account.machine !== machine) return 'unknown';
      const file = await recordFile(row);
      if (file === null) return store.firstTurn(id) ? 'absent' : 'unknown';
      return await nativeEvidence(file, row.account.type, ids);
    } catch { return 'unknown'; }
  }
  /** 首条消息发出时崩溃，原生编号和原生文件可能只留下一个。按文件是否存在对齐，否则续接和新建都会被引擎拒绝。 */
  async function align(c: LocalDualContext, row: RecordData | undefined) {
    if (!row || row.kind !== 'chat' || row.ephemeral || !store.firstTurn(row.sessionId)) return row;
    const storage = storageFor(row.account.type);
    const file = await recordFile(row).catch(() => undefined);
    const native = file === null ? undefined
      : file && storage && 'transcript' in storage ? { kind: storage.kind, id: row.native?.id ?? row.sessionId } : row.native;
    // 调用方也是按文件是否存在给的编号，要拿对齐后的结果核对。
    checkRecord(native ? c : { ...c, nativeId: undefined }, { ...row, native });
    if (!native) c.nativeId = undefined;
    if (native?.id === row.native?.id) return row;
    if (!store.save({ ...row, native }, row, 'nativeStart')) throw conflict();
    return store.get(row.sessionId);
  }
  function checkRecord(c: LocalDualContext, row: RecordData | undefined) {
    const { engine, init, accountId } = c;
    const { storage } = ADAPTER_DECLARATIONS[engine];
    if (row && (row.sessionId !== init.sessionId || row.kind !== 'chat' || row.ephemeral || row.cwd !== init.cwd ||
      row.account.machine !== machine || row.account.type !== engine || row.account.accountId !== accountId ||
      (c.nativeId !== undefined && ('name' in storage ? storage.name(init.sessionId, c.nativeId, cosyeeHome) : c.nativeId) !== row.native?.id) ||
      (row.native && (row.native.kind !== storage.kind || (storage.kind === 'file' && !storage.valid(row.native.id)))))) throw conflict();
  }
  async function check(c: LocalDualContext, row?: RecordData) {
    const { engine, init, accountId } = c;
    const { storage, directory: source } = ADAPTER_DECLARATIONS[engine];
    if (source === 'site' && !init.account) throw unavailable();
    const dir = await directory(engine, accountId);
    if (init.account && (init.account.id !== accountId || init.account.dir !== dir)) throw conflict();
    checkRecord(c, row);
    if ('published' in storage && dir) {
      if (row?.native && !storage.published(dir, row.native.id)) throw fault('SESSION_NOT_FOUND', 'Pi 原生会话不可用');
      piHomes.set(accountId, dir);
    }
    if (source === 'bound') {
      const bound = accounts.sessionAccountState(init.sessionId);
      if (bound.missing || bound.id !== accountId) throw unavailable();
    }
  }
  async function acquire(c: LocalDualContext): Promise<EngineSession> {
    const { engine, accountId, init } = c;
    const { sessionId: id, cwd, config } = init;
    const runner = c.registeredRunner;
    const host = o.executionHost;
    // 独立 runtime 也可直接 open；只有注入身份宿主后才强制要求管理器登记。
    const registered = () => !!runner && !!main && !main.signal.aborted && main.owner(id) === runner
      && runner.sessionId === id && runner.engine === engine && runner.accountId === accountId && runner.cwd === cwd
      && runner.alive && !runner.closing;
    const identity = host === undefined
      ? { kind: 'ordinary' as const, current: () => true }
      : runner && registered() ? host.resolve(runner, accountId, cwd) : undefined;
    // 固定首次解析的实例；运行中替换 registry 或总装撤下通道都必须失效。
    const registryAtOpen = identity?.kind === 'owner' ? identity.registry : undefined;
    const execution = runnerTools(identity, () => (host === undefined || registered())
      && (identity?.kind !== 'owner' || (identity.registry === registryAtOpen && !!registryAtOpen
        && o.ownsHubRegistry?.(registryAtOpen) === true))
      && (identity?.kind !== 'ordinary' || o.isHubProtected === undefined || o.isHubProtected(id) === false));
    if (execution.owner && engine !== 'claude') throw fault('UNSUPPORTED', '管家主会话需要 Claude');
    const effort = isAcpEngine(engine) && config.effort === 'default' ? undefined : config.effort;
    const before = owners.has(id) ? store.get(id) : await align(c, store.get(id));
    const { storage } = ADAPTER_DECLARATIONS[engine];
    const requested = 'name' in storage ? storage.name(id, c.nativeId, cosyeeHome) : c.nativeId;
    if (!isSafeId(id) || !path.isAbsolute(cwd) || (requested !== undefined && (storage.kind === 'file' ? !storage.valid(requested) : !/^[\w-]{1,128}$/.test(requested))) ||
        ('transcript' in storage && !storage.valid(requested ?? id))) throw fault('INVALID_ARGUMENT', '会话编号或目录不合法');
    await check(c, before);
    const prior = owners.get(id);
    if (prior && prior.context.init !== init) throw conflict();
    const local = await registry.get(engine);
    const account = await local.account({ type: engine, machine, accountId });
    return withAccount(registry.gate, account, '本机会话登记', async () => {
      if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw fault('INVALID_ARGUMENT', '工作目录不可用');
      if (prior) { await check(c, prior.session.record); prior.session.check(); return prior.session; }
      if (o.models && config.model) {
        const model = (await o.models(engine, accountId)).find(m => m.id === config.model);
        if (!model) throw fault('MODEL_UNAVAILABLE', '指定模型不可用');
        if (effort && !model.efforts.includes(effort)) throw fault('UNSUPPORTED', '思考强度不可用');
      }
      if (before?.native && nativeId(id) !== before.native.id) throw fault('SESSION_NOT_FOUND', '原生记录尚未落盘或已丢失');
      const legacy = requested ?? ('legacy' in storage ? storage.legacy(id, init.isNew)
        : 'transcript' in storage && (!init.isNew || storage.transcript(id, cwd, baseClaudeHome)) ? id : undefined);
      let adopted;
      // 三家以前只作子代理，没有可认领的旧主会话。
      if (!before && legacy && isAcpEngine(engine)) throw fault('SESSION_NOT_FOUND', '找不到这个会话的运行记录，请新建会话');
      if (!before && legacy) {
        const key = 'transcript' in storage ? legacy : id;
        if (claims.has(key)) throw conflict();
        claims.set(key, c);
        try {
          adopted = await local.adapter.adopt?.(key);
          if (!adopted && 'importLegacy' in storage) {
            // 旧绑定保留原路径；只有本机注册表和驱动使用账号内的文件名。
            if (init.account?.id !== accountId || !init.account.dir || init.account.dir !== piHomes.get(accountId)) throw conflict();
            const native = await storage.importLegacy(importPiFile, cosyeeHome(), init.account.dir, legacy, cwd, accountId, id, c.nativeId);
            adopted = { native, accountId, cwd, kind: 'chat' };
          }
        } finally { claims.delete(key); }
        if (!adopted || (storage.kind === 'file' && adopted.native.kind !== storage.kind) || adopted.native.id !== legacy || adopted.accountId !== accountId || adopted.cwd !== cwd ||
            adopted.kind !== 'chat') throw fault('SESSION_NOT_FOUND', '无法认领已有会话');
      } else if (!before && !init.isNew) throw fault('SESSION_NOT_FOUND', '缺少已有会话的原生编号');
      await check(c, before);
      if (!isDeepStrictEqual(store.get(id), before)) throw conflict();
      if ('published' in storage && adopted && !storage.published(piHomes.get(accountId), adopted.native.id)) {
        throw fault('SESSION_NOT_FOUND', 'Pi 原生会话尚未落盘');
      }
      // 保持 registration 对象身份，inspect/refreshPermissions 仍按同一对象复核。
      Object.assign(c, { hub: execution.hub, hubRoleTools: undefined });
      const unregister = tools.register(c, execution);
      try {
        c.bindRecordAllowed?.(() => tools.recordAllowed(c));
        const session = before ? registry.localSession(id) : registry.add(local, {
          sessionId: id, cwd, kind: 'chat', account, model: config.model ?? adopted?.model ?? '', effort: effort ?? undefined,
        }, adopted && { native: adopted.native, title: adopted.title, createdAt: adopted.createdAt ?? Date.now() });
        if (!session) throw conflict();
        checkRecord(c, session.record);
        if (execution.owner) {
          session.bindHub(runner!, execution.owner, () => owners.get(id)?.session === session);
          c = { ...c, init: { ...init, pluginDir: undefined } };
        }
        const owner = { session, context: c, unregister, reported: storage.kind === 'file' ? legacy : requested };
        report(owner);
        owners.set(id, owner);
        return session;
      } catch (error) { unregister(); throw error; }
    });
  }
  async function release(id: string, expected?: EngineSession) {
    const owner = owners.get(id);
    if (!owner || (expected && owner.session !== expected)) return;
    const { session } = owner;
    if (session.live || session.busy || session.current.status !== 'exited') await session.close();
    if (session.live || registry.gate.holders(session.record.account).some(h => h.sessionId === id)) throw conflict();
    report(owner);
    owner.unregister();
    owners.delete(id);
    if (registry.isCurrent(session)) registry.forget(session);
  }
  async function switchAccount(...[id, from, to, restore]: Parameters<LocalDualRuntime['switchAccount']>) {
    const row = store.get(id);
    if (!row || row.kind !== 'chat' || row.account.machine !== machine || row.account.accountId !== from ||
        owners.has(id) || registry.peekLocal(id) || store.receipts.hasPending(id)) throw conflict();
    const local = await registry.get(row.account.type);
    await directory(local.type, to);
    const account = await local.account({ ...row.account, accountId: to });
    if (from === to) return;
    await migrateWithGate(registry.gate, row.account, account, async () => {
      if (row.native && !local.adapter.migrate) throw fault('UNSUPPORTED', '不能迁移此会话');
      const native = row.native && await local.adapter.migrate!({ native: row.native, from, to, cwd: row.cwd });
      store.transaction(() => {
        if (!isDeepStrictEqual(row, store.get(id)) || registry.peekLocal(id) ||
            store.receipts.hasPending(id) || !store.save({ ...row, account, native }, row, 'switch')) throw conflict();
        // 目标账号上可能已写入新模型，和账号一起退回，不留半套设置。
        if (restore) store.save({ ...row, account, native, model: restore.model, effort: restore.effort });
      });
    });
  }
  return { registry, store, handoffs, mailbox, nativeId, evidence, recoverOutputEvidence,
    vmLogin: loginSandbox(machine, routing?.forVm ? undefined : routing?.sandbox, new AccountSites({ machine, accounts, ...fileAccountSites() }),
      async type => (await registry.get(type)).adapter, routing?.forAccount),
    open: c => withoutDirectScope(() => serial(c.init.sessionId, () => acquire(c))),
    release: (id, expected) => serial(id, () => release(id, expected)),
    switchAccount: (id, from, to, restore) => serial(id, async () => {
      await switchAccount(id, from, to, restore);
      if (from !== to) {
        mailbox.detach(id);
        mailbox.wakeHead(id);
      }
    }),
    running: (type, accountId) => workers(type, accountId).length + residents(type, accountId),
    busy: (type, accountId) => workers(type, accountId).filter(s => s.busy).length,
    pids(type, accountId) {
      if (disposed || registry.placement.resolve(refOf(type, accountId)).mode !== 'host') return [];
      return registry.liveSessions(type, accountId).map(s => s.processInfo()?.pid)
        .filter((pid): pid is number => typeof pid === 'number');
    },
    stop(type, accountId) {
      if (workers(type, accountId).some(s => s.busy)) return false;
      if (hostPolicy(type).cancel === 'pool') for (const pool of codexPools) pool.retire(undefined, { accountId });
      // 空闲的委派进程一起停掉；主会话还在时由调用方先拦下。
      renew(refOf(type, accountId), true);
      return true;
    },
    reset,
    retire,
    stopAll(type, force = false) {
      const live = workers(type);
      const running = live.filter(s => s.busy).length;
      if (running && !force) return { stopped: false, running };
      for (const s of live) void s.close().catch(() => {});
      retire(type); // 会话还在退出时先记下，退完再换代
      return { stopped: true, running };
    },
    codexAccount: (accountId, signal) => inspectCodex<CodexAccountInfo>(accountId, 'account', signal),
    codexRateLimits: (accountId, signal) => inspectCodex<unknown>(accountId, 'rateLimits', signal),
    codexProtocolIncompatible: () => codexIncompatible,
    clearCodexIncompatible() {
      const changed = codexIncompatible !== null;
      codexIncompatible = null;
      for (const pool of codexPools) pool.clearIncompatible();
      if (changed) o.onCodexProtocolChange?.(null);
    },
    dispose() {
      stopProxyWatch();
      stale.clear();
      return disposed ??= Promise.all([...pending.values()]).then(async () => {
        await Promise.all([...owners.keys()].map(id => release(id)));
        await drainCleanup(registry, CLOSE_WAIT_MS, async cancelled => {
          // 只让原委派驱动进入正常关闭流程。共享池其他租户、换代后的句柄都不能提前释放。
          const local = registry.peekLocal(cancelled.sessionId);
          if (local === cancelled && local.record.kind === 'delegate' && hostPolicy(local.record.account.type).cancel === 'pool') {
            await local.live?.close();
          }
        });
        await registry.dispose();
        codexPools.clear();
      });
    },
  };
}
