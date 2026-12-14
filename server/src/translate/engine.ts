// 翻译引擎管理器：按全局翻译设置保持一个待命的翻译运行器（claude / pi 是预启动的单次进程，用完换新的），
// 请求到来时直接占用待命运行器；占用中再来请求就另起临时运行器，互不串流。
import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import { DEFAULT_TRANSLATE_CONFIG, copyTranslateConfig, type CachePoint, type DelegateEffort, type Effort, type LedgerAccountKind, type LedgerBackend, type TranslateConfig, type TranslateLang, type TranslateEngineStatus, type TranslateRoute, type TranslateState } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';

/** 用量点所属的后端与账号（运行器知道时给出；账号类型缺省由服务层按后端 / 账号解析） */
export interface TranslateUsageMeta {
  backend: LedgerBackend;
  account?: string;
  accountKind?: LedgerAccountKind;
}

export interface TranslateRun {
  images?: { mimeType: string; data: string }[];
  /** 目标语言 */
  lang: TranslateLang;
  /** 原文 */
  text: string;
  signal: AbortSignal;
  onDelta: (text: string) => void;
  /** 模型每上报一个用量点就回调（同 id 的点可能多次到达，后到的覆盖先到的）；取消 / 出错前已产生的用量也经此回调 */
  onUsage?: (point: CachePoint, meta: TranslateUsageMeta) => void;
}

export interface TranslateRunResult {
  text: string;
  /** 实际模型显示名（运行器知道时给出） */
  model?: string;
}

export interface TranslateRunner {
  /** true = 只能翻译一次（预启动的单次进程）：用完必须丢弃并换新的；false = 可重复使用（常驻池） */
  readonly oneShot: boolean;
  /** 模型显示名（已知时） */
  modelLabel?: string;
  /** 运行器用的账号 id（已知时；额度用尽换号按它排除） */
  readonly accountId?: string;
  /** 预热完成（进程已起好、可以收请求）；失败 reject 原因 */
  readonly ready: Promise<void>;
  /** 运行器意外结束（不是 dispose 引起）时 resolve 原因 */
  readonly exited: Promise<string>;
  run(r: TranslateRun): Promise<TranslateRunResult>;
  dispose(): void;
}

export interface TranslateCreateOptions {
  /** 不要用这些账号（本次请求里已因额度用尽失败过的） */
  exclude?: readonly string[];
  systemPrompt?: string;
  /** 直接发送原文，不套翻译消息模板 */
  rawMessage?: boolean;
  /** 缺省或 null 时用后端的最低档 */
  effort?: DelegateEffort | Effort | null;
}

export class NoTranslateAccountError extends Error {}

export interface TranslateRunnerFactory {
  /** 按路线选账号并立即开始预热；没有候选账号时抛 NoTranslateAccountError */
  create(route: TranslateRoute, opts?: TranslateCreateOptions): TranslateRunner;
}

/** 从候选账号（已按额度排好序）里取第一个没被排除的 */
export function pickAccount(ids: readonly string[], exclude?: readonly string[]): string | undefined {
  return exclude?.length ? ids.find((id) => !exclude.includes(id)) : ids[0];
}

/** 额度记忆（生产用 delegateQuota）：noteFailure 返回非 null 表示认出了额度用尽 */
export interface TranslateQuotaHooks {
  noteFailure(backend: string, accountId: string, model: string | null | undefined, message: string): unknown;
  noteSuccess(backend: string, accountId: string, model: string | null | undefined): void;
}

export interface TranslateEngineOptions {
  factory: TranslateRunnerFactory;
  /** 状态（含配置）变化时回调，用于广播 */
  onState?: (state: TranslateState) => void;
  now?: () => number;
  /** 日志（默认 console.log） */
  log?: (msg: string) => void;
  /** 待命进程意外退出后重启的退避（毫秒）：第 n 次失败等 min(max, base * 2^(n-1)) */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** 连续失败多少次后不再自动重启（等下次请求或配置变化再试） */
  maxAutoRestarts?: number;
  /** 额度记忆：翻译失败认出额度用尽时记下（之后选号排到最后）并换下一个账号重试 */
  quota?: TranslateQuotaHooks;
  /** 账号显示名（换号提示用；缺省显示 id） */
  accountLabel?: (backend: string, accountId: string) => string | null | undefined;
}

export interface TranslateEngineRequest extends Pick<TranslateRun, 'lang' | 'text' | 'signal' | 'onDelta' | 'onUsage'> {
  /** 额度用尽换号重试时回调提示文字（还没输出任何译文时才会换号） */
  onSwitch?: (message: string) => void;
}

export interface TranslateOutcome extends TranslateRunResult {
  /** 请求到达 → 首个 delta 的毫秒数；没有 delta 为 null */
  firstDeltaMs: number | null;
  totalMs: number;
}

interface Slot {
  runner: TranslateRunner;
  taken: boolean;
}

/** 一次翻译占用的运行器：待命的（slot）或临时起的（temp） */
interface Lease {
  runner: TranslateRunner;
  slot: Slot | null;
}

let translateEngineSequence = 0;

