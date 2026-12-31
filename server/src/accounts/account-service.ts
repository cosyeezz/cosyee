import { ACCOUNT_FAMILIES } from '@cosyee/shared';
import { claude, cleanupRequirement } from './sources/claude.js';
import { accountSource, canHideLocal, ledgerName } from './sources/index.js';
import path from 'node:path';
import type {
  AccountDelta, AccountDeltaMessage, AccountFamily, AccountFamilyStates, AccountKey, AccountMutationResult,
  AccountPlace, AccountSnapshot, AccountUsage, KiroBalance, SubagentAccountOption, UsageInfo,
} from '@cosyee/shared';
import type { AccountSnapshots } from '../accountSnapshotRoute.js';
import {
  accountsRoot, agyAccountsRoot, baseClaudeHome, codebuddyAccountsRoot, codexAccountsRoot, dshAccountsRoot, piAccountsRoot,
  normalizeDir, pathKey,
} from '../paths.js';
import { isolatedBinding, quotaBinding } from './quota-binding.js';
import { AccountCollector, type AccountCollectorDeps, type ClaudeQuotaRunner, type QuotaRunner } from './account-collector.js';
import { accountUseCount, acquireAccountUse, assertAccountAvailable, createAccountPurge, type PurgeProtection } from './account-purge.js';
import { localCredFile } from './codebuddy-env.js';
import { ownsVmDirectory, vmAccountRoot } from './isolated.js';
import { kindOfRecord } from './record-kind.js';
import { fullSample } from './account-observation.js';
import { AccountSnapshotIndex } from './account-snapshot.js';
import type { KiroRuntime } from './subagent-accounts.js';
import type { AccountCommit, AccountDatabase, AccountRecord } from './database.js';

interface RefreshSource {
  walletVisible?(row: AccountRecord, dir: string): boolean;
  bindQuotaRunner?(run: QuotaRunner): void;
  observeLocalLogin?(id: string, generation: number, signal: AbortSignal): Promise<void>;
  supportsSnapshotRefresh(id: string): boolean;
  refreshSnapshot(id: string, generation: number, signal: AbortSignal, manual?: boolean): Promise<boolean>;
  isLoggingIn(id: string): boolean;
}

interface AccountServiceDeps {
  db: AccountDatabase;
  /** 只查宿主内存中的库引用；状态订阅失败时宿主会清掉它。 */
  isOpen?(): boolean;
  onUnavailable?(): void;
  onGenerationChange?(key: AccountKey, identityChanged: boolean, kiro: boolean): void;
  scheduler: AccountCollectorDeps['scheduler'];
  broadcast(message: AccountDeltaMessage): void;
  onPublished?(): void;
  /** 仅在 Claude 账号增删、登录态或启停变化时触发；额度采样等高频观测不触发。 */
  onClaudeAccountsChanged?(): void;
  running(key: AccountKey): number;
  occupied(key: AccountKey): boolean;
  families(): AccountFamilyStates;
  kiroRuntime?(id: string, generation: number): KiroRuntime;
  sources: Record<Exclude<AccountFamily, 'claude'>, RefreshSource> & {
    claude: {
      bindQuotaRunner?(run: ClaudeQuotaRunner, available: () => boolean): void;
      currentUsageGeneration(id: string): number | undefined;
      isLoggingIn(id: string): boolean;
      observeStatus(id: string, generation: number, signal: AbortSignal): Promise<boolean>;
    };
  };
  /** 不能从本机替这个 Claude / Kiro 账号查额度时为 true；没给就不限制 */
  hostBlocked?(id: string): boolean;
  usage(id: string, dir: string | null, signal: AbortSignal, manual?: boolean): Promise<UsageInfo | null>;
  balance(id: string, dir: string, signal: AbortSignal, manual?: boolean): Promise<KiroBalance | null>;
  record(id: string, sample: Sample, at: number): void;
  cleanupKiro(id: string, dir: string, recheck: () => void): Promise<'clean' | 'retry'>;
}

type KiroTarget = { id: string; generation: number };
interface ProjectionBatch {
  families: Set<AccountFamily>;
  kiro: Map<string, KiroTarget> | 'all';
}

