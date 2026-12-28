import { engineTools } from '@cosyee/shared';
import { storageFor } from '../adapters/declarations.js';
import type { MainEngine } from '../types.js';
import { cachePointFromEngineUsage } from './oneshotRunner.js';
import { EngineFault, fault, type EngineSession } from '../contract.js';
import { createLocalDualRuntime } from './assemble.js';
import { createAppTools, type AppToolContext } from './appTools.js';
import { setupFault } from '../runtime/ready.js';
import type { ForkIntent } from '../runtime/operations.js';
import type { LocalDualContext, LocalDualOptions, LocalDualRuntime, MainMailboxHost } from './localTypes.js';
import { readHasAnyTurn, readRecord } from '../runtime/store.js';
import { readOccupied } from '../../session/coordinator/handoffStore.js';
import { createV2MainEngine, type LocalMainEngine, type V2MainEngine, type V2MainOptions } from './mainEngine.js';
import { startInputs } from './appResources.js';

export type ApplicationContext = LocalDualContext & {
  engine: V2MainOptions['engine'];
  deny(): string[];
  onDelivery(messageId: string): void;
  onRewound?(): void;
  sendStop?: V2MainOptions['sendStop'];
  onSendFailed: NonNullable<V2MainOptions['onSendFailed']>;
  onContext?: V2MainOptions['onContext'];
  onConfigured?: V2MainOptions['onConfigured'];
  onCompression?: V2MainOptions['onCompression'];
  compactAllowed?: V2MainOptions['compactAllowed'];
  manualCompactError?: V2MainOptions['manualCompactError'];
};

/** One owner per startServer. The two account services are constructed after
 * Manager, so resolve them once, just before recovery or the first request. */
export class DualApplication {
  private runtime?: LocalDualRuntime;
  private disposed = false;
  private disposal?: Promise<void>;
  private readonly owners = new Map<string, LocalMainEngine>();
  // A replacement may itself close without ever opening the old session.
  // Keep every outstanding close visible until its own promise succeeds.
  private readonly retiring = new Map<string, Set<V2MainEngine>>();
  private readonly toolOwners = new WeakMap<MainEngine, AppToolContext>();
  private tools?: Pick<ReturnType<typeof createAppTools>, 'inspect' | 'refreshPermissions'>;

  constructor(
    private readonly options: () => Omit<LocalDualOptions, 'createAppTools'>,
    private readonly pluginDir?: () => string,
    /** 引擎库位置，供引擎服务还没打开时只读查询 */
    private readonly database?: string,
  ) {}

  private readonly unused = new Set<string>();
  private readonly shutdown = new AbortController();
  private host?: MainMailboxHost;

  /** Manager 构造后登记，不在此处打开引擎库或放行恢复。 */
  connectMailbox(host: MainMailboxHost) {
    if (this.host || this.disposed) throw fault('CONFLICT', '信箱宿主已登记或已关闭');
    this.host = host;
  }

  get local(): LocalDualRuntime {
    if (this.disposed) throw fault('ENGINE_UNAVAILABLE', '本机引擎服务已关闭');
    if (this.runtime) return this.runtime;
    let runtime: LocalDualRuntime;
    try {
      runtime = createLocalDualRuntime({ ...this.options(), createAppTools: options => {
        const tools = createAppTools(options);
        this.tools = tools;
        return tools;
      } }, {
        signal: this.shutdown.signal,
        host: () => {
          if (!this.host || this.disposed) throw fault('ENGINE_UNAVAILABLE', '信箱宿主尚未登记或已关闭');
          return this.host;
        },
        owner: id => this.owners.get(id),
        retiring: id => Array.from(this.retiring.get(id) ?? [], owner => owner.whenClosed()),
      });
    } catch (error) {
      this.tools = undefined;
      if (error instanceof EngineFault) throw error;
      throw setupFault('ENGINE_UNAVAILABLE', '引擎打不开，请检查数据目录里的引擎库后重试', 'engine', { type: '' }, error);
    }
    this.runtime = runtime;
    for (const cb of this.waiting.splice(0)) cb(runtime);
    return runtime;
  }

  /** 启动时先打开一次，打不开抛出原因 */
  open() { return this.local; }

  /** 已经打开的引擎服务；没打开或已关闭时为空，不会因查询而去打开 */
  get opened(): LocalDualRuntime | undefined { return this.disposed ? undefined : this.runtime; }

  private readonly waiting: ((runtime: LocalDualRuntime) => void)[] = [];

  /** 引擎首次可用时调用一次，已经可用就立即调用。启动时打不开，下次使用成功后仍会补上。 */
  whenReady(cb: (runtime: LocalDualRuntime) => void) {
    if (this.runtime) cb(this.runtime);
    else this.waiting.push(cb);
  }

  /** 复用当前宿主登记。查面板时不启动会话，替换中的实例不能看到上一代的回执。 */
  private toolContext(runner: MainEngine) {
    if (this.disposed || this.owners.get(runner.sessionId) !== runner || !runner.alive) return;
    return this.toolOwners.get(runner);
  }