export class TranslateEngine {
  private config: TranslateConfig = copyTranslateConfig(DEFAULT_TRANSLATE_CONFIG);
  private status: TranslateEngineStatus = 'off';
  private error: string | undefined;
  private modelLabel: string | undefined;
  private standby: Slot | null = null;
  private gen = 0;
  private failures = 0;
  private readonly restartJobId = `session.translate.restart:${++translateEngineSequence}`;
  private restartPending = false;
  private disposed = false;
  private readonly temps = new Set<TranslateRunner>();
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly base: number;
  private readonly max: number;
  private readonly maxRestarts: number;

  constructor(private readonly o: TranslateEngineOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((m) => console.log(m));
    this.base = o.backoffBaseMs ?? 1000;
    this.max = o.backoffMaxMs ?? 30_000;
    this.maxRestarts = o.maxAutoRestarts ?? 5;
  }

  state(): TranslateState {
    return {
      config: copyTranslateConfig(this.config),
      status: this.status,
      ...(this.error ? { error: this.error } : {}),
      ...(this.modelLabel ? { modelLabel: this.modelLabel } : {}),
    };
  }

  /** 应用新设置：关掉旧待命进程，按新设置预热（warm=true 且选了路线时） */
  applyConfig(cfg: TranslateConfig): TranslateState {
    const prev = this.config;
    this.config = copyTranslateConfig(cfg);
    // 只改了目标语言：待命进程的系统提示与语言无关（语言写在每次的用户消息里），不必重启
    const sameEngine = prev.warm === cfg.warm
      && (prev.route === null ? cfg.route === null : cfg.route !== null
        && prev.route.backend === cfg.route.backend && prev.route.group === cfg.route.group && prev.route.model === cfg.route.model);
    if (sameEngine) {
      this.emit();
      return this.state();
    }
    this.reset();
    this.failures = 0;
    this.status = 'off';
    this.ensureStandby();
    this.emit();
    return this.state();
  }

  private reset(): void {
    this.gen++;
    scheduler.unregister(this.restartJobId);
    this.restartPending = false;
    const s = this.standby;
    this.standby = null;
    // 已被占用的运行器让它自己跑完（run 结束时按 gen 判断是否还需要补充待命）
    if (s && !s.taken) s.runner.dispose();
    this.error = undefined;
    this.modelLabel = undefined;
  }

  private setStatus(status: TranslateEngineStatus, error?: string): void {
    if (this.status === status && this.error === error) return;
    this.status = status;
    this.error = error;
    this.emit();
  }

  private emit(): void {
    try {
      this.o.onState?.(this.state());
    } catch { /* 广播失败不影响引擎 */ }
  }

  /** 保证有一个待命运行器（warm 且选了路线、没有待命、没有等待重启时才建） */
  private ensureStandby(): void {
    if (this.disposed) return;
    const route = this.config.route;
    if (!route || !this.config.warm) {
      this.setStatus('off');
      return;
    }
    if (this.standby || this.restartPending) return;
    const gen = this.gen;
    if (proxyPending()) {
      void waitProxyReady().then(() => {
        if (gen === this.gen) this.ensureStandby();
      }).catch(e => this.onStandbyFailed(gen, String(e)));
      return;
    }
    let runner: TranslateRunner;
    try {
      runner = this.o.factory.create(route);
    } catch (e) {
      this.onStandbyFailed(gen, e instanceof Error ? e.message : String(e));
      return;
    }
    const slot: Slot = { runner, taken: false };
    this.standby = slot;
    this.modelLabel = runner.modelLabel ?? this.modelLabel;
    this.setStatus('starting');
    const t0 = this.now();
    runner.ready.then(
      () => {
        if (gen !== this.gen || this.standby !== slot) return;
        this.failures = 0;
        this.modelLabel = runner.modelLabel ?? this.modelLabel;
        this.log(`[translate] 待命进程就绪 ${this.now() - t0}ms`);
        if (!slot.taken) this.setStatus('ready');
        this.emit();
      },
      (e) => {
        if (gen !== this.gen || this.standby !== slot) return;
        this.standby = null;
        runner.dispose();
        this.onStandbyFailed(gen, e instanceof Error ? e.message : String(e));
      },
    );
    runner.exited.then((reason) => {
      if (gen !== this.gen || this.standby !== slot || slot.taken) return;
      this.standby = null;
      runner.dispose();
      this.onStandbyFailed(gen, reason);
    });
  }

  private onStandbyFailed(gen: number, reason: string): void {
    if (gen !== this.gen || this.disposed) return;
    this.failures++;
    this.log(`[translate] 待命进程失败（第 ${this.failures} 次）：${reason}`);
    this.setStatus('error', reason);
    if (this.failures >= this.maxRestarts) return;
    const delay = Math.min(this.max, this.base * 2 ** (this.failures - 1));
    this.restartPending = true;
    scheduler.register({
      id: this.restartJobId,
      owner: 'session:translate',
      title: '翻译待命进程重启',
      group: 'session',
      lane: 'process',
      cost: 'medium',
      schedule: { kind: 'delay', delayMs: Math.max(1, delay) },
      run: () => {
        scheduler.unregister(this.restartJobId);
        this.restartPending = false;
        this.ensureStandby();
      },
    });
  }