const HISTORY_LIMIT = 128;
const roots = {
  claude: accountsRoot, agy: agyAccountsRoot, codex: codexAccountsRoot,
  codebuddy: codebuddyAccountsRoot, dsh: dshAccountsRoot, pi: piAccountsRoot,
};
const token = ({ family, id }: AccountKey) => `${family}:${id}`;
type Target = Pick<AccountRecord, 'family' | 'id' | 'generation' | 'disabled' | 'removedAt' | 'identityHash' | 'directoryPlace'> & {
  checking?: Promise<object | undefined>;
  verified?: object;
  sampledAt?: number | null;
  binding?: string;
  origin?: Pick<AccountRecord, 'family' | 'id' | 'dir' | 'api' | 'place' | 'vmId' | 'directoryPlace' | 'guest'>;
  kiro: boolean; hidden: boolean; observing?: AbortSignal; localChanged?: boolean;
};
type Sample = { kind: 'claude'; info: UsageInfo } | { kind: 'kiro'; info: KiroBalance };

// 仅追踪影响 Claude 委派可用性的字段，排除额度采样、探针和改名等高频或无关变更。
function claudeAvailabilitySig(row: AccountRecord): string | null {
  if (row.removedAt !== null) return null;
  const login = row.observation?.login.status ?? '';
  const api = row.api?.kind ?? '';
  const hidden = row.hiddenIdentity ? '1' : '0';
  return `${row.generation}|${row.disabled ? '1' : '0'}|${login}|${api}|${hidden}`;
}

/** HTTP 读只走内存；数据库通知同步生成唯一的回执与广播，采集不依赖旧列表通知。 */
export class AccountService implements AccountSnapshots {
  private index?: AccountSnapshotIndex;
  private version = 0;
  private readonly history: AccountDelta[] = [];
  private readonly targets = new Map<string, Target>();
  private readonly claudeSigs = new Map<string, string>();
  private readonly collector: AccountCollector;
  private readonly unsubscribe: () => void;
  private retry?: NodeJS.Timeout;
  private started = false;
  private stopped = false;
  private projection?: ProjectionBatch;
  private projecting = false;
  private readonly seeds = new Map<string, Target>();
  private readonly seeding = new Map<string, { controller: AbortController; result: Promise<void> }>();
  private readonly receipts = new WeakMap<Promise<boolean>, Promise<boolean>>();
  private seedTask?: NodeJS.Immediate;
  private readonly removedNames = new Map<string, string>();
  private readonly placeListeners = new Set<(keys: readonly AccountKey[]) => void>();
  readonly purge: AccountSnapshots['purge'];

  constructor(private readonly deps: AccountServiceDeps) {
    this.collector = new AccountCollector({
      scheduler: deps.scheduler,
      get: key => this.available() ? this.targets.get(token(key)) : undefined,
      // 注册、暂停恢复、换代只查能力，不在提交栈中检查文件或 CLI。
      supportsRefresh: ({ family }) => {
        const source = deps.sources[family];
        return !!accountSource(family).parseQuota || 'observeStatus' in source || !!source.observeLocalLogin;
      },
      refresh: (key, generation, signal, manual) => this.collect(key, generation, signal, manual),
    });
    const purge = createAccountPurge(deps.db, {
      inspect: row => this.protection(row),
      cleanupExternal: async (row, recheck) => {
        if (kindOfRecord(row) !== 'kiro' || !row.dir) return 'retry';
        recheck();
        return deps.cleanupKiro(row.id, row.dir, recheck);
      },
    });
    this.purge = async raw => { this.ready(); await purge(raw); };
    this.rebuild(true);
    this.unsubscribe = deps.db.subscribe(event => this.commit(event));
    // 绑定时会立即恢复重置探测，先装好目标表和写库监听。
    for (const family of ACCOUNT_FAMILIES) {
      const source = deps.sources[family];
      if ('observeStatus' in source) continue;
      source.bindQuotaRunner?.((id, generation, manual, run, caller) =>
        this.collector.immediate({ family, id }, generation, manual, run, caller));
    }
    deps.sources.claude.bindQuotaRunner?.((id, generation, caller, started) => {
      const row = this.current(id, generation);
      if (!row || row.api || row.place === 'vm' || row.directoryPlace || caller?.aborted) return Promise.resolve(false);
      return this.collector.subscriptionProbe(id, generation, signal => {
        started?.();
        const current = this.current(id, generation);
        if (!current || current.api || current.place === 'vm' || current.directoryPlace) return Promise.resolve(false);
        return this.collect({ family: 'claude', id }, generation, signal, false, true);
      }, caller);
    }, () => this.available());
  }

  start(): void {
    if (this.started || !this.available()) return;
    this.started = true;
    if (this.projection) this.queueProjection(this.projection);
    this.collector.start(this.targets.values());
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.projection = undefined;
    this.history.length = 0;
    this.unsubscribe();
    this.collector.stop();
    clearTimeout(this.retry);
    clearImmediate(this.seedTask);
    this.seeds.clear();
    this.placeListeners.clear();
    for (const { controller } of this.seeding.values()) controller.abort();
  }

