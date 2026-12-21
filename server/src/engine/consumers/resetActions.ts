import { isDeepStrictEqual } from 'node:util';
import type {
  AccountRef, CompactTarget, EngineAccountInfo, EngineModel, HandoffChoice, QuotaInfo, SessionConfig,
  StopInfo, StopResetAction,
} from '@cosyee/shared';
import { isCompactTarget } from '../../stops.js';
import { EngineFault } from '../contract.js';
import type { RetryPollerOptions } from './retryPoller.js';
import { copyScheduledStop, sameScheduledStop, type StopStore } from './stops.js';

type MaybePromise<T> = T | Promise<T>;
type Config = Pick<SessionConfig, 'model' | 'effort'>;
type Choice = Omit<HandoffChoice, 'engine'> & { engine?: string };
type Handoff = { organize: Choice; target: Choice };
type Result = { ok: true } | { ok: false; error: string };
type HandoffResult = { ok: true } | { ok: false; error: string; kind?: 'superseded-before-delivery' };
type Setting = { ok: true } | { ok: false; error: string; code: 400 };
type Action = keyof RetryPollerOptions['onReset'];
type RetryInput = { cwd: string; initial?: () => boolean };

export interface ResetCandidate {
  account: Pick<EngineAccountInfo, 'ref' | 'state'>;
  /** 宿主合并账号目录的停用、缺失检查和所有 API 账号来源。 */
  missing?: boolean;
  isApi: boolean;
  quota: Pick<QuotaInfo, 'account' | 'windows'> | null;
}

/** 只读同机同引擎的已缓存投影。按最紧的窗口排名，同分保留目录顺序。 */
export function suggestAccountFromQuota(from: AccountRef, candidates: readonly ResetCandidate[]) {
  let best: StopInfo['suggest'];
  for (const { account: { ref, state }, missing, isApi, quota } of candidates) {
    if (ref.machine !== from.machine || ref.type !== from.type || ref.accountId === from.accountId
      || state !== 'ready' || missing || isApi || !quota?.windows.length) continue;
    const owner = quota.account;
    if (owner.accountId !== ref.accountId || owner.type !== ref.type || owner.machine !== ref.machine) continue;
    let maxUsed = -Infinity;
    for (const window of quota.windows) {
      // 未知额度不能当作 0% 已用。
      if (window.usedPercent === null || !Number.isFinite(window.usedPercent)) {
        maxUsed = Infinity;
        break;
      }
      maxUsed = Math.max(maxUsed, window.usedPercent);
    }
    const remainPct = Math.max(0, Math.min(100, Math.round(100 - maxUsed)));
    if (remainPct > 0 && (!best || remainPct > best.remainPct)) best = { account: ref.accountId, remainPct };
  }
  return best;
}

export interface ResetBinding {
  /** 会话实例或宿主持有的代际标识。冷读不创建驱动，同 id 删除再建必须换标识。 */
  instance: object;
  account: AccountRef;
  turnId?: string;
  cwd?: string;
  config?: { model: string; effort?: Config['effort'] | null };
  /** 同步投影 record.revision，识别同一实例内改过又改回的配置。 */
  revision?: number;
}

export interface ResetGuard {
  /** 在异步准备之后、真正改绑或发送之前同步复查。 */
  current(): boolean;
  /** 仅在本操作已同步切到指定账号后调用，后续复查以新绑定为准。 */
  rebound(): boolean;
}

