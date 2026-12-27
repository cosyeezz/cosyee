import {
  ENGINE_CONTRACT_VERSION, setupIssueOf, type AccountRef, type EngineDescriptor, type EngineModel, type OpenSession, type QuotaInfo, type ResourcePolicy,
} from '@cosyee/shared';
import {
  EngineFault, fault, type DriverAccount, type EngineDriver, type DriverInventory, type DriverProbe, type Engine, type EngineAdapter,
  type PlacementTarget, type ResourceRequest, type ResourceScope,
} from '../contract.js';
import { buildSessionSpec } from '../spec.js';
import { accountReady } from './ready.js';
import { accountKey, asFault, resolveResources, supported } from './common.js';
import { withAccount } from './gate.js';
import type { RuntimeRegistry } from './index.js';
import { starts } from '../shared/startScope.js';
import { currentOpenSignal, withoutOpenSignal } from './openSignal.js';
import { raceAbort, trackCleanup } from './cancellation.js';

type Probe = { result: ReturnType<EngineDriver['models']>; controller: AbortController; waiters: number; fresh: boolean };
const probes = new WeakMap<EngineDriver, Map<string, Probe>>();
const cancelled = () => fault('CANCELLED', '已取消');

function sameTarget(a: PlacementTarget, b: PlacementTarget): boolean {
  return a.mode === 'host' ? b.mode === 'host' : b.mode === 'vm' && a.namespaceId === b.namespaceId;
}

async function sharedModels(
  registry: RuntimeRegistry,
  driver: EngineDriver,
  site: DriverAccount,
  epoch: number,
  signal?: AbortSignal,
  fresh = false,
): ReturnType<EngineDriver['models']> {
  if (signal?.aborted) throw cancelled();
  let group = probes.get(driver);
  if (!group) probes.set(driver, group = new Map());
  // 按账号与代次隔离在途探测，换身份或换位置后的新请求绝不并入旧代次的在途查询。
  const key = `${site.accountId}#${epoch}`;
  let probe = group.get(key);
  // 适配器也可能单飞，旧探测退出前不能让下一次打开搭上已取消的请求。
  if (probe?.controller.signal.aborted) {
    const settled = probe.result.then(() => {}, () => {});
    await (signal ? raceAbort(settled, signal, cancelled) : settled);
    return sharedModels(registry, driver, site, epoch, signal, fresh);
  }
  // 强刷不能复用已在途的普通探测，但多个强刷可共用同一趟强刷。
  if (!probe || (fresh && !probe.fresh)) {
    const controller = new AbortController();
    const result = starts.run({ signal: controller.signal, children: new Set(), clean: fn => void fn().catch(() => {}) },
      () => driver.models(site, fresh ? { fresh: true } : undefined));
    const created: Probe = { result, controller, waiters: 0, fresh };
    probe = created;
    group.set(key, created);
    const done = () => { if (group.get(key) === created) group.delete(key); };
    void result.then(done, done);
  }
  const current = probe;
  current.waiters++;
  if (!signal) return current.result; // 普通查询和主会话钉住探测直到完成。
  return raceAbort(current.result, signal, cancelled, () => {
    if (--current.waiters === 0) {
      trackCleanup(registry, current.result);
      current.controller.abort();
    }
  });
}

type CachedEntry<T> = { target: PlacementTarget; value: T };

export class LocalEngine implements Engine {
  readonly machine: string;
  readonly type: string;
  closing?: Promise<void>;
  private readonly off?: () => void;
  private readonly offPlacement?: () => void;
  private disabled?: DriverProbe['disabled'];
  private readonly cachedModels = new Map<string, CachedEntry<EngineModel[]>>();
  private readonly cachedQuota = new Map<string, CachedEntry<QuotaInfo>>();
  private readonly lastTarget = new Map<string, PlacementTarget>();
  private epochSeq = 0;
  private globalEpoch = 0;
  private readonly accountEpochs = new Map<string, number>();

