// 通用单轮辅助文本生成：按配置顺序遍历路线候选链 [主候选, ...fallbacks]，
// 同候选内支持额度耗尽换号；支持自定义 systemPrompt、rawMessage、超时、结果校验清洗与用量回调。
import type { CachePoint, LedgerAccountKind, LedgerBackend, SubagentRoute } from '@cosyee/shared';
import { cachePointToRequest, emitLedgerRequest } from '../ledger/collect/common.js';
import type { LedgerRequest } from '../ledger/sink.js';
import { routeChain } from '../delegate/routes.js';
import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import {
  accountCurrent,
  StaleTranslateAccountError,
  type TextRouteStep,
  type TranslateQuotaHooks,
  type TranslateRunner,
  type TranslateRunnerFactory,
  type TranslateUsageMeta,
} from './engine.js';

export interface AuxiliaryTextUsageInfo {
  step: TextRouteStep;
  accountId?: string;
  point: CachePoint;
  meta: TranslateUsageMeta;
}

export interface AuxiliaryTextRequest {
  route: SubagentRoute;
  systemPrompt: string;
  userMessage: string;
  images?: { mimeType: string; data: string }[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 校验并清洗模型输出；返回 null 视为该次生成无效，继续尝试下一候选 */
  validate?: (raw: string) => string | null;
  /** 用量记账回调（必填，避免辅助模型调用漏记账） */
  onUsage: (info: AuxiliaryTextUsageInfo) => void;
}

export interface AuxiliaryTextResult {
  text: string;
  model?: string;
  step: TextRouteStep;
  accountId?: string;
}

export interface AuxiliaryTextDeps {
  factory: TranslateRunnerFactory;
  quota?: TranslateQuotaHooks;
  log?: (msg: string) => void;
}

export interface AuxiliaryUsageRecorderOptions {
  /** 账本行 id 前缀（如 `title:${sessionId}`、`keep-login-rule:${siteId}`），最终 id 为 `${idPrefix}:${point.id}` */
  idPrefix: string;
  agent: string;
  session: string | null;
  resolveAccountKind: (backend: LedgerBackend, account: string) => LedgerAccountKind;
  emit?: (req: LedgerRequest) => void;
}

/** 构造辅助模型单轮调用的账本记账回调（标题、规则建议等共用） */
export function createAuxiliaryUsageRecorder(opts: AuxiliaryUsageRecorderOptions): AuxiliaryTextRequest['onUsage'] {
  const emit = opts.emit ?? emitLedgerRequest;
  return ({ step, point, meta }) => {
    try {
      if (!point.id) return;
      const account = meta.account || 'default';
      const accountKind = meta.accountKind ?? opts.resolveAccountKind(meta.backend, account);
      emit(cachePointToRequest(point, {
        backend: meta.backend,
        id: `${opts.idPrefix}:${point.id}`,
        at: point.at ?? Date.now(),
        account,
        accountKind,
        session: opts.session,
        layer: 'internal',
        agent: opts.agent,
        toolUseId: null,
        effort: step.effort ?? null,
      }));
    } catch { /* 用量只为记账 */ }
  };
}

function errorAccount(e: unknown): string | undefined {
  const id = e && typeof e === 'object' ? (e as { accountId?: unknown }).accountId : undefined;
  return typeof id === 'string' && id ? id : undefined;
}

/** 按候选顺序执行单轮辅助文本生成；全部候选失败时抛出最后一个错误 */
export async function runAuxiliaryText(deps: AuxiliaryTextDeps, req: AuxiliaryTextRequest): Promise<AuxiliaryTextResult> {
  if (req.signal?.aborted) throw new Error('已取消');
  if (proxyPending()) await waitProxyReady();
  const chain = routeChain(req.route);
  let lastError: unknown = null;

  for (const step of chain) {
    const tried: string[] = [];
    for (;;) {
      if (req.signal?.aborted) throw new Error('已取消');
      let runner: TranslateRunner;
      try {
        runner = deps.factory.create(step, {
          ...(tried.length ? { exclude: tried } : {}),
          systemPrompt: req.systemPrompt,
          rawMessage: true,
          ...(step.effort ? { effort: step.effort } : {}),
        });
      } catch (e) {
        if (req.signal?.aborted) throw e;
        lastError = e;
        break;
      }

      const ac = new AbortController();
      const onParentAbort = (): void => ac.abort();
      req.signal?.addEventListener('abort', onParentAbort, { once: true });
      const timer = req.timeoutMs && req.timeoutMs > 0 ? setTimeout(() => ac.abort(), req.timeoutMs) : null;
      let rawText = '';
      let model: string | undefined;
      let accountId: string | undefined;
      try {
        const res = await runner.run({
          lang: 'zh',
          text: req.userMessage,
          images: req.images,
          signal: ac.signal,
          onDelta: () => {},
          onUsage: (point, meta) => {
            try {
              req.onUsage({ step, accountId: meta.account ?? runner.accountId, point, meta });
            } catch { /* 用量只为记账 */ }
          },
        });
        rawText = res.text;
        model = res.model;
        accountId = runner.accountId;
        if (accountId && deps.quota && accountCurrent(runner)) {
          try {
            deps.quota.noteSuccess(step.backend, accountId, step.model);
          } catch { /* ignore */ }
        }
      } catch (e) {
        if (req.signal?.aborted) throw e;
        const acc = errorAccount(e) ?? runner.accountId;
        let exhausted = false;
        if (acc && deps.quota && !(e instanceof StaleTranslateAccountError) && accountCurrent(runner)) {
          try {
            exhausted = deps.quota.noteFailure(step.backend, acc, step.model, e instanceof Error ? e.message : String(e)) != null;
          } catch { /* ignore */ }
        }
        lastError = e;
        if (exhausted && acc && !tried.includes(acc)) {
          tried.push(acc);
          continue;
        }
        break;
      } finally {
        if (timer) clearTimeout(timer);
        req.signal?.removeEventListener('abort', onParentAbort);
        runner.dispose();
      }

      const cleaned = req.validate ? req.validate(rawText) : rawText.trim();
      if (cleaned !== null && cleaned !== '') {
        return {
          text: cleaned,
          ...(model ? { model } : {}),
          step,
          ...(accountId ? { accountId } : {}),
        };
      }
      lastError = new Error('辅助模型返回内容无效或为空');
      break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? '辅助模型调用失败'));
}
