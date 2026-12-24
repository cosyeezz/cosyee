// 新 Engine 层版的通用单轮辅助文本生成：与旧 translate/auxiliaryText.ts 的 runAuxiliaryText
// 保持相同入参/出参形状，但内部完全走 engine/consumers/oneshot.ts 的 oneShot（临时会话、不留历史、
// 默认无工具），保留路线链、同候选额度换号、validate 清洗、超时、取消、用量回调与「首个增量后失败不换路线」。
import fs from 'node:fs';
import {
  isDelegateBackendId,
  type EngineAccountInfo, type EngineContent, type EngineSessionInfo, type LedgerAccountKind, type LedgerBackend, type SubagentRoute,
} from '@cosyee/shared';
import { routeChain } from '../../delegate/routes.js';
import type { Engine, EngineRegistry } from '../contract.js';
import { oneShot } from '../consumers/oneshot.js';
import type { TextRouteStep, TranslateQuotaHooks, TranslateRun, TranslateUsageMeta } from '../../translate/engine.js';
import type {
  AuxiliaryTextRequest, AuxiliaryTextResult, AuxiliaryTextUsageInfo,
} from '../../translate/auxiliaryText.js';
import {
  assertImagesSupported, cachePointFromEngineUsage, checkRunnerCli, inferAccountKind, noAccountError,
  orderedAccountIds, runnerError, type EngineAccountOrder, type EngineRouteStep, type EngineRunnerFactoryOptions,
} from './oneshotRunner.js';
import { withDirectScope } from './directScope.js';

export type {
  AuxiliaryTextRequest, AuxiliaryTextResult, AuxiliaryTextUsageInfo,
} from '../../translate/auxiliaryText.js';

/** 新层依赖：registry + 固定工作目录；其余钩子与旧 runAuxiliaryText 的 deps 对应 */
export interface AuxiliaryTextDeps {
  registry: EngineRegistry;
  cwd: string | (() => string);
  machine?: string;
  cliInstalled?: EngineRunnerFactoryOptions['cliInstalled'];
  quota?: TranslateQuotaHooks;
  log?: (msg: string) => void;
  /** 可选账号排序（如把额度用尽的排后），语义同 oneshotRunner 的 order */
  order?: EngineAccountOrder;
  accountKind?: (backend: string, accountId: string) => LedgerAccountKind | null | undefined;
}