  constructor(readonly registry: RuntimeRegistry, readonly adapter: EngineAdapter) {
    this.type = adapter.type;
    this.machine = registry.machine;
    this.off = adapter.watchAccounts?.(() => {
      // 账号增删、重登或换身份时立即清空缓存并推进代次，防止在途旧响应回写或被新请求合并。
      this.cachedModels.clear();
      this.cachedQuota.clear();
      this.lastTarget.clear();
      this.bumpAllEpochs();
      registry.notify({ kind: 'accounts', type: this.type, machine: this.machine });
    });
    this.offPlacement = registry.placement.onChange(({ account, target }) => {
      if (account.type !== this.type || account.machine !== this.machine) return;
      const key = accountKey(account);
      const prev = this.lastTarget.get(key);
      const modelsEntry = this.cachedModels.get(key);
      const quotaEntry = this.cachedQuota.get(key);
      const targetChanged =
        (prev !== undefined && !sameTarget(prev, target))
        || (modelsEntry !== undefined && !sameTarget(modelsEntry.target, target))
        || (quotaEntry !== undefined && !sameTarget(quotaEntry.target, target));
      this.lastTarget.set(key, target);
      if (!targetChanged) return;
      // 仅在运行位置（mode / namespaceId）真正变化时才作废缓存并推进代次；停机导致的出口状态变化不作废。
      if (modelsEntry && !sameTarget(modelsEntry.target, target)) this.cachedModels.delete(key);
      if (quotaEntry && !sameTarget(quotaEntry.target, target)) this.cachedQuota.delete(key);
      this.bumpAccountEpoch(key);
    });
  }

  private epochOf(key: string): number {
    return Math.max(this.globalEpoch, this.accountEpochs.get(key) ?? 0);
  }

  private bumpAllEpochs(): void {
    this.globalEpoch = ++this.epochSeq;
    this.accountEpochs.clear();
  }

  private bumpAccountEpoch(key: string): void {
    this.accountEpochs.set(key, ++this.epochSeq);
  }

  private syncTarget(key: string, target: PlacementTarget): number {
    const prev = this.lastTarget.get(key);
    if (prev && !sameTarget(prev, target)) {
      this.cachedModels.delete(key);
      this.cachedQuota.delete(key);
      this.bumpAccountEpoch(key);
    }
    this.lastTarget.set(key, target);
    return this.epochOf(key);
  }

  check() {
    if (this.closing) throw fault('ENGINE_UNAVAILABLE', '引擎已注销');
  }

  unregister() {
    return this.closing ??= Promise.resolve().then(() => {
      this.off?.();
      this.offPlacement?.();
      this.cachedModels.clear();
      this.cachedQuota.clear();
      this.lastTarget.clear();
      this.bumpAllEpochs();
      return this.registry.detach(this);
    }).catch((e) => { throw asFault(e); });
  }

  has(cap: string) {
    return this.adapter.capabilities.some((c) => c.id === cap && !c.disabledReason) && !this.disabled?.[cap];
  }

  async describe(): Promise<EngineDescriptor> {
    this.check();
    let probe: DriverProbe;
    try {
      const ref = await this.account();
      const { installed } = this.registry.options;
      // 隔离环境里的 CLI 与本机无关，打开会话时再检查。安装状态不含能力，沿用上次打开时探测到的。
      if (installed) probe = {
        ...this.registry.placement.resolve(ref).mode === 'host' ? installed(this.type) : { available: true },
        disabled: this.disabled,
      };
      else {
        probe = await withAccount(this.registry.gate, ref, '检查引擎', async () => {
          const { driver } = await this.registry.placement.driver(ref);
          return driver.probe();
        });
        this.disabled = probe.disabled;
      }
    } catch (e) {
      probe = { available: false, reason: asFault(e).message };
    }
    this.check();
    return {
      machine: this.machine, type: this.type, contractVersion: ENGINE_CONTRACT_VERSION,
      label: this.adapter.label, icon: this.adapter.icon, available: probe.available,
      reason: probe.reason, cliVersion: probe.cliVersion,
      capabilities: this.adapter.capabilities.map((c) => ({ ...c, disabledReason: probe.disabled?.[c.id] ?? c.disabledReason })),
    };
  }

  async accounts() {
    this.check();
    try { return structuredClone(await this.adapter.accounts()); } catch (e) { throw asFault(e); }
  }

  async account(explicit?: AccountRef, o: { cwd?: string; preferDelegate?: boolean } = {}) {
    this.check();
    const id = explicit ? explicit.accountId : await this.adapter.defaultAccount(o);
    const { placement } = this.registry;
    const target = { type: this.type, machine: this.machine, accountId: id ?? '' };
    const own = id !== null && (!explicit || (explicit.type === this.type && explicit.machine === this.machine));
    const found = own ? (await this.accounts()).find(({ ref }) =>
      ref.accountId === id && ref.type === this.type && ref.machine === this.machine) : undefined;
    const egress = own ? placement.egress(target) : undefined;
    const problem = accountReady(target, found, egress);
    if (problem) throw problem;
    if (egress!.state !== 'idle' && egress!.state !== 'applying') placement.check(target);
    return found!.ref;
  }