  toolState(runner: MainEngine) {
    const context = this.toolContext(runner);
    if (context) return this.tools?.inspect(runner.sessionId, context);
  }

  refreshToolPermissions(runner: MainEngine) {
    const context = this.toolContext(runner);
    if (context) this.tools?.refreshPermissions(runner.sessionId, context);
  }

  activeSegment(id: string) {
    if (this.disposed || (!this.runtime && (!this.database || !readRecord(this.database, id)))) return null;
    return this.local.updates.segments.active(id);
  }

  segmentDirectory(id: string) {
    if (this.disposed || (!this.runtime && (!this.database || !readRecord(this.database, id)))) return [];
    return this.local.updates.segments.list([id]);
  }

  segmentUsageData(id: string) {
    const { store } = this.local;
    const { turns, runtime } = store.readSnapshot(() => store.segmentUsageData(id));
    return { turns, runtime: runtime.flatMap(({ turnId, usage }) => {
      const point = cachePointFromEngineUsage(usage);
      return point ? [{ turnId, point }] : [];
    }) };
  }

  mainUsage(id: string) {
    const { store } = this.local;
    const row = store.get(id);
    if (row?.kind !== 'chat' || row.ephemeral) return;
    const storage = storageFor(row.account.type);
    if (storage && 'transcript' in storage) return;
    function* points() {
      for (const usage of store.usages(id)) {
        const point = cachePointFromEngineUsage(usage);
        if (point) yield point;
      }
    }
    return { version: store.usageVersion(id), points: points() };
  }

  /** 只查已打开的库，不为此启动引擎服务 */
  record(id: string) { return this.disposed ? undefined : this.runtime?.store.get(id); }

  checkSegmentAnchor(id: string, action: 'rewind' | 'fork', messageId?: string) {
    if (!this.runtime && (!this.database || !readRecord(this.database, id))) return;
    return this.local.updates.checkAnchor(id, action, messageId);
  }

  private coldHandoffs?: Set<string>;

  /** 只在启动接管前使用，目录整批复用同一份来源清单。 */
  pendingHandoff(id: string) {
    if (this.disposed) throw fault('ENGINE_UNAVAILABLE', '本机引擎服务已关闭');
    try {
      this.coldHandoffs ??= this.runtime?.handoffs.occupied() ?? (this.database ? readOccupied(this.database) : new Set<string>());
      return this.coldHandoffs.has(id);
    } catch {
      throw fault('ENGINE_UNAVAILABLE', '暂时无法确认会话交接记录');
    }
  }

  /** 判定草稿是否还有任意回合，包括已结束回合。不启动引擎服务。 */
  hasAnyTurn(id: string): boolean {
    if (this.disposed) throw fault('ENGINE_UNAVAILABLE', '本机引擎服务已关闭');
    try {
      return this.runtime?.store.hasAnyTurn(id) ?? (this.database ? readHasAnyTurn(this.database, id) : false);
    } catch {
      throw fault('ENGINE_UNAVAILABLE', '暂时无法确认会话回合记录');
    }
  }

  /** 上次回合结束时保存的上下文用量，引擎对不上时不返回。不启动引擎服务 */
  savedContext(id: string, engine: string) {
    if (this.disposed) return;
    const row = this.runtime ? this.runtime.store.get(id) : this.database ? readRecord(this.database, id) : undefined;
    const context = row?.account.type === engine ? row.lastContext : undefined;
    if (typeof context?.usedTokens !== 'number') return;
    return { used: context.usedTokens, window: context.windowTokens ?? 0 };
  }

  hasOwner(id: string) { return this.owners.has(id) || this.retiring.has(id); }

