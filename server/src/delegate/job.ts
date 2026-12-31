import type { CachePoint, DelegateJobInfo } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';
import { placeholderAgent } from './agentResolution.js';
import type { DelegateAgent } from './agents.js';
import { MAX_JOBS, RESTART_ERROR, splitSum, STEER_PREFIX, TASK_RE, type RunStats, type UsagePoint } from './format.js';
import { isActiveState, isPendingInput, pendingFollowUps, type DelegateCtx, type Gen, type Job, type Outcome, type QItem } from './jobTypes.js';
import type { PersistedJob } from './record.js';

export function newGen(jobId = '', backendId = '', prompt = ''): Gen {
  let resolve!: (o: Outcome) => void;
  const done = new Promise<Outcome>((r) => (resolve = r));
  return {
    done,
    resolve,
    jobId,
    jobRecorded: false,
    retries: 0,
    backendId,
    hadCancelledOrBackgrounded: false,
    activeRunner: null,
    activeBackendSessionId: '',
    activeAccountId: '',
    activePid: null,
    prompt,
    longRunReported: new Set(),
  };
}

function initialJob(
  toolUseId: string, description: string, conversationId: string, agent: DelegateAgent,
  startedAt: number, runningSince: number,
): Job {
  return {
    toolUseId,
    conversationId,
    description,
    agent,
    skills: [],
    restored: false,
    background: true,
    state: 'done',
    startedAt,
    tail: '',
    responses: [],
    lastResponse: '',
    lastStop: '',
    toolCalls: 0,
    totalTokens: undefined,
    usagePoints: new Map(),
    usageSum: null,
    lastContextTokens: undefined,
    warned: new Set(),
    runningSince,
    warnTimer: null,
    longJobTimer: null,
    silentTimer: null,
    filesChanged: new Set(),
    inProgressTools: new Set(),
    toolKinds: new Map(),
    pendingSteer: false,
    steerTimer: null,
    queue: [],
    progress: null,
    ctx: null,
    turnText: '',
    cur: null,
    steered: new WeakSet(),
    gen: newGen(),
    loopP: Promise.resolve(),
    maxTimer: null,
    tailTimer: null,
    lastTailEmit: 0,
    slotAbort: null,
    retryAbort: null,
    aliasToolUseIds: [],
    originalPrompt: '',
    cwd: '',
    cwdExplicit: false,
    persistedRoute: null,
    skillNames: [],
    fromRestart: false,
    queuedForSlot: false,
    queuedNote: null,
    drainPendingCancel: false,
    drainCancelScheduled: false,
    drainAborted: new WeakSet(),
    compactDisabled: false,
    compactAwaitDrop: false,
    pendingCompact: false,
    compactTimer: null,
    compactAborted: new WeakSet(),
    compacting: false,
    compactRunning: false,
  };
}

export class JobTable {
  private readonly jobs: Job[] = [];

  constructor(private readonly upsertEvictedIndex: (job: Job) => void) {}

  get all(): readonly Job[] {
    return this.jobs;
  }

  find(conversationId: string): Job | undefined {
    return this.jobs.find((j) => j.conversationId === conversationId);
  }

  runningByToolUse(toolUseId: string, taskId: string): Job | undefined {
    if (!toolUseId || typeof taskId !== 'string' || !TASK_RE.test(taskId)) return;
    return this.jobs.find(j => j.taskId === taskId && isActiveState(j.state) &&
      (j.toolUseId === toolUseId || j.aliasToolUseIds.includes(toolUseId)));
  }

  addAlias(job: Job, toolUseId: string): void {
    if (!toolUseId || toolUseId === job.toolUseId || job.aliasToolUseIds.includes(toolUseId)) return;
    job.aliasToolUseIds.push(toolUseId);
    if (job.aliasToolUseIds.length > 20) job.aliasToolUseIds.shift();
  }

  list(): DelegateJobInfo[] {
    return this.jobs.map((j) => ({
      ...(j.state === 'stopped' && j.gen.stopEvidence && { stopEvidence: j.gen.stopEvidence }),
      toolUseId: j.toolUseId,
      ...(j.taskId && { taskId: j.taskId }),
      conversationId: j.conversationId,
      description: j.description,
      background: j.background,
      state: j.state,
      startedAt: j.startedAt,
      ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
      pending: j.queue.length,
      tail: j.tail,
      ...(j.error ? { error: j.error } : {}),
    }));
  }

