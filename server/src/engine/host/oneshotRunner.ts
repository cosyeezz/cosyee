// 新 Engine 层的一问一答翻译运行器工厂：兼容旧 TranslateRunnerFactory 接口，
// 每次创建都走新的 ephemeral/oneshot 会话（不保留历史、默认禁用全部工具），
// 预热就是提前 open + warm()（进程起好但不调用模型）；用完由 TranslateEngine 丢弃并补位。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type {
  CachePoint, EngineAccountInfo, EngineContent, EngineModel, EngineUsage,
  LedgerAccountKind, LedgerBackend,
} from '@cosyee/shared';
import { EngineFault, fault, type Engine, type EngineRegistry, type EngineSession } from '../contract.js';
import { openSession, type Binding } from '../consumers/session.js';
import { assistantText, runTurn, type TurnResult } from '../consumers/turn.js';
import {
  NoTranslateAccountError, pickAccount, type TranslateCreateOptions, type TranslateRun,
  type TranslateRunResult, type TranslateRunner, type TranslateRunnerFactory, type TextRouteStep,
  type TranslateUsageMeta,
} from '../../translate/engine.js';
import { translateSystemPromptHot, translateUserMessage } from '../../translate/prompt.js';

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
  registry: EngineRegistry;
  /** 固定空工作目录（通常 translate/）；字符串或延迟取值的函数 */
  cwd: string | (() => string);
  machine?: string;
  order?: EngineAccountOrder;
  accountKind?: (backend: string, accountId: string) => LedgerAccountKind | null | undefined;
  log?: (msg: string) => void;
}