  private open(): boolean {
    if (!this.stopped && this.deps.isOpen && !this.deps.isOpen()) {
      this.stop();
      this.deps.onUnavailable?.();
    }
    return !this.stopped;
  }

  private available(): boolean { return this.open() && !!this.index; }

  private ready() {
    if (!this.available() || !this.index) throw new Error('账号快照暂不可用');
    return this.index;
  }

  /** 只记运行态信号，不保存配置。启动前先合并；同栈业务提交已覆盖的变化无需再写。 */
  notifyProjection(families: readonly AccountFamily[], kiroTargets?: readonly KiroTarget[] | 'all'): void {
    if (this.projecting || !this.available()) return;
    const batch: ProjectionBatch = this.projection ?? { families: new Set(), kiro: new Map() };
    for (const family of families) batch.families.add(family);
    if (kiroTargets === 'all') batch.kiro = 'all';
    else if (kiroTargets && batch.kiro !== 'all') {
      for (const { id, generation } of kiroTargets) {
        const target = this.targets.get(`claude:${id}`);
        if (target?.kiro && target.generation === generation) batch.kiro.set(id, { id, generation });
      }
    }
    if (this.projection || (!batch.families.size && batch.kiro !== 'all' && !batch.kiro.size)) return;
    this.projection = batch;
    if (this.started) this.queueProjection(batch);
  }

  private queueProjection(batch: ProjectionBatch) {
    queueMicrotask(() => {
      if (batch !== this.projection || !this.available() || !this.index) return;
      this.projection = undefined;
      // 比较与数据库订阅均为同步调用，不从本次投影发布反向排入下一轮。
      this.projecting = true;
      try {
        const targets = batch.kiro === 'all' ? 'all' : batch.kiro.size ? [...batch.kiro.values()] : undefined;
        const changes = this.index.projectionChanges([...batch.families], targets);
        if (changes.length && this.available()) this.deps.db.write(changes);
      } catch {
        if (this.open()) console.error('[accounts] 运行态投影更新失败');
      } finally {
        this.projecting = false;
      }
    });
  }

  snapshot(): AccountSnapshot { return this.ready().snapshot(); }
  topologyAccounts() { return this.ready().topologyAccounts(); }
  activeId(family: AccountFamily): string | null { return this.ready().activeId(family); }
  activeClaudeDir(): string | null { return this.ready().activeClaudeDir(); }
  subagentModelSource(key: AccountKey) { return this.ready().subagentModelSource(key); }
  subagentAccounts(kirocliInstalled: boolean): SubagentAccountOption[] {
    return this.ready().subagentAccounts(kirocliInstalled);
  }
  accountUsage(key: AccountKey): Omit<AccountUsage, 'boundSessions'> | undefined {
    return this.ready().accountUsage(key);
  }
  revision(): number { this.ready(); return this.version; }
  placeOf(key: AccountKey): AccountPlace | null | undefined {
    if (!this.open()) throw new Error('账号快照暂不可用');
    return this.deps.db.placeOf(key);
  }
  vmIdOf(key: AccountKey): string | undefined {
    if (!this.open()) throw new Error('账号快照暂不可用');
    return this.deps.db.vmIdOf(key);
  }
  setPlace(key: AccountKey, place: AccountPlace, vmId?: string): AccountCommit | null {
    if (!this.open()) throw new Error('账号快照暂不可用');
    return this.deps.db.setPlace(key, place, vmId);
  }
  seedPlaces(entries: ReadonlyArray<{ key: AccountKey; place: AccountPlace; vmId?: string }>): AccountCommit | null {
    if (!this.open()) throw new Error('账号快照暂不可用');
    return this.deps.db.seedPlaces(entries);
  }
  onPlaceChange(cb: (keys: readonly AccountKey[]) => void): () => void {
    this.placeListeners.add(cb);
    return () => { this.placeListeners.delete(cb); };
  }
  retryDirectory(key: AccountKey) {
    if (this.targets.get(token(key))?.directoryPlace) this.deps.db.retryDirectory(key);
  }
  refresh(key: AccountKey): Promise<boolean> {
    this.retryDirectory(key);
    const target = this.targets.get(token(key));
    const work = this.collector.refresh(key);
    if (!target) return work;
    const shared = this.receipts.get(work);
    if (shared) return shared;
    // 本地换号与登录同批提交会取消旧代采集。只确认已写入的本地状态，不续探旧代。
    const result = work.then(ok => ok || (target.localChanged === true && this.available()));
    this.receipts.set(work, result);
    return result;
  }

