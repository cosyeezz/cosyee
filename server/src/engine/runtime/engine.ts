import {
  ENGINE_CONTRACT_VERSION, type AccountRef, type EngineDescriptor, type OpenSession, type ResourcePolicy,
} from '@cosyee/shared';
import {
  fault, type DriverInventory, type DriverProbe, type Engine, type EngineAdapter,
  type ResourceRequest, type ResourceScope,
} from '../contract.js';
import { asFault, resolveResources, supported } from './common.js';
import { withAccount } from './gate.js';
import type { RuntimeRegistry } from './index.js';

export class LocalEngine implements Engine {
  readonly machine: string;
  readonly type: string;
  closing?: Promise<void>;
  private readonly off?: () => void;
  private disabled?: DriverProbe['disabled'];

  constructor(readonly registry: RuntimeRegistry, readonly adapter: EngineAdapter) {
    this.type = adapter.type;
    this.machine = registry.machine;
    this.off = adapter.watchAccounts?.(() => {
      registry.notify({ kind: 'accounts', type: this.type, machine: this.machine });
    });
  }

  check() {
    if (this.closing) throw fault('ENGINE_UNAVAILABLE', '引擎已注销');
  }

  unregister() {
    return this.closing ??= Promise.resolve().then(() => {
      this.off?.();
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

  async account(explicit?: AccountRef, o: Pick<OpenSession, 'kind' | 'cwd'> | { cwd?: string } = {}) {
    this.check();
    const id = explicit ? explicit.accountId : await this.adapter.defaultAccount(o);
    if (id === null) throw fault('ACCOUNT_UNAVAILABLE', '没有可用的默认账号');
    const found = (await this.accounts()).find((a) => a.ref.accountId === id);
    if (!found || found.ref.type !== this.type || found.ref.machine !== this.machine
        || (explicit && (explicit.type !== this.type || explicit.machine !== this.machine))) {
      throw fault('ACCOUNT_NOT_FOUND', '指定账号不存在');
    }
    if (found.state !== 'ready') throw fault('ACCOUNT_UNAVAILABLE', '指定账号不可用');
    if (this.registry.placement.egress(found.ref).state !== 'idle') this.registry.placement.check(found.ref);
    return found.ref;
  }

  async models(o?: { account?: AccountRef }) {
    const ref = await this.account(o?.account);
    return withAccount(this.registry.gate, ref, '查询模型', async () => {
      const { driver, account } = await this.registry.placement.driver(ref);
      return driver.models(account);
    });
  }

  async quota(a?: AccountRef) {
    const ref = await this.account(a);
    if (!this.has('quota')) return null;
    return withAccount(this.registry.gate, ref, '查询额度', async () => {
      const { driver, account } = await this.registry.placement.driver(ref);
      const windows = await driver.quota?.(account);
      return windows ? { account: ref, windows, asOf: Date.now() } : null;
    });
  }

  request(o: Omit<OpenSession, 'parent'> & { account: AccountRef }): ResourceRequest {
    return { type: this.type, accountId: o.account.accountId, cwd: o.cwd, sessionId: o.sessionId,
      kind: o.kind ?? 'chat', policy: o.resources, systemPrompt: o.systemPrompt,
      ephemeral: !!o.ephemeral, unattended: !!o.unattended };
  }

  private async scope(scope: ResourceScope, inventory = false) {
    this.check();
    const session = scope.sessionId ? await this.registry.session(scope.sessionId) : undefined;
    if (session && session.engine !== this) throw fault('SESSION_NOT_FOUND', '会话不属于此引擎');
    const ref = await this.account(session?.record.account ?? scope.account, { cwd: scope.cwd });
    const request = this.request(session?.record ?? { cwd: scope.cwd ?? '', account: ref });
    request.paths = session?.paths;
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
    this.check();
    if (!o?.cwd?.trim() || o.sessionId === '') throw fault('INVALID_ARGUMENT', '缺少工作目录或会话 ID');
    const account = await this.account(o.account, { cwd: o.cwd, kind: o.kind ?? 'chat' });
    return withAccount(this.registry.gate, account, '登记会话', async () => {
      const { driver, account: site, paths } = await this.registry.placement.driver(account);
      const probe = await driver.probe();
      if (!probe.available) throw fault('ENGINE_UNAVAILABLE', probe.reason ?? '引擎不可用');
      this.disabled = probe.disabled;
      if (this.registry.placement.resolve(account).mode === 'host') this.registry.options.onProbe?.(this.type, probe);
      // Claude 一次性任务沿用旧调用方指定的完整模型名，菜单不完整时由 CLI 校验。
      // 已指定模型的强度在运行器中按账号菜单选择，实际启动时适配器再次校验。
      let modelId: string;
      if (this.type === 'claude' && o.kind === 'oneshot' && o.ephemeral && o.unattended && o.model?.trim()) {
        modelId = o.model;
      } else {
        const models = await driver.models(site);
        const model = o.model === undefined ? models.find(m => m.isDefault) ?? models[0] : models.find(m => m.id === o.model);
        if (!model) throw fault('MODEL_UNAVAILABLE', '所选模型不可用');
        if (o.effort) supported(model.efforts.includes(o.effort));
        modelId = model.id;
      }
      if (o.effort) supported(this.has('effort'));
      const request = this.request({ ...o, account });
      const { mounts } = await resolveResources(this.registry.resources, { ...request, paths });
      this.registry.placement.check(account);
      return this.registry.add(this, { ...o, account, model: modelId }, {
        paths: paths && [{ host: o.cwd, guest: paths.toGuest(o.cwd) },
          ...mounts.map(({ host, guest }) => ({ host, guest }))],
      });
    });
  }
}