export interface ResetActionsOptions {
  stops: StopStore;
  now?: () => number;
  binding(id: string): ResetBinding | undefined;
  /** 全局或本会话已关闭、排空或暂缓。 */
  paused(id: string): boolean;
  /** 含驱动、待答、委派、队列和外部切换等，不含本操作自己的占用。 */
  idle(id: string): boolean;
  isQuotaCompactActive(id: string): boolean;
  /** 权威注册目录才能给出 unknown。无法取得目录、登录或探测异常均为 unavailable。 */
  engineStatus(type: string): 'registered' | 'unknown' | 'unavailable';
  markUnread(id: string): void;
  /** null 表示目录暂不可读，空数组表示目录确定没有候选。 */
  accounts(from: AccountRef): readonly ResetCandidate[] | null;
  /** 合并原配置、账号和登录校验。mapped 表示已经走账号模型映射校验。 */
  validateCompact(id: string, target: CompactTarget): MaybePromise<
    { ok: true; models: readonly Pick<EngineModel, 'id'>[] | null | 'mapped' } | { ok: false; error: string }>;
  defaultConfig(id: string, account: string): Config;
  handoffPref?(from: AccountRef): Handoff | null;
  validateChoice(id: string, engine: string, choice: Choice): Result;
  findCwd?(id: string): Promise<string | undefined | null>;
  /** 仅在配置复核拒绝且尚未交付时返回 superseded-before-delivery。 */
  handoffSession(id: string, request: Handoff, options: { record: false; cwd: string }, guard: ResetGuard): MaybePromise<HandoffResult>;
  switchSessionAccount(id: string, account: string, options: Config & { run: true }, guard: ResetGuard): MaybePromise<Result>;
  /** 返回覆盖借号、切回、恢复记录和受保护续跑全程的结果。 */
  compact(id: string, request: { due: StopInfo } | { target: CompactTarget }, current: () => boolean): MaybePromise<Result>;
  /** beforeRetrying 只在 waiting 阶段有效。把查目录前捕获的 initial 原样传给 d1，由它接管绑定和串行发送。 */
  retryOriginal(id: string, expected: StopInfo, cwd: string, beforeRetrying: () => boolean,
    initial?: () => boolean): MaybePromise<Result | boolean | void>;
}

const cannotSet = '只有等待额度重置的会话可以设置到点后的动作';
const selectTarget = '请选择压缩账号和模型';
const changed = '停止记录已变更';
const busy = '会话正在执行中，无法压缩';

function failure(error: unknown, fallback = ''): { ok: false; error: string } {
  return { ok: false, error: (error instanceof Error ? error.message : String(error)) || fallback };
}

function rejected(error: string): Setting {
  return { ok: false, error, code: 400 };
}

function due(stop: StopInfo, now: number) {
  return stop.state === 'waiting' && typeof stop.retryAt === 'number' && Number.isFinite(stop.retryAt)
    && stop.retryAt <= now && !(stop.error && stop.retryAt <= stop.at);
}

function stopped(info: StopInfo, reason: string, at: number): StopInfo {
  const { kind, cwd, account, resetsAt, attempts } = info;
  return { kind, reason, ...(cwd && { cwd }), ...(account && { account }),
    ...(resetsAt !== undefined && { resetsAt }), attempts, state: 'stopped', at };
}

function cancelled(info: StopInfo): StopInfo {
  return { ...stopped(info, info.reason, info.at), ...(info.suggest && { suggest: info.suggest }) };
}

/** 只有明确的业务失败转为 stopped。临时拿不到引擎或账号时由宿主稍后再试。 */
function unavailable(error: unknown) {
  return error instanceof EngineFault && (error.code === 'ENGINE_UNAVAILABLE'
    || error.code === 'AUTH_REQUIRED' || error.code === 'ACCOUNT_UNAVAILABLE');
}

function captureHandoff({ account, cwd, config, revision }: ResetBinding) {
  return { account: { ...account }, cwd, revision, model: config?.model ?? 'sonnet', effort: config?.effort ?? 'medium' } as const;
}

type HandoffSource = ReturnType<typeof captureHandoff>;
type BindingCheck = (live: ResetBinding, moved: boolean) => boolean;

type StopPin = ReturnType<StopStore['pin']>;

interface Watch {
  current(): boolean;
  currentPinned(pin: StopPin): boolean;
  guard(target: string, check?: BindingCheck): ResetGuard;
  replace(next: StopInfo, check?: BindingCheck): boolean;
  clear(): void;
  release(): void;
}

/** 同一个 StopStore 只建一个实例，调度和跨轮询占用仍由 RetryPoller 管。 */
export class ResetActions {
  private readonly now: () => number;
  private readonly running = new Map<string, Watch>();
  private readonly validating = new Map<string, Watch>();
  private closed = false;

  constructor(private readonly options: ResetActionsOptions) {
    this.now = options.now ?? Date.now;
  }