  result(since: number): AccountMutationResult {
    // 停机窗口只确认已知提交版本，不再读库，也不从失效投影发帧。
    if (!this.open()) return { revision: this.version, delta: null };
    const revision = this.revision();
    const count = revision - since;
    if (!Number.isSafeInteger(since) || count < 1 || count > this.history.length) return { revision, delta: null };
    const start = this.history.length - count;
    for (let i = 0; i < count; i++) {
      const frame = this.history[start + i];
      if (frame?.baseRevision !== since + i || frame.revision !== since + i + 1) return { revision, delta: null };
    }
    if (count === 1) return { revision, delta: structuredClone(this.history[start]) };
    return { revision, delta: null, deltas: structuredClone(this.history.slice(start)) };
  }

  /** 账本按键复用展示白名单；软移除后保留墓碑备注，绝不调用旧列表或探测登录。 */
  ledgerName(key: AccountKey): string | null {
    const row = this.ready().view(key);
    if (!row) return this.removedNames.get(token(key)) || null;
    return ledgerName(row);
  }

  private track(row: AccountRecord, initial = false) {
    const { family, id, generation, disabled, removedAt } = row;
    const key = { family, id };
    const tag = token(key);
    const old = this.targets.get(tag);
    // 同代改名、分组及观测提交不触发登录读取或重新检查 CLI。
    const binding = row.observation?.quotaBinding;
    const origin = binding ? { family, id, dir: row.dir, api: row.api, guest: row.guest, place: row.place, vmId: row.vmId, directoryPlace: row.directoryPlace } : undefined;
    if (removedAt === null && generation === old?.generation && disabled === old.disabled && old.directoryPlace === row.directoryPlace) {
      if (old.binding !== binding || old.origin?.vmId !== origin?.vmId || old.sampledAt !== row.observation?.quota.fullAt) old.checking = old.verified = undefined;
      old.sampledAt = row.observation?.quota.fullAt;
      old.binding = binding;
      old.origin = origin;
      // 在提交栈外复核，覆盖采样后、增量投影期间发生的改写。
      if (binding && !fullSample(row.observation!).sample.bindingLost) queueMicrotask(() => {
        if (this.available() && this.targets.get(tag) === old && old.binding === binding) this.verifyBinding(row);
      });
      return;
    }
    const target = { ...key, generation, disabled, removedAt, binding, origin, directoryPlace: row.directoryPlace,
      sampledAt: row.observation?.quota.fullAt, identityHash: row.identityHash,
      kiro: row.api?.kind === 'kiro', hidden: row.hiddenIdentity !== undefined };
    if (removedAt !== null) this.targets.delete(tag);
    else this.targets.set(tag, target);
    if (old && (old.generation !== generation || removedAt !== null || disabled !== old.disabled)) {
      if (old.kiro && this.projection && this.projection.kiro !== 'all') this.projection.kiro.delete(id);
      // 单独停用/恢复也递增代次，但不代表换号，不能解除路由的额度限制。
      const changed = removedAt !== null || old.identityHash !== row.identityHash || old.hidden !== target.hidden
        || old.kiro !== target.kiro || old.disabled === disabled || generation !== old.generation + 1;
      if (old.observing && !old.observing.aborted && generation === old.generation + 1 && changed
        && removedAt === null && !disabled && !target.hidden && row.observation?.login.checkedAt != null) old.localChanged = true;
      this.invalidate(old, changed, old.kiro || target.kiro);
    }
    this.collector.reconcile(key);
    const source = this.deps.sources[family];
    if (removedAt !== null || disabled || row.directoryPlace
      || !('observeStatus' in source || source.observeLocalLogin)) return;
    if (!initial && !old?.directoryPlace && !old?.disabled && (row.hiddenIdentity || row.observation?.login.checkedAt != null)) return;
    this.seeds.set(tag, target);
    this.scheduleSeeds();
  }

  private invalidate({ family, id }: Target, identityChanged: boolean, kiro: boolean) {
    const key = { family, id };
    const tag = token(key);
    this.seeds.delete(tag);
    this.seeding.get(tag)?.controller.abort();
    this.collector.invalidate(key);
    this.deps.onGenerationChange?.(key, identityChanged, kiro);
  }

  previousUsage(key: AccountKey) { return this.ready().previousUsage(key); }

