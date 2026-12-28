import type { DelegateAccountGroup, SubagentRoute } from '@cosyee/shared';
import type { DelegateAgent } from './agents.js';
import type { BackendResult } from './backend.js';
import { type FailureClassification, MAX_SAME_ACCOUNT_RETRIES } from './failure.js';
import { routeText, type StaleInfo, staleSummary, TRUNCATED } from './format.js';
import type { DelegateCtx, DelegateRouteChoice } from './jobTypes.js';
import { isErrorReply } from './replyCheck.js';
import { groupLabel, modelForAccount, type RouteDeps } from './routes.js';
import { runDefaults } from './routing.js';

type Attempt = { started: boolean; sawText: boolean; model: string | null };

type ResultDecision =
  | { kind: 'done' | 'compact' | 'steer' }
  | { kind: 'failure'; message: string; replyIsError: boolean };

export function judgeResult(r: BackendResult, facts: {
  reply: string;
  backend: string;
  quotaModel: string | null;
  now: () => number;
  compact: boolean;
  steered: boolean;
  aborted: boolean;
  started: boolean;
  initialIsNewSession: boolean;
  responses: number;
}): ResultDecision {
  const { reply, started, responses } = facts;
  if (facts.compact && r.stopReason !== 'end_turn') return { kind: 'compact' };
  if (facts.steered && r.stopReason !== 'end_turn') return { kind: 'steer' };
  const idle = r.toolCalls === 0 && !started;
  if (r.stopReason === 'cancelled' && !facts.aborted && idle && responses === 0) {
    return {
      kind: 'failure', replyIsError: true,
      message: reply.trim() ? `后端中途取消了这一轮：${reply.trim().slice(0, 500)}` : '后端中途取消了这一轮，没有返回内容',
    };
  }
  const normalEnd = r.stopReason === 'end_turn' || TRUNCATED.has(r.stopReason);
  if (normalEnd && idle) {
    if (!reply.trim() && facts.initialIsNewSession && responses === 0) {
      return { kind: 'failure', message: '后端没有返回任何内容就结束了', replyIsError: true };
    }
    if (reply.trim() && isErrorReply(facts.backend, reply, facts.quotaModel, facts.now())) {
      return { kind: 'failure', message: reply.trim(), replyIsError: true };
    }
  }
  if (!normalEnd) {
    return {
      kind: 'failure', replyIsError: false,
      message: `委派任务异常结束（${r.stopReason}）${r.response ? `：${r.response}` : ''}`,
    };
  }
  return { kind: 'done' };
}

// 记额度与重试必须使用同一个限流判定。
export function effectiveFailure(cls: FailureClassification, now: number, maxWaitMs: number) {
  const rateLimitTooLong = cls.kind === 'rate_limit' && cls.resetsAt !== null && cls.resetsAt - now > maxWaitMs;
  return {
    kind: rateLimitTooLong ? 'quota' as const : cls.kind,
    label: rateLimitTooLong ? '限流等待过长' : cls.label,
    rateLimitTooLong,
    waitMs: cls.kind === 'rate_limit' && cls.resetsAt !== null && cls.resetsAt > now
      ? Math.min(maxWaitMs, cls.resetsAt - now) : null,
  };
}

type Fallback = NonNullable<DelegateRouteChoice['skipped']> & {
  to: NonNullable<DelegateRouteChoice['fallbackKind']>;
  skipped?: boolean;
};

interface FailureFacts {
  backend: string;
  accountId: string;
  group?: DelegateAccountGroup;
  own?: boolean;
  tried: Attempt;
  message: string;
  replyIsError: boolean;
  responses: number;
  aborted: boolean;
}

type Candidates = (group: DelegateAccountGroup) => { ids: readonly string[]; route: SubagentRoute | null; deps?: RouteDeps };

type Action =
  | { kind: 'retry'; waitMs: number; attempt: number; reasonLabel: string; note: string }
  | { kind: 'account'; accountId: string; group: DelegateAccountGroup; reasonLabel: string; route: SubagentRoute | null; deps?: RouteDeps }
  | { kind: 'fallback'; choice: DelegateRouteChoice; note: string }
  | { kind: 'end'; error: string; detail: string; stale?: StaleInfo };

/** 每轮新建，重试与换号共享本轮历史，不跨追加或压缩轮。 */
export class TurnRecovery {
  private readonly failedAccounts = new Map<string, string>();
  private sameAccountRetries = 0;
  private usedDefaultFallback = false;
  private usedAccountDefault = false;
  private readonly chainFailed: { group: DelegateAccountGroup; own: boolean }[] = [];
  private fellBack?: Fallback;
  private readonly skipped?: Fallback;

  constructor(private readonly turn: {
    initialIsNewSession: boolean;
    requestedAccountId?: string;
    retryDelaysMs: readonly number[];
    agent: DelegateAgent;
    ctx: Pick<DelegateCtx, 'fallbackRoute' | 'chainInfo'>;
    skipped?: DelegateRouteChoice['skipped'];
  }) {
    if (turn.skipped) this.skipped = { reason: turn.skipped.reason, from: turn.skipped.from, to: 'default', skipped: true };
  }

