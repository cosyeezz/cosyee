// 新 Engine 层的一问一答翻译运行器工厂：兼容旧 TranslateRunnerFactory 接口，
// 每次创建都走新的 ephemeral/oneshot 会话（不保留历史、默认禁用全部工具），
// 预热就是提前 open + warm()（进程起好但不调用模型）；用完由 TranslateEngine 丢弃并补位。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isDelegateBackendId, type DelegateBackendId } from '@cosyee/shared';
import type {
  AccountFamily, AccountRef, AccountTestResult, CachePoint, EngineAccountInfo, EngineContent, EngineModel, EngineUsage,
  LedgerAccountKind, LedgerBackend,
} from '@cosyee/shared';
import { EngineFault, fault, type Engine, type EngineRegistry, type EngineSession, type VmUseLease, type VmUseTracker } from '../contract.js';
import { LocalEngine } from '../runtime/engine.js';
import { isTesting, testingAccount } from '../runtime/diagnostic.js';
import { waitForReady } from '../consumers/oneshot.js';
import { accountRef, checkBinding, type Binding } from '../consumers/session.js';
import { assistantText, runTurn, waitOrAbort, type TurnOptions, type TurnResult } from '../consumers/turn.js';
import { groupLabel } from '../../delegate/routes.js';
import { proxyPending, waitProxyReady } from '../../proxy/runtime.js';
import { textPolicy } from '../adapters/declarations.js';
import { nearest } from '../adapters/acp/session.js';
import {
  checkTranslatePrompt, NoTranslateAccountError, pickAccount, pickTranslateAccount, StaleTranslateAccountError, type TranslateCreateOptions, type TranslateRun,
  type TranslateRunResult, type TranslateRunner, type TranslateRunnerFactory, type TextRouteStep,
  type TranslateUsageMeta,
} from '../../translate/engine.js';
import { translateSystemPromptHot, translateUserMessage } from '../../translate/prompt.js';
import { auxiliaryStartAllowed, withVmStart, vmStartAllowed } from '../../vm/startScope.js';
import { withDirectScope } from './directScope.js';

/** 旧路线单步 + 放宽 backend 为任意引擎类型（未知引擎也可直接作为路线） */
export type EngineRouteStep = {
  backend: string;
  group?: string;
  model?: string | null;
  effort?: string | null;
};

/**
 * 可选候选排序（兼容旧 delegateQuota / accountCandidates）：参数是当前已按分组和默认账号整理好的候选，
 * 返回值是账号 id 顺序（不在候选里的 id 会被忽略）。同步返回值时，工厂在 create 里就能立即确定 accountId。
 */
export type EngineAccountOrder = (
  route: EngineRouteStep,
  accounts: readonly EngineAccountInfo[],
) => readonly string[] | Promise<readonly string[]>;

export interface EngineRunnerFactoryOptions {
  backgroundAvailable?(backend: string, id: string): boolean;
  registry: EngineRegistry;
  /** 固定空工作目录（通常 translate/）；字符串或延迟取值的函数 */
  cwd: string | (() => string);
  machine?: string;
  /** 只在选定本机账号后调用；客体安装由沙箱判断。 */
  cliInstalled?: (backend: DelegateBackendId) => boolean | undefined;
  order?: EngineAccountOrder;
  /**
   * 旧链路的候选账号（同步，已按额度和默认账号排好）。给了它就直接顶替旧工厂：create 里同步定下账号，
   * 没有候选时同步抛 NoTranslateAccountError，新层的分组和 order 都不再参与选号。
   */
  candidates?: (route: EngineRouteStep) => readonly string[];
  /** 账号代次（重新登录后递增）。只与 candidates 一起使用。 */
  executionGeneration?: (backend: string, accountId: string) => number | undefined;
  /** 未指定思考强度时用的档位。使用 candidates 时缺省为 oneshotDefaultEffort。 */
  defaultEffort?: (backend: string) => string | undefined;
  accountKind?: (backend: string, accountId: string) => LedgerAccountKind | null | undefined;
  /** 只展示引擎实际报告的模型，不用请求参数或会话绑定兜底。 */
  actualModelOnly?: boolean;
  /** 管家前台：只接受本机无工具的一次性会话，交还实际打开的绑定。 */
  frontOnly?: boolean;
  log?: (msg: string) => void;
}

export type ObservedRun = TranslateRun & Pick<TurnOptions, 'onSendState' | 'onStopEvidence'>;
export interface ObservedRunner extends TranslateRunner {
  readonly frontBinding?: Pick<Binding['info'], 'account' | 'model'>;
  run(request: ObservedRun): Promise<TranslateRunResult>;
  stop(): Promise<void>;
}

/** 满足旧 TranslateRunnerFactory，同时 create 接受任意 backend 字符串的路线 */
export interface EngineTranslateRunnerFactory extends TranslateRunnerFactory {
  create(route: EngineRouteStep, opts?: TranslateCreateOptions): ObservedRunner;
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return !!value && typeof (value as Promise<T>).then === 'function';
}

function resolveCwd(source: string | (() => string)): string {
  const cwd = typeof source === 'function' ? source() : source;
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('缺少工作目录');
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch {
    // mock / 特殊测试引擎不依赖真实目录；真实引擎启动时会报告自己的目录错误
  }
  return cwd;
}