  private verifyBinding({ family, id, generation }: Pick<AccountRecord, 'family' | 'id' | 'generation'>) {
    const key = { family, id };
    const target = this.targets.get(token(key));
    if (!target?.origin || target.directoryPlace || generation !== target.generation) return;
    const row = this.ready().view(key);
    if (!row || fullSample(row).sample.bindingLost) return;
    if (target.origin.place === 'vm' && target.binding?.startsWith('vm:')) return;
    if (quotaBinding(target.origin) === target.binding) return;
    this.deps.db.write([{ op: 'observe', key: { family, id }, generation, value: { at: Date.now(), quotaBinding: null } }]);
  }

  verifyIsolated(key: AccountKey, fresh = false) {
    const target = this.targets.get(token(key));
    const origin = target?.origin;
    const binding = target?.binding;
    if (!target || origin?.place !== 'vm' || !origin.vmId || origin.directoryPlace || !origin.dir || !binding?.startsWith('vm:')) return;
    if (!fresh && target.checking) return target.checking;
    target.verified = undefined;
    const check: Promise<object | undefined> = isolatedBinding(origin.dir, target.identityHash).then(current => {
      if (this.available() && this.targets.get(token(key)) === target && target.checking === check) {
        if (current === binding) return target.verified = {};
        this.deps.db.write([{ op: 'observe', key, generation: target.generation, value: { at: Date.now(), quotaBinding: null } }]);
      }
    }).finally(() => { if (target.checking === check) target.checking = undefined; });
    target.checking = check;
    return check;
  }

  quotaSource(key: AccountKey, forAdvice = false) {
    if (!this.available()) return;
    const target = this.targets.get(token(key));
    if (forAdvice && target) this.verifyBinding(target);
    const row = this.ready().view(key);
    if (target && row) return { row, generation: target.generation, epoch: target as object, isolated: target.origin?.place === 'vm' && target.binding?.startsWith('vm:'), verified: target.verified, hasBinding: !!target.binding, blocked: !!target.directoryPlace || !!target.checking };
  }

  /** 即时读取复用采集的租约与身份检查，独立于周期任务的三分钟捷径。 */
  collectQuota(key: AccountKey, generation: number, manual: boolean) {
    return this.collector.immediate(key, generation, manual, signal =>
      this.collect(key, generation, signal, manual, true));
  }

  private async collect(key: AccountKey, generation: number, signal: AbortSignal, manual: boolean, immediate = false) {
    const { db, sources } = this.deps;
    const { family, id } = key;
    const current = () => {
      if (signal.aborted || !this.available() || sources[family].isLoggingIn(id)) return;
      const row = db.get(key);
      if (row?.generation === generation && row.removedAt === null && !row.disabled && !row.directoryPlace) return row;
    };
    // 周期采集也要先复核，不能让三分钟捷径沿用已失效的隔离样本。
    const verification = !immediate && this.verifyIsolated(key);
    if (verification) await verification;
    const before = current();
    if (!before) return false;
    this.verifyBinding(before);
    assertAccountAvailable(db, key);
    const lease = acquireAccountUse(db, key, 'collection');
    // 和启动播种一样，隐藏的本机账号只能核对原址身份，绝不允许探额度。
    if (!lease && !(id === 'default' && before.hiddenIdentity && canHideLocal(family))) return false;
    try {
      const source = sources[family];
      const tag = token(key);
      this.seeds.delete(tag);
      const seed = this.seeding.get(tag);
      const target = this.targets.get(tag);
      if (!target || target.generation !== generation) return false;
      target.observing = signal;
      try {
        if (seed && !seed.controller.signal.aborted) await seed.result;
        else if ('observeStatus' in source) {
          if (!await source.observeStatus(id, generation, signal)) return false;
        } else await source.observeLocalLogin?.(id, generation, signal);
      } finally {
        if (target.observing === signal) delete target.observing;
      }
      const row = current();
      if (!lease || !row || row.hiddenIdentity) return false;
      const o = row.observation;
      const { wallet, parseQuota } = accountSource(family);
      const observed = (o?.login.checkedAt ?? -1) > (before.observation?.login.checkedAt ?? -1);
      // 虚拟机停机时不读登录，与下面取不到额度一样不算失败，否则开机后还要等完退避才更新。
      const offline = () => (!manual || immediate) && row.place === 'vm';
      if (o?.login.status !== 'loggedIn' || !parseQuota || (row.api && row.api.kind !== 'kiro')
          || (o.authMode === 'apiKey' && !wallet?.accepts(o))) return observed || offline();
      // 本机身份未能确认时，不用旧观测推断当前仍可采集。
      // DSH 仅首次播种登录；钱包请求自身核对凭据和身份哈希。
      if (!observed && !wallet && (!('observeStatus' in source) || seed)) return offline();
      const { sample, at: fullAt } = fullSample(o);
      if (!immediate && !manual && !sample.bindingLost && sample.status === 'ok' && fullAt !== null && Date.now() - fullAt < 180_000) {
        return !('observeStatus' in source) || !!row.api || row.place === 'vm' || this.subscriptionCurrent(row);
      }
      if ('observeStatus' in source) {
        const isolated = row.place === 'vm';
        // 没发请求不是失败，返回 true 避免采集器进入失败退避，放开后才能马上再查。
        if (!isolated && this.deps.hostBlocked?.(id)) return true;
        // 隔离订阅已由 observeStatus 异步核对登录，回包再异步核对身份。
        if (!row.api && !isolated && !this.subscriptionCurrent(row)) return false;
        const sampled = await this.fetch(row, signal, manual);
        // 虚拟机独立账号未绑定节点或虚拟机未运行时取不到属常态，返回 true 避免采集器进入失败退避。
        return isolated || !!sampled;
      }
      if (!source.supportsSnapshotRefresh(id)) return observed;
      if (!current()) return false;
      if (!await source.refreshSnapshot(id, generation, signal, manual)) {
        // 与上面的 Claude 一致：没配置网络或虚拟机没运行时取不到，不算失败
        return offline();
      }
      const saved = current()?.observation;
      return !!saved && (observed || saved.login.checkedAt !== o.login.checkedAt || saved.quota.checkedAt !== o.quota.checkedAt
        || saved.credits?.checkedAt !== o.credits?.checkedAt);
    } finally {
      // 取消可以先应答，底层任务结束后才归还目录。
      lease?.release();
    }
  }