/** 满足旧 TranslateRunnerFactory，同时 create 接受任意 backend 字符串的路线 */
export interface EngineTranslateRunnerFactory extends TranslateRunnerFactory {
  create(route: EngineRouteStep, opts?: TranslateCreateOptions): TranslateRunner;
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

/**
 * 图片输入支持检查：先看引擎 capability 是否声明且未禁用，再看所选模型是否 images === false。
 * 不支持时给出明确错误，避免落到运行时的通用「该引擎不支持此操作」。
 */
export async function assertImagesSupported(
  engine: Engine,
  route: Pick<EngineRouteStep, 'model'>,
  accountId: string | undefined,
  modelId?: string | null,
): Promise<void> {
  const descriptor = await engine.describe();
  const capability = descriptor.capabilities.find((c) => c.id === 'images');
  if (!capability) {
    throw fault('UNSUPPORTED', `引擎「${descriptor.label}」（${descriptor.type}）不支持图片输入`);
  }
  if (capability.disabledReason) {
    throw fault('UNSUPPORTED', `引擎「${descriptor.label}」（${descriptor.type}）暂不支持图片输入：${capability.disabledReason}`);
  }
  let models: EngineModel[];
  try {
    models = await engine.models(accountId
      ? { account: { type: engine.type, machine: engine.machine, accountId } }
      : undefined);
  } catch {
    // 账号/模型查询失败交给 openSession 报更准确的账号或模型错误
    return;
  }
  const wanted = modelId ?? route.model ?? undefined;
  const model = wanted ? models.find((m) => m.id === wanted) : models.find((m) => m.isDefault) ?? models[0];
  if (model && model.images === false) {
    throw fault('UNSUPPORTED', `模型「${model.label || model.id}」不支持图片输入`);
  }
}

function noAccountError(route: EngineRouteStep): NoTranslateAccountError {
  const label = route.group || route.backend;
  return new NoTranslateAccountError(`没有可用的 ${label} 账号（未登录或已停用）`);
}

function closedReason(data: { reason: string; error?: { message?: string } }): string {
  return data.error?.message ?? `翻译会话已结束（${data.reason}）`;
}

function waitForReady(ready: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('已取消'));
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error('已取消')));
    signal.addEventListener('abort', onAbort, { once: true });
    ready.then(() => finish(resolve), (e) => finish(() => reject(e)));
  });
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

  function readCache(route: EngineRouteStep, exclude: readonly string[]): { accountId?: string; account?: EngineAccountInfo } {
    const cached = accountCache.get(cacheKey(route.backend, deps.machine));
    if (!cached) return {};
    let ids: string[] | Promise<string[]>;
    try {
      ids = orderedAccountIds(route, cached, deps.order);
    } catch {
      return {};
    }
    if (isPromise(ids)) return {};
    const id = pickAccount(ids, exclude);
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
      const cached = readCache(route, exclude);
      let accountId: string | undefined = cached.accountId;
      let selectedAccount: EngineAccountInfo | undefined = cached.account;
      let modelLabel: string | undefined = typeof route.model === 'string' && route.model ? route.model : undefined;
      let disposed = false;
      let readySettled = false;
      let used = false;
      let session: EngineSession | undefined;
      let bindingRef: Binding | undefined;
      let engineRef: Engine | undefined;
      let monitorAbort: AbortController | undefined;
      let closePromise: Promise<void> | undefined;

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

      const closeCurrent = (): Promise<void> => {
        if (closePromise) return closePromise;
        const current = session;
        if (!current) return Promise.resolve();
        closePromise = Promise.resolve().then(() => current.close()).catch(() => {});
        return closePromise;
      };

      const dispose = (): void => {
        if (!disposed) {
          disposed = true;
          settleReadyError(new Error('已取消'));
        }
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
              if (event.kind !== 'closed') continue;
              if (!disposed) resolveExited(closedReason(event.data));
              return;
            }
          } catch { /* 被 dispose 中止或会话已失效 */ }
        })();
      };

      const init = async (): Promise<void> => {
        try {
          if (disposed) { settleReadyError(new Error('已取消')); return; }
          const engine = await deps.registry.get(route.backend, deps.machine);
          engineRef = engine;
          if (disposed) { settleReadyError(new Error('已取消')); return; }
          const accounts = await engine.accounts();
          if (disposed) { settleReadyError(new Error('已取消')); return; }
          rememberAccounts(engine.type, engine.machine, accounts);
          rememberAccounts(route.backend, deps.machine, accounts);

          let chosen = accountId ? eligibleAccount(accounts, route, accountId, exclude) : undefined;
          if (!chosen) {
            accountId = undefined;
            const ids = await orderedAccountIds(route, accounts, deps.order);
            if (disposed) { settleReadyError(new Error('已取消')); return; }
            const picked = pickAccount(ids, exclude);
            if (!picked) throw noAccountError(route);
            accountId = picked;
            chosen = accounts.find((a) => a.ref.accountId === picked);
            if (!chosen) throw noAccountError(route);
          }
          selectedAccount = chosen;

          const cwd = resolveCwd(deps.cwd);
          const systemPrompt = opts?.systemPrompt ?? translateSystemPromptHot();
          const effort = normalizeEffort(opts?.effort ?? route.effort);
          const modelId = typeof route.model === 'string' && route.model ? route.model : undefined;
          const binding = await openSession(deps.registry, {
            type: route.backend,
            ...(deps.machine !== undefined ? { machine: deps.machine } : {}),
            accountId,
            ...(modelId !== undefined ? { model: modelId } : {}),
            ...(effort !== undefined ? { effort } : {}),
            cwd,
            systemPrompt,
          }, 'oneshot');
          if (disposed) {
            closePromise ??= Promise.resolve().then(() => binding.session.close()).catch(() => {});
            settleReadyError(new Error('已取消'));
            await closePromise;
            return;
          }
          session = binding.session;
          bindingRef = binding;
          accountId = binding.info.account.accountId;
          selectedAccount = accounts.find((a) => a.ref.accountId === accountId) ?? selectedAccount;
          if (!modelLabel && binding.info.model) modelLabel = binding.info.model;

          const ac = new AbortController();
          monitorAbort = ac;
          startMonitor(session, ac);
          await session.warm();
          if (disposed) {
            settleReadyError(new Error('已取消'));
            await closeCurrent();
            return;
          }
          settleReady();
        } catch (e) {
          const error = e instanceof Error ? e : new Error(String(e));
          if (disposed) {
            settleReadyError(new Error('已取消'));
            await closeCurrent();
            return;
          }
          settleReadyError(error);
          resolveExited(error.message);
          void closeCurrent();
        }
      };

      const run = async (r: TranslateRun): Promise<TranslateRunResult> => {
        if (used) throw new Error('翻译进程只能用一次');
        used = true;
        if (r.signal.aborted) {
          dispose();
          throw new Error('已取消');
        }
        let readyResolved = false;
        try {
          await waitForReady(ready, r.signal);
          readyResolved = true;
          if (r.signal.aborted) throw new Error('已取消');
          if (disposed || !bindingRef || !session) throw new Error('已取消');
          const binding = bindingRef;
          if (r.images?.length) {
            if (!engineRef) throw fault('ENGINE_UNAVAILABLE', '引擎不可用');
            await assertImagesSupported(engineRef, route, accountId, route.model || binding.info.model || undefined);
          }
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
          const emit = (part: string): void => {
            if (!part) return;
            emitted = true;
            text += part;
            r.onDelta(part);
          };
          let end: TurnResult;
          try {
            end = await runTurn(binding, {
              messageId: randomUUID(),
              content,
              source: 'system',
            }, {
              signal: r.signal,
              onEvent(event) {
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
            });
          } catch (e) {
            if (r.signal.aborted) throw new Error('已取消');
            throw e;
          }
          if (end.error) throw new EngineFault(end.error);
          if (end.outcome !== 'ok') throw fault('CANCELLED', '翻译请求未完成');
          const finalText = end.text ? end.text : fullText ?? text;
          if (!emitted && finalText) emit(finalText);
          const model = modelName ?? binding.info.model ?? modelLabel;
          return { text: finalText, ...(model ? { model } : {}) };
        } finally {
          dispose();
          // 预热尚未完成就被取消/释放时，close 会排在尚未返回的 driver.start 后面；
          // 此时不阻塞取消方，等进程启动返回后由串行队列继续关闭，避免取消被慢启动拖住。
          if (readyResolved) await closeCurrent();
          else void closeCurrent();
        }
      };

      const runner: TranslateRunner = {
        oneShot: true,
        get modelLabel() { return modelLabel; },
        get accountId() { return accountId; },
        ready,
        exited,
        run,
        dispose,
      };
      void init();
      return runner;
    },
  };
}

/** 别名：语义更完整的工厂名；两者是同一个函数 */
export const createEngineTranslateRunnerFactory = createEngineRunnerFactory;

export type { TextRouteStep, TranslateRunnerFactory };
