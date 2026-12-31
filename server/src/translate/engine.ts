// 翻译引擎管理器：按全局翻译设置保持一个待命的翻译运行器（claude / pi 是预启动的单次进程，用完换新的），
// 请求到来时直接占用待命运行器；占用中再来请求就另起临时运行器，互不串流。
import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import { DEFAULT_AUXILIARY_TRANSLATE_CONFIG, copyAuxiliaryTranslateConfig, type AccountFamily, type AccountKey, type AuxiliaryTranslateConfig, type CachePoint, type DelegateEffort, type Effort, type LedgerAccountKind, type LedgerBackend, type SubagentRoute, type TranslateLang, type TranslateEngineStatus, type TranslateState } from '@cosyee/shared';
import { groupLabel, routeChain } from '../delegate/routes.js';
import { scheduler } from '../scheduler/index.js';

/** 单步文本路线（不含 fallbacks；兼容 SubagentRoute 与简化路线对象） */
export type TextRouteStep = Pick<SubagentRoute, 'backend' | 'group' | 'model'> & {
  effort?: DelegateEffort | null;
};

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
  readonly accountFamily?: AccountFamily;
  readonly accountGeneration?: number;
  /** 仅按原账号键同步核代次；一旦失效，该进程不能再接新任务。 */
  accountCurrent?(): boolean;
  /** 预热完成（进程已起好、可以收请求）；失败 reject 原因 */
  readonly ready: Promise<void>;
  /** 运行器意外结束（不是 dispose 引起）时 resolve 原因 */
  readonly exited: Promise<string>;
  run(r: TranslateRun): Promise<TranslateRunResult>;
  dispose(): void;
}

export interface TranslateCreateOptions {
  startVm?: boolean;
  /** 不要用这些账号（本次请求里已因额度用尽失败过的） */
  exclude?: readonly string[];
  systemPrompt?: string;
  /** 直接发送原文，不套翻译消息模板 */
  rawMessage?: boolean;
  /** 缺省或 null 时用后端的最低档 */
  effort?: DelegateEffort | Effort | null;
}

export class NoTranslateAccountError extends Error {}
export class StaleTranslateAccountError extends NoTranslateAccountError {
  constructor() { super('翻译账号已失效，请重新选择'); }
}

/** 仅在新选号时跳过已不可用的候选。选定后不跟随默认账号或同 id 的新代次。 */
export function pickTranslateAccount(ids: readonly string[], exclude: readonly string[] | undefined, deps: {
  executionGeneration?(id: string): number | undefined;
}) {
  if (!deps.executionGeneration) {
    const accountId = pickAccount(ids, exclude);
    return accountId ? { accountId, accountGeneration: undefined, accountCurrent: () => true } : undefined;
  }
  let unavailable = false;
  for (const accountId of ids) {
    if (!accountId || exclude?.includes(accountId)) continue;
    let accountGeneration: number | undefined;
    try { accountGeneration = deps.executionGeneration(accountId); } catch { throw new StaleTranslateAccountError(); }
    if (accountGeneration === undefined) {
      unavailable = true;
      continue;
    }
    if (!Number.isSafeInteger(accountGeneration) || accountGeneration <= 0) throw new StaleTranslateAccountError();
    let current = true;
    const accountCurrent = (): boolean => {
      if (!current) return false;
      try { current = deps.executionGeneration?.(accountId) === accountGeneration; } catch { current = false; }
      return current;
    };
    return { accountId, accountGeneration, accountCurrent };
  }
  if (unavailable) throw new StaleTranslateAccountError();
  return undefined;
}

export function checkTranslatePrompt(signal: AbortSignal, accountCurrent: () => boolean): void {
  if (signal.aborted) throw new Error('已取消');
  if (!accountCurrent()) throw new StaleTranslateAccountError();
  if (signal.aborted) throw new Error('已取消');
}