  // 与额度调度独立：提交栈内不做文件 IO，每轮只派发空闲名额，取消后等实际退出再复用。
  private scheduleSeeds() {
    if (this.stopped || this.seedTask || !this.seeds.size || this.seeding.size >= 2) return;
    this.seedTask = setImmediate(() => {
      this.seedTask = undefined;
      if (!this.available()) return;
      for (const [tag, target] of this.seeds) {
        if (this.seeding.size >= 2) break;
        if (this.seeding.has(tag)) continue;
        this.seeds.delete(tag);
        const controller = new AbortController();
        const result = Promise.resolve().then(() => this.seed(target, controller.signal)).finally(() => {
          this.seeding.delete(tag);
          this.scheduleSeeds();
        });
        this.seeding.set(tag, { controller, result });
      }
    });
  }

  private async seed(key: Target, signal: AbortSignal) {
    const { family, id, generation } = key;
    try {
      if (signal.aborted || !this.available() || this.deps.sources[family].isLoggingIn(id)) return;
      const verification = this.verifyIsolated(key);
      if (verification) await verification;
      if (signal.aborted || !this.available()) return;
      this.verifyBinding(key);
      assertAccountAvailable(this.deps.db, key);
      const lease = acquireAccountUse(this.deps.db, key, 'collection');
      // 唯一例外：不可清理的隐藏 default 只允许本族在本地核对是否换号。
      if (!lease && (id !== 'default' || !canHideLocal(family) || !this.deps.db.get(key)?.hiddenIdentity)) return;
      try {
        const source = this.deps.sources[family];
        if ('observeStatus' in source) await source.observeStatus(id, generation, signal);
        else await source.observeLocalLogin?.(id, generation, signal);
      } finally {
        lease?.release();
      }
    } catch { /* 本地状态未知：不覆盖上次观测，不记录私有错误。 */ }
  }

  private rebuild(initial = false) {
    const data = this.deps.db.snapshot(true);
    const { dsh } = this.deps.sources;
    const index = new AccountSnapshotIndex(data, { ...this.deps, walletVisible: dsh.walletVisible?.bind(dsh) });
    const previous = new Set(this.targets.keys());
    const prevClaude = initial ? null : new Map(this.claudeSigs);
    this.claudeSigs.clear();
    this.removedNames.clear();
    if (data.accounts.some(row => row.removedAt !== null)) {
      for (const row of index.snapshot().removed) this.removedNames.set(token(row), row.label);
    }
    this.index = index;
    this.version = data.revision;
    this.history.length = 0;
    for (const row of data.accounts) {
      previous.delete(token(row));
      this.track(row, initial);
      if (row.family === 'claude') {
        const sig = claudeAvailabilitySig(row);
        if (sig !== null) this.claudeSigs.set(row.id, sig);
      }
    }
    for (const tag of previous) {
      const key = this.targets.get(tag)!;
      this.targets.delete(tag);
      this.invalidate(key, true, key.kiro);
      this.collector.reconcile(key);
    }
    this.scheduleSeeds();
    clearTimeout(this.retry);
    if (prevClaude && !this.stopped) {
      let changed = prevClaude.size !== this.claudeSigs.size;
      if (!changed) {
        for (const [id, sig] of this.claudeSigs) {
          if (prevClaude.get(id) !== sig) { changed = true; break; }
        }
      }
      if (changed) this.notifyClaudeAccountsChanged();
    }
  }