  readonly onReset: RetryPollerOptions['onReset'] = {
    compact: (id, stop) => this.dispatch(id, stop, 'compact'),
    handoff: (id, stop) => this.dispatch(id, stop, 'handoff'),
    switch: (id, stop) => this.dispatch(id, stop, 'switch'),
  };

  /** 预留给普通到期重试的接线，手动 retry.now 不经这里。 */
  readonly executeRetry = (id: string, stop: StopInfo, cwd: string, initial?: () => boolean) =>
    this.dispatch(id, stop, 'retry', { cwd, initial });

  readonly suggestAccount = (from: AccountRef) => {
    try { return suggestAccountFromQuota(from, this.options.accounts(from) ?? []); }
    catch { return undefined; } // 生成限额记录时，建议失败不影响落盘。
  };

  dispose() {
    this.closed = true;
    for (const map of [this.running, this.validating]) {
      for (const watch of map.values()) watch.release();
      map.clear();
    }
  }

  private paused(id: string) {
    return this.closed || this.options.paused(id);
  }

  /** 重入时新订阅者也可能收到上一轮通知。只计同值重写，异值以复查时的库内全记录为准。 */
  private watch(id: string, initial: StopInfo, binding: ResetBinding, bound?: () => boolean): Watch {
    const o = this.options;
    const { instance, turnId, cwd } = binding;
    const account = { ...binding.account };
    let expected = initial;
    let notifying: StopInfo | undefined;
    let changes = 0;
    let released = false;
    const off = o.stops.onChange((_, next) => { if (isDeepStrictEqual(next, notifying ?? expected)) changes++; }, id);
    const matches = (accountId: string, check?: BindingCheck, pin?: StopPin) => {
      if (released || changes || bound?.() === false || this.paused(id) || o.isQuotaCompactActive(id) || !o.idle(id)) return false;
      const live = o.binding(id);
      return live?.instance === instance && live.turnId === turnId && live.cwd === cwd
        && live.account.type === account.type && live.account.machine === account.machine
        && live.account.accountId === accountId
        && (pin ? pin.current() : sameScheduledStop(o.stops.get(id), expected))
        && (!check || check(live, accountId !== account.accountId))
        && !released && !changes; // 上面的宿主回调也可能同步重排或取消。
    };
    const current = () => matches(account.accountId);
    return {
      current,
      // 仅在同一次设置已完整比对 stop 后，用入口凭证复核写库时钟期间的变化。
      currentPinned: pin => matches(account.accountId, undefined, pin),
      guard: (target, check): ResetGuard => ({
        current: () => matches(account.accountId, check),
        rebound() {
          if (!matches(target, check)) return false;
          account.accountId = target;
          return true;
        },
      }),
      replace(next: StopInfo, check?: BindingCheck) {
        const written = o.stops.writeIfCurrent(id, next, () => {
          if (!matches(account.accountId, check)) return false;
          notifying = next; // 只用于计数，不能在通知中把同值的另一笔写入认作自己。
          return true;
        }, undefined, expected);
        notifying = undefined;
        if (!written) return false;
        expected = written;
        changes--; // 只消费自己的通知，监听器重入产生的写入仍使旧操作失效。
        return true;
      },
      clear() {
        if (current()) o.stops.clear(id, expected);
      },
      release() {
        if (!released) off();
        released = true;
      },
    };
  }

  private cancelValidation(id: string) {
    this.validating.get(id)?.release();
    this.validating.delete(id);
  }

  private pinManual(id: string) {
    const prior = this.validating.get(id);
    const running = this.running.get(id);
    const pin = this.options.stops.pin(id);
    // 重入可能只启动了新校验或执行，还没写 stop，不能替它释放或提交。
    const current = (validation?: Watch) => pin.current() && !this.closed
      && this.validating.get(id) === validation
      && (!this.running.has(id) || this.running.get(id) === running);
    return { pin, prior, running, current };
  }