/** 旧运行器没指定强度时的档位。Claude 旧链路是关闭思考，新适配器表达不了，取最低档。 */
export function oneshotDefaultEffort(backend: string): string | undefined {
  return textPolicy(backend)?.lowest;
}

function normalizeEffort(effort: string | null | undefined): string | undefined {
  return typeof effort === 'string' && effort ? effort : undefined;
}

/**
 * 账号候选：仅 ready，且严格按路线分组筛选（与旧 accountCandidates / runner candidates 一致：
 * 组里没有账号就返回空，由调用方抛 NoTranslateAccountError，绝不回退到其他组的账号）；
 * 路线未指定 group 时才取全部 ready 账号。默认账号优先。
 */
export function candidateEngineAccounts(route: EngineRouteStep, accounts: readonly EngineAccountInfo[]): EngineAccountInfo[] {
  const ready = accounts.filter((a) => a.state === 'ready');
  const pool = route.group !== undefined ? ready.filter((a) => a.group === route.group) : ready;
  return [...pool.filter((a) => a.isDefault), ...pool.filter((a) => !a.isDefault)];
}

function orderedIds(pool: readonly EngineAccountInfo[], ids: readonly string[]): string[] {
  const allowed = new Set(pool.map((a) => a.ref.accountId));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!allowed.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 纯函数式账号候选顺序：默认账号优先；可选 order 可返回同步数组或 Promise */
export function orderedAccountIds(
  route: EngineRouteStep,
  accounts: readonly EngineAccountInfo[],
  order?: EngineAccountOrder,
): string[] | Promise<string[]> {
  const pool = candidateEngineAccounts(route, accounts);
  if (!order) return pool.map((a) => a.ref.accountId);
  const result = order(route, pool);
  return isPromise(result) ? Promise.resolve(result).then((ids) => orderedIds(pool, ids)) : orderedIds(pool, result);
}

/** 将 EngineUsage 映射成旧翻译账本用的 CachePoint；只有 main 回合且总量 > 0 才产生点 */
export function cachePointFromEngineUsage(usage: EngineUsage): CachePoint | null {
  if (usage.scope !== 'main') return null;
  const input = usage.input ?? 0;
  const create = usage.cacheWrite ?? 0;
  const read = usage.cacheRead ?? 0;
  const total = input + create + read;
  if (total <= 0) return null;
  const point: CachePoint = {
    id: usage.requestId,
    turn: 0,
    input,
    create,
    read,
    rate: (read / total) * 100,
  };
  if (usage.output !== null && usage.output !== undefined) point.output = usage.output;
  if (usage.model) point.model = usage.model;
  if (usage.cacheWrite1h !== null && usage.cacheWrite1h !== undefined && usage.cacheWrite1h > 0) {
    point.create1h = Math.min(usage.cacheWrite1h, create);
  }
  if (typeof usage.at === 'number' && Number.isFinite(usage.at) && usage.at > 0) point.at = usage.at;
  if (usage.estimated) point.estimated = true;
  return point;
}

/** 账号类型推断：优先调用方注入的回调，其次按账号 group / 路线 group 推断（不按引擎类型分支） */
export function inferAccountKind(
  route: Pick<EngineRouteStep, 'backend' | 'group'>,
  account: Pick<EngineAccountInfo, 'group'> | undefined,
  custom?: (backend: string, accountId: string) => LedgerAccountKind | null | undefined,
  accountId?: string,
): LedgerAccountKind | undefined {
  if (custom && accountId) {
    try {
      const kind = custom(route.backend, accountId);
      if (kind) return kind;
    } catch { /* 自定义解析失败时退回 group 推断 */ }
  }
  for (const token of [account?.group, route.group]) {
    if (!token) continue;
    if (token === 'api' || token === 'apiKey' || token === 'api-key' || token === 'wb' || token === 'third-party') return 'api';
    if (token === 'kiro') return 'kiro';
    if (token === 'claude' || token === 'chatgpt' || token === 'subscription' || token === 'codex' || token === 'agy') return 'subscription';
  }
  return undefined;
}

type ImageSupport = { unsupported: string } | { models: EngineModel[] };
type Probe = {
  machine: string;
  type: string;
  expires: number;
  result: Promise<unknown>;
  cancellable?: boolean;
};

// 每个 runner 只用一次。按 registry 隔离，翻译补位和辅助请求共用同一份账号能力。
const probeCaches = new WeakMap<EngineRegistry, Map<string, Probe>>();
const PROBE_CACHE_LIMIT = 64;
const PROBE_CACHE_TTL_MS = 60_000;

/** 账号/模型查询失败返回 undefined，交给实际打开会话时报告账号或模型错误。调用处紧接着就会打开会话，允许按需拉起虚拟机。 */
async function loadModels(engine: Engine, accountId?: string, signal?: AbortSignal): Promise<EngineModel[] | undefined> {
  try {
    const account = accountId ? { type: engine.type, machine: engine.machine, accountId } : undefined;
    const startVm = auxiliaryStartAllowed();
    if (signal && engine instanceof LocalEngine) return await engine.models({ account, openSignal: signal, startVm });
    return await engine.models({ ...(account ? { account } : {}), startVm });
  } catch {
    return;
  }
}

async function probeImages(
  engine: Engine, models: () => Promise<EngineModel[] | undefined>,
): Promise<ImageSupport | undefined> {
  const descriptor = await engine.describe();
  const capability = descriptor.capabilities.find((c) => c.id === 'images');
  if (!capability) {
    return { unsupported: `引擎「${descriptor.label}」（${descriptor.type}）不支持图片输入` };
  }
  if (capability.disabledReason) {
    return { unsupported: `引擎「${descriptor.label}」（${descriptor.type}）暂不支持图片输入：${capability.disabledReason}` };
  }
  const list = await models();
  return list && { models: list };
}

function cachedProbe<T>(
  registry: EngineRegistry, engine: Engine, accountId: string, kind: 'images' | 'models',
  load: () => Promise<T | undefined>, generation?: number, cancellable = false,
): Promise<T | undefined> {
  let cache = probeCaches.get(registry);
  if (!cache) {
    const entries = new Map<string, Probe>();
    // 每个 registry 只订阅一次，registry.dispose 统一清理。会话事件不扫描缓存。
    registry.watch((change) => {
      if (change.kind !== 'accounts' && change.kind !== 'engines') return;
      for (const [key, probe] of entries) {
        if (probe.machine === change.machine && (change.kind === 'engines' || probe.type === change.type)) {
          entries.delete(key);
        }
      }
    });
    probeCaches.set(registry, entries);
    cache = entries;
  }
  const { machine, type } = engine;
  const key = JSON.stringify([machine, type, accountId, kind, generation, auxiliaryStartAllowed()]);
  const hit = cache.get(key);
  // 可取消的预检只共享成功结果；在途请求由引擎单飞，分别计数等待者。
  if (hit && !hit.cancellable && hit.expires > Date.now()) return hit.result as Promise<T | undefined>;
  if (hit) cache.delete(key);
  if (cache.size >= PROBE_CACHE_LIMIT) cache.delete(cache.keys().next().value!);

  // 合并并发探测。失败不缓存，也不能删除变更事件后新建的条目。
  const result = load();
  const entry = { machine, type, result, expires: Date.now() + PROBE_CACHE_TTL_MS, cancellable };
  cache.set(key, entry);
  const discard = () => {
    if (cache.get(key)?.result === result) cache.delete(key);
  };
  void result.then((value) => { if (!value) discard(); else entry.cancellable = false; }, discard);
  return result;
}

const cachedModels = (registry: EngineRegistry, engine: Engine, accountId: string, generation?: number, signal?: AbortSignal) =>
  cachedProbe(registry, engine, accountId, 'models', () => loadModels(engine, accountId, signal), generation, !!signal && engine instanceof LocalEngine);

/**
 * 旧运行器会忽略或就近调整模型不支持的强度，新层则直接拒绝打开。这里按所选模型先调整好；
 * 模型不在列表或列表读取失败时不带默认值，明确指定的原样交给引擎判断。
 */
export async function fitEffort(
  registry: EngineRegistry, engine: Engine, accountId: string | undefined, modelId: string | undefined,
  requested: string | undefined, fallback: string | undefined, generation?: number, signal?: AbortSignal,
): Promise<string | undefined> {
  const wanted = requested ?? fallback;
  if (!wanted) return;
  const models = accountId ? await cachedModels(registry, engine, accountId, generation, signal) : await loadModels(engine, undefined, signal);
  const model = modelId ? models?.find((m) => m.id === modelId) : models?.find((m) => m.isDefault) ?? models?.[0];
  if (!model) return requested;
  return model.efforts.length ? nearest(model.efforts, wanted) : undefined;
}

/** 仅复用引擎能力和模型列表，每次按本次请求的模型判断。 */
export async function assertImagesSupported(
  engine: Engine,
  route: Pick<EngineRouteStep, 'model'>,
  accountId: string | undefined,
  modelId?: string | null,
  registry?: EngineRegistry,
  generation?: number,
): Promise<void> {
  const support = registry && accountId
    ? await cachedProbe(registry, engine, accountId, 'images',
      () => probeImages(engine, () => cachedModels(registry, engine, accountId, generation)), generation)
    : await probeImages(engine, () => loadModels(engine, accountId));
  if (!support) return;
  if ('unsupported' in support) throw fault('UNSUPPORTED', support.unsupported);
  const { models } = support;
  const wanted = modelId ?? route.model ?? undefined;
  const model = wanted ? models.find((m) => m.id === wanted) : models.find((m) => m.isDefault) ?? models[0];
  if (model && model.images === false) {
    throw fault('UNSUPPORTED', `模型「${model.label || model.id}」不支持图片输入`);
  }
}

function missingCli(backend: DelegateBackendId): Error {
  if (backend === 'claude') return new Error('未安装 Claude CLI');
  if (backend === 'pi') return new Error('未安装 Pi');
  // 旧 ACP 按 flavor.label 直接追加 CLI，包括「Kiro CLI CLI」。
  return new Error(`没有安装 ${groupLabel(backend)} CLI`);
}

/** 只转换适配器明确报告的 CLI 缺失。账号、出口、版本、注册中心等错误保留原样。 */
function cliProbeError(backend: string, reason?: string): Error | undefined {
  if (!isDelegateBackendId(backend) || !reason) return;
  const label = groupLabel(backend);
  if (reason === `未找到可用的 ${backend} CLI` || reason === `找不到可用的 ${label} CLI`
    || reason === `未安装 ${label}` || reason === `未安装 ${label} CLI` || reason === `没有安装 ${label} CLI`) {
    return missingCli(backend);
  }
}

export function runnerError(backend: string, error: unknown): Error {
  if (error instanceof EngineFault && error.code === 'ENGINE_UNAVAILABLE') {
    return cliProbeError(backend, error.message) ?? error;
  }
  return error instanceof Error ? error : new Error(String(error));
}

function missingAccount(backend: string): Error {
  const label = isDelegateBackendId(backend) ? groupLabel(backend) : backend;
  return new NoTranslateAccountError(`没有可用的 ${label} 账号（未登录或已停用）`);
}

function closedReason(data: { reason: string; error?: { message?: string } }): string {
  return data.error?.message ?? `翻译会话已结束（${data.reason}）`;
}

/**
 * 创建翻译运行器工厂。每个 create 返回的 runner 只能 run 一次；
 * 选号异步完成后打开 ephemeral 会话并调用 warm()，warm 成功才 resolve ready。
 * 缓存上一次 engine.accounts() 结果，使后续 create 能同步确定 accountId（TranslateEngine acquire 需要）。
 */
export function createEngineRunnerFactory(deps: EngineRunnerFactoryOptions): EngineTranslateRunnerFactory {
  const accountCache = new Map<string, EngineAccountInfo[]>();
  const cacheKey = (type: string, machine: string | undefined): string =>
    `${machine ?? deps.machine ?? deps.registry.machine}\0${type}`;
  const rememberAccounts = (type: string, machine: string | undefined, accounts: EngineAccountInfo[]): void => {
    accountCache.set(cacheKey(type, machine), accounts);
  };

  function readCache(route: EngineRouteStep, exclude: readonly string[], available: (id: string) => boolean): { accountId?: string; account?: EngineAccountInfo } {
    const cached = accountCache.get(cacheKey(route.backend, deps.machine));
    if (!cached) return {};
    let ids: string[] | Promise<string[]>;
    try {
      ids = orderedAccountIds(route, cached, deps.order);
    } catch {
      return {};
    }
    if (isPromise(ids)) return {};
    const id = pickAccount(ids.filter(available), exclude);
    return { accountId: id, account: id ? cached.find((a) => a.ref.accountId === id) : undefined };
  }

  function eligibleAccount(
    accounts: readonly EngineAccountInfo[],
    route: EngineRouteStep,
    accountId: string,
    exclude: readonly string[],
  ): EngineAccountInfo | undefined {
    if (exclude.includes(accountId)) return undefined;
    return candidateEngineAccounts(route, accounts).find((a) => a.ref.accountId === accountId);
  }

  return {
    create(route, opts) {
      const exclude = opts?.exclude ? [...opts.exclude] : [];
      const { candidates, executionGeneration } = deps;
      const startVm = opts?.startVm === true && vmStartAllowed();
      const available = (id: string) => startVm || deps.backgroundAvailable?.(route.backend, id) !== false;
      let picked: ReturnType<typeof pickTranslateAccount>;
      if (candidates) {
        picked = pickTranslateAccount(candidates(route).filter(available), exclude, executionGeneration
          ? { executionGeneration: (id) => executionGeneration(route.backend, id) } : {});
        if (!picked) throw missingAccount(route.backend);
      }
      // 选定后账号重新登录过就失效。已释放不算失效：调用方在跑完之后还要核对一次。
      const current = picked?.accountCurrent ?? (() => true);
      const checkAccount = () => { if (!current()) throw new StaleTranslateAccountError(); };
      const cached = picked ? {} : readCache(route, exclude, available);
      let accountId: string | undefined = picked?.accountId ?? cached.accountId;
      let selectedAccount: EngineAccountInfo | undefined = cached.account;
      let modelLabel: string | undefined = !deps.actualModelOnly && typeof route.model === 'string' && route.model ? route.model : undefined;
      let disposed = false;
      let readySettled = false;
      let used = false;
      let session: EngineSession | undefined;
      let bindingRef: Binding | undefined;
      let engineRef: Engine | undefined;
      let monitorAbort: AbortController | undefined;
      let closePromise: Promise<void> | undefined;
      const waiting = new AbortController();

      let resolveReady!: () => void;
      let rejectReady!: (e: Error) => void;
      const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
      ready.catch(() => {});
      let resolveExited!: (reason: string) => void;
      const exited = new Promise<string>((res) => { resolveExited = res; });

      const settleReadyError = (e: Error): void => {
        if (readySettled) return;
        readySettled = true;
        rejectReady(e);
      };
      const settleReady = (): void => {
        if (readySettled) return;
        readySettled = true;
        resolveReady();
      };

      let warming: Promise<void> | undefined;
      let stopDeadline: AbortController | undefined;
      const closeCurrent = (): Promise<void> => {
        if (closePromise) return closePromise;
        const current = session;
        if (!current) return Promise.resolve();
        closePromise = Promise.resolve().then(async () => {
          // serialStop 会取消 StartAttempt；其 cleanup 不等尚未返回的 driver.start。
          // 显式停止在期限内先等原始预热交接句柄，再关闭；旧 dispose 仍立即取消。
          if (warming && stopDeadline) {
            try { await waitOrAbort(warming, stopDeadline.signal); }
            catch { /* 启动失败不等于回收失败；后者由 close 连同迟到句柄一起确认。 */ }
          }
          await current.close();
        });
        // 旧 dispose 是即弃接口；保留原 Promise 的拒绝给等待停止的调用方。
        void closePromise.catch(() => {});
        return closePromise;
      };

      const dispose = (): void => {
        if (!disposed) {
          disposed = true;
          // 已占用的待命仍被 TranslateEngine 监听。主动释放只唤醒等待者，
          // run 检查 disposed 抛「已取消」，ready 拒绝留给真实启动失败。
          settleReady();
        }
        waiting.abort();
        monitorAbort?.abort();
        void closeCurrent();
      };

      const startMonitor = (current: EngineSession, ac: AbortController): void => {
        void (async () => {
          try {
            const state = current.state();
            if (!disposed && state.status === 'exited') {
              resolveExited(state.error?.message ?? '翻译会话已退出');
              return;
            }
          } catch { /* 会话已失效时由事件流/run 报错 */ }
          try {
            for await (const event of current.events(undefined, { signal: ac.signal })) {
              // Pi 在预热时通过 settings 报告实际模型，早于本轮的事件订阅。
              if (deps.actualModelOnly && event.kind === 'settings' && textPolicy(route.backend)?.warmSettingsModel && event.data.model) {
                modelLabel = event.data.model;
              }
              if (event.kind !== 'closed') continue;
              if (!disposed) resolveExited(closedReason(event.data));
              return;
            }
          } catch { /* 被 dispose 中止或会话已失效 */ }
        })();
      };

      const withTextDirect = <T>(fn: () => T): T =>
        withVmStart(startVm, () => isDelegateBackendId(route.backend) ? withDirectScope({ origin: 'text', backend: route.backend }, fn) : fn());

      const init = async (): Promise<void> => {
        try {
          // 旧链路在挑号前等代理就绪；只在接旧候选账号时保留，不注入时行为同改前。
          if (picked && proxyPending()) await waitProxyReady({ signal: waiting.signal });
          if (disposed) return;
          checkAccount();
          const engine = await deps.registry.get(route.backend, deps.machine);
          engineRef = engine;
          if (disposed) return;
          const accounts = await engine.accounts();
          if (disposed) return;
          if (!(accountId && isTesting(engine.type, accountId))) {
            rememberAccounts(engine.type, engine.machine, accounts);
            rememberAccounts(route.backend, deps.machine, accounts);
          }

          let chosen = picked
            // 候选已由旧链路筛过。unknown 放行，由引擎启动时判断；测试链中允许停用账号。
            ? accounts.find((a) => a.ref.accountId === accountId && (a.state !== 'disabled' || isTesting(engine.type, accountId)) && a.state !== 'auth-required')
            : accountId && available(accountId) ? eligibleAccount(accounts, route, accountId, exclude) : undefined;
          if (!chosen && picked) throw missingAccount(route.backend);
          if (!chosen) {
            accountId = undefined;
            const ids = await orderedAccountIds(route, accounts, deps.order);
            if (disposed) return;
            const id = pickAccount(ids.filter(available), exclude);
            chosen = id ? accounts.find((a) => a.ref.accountId === id) : undefined;
            if (!chosen) throw missingAccount(engine.type);
            accountId = chosen.ref.accountId;
          }
          if (!accountId) throw missingAccount(route.backend);
          selectedAccount = chosen;
          // 先绑定账号，让失败留在该账号的 ready 上，自动路线仍能排除它继续选号。
          if (deps.cliInstalled && isDelegateBackendId(route.backend) && engine instanceof LocalEngine &&
              engine.registry.placement.resolve(chosen.ref).mode === 'host' && deps.cliInstalled(route.backend) === false) {
            throw missingCli(route.backend);
          }

          const cwd = resolveCwd(deps.cwd);
          const systemPrompt = opts?.systemPrompt ?? translateSystemPromptHot();
          const modelId = typeof route.model === 'string' && route.model ? route.model : undefined;
          const asked = normalizeEffort(opts?.effort ?? route.effort);
          // 旧 Claude/Pi/ACP 运行器把 persistent 当作未指定，只有 Codex 认它。
          const requested = picked && asked === 'persistent' && !textPolicy(route.backend)?.persistent ? undefined : asked;
          const resolveEffort = deps.defaultEffort ?? (picked ? oneshotDefaultEffort : undefined);
          const effort = resolveEffort
            ? await fitEffort(deps.registry, engine, accountId, modelId, requested, resolveEffort(route.backend), picked?.accountGeneration)
            : requested;
          if (disposed) return;
          checkAccount();
          // 从 open 返回起就由 closeCurrent 独占句柄。info 失败和停止竞争也只关闭一次。
          const target = { type: route.backend, machine: deps.machine, accountId };
          const currentEngine = await withTextDirect(() => deps.registry.get(target.type, target.machine));
          if (disposed) return;
          checkAccount();
          if (deps.frontOnly && (currentEngine.machine !== deps.registry.machine || !modelId || !accountId)) {
            throw new Error('前台引擎绑定无效');
          }
          const opened = await withTextDirect(() => currentEngine.open({
            ...(deps.frontOnly ? { resources: { tools: { only: [] } } } : {}),
            account: accountRef(target, currentEngine.machine), kind: 'oneshot',
            ...(modelId !== undefined ? { model: modelId } : {}),
            ...(effort !== undefined ? { effort } : {}),
            cwd, systemPrompt,
          }));
          session = opened;
          if (disposed) { void closeCurrent(); return; }
          const info = await waitOrAbort(withTextDirect(() => opened.info()), waiting.signal);
          if (disposed) return;
          checkBinding(info, target);
          if (deps.frontOnly && (info.kind !== 'oneshot' || info.account.machine !== deps.registry.machine ||
              info.paths || info.model !== modelId || info.resources?.tools?.only?.length !== 0)) {
            throw new Error('前台会话未满足隔离要求');
          }
          const binding = { session: opened, info };
          bindingRef = binding;
          accountId = binding.info.account.accountId;
          selectedAccount = accounts.find((a) => a.ref.accountId === accountId) ?? selectedAccount;
          if (!deps.actualModelOnly && !modelLabel && binding.info.model) modelLabel = binding.info.model;

          const ac = new AbortController();
          monitorAbort = ac;
          startMonitor(session, ac);
          checkAccount();
          warming = withTextDirect(() => opened.warm());
          await waitOrAbort(warming, waiting.signal);
          warming = undefined;
          if (disposed) return;
          checkAccount();
          settleReady();
        } catch (e) {
          if (disposed) return;
          const error = current() ? runnerError(route.backend, e) : new StaleTranslateAccountError();
          settleReadyError(error);
          resolveExited(error.message);
          void closeCurrent();
        }
      };

      const cancellation = new AbortController();
      const run = async (r: ObservedRun): Promise<TranslateRunResult> => {
        if (used) throw new Error('翻译进程只能用一次');
        used = true;
        if (r.signal.aborted) {
          dispose();
          throw new Error('已取消');
        }
        let readyResolved = false;
        try {
          await waitForReady(ready, r.signal);
          if (r.signal.aborted) throw new Error('已取消');
          if (disposed || !bindingRef || !session) throw new Error('已取消');
          readyResolved = true;
          const binding = bindingRef;
          if (r.images?.length) {
            if (!engineRef) throw fault('ENGINE_UNAVAILABLE', '引擎不可用');
            await assertImagesSupported(engineRef, route, accountId, route.model || binding.info.model, deps.registry, picked?.accountGeneration);
          }
          checkTranslatePrompt(r.signal, current);
          const content: EngineContent[] = [
            { type: 'text', text: opts?.rawMessage ? r.text : translateUserMessage(r.lang, r.text) },
            ...(r.images ?? []).map((img) => ({ type: 'image' as const, data: img.data, mediaType: img.mimeType })),
          ];
          const accountKind = inferAccountKind(route, selectedAccount, deps.accountKind, accountId);
          const usageMeta: TranslateUsageMeta = {
            backend: route.backend as LedgerBackend,
            account: accountId,
            ...(accountKind ? { accountKind } : {}),
          };
          let text = '';
          let streamed = false;
          let fullText: string | undefined;
          let emitted = false;
          let modelName: string | undefined;
          let lastRetry: string | undefined;
          const emit = (part: string): void => {
            if (!part) return;
            emitted = true;
            text += part;
            r.onDelta(part);
          };
          let end: TurnResult;
          try {
            end = await withTextDirect(() => runTurn(binding, {
              messageId: randomUUID(),
              content,
              source: 'system',
            }, {
              signal: r.signal,
              onSendState: r.onSendState,
              onStopEvidence: r.onStopEvidence,
              drainUsage: !!r.onStopEvidence,
              closeAfterTurn: r.onStopEvidence ? closeCurrent : undefined,
              onEvent(event) {
                if (event.kind === 'notice' && event.data.code === 'api_retry') {
                  lastRetry = /^HTTP [45]\d\d(?: authentication_failed)?$/.test(event.data.message)
                    ? event.data.message
                    : undefined;
                  return;
                }
                if (event.kind === 'usage') {
                  if (event.data.model) modelName = event.data.model;
                  if (r.onUsage) {
                    const point = cachePointFromEngineUsage(event.data);
                    if (point) {
                      try {
                        r.onUsage(point, usageMeta);
                      } catch { /* 用量只为记账 */ }
                    }
                  }
                  return;
                }
                if (event.kind === 'settings' && event.data.model) modelName = event.data.model;
                if (event.kind !== 'message') return;
                const chunk = assistantText(event.data);
                if (!chunk) return;
                if (chunk.delta) {
                  if (fullText !== undefined) return;
                  if (chunk.text) {
                    streamed = true;
                    emit(chunk.text);
                  }
                  return;
                }
                if (fullText !== undefined) return;
                fullText = chunk.text;
                if (!streamed) emit(chunk.text);
                else if (chunk.text.startsWith(text)) emit(chunk.text.slice(text.length));
              },
            }));
          } catch (e) {
            if (r.signal.aborted) throw new Error(lastRetry ? `上游重试超时（${lastRetry}）` : '已取消');
            throw e;
          }
          if (end.error) throw new EngineFault(end.error);
          if (end.outcome !== 'ok') throw fault('CANCELLED', '翻译请求未完成');
          const finalText = end.text ? end.text : fullText ?? text;
          if (!emitted && finalText) emit(finalText);
          const model = modelName ?? (deps.actualModelOnly ? modelLabel : binding.info.model ?? modelLabel);
          return { text: finalText, ...(model ? { model } : {}) };
        } catch (e) {
          if (!r.signal.aborted && !current()) throw new StaleTranslateAccountError();
          throw e;
        } finally {
          dispose();
          // 预热期间取消不阻塞业务返回；显式 stop 单独等待预热与关闭。
          // 旧翻译请求不因关闭失败触发候选重试。观察模式和 stop 均保留真实拒绝。
          if (readyResolved && r.onStopEvidence) await closeCurrent();
          else if (readyResolved) await closeCurrent().catch(() => {});
          else void closeCurrent();
        }
      };

      const started = withVmStart(startVm, init);
      let active: Promise<TranslateRunResult> | undefined;
      let stopping: Promise<void> | undefined;
      function stop(): Promise<void> {
        if (stopping) return stopping;
        const deadline = stopDeadline = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            deadline.abort();
            dispose();
            reject(new Error('单轮会话停止超时'));
          }, 5000);
        });
        const settled = Promise.resolve().then(async () => {
          // 已发送的回合由 run 在尾部观察后释放；未就绪也等迟到的 open 和真实关闭。
          await Promise.allSettled([started, active]);
          await closeCurrent();
        });
        stopping = Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
        cancellation.abort();
        if (!active) dispose();
        return stopping;
      }
      const runner: ObservedRunner = {
        oneShot: true,
        get frontBinding() {
          const info = deps.frontOnly && bindingRef?.info;
          return info ? { account: { ...info.account }, model: info.model } : undefined;
        },
        get modelLabel() { return modelLabel; },
        get accountId() { return accountId; },
        ...(picked ? {
          accountFamily: route.backend as AccountFamily,
          accountGeneration: picked.accountGeneration,
          accountCurrent: current,
        } : {}),
        ready,
        exited,
        run(request) {
          if (used || stopping) return Promise.reject(new Error('翻译进程只能用一次'));
          const signal = AbortSignal.any([request.signal, cancellation.signal]);
          return active = run({ ...request, signal });
        },
        stop,
        dispose,
      };
      return runner;
    },
  };
}

