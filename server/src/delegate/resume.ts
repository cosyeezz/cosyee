import { isUnfinishedDelegate } from '@cosyee/shared';
import { resolveSkills, type SkillOptions } from './agentResolution.js';
import { listAgents, permittedAgent } from './agents.js';
import type { DelegateDrain } from './drain.js';
import type { DelegateExecution } from './execute.js';
import { DLG_RE, TASK_RE, RESTART_ERROR, RESTART_RESUME_PROMPT, RESTART_SKILL_ERROR } from './format.js';
import type { JobTable } from './job.js';
import type { DelegateJobsOptions } from './jobs.js';
import type { DelegateCtx, DelegateRouteChoice, Gen, Job } from './jobTypes.js';
import type { DelegateNotifications } from './notifications.js';
import { type DelegatePersistence, toPersistedJob } from './persistence.js';
import type { PersistedJob } from './record.js';

interface ResumeHost {
  now(): number;
  closed(): boolean;
  live(job: Job, gen: Gen): boolean;
  changed(): void;
  mkProgress(id: string, model: string): Job['progress'];
  table: Pick<JobTable, 'all' | 'restore'>;
  persistence: Pick<DelegatePersistence, 'resolveIdRecord' | 'schedulePersist' | 'load'>;
  notifications: Pick<DelegateNotifications, 'restartInterrupted' | 'restore'>;
  execution: Pick<DelegateExecution, 'start'>;
  drainControl: Pick<DelegateDrain, 'active' | 'settled'>;
}

type ResumeOptions = { markControlled?(): void } & SkillOptions & Pick<DelegateJobsOptions, 'resolveResumeCtx' | 'getPendingRemoteTask' | 'controlled' | 'authority'>;

export class DelegateResume {
  private readonly attempts = new WeakMap<Job, symbol>();

  constructor(private readonly o: ResumeOptions, private readonly h: ResumeHost) {}

  /** resuming 任务真正拉起后端进程（拿到 pid / 会话 / 首个事件）后转为 running，立即落盘并推送 */
  markRunning(job: Job, gen: Gen): void {
    if (job.state !== 'resuming' || !this.h.live(job, gen)) return;
    job.state = 'running';
    this.h.persistence.schedulePersist(true);
    this.h.changed();
  }

  // 不把等待管家接管的任务交给普通排空恢复；保留原快照，避免暂扣期间丢失路由。
  private readonly held = new WeakMap<Job, PersistedJob>();
  resumeAssignments(): void {
    if (!this.o.authority?.() || this.h.closed() || this.h.drainControl.active) return;
    for (const job of this.h.table.all) {
      const pj = this.held.get(job);
      if (!pj || job.state !== 'paused') continue;
      this.held.delete(job);
      job.state = 'resuming';
      void this.resumeInterruptedJob(job, pj);
    }
  }

  resumePaused(): void {
    this.resumeAssignments();
    const toResume: Array<{ job: Job; pj: PersistedJob }> = [];
    for (const job of this.h.table.all) {
      if (job.state !== 'paused' || this.held.has(job)) continue;
      const pj = toPersistedJob(job);
      job.state = 'resuming';
      toResume.push({ job, pj });
    }
    if (toResume.length > 0) {
      this.h.persistence.schedulePersist(true);
      this.h.changed();
      for (const item of toResume) {
        void this.resumeInterruptedJob(item.job, item.pj);
      }
    }
  }

  private markRestartInterrupted(job: Job, pj: PersistedJob, reason?: string): void {
    job.state = 'error';
    job.endedAt = this.h.now();
    job.error = reason ?? RESTART_ERROR;
    const current = { ...pj, followUps: job.queue.length ? job.queue : undefined };
    this.h.notifications.restartInterrupted(current, reason);
    job.queue = [];
  }

  private interrupt(job: Job, pj: PersistedJob, reason?: string): void {
    this.markRestartInterrupted(job, pj, reason);
    this.h.persistence.schedulePersist(true);
    this.h.changed();
  }