  create(context: ApplicationContext): V2MainEngine {
    const { engine, accountId, onDelivery, onContext } = context;
    const init = this.pluginDir ? { ...context.init, pluginDir: this.pluginDir } : context.init;
    const id = init.sessionId;
    const local = this.local;
    const prior = this.owners.get(id);
    if (prior?.alive) throw fault('CONFLICT', '同一会话仍有运行中的实例');
    if (prior) local.mailbox.detach(id);
    if (prior && !prior.exited) {
      const pending = this.retiring.get(id) ?? new Set<V2MainEngine>();
      this.retiring.set(id, pending);
      pending.add(prior);
      void prior.whenClosed().then(() => {
        pending.delete(prior);
        if (!pending.size && this.retiring.get(id) === pending) this.retiring.delete(id);
      }, () => { /* Retain the failed owner for disposal. */ });
      prior.shutdown();
    }
    let session: EngineSession | undefined;
    const runner = createV2MainEngine({
      init, engine, accountId, onContext, onConfigured: context.onConfigured,
      onDelivery,
      sendStop: context.sendStop, onSendFailed: context.onSendFailed,
      onCompression: context.onCompression,
      onRewound: context.onRewound,
      compactAllowed: context.compactAllowed,
      manualCompactError: context.manualCompactError,
      inputs: () => startInputs({ engine, init, deny: context.deny }),
      nativeId: sessionId => local.nativeId(sessionId),
      open: async () => {
        const pending = this.retiring.get(id);
        if (pending) await Promise.all([...pending].map(owner => owner.whenClosed()));
        if (this.disposed || this.owners.get(id) !== runner) throw fault('SESSION_CLOSED', '会话已被替换');
        this.dropUnused(id);
        const registration = {
          ...context,
          init,
          intent: runner.intent,
          compactChoice: runner.compactChoice,
          compactContext: runner.compactContext, toolGate: runner.toolGate, toolBatch: runner.toolBatch,
          requestCompaction: runner.requestCompaction,
          config: () => runner.config,
          onPromptMode: (mode: string | undefined) => { runner.promptPermissionMode = mode; },
        };
        const opened = await local.open(registration);
        if (engineTools(engine).route === 'sdk') this.toolOwners.set(runner, registration);
        session = opened;
        return opened;
      },
      release: async () => {
        this.toolOwners.delete(runner);
        if (session) await local.release(id, session);
      },
    });
    this.owners.set(id, runner);
    if (prior) local.mailbox.wakeHead(id);
    // A failed close must remain visible to switch/dispose callers. Observe the
    // promise even when the idle timer initiates shutdown without a waiter.
    void runner.whenClosed().then(() => {
      if (this.owners.get(id) === runner) this.owners.delete(id);
    }, () => console.warn('[engine-v2] 会话未完成关闭，保留账号占用'));
    return runner;
  }

  /** 某个来源还没建完的分支。只查已打开的库，恢复流程启动时已经打开 */
  pendingForks(from: string) {
    return this.runtime?.store.intents<ForkIntent>('fork').filter(({ data }) => data.from === from) ?? [];
  }

  forkId(from: string, nativeId: string) {
    const id = this.pendingForks(from).find(({ data }) => data.nativeId === nativeId)?.session;
    if (!id || this.local.nativeId(id) !== nativeId) throw fault('CONFLICT', '分支会话与原生线程不匹配');
    // 新登记的句柄没人持有。留着会让还没打开过的分支不能换号。
    const { registry } = this.local;
    const session = registry.peekLocal(id);
    if (session && !this.hasOwner(id)) registry.forget(session);
    return id;
  }

  /** 分支没建成，撤掉子会话登记。引擎里的原生线程保留 */
  dropFork(id: string) {
    const { registry, mailbox } = this.local;
    const session = registry.peekLocal(id);
    mailbox.forget(id);
    if (session) registry.forget(session);
  }

  /** 会话退回草稿：旧实例退出后删掉这次留下的运行时记录，否则换账号再发会对不上 */
  discard(id: string) {
    this.unused.add(id);
    const closed = this.owners.get(id)?.whenClosed();
    const retiring = this.retiring.get(id);
    const ready = retiring ? Promise.all([closed, ...Array.from(retiring, owner => owner.whenClosed())]) : closed ?? Promise.resolve();
    void ready.then(() => this.dropUnused(id)).catch(() => console.warn('[engine-v2] 草稿记录未清理', id));
  }

  private dropUnused(id: string) {
    if (!this.unused.delete(id) || this.disposed || !this.runtime) return;
    const { registry, store, mailbox } = this.runtime;
    // 等旧实例关闭后，在删除事务里复核，不能把已结束回合当成空草稿。
    const session = store.transaction(() => {
      if (!store.get(id) || store.hasAnyTurn(id) || mailbox.hasOutstanding(id)) return;
      const handle = registry.peekLocal(id);
      mailbox.forget(id);
      return handle;
    });
    if (session) registry.forget(session);
  }

  async switchAccount(...[id, from, to, restore]: Parameters<LocalDualRuntime['switchAccount']>) {
    if (from === to || !this.local.store.get(id)) return;
    if (this.hasOwner(id)) throw fault('CONFLICT', '会话尚未退出，暂时无法换号');
    if (this.local.mailbox.hasBlockedDelivery(id)) throw fault('CONFLICT', '有消息还没确认是否送达，暂时无法换号');
    await this.local.switchAccount(id, from, to, restore);
  }

  /** 停止新投递，保留存储供在途回执和换号回滚收尾。 */
  stopDelivery(): void {
    this.shutdown.abort();
    this.runtime?.mailbox.dispose();
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.stopDelivery();
    return this.disposal ??= this.closeOwners();
  }

  private async closeOwners() {
    if (!this.runtime) return;
    const runners = [...new Set([...this.owners.values(), ...[...this.retiring.values()].flatMap(set => [...set])])];
    const closed = await Promise.allSettled(runners.map(async runner => {
      runner.shutdown();
      await runner.whenClosed();
    }));
    const failures = closed.flatMap(item => item.status === 'rejected' ? [item.reason] : []);
    try { await this.runtime.dispose(); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, '本机引擎未完成关闭');
  }
}
