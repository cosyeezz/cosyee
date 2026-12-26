// Kiro 服务总入口：组合 KiroEngine、KiroProxyManager（内置 kiro.rs 单实例）、KiroAccountAdmin、KiroLogin，对接 HTTP 路由与 server.ts 生命周期。
// kiro.rs 装好且没被手动停止时随 cosyee 启动，退出时一起停。
import path from 'node:path';
import type { AccountKiroInfo, AccountLogin, ApiModelListing, ApiModelMap, ComponentService, KiroBalance, KiroCredentialState, KiroLoginStatus, KiroServiceStatus, KiroStatus } from '@cosyee/shared';
import { fault } from '../engine/contract.js';
import type { AccountDatabase } from '../accounts/database.js';
import type { AdapterInspection, AdapterLoginContext, AdapterLoginHandle } from '../accounts/types.js';
import { isIsolatedDir } from '../accounts/isolated.js';
import { hashEmail, lstat } from '../accounts/fs.js';
import { KiroAttempt } from './loginAttempt.js';
import { hasKiroCredential, isLegacyKiro, isVmKiro, kiroEmail, KIRO_DB_FILE, readApiConfig } from '../accounts/api-config.js';
import { OBSERVATION_TTL_MS } from '../accounts/account-observation.js';
import { RunningError } from '../accounts/index.js';
import { cosyeeHome } from '../paths.js';
import { HttpError } from '../workspaces.js';
import { KiroEngine, type KiroEngineOptions } from './engine.js';
import { KiroLogin, type KiroAccountHooks, type KiroLoginOptions, type StartKiroLoginOpts } from './login.js';
import { KIRO_PROXY_FAILED, KiroProxyManager, type KiroProxyOptions } from './proxy.js';
import { KIRO_ENGINE_MISSING } from './sanitize.js';
import { KiroAccountAdmin, type KiroAccountAdminOptions } from './service-admin.js';
import { KiroTailnetKey } from './tailnet.js';
import { KiroVmLogin, type KiroVmAccountHooks, type KiroVmLoginBridge } from './vmLogin.js';
import { delegateQuota } from '../delegate/quota.js';

type RuntimeTarget = { id: string; generation: number };
type BalanceSlot = {
  generation: number | undefined;
  sample: { value: KiroBalance; fetchedAt: number; epoch: number } | null;
  failed: boolean;
};
type ConfigObservation = { dir: string; generation: number; legacy: boolean | undefined; at: number };
type ConfirmedCredential = Exclude<KiroCredentialState, 'unknown'>;
type CredentialObservation = {
  dir: string; generation: number; epoch: number; at: number; credential: ConfirmedCredential;
  reason?: 'QuotaExceeded' | 'TooManyFailures';
};

const PLACE_MISMATCH = '账号目录与运行位置不符';

export interface KiroServiceAccounts extends KiroAccountHooks {
  placeOf?(id: string): 'host' | 'vm' | null | undefined;
  /** 门面提交必须与迁移使用同一账号库。 */
  accountDb?: AccountDatabase;
  loginCommitted?(id: string, relogin: boolean): void;
  /** 全部 Kiro 账号的 { id, dir, label } 列表 */
  listKiroAccounts(): Array<{ id: string; dir: string; label: string }>;
  /** 写入时原子复核账号、代次及未手工定制；仅实际变更返回 true。 */
  applyAutoModelMap?(accountId: string, models: ApiModelMap, generation?: number): boolean | Promise<boolean>;
  modelsChanged?(accountId: string): void;
  /** 账号显示用的信息（邮箱）变了后调用（刷新列表） */
  infoChanged?(accountId: string, generation?: number): void;
  /** 不带目标表示代理运行态变化，只失效内存中的 Kiro 行。 */
  runtimeChanged?(targets?: ReadonlyArray<RuntimeTarget>): void;
}

export interface KiroServiceOptions {
  accounts: KiroServiceAccounts;
  engine?: Omit<KiroEngineOptions, 'hasKiroAccounts' | 'onUpgraded'>;
  proxy?: Omit<KiroProxyOptions, 'engine' | 'dataDir' | 'listKiroAccounts'>;
  admin?: Omit<KiroAccountAdminOptions, 'onModelsChanged' | 'onInfoChanged' | 'generation' | 'isCurrent'>;
  login?: Omit<KiroLoginOptions, 'engine' | 'admin' | 'accounts' | 'onReloginCommitted'>;
  /** 虚拟机模式：账号由虚拟机里的官方 CLI 登录和使用，本机 kiro.rs 不下载、不启动、不请求 */
  vm?: KiroVmLoginBridge & {
    createPending: KiroVmAccountHooks['createPending'];
    startTimeoutMs?: number;
    loginTimeoutMs?: number;
  };
  /** 凭据状态有效期（ms），默认 30 秒；读取不会触发刷新。 */
  credentialsTtlMs?: number;
}