  restore(pj: PersistedJob, wasActive: boolean, canTryResume: boolean, endedAt: number | undefined): Job {
    const job = initialJob(pj.toolUseId, pj.description, pj.conversationId, placeholderAgent(pj.agent), pj.startedAt, pj.startedAt);
    job.restored = true;
    job.taskId = pj.taskId;
    job.state = canTryResume ? 'resuming' : wasActive ? 'error' : pj.state;
    if (endedAt !== undefined) job.endedAt = endedAt;
    if (wasActive && !canTryResume) job.error = RESTART_ERROR;
    else if (pj.error) job.error = pj.error;
    job.toolCalls = pj.toolCalls ?? 0;
    job.gen.requestedAccountId = pj.requestedAccountId;
    job.originalPrompt = pj.prompt ?? '';
    if (pj.latestAppend) job.latestAppend = pj.latestAppend;
    job.cwd = pj.cwd ?? '';
    job.cwdExplicit = pj.cwdExplicit === true;
    job.persistedRoute = pj.route ?? null;
    job.skillNames = pj.skills ?? [];
    if (wasActive && pj.followUps) job.queue = pj.followUps.slice();
    if (wasActive && pj.pendingInitial && pj.prompt) {
      job.queue.unshift({ text: pj.prompt, steer: false, initial: true, ...pj.pendingInitial });
    }
    job.fromRestart = canTryResume;
    if (pj.compactNote) job.compactNote = pj.compactNote;
    this.jobs.push(job);
    return job;
  }

  create(
    ctx: DelegateCtx, toolUseId: string, description: string, conversationId: string, agent: DelegateAgent,
    now: () => number, mkProgress: (id: string, model: string) => Job['progress'],
  ): Job {
    const job = initialJob(toolUseId, description, conversationId, agent, now(), now());
    job.progress = mkProgress(toolUseId, '');
    job.ctx = ctx;
    job.cwd = ctx.cwd;
    this.jobs.push(job);
    // 超过上限就淘汰最早结束的
    while (this.jobs.length > MAX_JOBS) {
      let idx = -1;
      for (let i = 0; i < this.jobs.length; i++) {
        const j = this.jobs[i]!;
        if (j !== job && !isActiveState(j.state) && j.state !== 'paused' && (idx < 0 || (j.endedAt ?? 0) < (this.jobs[idx]!.endedAt ?? 0))) idx = i;
      }
      if (idx < 0) break;
      // 登记抛错时照样移除，否则每次新建都会让任务表继续变长
      try {
        this.upsertEvictedIndex(this.jobs[idx]!);
      } finally {
        this.jobs.splice(idx, 1);
      }
    }
    return job;
  }
}

export function resetRun(job: Job, gen: Gen, ctx: DelegateCtx, now: () => number, o: {
  background: boolean;
  fromRestart?: boolean;
  originalPrompt?: string;
  initialState?: 'running' | 'resuming';
  userVisible?: boolean;
}): void {
  const prompt = gen.prompt;
  job.gen = gen;
  job.state = o.initialState ?? 'running';
  job.fromRestart = o.fromRestart === true;
  job.ctx = ctx;
  // 新任务显式指定的目录已写进 job.cwd；没指定（或还没设）才用主会话目录
  if (!job.cwd || !job.cwdExplicit) job.cwd = ctx.cwd;
  // 同一子会话可以有多次工作；没有原生会话时不能重跑上一任务的指令。
  if (!job.fromRestart) {
    job.originalPrompt = prompt;
    job.toolCalls = 0;
    job.aliasToolUseIds.length = 0;
    delete job.latestAppend;
  } else if (o.originalPrompt !== undefined) job.originalPrompt = o.originalPrompt;
  job.startedAt = now();
  delete job.endedAt;
  delete job.error;
  job.tail = '';
  job.turnText = '';
  job.responses = [];
  job.lastResponse = '';
  job.lastStop = '';
  job.totalTokens = undefined;
  job.usagePoints = new Map();
  job.usageSum = null;
  job.lastContextTokens = undefined;
  job.warned = new Set();
  job.runningSince = job.startedAt;
  delete job.fallbackNote;
  job.filesChanged.clear();
  job.inProgressTools.clear();
  job.toolKinds.clear();
  job.pendingSteer = false;
  job.pendingCompact = false;
  job.compacting = false;
  job.compactRunning = false;
  job.queuedForSlot = false;
  job.drainPendingCancel = false;
  job.drainCancelScheduled = false;
  // 等待恢复上下文时仍可追加，不能用先前的落盘快照覆盖。
  job.queue = job.fromRestart ? job.queue.filter(isPendingInput) : [];
  // 已备好邮件号的跨机续发直接沿用原批次，不能先接回旧轮，或把旧轮结果记两遍。
  if (!job.queue[0]?.initial && !job.queue[0]?.mailId) {
    const remoteStart = gen.backendId === 'remote' && !gen.attach;
    job.queue.unshift({ text: prompt, steer: false, initial: true,
      ...(o.userVisible || remoteStart ? { visible: o.userVisible === true } : {}) });
  }
  clearTimers(job);
}

