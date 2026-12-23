import { randomUUID } from 'node:crypto';
import type { ScheduleTask, ScheduleTaskPayload, ScheduleTaskRun, ScheduleTaskSpec, ServerMsg } from '@cosyee/shared';
import type { Manager } from '../claude/manager.js';
import type { VaultService } from '../vault/service.js';
import type { Workspaces } from '../workspaces.js';
import { OUTPUT_LIMIT, outputTail, type SqliteSchedulerPersist, type StoredRun, type StoredTask } from './db.js';
import type { Scheduler } from './engine.js';
import { executeAgent, type AgentDeps, type AgentRun } from './executors/agent.js';
import { executeReminder } from './executors/remind.js';
import { executeScript } from './executors/script.js';
import { judgeResult, type AgentReport, type ExecutionResult } from './judge.js';
import { notifyRun, type NoticeSender } from './notify.js';
import { REMOTE_GRACE_MS, RemoteSchedule, remoteScriptCwd, type RemoteRequest, type ScheduleMailbox } from './remote.js';
import { DEFAULT_TIMEOUT_MS, ScheduleError, parseSpec } from './spec.js';
import { atMostUntil, inWindow, jobSchedule, localDay, nextRegular, nextWindow, retryAt } from './timing.js';
import type { JobCtx } from './types.js';

interface Dependencies extends Omit<AgentDeps, 'manager'> {
  manager: AgentDeps['manager'] & Pick<Manager, 'sendNotice'>;
  /** 智能体任务的执行器，缺省为旧执行器。回报合并、超时、重试仍在本服务里做。 */
  runAgent?: (payload: Extract<ScheduleTaskPayload, { kind: 'agent' }>, run: AgentRun) => Promise<ExecutionResult>;
  /** 会话通知和提醒的发送器，缺省为 manager。 */
  notice?: NoticeSender;
  vault: Pick<VaultService, 'revealParam'>;
  workspaces: Pick<Workspaces, 'list'>;
  peers: { selfName(): string };
  mailbox?: ScheduleMailbox;
  engine: Scheduler;
  db: SqliteSchedulerPersist;
  broadcast: (msg: ServerMsg) => void;
}

const userJob = (id: string) => 'user:' + id;
const lane = (payload: ScheduleTaskPayload) => payload.kind === 'agent' ? 'agent' : 'user';
const activeStatus = (run: StoredRun) => run.status === 'running' || run.status === 'pending_remote';
const remoteOwner = 'schedule.remote';

function taskView(task: StoredTask): ScheduleTask {
  const { day, dailyRuns, backendAccount, ...state } = task.state;
  return { ...task, state };
}

function runView(run: StoredRun, limit = OUTPUT_LIMIT): ScheduleTaskRun {
  const { deadline, fingerprint, exitCode, backendAccount, remotePeer, runSpec, taskRevision, ...view } = run;
  if (view.output !== undefined) view.output = outputTail(view.output, limit);
  return view;
}

export class ScheduleService {
  readonly engine: Scheduler;
  private readonly db: SqliteSchedulerPersist;
  private readonly remote?: RemoteSchedule;
  private readonly reports = new Map<string, AgentReport | undefined>();
  private unsubscribe?: () => void;
  private changeTimer?: ReturnType<typeof setTimeout>;
  private lastChange = -Infinity;
  private closed = false;

  constructor(private readonly deps: Dependencies) {
    this.engine = deps.engine;
    this.db = deps.db;
    if (deps.mailbox) this.remote = new RemoteSchedule(deps.mailbox);
  }