/** 别名：语义更完整的工厂名；两者是同一个函数 */
export const createEngineTranslateRunnerFactory = createEngineRunnerFactory;

export const ACCOUNT_TEST_REPLY_MAX = 200;

export interface AccountTestDeps {
  namespaceOf(ref: AccountRef): string | null | undefined;
  blockedReason?(ref: AccountRef): string | undefined;
  vmUse: VmUseTracker;
  vmUseFor?(ref: AccountRef): VmUseTracker;
  factory(accountId: string, opts?: { vm: boolean }): TranslateRunnerFactory;
  models?(type: DelegateBackendId, accountId: string, signal?: AbortSignal): Promise<EngineModel[]>;
  now?: () => number;
}

export interface RunAccountTestOptions {
  /** 只有用户主动测试可申请启动。 */
  startVm?: boolean;
  type: DelegateBackendId;
  id: string;
  model?: string | null;
  effort?: string | null;
  pickModel?: (models: EngineModel[]) => { model: string | null; effort?: string | null };
  prompt: string;
  systemPrompt?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  timeoutError?: string;
  cancelError?: string;
}

const SAFE_RETRY_REJECT_RE = /^上游拒绝请求（HTTP [45]\d\d(?: authentication_failed)?）$/;
const SAFE_RETRY_TIMEOUT_RE = /^上游重试超时（HTTP [45]\d\d(?: authentication_failed)?）$/;