  private notifyClaudeAccountsChanged() {
    try { this.deps.onClaudeAccountsChanged?.(); } catch { console.error('[accounts] Claude 委派账号通知失败'); }
  }

  private publish(delta: AccountDelta) {
    if (!this.open()) return;
    this.deps.broadcast({ t: 'accounts.delta', delta });
    // 委派展示是独立的订阅者，通知失败不能使已发布的账号版本失效。
    if (!this.stopped) {
      try { this.deps.onPublished?.(); } catch { console.error('[accounts] 委派候选通知失败'); }
    }
  }

  private commit(event: AccountCommit) {
    if (this.index && event.revision <= this.version) return;
    try {
      if (!this.open()) return;
      const changed = this.deps.db.readCommit(event);
      const delta = this.ready().apply(event, changed);
      this.version = delta.revision;
      // apply 只返回白名单帧。广播与回执均不向外暴露历史中的可变引用。
      if (this.history.length === HISTORY_LIMIT) this.history.shift();
      this.history.push(delta);
      for (const key of delta.removedRemovals ?? []) this.removedNames.delete(token(key));
      for (const row of delta.removedUpserts ?? []) this.removedNames.set(token(row), row.label);
      let claudeChanged = false;
      for (const row of changed.accounts) {
        this.track(row);
        if (row.family !== 'claude') continue;
        const prev = this.claudeSigs.get(row.id) ?? null;
        const next = claudeAvailabilitySig(row);
        if (next === null) this.claudeSigs.delete(row.id);
        else this.claudeSigs.set(row.id, next);
        if (prev !== next) claudeChanged = true;
      }
      this.publish(structuredClone(delta));
      if (claudeChanged && !this.stopped) this.notifyClaudeAccountsChanged();
      if (event.places?.length && !this.stopped) {
        const keys = structuredClone(event.places);
        for (const fn of [...this.placeListeners]) {
          try { fn(keys); } catch { console.error('[accounts] 账号位置变更通知失败'); }
        }
      }
    } catch {
      console.error('[accounts] 账号增量同步失败，重建快照');
      this.recover(event.revision);
    } finally {
      // 先运行的 StateStore 订阅关库或重建失败时，提交事件仍能确认停机回执的版本，不能用旧帧。
      if (Number.isSafeInteger(event.revision) && event.revision > this.version) this.version = event.revision;
    }
  }

  private recover(revision: number) {
    if (!this.open()) return;
    this.history.length = 0;
    this.projection = undefined;
    this.index = undefined;
    clearTimeout(this.retry);
    try {
      this.rebuild();
      // SQLite 的首个版本为 1。以 0 为基线显式触发客户端补读，不能广播伪造的连续空帧。
      this.publish({ baseRevision: 0, revision: this.version, upserts: [], removals: [] });
    } catch {
      this.index = undefined;
      console.error('[accounts] 账号快照不可用，将重试同步', revision);
      this.retry = setTimeout(() => this.recover(revision), 5000).unref();
    }
  }

  private current(id: string, generation?: number) {
    if (!this.available()) return;
    if (this.deps.sources.claude.isLoggingIn(id)) {
      this.cancelUsage(id);
      return;
    }
    const key = { family: 'claude', id } as const;
    if (!this.targets.has(token(key))) return;
    assertAccountAvailable(this.deps.db, key);
    const row = this.deps.db.get(key);
    if (row && !row.disabled && row.removedAt === null && !row.hiddenIdentity &&
        (generation === undefined || row.generation === generation)) return row;
  }

  /** 失证后即使原身份在请求返回前恢复，也不能再认领跨过失效期的结果。 */
  cancelUsage(id: string): void {
    if (this.targets.get(`claude:${id}`)?.kiro) return;
    this.collector.invalidate({ family: 'claude', id });
  }

  private subscriptionCurrent(row: AccountRecord): boolean {
    if (row.api || row.place === 'vm' || row.directoryPlace) return false;
    const source = this.deps.sources.claude;
    try {
      if (row.observation?.login.status === 'loggedIn' && source.currentUsageGeneration(row.id) === row.generation) return true;
    } catch { /* 不能核实身份不是一次额度失败。 */ }
    if (this.targets.get(token(row))?.generation === row.generation) this.cancelUsage(row.id);
    return false;
  }

