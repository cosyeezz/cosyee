import { randomUUID } from 'node:crypto';
import type { DelegateAccountGroup } from '@cosyee/shared';
import { COMPACT_HANDOFF_PROMPT } from '../engine/shared/compact.js';
import { currentEvolveWrapper } from '../evolve/skill.js';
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
import { isPendingInput, type DelegateCtx, type DelegateRouteChoice, type Gen, type Job, type Outcome } from './jobTypes.js';
import { mcpServersFor, readMainMcpServers, type SyncedMcp } from './mcpSync.js';
import type { DelegatePersistence } from './persistence.js';
import { delegateQuota, routePool, type QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import { effectiveFailure, judgeResult, TurnRecovery } from './recovery.js';
import { prepareResume, switchCandidates } from './resumeRouting.js';
import { accountModelError, groupLabel } from './routes.js';
import { type DelegateRouting, parentAccountId, runDefaults, runPolicy } from './routing.js';
import { runOptions } from './runOptions.js';
import { injectSkills } from './skillInject.js';
import { emitCompact, emitWarn, type ItemUpdates, type RunUpdates } from './updates.js';

interface TurnHost {
  options: Pick<DelegateJobsOptions, 'run' | 'git' | 'onEvents' | 'quota' | 'sessionId' | 'accountKind' | 'useAccount' |
    'evolveEnabled' | 'authorizeSkill' | 'titleOf' | 'onKiroTurnEnd'>;
  persistence: Pick<DelegatePersistence, 'resolveIdRecord' | 'getId' | 'schedulePersist' | 'flushPersist'>;
  routing: Pick<DelegateRouting, 'inferGroup' | 'checkUse' | 'checkResumeAccount' | 'effectiveRouteDeps' |
    'switchAccount' | 'switchFallback' | 'updateRoutedAccount'>;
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
  const routed = initialIsNewSession ? (gen.hasInitialRouted ? gen.initialRouted ?? null : ctx.route?.(job.agent.name) ?? null) : null;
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
    emit: events => { if (events.length && !h.disposed()) h.options.onEvents?.(events); },
  };
}

function note(h: TurnHost, job: Job, text: string) {
  appendFallbackNote(job, text);
  job.tail = text;
  h.changed();
}