/** 取消不依赖 CLI 的就绪回复，也不向尚未投递的进程发送 abort。 */
export async function waitTranslateReady(ready: Promise<void>, signal: AbortSignal, accountCurrent: () => boolean): Promise<void> {
  checkTranslatePrompt(signal, accountCurrent);
  const onAbort = () => rejectAbort(new Error('已取消'));
  let rejectAbort!: (error: Error) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([ready, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  checkTranslatePrompt(signal, accountCurrent);
}

export function accountCurrent(runner: TranslateRunner): boolean {
  try { return !runner.accountCurrent || runner.accountCurrent(); } catch { return false; }
}

export interface TranslateRunnerFactory {
  /** 按路线选账号并立即开始预热；没有候选账号时抛 NoTranslateAccountError */
  create(route: TextRouteStep, opts?: TranslateCreateOptions): TranslateRunner;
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
  /** 是否允许为该候选预热待命（例如虚拟机账号不做预热，用到时再启动） */
  canStandby?: (step: TextRouteStep) => boolean;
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
  private config: AuxiliaryTranslateConfig = copyAuxiliaryTranslateConfig(DEFAULT_AUXILIARY_TRANSLATE_CONFIG);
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
      config: copyAuxiliaryTranslateConfig(this.config),
      status: this.status,
      ...(this.error ? { error: this.error } : {}),
      ...(this.modelLabel ? { modelLabel: this.modelLabel } : {}),
    };
  }

  /** 应用新设置：仅当 warm 或首候选路线（backend / group / model / effort）变化时重启待命进程 */
  applyConfig(cfg: AuxiliaryTranslateConfig): TranslateState {
    const prev = this.config;
    this.config = copyAuxiliaryTranslateConfig(cfg);
    const prevFirst = prev.route ? routeChain(prev.route)[0]! : null;
    const nextFirst = cfg.route ? routeChain(cfg.route)[0]! : null;
    // 只改了目标语言或备选链：待命进程的系统提示与语言/备选无关，不必重启
    const sameEngine = prev.warm === cfg.warm
      && (prevFirst === null ? nextFirst === null : nextFirst !== null
        && prevFirst.backend === nextFirst.backend
        && prevFirst.group === nextFirst.group
        && prevFirst.model === nextFirst.model
        && (prevFirst.effort ?? null) === (nextFirst.effort ?? null));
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

  /** 变更通知可能迟到：只检查命中的空闲槽，不重选、不预热。 */
  dropIdle(key: AccountKey): void {
    const s = this.standby;
    if (!s || s.taken || s.runner.accountFamily !== key.family || s.runner.accountId !== key.id) return;
    if (!accountCurrent(s.runner)) this.discardStandby(s);
  }

  /** 账号位置变化（如从本机改到虚拟机）时丢弃命中的空闲待命；不主动拉起新待命。 */
  dropStandby(match?: (runner: TranslateRunner) => boolean): void {
    const s = this.standby;
    if (!s || s.taken) return;
    const first = this.config.route ? routeChain(this.config.route)[0]! : null;
    if ((match && match(s.runner)) || !this.shouldStandby(first)) {
      this.discardStandby(s);
    }
  }

  private shouldStandby(step: TextRouteStep | null): boolean {
    if (!step || !this.config.warm) return false;
    try {
      return this.o.canStandby ? this.o.canStandby(step) : true;
    } catch {
      return false;
    }
  }

  private discardStandby(slot: Slot): void {
    if (this.standby !== slot) return;
    this.standby = null;
    this.modelLabel = undefined;
    this.failures = 0;
    this.setStatus('off');
    slot.runner.dispose();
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

  /** 保证有一个待命运行器（warm 且允许待命、没有待命、没有等待重启时才建；仅预热首候选） */
  private ensureStandby(): void {
    if (this.disposed) return;
    const first = this.config.route ? routeChain(this.config.route)[0]! : null;
    if (!first || !this.shouldStandby(first)) {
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
      runner = this.o.factory.create(first, first.effort ? { effort: first.effort } : undefined);
    } catch (e) {
      if (e instanceof StaleTranslateAccountError) this.setStatus('off');
      else this.onStandbyFailed(gen, e instanceof Error ? e.message : String(e));
      return;
    }
    this.installStandby(runner, gen);
  }

  private installStandby(runner: TranslateRunner, gen: number): Slot {
    const slot: Slot = { runner, taken: false };
    this.standby = slot;
    this.modelLabel = runner.modelLabel ?? this.modelLabel;
    this.setStatus('starting');
    const t0 = this.now();
    runner.ready.then(
      () => {
        if (gen !== this.gen || this.standby !== slot) return;
        if (!slot.taken && !accountCurrent(runner)) return this.discardStandby(slot);
        this.failures = 0;
        this.modelLabel = runner.modelLabel ?? this.modelLabel;
        this.log(`[translate] 待命进程就绪 ${this.now() - t0}ms`);
        if (!slot.taken) this.setStatus('ready');
        this.emit();
      },
      (e) => {
        if (gen !== this.gen || this.standby !== slot) return;
        if (!accountCurrent(runner)) {
          if (!slot.taken) this.discardStandby(slot);
          return;
        }
        this.standby = null;
        runner.dispose();
        this.onStandbyFailed(gen, e instanceof Error ? e.message : String(e));
      },
    );
    runner.exited.then((reason) => {
      if (gen !== this.gen || this.standby !== slot || slot.taken) return;
      if (!accountCurrent(runner)) return this.discardStandby(slot);
      this.standby = null;
      runner.dispose();
      this.onStandbyFailed(gen, reason);
    });
    return slot;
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

  /** 占用运行器：首候选且待命的没被占用且账号没被排除就用它，否则另起临时运行器（create 抛错原样抛出） */
  private acquire(step: TextRouteStep, useStandby: boolean, exclude: readonly string[], startVm: boolean): Lease {
    const s = useStandby ? this.standby : null;
    if (s && !s.taken) {
      if (!accountCurrent(s.runner)) this.discardStandby(s);
      else if (!(s.runner.accountId && exclude.includes(s.runner.accountId))) return this.take(s);
    }
    const opts: TranslateCreateOptions = startVm ? { startVm } : {};
    if (exclude.length) opts.exclude = exclude;
    if (step.effort) opts.effort = step.effort;
    const runner = this.o.factory.create(step, Object.keys(opts).length ? opts : undefined);
    if (!accountCurrent(runner)) {
      runner.dispose();
      throw new StaleTranslateAccountError();
    }
    // 失效回收后直到真的有请求才恢复待命；只创建这次要用的进程。允许待命时才挂到待命槽。
    if (useStandby && this.shouldStandby(step) && !this.standby && this.status === 'off' && !this.restartPending) {
      return this.take(this.installStandby(runner, this.gen));
    }
    this.temps.add(runner);
    return { runner, slot: null };
  }

  private take(slot: Slot): Lease {
    if (slot.runner.oneShot || slot.runner.accountCurrent) {
      slot.taken = true;
      this.setStatus('busy');
    }
    return { runner: slot.runner, slot };
  }

  /** 归还运行器；drop = 账号额度用尽，常驻的待命运行器也丢掉，按新的候选顺序重建 */
  private release(lease: Lease, gen: number, drop: boolean): void {
    const { runner, slot } = lease;
    const first = this.config.route ? routeChain(this.config.route)[0]! : null;
    if (!slot) {
      this.temps.delete(runner);
      runner.dispose();
    } else if (this.standby !== slot) {
      if (slot.taken) runner.dispose();
    } else if (!accountCurrent(runner) || !this.shouldStandby(first)) {
      this.discardStandby(slot);
    } else if (runner.oneShot || drop) {
      // 用完即换：单次进程不复用，保证下一次是全新上下文
      this.standby = null;
      runner.dispose();
      if (gen === this.gen) this.ensureStandby();
    } else if (slot.taken) {
      slot.taken = false;
      this.setStatus('ready');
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
   * 按配置顺序遍历候选链 [主候选, ...fallbacks]：
   * - 同候选内额度用尽且未输出任何非空译文时换下一个账号重试；
   * - 当前候选启动或执行失败（且未取消、未输出任何非空译文）时自动切到下一个候选；
   * - 已输出非空增量后失败不切换，避免半截拼接。
   */
  async translate(req: TranslateEngineRequest, startVm = false): Promise<TranslateOutcome> {
    if (proxyPending()) await waitProxyReady();
    const route = this.config.route;
    if (!route) throw new Error('请先在右侧「辅助模型」里为翻译选择账号类型与模型');
    if (this.disposed) throw new Error('翻译服务已关闭');
    const t0 = this.now();
    const gen = this.gen;
    const firstStep = routeChain(route)[0] ?? null;
    // 待命进程连续失败后停了自动重启：新请求就是一次重试机会（仅允许待命的路线）
    if (!this.standby && this.shouldStandby(firstStep) && !this.restartPending && this.failures >= this.maxRestarts) {
      this.failures = 0;
      this.ensureStandby();
    }
    const chain = routeChain(route);
    let first: number | null = null;
    let lastError: unknown = null;

    for (let i = 0; i < chain.length; i++) {
      const step = chain[i]!;
      const tried: string[] = [];
      let lease: Lease;
      try {
        if (proxyPending()) await waitProxyReady();
        lease = this.acquire(step, i === 0, tried, startVm);
      } catch (e) {
        if (req.signal.aborted || this.disposed) throw e;
        lastError = e;
        continue;
      }
      if (i > 0) {
        const msg = `候选模型不可用，改用 ${groupLabel(step.group)}${step.model ? ` / ${step.model}` : ''}`;
        this.log(`[translate] ${msg}`);
        try {
          req.onSwitch?.(msg);
        } catch { /* 提示失败不影响翻译 */ }
      }
      for (;;) {
        const runner = lease.runner;
        let out: TranslateRunResult;
        try {
          out = await runner.run({
            lang: req.lang,
            text: req.text,
            signal: req.signal,
            onDelta: (d) => {
              if (d && first === null) {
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
          if (acc && this.o.quota && !req.signal.aborted && !(e instanceof StaleTranslateAccountError) && accountCurrent(runner)) {
            try {
              exhausted = this.o.quota.noteFailure(step.backend, acc, step.model, e instanceof Error ? e.message : String(e)) != null;
            } catch { /* 记忆出错不影响翻译 */ }
          }
          // 先记额度再归还：待命运行器重建时候选顺序已把这个账号排到最后
          this.release(lease, gen, exhausted);
          if (first !== null || req.signal.aborted || this.disposed) throw e;
          lastError = e;
          if (!exhausted || !acc) break;
          tried.push(acc);
          let next: Lease;
          try {
            if (proxyPending()) await waitProxyReady();
            next = this.acquire(step, i === 0, tried, startVm);
          } catch {
            break;
          }
          const to = next.runner.accountId;
          if (!to || tried.includes(to)) {
            this.release(next, gen, false);
            break;
          }
          const msg = `账号 ${this.label(step.backend, acc)} 额度已用尽，改用 ${this.label(step.backend, to)}`;
          this.log(`[translate] ${msg}`);
          try {
            req.onSwitch?.(msg);
          } catch { /* 提示失败不影响翻译 */ }
          lease = next;
          continue;
        }
        const acc = runner.accountId;
        if (acc && this.o.quota && accountCurrent(runner)) {
          try {
            this.o.quota.noteSuccess(step.backend, acc, step.model);
          } catch { /* ignore */ }
        }
        this.release(lease, gen, false);
        return { ...out, firstDeltaMs: first, totalMs: this.now() - t0 };
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? '翻译失败'));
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