export class KiroService {
  readonly engine: KiroEngine;
  readonly proxy: KiroProxyManager;
  readonly admin: KiroAccountAdmin;
  readonly login: KiroLogin;
  private readonly vmLogin?: KiroVmLogin;
  private readonly attempts = new Set<KiroAttempt>();
  /** tailnet 内其它设备访问用的客户端 Key */
  readonly tailnetKey: KiroTailnetKey;
  private readonly accounts: KiroServiceAccounts;
  /** 原址观察和服务凭据各自计时；任一刷新都不能给另一份结果续期。 */
  private readonly configs = new Map<string, ConfigObservation>();
  private readonly creds = new Map<string, CredentialObservation>();
  /** 只有最近一批确认的行仍可能新鲜；失败或过期只撤下当前值，不改写历史时间。 */
  private readonly fresh = new Map<string, number>();
  private freshUntil = 0;
  /** 原址 TTL 固定，复核时移到队尾；只需查看队首和当前凭据批次。 */
  private readonly configDeadlines = new Map<string, number>();
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private expiryAt = Infinity;
  private epoch = 0;
  private disposed = false;
  private readonly unsubscribeProxy: () => void;
  /** 最近成功样本保留原时间；只有最新发起的查询有权更新该账号的当前状态。 */
  private readonly balances = new Map<string, BalanceSlot>();
  private readonly balanceNow: () => number;
  private credsLoading: Promise<void> | null = null;
  private readonly loadingTargets = new Map<string, { dir: string; generation: number }>();
  private readonly credsTtlMs: number;

  constructor(opts: KiroServiceOptions) {
    this.accounts = opts.accounts;
    this.balanceNow = opts.proxy?.now ?? (() => Date.now());
    this.credsTtlMs = Math.min(opts.credentialsTtlMs ?? 30_000, OBSERVATION_TTL_MS);
    this.engine = new KiroEngine({
      ...opts.engine,
      hasKiroAccounts: () => this.hostAccounts().length > 0,
      onUpgraded: () => {
        if (this.disposed) return;
        // 没有执行中的 Kiro 会话就用新引擎重启服务；首次装好（还没在跑）就直接启动
        if (this.proxy.isRunning()) void this.proxy.restartIdle(() => this.busySessionCount() > 0).catch(() => undefined);
        else this.autoStart();
      },
    });
    const rootDir = () => (opts.engine?.rootDir ? opts.engine.rootDir() : path.join(cosyeeHome(), 'kiro-rs'));
    this.proxy = new KiroProxyManager({
      ...opts.proxy,
      engine: this.engine,
      dataDir: () => path.join(rootDir(), 'service'),
      listKiroAccounts: () => this.hostAccounts(),
    });
    this.tailnetKey = new KiroTailnetKey(this.proxy, () => path.join(rootDir(), 'service'));
    const accounts = this.accounts;
    this.admin = new KiroAccountAdmin(this.proxy, {
      ...opts.admin,
      generation: accounts.generation?.bind(accounts),
      isCurrent: (id, dir) => !this.isLoggingIn(id) && accounts.existingKiroDir(id) === dir,
      applyAutoModelMap: accounts.applyAutoModelMap?.bind(accounts) ?? opts.admin?.applyAutoModelMap,
      onModelsChanged: (id) => accounts.modelsChanged?.(id),
      onInfoChanged: (id, generation) => accounts.infoChanged?.(id, generation),
    });
    this.login = new KiroLogin({
      ...opts.login, engine: this.engine, admin: this.admin, accounts,
      onReloginCommitted: id => this.forgetRuntime(id),
    });
    if (opts.vm) {
      const { createPending, startTimeoutMs, loginTimeoutMs, ...bridge } = opts.vm;
      this.vmLogin = new KiroVmLogin({
        accounts: Object.assign(Object.create(accounts) as KiroServiceAccounts, { createPending }),
        vm: bridge, onReloginCommitted: id => this.forgetRuntime(id), startTimeoutMs, loginTimeoutMs,
      });
    }
    this.unsubscribeProxy = this.proxy.subscribeState(() => {
      this.invalidateCredentials();
      this.accounts.runtimeChanged?.();
    });
    // Kiro 委派被 kiro.rs 拒绝（原因说不准）时重读一次凭据状态：额度用完的话 noteKiroCredential 会记下来
    delegateQuota.setKiroRefresher(this.refreshCredsForQuota);
  }