function optionsFor(h: TurnHost, t: Turn, tried: RunAttempt, caller: AttemptBrowserCaller, defaults: DelegateCtx['defaults']) {
  const { job, gen, ctx, rec, routed, cwd, isNewSession, attach } = t;
  const { options: o, routing } = h;
  const base = tried.runner;
  if (!o.run && attach) {
    const remote = base.id === 'remote' ? base : ctx.backendFor?.('remote');
    if (remote?.id !== 'remote' || !remote.available()) throw new BackendError('跨机委派后端不可用');
    tried.runner = remote;
  } else if (!o.run && rec?.sessionId && rec.backend && rec.backend !== base.id) {
    const orig = ctx.backendFor?.(rec.backend);
    if (!orig?.available()) {
      throw new BackendError(`创建该委派会话的后端（${rec.backend}）当前不可用，请新建委派`, rec.sessionId, rec.accountId);
    }
    tried.runner = orig;
  }
  tried.group = routing.inferGroup(tried.runner.id, tried.accountId, routed?.group ?? rec?.group);
  tried.activate(gen);
  const { runner, backendId, group } = tried;
  const route = job.persistedRoute?.backend === backendId && !attach ? job.persistedRoute : null;
  const saved = route && { model: route.model, effort: route.effort };
  const { resolvedDefaults, fallbackEffort } = isNewSession
    ? !routed && saved ? { resolvedDefaults: saved, fallbackEffort: undefined } : runDefaults(job.agent, backendId, defaults, false)
    : { resolvedDefaults: undefined, fallbackEffort: undefined };
  const resume = !isNewSession && saved ? saved : undefined;
  tried.model = resolvedDefaults?.model ?? resume?.model ?? null;
  const effort = resolvedDefaults?.effort ?? fallbackEffort ?? resume?.effort ?? null;
  tried.effort = effort;
  if (route) {
    if (route.model && !tried.model) throw new BackendError(`账号 ${tried.accountId} 不支持模型 ${route.model}，请重新选择完整模型 ID`);
    const error = accountModelError({ ...route, model: tried.model, effort }, tried.accountId, routing.effectiveRouteDeps(ctx, t.quota));
    if (error) throw new BackendError(error);
  }
  const fallback = t.recovery.fallback;
  if (routed?.chainSkipped?.length && (!fallback || fallback.skipped) && !job.fallbackNote) {
    const skippedText = routed.chainSkipped.map(c => `${groupLabel(c.group)}（${c.reason}）`).join('、');
    job.fallbackNote = `${skippedText} 暂不可用，已改用备选账号类型 ${groupLabel(group ?? routed.group ?? 'claude')}`;
  } else if (fallback?.skipped && !job.fallbackNote) {
    const target = routeText({ backend: runner.id, accountId: tried.accountId, model: tried.model });
    job.fallbackNote = `${routeText(fallback.from)} 暂不可用（${fallback.reason}），已改用默认路线 ${target}`;
  }
  const emitRoute = () => h.updates.route(t, tried, fallback);
  emitRoute();
  const evolveCli = o.evolveEnabled?.() ? currentEvolveWrapper() : null;
  if (isNewSession && !attach) h.updates.recordPrompt(t, backendId, t.recordedCtx, evolveCli, !!o.authorizeSkill);
  let syncedMcp: SyncedMcp[] = [];
  try {
    if (!ctx.assignment) syncedMcp = mcpServersFor(backendId, readMainMcpServers({ cwd, accountDir: ctx.account?.dir ?? null }));
  } catch { /* 读失败不影响委派 */ }
  const opts: BackendRunOptions = {
    ...runOptions({
      job, ctx, attempt: tried, rec, routed, cwd, prompt: t.prompt,
      parentSessionId: o.sessionId, agentReadOnly: isReadOnlyAgent(job.agent), disallowedTools: t.disallowed,
      systemPrompt: agentSystemPrompt(job.agent, evolveCli),
      defaults: resolvedDefaults, effort: fallbackEffort, resume, mcpServers: syncedMcp, attach,
      origin: backendId === 'remote' ? { sessionId: o.sessionId ?? '', title: o.sessionId ? (o.titleOf?.(o.sessionId) ?? '') : '' } : undefined,
    }),
    ...h.updates.callbacks(t, tried, emitRoute, accountId => {
      caller.onSession(tried, !!runPolicy(backendId)?.taskCallerFirst);
      t.markRunning();
      emitRoute();
      h.recordBackendSession(job, tried.sessionId, accountId ?? gen.requestedAccountId, backendId, group);
    }),
  };
  return { opts, emitRoute };
}