  discardUnstartedFallback(): void {
    this.fellBack = undefined;
  }

  get fallback(): Fallback | undefined {
    return this.fellBack ?? this.skipped;
  }

  nextAccount(group: DelegateAccountGroup, accountId: string, message: string, reasonLabel: string,
    candidates: Candidates) {
    if (this.turn.requestedAccountId) return;
    this.failedAccounts.set(accountId, message);
    const { ids, route, deps } = candidates(group);
    const nextAcc = ids.find((id) => !this.failedAccounts.has(id) && (!route?.model || modelForAccount(route, id, deps) !== null));
    if (!nextAcc) return;
    this.sameAccountRetries = 0;
    return { kind: 'account' as const, accountId: nextAcc, group, reasonLabel, route, deps };
  }

  next(failure: ReturnType<typeof effectiveFailure>, facts: FailureFacts, candidates: Candidates): Action {
    const { agent, ctx, initialIsNewSession, requestedAccountId, retryDelaysMs } = this.turn;
    const { backend, accountId, group, tried, message } = facts;
    const { kind, label: reasonLabel } = failure;
    const local = backend !== 'remote' && !facts.aborted && kind !== 'cancelled';
    const retryable = kind === 'transient' || kind === 'rate_limit';
    if (local && retryable && this.sameAccountRetries < MAX_SAME_ACCOUNT_RETRIES) {
      const waitMs = failure.waitMs ?? retryDelaysMs[Math.min(this.sameAccountRetries, retryDelaysMs.length - 1)] ?? 60_000;
      const attempt = ++this.sameAccountRetries;
      const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
      const note = `账号 ${accountId} ${reasonLabel}，${waitSec}s 后第 ${attempt} 次重试`;
      return { kind: 'retry', waitMs, attempt, reasonLabel, note };
    }

    const canSwitch = local && !requestedAccountId;
    const accountClass = kind === 'quota' || kind === 'auth' || retryable;
    if (local && group && accountClass) {
      const next = this.nextAccount(group, accountId, message, reasonLabel, candidates);
      if (next) return next;
    }

    const notStarted = !tried.started && (!tried.sawText || facts.replyIsError);
    const startFailed = initialIsNewSession && facts.responses === 0 && notStarted && message !== '已取消';
    if (canSwitch && startFailed && !this.usedAccountDefault) {
      const failed = { backend, accountId, model: tried.model };
      if (group) this.chainFailed.push({ group, own: facts.own ?? !this.skipped });
      const opts = {
        ...(this.skipped || facts.own === false ? { onDefault: true } : {}),
        ...(ctx.chainInfo && this.chainFailed.length ? { failed: [...this.chainFailed] } : {}),
        ...(this.usedDefaultFallback ? { afterDefault: true } : {}),
      };
      const fb = ctx.fallbackRoute?.(agent.name, Object.keys(opts).length ? opts : undefined);
      if (fb) {
        const model = runDefaults(agent, fb.backend.id, fb.defaults, fb.accountDefault === true).resolvedDefaults?.model ?? null;
        const to = fb.fallbackKind ?? (fb.accountDefault ? 'accountDefault' : 'default');
        // 没带 fallbackKind 的旧回调只有一次机会。
        const legacyUsed = !fb.fallbackKind && this.usedDefaultFallback;
        if (!legacyUsed && !(fb.backend.id === backend && fb.accountId === accountId && model === failed.model)) {
          this.fellBack = { reason: message, from: failed, to };
          const target = routeText({ backend: fb.backend.id, accountId: fb.accountId, model });
          const what = to === 'accountDefault' ? '同账号的默认模型' : to === 'chain' ? `备选账号类型 ${groupLabel(fb.group ?? group ?? 'claude')}` : '默认路线';
          const note = `${routeText(failed)} 没能开始（${message}），已改用${what} ${target} 重新运行`;
          if (to === 'accountDefault') this.usedAccountDefault = true;
          if (to === 'default' || to === 'accountDefault') this.usedDefaultFallback = true;
          this.failedAccounts.clear();
          this.sameAccountRetries = 0;
          return { kind: 'fallback', choice: fb, note };
        }
      }
    }

    let stale: StaleInfo | undefined;
    if (canSwitch && !startFailed && group && accountClass) {
      const info = ctx.chainInfo?.(agent.name, group);
      if (info?.hasChain) stale = { label: groupLabel(group), accounts: [...this.failedAccounts], next: info.next?.label ?? null };
    }
    let detail = message;
    if (this.failedAccounts.size > 1) {
      const details = [...this.failedAccounts].map(([acc, r]) => `${acc}（${r}）`).join('；');
      detail = `所有候选账号均失败：${details}`;
    }
    if (this.fellBack) {
      detail = `${detail}（这是回退后的重跑；原来的 ${routeText(this.fellBack.from)} 也没能开始：${this.fellBack.reason}）`;
    }
    // 交接失败事件用原始详情，任务结果才替换为中途失效摘要。
    return { kind: 'end', detail, error: stale ? staleSummary(stale, reasonLabel) : detail, stale };
  }
}