  start(): void {
    this.unsubscribe = this.engine.onChange(() => this.changed());
    this.remote?.start((peer, request) => this.acceptRemote(peer, request), (peer, id, result) => {
      if (this.closed) return;
      const run = this.db.run(id);
      if (run?.status === 'pending_remote' && run.machine?.toLowerCase() === peer.toLowerCase()) {
        this.finishRemote(run, Date.now() >= (run.deadline ?? 0) ? this.remoteTimeout() : result);
      }
    });
    for (const run of this.db.activeRuns()) {
      if (run.remotePeer) {
        this.completeIncoming(run, { status: 'fail', summary: '对端服务重启，执行中断' });
      } else if (run.status === 'pending_remote') {
        this.watchRemote(run);
      } else {
        this.finish(run, { status: 'cancelled', summary: '服务重启，执行中断' });
      }
    }
    for (const run of this.db.unsentRemoteResults()) this.deliverRemoteResult(run);

    const now = Date.now();
    for (const task of this.db.tasks()) {
      if (!task.spec.enabled) continue;
      let next = task.state.nextAt;
      if (next === null && !this.db.pendingRun(task.id)) next = this.initialTime(task.spec, now);
      if (next !== null && next < now) {
        next = task.spec.missed === 'once' ? now : nextRegular(task.spec, now);
      }
      this.activate(task, next);
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.engine.disposeOwner('user');
    this.engine.disposeOwner(remoteOwner);
    clearTimeout(this.changeTimer);
    this.db.close();
  }

  list(): ScheduleTask[] {
    return this.db.tasks().map(taskView);
  }

  get(id: string): ScheduleTask {
    return taskView(this.requireTask(id));
  }

  create(raw: unknown, origin?: string): ScheduleTask {
    const now = Date.now();
    const spec = parseSpec(raw, origin);
    this.checkMachine(spec);
    const task: StoredTask = {
      id: randomUUID(), spec, createdAt: now, updatedAt: now,
      state: { nextAt: null, runCount: 0, consecutiveFailures: 0 },
    };
    this.activate(task, this.initialTime(spec, now));
    return this.get(task.id);
  }

  update(id: string, raw: unknown): ScheduleTask {
    const task = this.requireTask(id);
    const spec = parseSpec(raw);
    this.checkMachine(spec);
    const previous = task.spec.payload;
    if (spec.payload.kind !== 'agent' || previous.kind !== 'agent' ||
      previous.backend !== spec.payload.backend || previous.sessionId !== spec.payload.sessionId ||
      task.spec.machine !== spec.machine || previous.account !== spec.payload.account) {
      delete task.state.backendAccount;
    }
    if (!task.spec.enabled && spec.enabled) task.state.consecutiveFailures = 0;
    task.spec = spec;
    task.updatedAt = Math.max(Date.now(), task.updatedAt + 1);
    delete task.state.stoppedReason;
    this.activate(task, this.initialTime(spec, Date.now()));
    return this.get(id);
  }

  remove(id: string): void {
    this.requireTask(id);
    const pending = this.db.pendingRun(id);
    if (pending) this.engine.unregister(this.remoteJob(pending.id));
    this.engine.unregister(userJob(id));
    this.db.deleteTask(id);
    this.changed();
  }

  toggle(id: string, enabled: boolean): ScheduleTask {
    const task = this.requireTask(id);
    if (task.spec.enabled === enabled) return taskView(task);
    if (enabled) this.checkMachine(task.spec);
    task.updatedAt = Math.max(Date.now(), task.updatedAt + 1);
    task.spec.enabled = enabled;
    if (enabled) {
      task.state.consecutiveFailures = 0;
      delete task.state.stoppedReason;
    } else {
      task.state.stoppedReason = '手动暂停';
    }
    this.activate(task, this.initialTime(task.spec, Date.now()));
    return this.get(id);
  }

  runNow(id: string): ScheduleTask {
    const task = this.requireTask(id);
    this.checkMachine(task.spec);
    if (this.db.pendingRun(id)) return taskView(task);
    if (!task.spec.enabled) this.register(task, null);
    void this.engine.runNow(userJob(id)).catch((error) => console.error('[schedule]', error));
    return this.get(id);
  }

  runs(id: string, limit: number): ScheduleTaskRun[] {
    this.requireTask(id);
    return this.db.runs(id, limit).map((run) => runView(run, 2048));
  }

  run(id: string): ScheduleTaskRun {
    const run = this.db.run(id);
    if (!run || run.remotePeer || run.taskId.startsWith('remote:')) throw new ScheduleError(404, 'not_found', '运行记录不存在');
    return runView(run);
  }

  report(id: string, report: AgentReport): void {
    if (!this.reports.has(id)) throw new ScheduleError(409, 'not_running', '该运行当前不接受智能体汇报');
    this.reports.set(id, report);
    this.changed();
  }

  private requireTask(id: string): StoredTask {
    const task = this.db.task(id);
    if (!task) throw new ScheduleError(404, 'not_found', '定时任务不存在');
    return task;
  }

  private checkMachine(spec: ScheduleTaskSpec): void {
    if (this.target(spec) && !this.remote) {
      throw new ScheduleError(503, 'remote_unavailable', '跨机定时任务的信箱接线不可用');
    }
  }

  private target(spec: ScheduleTaskSpec): string | undefined {
    return spec.machine && spec.machine.toLowerCase() !== this.deps.peers.selfName().toLowerCase() ? spec.machine : undefined;
  }

  private initialTime(spec: ScheduleTaskSpec, now: number): number | null {
    if (spec.trigger.type !== 'once') return nextRegular(spec, now);
    if (spec.trigger.at >= now) return spec.trigger.at;
    return spec.missed === 'once' ? now : null;
  }

  private activate(task: StoredTask, next: number | null): void {
    const { spec, state } = task;
    const reason = spec.enabled ? this.stopBeforeRun(task, Date.now()) ??
      (next === null && !this.db.pendingRun(task.id) ? '已错过单次触发' : undefined) : undefined;
    if (reason) {
      spec.enabled = false;
      state.stoppedReason = reason;
    }
    state.nextAt = spec.enabled ? atMostUntil(spec, next) : null;
    this.db.saveTask(task);
    if (spec.enabled) this.register(task, state.nextAt);
    else this.engine.unregister(userJob(task.id));
    this.changed();
    if (reason) notifyRun(task, {
      id: '', taskId: task.id, startedAt: Date.now(), status: 'skipped',
    }, true, this.notice, this.deps.broadcast);
  }

  private get notice(): NoticeSender { return this.deps.notice ?? this.deps.manager; }

  private register(task: StoredTask, initialAt: number | null): void {
    this.engine.register({
      id: userJob(task.id), title: task.spec.name, group: 'user', owner: 'user', lane: lane(task.spec.payload),
      schedule: jobSchedule(task.spec.trigger), initialAt, persistNextAt: true,
      run: (ctx) => this.execute(task.id, ctx),
    });
  }

  private stopBeforeRun(task: StoredTask, now: number): string | undefined {
    if (now >= (task.spec.stop.until ?? Infinity)) return '已到达停止时间';
    if (task.state.runCount >= (task.spec.stop.maxRuns ?? Infinity)) return '已达到运行次数上限';
    return undefined;
  }

  private async execute(id: string, ctx: JobCtx): Promise<void> {
    const task = this.db.task(id);
    if (!task || this.closed) return;
    const { spec, state } = task;
    const now = ctx.now();
    const pending = this.db.pendingRun(id);
    if (pending) {
      ctx.skip('等待上次运行结束');
      ctx.setNextAt(spec.trigger.type === 'once' ? now + 1000 : state.nextAt);
      return;
    }
    const stopped = this.stopBeforeRun(task, now);
    const day = localDay(now);
    const dailyRuns = state.day === day ? state.dailyRuns ?? 0 : 0;
    const dailyLimit = spec.payload.kind === 'agent' ? spec.payload.maxRunsPerDay : undefined;
    const outsideWindow = Boolean(spec.window && !inWindow(spec.window, now));
    const overQuota = dailyRuns >= (dailyLimit ?? Infinity);
    const machine = this.target(spec);
    const run: StoredRun = { id: randomUUID(), taskId: id, startedAt: now, status: 'running', machine, taskRevision: task.updatedAt };
    if (stopped || outsideWindow || overQuota) {
      const reason = stopped ?? (outsideWindow ? '当前时间不在执行窗口内' : '已达到当天运行上限');
      let next = state.nextAt;
      if (outsideWindow && spec.trigger.type === 'once') next = nextWindow(spec.window!, now);
      if (overQuota && spec.trigger.type === 'once') {
        const tomorrow = new Date(now);
        tomorrow.setHours(24, 0, 0, 0);
        next = tomorrow.getTime();
        if (spec.window && !inWindow(spec.window, next)) next = nextWindow(spec.window, next);
      }
      this.recordSkip(task, run, reason, stopped, next, ctx);
      return;
    }

    const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    state.lastRunAt = now;
    state.runCount++;
    state.dailyRuns = dailyRuns + 1;
    state.day = day;
    if (machine) {
      run.status = 'pending_remote';
      run.deadline = now + timeoutMs + REMOTE_GRACE_MS;
      run.runSpec = spec;
    }
    state.lastStatus = run.status;
    this.db.transaction(() => {
      this.db.saveTask(task);
      this.db.saveRun(run);
    });
    this.changed();

    if (machine) {
      try {
        if (!this.remote) throw new Error('跨机定时任务的信箱接线不可用');
        this.watchRemote(run);
        this.remote.send(machine, {
          runId: run.id, taskName: spec.name, payload: spec.payload, timeoutMs, judge: spec.judge,
          number: state.runCount, deadline: run.deadline!, backendAccount: state.backendAccount,
        });
        // once 已消费。周期任务在等待远端结果期间维持普通触发。
        ctx.setNextAt(state.nextAt);
        return;
      } catch (error) {
        this.engine.unregister(this.remoteJob(run.id));
        this.finish(run, { status: 'fail', summary: error instanceof Error ? error.message : '发送跨机任务失败' }, task, ctx);
        return;
      }
    }

    const result = await this.runPayload(run, spec.payload, spec.name, state.runCount, timeoutMs, ctx.signal, state.backendAccount);
    if (!this.closed) this.finish(run, result, task, ctx);
  }

  private recordSkip(task: StoredTask, run: StoredRun, reason: string, stopped: string | undefined, next: number | null, ctx: JobCtx): void {
    Object.assign(run, { status: 'skipped', endedAt: ctx.now(), summary: reason });
    task.state.lastStatus = 'skipped';
    if (stopped) {
      task.spec.enabled = false;
      task.state.stoppedReason = stopped;
    }
    task.state.nextAt = task.spec.enabled ? atMostUntil(task.spec, next) : null;
    this.db.transaction(() => {
      this.db.saveTask(task);
      this.db.saveRun(run);
    });
    ctx.skip(reason);
    ctx.setNextAt(task.state.nextAt);
    if (!task.spec.enabled) this.engine.unregister(userJob(task.id));
    this.changed();
    if (stopped) notifyRun(task, run, true, this.notice, this.deps.broadcast);
  }

  private async runPayload(
    run: StoredRun, payload: ScheduleTaskPayload, taskName: string, number: number, timeoutMs: number,
    parent: AbortSignal, backendAccount?: string,
  ): Promise<ExecutionResult> {
    const controller = new AbortController();
    const signal = AbortSignal.any([parent, controller.signal]);
    const timer = setTimeout(() => controller.abort(new Error('定时任务执行超时')), timeoutMs);
    timer.unref();
    let abort: () => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      signal.throwIfAborted();
      if (payload.kind === 'agent') this.reports.set(run.id, undefined);
      const exec = async () => {
        if (payload.kind === 'script') {
          const script = run.remotePeer ? { ...payload, cwd: remoteScriptCwd(payload.cwd, this.deps.workspaces) } : payload;
          return executeScript(script, this.deps.vault, signal);
        }
        if (payload.kind === 'remind') return executeReminder(payload, this.notice);
        const agentRun: AgentRun = {
          id: run.id, taskName, number, backendAccount, signal,
          onSession: (sessionId, accountId) => {
            if (this.closed || signal.aborted || !this.db.run(run.id)) return;
            run.sessionId = sessionId;
            run.backendAccount = accountId;
            this.db.saveRun(run);
            this.changed();
          },
        };
        const { runAgent } = this.deps;
        return runAgent ? runAgent(payload, agentRun) : executeAgent(payload, agentRun, this.deps);
      };
      const result = await Promise.race([exec(), stopped]);
      const report = this.reports.get(run.id);
      return report ? { ...result, ...report, summary: report.summary ?? result.summary } : result;
    } catch (error) {
      return {
        status: parent.aborted ? 'cancelled' : signal.aborted ? 'timeout' : 'fail',
        summary: error instanceof Error ? error.message : '定时任务执行失败',
        sessionId: run.sessionId,
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.reports.delete(run.id);
    }
  }

  private finish(run: StoredRun, result: ExecutionResult, startedTask?: StoredTask, ctx?: JobCtx): void {
    const task = this.db.task(run.taskId);
    if (!task) return;
    const now = ctx?.now() ?? Date.now();
    const spec = startedTask?.spec ?? run.runSpec ?? task.spec;
    const judged = judgeResult(spec.judge, result, task.state.lastFingerprint);
    const { accountId, ...fields } = judged;
    const complete: StoredRun = { ...run, ...fields, sessionId: fields.sessionId ?? run.sessionId,
      backendAccount: accountId ?? run.backendAccount, endedAt: now, runSpec: undefined };
    if (complete.summary) complete.summary = complete.summary.slice(0, 500);
    const { state } = task;
    state.lastStatus = complete.status;
    const sameSpec = run.taskRevision === undefined || run.taskRevision === task.updatedAt;
    let stopped: string | undefined;
    if (sameSpec) {
      const failed = complete.status === 'fail' || complete.status === 'timeout';
      if (complete.status !== 'cancelled') state.consecutiveFailures = failed ? state.consecutiveFailures + 1 : 0;
      if (complete.fingerprint !== undefined) state.lastFingerprint = complete.fingerprint;
      if (task.spec.payload.kind === 'agent' && task.spec.payload.session === 'reuse' && complete.sessionId) {
        task.spec.payload.sessionId = complete.sessionId;
        state.backendAccount = complete.backendAccount;
      }
      const retry = failed && spec.backoff ? retryAt(now, state.consecutiveFailures) : null;
      stopped = this.stopBeforeRun(task, now);
      if (!stopped && spec.stop.onSuccess && (complete.status === 'ok' || complete.status === 'attention')) stopped = '任务成功后停止';
      if (!stopped && failed && state.consecutiveFailures >= (spec.stop.maxConsecutiveFailures ?? 5)) stopped = '连续失败达到上限，已自动暂停';
      if (!stopped && spec.trigger.type === 'once' && retry === null && complete.status !== 'cancelled') stopped = '单次任务已完成';
      if (task.spec.enabled) {
        if (stopped) {
          task.spec.enabled = false;
          state.stoppedReason = stopped;
        }
        const next = retry ?? (spec.trigger.type === 'once' ? (complete.status === 'cancelled' ? now : null) : state.nextAt ?? nextRegular(spec, now));
        state.nextAt = task.spec.enabled ? atMostUntil(spec, next) : null;
        ctx?.setNextAt(state.nextAt);
      }
    }
    this.db.transaction(() => {
      this.db.saveRun(complete);
      this.db.saveTask(task);
    });
    if (!task.spec.enabled) this.engine.unregister(userJob(task.id));
    else if (!ctx && sameSpec) this.register(task, task.state.nextAt);
    this.changed();
    notifyRun(task, complete, Boolean(stopped && state.stoppedReason === stopped), this.notice, this.deps.broadcast);
  }

  private remoteJob(id: string): string {
    return 'schedule.result:' + id;
  }

  private remoteTimeout(): ExecutionResult {
    return { status: 'fail', summary: '跨机执行超时：对端版本过旧或离线' };
  }

  private finishRemote(run: StoredRun, result: ExecutionResult): void {
    this.finish(run, result);
    this.engine.unregister(this.remoteJob(run.id));
  }

  private watchRemote(run: StoredRun): void {
    const at = run.deadline ?? Date.now();
    this.engine.register({
      id: this.remoteJob(run.id), owner: remoteOwner, title: '定时任务跨机等待', group: 'user', lane: 'memory',
      schedule: { kind: 'once', at },
      run: () => {
        const latest = this.db.run(run.id);
        if (latest?.status === 'pending_remote') this.finishRemote(latest, this.remoteTimeout());
      },
    });
  }

  private acceptRemote(peer: string, request: RemoteRequest): void {
    if (this.closed) return;
    const { runId, payload, taskName, number, deadline, timeoutMs, backendAccount } = request;
    const old = this.db.run(runId);
    if (old) {
      if (old.taskId === 'remote:' + peer.toLowerCase() && !activeStatus(old)) {
        this.remote?.result(peer, runId, { status: old.status, summary: old.summary, output: old.output,
          sessionId: old.sessionId, accountId: old.backendAccount, exitCode: old.exitCode });
      }
      return;
    }
    const now = Date.now();
    const run: StoredRun = { id: runId, taskId: 'remote:' + peer.toLowerCase(), startedAt: now,
      status: 'running', deadline, remotePeer: peer };
    this.db.saveRun(run);
    const id = 'schedule.exec:' + runId;
    this.engine.register({
      id, owner: remoteOwner, title: taskName, group: 'user', lane: lane(payload),
      schedule: { kind: 'once', at: now },
      run: async (ctx) => {
        const remaining = Math.min(timeoutMs, deadline - ctx.now());
        const result: ExecutionResult = remaining <= 0 ? { status: 'timeout', summary: '跨机任务已超过截止时间' } :
          await this.runPayload(run, payload, taskName, number, remaining, ctx.signal, backendAccount);
        if (!this.closed) this.completeIncoming(run, result);
        this.engine.unregister(id);
      },
    });
    this.changed();
  }

  private completeIncoming(run: StoredRun, result: ExecutionResult): void {
    const { accountId, ...fields } = result;
    const done: StoredRun = { ...run, ...fields, sessionId: fields.sessionId ?? run.sessionId,
      backendAccount: accountId ?? run.backendAccount, endedAt: Date.now() };
    if (done.output !== undefined) done.output = outputTail(done.output);
    if (done.summary !== undefined) done.summary = done.summary.slice(0, 500);
    this.db.saveRun(done);
    this.deliverRemoteResult(done);
    this.changed();
  }

  private deliverRemoteResult(run: StoredRun): void {
    if (!run.remotePeer || !this.remote) return;
    try {
      this.remote.result(run.remotePeer, run.id, { status: run.status, summary: run.summary, output: run.output,
        sessionId: run.sessionId, accountId: run.backendAccount, exitCode: run.exitCode });
      this.db.saveRun({ ...run, remotePeer: undefined });
    } catch (error) {
      console.warn('[schedule] 跨机结果尚未入发件箱', error);
    }
  }

  private changed(): void {
    if (this.closed || this.changeTimer) return;
    const send = () => {
      this.changeTimer = undefined;
      this.lastChange = Date.now();
      this.deps.broadcast({ t: 'schedule.changed' });
    };
    const wait = 1000 - (Date.now() - this.lastChange);
    if (wait <= 0) send();
    else {
      this.changeTimer = setTimeout(send, wait);
      this.changeTimer.unref();
    }
  }
}