function resolveCwd(source: string | (() => string)): string {
  const cwd = typeof source === 'function' ? source() : source;
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('缺少工作目录');
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch {
    // mock / 特殊测试引擎不依赖真实目录；真实引擎启动时会报告目录错误
  }
  return cwd;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function usageMeta(
  step: EngineRouteStep,
  account: EngineAccountInfo | undefined,
  custom: ((backend: string, accountId: string) => LedgerAccountKind | null | undefined) | undefined,
  accountId: string,
): TranslateUsageMeta {
  const accountKind = inferAccountKind(step, account, custom, accountId);
  return {
    backend: step.backend as LedgerBackend,
    account: accountId,
    ...(accountKind ? { accountKind } : {}),
  };
}

function routeSteps(route: SubagentRoute): EngineRouteStep[] {
  // routeChain 的选项结构就是 EngineRouteStep（未知 backend 的 route 会在运行时原样留在主路线）
  return routeChain(route) as unknown as EngineRouteStep[];
}

/** 按候选顺序执行单轮辅助文本生成；全部候选失败时抛出最后一个错误 */
export async function runAuxiliaryText(
  deps: AuxiliaryTextDeps,
  req: AuxiliaryTextRequest,
): Promise<AuxiliaryTextResult> {
  if (req.signal?.aborted) throw new Error('已取消');
  const chain = routeSteps(req.route);
  const content: EngineContent[] = [
    { type: 'text', text: req.userMessage },
    ...(req.images ?? []).map((img) => ({ type: 'image' as const, data: img.data, mediaType: img.mimeType })),
  ];
  const hasImages = (req.images?.length ?? 0) > 0;
  let lastError: unknown = null;

  for (const step of chain) {
    if (req.signal?.aborted) throw new Error('已取消');
    let engine: Engine;
    let accounts: EngineAccountInfo[];
    let ids: string[];
    try {
      const cliChecked = checkRunnerCli(step.backend, deps.cliInstalled);
      engine = await deps.registry.get(step.backend, deps.machine);
      accounts = await engine.accounts();
      ids = await orderedAccountIds(step, accounts, deps.order);
      if (!ids.length) throw await noAccountError(engine, cliChecked);
    } catch (e) {
      if (req.signal?.aborted) throw new Error('已取消');
      lastError = runnerError(step.backend, e);
      continue;
    }
    if (req.signal?.aborted) throw new Error('已取消');

    for (const candidateId of ids) {
      if (req.signal?.aborted) throw new Error('已取消');
      const accountInfo = accounts.find((a) => a.ref.accountId === candidateId);
      let emitted = false;
      let info: EngineSessionInfo | undefined;
      let modelName: string | undefined;

      const attempt = async () => {
        if (hasImages) {
          await assertImagesSupported(engine, step, candidateId, step.model, deps.registry);
        }
        const cwd = resolveCwd(deps.cwd);
        const target = {
          type: step.backend,
          ...(deps.machine !== undefined ? { machine: deps.machine } : {}),
          accountId: candidateId,
          ...(step.model ? { model: step.model } : {}),
          ...(step.effort ? { effort: step.effort } : {}),
        };
        const runOneShot = () => oneShot(deps.registry, {
          cwd,
          systemPrompt: req.systemPrompt,
          content,
          ...(req.timeoutMs && req.timeoutMs > 0 ? { timeoutMs: req.timeoutMs } : {}),
          routes: [target],
          ...(req.signal ? { signal: req.signal } : {}),
          onSession: (sessionInfo) => { info = sessionInfo; },
          onDelta: (part) => { if (part) emitted = true; },
          ...(req.onUsage
            ? {
                onEvent: (event) => {
                  if (event.kind === 'usage') {
                    if (event.data.model) modelName = event.data.model;
                    const point = cachePointFromEngineUsage(event.data);
                    if (!point) return;
                    const accountId = info?.account.accountId ?? candidateId;
                    try {
                      req.onUsage!({
                        step: step as TextRouteStep,
                        accountId,
                        point,
                        meta: usageMeta(step, accountInfo, deps.accountKind, accountId),
                      });
                    } catch { /* 用量只为记账 */ }
                  } else if (event.kind === 'settings' && event.data.model) {
                    modelName = event.data.model;
                  }
                },
              }
            : {}),
        });
        return isDelegateBackendId(step.backend)
          ? withDirectScope({ origin: 'text', backend: step.backend }, runOneShot)
          : runOneShot();
      };

      let res: Awaited<ReturnType<typeof oneShot>> | undefined;
      try {
        res = await attempt();
      } catch (error) {
        if (req.signal?.aborted) throw new Error('已取消');
        const e = runnerError(step.backend, error);
        const accountId = info?.account.accountId ?? candidateId;
        let exhausted = false;
        if (accountId && deps.quota) {
          try {
            exhausted = deps.quota.noteFailure(step.backend, accountId, step.model, errorMessage(e)) != null;
          } catch { /* ignore */ }
        }
        lastError = e;
        if (emitted) throw e;
        if (exhausted && accountId) continue;
        break;
      }
      if (!res) continue;

      info = res.info;
      const accountId = res.info.account.accountId;
      const rawText = res.text;
      const model = res.info.model ?? modelName;
      try {
        if (accountId) deps.quota?.noteSuccess(step.backend, accountId, step.model);
      } catch { /* ignore */ }
      const cleaned = req.validate ? req.validate(rawText) : rawText.trim();
      if (cleaned !== null && cleaned !== '') {
        return {
          text: cleaned,
          ...(model ? { model } : {}),
          step: step as TextRouteStep,
          ...(accountId ? { accountId } : {}),
        };
      }
      lastError = new Error('辅助模型返回内容无效或为空');
      break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? '辅助模型调用失败'));
}

export interface EngineOneShotRoute {
  type: string;
  group?: string;
  model?: string | null;
  effort?: string | null;
}

export interface EngineOneShotDeps {
  registry: EngineRegistry;
  cwd: string | (() => string);
  machine?: string;
  cliInstalled?: EngineRunnerFactoryOptions['cliInstalled'];
  /** 默认 'claude'：与旧 createClaudeOneShot 一样按 claude → api → kiro 组尝试 */
  type?: string;
  groups?: readonly string[];
  /** 直接指定多条引擎路线（给非 Claude / 陌生引擎用）；未指定 model 的路由沿用 model 参数 */
  routes?: readonly EngineOneShotRoute[];
  order?: EngineAccountOrder;
  accountKind?: (backend: string, accountId: string) => LedgerAccountKind | null | undefined;
}

export type OneShotModelFn = (systemPrompt: string, userPrompt: string, signal: AbortSignal) => Promise<string>;

const DEFAULT_ONE_SHOT_TIMEOUT_MS = 45_000;

/** 与旧 evolve/triggerEval.ts createClaudeOneShot 等价的新层一次性文本调用器 */
export function createEngineOneShot(
  deps: EngineOneShotDeps,
  model: string | null = 'haiku',
  timeoutMs = DEFAULT_ONE_SHOT_TIMEOUT_MS,
  onUsage?: TranslateRun['onUsage'],
): OneShotModelFn {
  const type = deps.type ?? 'claude';
  const templates: EngineOneShotRoute[] = deps.routes?.length
    ? deps.routes.map((r) => ({ ...r, model: r.model !== undefined ? r.model : model }))
    : (deps.groups ?? (type === 'claude' ? ['claude', 'api', 'kiro'] : [undefined])).map((group) => ({
        type,
        ...(group !== undefined ? { group } : {}),
        model,
      }));
  const noAccountMessage = deps.routes?.length || type !== 'claude'
    ? `没有可用的 ${type} 账号执行触发评估`
    : '没有可用的 Claude / API / Kiro 账号执行触发评估';

  return async (systemPrompt: string, userPrompt: string, signal: AbortSignal): Promise<string> => {
    if (signal.aborted) throw new Error('已取消');
    let lastErr: unknown = null;

    for (const template of templates) {
      let engine: Engine;
      let accounts: EngineAccountInfo[];
      try {
        engine = await deps.registry.get(template.type, deps.machine);
        accounts = await engine.accounts();
      } catch {
        continue;
      }
      const step: EngineRouteStep = {
        backend: template.type,
        ...(template.group !== undefined ? { group: template.group } : {}),
        model: template.model ?? null,
        effort: template.effort ?? null,
      };
      let ids: string[];
      try {
        ids = await orderedAccountIds(step, accounts, deps.order);
      } catch {
        continue;
      }
      const accountId = ids[0];
      if (!accountId) continue;
      const accountInfo = accounts.find((a) => a.ref.accountId === accountId);
      let info: EngineSessionInfo | undefined;

      try {
        // 旧触发评估先跳过无候选组，再创建 Claude runner。
        checkRunnerCli(template.type, deps.cliInstalled);
        const cwd = resolveCwd(deps.cwd);
        const target = {
          type: template.type,
          ...(deps.machine !== undefined ? { machine: deps.machine } : {}),
          accountId,
          ...(template.model ? { model: template.model } : {}),
          ...(template.effort ? { effort: template.effort } : {}),
        };
        const runOneShot = () => oneShot(deps.registry, {
          cwd,
          systemPrompt,
          content: [{ type: 'text', text: userPrompt }],
          signal,
          timeoutMs,
          routes: [target],
          onSession: (sessionInfo) => { info = sessionInfo; },
          ...(onUsage
            ? {
                onEvent: (event) => {
                  if (event.kind !== 'usage') return;
                  const point = cachePointFromEngineUsage(event.data);
                  if (!point) return;
                  const actual = info?.account.accountId ?? accountId;
                  try {
                    onUsage(point, usageMeta(step, accountInfo, deps.accountKind, actual));
                  } catch { /* 用量只为记账 */ }
                },
              }
            : {}),
        });
        const result = isDelegateBackendId(template.type)
          ? await withDirectScope({ origin: 'text', backend: template.type }, runOneShot)
          : await runOneShot();
        return result.text;
      } catch (e) {
        if (signal.aborted) throw new Error('已取消');
        lastErr = runnerError(template.type, e);
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(noAccountMessage);
  };
}
