import { resolveRecordedAgent, resolveSkills, type SkillOptions } from './agentResolution.js';
import type { DelegateDrain } from './drain.js';
import type { DelegateExecution } from './execute.js';
import { RESTART_ERROR, RESTART_RESUME_PROMPT, RESTART_SKILL_ERROR } from './format.js';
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
  persistence: Pick<DelegatePersistence, 'owns' | 'resolveIdRecord' | 'schedulePersist' | 'load'>;
  notifications: Pick<DelegateNotifications, 'restartInterrupted' | 'restore'>;
  execution: Pick<DelegateExecution, 'start'>;
  drainControl: Pick<DelegateDrain, 'active' | 'settled'>;
}

type ResumeOptions = SkillOptions & Pick<DelegateJobsOptions, 'resolveResumeCtx' | 'getPendingRemoteTask'>;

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

  resumePaused(): void {
    const toResume: Array<{ job: Job; pj: PersistedJob }> = [];
    for (const job of this.h.table.all) {
      if (job.state !== 'paused') continue;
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
    this.h.notifications.restartInterrupted(current, job.wasForeground, reason);
    job.queue = [];
  }

  private interrupt(job: Job, pj: PersistedJob, reason?: string): void {
    this.markRestartInterrupted(job, pj, reason);
    this.h.persistence.schedulePersist(true);
    this.h.changed();
  }

  private canResume(job: Job, token: symbol): boolean {
    if (this.attempts.get(job) !== token || this.h.closed() || job.state !== 'resuming') return false;
    if (!this.h.persistence.owns(job.conversationId)) return false;
    if (!this.h.drainControl.active) return true;
    job.gen.retired = true;
    job.state = 'paused';
    this.h.persistence.schedulePersist(true);
    this.h.changed();
    this.h.drainControl.settled(job, 'paused');
    return false;
  }

  private start(job: Job, pj: PersistedJob, prompt: string, ctx: DelegateCtx, options: Parameters<DelegateExecution['start']>[3]): void {
    try { this.h.execution.start(job, prompt, ctx, options); }
    catch (e) { this.interrupt(job, pj, e instanceof Error ? e.message : RESTART_ERROR); }
  }

  private async resumeInterruptedJob(job: Job, pj: PersistedJob): Promise<void> {
    if (this.h.closed() || job.state !== 'resuming') return;
    const token = Symbol();
    this.attempts.set(job, token);
    const rec = await this.h.persistence.resolveIdRecord(pj.conversationId);
    if (!this.canResume(job, token)) return;
    if (!rec) return this.interrupt(job, pj, '委派归属或绑定不存在，无法恢复');
    const pendingRemote = rec.backend === 'remote' ? this.o.getPendingRemoteTask?.(pj.conversationId) ?? null : null;
    if (rec?.backend === 'remote' && !pendingRemote) {
      return this.interrupt(job, pj);
    }
    const needsSkills = !pendingRemote && !rec?.sessionId && !!pj.skills?.length;
    const fallbackCtx = needsSkills && this.o.authorizeSkill ? null : job.ctx;
    let ctx: DelegateCtx | null = null;
    try {
      ctx = (await this.o.resolveResumeCtx?.(pj)) ?? fallbackCtx;
    } catch {
      ctx = fallbackCtx;
    }
    if (!this.canResume(job, token)) return;
    if (pendingRemote) {
      if (!ctx) {
        return this.interrupt(job, pj);
      }
      const baseAgent = resolveRecordedAgent(ctx, pj.agent);
      job.agent = { ...baseAgent, remote: { machine: pendingRemote.peer } };
      job.restored = false;
      job.cwd = pj.cwd || ctx.cwd;
      job.cwdExplicit = pj.cwdExplicit === true;
      job.originalPrompt = pj.prompt ?? '';
      job.persistedRoute = pj.route ?? null;
      job.skillNames = pj.skills ?? [];
      job.progress = this.h.mkProgress(job.toolUseId, '');
      const wasForeground = !pj.background || pj.wasForeground === true;
      this.start(job, pj, pj.prompt ?? '', ctx, {
        background: true, fromRestart: true, wasForeground, originalPrompt: pj.prompt ?? '',
        initialState: 'running', attach: true,
      });
      return;
    }
    const hasSession = !!rec?.sessionId;
    const origPrompt = pj.prompt?.trim() ?? '';
    if (!ctx || (!hasSession && !origPrompt)) {
      return this.interrupt(job, pj, !ctx && needsSkills ? RESTART_SKILL_ERROR : undefined);
    }
    job.agent = resolveRecordedAgent(ctx, pj.agent);
    if (job.agent.remote) {
      return this.interrupt(job, pj);
    }
    job.restored = false;
    job.cwd = pj.cwd || ctx.cwd;
    job.cwdExplicit = pj.cwdExplicit === true;
    job.originalPrompt = pj.prompt ?? '';
    job.persistedRoute = pj.route ?? null;
    job.skillNames = pj.skills ?? [];
    job.skills = [];
    if (!hasSession && job.skillNames.length) {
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
    const promptToSend = hasSession ? RESTART_RESUME_PROMPT : pj.prompt!;
    const wasForeground = !pj.background || pj.wasForeground === true;
    let routed: DelegateRouteChoice | undefined;
    if (pj.requestedAccountId) {
      const choice = ctx.route?.(job.agent.name) ?? null;
      if (!choice?.route || choice.route.group !== pj.route?.group ||
          (hasSession && (rec?.accountId !== pj.requestedAccountId || rec.backend !== choice.backend.id))) {
        return this.interrupt(job, pj);
      }
      routed = { ...choice, accountId: pj.requestedAccountId };
    }
    this.start(job, pj, promptToSend, ctx, {
      background: true,
      requestedAccountId: pj.requestedAccountId,
      routed,
      fromRestart: true,
      wasForeground,
      originalPrompt: pj.prompt ?? '',
      initialState: 'resuming',
    });
  }

  restore(): void {
    const saved = this.h.persistence.load();
    if (!saved) return;
    this.h.notifications.restore(saved);
    let dirty = false;
    const toResume: Array<{ job: Job; pj: PersistedJob }> = [];
    // 旧文件导入和数据库主键保证同一主会话内每个委派编号只有一条。
    for (const pj of saved.jobs) {
      if (!this.h.persistence.owns(pj.conversationId)) {
        console.warn('[delegate] 委派归属不存在或冲突，无法恢复');
        dirty = true;
        continue;
      }
      const wasActive = pj.state === 'running' || pj.state === 'resuming' || pj.state === 'paused';
      const canTryResume = wasActive && !!this.o.resolveResumeCtx;
      const endedAt = wasActive && !canTryResume ? this.h.now() : pj.endedAt;
      const job = this.h.table.restore(pj, wasActive, canTryResume, endedAt);
      if (canTryResume) {
        if (pj.runRoute) job.runRoute = pj.runRoute;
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