  /** 拉起失败时确认是不是本机没装 CLI。安装状态可能还没探测完，所以不提前拦。 */
  async launch<T>(ref: AccountRef, start: () => Promise<T>): Promise<T> {
    try { return await start(); } catch (e) {
      const error = asFault(e);
      if (error.code !== 'ENGINE_UNAVAILABLE' || setupIssueOf(error) || this.registry.placement.resolve(ref).mode !== 'host') throw e;
      throw accountReady(ref, { state: 'ready' }, undefined, this.registry.options.installed?.(this.type)) ?? e;
    }
  }

  /**
   * 查询模型目录；返回 null 表示目录暂时拿不到（例如虚拟机未运行且无缓存），
   * 与拿到空目录 [] 区分，避免停机改设置时误判“所选模型不可用”。
   */
  async modelsIfAvailable(o?: { account?: AccountRef; fresh?: boolean; openSignal?: AbortSignal; startVm?: boolean }): Promise<EngineModel[] | null> {
    const signal = o?.openSignal;
    const fresh = o?.fresh === true;
    const ref = await this.account(o?.account);
    const key = accountKey(ref);
    return withAccount(this.registry.gate, ref, '查询模型', async () => {
      const target = this.registry.placement.resolve(ref);
      const epoch = this.syncTarget(key, target);
      try {
        const list = await this.registry.placement.withDriver(
          ref,
          { startVm: o?.startVm ?? false },
          async ({ driver, account }) => sharedModels(this.registry, driver, account, epoch, signal, fresh),
        );
        if (list.length && this.epochOf(key) === epoch && !this.closing) {
          this.cachedModels.set(key, { target, value: list });
        }
        return list;
      } catch (err) {
        if (err instanceof EngineFault && err.code === 'vm_not_running') {
          const cached = this.cachedModels.get(key);
          return cached && sameTarget(cached.target, target) ? cached.value : null;
        }
        throw err;
      }
    }, signal);
  }

  // 定时任务在 open 前还要按模型目录校准强度；公开查询不携带取消信号，默认不拉起虚拟机。
  async models(o?: { account?: AccountRef; fresh?: boolean; openSignal?: AbortSignal; startVm?: boolean }) {
    return (await this.modelsIfAvailable(o)) ?? [];
  }

  async quota(a?: AccountRef, o?: { fresh?: boolean }) {
    const ref = await this.account(a);
    if (!this.has('quota')) return null;
    const key = accountKey(ref);
    return withAccount(this.registry.gate, ref, '查询额度', async () => {
      const target = this.registry.placement.resolve(ref);
      const epoch = this.syncTarget(key, target);
      try {
        const windows = await this.registry.placement.withDriver(
          ref,
          { startVm: false },
          async ({ driver, account }) => driver.quota?.(account, o?.fresh ? { fresh: true } : undefined),
        );
        if (!windows) return null;
        const result: QuotaInfo = { account: ref, windows, asOf: Date.now() };
        if (this.epochOf(key) === epoch && !this.closing) {
          this.cachedQuota.set(key, { target, value: result });
        }
        return result;
      } catch (err) {
        if (err instanceof EngineFault && err.code === 'vm_not_running') {
          const cached = this.cachedQuota.get(key);
          return cached && sameTarget(cached.target, target) ? cached.value : null;
        }
        throw err;
      }
    });
  }

  specFor(o: Omit<OpenSession, 'parent' | 'account'> & { account?: AccountRef; parent?: OpenSession['parent'] }) {
    return buildSessionSpec({
      engine: this.type,
      mode: o.kind ?? 'chat',
      sessionId: o.sessionId,
      cwd: o.cwd,
      account: o.account ?? { type: this.type, machine: this.machine, accountId: '' },
      model: o.model,
      effort: o.effort,
      unattended: o.unattended,
      ephemeral: o.ephemeral,
      toolPolicy: o.resources?.tools,
      readOnly: o.resources?.readOnly,
      tuning: o.resources?.tuning,
      parent: o.parent,
    });
  }

  request(o: Omit<OpenSession, 'parent'> & { account: AccountRef; parent?: OpenSession['parent'] }): ResourceRequest {
    const spec = this.specFor(o);
    return {
      type: this.type, accountId: o.account.accountId, cwd: o.cwd, sessionId: o.sessionId,
      policy: o.resources, systemPrompt: o.systemPrompt, spec,
    };
  }