  async setStopOnReset(id: string, action: StopResetAction, compact?: CompactTarget): Promise<Setting> {
    const o = this.options;
    const { pin, prior, current } = this.pinManual(id);
    let validation: Watch | undefined;
    try {
      if (this.paused(id)) return rejected(cannotSet);
      const info = o.stops.get(id);
      if (info?.kind !== 'rate_limit' || info.state !== 'waiting' || o.isQuotaCompactActive(id)) return rejected(cannotSet);
      const { onReset: _old, onResetCompact: _target, error: _error, ...rest } = info;
      if (action === 'compact') {
        if (!isCompactTarget(compact)) return rejected(selectTarget);
        const binding = o.binding(id);
        if (!binding?.account.accountId) return rejected('原账号不可用');
        if (info.account && info.account !== binding.account.accountId) return rejected(changed);
        if (binding.account.accountId === compact.account) return rejected('请选择其它账号进行压缩');
        const target = { account: compact.account, model: compact.model };
        if (!current(prior)) return rejected(changed);
        this.cancelValidation(id);
        const watch = this.watch(id, info, binding);
        validation = watch;
        this.validating.set(id, watch);
        try {
          const check = await o.validateCompact(id, { ...target });
          if (!check.ok) return rejected(check.error);
          if (check.models !== 'mapped') {
            if (!check.models?.length) return rejected('压缩账号模型列表不可用');
            if (!check.models.some(model => model.id === target.model)) return rejected('该账号不支持模型 ' + target.model);
          }
          if (!current(watch) || !watch.current()) return rejected(changed);
        } catch (error) {
          return rejected(failure(error).error);
        }
        const next: StopInfo = { ...rest, onReset: action, onResetCompact: target };
        const writable = () => {
          if (!current(watch) || !watch.currentPinned(pin)) return false;
          // 通知可能同步启动下一次操作，写入前只撤掉本次校验。
          this.cancelValidation(id);
          return true;
        };
        if (!o.stops.setIfCurrent(id, next, writable, undefined, info)) return rejected(changed);
      } else if (action === 'retry' || action === 'handoff' || action === 'switch') {
        if (!current(prior)) return rejected(changed);
        this.cancelValidation(id);
        const next: StopInfo = action === 'retry' ? rest : { ...rest, onReset: action };
        const writable = () => current() && !this.paused(id) && !o.isQuotaCompactActive(id) && current();
        if (!o.stops.setIfCurrent(id, next, writable, undefined, info)) return rejected(changed);
      } else return rejected('action 不合法');
      return { ok: true };
    } finally {
      pin.release();
      if (validation && this.validating.get(id) === validation) this.cancelValidation(id);
    }
  }

  retryCancel(id: string) {
    const o = this.options;
    const { pin, prior, running, current } = this.pinManual(id);
    try {
      if (this.closed || o.isQuotaCompactActive(id)) return;
      const info = o.stops.get(id);
      if (!current(prior)) return;
      // 交接预撤排期后仍可取消。先撤旧占用，以免同步通知中启动的新校验被一起撤掉。
      running?.release();
      this.cancelValidation(id);
      if (info && (info.state !== 'stopped' || info.retryAt !== undefined)) {
        o.stops.setIfCurrent(id, cancelled(info), () => current() && !o.isQuotaCompactActive(id) && current(), undefined, info);
      }
    } finally { pin.release(); }
  }

  async retryCompact(id: string, target: CompactTarget): Promise<Result> {
    const entry = this.options.stops.pin(id);
    let handedOff = false;
    const onWatch = () => {
      handedOff = true;
      entry.release();
    };
    try {
      if (this.paused(id)) return failure(busy);
      const info = this.options.stops.get(id);
      if (!info) return failure('该会话没有停止记录');
      return this.run(id, info, 'compact', undefined, { target, onWatch }, entry.current);
    } finally {
      if (!handedOff) entry.release();
    }
  }

  private async dispatch(id: string, expected: StopInfo, action: Action | 'retry', retry?: RetryInput) {
    // 轮询同步交接后，从读时钟起就保护排期。run 在首次让出执行前已由 watch 接手。
    const entry = this.options.stops.pin(id);
    let work: Promise<Result>;
    try {
      // 旧入口可直传纯值，只在这里核值一次。时钟和宿主回调之后始终使用这次读取的身份。
      const info = this.options.stops.get(id);
      if (!info || !sameScheduledStop(info, expected) || !due(info, this.now())) return;
      const planned = info.kind === 'rate_limit' ? info.onReset ?? 'retry' : 'retry';
      if (planned !== action) return;
      work = this.run(id, info, action, retry, undefined, entry.current);
    } finally { entry.release(); }
    await work;
  }