  /** 服务启动时调用：没装 kiro.rs 但有 Kiro 账号时后台下载；装了且没被手动停止就启动服务 */
  init(): void {
    this.vmLogin?.recover(this.accounts.listKiroAccounts().filter(a => isIsolatedDir(a.dir, 'kirocli')));
    if (!this.hostAccounts().length) return;
    this.engine.maybeAutoInstall();
    this.autoStart();
  }

  private autoStart(): void {
    if (!this.hostAccounts().length) return;
    if (!this.engine.isEnabled() || !this.engine.binaryPath()) return;
    void this.proxy.start().then(() => this.loadCredentials(), () => undefined);
  }

  serviceStatus(): KiroServiceStatus {
    const list = this.hostAccounts();
    const svc = this.proxy.serviceState();
    return {
      enabled: this.engine.isEnabled(),
      accounts: list.length,
      running: svc.proxy === 'starting' || svc.proxy === 'ready' ? 1 : 0,
      failed: svc.proxy === 'failed' ? 1 : 0,
      busySessions: this.busySessionCount(),
      outdated: this.proxy.isOutdated() ? 1 : 0,
      usable: this.usableCount(list),
    };
  }

  /** 组件列表里 kiro.rs 一行的服务状态 */
  componentService(): ComponentService {
    const list = this.hostAccounts();
    const { proxy } = this.proxy.serviceState();
    return {
      state: proxy,
      error: proxy === 'failed' ? KIRO_PROXY_FAILED : null,
      enabled: this.engine.isEnabled(),
      outdated: this.proxy.isOutdated(),
      port: this.proxy.port(),
      accounts: { total: list.length, usable: this.usableCount(list) },
    };
  }

  private usableCount(list: Array<{ id: string; dir: string }>): number {
    return list.filter((a) => this.accountState(a.id, a.dir).credential === 'ok').length;
  }

  private cancelExpiry(): void {
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = undefined;
    this.expiryAt = Infinity;
  }

  /** 两类到期合用一个本地通知。回调只消费内存中的到期项，不查库或刷新。 */
  private scheduleExpiry(): void {
    if (this.disposed) return;
    const at = Math.min(this.fresh.size ? this.freshUntil : Infinity, this.configDeadlines.values().next().value ?? Infinity);
    if (at === this.expiryAt) return;
    this.cancelExpiry();
    if (at === Infinity) return;
    const timer = setTimeout(() => {
      if (this.expiry !== timer) return;
      this.expiry = undefined;
      this.expiryAt = Infinity;
      const now = Date.now();
      const targets: RuntimeTarget[] = [];
      for (const [id, deadline] of this.configDeadlines) {
        if (deadline > now) break;
        this.configDeadlines.delete(id);
        const cfg = this.configs.get(id);
        if (!cfg) continue;
        this.configs.delete(id);
        this.fresh.delete(id);
        targets.push({ id, generation: cfg.generation });
      }
      if (now >= this.freshUntil) {
        for (const [id, generation] of this.fresh) targets.push({ id, generation });
        this.fresh.clear();
      }
      this.scheduleExpiry();
      if (targets.length) this.accounts.runtimeChanged?.(targets);
    }, Math.max(0, at - Date.now()));
    this.expiryAt = at;
    this.expiry = timer;
    timer.unref?.();
  }

  private forgetRuntime(id: string): void {
    this.balances.delete(id);
    this.forgetObservation(id);
    this.scheduleExpiry();
  }

  private forgetObservation(id: string): void {
    this.creds.delete(id);
    this.configs.delete(id);
    this.configDeadlines.delete(id);
    this.loadingTargets.delete(id);
    this.fresh.delete(id);
  }

  private invalidateCredentials(): void {
    this.epoch++;
    this.cancelExpiry();
    this.fresh.clear();
    this.creds.clear();
    this.credsLoading = null;
    this.loadingTargets.clear();
    this.scheduleExpiry();
  }

  private confirmedAt(id: string, dir: string, generation: number, now: number): CredentialObservation | undefined {
    const c = this.creds.get(id);
    if (c && c.epoch === this.epoch && c.generation === generation && c.dir === dir
      && now >= c.at && this.proxy.isRunning() && !this.isLoggingIn(id)) return c;
    return undefined;
  }

  private isFresh(id: string, c: CredentialObservation, now: number): boolean {
    return this.fresh.get(id) === c.generation && now - c.at < this.credsTtlMs;
  }

