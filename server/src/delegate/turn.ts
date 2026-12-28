import type { DelegateAccountGroup } from '@cosyee/shared';
import { COMPACT_HANDOFF_PROMPT } from '../engine/shared/compact.js';
import { currentEvolveWrapper } from '../evolve/skill.js';
import { resolveRecordedAgent } from './agentResolution.js';
import { agentSystemPrompt, isReadOnlyAgent } from './agents.js';
import { RunAttempt } from './attempt.js';
import { BackendError, type BackendResult, type BackendRunOptions } from './backend.js';
import { AttemptBrowserCaller } from './browserCaller.js';
import { beginCompact, type Handoff } from './compact.js';
import { taskContext } from './context.js';
import { classifyFailure } from './failure.js';
import { continuationPrompt, errMsg, extractTotalTokens, routeText, TAIL_MAX } from './format.js';
import { appendFallbackNote, nextItem } from './job.js';
import type { DelegateJobsOptions } from './jobs.js';
import { isFollowUp, type DelegateCtx, type DelegateRouteChoice, type Gen, type Job, type Outcome } from './jobTypes.js';
import { mcpServersFor, readMainMcpServers, type SyncedMcp } from './mcpSync.js';
import type { DelegatePersistence } from './persistence.js';
import { delegateQuota, routePool, type QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import { effectiveFailure, judgeResult, TurnRecovery } from './recovery.js';
import { prepareResume, switchCandidates } from './resumeRouting.js';
import { modelForAccount, groupLabel } from './routes.js';
import { type DelegateRouting, runDefaults, runPolicy } from './routing.js';
import { runOptions } from './runOptions.js';
import { injectSkills } from './skillInject.js';
import { emitCompact, emitEvents, emitWarn, type ItemUpdates, type RunUpdates } from './updates.js';

interface TurnHost {
  options: Pick<DelegateJobsOptions, 'run' | 'git' | 'onEvents' | 'quota' | 'sessionId' | 'accountKind' | 'useAccount' |
    'evolveEnabled' | 'authorizeSkill' | 'titleOf' | 'onKiroTurnEnd'>;
  persistence: Pick<DelegatePersistence, 'resolveIdRecord' | 'getId' | 'schedulePersist'>;
  routing: Pick<DelegateRouting, 'inferGroup' | 'checkUse' | 'checkResumeAccount' | 'effectiveRouteDeps' |
    'retrySession' | 'switchAccount' | 'switchFallback' | 'updateRoutedAccount'>;
  updates: Pick<RunUpdates, 'route' | 'recordPrompt' | 'callbacks' | 'reconcileTools' | 'finish'>;
  retryDelaysMs: readonly number[];
  rateLimitMaxWaitMs: number;
  now(): number;
  disposed(): boolean;
  closing(): boolean;
  draining(): boolean;
  live(job: Job, gen: Gen): boolean;
  changed(): void;
  markRunning(job: Job, gen: Gen): void;
  pause(job: Job, gen: Gen): void;
  stopSilently(job: Job): void;
  endGen(job: Job, gen: Gen, result: Omit<Outcome, 'stats' | 'files' | 'state'> & { state: 'done' | 'error' }): void;
  recordBackendSession(job: Job, sid: string, account: string | undefined, backend: string, group: DelegateAccountGroup | undefined): void;
  sleepAbortable(job: Job, gen: Gen, ms: number): Promise<boolean>;
}

type Item = NonNullable<ReturnType<typeof nextItem>>;
interface Turn extends ItemUpdates {
  ctx: DelegateCtx;
  cwd: string;
  recordedCtx: string;
  attach: boolean;
  initialIsNewSession: boolean;
  isNewSession: boolean;
  handoff: Handoff | null;
  backendPrompt: string;
  prompt: string;
  rec: DelegateIdRecord | null;
  routed: DelegateRouteChoice | null;
  disallowed: string[];
  recovery: TurnRecovery;
  quota: QuotaMemory;
}

function prepare(h: TurnHost, item: Item, data: Pick<Turn,
  'job' | 'gen' | 'ctx' | 'cwd' | 'rec' | 'attach' | 'initialIsNewSession' | 'recordedCtx' | 'prompt'>): Turn {
  const { job, gen, ctx, initialIsNewSession, prompt } = data;
  job.turnText = '';
  job.tail = '';
  job.inProgressTools.clear();
  job.toolKinds.clear();
  job.pendingSteer = false;
  job.pendingCompact = false;
  job.compacting = item.compact === 'handoff';
  if (job.steerTimer) { clearTimeout(job.steerTimer); job.steerTimer = null; }
  if (job.compactTimer) { clearTimeout(job.compactTimer); job.compactTimer = null; }
  h.changed();
  const { progress, toolUseId } = job;
  const disallowed: string[] = [];
  for (const tool of job.agent.disallowedTools ?? []) if (!disallowed.includes(tool)) disallowed.push(tool);
  const routed = initialIsNewSession && !data.attach ? (gen.hasInitialRouted ? gen.initialRouted ?? null : ctx.route?.(job.agent.name) ?? null) : null;
  if (routed?.route) job.persistedRoute = routed.route;
  const recovery = new TurnRecovery({
    initialIsNewSession, requestedAccountId: gen.requestedAccountId, retryDelaysMs: h.retryDelaysMs,
    agent: job.agent, ctx, skipped: routed?.skipped,
  });
  return {
    ...data, isNewSession: initialIsNewSession, handoff: null, backendPrompt: prompt,
    routed, disallowed, recovery, quota: h.options.quota ?? delegateQuota,
    options: h.options, toolUseId, progress, now: h.now, ctxCwd: ctx.cwd, compactPhase: item.compact, compactFiredThisItem: false,
    markRunning: () => h.markRunning(job, gen), live: () => h.live(job, gen),
    emit: events => { if (!h.disposed()) emitEvents(h.options, events); },
  };
}

function note(h: TurnHost, job: Job, text: string) {
  appendFallbackNote(job, text);
  job.tail = text;
  h.changed();
}

function optionsFor(h: TurnHost, t: Turn, tried: RunAttempt, caller: AttemptBrowserCaller, defaults: DelegateCtx['defaults'], pendingFallback?: string) {
  const { job, gen, ctx, rec, routed, cwd, isNewSession, attach } = t;
  const { options: o, routing } = h;
  const base = tried.runner;
  if (!o.run && !attach && rec?.sessionId && rec.backend && rec.backend !== base.id) {
    const orig = ctx.backendFor?.(rec.backend);
    if (!orig?.available()) {
      throw new BackendError(`创建该委派会话的后端（${rec.backend}）当前不可用，请新建委派`, rec.sessionId, rec.accountId);
    }
    tried.runner = orig;
  }
  tried.group = routing.inferGroup(tried.runner.id, tried.accountId, rec?.sessionId ? rec.group : gen.binding?.group);
  tried.activate(gen);
  const { runner, backendId, group } = tried;
  const { resolvedDefaults, fallbackEffort } = isNewSession && !attach
    ? runDefaults(job.agent, backendId, defaults, routed?.accountDefault === true)
    : { resolvedDefaults: undefined, fallbackEffort: undefined };
  const resume = !isNewSession && job.persistedRoute?.backend === backendId ? {
    model: modelForAccount(job.persistedRoute, tried.accountId, routing.effectiveRouteDeps(ctx, t.quota)),
    effort: job.persistedRoute.effort,
  } : undefined;
  tried.model = resolvedDefaults?.model ?? resume?.model ?? null;
  const fallback = t.recovery.fallback;
  if (routed?.chainSkipped?.length && (!fallback || fallback.skipped) && !job.fallbackNote) {
    const skippedText = routed.chainSkipped.map(c => `${groupLabel(c.group)}（${c.reason}）`).join('、');
    job.fallbackNote = `${skippedText} 暂不可用，已改用备选账号类型 ${groupLabel(group ?? routed.group ?? 'claude')}`;
  } else if (fallback?.skipped && !job.fallbackNote) {
    const target = routeText({ backend: runner.id, accountId: tried.accountId, model: tried.model });
    job.fallbackNote = `${routeText(fallback.from)} 暂不可用（${fallback.reason}），已改用默认路线 ${target}`;
  }
  tried.effort = resolvedDefaults?.effort ?? fallbackEffort ?? resume?.effort ?? null;
  // 后端可能在返回 Promise 前同步上报会话或模型；这次调用抛错后也不能补发。
  let awaitingStart = !!fallback && !fallback.skipped;
  const emitRoute = () => { if (!awaitingStart) h.updates.route(t, tried, fallback); };
  const started = () => {
    if (!awaitingStart || !t.live()) return;
    if (pendingFallback) job.fallbackNote = pendingFallback;
    awaitingStart = false;
    emitRoute();
  };
  emitRoute();
  const evolveCli = o.evolveEnabled?.() ? currentEvolveWrapper() : null;
  if (isNewSession && !attach) h.updates.recordPrompt(t, backendId, t.recordedCtx, evolveCli, !!o.authorizeSkill);
  let syncedMcp: SyncedMcp[] = [];
  try {
    syncedMcp = mcpServersFor(backendId, readMainMcpServers({ cwd, accountDir: ctx.account?.dir ?? null }));
  } catch { /* 读失败不影响委派 */ }
  const opts: BackendRunOptions = {
    ...runOptions({
      job, ctx, attempt: tried, rec, cwd, prompt: t.prompt,
      parentSessionId: o.sessionId, agentReadOnly: isReadOnlyAgent(job.agent), disallowedTools: t.disallowed,
      systemPrompt: agentSystemPrompt(job.restored ? resolveRecordedAgent(ctx, rec?.agent) : job.agent, evolveCli),
      defaults: resolvedDefaults, effort: fallbackEffort, resume, mcpServers: syncedMcp, attach,
      origin: backendId === 'remote' ? { sessionId: o.sessionId ?? '', title: o.sessionId ? (o.titleOf?.(o.sessionId) ?? '') : '' } : undefined,
    }),
    ...h.updates.callbacks(t, tried, emitRoute, accountId => {
      caller.onSession(tried, !!runPolicy(backendId)?.taskCallerFirst);
      t.markRunning();
      emitRoute();
      h.recordBackendSession(job, tried.sessionId, accountId ?? opts.routeAccountId ?? gen.requestedAccountId, backendId, group);
    }),
  };
  return { opts, emitRoute, started };
}

function beforeSend(h: TurnHost, t: Turn, tried: RunAttempt, opts: BackendRunOptions) {
  const { job, gen } = t;
  const { runner } = tried;
  if (!t.live()) return;
  if (h.options.useAccount && runner.id !== 'remote') {
    try {
      tried.use = h.routing.checkUse(job, runner.id, tried.accountId);
    } catch {
      h.endGen(job, gen, { state: 'error', response: '', error: '委派账号不可用，请重新选择账号', conv: job.conversationId });
      return;
    }
  }
  const captured = t.compactPhase === 'handoff' && opts.sessionId
    ? { accountId: tried.accountId, sessionId: opts.sessionId, backend: runner.id, changed: false } : null;
  if (captured) {
    const onSession = opts.onSession;
    opts.onSession = (sid, account) => {
      if (sid !== captured.sessionId || (account && account !== captured.accountId)) {
        captured.changed = true;
        return;
      }
      onSession?.(sid, account);
    };
  }
  const authorize = h.options.authorizeSkill;
  if (authorize && t.isNewSession && !t.attach && job.skills.length) {
    let valid = false;
    try {
      valid = runner.id !== 'remote' && job.skills.every(sk =>
        !!sk.capabilityVersion && authorize(sk.name, t.cwd) === sk.capabilityVersion);
    } catch { /* 复核异常同样终止，不进入后端重试或回退 */ }
    if (!valid) {
      h.endGen(job, gen, { state: 'error', response: '', error: '委派技能权限或内容已变化，没有发送', conv: job.conversationId });
      return;
    }
  }
  return captured;
}

function inactive(h: TurnHost, t: Turn) {
  if (t.live()) return false;
  if (h.closing()) h.stopSilently(t.job);
  return true;
}

function interrupted(h: TurnHost, t: Turn, reply: string, kind: 'compact' | 'steer'): 'stop' | 'next' {
  const { job, gen } = t;
  if (reply.trim()) {
    job.responses.push(kind === 'compact' ? `${reply}\n\n(interrupted for context compaction)` : `${reply}\n\n(interrupted by a new message)`);
    job.lastResponse = job.responses.join('\n\n---\n\n');
  }
  if (kind === 'compact') {
    if (h.draining()) { h.pause(job, gen); return 'stop'; }
    job.queue.unshift({ text: COMPACT_HANDOFF_PROMPT, steer: false, compact: 'handoff' });
    h.persistence.schedulePersist(false);
  }
  return 'next';
}

function quotaCurrent(h: TurnHost, job: Job, tried: RunAttempt, id: string) {
  return !h.options.useAccount || tried.ownsLease(job, id, h.routing);
}

function accept(h: TurnHost, t: Turn, tried: RunAttempt, r: BackendResult, emitRoute: () => void,
  captured: Exclude<ReturnType<typeof beforeSend>, undefined>): 'stop' | 'next' | 'done' {
  const { job, gen } = t;
  const { runner, backendId, group, ctl } = tried;
  if (captured && t.live() && (captured.changed || runner.id !== captured.backend ||
      (r.accountId ?? tried.accountId) !== captured.accountId || (r.sessionId || tried.sessionId) !== captured.sessionId)) {
    h.endGen(job, gen, { state: 'error', response: '', error: '委派交接会话已变化', conv: job.conversationId });
    return 'stop';
  }
  if (t.attach) r = { ...r, accountId: tried.accountId };
  if (r.accountId) tried.accountId = r.accountId;
  if (t.live()) {
    if (r.sessionId) gen.activeBackendSessionId = r.sessionId;
    if (r.accountId) gen.activeAccountId = r.accountId;
  }
  emitRoute();
  if (runPolicy(backendId)?.kiroBalance?.(h.options, tried.accountId)) {
    try { h.options.onKiroTurnEnd?.(tried.accountId); } catch { /* ignore */ }
  }
  if (inactive(h, t)) return 'stop';
  h.recordBackendSession(job, r.sessionId, r.accountId ?? tried.accountId, backendId, group);
  if (job.drainAborted.has(ctl) && r.stopReason !== 'end_turn') { h.pause(job, gen); return 'stop'; }
  h.updates.reconcileTools(job, tried, r.toolCalls);
  const tok = extractTotalTokens(r.usage);
  if (tok !== undefined) job.totalTokens = (job.totalTokens ?? 0) + tok;
  const reply = r.response || job.turnText;
  const result = judgeResult(r, {
    reply, backend: backendId, quotaModel: tried.quotaModel, now: h.now,
    compact: job.compactAborted.has(ctl), steered: job.steered.has(ctl), aborted: ctl.signal.aborted,
    started: tried.started, initialIsNewSession: t.initialIsNewSession, responses: job.responses.length,
  });
  if (result.kind === 'failure' && result.replyIsError) {
    throw new BackendError(result.message, r.sessionId || undefined, r.accountId, { replyIsError: true });
  }
  if (!tried.usagePoints && (tried.started || tried.sawText || r.toolCalls !== 0 || reply.trim())) {
    emitWarn(t, `本轮有模型输出或工具调用但零用量点（backend=${backendId}, account=${tried.accountId}, model=${tried.routeModel ?? 'unknown'}, session=${r.sessionId || tried.sessionId || 'unknown'}）`);
  }
  if (result.kind === 'compact' || result.kind === 'steer') return interrupted(h, t, reply, result.kind);
  if (result.kind === 'failure') throw new BackendError(result.message, r.sessionId || undefined, r.accountId ?? tried.accountId);
  if (t.compactPhase === 'handoff') {
    job.compactNote = reply.trim();
    h.persistence.schedulePersist(true);
    emitCompact(t, { phase: 'handoff', note: job.compactNote });
    t.handoff = {
      runner, backendId, accountId: captured?.accountId ?? r.accountId ?? tried.accountId,
      sessionId: captured?.sessionId ?? (r.sessionId || tried.sessionId || ''), effort: tried.effort,
    };
  } else {
    if (reply) job.responses.push(reply);
    job.lastResponse = job.responses.join('\n\n---\n\n');
    job.lastStop = r.stopReason;
    job.tail = reply.slice(-TAIL_MAX);
  }
  if (backendId !== 'remote' && r.stopReason !== 'refusal' && quotaCurrent(h, job, tried, tried.accountId)) {
    t.quota.noteSuccess(backendId, tried.accountId, tried.quotaModel);
  }
  return 'done';
}

function failureAction(h: TurnHost, t: Turn, tried: RunAttempt, e: unknown) {
  const { job, gen, quota, routed } = t;
  const { backendId, group, quotaModel, ctl } = tried;
  if (inactive(h, t)) return 'stop';
  const accountId = (!t.attach && e instanceof BackendError && e.accountId) || tried.accountId;
  const saveSession = () => {
    if (e instanceof BackendError && e.sessionId) {
      if (job.gen === gen) gen.activeBackendSessionId = e.sessionId;
      h.recordBackendSession(job, e.sessionId, accountId, backendId, group);
    }
  };
  if (job.drainAborted.has(ctl)) { saveSession(); h.pause(job, gen); return 'stop'; }
  const message = errMsg(e);
  if (job.compactAborted.has(ctl)) { saveSession(); return interrupted(h, t, job.turnText, 'compact'); }
  if (job.steered.has(ctl)) return interrupted(h, t, job.turnText, 'steer');
  saveSession();
  t.rec = h.persistence.getId(job.conversationId) ?? t.rec;
  const now = h.now();
  const cls = classifyFailure({
    backend: backendId, message, model: tried.quotaModel, now, aborted: ctl.signal.aborted,
    ...(e instanceof BackendError && e.setup && { setup: e.setup }),
  });
  const failure = effectiveFailure(cls, now, h.rateLimitMaxWaitMs);
  if (backendId !== 'remote' && failure.kind !== 'cancelled' && quotaCurrent(h, job, tried, accountId)) {
    try {
      const noted = quota.noteFailure(backendId, accountId, quotaModel, message);
      if (failure.rateLimitTooLong && !noted && quotaCurrent(h, job, tried, accountId)) {
        quota.record({ backend: backendId, accountId, pool: routePool(backendId, quotaModel), resetsAt: cls.resetsAt, source: 'error' });
      }
    } catch { /* 记忆出错不影响委派 */ }
  }
  const action = t.recovery.next(failure, {
    backend: backendId, accountId, group, own: routed?.own, tried, message, replyIsError: e instanceof BackendError && !!e.replyIsError,
    responses: job.responses.length, aborted: ctl.signal.aborted,
  }, g => switchCandidates(g, backendId, quotaModel, h.routing.effectiveRouteDeps(t.ctx, quota), routed?.route ?? job.persistedRoute));
  if (action.kind === 'account') return { ...action, fromAccountId: accountId };
  if (action.kind !== 'end') return action;
  const hasSession = !!h.persistence.getId(job.conversationId)?.sessionId;
  const conv = e instanceof BackendError ? (e.sessionId ? job.conversationId : null) : hasSession ? job.conversationId : null;
  if (t.compactPhase === 'handoff') {
    job.compactDisabled = true;
    job.turnText = '';
    emitCompact(t, { phase: 'failed', detail: `交接轮失败：${action.detail}` });
  }
  h.endGen(job, gen, { state: 'error', response: '', error: action.error, conv, ...(action.stale ? { stale: action.stale } : {}) });
  return 'stop';
}

/** 等待点都留在骨架中，同步判断不引入额外的微任务。 */
export async function runTurns(h: TurnHost, job: Job, gen: Gen): Promise<void> {
  const { options: o, persistence, routing } = h;
  let first = true;
  turn: while (h.live(job, gen)) {
    if (!first && h.draining() && job.queue.length) { h.pause(job, gen); return; }
    const item = nextItem(job);
    if (!item) break;
    if (isFollowUp(item.parts[0]!)) gen.sending = { parts: item.parts, handedOff: false };
    let firstAttempt = true;
    const ctx = job.ctx!;
    const cwd = job.cwd || ctx.cwd;
    const rec = await persistence.resolveIdRecord(job.conversationId);
    if (!h.live(job, gen)) return;
    const attach = first && gen.attach === true;
    const initialIsNewSession = !rec?.sessionId;
    let prompt = item.text;
    let recordedCtx = '';
    if (!attach && initialIsNewSession && first) {
      const prefix = await taskContext({ agent: job.agent, cwd, configDir: ctx.agents.configDir,
        now: new Date(h.now()), ...(o.git ? { git: o.git } : {}) });
      if (!h.live(job, gen)) return;
      recordedCtx = prefix || '';
      if (prefix) prompt = `${prefix}\n\n${prompt}`;
      prompt = injectSkills(prompt, job.skills);
    }
    first = false;
    const t = prepare(h, item, { job, gen, ctx, cwd, rec, attach, initialIsNewSession, recordedCtx, prompt });
    if (!attach && !t.isNewSession && rec?.sessionId) {
      const plan = prepareResume({ job, gen, ctx, rec, prompt, originalPrompt: item.text, quota: t.quota, customRun: !!o.run }, routing, h.live);
      const ready = plan.kind === 'switch' ? plan.finish(await plan.pending) : plan;
      if (ready.kind === 'expired') return;
      if (ready.kind === 'stale') {
        const conv = persistence.getId(job.conversationId)?.sessionId ? job.conversationId : null;
        h.endGen(job, gen, { state: 'error', response: '', error: ready.error, conv, stale: ready.stale });
        return;
      }
      t.rec = ready.rec;
      t.prompt = t.backendPrompt = ready.prompt;
      t.isNewSession = ready.isNewSession;
      if (ready.note !== null) note(h, job, ready.note);
    }
    let pendingFallback: string | undefined;
    for (;;) {
      if (!t.live()) return;
      const { routed, rec } = t;
      const base = gen.binding?.backend ?? ctx.backend;
      const defaults = routed ? routed.defaults : ctx.defaults;
      const accountId = attach || !rec?.sessionId ? gen.binding?.accountId : rec.accountId;
      if ((attach || (rec?.sessionId ? rec.backend : base.id) === 'remote') && !accountId?.trim()) {
        throw new Error('远端委派缺少机器名');
      }
      const tried = new RunAttempt(base, accountId ?? 'default', rec?.sessionId ?? '');
      job.cur = tried.ctl;
      const caller = new AttemptBrowserCaller(job, gen, o.sessionId);
      try {
        caller.begin();
        const { opts, emitRoute, started } = optionsFor(h, t, tried, caller, defaults, pendingFallback);
        const captured = beforeSend(h, t, tried, opts);
        if (captured === undefined) return;
        if (firstAttempt) {
          firstAttempt = false;
          if (job.toolUseId && !h.disposed() && o.onEvents) {
            const events = item.parts.filter(p => p.visible).map(p => ({
              type: 'user', parent_tool_use_id: job.toolUseId, steer: p.steer,
              message: { role: 'user', content: [{ type: 'text', text: p.text }] },
            }));
            if (events.length) {
              // 无会话暂停后可能重发，已显示的原项不再发用户事件。
              if (gen.sending) gen.sending.parts = item.parts.map(p => p.visible ? { ...p, visible: false } : p);
              t.emit(events);
              if (!t.live()) return;
            }
          }
          if (gen.sending) {
            gen.sending.handedOff = true;
            const last = gen.sending.parts.at(-1);
            if (last?.steer) job.deliveredSteer = last.text;
            persistence.schedulePersist(true);
          }
        }
        if (!persistence.getId(job.conversationId)) throw new Error('委派不存在');
        const running = o.run ? o.run(opts) : tried.runner.run(opts);
        if (typeof running?.then !== 'function') throw new Error('委派后端未返回 Promise');
        pendingFallback = undefined;
        try { started(); }
        catch (e) {
          // 已取得运行承诺，内部发布失败也要等后端退出再释放占用。
          tried.ctl.abort();
          try { await running; } catch { /* 保留发布错误 */ }
          throw e;
        }
        const r = await running;
        if (!persistence.getId(job.conversationId)) throw new Error('委派不存在');
        const result = accept(h, t, tried, r, emitRoute, captured);
        if (result === 'stop') return;
        delete gen.sending;
        if (result === 'next') continue turn;
        break;
      } catch (e) {
        if (pendingFallback) {
          pendingFallback = undefined;
          t.recovery.discardUnstartedFallback();
        }
        let action = failureAction(h, t, tried, e);
        if (action === 'stop') return;
        if (action === 'next') { delete gen.sending; continue turn; }
        if (action.kind === 'retry') {
          gen.retries++;
          note(h, job, action.note);
          if (!await h.sleepAbortable(job, gen, action.waitMs)) return;
          t.rec = persistence.getId(job.conversationId) ?? t.rec;
          const transfer = routing.retrySession(job, gen, ctx, tried.runner, t.rec);
          if (transfer === 'unavailable') {
            const from = gen.binding?.accountId ?? 'default';
            const next = tried.group && t.recovery.nextAccount(tried.group, from, '账号不可用', '不可用',
              g => switchCandidates(g, tried.backendId, tried.quotaModel, routing.effectiveRouteDeps(ctx, t.quota), routed?.route ?? job.persistedRoute));
            if (!next) throw new Error('委派账号不可用，请重新选择账号');
            action = { ...next, fromAccountId: from };
          } else if (t.rec?.sessionId) {
            if (transfer) t.rec = await transfer;
            t.isNewSession = false;
            t.prompt = continuationPrompt(action.reasonLabel);
          }
        } else if (action.kind === 'account') gen.retries++;
        if (action.kind === 'account') {
          const sw = await routing.switchAccount({
            job, gen, ctx, runner: tried.runner, backendId: tried.backendId, group: action.group,
            fromAccountId: action.fromAccountId, toAccountId: action.accountId, rec: t.rec, reasonLabel: action.reasonLabel,
            originalPrompt: job.originalPrompt || item.text, currentPrompt: t.backendPrompt, preservePrompt: false,
          });
          if (!t.live()) return;
          t.rec = sw.rec;
          t.prompt = sw.prompt;
          t.isNewSession = sw.isNewSession;
          t.routed = routing.updateRoutedAccount(routed, job.agent.name, action.accountId, action.route, action.deps);
          note(h, job, sw.note);
        } else if (action.kind === 'fallback') {
          const fb = action.choice;
          const switching = routing.switchFallback(job, gen, ctx, fb);
          const waiting = `等待 ${fb.backend.id}/${fb.accountId} 的并发名额`;
          if (job.retryAbort && t.live()) {
            job.tail = job.queuedNote = waiting;
            h.changed();
          }
          t.rec = await switching;
          if (!t.live()) return;
          if (job.queuedNote === waiting) job.queuedNote = null;
          pendingFallback = action.note;
          t.routed = fb.own === undefined ? { ...fb, own: false } : fb;
          if (fb.route) job.persistedRoute = fb.route;
          t.isNewSession = true;
          t.prompt = t.backendPrompt;
          gen.retries++;
          job.turnText = '';
          job.tail = '';
          continue;
        }
        job.turnText = '';
      } finally {
        const cleanup = caller.release();
        if (cleanup) {
          await cleanup;
          if (job.browserRelease === cleanup) delete job.browserRelease;
        }
        tried.clear(job);
        h.updates.finish(t);
      }
    }
    if (!t.live()) return;
    if (t.handoff) {
      const plan = beginCompact(t, t.handoff, {
        ctx, cwd, persistence, routing, closing: h.closing, draining: h.draining, changed: h.changed,
        stopSilently: () => h.stopSilently(job), pause: () => h.pause(job, gen),
        unavailable: () => h.endGen(job, gen, {
          state: 'error', response: '', error: '委派交接会话或账号不可用', conv: job.conversationId,
        }),
      });
      if (typeof plan === 'boolean') {
        if (!plan) return;
      } else {
        // resumed 到取出续接项之间不能让排空微任务插入。
        let outcome: Parameters<typeof plan.finish>[0];
        try { outcome = { result: await plan.pending }; }
        catch (error) { outcome = { error }; }
        if (!plan.finish(outcome)) return;
      }
    } else job.compacting = false;
  }
  if (h.closing()) { h.stopSilently(job); return; }
  h.endGen(job, gen, { state: 'done', response: job.lastResponse, stopReason: job.lastStop, conv: job.conversationId || null });
}