  private async run(id: string, info: StopInfo, action: Action | 'retry', retry?: RetryInput,
      manual?: { target: CompactTarget; onWatch(): void }, scheduled?: () => boolean): Promise<Result> {
    const o = this.options;
    if (this.running.has(id) || this.validating.has(id) || this.paused(id)
      || o.isQuotaCompactActive(id) || !o.idle(id)) return failure(busy);
    if (manual && (info.kind !== 'rate_limit' || info.state !== 'waiting' || info.quotaCompact)) {
      return failure('只有等待额度重置的会话可以压缩后继续执行');
    }
    if (!sameScheduledStop(o.stops.get(id), info)) return failure(changed);
    if (retry?.initial?.() === false) return failure(changed);
    const binding = o.binding(id);
    if (!binding) return failure('会话不存在');
    // 普通重试按本轮绑定重新校验，限额卡片记录的是始发账号。特殊动作和手动借号仍须匹配始发账号。
    if (action !== 'retry' && info.account && info.account !== binding.account.accountId) return failure(changed);
    const source = action === 'handoff' ? captureHandoff(binding) : undefined;
    if (scheduled?.() === false) return failure(changed);
    const watch = this.watch(id, info, binding, retry?.initial);
    this.running.set(id, watch);
    try {
      manual?.onWatch();
      // 旧轮询先分派借号压缩，它自行校验绑定、恢复账号并续跑，不再进入普通重试。
      if (action === 'compact') return await this.compact(id, info, watch, manual);
      const status = o.engineStatus(binding.account.type);
      if (status === 'unknown') {
        const reason = '会话引擎不可用：' + binding.account.type;
        if (watch.replace({ kind: 'interrupted', reason, attempts: 0, state: 'stopped', at: this.now() })
          && watch.current()) o.markUnread(id);
        return failure(reason);
      }
      if (status !== 'registered') return failure('会话引擎不可用');
      if (action === 'retry') {
        if (!retry?.cwd || (binding.cwd && retry.cwd !== binding.cwd) || !watch.current()) return failure(changed);
        await o.retryOriginal(id, copyScheduledStop(info), retry.cwd, watch.current, retry.initial);
        return { ok: true }; // 仅确认已委托，发送结果和回滚由 d1 处理。
      }
      if (source) return await this.handoff(id, info, source, watch);
      return await this.switchAccount(id, info, binding, watch);
    } finally {
      watch.release();
      this.running.delete(id);
    }
  }

  private async compact(id: string, info: StopInfo, watch: Watch, manual?: { target: CompactTarget }) {
    const target = manual ? manual.target : info.onResetCompact;
    let result: Result;
    if (!isCompactTarget(target)) {
      result = failure(manual ? selectTarget : '缺少压缩账号或模型');
    } else {
      if (!watch.current()) return failure(changed);
      const request = manual ? { target: { account: target.account, model: target.model } } : { due: copyScheduledStop(info) };
      try { result = await this.options.compact(id, request, watch.current); }
      catch (error) { result = failure(error, '压缩失败'); }
    }
    // 已进入压缩生命周期后，失败、切回和续跑均由压缩方落盘。这里只补首次写入前的失败。
    if (!result.ok && !result.error) result = failure('压缩失败');
    if (!result.ok && result.error !== busy && result.error !== changed) {
      watch.replace({ ...info, error: result.error, at: this.now() });
    }
    return result;
  }

  private handoffRequest(id: string, source: HandoffSource, current: () => boolean): Handoff | undefined {
    const o = this.options;
    const { account, model, effort } = source;
    const defaults = o.defaultConfig(id, account.accountId);
    if (!current()) return;
    const request: Handoff = {
      organize: { account: account.accountId, model, effort },
      target: { account: account.accountId, model: defaults.model, effort: defaults.effort },
    };
    if (!o.handoffPref) return request;
    const saved = o.handoffPref(account);
    if (!current()) return;
    if (saved) {
      for (const group of ['organize', 'target'] as const) {
        const choice = saved[group];
        const engine = choice.engine ?? account.type;
        if (group === 'organize' && engine !== account.type) continue;
        const valid = o.validateChoice(id, engine, choice);
        if (!current()) return;
        if (valid.ok) request[group] = { ...choice };
      }
    }
    return request;
  }