  /** 只读本进程内的观察；页面读取绝不触发文件、账号库或 Admin 查询。 */
  peekAccountState(id: string, generation: number): {
    proxy: AccountKiroInfo['proxy']; credential: KiroCredentialState; legacy?: boolean;
    lastCredential?: { state: ConfirmedCredential; at: number };
  } {
    const proxy = this.disposed ? 'stopped' : this.proxy.serviceState().proxy;
    const cfg = this.configs.get(id);
    const now = Date.now();
    if (!cfg || cfg.generation !== generation || cfg.legacy === undefined || now < cfg.at || now - cfg.at >= OBSERVATION_TTL_MS) {
      return { proxy, credential: 'unknown' };
    }
    const c = !cfg.legacy && proxy === 'ready' ? this.confirmedAt(id, cfg.dir, generation, now) : undefined;
    if (!c) return { proxy, credential: 'unknown', legacy: cfg.legacy };
    return this.isFresh(id, c, now)
      ? { proxy, credential: c.credential, legacy: false }
      : { proxy, credential: 'unknown', legacy: false, lastCredential: { state: c.credential, at: c.at } };
  }

  /** 仅由单目标后台观察播种。失效或更换原址时，连同在途结果一起作废。 */
  noteAccountConfig(id: string, dir: string, generation: number, legacy: boolean | undefined): void {
    if (this.disposed || this.isLoggingIn(id) || this.accounts.generation?.(id) !== generation) return;
    if ((this.configs.get(id)?.generation ?? -1) > generation) return;
    const changed = this.seedConfig(id, dir, generation, legacy, Date.now());
    this.scheduleExpiry();
    if (changed) this.accounts.runtimeChanged?.([{ id, generation }]);
  }

  private seedConfig(id: string, dir: string, generation: number, legacy: boolean | undefined, at: number): boolean {
    const old = this.configs.get(id);
    this.configs.set(id, { generation, dir, legacy, at });
    this.configDeadlines.delete(id);
    if (legacy !== undefined) this.configDeadlines.set(id, at + OBSERVATION_TTL_MS);
    const matches = (v?: { generation: number; dir: string }) => legacy === false && v?.generation === generation && v.dir === dir;
    if (!matches(this.creds.get(id))) {
      this.creds.delete(id);
      this.fresh.delete(id);
    }
    if (!matches(this.loadingTargets.get(id))) this.loadingTargets.delete(id);
    return !old || old.generation !== generation || old.dir !== dir || old.legacy !== legacy
      || at < old.at || at - old.at >= OBSERVATION_TTL_MS;
  }

  /** 兼容旧账号列表和委派调用；不再由读取发起刷新。只返回已知的固定原因码。 */
  accountState(accountId: string, dir: string): Pick<AccountKiroInfo, 'proxy' | 'error' | 'credential' | 'credentialReason'> {
    const { proxy } = this.proxy.serviceState();
    const svc = { proxy, error: proxy === 'failed' ? KIRO_PROXY_FAILED : null };
    const generation = this.accounts.generation?.(accountId);
    const now = Date.now();
    const c = svc.proxy === 'ready' && generation !== undefined
      ? this.confirmedAt(accountId, dir, generation, now) : undefined;
    if (!c || !this.isFresh(accountId, c, now)) return { ...svc, credential: 'unknown' };
    return { ...svc, credential: c.credential, ...(c.reason ? { credentialReason: c.reason } : {}) };
  }