/** 账号测试错误归类与白名单放行：禁止回显 CLI 帧、stderr、模型回复或异常原文。 */
function formatAccountTestError(
  e: unknown,
  opts: { isVm: boolean; timedOut: boolean; canceled: boolean; timeoutError?: string; cancelError?: string },
): string {
  const fallback = opts.isVm ? '虚拟机连通性测试失败' : '账号连通性测试失败';
  if (opts.canceled && !opts.timedOut) return opts.cancelError ?? '测试已取消';
  if (opts.timedOut) {
    if (e instanceof Error && SAFE_RETRY_TIMEOUT_RE.test(e.message)) return e.message;
    return opts.timeoutError ?? '连通性测试超时';
  }
  if (e instanceof EngineFault) {
    const { code, message, detail } = e.error;
    if (detail?.apiRetry === true && SAFE_RETRY_REJECT_RE.test(message)) return message;
    if (detail && typeof detail === 'object' && 'setup' in detail && detail.setup) return message;
    switch (code) {
      case 'AUTH_REQUIRED': return '登录已失效，请重新登录';
      case 'QUOTA_EXCEEDED': return '账号额度已用尽';
      case 'RATE_LIMITED': return '请求过于频繁，请稍后再试';
      case 'EGRESS_BLOCKED': return '网络出口尚未就绪，请检查网络设置';
      case 'ACCOUNT_NOT_FOUND': return '指定账号不存在';
      case 'ACCOUNT_UNAVAILABLE': return '该账号暂不可用';
      case 'MODEL_UNAVAILABLE': return '当前账号不支持所选模型';
      case 'TIMEOUT': return opts.timeoutError ?? '连通性测试超时';
      case 'CANCELLED': return opts.cancelError ?? '测试已取消';
      default: return fallback;
    }
  }
  if (e instanceof NoTranslateAccountError) return e.message;
  return fallback;
}