  private failAction(info: StopInfo, watch: Watch, reason: string, check?: BindingCheck) {
    watch.replace(stopped(info, reason, this.now()), check);
    return failure(reason);
  }

  private async handoff(id: string, info: StopInfo, source: HandoffSource, watch: Watch): Promise<Result> {
    const o = this.options;
    let reference = source;
    let refused = false;
    const check: BindingCheck = (live, moved) => {
      if (refused) return false;
      // 只有本次真正切到目标账号的 rebound 才能接纳目标配置。
      if (moved) reference = captureHandoff(live);
      refused = live.revision !== reference.revision || (live.config?.model ?? 'sonnet') !== reference.model
        || (live.config?.effort ?? 'medium') !== reference.effort;
      return !refused;
    };
    const preparing = watch.guard(source.account.accountId, check);
    const fail = (error: string, guard?: BindingCheck) => this.failAction(info, watch, '交接失败：' + error, guard);
    const prepareError = (error: unknown) => unavailable(error) ? failure(error) : fail(failure(error).error, check);
    if (!preparing.current()) return failure(changed);
    let request: Handoff | undefined;
    let cwd: string | undefined | null;
    try {
      request = this.handoffRequest(id, source, preparing.current);
      if (!request) return failure(changed);
      cwd = source.cwd ?? info.cwd;
      if (cwd == null) {
        cwd = await o.findCwd?.(id);
        if (!preparing.current()) return failure(changed);
      }
    } catch (error) { return prepareError(error); }
    if (!cwd) return fail('会话不存在', check);
    for (const choice of [request.organize, request.target]) {
      let valid: Result;
      try { valid = o.validateChoice(id, choice.engine ?? source.account.type, choice); }
      catch (error) { return prepareError(error); }
      if (!valid.ok) return fail(valid.error, check);
      if (!preparing.current()) return failure(changed);
    }
    // 预撤排期可能触发同步通知。只有原记录仍归本轮所有时才能恢复。
    if (!watch.replace(cancelled(info), check)) return failure(changed);
    const restore = (error: unknown) => {
      watch.replace(info);
      return failure(error);
    };
    const guard = watch.guard(request.organize.account, check);
    if (!guard.current()) return refused ? restore(changed) : failure(changed);
    let result: HandoffResult;
    try {
      result = await o.handoffSession(id, request, { record: false, cwd }, guard);
    } catch (error) {
      if (unavailable(error)) return restore(error);
      return fail(failure(error).error);
    }
    // 仅配置复核已拒绝且宿主明确返回未交付时让出。成功可自行推进配置，收尾只核归属。
    if (!result.ok) {
      if (refused && result.kind === 'superseded-before-delivery') return restore(result.error);
      return fail(result.error);
    }
    watch.clear();
    return result;
  }

  private async switchAccount(id: string, info: StopInfo, binding: ResetBinding, watch: Watch): Promise<Result> {
    const o = this.options;
    const fail = (error: string) => this.failAction(info, watch, '切换账号失败：' + error);
    const directory = o.accounts(binding.account);
    if (!directory) return failure('账号目录不可用');
    const pick = suggestAccountFromQuota(binding.account, directory);
    if (!pick) return fail('没有其它可用账号');
    const onError = (error: unknown) => {
      if (unavailable(error)) return failure(error);
      return fail(failure(error).error);
    };
    let config: Config;
    try { config = o.defaultConfig(id, pick.account); }
    catch (error) { return onError(error); }
    if (!watch.current()) return failure(changed);
    const { model, effort } = config;
    let result: Result;
    try { result = await o.switchSessionAccount(id, pick.account, { model, effort, run: true }, watch.guard(pick.account)); }
    catch (error) { return onError(error); }
    if (!result.ok) return fail(result.error);
    // 发送方负责推进 retrying。只在原 waiting 仍未动过时防止下轮重复切换。
    const reason = '切换账号失败：会话当前无法立即执行';
    if (watch.replace(stopped(info, reason, this.now()))) return failure(reason);
    return result;
  }
}