  /** 占用运行器：待命的没被占用且账号没被排除就用它，否则另起临时运行器（create 抛错原样抛出） */
  private acquire(route: TranslateRoute, exclude: readonly string[]): Lease {
    const s = this.standby;
    if (s && !s.taken && !(s.runner.accountId && exclude.includes(s.runner.accountId))) {
      if (s.runner.oneShot) {
        s.taken = true;
        this.setStatus('busy');
      }
      return { runner: s.runner, slot: s };
    }
    const runner = this.o.factory.create(route, exclude.length ? { exclude } : undefined);
    this.temps.add(runner);
    return { runner, slot: null };
  }

  /** 归还运行器；drop = 账号额度用尽，常驻的待命运行器也丢掉，按新的候选顺序重建 */
  private release(lease: Lease, gen: number, drop: boolean): void {
    const { runner, slot } = lease;
    if (!slot) {
      this.temps.delete(runner);
      runner.dispose();
    } else if (runner.oneShot) {
      // 用完即换：单次进程不复用，保证下一次是全新上下文
      runner.dispose();
      if (this.standby === slot) this.standby = null;
      if (gen === this.gen) this.ensureStandby();
    } else if (drop && this.standby === slot) {
      this.standby = null;
      runner.dispose();
      if (gen === this.gen) this.ensureStandby();
    }
  }

  private label(backend: string, accountId: string): string {
    try {
      return this.o.accountLabel?.(backend, accountId) || accountId;
    } catch {
      return accountId;
    }
  }

  /**
   * 执行一次翻译（全新上下文）。取消通过 signal；失败抛 Error。
   * 失败且认出是账号额度用尽：还没输出任何译文时换下一个候选账号重试（每个账号最多试一次），候选用完抛原错误。
   */
  async translate(req: TranslateEngineRequest): Promise<TranslateOutcome> {
    if (proxyPending()) await waitProxyReady();
    const route = this.config.route;
    if (!route) throw new Error('还没选择翻译子代理，请在右侧「全局设置 → 翻译」里选择');
    if (this.disposed) throw new Error('翻译服务已关闭');
    const t0 = this.now();
    const gen = this.gen;
    // 待命进程连续失败后停了自动重启：新请求就是一次重试机会
    if (!this.standby && this.config.warm && !this.restartPending && this.failures >= this.maxRestarts) {
      this.failures = 0;
      this.ensureStandby();
    }
    const tried: string[] = [];
    let lease = this.acquire(route, tried);
    let first: number | null = null;
    for (;;) {
      const runner = lease.runner;
      let out: TranslateRunResult;
      try {
        out = await runner.run({
          lang: req.lang,
          text: req.text,
          signal: req.signal,
          onDelta: (d) => {
            if (first === null) {
              first = this.now() - t0;
              this.log(`[translate] 请求到达 → 首个 delta ${first}ms`);
            }
            req.onDelta(d);
          },
          ...(req.onUsage ? { onUsage: req.onUsage } : {}),
        });
      } catch (e) {
        const acc = errorAccount(e) ?? runner.accountId;
        let exhausted = false;
        if (acc && this.o.quota && !req.signal.aborted) {
          try {
            exhausted = this.o.quota.noteFailure(route.backend, acc, route.model, e instanceof Error ? e.message : String(e)) != null;
          } catch { /* 记忆出错不影响翻译 */ }
        }
        // 先记额度再归还：待命运行器重建时候选顺序已把这个账号排到最后
        this.release(lease, gen, exhausted);
        if (!exhausted || !acc || first !== null || req.signal.aborted || this.disposed) throw e;
        tried.push(acc);
        let next: Lease;
        try {
          if (proxyPending()) await waitProxyReady();
          next = this.acquire(route, tried);
        } catch {
          throw e;
        }
        const to = next.runner.accountId;
        if (!to || tried.includes(to)) {
          this.release(next, gen, false);
          throw e;
        }
        const msg = `账号 ${this.label(route.backend, acc)} 额度已用尽，改用 ${this.label(route.backend, to)}`;
        this.log(`[translate] ${msg}`);
        try {
          req.onSwitch?.(msg);
        } catch { /* 提示失败不影响翻译 */ }
        lease = next;
        continue;
      }
      const acc = runner.accountId;
      if (acc && this.o.quota) {
        try {
          this.o.quota.noteSuccess(route.backend, acc, route.model);
        } catch { /* ignore */ }
      }
      this.release(lease, gen, false);
      return { ...out, firstDeltaMs: first, totalMs: this.now() - t0 };
    }
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
    for (const r of this.temps) r.dispose();
    this.temps.clear();
    this.status = 'off';
  }
}

/** 后端错误（BackendError）带的账号 id */
function errorAccount(e: unknown): string | undefined {
  const id = e && typeof e === 'object' ? (e as { accountId?: unknown }).accountId : undefined;
  return typeof id === 'string' && id ? id : undefined;
}