  /** 只接收原代次、原 ID 且仍属于目标分组的凭据。 */
  loadCredentials(): Promise<void> {
    if (this.disposed || this.proxy.serviceState().proxy !== 'ready' || !this.proxy.isRunning()) return Promise.resolve();
    if (this.credsLoading) return this.credsLoading;
    const epoch = this.epoch;
    const targets = this.loadingTargets;
    const p = (async () => {
      for (const { id, dir } of this.hostAccounts()) {
        const generation = this.accounts.generation?.(id);
        const cfg = this.configs.get(id);
        if (generation === undefined || this.isLoggingIn(id) || (cfg?.generation === generation
          && (cfg.dir !== dir || cfg.legacy !== false))) continue;
        targets.set(id, { dir, generation });
      }
      const at = Date.now();
      // 不可核实的响应仅撤下旧状态，不能把失败当成空列表（missing）或给旧值续期。
      const rows = await this.admin.listCredentials().catch(() => null);
      const now = Date.now();
      if (this.disposed || epoch !== this.epoch || now < at || now - at >= this.credsTtlMs
        || this.proxy.serviceState().proxy !== 'ready' || !this.proxy.isRunning()) return;
      const list = rows && new Map(rows.map(c => [c.id, c]));
      const changed: RuntimeTarget[] = [];
      // 原列表可能因私有配置缺失而少行；只淘汰缓存，不补扫目录或猜测已删除。
      for (const [id, old] of this.creds) {
        if (targets.has(id)) continue;
        this.forgetObservation(id);
        if (!this.isLoggingIn(id) && this.accounts.generation?.(id) === old.generation) {
          changed.push({ id, generation: old.generation });
        }
      }
      for (const [id, { dir, generation }] of targets) {
        if (this.isLoggingIn(id) || this.accounts.generation?.(id) !== generation) {
          this.forgetObservation(id);
          continue;
        }
        const previous = this.confirmedAt(id, dir, generation, now);
        const old = previous && this.isFresh(id, previous, now) ? previous.credential : 'unknown';
        const wasFresh = this.fresh.delete(id);
        let current = false;
        try { current = this.accounts.existingKiroDir(id) === dir; } catch { /* 原址无法核实 */ }
        if (!current) {
          this.forgetObservation(id);
          if (previous) changed.push({ id, generation });
          continue;
        }
        if (!list) {
          if (wasFresh && previous) changed.push({ id, generation });
          continue;
        }
        // 复用原有的单次原址读取播种；和凭据变化合并为同一个目标通知。
        const meta = readApiConfig(dir)?.kiro;
        const configChanged = this.seedConfig(id, dir, generation, meta && isLegacyKiro(meta), now);
        if (!meta || !hasKiroCredential(meta)) {
          if (configChanged) changed.push({ id, generation });
          continue;
        }
        const c = list.get(meta.credentialId);
        const next: CredentialObservation = { dir, generation, at: now, epoch, credential: 'missing' };
        if (c && Array.isArray(c.groups) && c.groups.includes(id)) {
          if (c.groups.length !== 1 || typeof c.disabled !== 'boolean') {
            if (configChanged || wasFresh) changed.push({ id, generation });
            continue;
          }
          if (c.disabled) {
            next.credential = c.disabledReason === 'QuotaExceeded' ? 'quota' : 'disabled';
            if (c.disabledReason === 'QuotaExceeded' || c.disabledReason === 'TooManyFailures') next.reason = c.disabledReason;
          } else next.credential = 'ok';
        }
        if (configChanged || old !== next.credential) changed.push({ id, generation });
        this.creds.set(id, next);
        this.fresh.set(id, generation);
        try { delegateQuota.noteKiroCredential(id, next.credential); } catch { /* ignore */ }
      }
      this.freshUntil = now + this.credsTtlMs;
      this.scheduleExpiry();
      if (changed.length) this.accounts.runtimeChanged?.(changed);
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.credsLoading === p) {
          this.credsLoading = null;
          targets.clear();
        }
      });
    this.credsLoading = p;
    return p;
  }

  private isolated(dir: string | null | undefined): boolean {
    return isIsolatedDir(dir, 'kirocli');
  }

  private hostAccounts() {
    return this.accounts.listKiroAccounts().filter(a => !this.isolated(a.dir) && (!this.accounts.placeOf || this.accounts.placeOf(a.id) === 'host'));
  }

  private currentLogin() {
    const host = this.login.currentLogin();
    const vm = this.vmLogin?.currentLogin();
    return vm && (vm.status === 'starting' || vm.status === 'waiting') ? vm : host ?? vm ?? null;
  }

  status(): KiroStatus {
    return {
      service: this.serviceStatus(),
      imports: this.login.importsStatus(),
      login: this.currentLogin(),
    };
  }

  /** 只供登录弹窗：续接不读盘；其余情况不经服务统计或组件探测。 */
  loginStatus(place: 'host' | 'vm' = 'host'): KiroLoginStatus {
    try {
      const login = this.currentLogin();
      if (login?.status === 'starting' || login?.status === 'waiting') return { login: { ...login } };
      if (place === 'vm') {
        return { login: null, enabled: true, imports: { kiroIde: false, kiroCli: false }, installed: true, job: null, vm: true };
      }
      const { source, build } = this.engine.status();
      return {
        login: null,
        enabled: this.engine.isEnabled(),
        imports: this.login.importsStatus(),
        installed: source !== 'none',
        job: build.state === 'running' || build.state === 'failed' ? build.state : null,
      };
    } catch {
      throw new HttpError(500, '无法读取 Kiro 登录状态');
    }
  }

  /** 打开总开关并启动服务（等就绪；失败抛错，原因也记在服务状态里） */
  async startService(): Promise<void> {
    this.assertHost();
    if (!this.engine.binaryPath()) throw new HttpError(409, KIRO_ENGINE_MISSING);
    this.engine.setEnabled(true);
    await this.proxy.start({ force: true });
    await this.loadCredentials();
  }

  private assertHost(): void {
    if (!this.hostAccounts().length) throw new HttpError(409, '尚未添加本机 Kiro 账号');
  }

  private assertNetwork(id: string): void {
    const blocked = this.accounts.hostBlocked?.(id);
    if (blocked) throw new HttpError(409, blocked);
  }

  private checkBusy(force: boolean, what: string): void {
    const busy = this.busySessionCount();
    if (busy > 0 && !force) throw new RunningError(busy, `有 ${busy} 个 Kiro 会话正在执行，${what}会中断它们`);
  }

  /** 关闭总开关（持久化）并停止服务；有执行中的 Kiro 会话且没带 force 时抛 RunningError(409) */
  async stopService(force: boolean): Promise<void> {
    this.assertHost();
    this.checkBusy(force, '停止服务');
    this.engine.setEnabled(false);
    await this.proxy.stop();
  }

  /** 用当前引擎重启服务；有执行中的 Kiro 会话且没带 force 时抛 RunningError(409) */
  async restartService(force: boolean): Promise<void> {
    this.assertHost();
    if (!this.engine.binaryPath()) throw new HttpError(409, KIRO_ENGINE_MISSING);
    this.checkBusy(force, '重启服务');
    this.engine.setEnabled(true);
    await this.proxy.stop();
    await this.proxy.start({ force: true });
    await this.loadCredentials();
  }

  isLoggingIn(accountId: string): boolean {
    return this.login.isLoggingIn(accountId) || !!this.vmLogin?.isLoggingIn(accountId);
  }

  /** 账号登记的运行位置；没选或与目录不一致时报错 */
  private placeFor(id: string, dir: string): 'host' | 'vm' {
    const actual = this.isolated(dir) ? 'vm' : 'host';
    const place = this.accounts.placeOf ? this.accounts.placeOf(id) : actual;
    if (place === null) throw new HttpError(409, '请先选择运行位置');
    if (place !== undefined && place !== actual) throw new HttpError(409, PLACE_MISMATCH);
    return actual;
  }

  reloginProblem(id: string): string | null {
    try {
      const dir = this.accounts.existingKiroDir(id);
      const meta = readApiConfig(dir)?.kiro;
      if (!meta) return 'Kiro 账号配置不存在，请重新添加';
      if (this.placeFor(id, dir) !== (isVmKiro(meta) ? 'vm' : 'host')) return PLACE_MISMATCH;
      return null;
    } catch (e) { return e instanceof HttpError && e.status === 409 ? e.message : 'Kiro 账号目录不可用，请重新添加'; }
  }

  async inspectAccountDir(dir: string, place: AdapterLoginContext['route']['place']): Promise<AdapterInspection> {
    const cfg = readApiConfig(dir);
    const meta = cfg?.kiro;
    const loggedIn = !!meta && (isVmKiro(meta)
      ? place === 'vm' && !!meta.loggedIn && !!lstat(path.join(dir, KIRO_DB_FILE))?.isFile()
      : place === 'host' && hasKiroCredential(meta) && !!cfg.apiKey);
    const emailHint = loggedIn ? kiroEmail(meta) : undefined;
    return { loggedIn, identityHash: hashEmail(emailHint), emailHint };
  }

  async beginAccountLogin(ctx: AdapterLoginContext): Promise<AdapterLoginHandle> {
    ctx.signal.throwIfAborted();
    if (this.login.busy() || this.vmLogin?.active()) throw fault('CONFLICT', '已有一个登录正在进行，请完成或取消后再试', { retryable: true });
    const db = this.accounts.accountDb;
    if (!db) throw new Error('Kiro 登录未接入账号库');
    const committed = this.accounts.loginCommitted;
    if (!committed) throw new Error('Kiro 登录未接入提交通知');
    const driver = ctx.route.place === 'vm' ? this.vmLogin : this.login;
    if (!driver) throw new HttpError(409, '虚拟机不可用');
    const relogin = ctx.mode === 'relogin';
    const attempt = new KiroAttempt(ctx, db, () => committed.call(this.accounts, ctx.accountId, relogin));
    let method = ctx.method;
    let region = ctx.extra?.region;
    let startUrl = ctx.extra?.startUrl;
    if (ctx.mode === 'relocate') {
      const origin = ctx.originAccountId && db.get({ family: 'claude', id: ctx.originAccountId });
      if (!origin || origin.api?.kind !== 'kiro') throw new HttpError(409, '原账号已变化');
      const meta = origin.dir ? readApiConfig(origin.dir)?.kiro : undefined;
      method ??= origin.api.kiroMethod ?? meta?.method;
      if (!method || (ctx.route.place === 'vm' && !['google', 'github', 'builderId', 'idc'].includes(method))) {
        throw new HttpError(400, '请选择目标位置支持的登录方式：Google、GitHub、Builder ID 或企业登录');
      }
      if (method === 'apiKey' && !ctx.apiKey?.trim()) throw new HttpError(400, '请选择密钥登录并重新填写密钥');
      if (method === 'idc') {
        if (meta?.method === 'idc' && !('legacyPort' in meta)) {
          region ??= meta.region;
          startUrl ??= meta.startUrl;
        }
        if (typeof region !== 'string' || !region.trim() || typeof startUrl !== 'string' || !startUrl.trim()) {
          throw new HttpError(400, '请选择企业登录并填写企业地址和地区');
        }
      }
    }
    const handle = driver.begin(attempt, { method, label: ctx.label, accountId: relogin ? ctx.accountId : undefined,
      apiKey: ctx.apiKey, region, startUrl });
    this.attempts.add(attempt);
    const release = () => this.attempts.delete(attempt);
    void attempt.ended.then(release, release);
    return handle;
  }

  startLogin(opts: StartKiroLoginOpts & { place?: unknown }): AccountLogin {
    if (this.login.busy() || this.vmLogin?.active()) throw new HttpError(409, '已有一个登录正在进行');
    const place = typeof opts.accountId === 'string'
      ? this.placeFor(opts.accountId, this.accounts.existingKiroDir(opts.accountId))
      : opts.place;
    if (place !== 'vm') return this.login.startLogin(opts);
    if (!this.vmLogin) throw new HttpError(503, '虚拟机引擎不可用');
    return this.vmLogin.startLogin(opts);
  }

  getLogin(loginId: string): AccountLogin {
    return this.vmLogin?.currentLogin()?.loginId === loginId ? this.vmLogin.getLogin(loginId) : this.login.getLogin(loginId);
  }

  submitLoginCallback(loginId: string, url: unknown): void {
    if (this.vmLogin?.currentLogin()?.loginId === loginId) throw new HttpError(409, '虚拟机里的登录不需要提交回调链接');
    this.login.submitCallback(loginId, url);
  }

  cancelLogin(loginId: string): void {
    if (this.vmLogin?.currentLogin()?.loginId === loginId) this.vmLogin.cancelLogin(loginId);
    else this.login.cancelLogin(loginId);
  }

  private balanceGeneration(id: string): number | undefined | null {
    if (this.disposed || this.isLoggingIn(id)) return null;
    // undefined 仅用于没有代次钩子的旧调用方；已接入时查不到有效代次一律拒绝。
    return this.accounts.generation ? this.accounts.generation(id) ?? null : undefined;
  }

  async balance(accountId: string): Promise<KiroBalance> {
    this.assertHost();
    this.assertNetwork(accountId);
    const generation = this.balanceGeneration(accountId);
    if (generation === null) throw new HttpError(409, '账号状态已变化');
    const previous = this.balances.get(accountId);
    const slot: BalanceSlot = previous && previous.generation === generation
      ? { ...previous } : { generation, sample: null, failed: false };
    this.balances.set(accountId, slot);
    const startedAt = this.balanceNow();
    const epoch = this.epoch;
    const ready = this.proxy.serviceState().proxy === 'ready' && this.proxy.isRunning();
    let value: KiroBalance;
    try {
      const dir = this.accounts.existingKiroDir(accountId);
      value = await this.admin.balance(dir, accountId);
    } finally {
      // 槽位按请求替换；过时的成功或失败都不能改变后发请求的结果。
      slot.failed = true;
      if (this.balances.get(accountId) !== slot || this.balanceGeneration(accountId) !== generation) {
        throw new HttpError(409, '账号状态已变化');
      }
    }
    const fetchedAt = this.balanceNow();
    if ((ready && (this.epoch !== epoch || this.proxy.serviceState().proxy !== 'ready' || !this.proxy.isRunning()))
      || !Number.isSafeInteger(startedAt) || startedAt <= 0 || !Number.isSafeInteger(fetchedAt)
      || fetchedAt < startedAt || fetchedAt - startedAt >= OBSERVATION_TTL_MS
      || (slot.sample && fetchedAt < slot.sample.fetchedAt)) throw new HttpError(409, '账号状态已变化');
    // 按需启动前无法确认代理轮次，保留原直接查询和历史，不能当作同轮快照。
    const { subscription, used, limit, resetsAt } = value;
    slot.sample = { value: { subscription, used, limit, resetsAt }, fetchedAt, epoch };
    slot.failed = !ready;
    return value;
  }

  /** 读取最近一次成功查询到的余额缓存（不发起远端请求） */
  cachedBalance(accountId: string): KiroBalance | null {
    const slot = this.balances.get(accountId);
    return slot?.sample && this.balanceGeneration(accountId) === slot.generation ? { ...slot.sample.value } : null;
  }

  /** 只核对目标代次、代理内存态与原采样时间，不补查余额或续期。 */
  currentBalance(id: string): { value: KiroBalance; fetchedAt: number } | null {
    const slot = this.balances.get(id);
    if (!slot?.sample || slot.failed || this.disposed || slot.generation === undefined
      || !Number.isSafeInteger(slot.generation) || slot.generation < 1) return null;
    const { value, fetchedAt, epoch } = slot.sample;
    const now = this.balanceNow();
    if (!Number.isSafeInteger(now) || now < fetchedAt || now - fetchedAt >= OBSERVATION_TTL_MS
      || (value.resetsAt !== null && (!Number.isSafeInteger(value.resetsAt) || value.resetsAt <= now))
      || epoch !== this.epoch || this.proxy.serviceState().proxy !== 'ready' || !this.proxy.isRunning()) return null;
    try {
      if (this.balanceGeneration(id) !== slot.generation) return null;
    } catch {
      return null;
    }
    return { value: { ...value }, fetchedAt };
  }

  /** 内置 kiro.rs 服务的管理页面地址与密钥（按需启动服务并等就绪）；全部账号共用一个管理页面 */
  adminAccess(): Promise<{ url: string; key: string }> {
    return this.proxy.adminEndpoint();
  }

  /** 重新拉取账号的模型列表并写回映射（失败保留旧映射）；映射变化时通知账号重置 */
  async refreshModels(accountId: string): Promise<boolean> {
    this.assertNetwork(accountId);
    return this.admin.refreshModels(accountId, this.accounts.existingKiroDir(accountId));
  }

  /** 账号可用的模型列表（映射表下拉用） */
  async modelList(accountId: string): Promise<ApiModelListing> {
    this.assertNetwork(accountId);
    return this.admin.listModels(this.accounts.existingKiroDir(accountId));
  }

  /** 兼容软移除通知：只丢弃内存缓存，绝不操作服务和账号目录。 */
  async removeAccount(accountId: string, _dir: string): Promise<void> {
    this.forgetRuntime(accountId);
  }

  /** 仅由独占墓碑清理调用，目录及最终提交归清理协调器。 */
  async cleanupRemoved(accountId: string, dir: string, recheck: () => void): Promise<'clean' | 'retry'> {
    const meta = readApiConfig(dir)?.kiro;
    if (meta && isVmKiro(meta)) {
      recheck();
      await this.removeAccount(accountId, dir);
      return 'clean';
    }
    // 清理本机凭据要启动 kiro.rs，留到本机模式再做

    const result = await this.admin.cleanupRemoved(accountId, dir, recheck);
    if (result === 'clean') await this.removeAccount(accountId, dir);
    return result;
  }

  private busySessionCount(): number {
    return this.hostAccounts().reduce((n, a) => n + this.accounts.running(a.id), 0);
  }

  private readonly refreshCredsForQuota = (): void => {
    if (this.proxy.serviceState().proxy === 'ready') void this.loadCredentials();
  };

  private disposeRuntime(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeProxy();
    this.invalidateCredentials();
    this.configs.clear();
    this.configDeadlines.clear();
    this.balances.clear();
    delegateQuota.unsetKiroRefresher(this.refreshCredsForQuota);
    for (const attempt of this.attempts) void attempt.cancel();
    this.engine.dispose();
    this.login.dispose();
    this.vmLogin?.dispose();
  }

  /** 优雅关闭：中止编译 / 登录、停止全部代理 */
  async dispose(): Promise<void> {
    this.disposeRuntime();
    await Promise.allSettled([...this.attempts].map(attempt => attempt.ended));
    await this.proxy.stop();
  }

  /** 进程 exit 钩子里的同步强杀 */
  disposeSync(): void {
    this.disposeRuntime();
    this.proxy.killSync();
  }
}

export { KiroAccountAdmin, KiroEngine, KiroLogin, KiroProxyManager };
export { KIRO_ENGINE_MISSING, KIRO_SERVICE_STOPPED } from './sanitize.js';