function beforeSend(h: TurnHost, t: Turn, tried: RunAttempt, opts: BackendRunOptions) {
  const { job, gen } = t;
  const { runner } = tried;
  if (!t.live()) return;
  if (h.options.useAccount && runner.id !== 'remote') {
    try {
      tried.use = h.routing.checkUse(job, runner.id, tried.accountId);
      if (!opts.sessionId) opts.routeAccountId = tried.accountId;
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
  const accountId = (e instanceof BackendError && e.accountId) || tried.accountId;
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
    if (isPendingInput(item.parts[0]!)) gen.sending = { parts: item.parts, handedOff: false };
    let firstAttempt = true;
    const ctx = job.ctx!;
    const cwd = job.cwd || ctx.cwd;
    const rec = await persistence.resolveIdRecord(job.conversationId);
    if (!h.live(job, gen)) return;
    const allowed = (backend?: string, accountId?: string, session = rec?.sessionId, launch = false) => !ctx.assignment || ctx.assignment.authority.check({
      step: launch ? 'launch' : 'dispatch', session, conversationId: job.conversationId, cwd, backend, accountId, agent: job.agent.name, readOnly: ctx.readOnly,
    });
    const reject = () => h.endGen(job, gen, { state: 'error', response: '', error: '委派未获授权', conv: job.conversationId });
    if (!allowed(rec?.backend, rec?.accountId)) return reject();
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
    if (initialIsNewSession && !allowed(rec?.backend, rec?.accountId)) return reject();
    const t = prepare(h, item, { job, gen, ctx, cwd, rec, attach, initialIsNewSession, recordedCtx, prompt });
    if (!t.isNewSession && rec?.sessionId) {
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
    for (;;) {
      if (!t.live()) return;
      const { routed, rec } = t;
      const migrated = !initialIsNewSession && t.isNewSession && rec?.backend && !o.run ? ctx.backendFor?.(rec.backend) : null;
      const base = routed?.backend ?? migrated ?? ctx.backend;
      const defaults = routed ? routed.defaults : ctx.defaults;
      const parent = parentAccountId(base.id, ctx);
      const tried = new RunAttempt(base, rec?.sessionId ? rec.accountId ?? 'default'
        : rec?.accountId ?? routed?.accountId ?? gen.slotAccountId ?? parent ?? 'default', rec?.sessionId ?? '');
      if (!allowed(base.id, tried.accountId)) return reject();
      job.cur = tried.ctl;
      tried.group = routing.inferGroup(tried.backendId, tried.accountId, routed?.group ?? rec?.group);
      const caller = new AttemptBrowserCaller(job, gen, o.sessionId);
      try {
        caller.begin();
        const { opts, emitRoute } = optionsFor(h, t, tried, caller, defaults);
        const captured = beforeSend(h, t, tried, opts);
        if (captured === undefined) return;
        if (firstAttempt) {
          firstAttempt = false;
          if (job.toolUseId && !h.disposed() && o.onEvents) {
            const events = item.parts.filter(p => p.visible).map(p => ({
              type: 'user', parent_tool_use_id: job.toolUseId, steer: p.steer,
              delegate_task_id: job.taskId, ...(p.initial && { delegate_initial: true }),
              message: { role: 'user', content: [{ type: 'text', text: p.text }] },
            }));
            if (events.length) {
              // 无会话暂停后可能重发，已显示的原项不再发用户事件。
              if (gen.sending) gen.sending.parts = item.parts.map(p => p.visible ? { ...p, visible: false } : p);
              o.onEvents(events);
              if (!t.live()) return;
            }
          }
          if (gen.sending && !allowed(tried.runner.id, tried.accountId)) return reject();
        }
        const sending = gen.sending;
        const remote = tried.runner.id === 'remote' && !o.run;
        if (remote && sending) {
          // 查询对端能力可能跨越重启。先固定整批邮件号，再发信；跨库提交间崩溃也能按号接回。
          const mailId = sending.parts[0]!.mailId ?? randomUUID();
          sending.parts = sending.parts.map(p => ({ ...p, mailId }));
          persistence.schedulePersist(true);
          await persistence.flushPersist(true);
          if (!t.live()) return;
          opts.messageId = mailId;
          opts.onEnqueued = () => {
            if (!t.live() || gen.sending !== sending || sending.handedOff) return;
            sending.handedOff = true;
            persistence.schedulePersist(true);
          };
        }
        if (!allowed(tried.runner.id, tried.accountId, opts.sessionId, true)) return reject();
        // 本地同步回调也必须看见交付标记。无原生会话的在途输入仍保留到登记会话。
        const handoff = sending && !sending.handedOff && !remote;
        if (handoff) {
          sending.handedOff = true;
          if (!opts.sessionId) sending.awaitingSession = true;
        }
        const running = o.run ? o.run(opts) : tried.runner.run(opts);
        if (handoff && t.live()) persistence.schedulePersist(true);
        const r = await running;
        const result = accept(h, t, tried, r, emitRoute, captured);
        if (result === 'stop') return;
        delete gen.sending;
        if (result === 'next') continue turn;
        break;
      } catch (e) {
        // 未确认首次启动时禁止按普通任务重试或回退到新会话。
        if (ctx.assignment && !t.rec?.sessionId) {
          if (e instanceof BackendError && e.sessionId && t.live()) {
            h.recordBackendSession(job, e.sessionId, e.accountId ?? tried.accountId, tried.backendId, tried.group);
          }
          return reject();
        }
        if (ctx.assignment && !allowed(tried.runner.id, tried.accountId, t.rec?.sessionId)) return reject();
        const action = failureAction(h, t, tried, e);
        if (action === 'stop') return;
        if (action === 'next') { delete gen.sending; continue turn; }
        if (action.kind === 'retry') {
          gen.retries++;
          note(h, job, action.note);
          if (!await h.sleepAbortable(job, gen, action.waitMs)) return;
          if (t.rec?.sessionId) {
            routing.checkResumeAccount(tried.runner, t.rec.accountId ?? 'default');
            t.isNewSession = false;
            t.prompt = continuationPrompt(action.reasonLabel);
          }
        } else if (action.kind === 'account') {
          gen.retries++;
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
        } else {
          if (ctx.assignment) return reject();
          const fb = action.choice;
          appendFallbackNote(job, action.note);
          t.rec = routing.switchFallback(job, ctx, fb);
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