  private async scope(scope: ResourceScope, inventory = false) {
    this.check();
    const session = scope.sessionId ? await this.registry.session(scope.sessionId) : undefined;
    if (session && session.engine !== this) throw fault('SESSION_NOT_FOUND', '会话不属于此引擎');
    const ref = await this.account(session?.record.account ?? scope.account, { cwd: scope.cwd });
    const request = this.request(session?.record ?? { cwd: scope.cwd ?? '', account: ref });
    request.paths = session?.paths ?? (this.registry.options.sandbox && this.registry.placement.resolve(ref).mode === 'vm'
      ? this.registry.options.sandbox.paths : undefined);
    let seen: DriverInventory | null = null;
    if (inventory) {
      if (session?.live) seen = await session.live.inventory();
      else if (!this.registry.resources.liveInventoryOnly) seen = await withAccount(this.registry.gate, ref, '查询工具', async () => {
        const { driver, account, paths } = await this.registry.placement.driver(ref);
        request.paths = paths;
        const { resources, mounts } = await resolveResources(this.registry.resources, request);
        await this.registry.placement.mount(ref, mounts, request.cwd);
        return driver.inventory(account, { cwd: paths?.toGuest(request.cwd) ?? request.cwd, resources });
      });
    }
    return { request, seen };
  }

  async tools(scope: ResourceScope) {
    const { request, seen } = await this.scope(scope, true);
    return this.registry.resources.tools(request, seen);
  }
  async skills(scope: ResourceScope) {
    return this.registry.resources.skills((await this.scope(scope)).request);
  }
  async mcp(scope: ResourceScope) {
    const { request, seen } = await this.scope(scope, true);
    const resolver = this.registry.resources;
    return resolver.mcp ? resolver.mcp(request, seen) : seen?.mcp ?? [];
  }
  async policy() { this.check(); return this.registry.resources.policy(this.type); }
  async setPolicy(p: ResourcePolicy) { this.check(); await this.registry.resources.setPolicy(this.type, p); }

  async open(o: OpenSession) {
    const signal = currentOpenSignal();
    return withoutOpenSignal(async () => {
      if (signal?.aborted) throw cancelled();
      this.check();
      if (!o?.cwd?.trim() || o.sessionId === '') throw fault('INVALID_ARGUMENT', '缺少工作目录或会话 ID');
      const initialSpec = this.specFor(o);
      const account = await this.account(o.account, { cwd: o.cwd, preferDelegate: initialSpec.launch.defaultAccount === 'delegate' });
      return withAccount(this.registry.gate, account, '登记会话', async () => {
        const { driver, account: site, paths } = await this.launch(account, () => this.registry.placement.driver(account));
        const probe = await driver.probe();
        if (!probe.available) {
          throw this.registry.placement.resolve(account).mode === 'host' ? accountReady(account, { state: 'ready' }, undefined, probe)!
            : fault('ENGINE_UNAVAILABLE', probe.reason ?? '引擎不可用');
        }
        this.disabled = probe.disabled;
        if (this.registry.placement.resolve(account).mode === 'host') this.registry.options.onProbe?.(this.type, probe);
        // 别名校验模式沿用旧调用方指定的完整模型名，菜单不完整时由 CLI 校验。
        // 已指定模型的强度在运行器中按账号菜单选择，实际启动时适配器再次校验。
        let modelId: string;
        if (initialSpec.launch.modelCheck === 'alias' && initialSpec.persistence === 'ephemeral' && !initialSpec.policy.interactive && o.model?.trim()) {
          modelId = o.model;
        } else {
          const epoch = this.syncTarget(accountKey(account), this.registry.placement.resolve(account));
          const models = await sharedModels(this.registry, driver, site, epoch, signal);
          const model = o.model === undefined ? models.find(m => m.isDefault) ?? models[0] : models.find(m => m.id === o.model);
          if (!model) throw fault('MODEL_UNAVAILABLE', '所选模型不可用');
          if (o.effort) supported(model.efforts.includes(o.effort));
          modelId = model.id;
        }
        if (o.effort) supported(this.has('effort'));
        const request = this.request({ ...o, account });
        const { mounts } = await resolveResources(this.registry.resources, { ...request, paths });
        if (signal?.aborted) throw cancelled();
        this.registry.placement.check(account);
        return this.registry.add(this, {
          ...o, account, model: modelId,
          unattended: !initialSpec.policy.interactive,
          ephemeral: initialSpec.persistence === 'ephemeral',
        }, {
          paths: paths && [{ host: o.cwd, guest: paths.toGuest(o.cwd) },
            ...mounts.map(({ host, guest }) => ({ host, guest }))],
        });
      }, signal);
    });
  }
}