  noteUsage(id: string, info: UsageInfo, generation?: number): void {
    const row = this.current(id, generation);
    if (row) this.verifyBinding(row);
    if (!row || row.api || info.at < row.createdAt || !this.subscriptionCurrent(row)) return;
    this.deps.db.write([{ op: 'observe', key: { family: 'claude', id }, generation: row.generation,
      value: { at: info.at, partialQuota: true, quota: { kind: 'claude', info } } }]);
  }

  private async fetch(row: AccountRecord, signal: AbortSignal, manual: boolean): Promise<Sample | null> {
    const { id, generation } = row;
    const started = Date.now();
    const isolated = row.place === 'vm';
    // 没有发出请求，不记成失败，保留原来的额度
    if (!isolated && this.deps.hostBlocked?.(id)) return null;
    if (isolated && !row.guest && !row.api) return null;
    const vmDir = isolated && !row.api && row.dir;
    const binding = vmDir ? await isolatedBinding(vmDir, row.identityHash) : quotaBinding(row);
    if (signal.aborted || (vmDir && row.identityHash && !binding)) return null;
    let quota: Sample | undefined;
    try {
      if (row.api?.kind === 'kiro') {
        if (!isolated) {
          const info = row.dir && await this.deps.balance(id, row.dir, signal, manual);
          if (info) quota = { kind: 'kiro', info };
        }
      } else {
        const info = isolated ? await this.deps.usage(id, row.dir, signal, manual)
          : await this.deps.usage(id, id === 'default' ? null : row.dir, signal, manual);
        if (info && info.at >= started) quota = { kind: 'claude', info };
      }
    } catch { /* 服务商异常只记录失败，保留原值。 */ }
    if (signal?.aborted) return null;
    if (!quota && isolated) return null;
    if (vmDir && (binding !== await isolatedBinding(vmDir, row.identityHash) || signal.aborted)) return null;
    const current = this.current(id, generation);
    if (!current || current.directoryPlace || current.place !== row.place || current.vmId !== row.vmId || (current.observation?.quota.checkedAt ?? -1) >= started) return null;
    if (!vmDir && binding !== quotaBinding(current)) { this.verifyBinding(current); return null; }
    if (row.api ? current.api?.kind !== 'kiro' : !isolated && !this.subscriptionCurrent(current)) return null;
    const at = quota?.kind === 'claude' ? quota.info.at : started;
    const committed = this.deps.db.write([{ op: 'observe', key: { family: 'claude', id }, generation,
      value: quota ? { at, quota, quotaBinding: binding } : { at, quotaFailed: true } }]);
    if (!committed || !quota || signal.aborted || !this.available()) return null;
    const saved = this.current(id, generation)?.observation?.quota;
    if (saved?.status !== 'ok' || saved.fetchedAt !== at) return null;
    this.deps.record(id, quota, at);
    return quota;
  }

  private protection(row: Readonly<AccountRecord>): PurgeProtection {
    const { family, id, dir } = row;
    const key = { family, id };
    const kind = kindOfRecord(row);
    const isolated = ownsVmDirectory(kind, dir);
    const root = isolated ? vmAccountRoot(kind) : roots[family]();
    const ownsDirectory = !!dir && pathKey(normalizeDir(dir)) === pathKey(normalizeDir(path.join(root, id)));
    const source = accountSource(family);
    const required = cleanupRequirement(row);
    const localOnly = required === 'localOnly' && ownsDirectory && (source.localCopy?.(row) ?? true);
    const unknown = required === 'reject' || (required === 'localOnly' && !localOnly) || source.externalUnknown?.(row);
    const protectedDirs = [path.dirname(localCredFile()), ...(isolated ? [accountsRoot(), baseClaudeHome(), agyAccountsRoot()] : [])];
    return {
      root, protectedDirs, ownsDirectory,
      shared: id === 'default' || id === 'shared',
      sourceBound: false, // importLocal 仅复制本地凭据，原件目录受保护；关联由反向引用检查决定。
      loggingIn: this.deps.sources[family].isLoggingIn(id),
      running: !this.available() || accountUseCount(this.deps.db, key) > 0 || this.deps.running(key) !== 0 || this.deps.occupied(key),
      external: unknown ? 'unknown' : required === 'owned' ? 'owned' : localOnly ? 'localOnly' : 'none',
    };
  }
}