  private canResume(job: Job, token: symbol): boolean {
    if (this.attempts.get(job) !== token || this.h.closed() || job.state !== 'resuming') return false;
    if (!this.h.drainControl.active) return true;
    job.gen.retired = true;
    job.state = 'paused';
    this.h.persistence.schedulePersist(true);
    this.h.changed();
    this.h.drainControl.settled(job, 'paused');
    return false;
  }

  private async resumeInterruptedJob(job: Job, pj: PersistedJob): Promise<void> {
    if (this.h.closed() || job.state !== 'resuming') return;
    const token = Symbol();
    this.attempts.set(job, token);
    let rec;
    try {
      rec = await this.h.persistence.resolveIdRecord(pj.conversationId);
    } catch {
      // 读失败不等于没有原生会话，不能据此重跑原任务。
      if (this.canResume(job, token)) this.interrupt(job, pj);
      return;
    }
    if (!this.canResume(job, token)) return;
    // resolveResumeCtx 会读取父会话配置、账号和路由；先根据持久记录查证原实例。
    const before = this.o.authority?.();
    if (this.o.controlled || before || job.ctx?.assignment) {
      if (!before || !rec?.sessionId || !rec.backend || !pj.agent || !before.check({ step: 'restore',
        conversationId: job.conversationId, cwd: pj.cwd || rec.cwd || '', session: rec.sessionId,
        backend: rec.backend, accountId: rec.accountId, agent: pj.agent })) {
        job.state = 'paused';
        this.held.set(job, pj);
        this.h.changed();
        return;
      }
    }
    let pendingRemote;
    try {
      pendingRemote = this.o.getPendingRemoteTask?.(pj.conversationId) ?? null;
    } catch {
      if (this.canResume(job, token)) this.interrupt(job, pj);
      return;
    }
    if (!this.canResume(job, token)) return;
    // 信箱按 conversationId 串联多轮。上一轮有结果不代表新工作已经发送。
    const remote = !!pendingRemote || rec?.backend === 'remote';
    const pendingMail = pj.pendingInitial?.mailId ?? pj.followUps?.[0]?.mailId;
    const attach = !!pendingRemote && !pj.pendingInitial && !pendingMail;
    const peer = pendingRemote?.peer ?? rec?.accountId;
    if ((remote && (!peer || (!pendingRemote && (!pj.pendingInitial || rec?.sessionId)))) || (pendingMail && !remote)) {
      return this.interrupt(job, pj);
    }
    const needsSkills = !attach && !rec?.sessionId && !!pj.skills?.length;
    const fallbackCtx = needsSkills && this.o.authorizeSkill ? null : job.ctx;
    let ctx: DelegateCtx | null = null;
    try {
      ctx = (await this.o.resolveResumeCtx?.(pj)) ?? fallbackCtx;
    } catch {
      ctx = fallbackCtx;
    }
    if (!this.canResume(job, token)) return;
    const authority = this.o.authority?.();
    if (authority !== before) return this.interrupt(job, pj);
    if (this.o.controlled || authority || ctx?.assignment) {
      const restored = !remote && ctx && rec?.sessionId && rec.backend && pj.agent && authority?.restore(job.conversationId, ctx,
        pj.cwdExplicit ? pj.cwd ?? '' : ctx.cwd, rec.backend, rec.accountId, pj.agent, rec.sessionId);
      if (!restored) return this.interrupt(job, pj);
      ctx = restored;
    }
    const hasSession = !!rec?.sessionId;
    if (!ctx || (!attach && !hasSession && !pj.prompt?.trim()) || (pj.pendingInitial && !pj.prompt?.trim())) {
      return this.interrupt(job, pj, !ctx && needsSkills ? RESTART_SKILL_ERROR : undefined);
    }
    // 快照里的角色只用于定位。已撤权、已删除或当前只读范围不允许时，不得靠占位定义继续执行。
    const role = listAgents(ctx.agents).find(a => a.name === pj.agent);
    if (!role || !permittedAgent(role, ctx.readOnly)) return this.interrupt(job, pj);
    job.agent = role;
    if (remote) {
      job.agent = { ...job.agent, remote: { machine: peer! } };
    } else if (job.agent.remote) {
      return this.interrupt(job, pj);
    }
    job.restored = false;
    job.cwd = pj.cwd || ctx.cwd;
    job.cwdExplicit = pj.cwdExplicit === true;
    job.originalPrompt = pj.prompt ?? '';
    job.persistedRoute = pj.route ?? null;
    job.skillNames = pj.skills ?? [];
    job.skills = [];
    if (needsSkills) {
      // 排空后也可能复用同一 Job；只用本次重读并授权的正文。
      try {
        const sk = resolveSkills(this.o, { ...ctx, cwd: job.cwd }, job.agent, job.skillNames, true);
        if (!('error' in sk)) job.skills = sk;
      } catch { /* 不将权限、路径或依赖详情写入通知 */ }
      if (!job.skills.length) {
        return this.interrupt(job, pj, RESTART_SKILL_ERROR);
      }
    }
    job.progress = this.h.mkProgress(job.toolUseId, '');
    if (attach) {
      this.h.execution.start(job, pj.prompt ?? '', ctx, {
        background: true, fromRestart: true, originalPrompt: pj.prompt ?? '', initialState: 'running', attach: true,
      });
      return;
    }
    // 原生会话可能只完成了上一项工作，尚未收到这次 AgentAppend 的首条指令。
    const promptToSend = hasSession && !pj.pendingInitial ? RESTART_RESUME_PROMPT : pj.prompt!;
    let routed: DelegateRouteChoice | undefined;
    if (remote) {
      const backend = ctx.backend.id === 'remote' ? ctx.backend : ctx.backendFor?.('remote');
      if (!backend?.available() || backend.id !== 'remote' || (rec && rec.backend !== 'remote') || pj.requestedAccountId) {
        return this.interrupt(job, pj);
      }
      routed = { backend, accountId: peer!, defaults: { model: null, effort: null } };
    } else if (pj.requestedAccountId) {
      const choice = ctx.route?.(job.agent.name) ?? null;
      if (!choice?.route || choice.route.group !== pj.route?.group ||
          (hasSession && (rec?.accountId !== pj.requestedAccountId || rec.backend !== choice.backend.id))) {
        return this.interrupt(job, pj);
      }
      routed = { ...choice, accountId: pj.requestedAccountId };
    }
    this.h.execution.start(job, promptToSend, ctx, {
      background: true,
      requestedAccountId: pj.requestedAccountId,
      routed,
      fromRestart: true,
      originalPrompt: pj.prompt ?? '',
      initialState: 'resuming',
    });
  }