export function clearRun(job: Job): void {
  job.queue = job.state === 'paused' ? job.queue.filter(isPendingInput) : [];
  delete job.gen.sending;
  job.inProgressTools.clear();
  job.pendingSteer = false;
  job.pendingCompact = false;
  job.compacting = false;
  job.compactRunning = false;
  job.drainPendingCancel = false;
  job.drainCancelScheduled = false;
  clearTimers(job);
}

function clearTimers(job: Job): void {
  if (job.watchdogObservation) {
    scheduler.unobserve(job.watchdogObservation);
    job.watchdogObservation = undefined;
  }
  if (job.maxTimer) clearTimeout(job.maxTimer);
  if (job.tailTimer) clearTimeout(job.tailTimer);
  if (job.steerTimer) clearTimeout(job.steerTimer);
  if (job.compactTimer) clearTimeout(job.compactTimer);
  if (job.warnTimer) clearTimeout(job.warnTimer);
  if (job.longJobTimer) clearTimeout(job.longJobTimer);
  if (job.silentTimer) clearTimeout(job.silentTimer);
  job.warnTimer = null;
  job.longJobTimer = null;
  job.silentTimer = null;
  job.maxTimer = null;
  job.tailTimer = null;
  job.steerTimer = null;
  job.compactTimer = null;
}

export function statsOf(job: Job, endedAt: number, silent = false): RunStats {
  const dropped = !silent && job.state !== 'paused' ? pendingFollowUps(job) : [];
  let outputPending = false;
  if (job.usageSum && job.usageSum.output === 0) {
    for (const p of job.usagePoints.values()) {
      if (p.estimated) {
        outputPending = true;
        break;
      }
    }
  }
  return {
    ...(job.taskId && { taskId: job.taskId }),
    toolUses: job.toolCalls,
    durationMs: Math.max(0, endedAt - job.startedAt),
    ...(job.usageSum
      ? { ...job.usageSum, totalTokens: splitSum(job.usageSum), ...(outputPending ? { outputPending: true } : {}) }
      : job.totalTokens !== undefined
        ? { totalTokens: job.totalTokens }
        : {}),
    ...(job.fallbackNote ? { fallback: job.fallbackNote } : {}),
    ...(dropped.length ? { dropped: dropped.map(q => q.text) } : {}),
  };
}

/** 累计一个用量点：同 id 以后到的为准（输出只增不减，同 pushCachePoint）；全 0 的新点（如只报 credits 的后端）不算有数据 */
export function addUsage(job: Job, p: CachePoint): void {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const old = job.usagePoints.get(p.id);
  const next: UsagePoint = {
    input: n(p.input),
    cacheRead: n(p.read),
    cacheWrite: n(p.create),
    output: Math.max(old?.output ?? 0, n(p.output)),
    estimated: p.estimated === true,
  };
  if (!old && splitSum(next) === 0) return;
  job.usagePoints.set(p.id, next);
  const sum = (job.usageSum ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  for (const k of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) sum[k] += next[k] - (old?.[k] ?? 0);
}

export function fullPartial(job: Job): string {
  const parts = [...job.responses];
  if (job.turnText) parts.push(job.turnText);
  return parts.join('\n\n---\n\n');
}

/** 出错 / 中断收尾时收集已有输出（已完成回答摘要 + 最近 tail），避免结果正文为空 */
export function collectPartialOutput(job: Job, extraResponse = ''): string {
  const full = fullPartial(job).trim();
  const tail = job.tail && job.tail !== job.queuedNote ? job.tail.trim() : '';
  const lastResp = job.lastResponse.trim();
  const extra = extraResponse.trim();
  const sections: string[] = [];
  if (full) {
    sections.push(full);
  } else {
    if (lastResp) sections.push(lastResp);
    if (extra && !sections.some((s) => s.includes(extra))) sections.push(extra);
  }
  if (tail && !sections.some((s) => s.includes(tail))) {
    sections.push(tail);
  }
  return sections.join('\n\n');
}

/** 取下一条要发的 prompt：相邻的 steer 追加合并成一条并加前缀 */
export function nextItem(job: Job): { text: string; compact?: 'handoff' | 'resume'; parts: QItem[] } | null {
  const first = job.queue.shift();
  if (!first) return null;
  if (!first.steer) return { text: first.text, parts: [first], ...(first.compact ? { compact: first.compact } : {}) };
  const items = [first];
  while (job.queue[0]?.steer && job.queue[0].mailId === first.mailId) items.push(job.queue.shift()!);
  return { text: STEER_PREFIX + items.map((i) => i.text).join('\n\n'), parts: items };
}

export function appendFallbackNote(job: Job, note: string): void {
  job.fallbackNote = job.fallbackNote ? `${job.fallbackNote}；${note}` : note;
}