/** 统一账号连通性测试：本机与虚拟机均走新引擎一次性会话，按 namespaceOf 分流。 */
export async function runAccountTest(
  deps: AccountTestDeps,
  opts: RunAccountTestOptions,
): Promise<AccountTestResult> {
  const now = deps.now ?? Date.now;
  const startMs = now();
  const initialModel = opts.model ?? '';
  const ref: AccountRef = { machine: 'local', type: opts.type, accountId: opts.id };
  const ns = deps.namespaceOf(ref);
  if (ns === '' || ns === undefined) {
    return {
      ok: false,
      model: initialModel,
      ms: Math.max(0, now() - startMs),
      error: deps.blockedReason?.(ref) || '请先到“虚拟机与网络”为该账号选择网络',
    };
  }
  const isVm = ns !== null;
  if (opts.signal?.aborted) {
    return { ok: false, model: initialModel, ms: Math.max(0, now() - startMs), error: opts.cancelError ?? '测试已取消' };
  }
  let vmLease: VmUseLease | undefined;
  if (isVm) {
    try {
      vmLease = await (deps.vmUseFor ? deps.vmUseFor(ref) : deps.vmUse).acquire(
        { kind: 'account-test', id: `account-test:${opts.type}:${opts.id}:${randomUUID()}` },
        { start: opts.startVm === true && vmStartAllowed(), signal: opts.signal },
      );
    } catch (e) {
      if (opts.signal?.aborted) {
        return { ok: false, model: initialModel, ms: Math.max(0, now() - startMs), error: opts.cancelError ?? '测试已取消' };
      }
      return {
        ok: false,
        model: initialModel,
        ms: Math.max(0, now() - startMs),
        error: e instanceof EngineFault && e.code === 'vm_not_running'
          ? '虚拟机未运行，无法测试该账号'
          : formatAccountTestError(e, { isVm: true, timedOut: false, canceled: false, timeoutError: opts.timeoutError, cancelError: opts.cancelError }),
      };
    }
  }
  const exec = async (): Promise<AccountTestResult> => {
    let runner: TranslateRunner | undefined;
    let chosenModel: string | null = opts.model ?? null;
    let chosenEffort: string | null = opts.effort ?? null;
    let timedOut = false;
    const ac = new AbortController();
    const onCancel = () => ac.abort();
    opts.signal?.addEventListener('abort', onCancel, { once: true });
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, opts.timeoutMs);
    timer.unref?.();
    try {
      if (opts.pickModel) {
        let list: EngineModel[] = [];
        if (deps.models) {
          try { list = await deps.models(opts.type, opts.id, ac.signal); } catch { list = []; }
        }
        if (ac.signal.aborted) throw new Error('已取消');
        const picked = opts.pickModel(list);
        chosenModel = picked.model;
        chosenEffort = picked.effort ?? null;
      }
      runner = deps.factory(opts.id, { vm: isVm }).create(
        { backend: opts.type, group: opts.type, model: chosenModel, effort: chosenEffort },
        { systemPrompt: opts.systemPrompt ?? 'Reply with OK only.', rawMessage: true, startVm: opts.startVm === true },
      );
      const result = await runner.run({ text: opts.prompt, lang: 'en', signal: ac.signal, onDelta: () => {} });
      const trimmed = result.text.trim();
      const reply = trimmed ? trimmed.slice(0, ACCOUNT_TEST_REPLY_MAX) : undefined;
      return {
        ok: true,
        model: result.model || chosenModel || '',
        ms: Math.max(0, now() - startMs),
        ...(reply ? { reply } : {}),
      };
    } catch (e) {
      const msg = formatAccountTestError(e, {
        isVm,
        timedOut,
        canceled: !!opts.signal?.aborted,
        timeoutError: opts.timeoutError,
        cancelError: opts.cancelError,
      });
      return { ok: false, model: chosenModel || initialModel, ms: Math.max(0, now() - startMs), error: msg };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onCancel);
      runner?.dispose();
    }
  };
  try {
    return await withVmStart(opts.startVm === true, () => isVm ? exec() : testingAccount({ type: opts.type, accountId: opts.id }, exec));
  } finally {
    vmLease?.release();
  }
}

export type { TextRouteStep, TranslateRunnerFactory };