  restore(): void {
    const saved = this.h.persistence.load();
    if (!saved) return;
    if (saved.controlled) {
      this.o.markControlled?.();
      this.o.controlled = true;
    }
    this.h.notifications.restore(saved);
    let dirty = false;
    const toResume: Array<{ job: Job; pj: PersistedJob }> = [];
    for (const pj of saved.jobs) {
      if (!DLG_RE.test(pj.conversationId) || !TASK_RE.test(pj.taskId ?? '') || pj.background !== true || 'wasForeground' in pj) continue;
      const wasActive = isUnfinishedDelegate(pj.state);
      const canTryResume = wasActive && (!!this.o.controlled || !!this.o.resolveResumeCtx);
      const endedAt = wasActive && !canTryResume ? this.h.now() : pj.endedAt;
      const job = this.h.table.restore(pj, wasActive, canTryResume, endedAt);
      if (wasActive && this.o.controlled && !this.o.authority?.()) {
        job.state = 'paused';
        this.held.set(job, pj);
      } else if (canTryResume) {
        toResume.push({ job, pj });
        dirty = true;
      } else if (wasActive) {
        dirty = true;
        this.markRestartInterrupted(job, pj);
      }
    }
    if (dirty) this.h.persistence.schedulePersist(true);
    if (toResume.length > 0) this.h.changed();
    for (const item of toResume) {
      void this.resumeInterruptedJob(item.job, item.pj);
    }
  }
}
