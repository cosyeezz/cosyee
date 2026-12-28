// B 侧（执行方）跨机协作执行器：接收信箱投递的 task.new / task.append / task.cancel，
// 通过 Manager 驱动本地 peer 会话执行，轮次开始/结束时回发 task.status / task.result，并在启动时扫描恢复残留轮次。
import { randomUUID } from 'node:crypto';
import {
  type CachePoint,
  type PeerOrigin,
  type SessionConfig,
  type SessionDetail,
} from '@cosyee/shared';
import type { PeerTurnEvent, PeerTurnListener, PeerTurnStartParams } from '../claude/manager.js';
import type { TurnEndInfo } from '../claude/runnerTypes.js';
import { ClaudeUsageAdapter } from '../delegate/usage/claudeUsage.js';
import { safePush } from '../delegate/usage/index.js';
import { isExistingDir, normalizeDir, pathKey } from '../paths.js';
import { TERMINAL_TURN_STATES, type CollabDb, type CollabTaskRow, type CollabTurnRow, type MailInRow } from './db.js';
import { taskPeerKey, type Mailbox } from './mailbox.js';

export interface PeerSessionManager {
  startPeerTurn(params: PeerTurnStartParams): Promise<void>;
  coordinator: Pick<import('../session/types.js').Coordinator, 'run'>;
  isSessionActiveOrPendingResume(sessionId: string): boolean;
  setPeerTurnListener(fn: PeerTurnListener | null): void;
}

export interface CollabExecutorOptions {
  db: CollabDb;
  mailbox: Mailbox;
  manager: PeerSessionManager;
  sessions: { detail(id: string, cwd: string, opts?: { full?: boolean }): Promise<SessionDetail> };
  collabWorkspace: () => string;
  defaultConfig: () => SessionConfig;
  /** 指定 cwd 时校验目录可用（不存在 / 不是目录返回 false）；失败按永久失败回执。不传 = 只校验非空 */
  checkCwd?: (cwd: string) => boolean;
  /** 新建非协作工作空间的执行方会话后回调（加入工作空间并刷新侧栏） */
  onSessionCreated?: (sessionId: string, cwd: string) => void;
  now?: () => number;
}

interface TurnTracker {
  usage: ClaudeUsageAdapter;
  points: Map<string, CachePoint>;
  resultUsage?: Record<string, unknown>;
  lastErrorText: string;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function turnKey(taskId: string, turn: number): string {
  return `${taskId}:${turn}`;
}

/** 本机委派本机时执行侧在 collab.db 中使用的派生 id 后缀（A 侧 out 行与 B 侧 in 行同库，task_id 主键会冲突） */
const LOCAL_ID_SUFFIX = '#local';

/** 线上 task_id → 执行侧库内 id（仅来源是本机时派生） */
function toInId(wireId: string, fromSelf: boolean): string {
  return fromSelf ? `${wireId}${LOCAL_ID_SUFFIX}` : wireId;
}

/** 执行侧库内 id → 线上 task_id（回发邮件用） */
function toWireId(inId: string): string {
  return inId.endsWith(LOCAL_ID_SUFFIX) ? inId.slice(0, -LOCAL_ID_SUFFIX.length) : inId;
}

function parseOrigin(raw: unknown, machine: string): PeerOrigin {
  const origin = isObj(raw) ? raw : {};
  return { machine, sessionId: asStr(origin.sessionId).trim(), title: asStr(origin.title).trim() };
}

function parseStoredOrigin(raw: string | null, fallbackMachine: string): PeerOrigin {
  if (!raw) return { machine: fallbackMachine, sessionId: '', title: '' };
  try {
    return parseOrigin(JSON.parse(raw), fallbackMachine);
  } catch {
    return { machine: fallbackMachine, sessionId: '', title: '' };
  }
}

/** payload 里显式给了 cwd 才算指定；空串 / 非字符串都按「未指定」处理 */
function specifiedCwd(raw: unknown): string | null {
  const s = asStr(raw).trim();
  return s || null;
}

/** 默认 cwd 校验：目录存在且是目录 */
function defaultCheckCwd(cwd: string): boolean {
  return isExistingDir(cwd);
}

function buildUsageSummary(tracker: TurnTracker | undefined): Record<string, unknown> | undefined {
  if (!tracker) return undefined;
  if (tracker.resultUsage) return tracker.resultUsage;
  if (tracker.points.size === 0) return undefined;
  let input = 0;
  let create = 0;
  let read = 0;
  let output = 0;
  for (const pt of tracker.points.values()) {
    input += pt.input;
    create += pt.create;
    read += pt.read;
    output += pt.output ?? 0;
  }
  return {
    input_tokens: input,
    cache_creation_input_tokens: create,
    cache_read_input_tokens: read,
    output_tokens: output,
  };
}

export class CollabExecutor {
  private readonly db: CollabDb;
  private readonly mailbox: Mailbox;
  private readonly manager: PeerSessionManager;
  private readonly sessions: { detail(id: string, cwd: string, opts?: { full?: boolean }): Promise<SessionDetail> };
  private readonly collabWorkspace: () => string;
  private readonly defaultConfig: () => SessionConfig;
  private readonly checkCwd: (cwd: string) => boolean;
  private readonly onSessionCreated?: (sessionId: string, cwd: string) => void;
  private readonly now: () => number;

  private readonly trackers = new Map<string, TurnTracker>();
  private readonly cancelRequested = new Set<string>();
  private readonly endChains = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(opts: CollabExecutorOptions) {
    this.db = opts.db;
    this.mailbox = opts.mailbox;
    this.manager = opts.manager;
    this.sessions = opts.sessions;
    this.collabWorkspace = opts.collabWorkspace;
    this.defaultConfig = opts.defaultConfig;
    this.checkCwd = opts.checkCwd ?? defaultCheckCwd;
    this.onSessionCreated = opts.onSessionCreated;
    this.now = opts.now ?? Date.now;

    this.mailbox.registerHandler('task.new', (mail, payload) => this.handleTaskNew(mail, payload));
    this.mailbox.registerHandler('task.append', (mail, payload) => this.handleTaskAppend(mail, payload));
    this.mailbox.registerHandler('task.cancel', (mail) => this.handleTaskCancel(mail));
    this.manager.setPeerTurnListener((sessionId, ev) => this.onPeerTurn(sessionId, ev));
  }

  stop(): void {
    this.stopped = true;
    this.manager.setPeerTurnListener(null);
    this.trackers.clear();
    this.cancelRequested.clear();
  }

  /** 等待所有正在收尾的轮次结束（测试用） */
  async drain(): Promise<void> {
    await Promise.all([...this.endChains.values()]);
  }

  /**
   * B 启动扫描：
   * - running 的轮：会话在 inflight 续跑中或正在运行 → 等它结束；否则取最后回复补发（无回复标 error）。
   * - queued 的轮：主动触发 deliverPeerQueue 补投持久化队列。
   */
  async scanOnStartup(): Promise<void> {
    if (this.stopped || this.db.isClosed) return;
    const activeTurns = this.db.listTurnsByRoleAndStates('in', ['running', 'queued']);
    const queuedSessions = new Set<string>();

    for (const row of activeTurns) {
      if (this.stopped || this.db.isClosed) return;
      if (row.state === 'running') {
        const sid = row.session_id;
        if (!sid) {
          this.finishTurn(row.task_id, row.turn, row.peer, null, 'error', '执行中断，缺少会话 id');
          continue;
        }
        if (this.manager.isSessionActiveOrPendingResume(sid)) {
          // 正在续跑或运行中，确保有 tracker 等待 onPeerTurn(end)
          this.ensureTracker(sid);
          continue;
        }
        // 会话已空闲：尝试从会话记录取最后一条回复补发结果
        const reply = await this.readLastReply(sid, this.cwdOfTask(row.task_id));
        if (this.stopped || this.db.isClosed) return;
        if (reply) {
          this.finishTurn(row.task_id, row.turn, row.peer, sid, 'done', reply);
        } else {
          this.finishTurn(row.task_id, row.turn, row.peer, sid, 'error', '服务重启后会话已空闲，未获取到回复');
        }
      } else if (row.state === 'queued' && row.session_id) {
        queuedSessions.add(row.session_id);
      }
    }

    for (const sid of queuedSessions) {
      if (this.stopped || this.db.isClosed) return;
      if (!this.manager.isSessionActiveOrPendingResume(sid)) {
        try {
          await this.manager.coordinator.run({ type: 'resume', sessionId: sid }, { by: 'system', reason: 'recovery' });
        } catch { /* ignore */ }
      }
    }
  }

  private inIdOf(mail: MailInRow): string {
    return toInId(mail.task_id, this.mailbox.isSelfPeer(mail.peer));
  }

  private replyIfCancelled(mail: MailInRow, taskId: string, payload: Record<string, unknown>): boolean {
    const peer = taskPeerKey(mail.peer);
    const cancellation = this.db.earlyCancel(peer, taskId, mail.turn);
    if (!cancellation) return false;
    if (cancellation === 'replied') return true;
    // 用终态轮次接替提前取消，和回执一起提交；首轮取消不分配会话。
    this.mailbox.enqueue(mail.peer, 'task.result', mail.task_id, mail.turn, { status: 'cancelled', text: '' }, () => {
      const task = this.db.getTask(taskId);
      if (task && (task.role !== 'in' || !this.mailbox.matchesTaskPeer(mail, task.peer))) throw new Error('任务来源不符');
      if (this.db.earlyCancel(peer, taskId, mail.turn) !== 'pending' || this.db.getTurn(taskId, mail.turn)) throw new Error('轮次已登记');
      if (!task && mail.type === 'task.append') {
        // 追加先于首轮时不能抢占任务编号，仍以来源隔离去重。
        this.db.markEarlyCancelReplied(peer, taskId, mail.turn);
        return;
      }
      const now = this.now();
      if (!task) {
        this.db.insertTask({
          task_id: taskId, role: 'in', peer, session_id: null, state: 'cancelled',
          origin: JSON.stringify(parseOrigin(payload.origin, mail.peer)), cwd: specifiedCwd(payload.cwd),
          created_at: now, updated_at: now,
        });
        this.db.bindEarlyCancels(peer, taskId, now);
      }
      this.db.insertTurnIfAbsent({ task_id: taskId, turn: mail.turn, state: 'cancelled', updated_at: now });
      this.db.clearEarlyCancel(peer, taskId, mail.turn);
    });
    return true;
  }

  private async handleTaskNew(mail: MailInRow, payload: Record<string, unknown>): Promise<void | 'retry'> {
    const taskId = this.inIdOf(mail);
    const task = this.db.getTask(taskId);
    if (task && (task.role !== 'in' || !this.mailbox.matchesTaskPeer(mail, task.peer))) return;
    const prompt = asStr(payload.prompt);
    if (!prompt.trim()) return;
    if (this.replyIfCancelled(mail, taskId, payload)) return;
    if (task) return this.resumeQueued(mail, task, prompt, true);

    const origin = parseOrigin(payload.origin, mail.peer);
    const sessionId = randomUUID();
    const msgId = randomUUID();
    const requested = specifiedCwd(payload.cwd);
    if (requested && !this.checkCwd(requested)) {
      // 指定了目录却不可用：按本轮永久失败回执，不悄悄换成协作工作空间
      this.rejectCwd(mail, `工作目录不可用：${requested}`);
      return;
    }
    const cwd = requested ?? this.collabWorkspace();
    const config = this.defaultConfig();
    const text = prompt;
    const now = this.now();

    // 先写库再发送
    const inserted = this.db.transaction(() => {
      const peer = taskPeerKey(mail.peer);
      if (this.db.earlyCancel(peer, taskId, mail.turn)) return 'retry';
      const ok = this.db.insertTask({
        task_id: taskId,
        role: 'in',
        peer,
        session_id: sessionId,
        origin: JSON.stringify(origin),
        cwd,
        state: 'queued',
        created_at: now,
        updated_at: now,
      });
      if (!ok) return false;
      this.db.bindEarlyCancels(peer, taskId, now);
      this.db.upsertTurn({
        task_id: taskId,
        turn: mail.turn,
        msg_id: msgId,
        state: 'queued',
        updated_at: now,
      });
      return true;
    });
    if (inserted === 'retry') return 'retry';
    if (!inserted) return;

    return this.acceptTurn(mail, taskId, mail.peer, { sessionId, cwd, config, text, msgId, peer: origin, isNew: true });
  }

  private rejectCwd(mail: MailInRow, text: string): void {
    // 目录不合法时没有终态轮次去重，必须把来信确认和错误回执一起提交。
    const at = this.now();
    this.mailbox.enqueue(mail.peer, 'task.result', mail.task_id, mail.turn, { status: 'error', text },
      () => this.db.markMailInProcessed(mail.id, at));
    mail.processed_at = at;
  }

  private appendCwd(mail: MailInRow, task: CollabTaskRow, raw: unknown, replay: boolean): string | null {
    // 来信指定的目录优先；仅默认协作工作空间交给启动阶段检查。
    const requested = specifiedCwd(raw) ?? (task.cwd && task.cwd !== this.collabWorkspace() ? task.cwd : null);
    if (!requested) return this.collabWorkspace();
    if (this.checkCwd(requested)) return requested;
    const text = `工作目录不可用：${requested}`;
    if (replay) this.finishTurn(task.task_id, mail.turn, task.peer, task.session_id, 'error', text);
    else this.rejectCwd(mail, text);
    return null;
  }

  private async handleTaskAppend(mail: MailInRow, payload: Record<string, unknown>): Promise<void | 'retry'> {
    const taskId = this.inIdOf(mail);
    const task = this.db.getTask(taskId);
    if (task && (task.role !== 'in' || !this.mailbox.matchesTaskPeer(mail, task.peer))) return;
    const rawText = asStr(payload.text) || asStr(payload.prompt);
    if (!rawText.trim()) return;
    if (this.replyIfCancelled(mail, taskId, payload) || !task) return;
    if (!task.session_id && !this.db.startsAfterEarlyCancel(taskId, mail.turn)) return;
    const turn = this.db.getTurn(taskId, mail.turn);
    if (turn) return this.resumeQueued(mail, task, rawText, this.db.startsAfterEarlyCancel(taskId, mail.turn), turn, payload.cwd);
    const cwd = this.appendCwd(mail, task, payload.cwd, false);
    if (cwd === null) return;

    const storedOrigin = parseStoredOrigin(task.origin, mail.peer);
    const nextOrigin: PeerOrigin = isObj(payload.origin)
      ? {
          machine: mail.peer,
          sessionId: asStr(payload.origin.sessionId).trim() || storedOrigin.sessionId,
          title: asStr(payload.origin.title).trim() || storedOrigin.title,
        }
      : storedOrigin;

    const sessionId = task.session_id ?? randomUUID();
    const msgId = randomUUID();
    const config = this.defaultConfig();
    const text = rawText;
    const now = this.now();

    const inserted = this.db.transaction(() => {
      if (this.db.earlyCancel(taskPeerKey(mail.peer), taskId, mail.turn)) return 'retry';
      const ok = this.db.insertTurnIfAbsent({
        task_id: taskId,
        turn: mail.turn,
        msg_id: msgId,
        state: 'queued',
        updated_at: now,
      });
      if (!ok) return false;
      if (!task.session_id) {
        this.db.updateTaskSession(taskId, sessionId, now);
        this.db.updateTaskCwd(taskId, cwd, now);
        this.db.updateTaskState(taskId, 'queued', now);
      }
      this.db.updateTaskOrigin(taskId, JSON.stringify(nextOrigin), now);
      return true;
    });
    if (inserted === 'retry') return 'retry';
    if (!inserted) return;

    return this.acceptTurn(mail, taskId, task.peer, { sessionId, cwd, config, text, msgId, peer: nextOrigin, isNew: !task.session_id });
  }

  private async resumeQueued(mail: MailInRow, task: CollabTaskRow, text: string, isNew: boolean,
    turn = this.db.getTurn(task.task_id, mail.turn), appendDir?: unknown): Promise<void | 'retry'> {
    if (task.role !== 'in' || !task.session_id || turn?.state !== 'queued' || !turn.msg_id) return;
    // 以原消息号写排队回执；回执已入发件箱说明受理和工作空间登记都已完成。
    if (this.db.getMailOut(turn.msg_id)) return;
    const cwd = isNew ? task.cwd || this.collabWorkspace() : this.appendCwd(mail, task, appendDir, true);
    if (cwd === null) return;
    return this.acceptTurn(mail, task.task_id, task.peer, {
      sessionId: task.session_id, msgId: turn.msg_id, cwd,
      config: this.defaultConfig(), peer: parseStoredOrigin(task.origin, mail.peer), text, isNew,
    });
  }

  private async acceptTurn(mail: MailInRow, taskId: string, peer: string, params: PeerTurnStartParams): Promise<void | 'retry'> {
    const { sessionId, msgId, cwd, isNew } = params;
    try {
      await this.manager.startPeerTurn(params);
    } catch (e) {
      if (this.stopped || this.db.isClosed) return 'retry';
      if (isObj(e) && asStr(e.code).startsWith('ERR_SQLITE')) throw e;
      if (this.db.getTurn(taskId, mail.turn)?.state === 'queued') {
        this.finishTurn(taskId, mail.turn, peer, sessionId, 'error', `${isNew ? '启动执行' : '追加任务'}失败: ${errMsg(e)}`);
      }
      return;
    }
    if (this.stopped || this.db.isClosed) return 'retry';
    const cur = this.db.getTurn(taskId, mail.turn);
    if (!cur || TERMINAL_TURN_STATES.has(cur.state)) return;
    if (isNew && pathKey(normalizeDir(cwd)) !== pathKey(normalizeDir(this.collabWorkspace()))) {
      try {
        this.onSessionCreated?.(sessionId, cwd);
      } catch { /* 通知失败不影响执行 */ }
    }
    if (cur.state === 'queued') {
      this.mailbox.enqueue(peer, 'task.status', mail.task_id, mail.turn, { state: 'queued', sessionId, msgId }, undefined, msgId);
    }
  }

  private async handleTaskCancel(mail: MailInRow): Promise<void> {
    const taskId = this.inIdOf(mail);
    const active = this.db.transaction(() => {
      const task = this.db.getTask(taskId);
      if (task && (task.role !== 'in' || !this.mailbox.matchesTaskPeer(mail, task.peer))) return;
      const turn = this.db.getTurn(taskId, mail.turn);
      if (!task || !turn) {
        this.db.recordEarlyCancel(taskPeerKey(mail.peer), taskId, mail.turn, mail.received_at);
        return;
      }
      if (!TERMINAL_TURN_STATES.has(turn.state)) return { task, turn };
    });
    if (!active) return;
    const { task, turn } = active;

    const key = turnKey(taskId, mail.turn);
    this.cancelRequested.add(key);

    if (!task.session_id) {
      this.finishTurn(taskId, mail.turn, task.peer, null, 'cancelled', '');
      return;
    }

    const result = await this.manager.coordinator.run({ type: 'stop', sessionId: task.session_id, messageId: turn.msg_id ?? '' },
      { by: 'peer', machine: task.peer });
    if (result.status === 'failed') throw new Error(result.error);
    const outcome = result.status === 'done' ? result.stopped : undefined;

    if (this.stopped || this.db.isClosed) return;
    const fresh = this.db.getTurn(taskId, mail.turn);
    if (!fresh || TERMINAL_TURN_STATES.has(fresh.state)) return;

    if (outcome === 'unqueued') {
      this.finishTurn(taskId, mail.turn, task.peer, task.session_id, 'cancelled', '');
    } else if (outcome !== 'interrupted' && !this.manager.isSessionActiveOrPendingResume(task.session_id)) {
      this.finishTurn(taskId, mail.turn, task.peer, task.session_id, 'cancelled', '');
    }
    // outcome === 'interrupted'：等待 onPeerTurn(end) 产出 cancelled 结果
  }

  private onPeerTurn(sessionId: string, ev: PeerTurnEvent): void {
    if (this.stopped || this.db.isClosed) return;
    if (ev.kind === 'start') {
      this.handlePeerTurnStart(sessionId, ev.msgId);
    } else if (ev.kind === 'event') {
      this.handlePeerEvent(sessionId, ev.event);
    } else if (ev.kind === 'end') {
      const prev = this.endChains.get(sessionId) ?? Promise.resolve();
      const next = prev
        .then(() => this.handlePeerTurnEnd(sessionId, ev.info))
        .catch(() => {})
        .finally(() => {
          if (this.endChains.get(sessionId) === next) {
            this.endChains.delete(sessionId);
          }
        });
      this.endChains.set(sessionId, next);
    }
  }

  private ensureTracker(sessionId: string): TurnTracker {
    let t = this.trackers.get(sessionId);
    if (!t) {
      t = { usage: new ClaudeUsageAdapter(), points: new Map(), lastErrorText: '' };
      this.trackers.set(sessionId, t);
    }
    return t;
  }

  private handlePeerTurnStart(sessionId: string, msgId: string): void {
    const task = this.db.getTaskBySession('in', sessionId);
    if (!task) return;
    const turns = this.db.listTurns(task.task_id);
    const matched = turns.find((t) => t.msg_id === msgId);
    if (matched) {
      if (TERMINAL_TURN_STATES.has(matched.state)) return;
      // 重置本轮用量追踪器
      this.trackers.set(sessionId, { usage: new ClaudeUsageAdapter(), points: new Map(), lastErrorText: '' });
      if (matched.state !== 'running') {
        const now = this.now();
        this.db.transaction(() => {
          this.db.updateTurnState(task.task_id, matched.turn, 'running', now);
          this.db.updateTaskState(task.task_id, 'running', now);
        });
        this.mailbox.enqueue(task.peer, 'task.status', toWireId(task.task_id), matched.turn, {
          state: 'running',
          sessionId,
          msgId: matched.msg_id ?? msgId,
        });
      }
      return;
    }
    // 未匹配到 msgId（如 B 重启后 recoverInterrupted 发出的续接消息）：归属给当前 running 的轮
    const running = turns.find((t) => t.state === 'running');
    if (running) {
      this.ensureTracker(sessionId);
    }
  }

  private handlePeerEvent(sessionId: string, raw: unknown): void {
    if (!isObj(raw)) return;
    // 忽略子代理内部事件
    if (typeof raw.parent_tool_use_id === 'string' && raw.parent_tool_use_id) return;
    const tracker = this.trackers.get(sessionId);
    if (!tracker) return;

    for (const pt of safePush(tracker.usage, raw)) {
      tracker.points.set(pt.id, pt);
    }

    if (raw.type === 'result') {
      if (isObj(raw.usage)) {
        tracker.resultUsage = raw.usage;
      }
      if (raw.is_error === true) {
        if (typeof raw.result === 'string' && raw.result.trim()) {
          tracker.lastErrorText = raw.result.trim();
        } else if (Array.isArray(raw.errors)) {
          const errs = raw.errors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
          if (errs.length > 0) tracker.lastErrorText = errs.join('\n');
        }
      }
    }
  }

  private async handlePeerTurnEnd(sessionId: string, info?: TurnEndInfo): Promise<void> {
    if (this.stopped || this.db.isClosed) return;
    const task = this.db.getTaskBySession('in', sessionId);
    if (!task) return;

    const targetTurn = this.pickTurnForEnd(task, info);
    if (!targetTurn) return;

    const tracker = this.trackers.get(sessionId);
    this.trackers.delete(sessionId);

    const key = turnKey(task.task_id, targetTurn.turn);
    const cancelled = Boolean(info?.interrupted) || this.cancelRequested.has(key);
    const status: 'done' | 'error' | 'cancelled' = cancelled
      ? 'cancelled'
      : info?.ok === false
        ? 'error'
        : 'done';

    const reply = await this.readLastReply(sessionId, task.cwd);
    if (this.stopped || this.db.isClosed) return;

    let text = reply ?? '';
    if (status === 'error' && !text) {
      text = tracker?.lastErrorText || '远端执行出错';
    }
    const usage = buildUsageSummary(tracker);
    this.finishTurn(task.task_id, targetTurn.turn, task.peer, sessionId, status, text, usage);
  }

  private pickTurnForEnd(task: CollabTaskRow, info?: TurnEndInfo): CollabTurnRow | null {
    const turns = this.db.listTurns(task.task_id);
    // 会话内同时最多一轮 running，优先归给当前 running 的轮（含重启续跑）
    const running = turns.find((t) => t.state === 'running');
    if (running) return running;
    // 启动即失败未触发 cosyee_user 时，归给最早的 queued 轮
    if (info?.ok === false || info?.interrupted) {
      return turns.find((t) => t.state === 'queued') ?? null;
    }
    return null;
  }

  private async readLastReply(sessionId: string, cwd: string | null | undefined): Promise<string | null> {
    try {
      const detail = await this.sessions.detail(sessionId, cwd ?? this.collabWorkspace(), { full: true });
      if (typeof detail.lastReplyFull === 'string') return detail.lastReplyFull;
      if (typeof detail.lastReply === 'string') return detail.lastReply;
      return null;
    } catch {
      return null;
    }
  }

  /** 任务的执行目录（旧记录为 null = 协作工作空间） */
  private cwdOfTask(taskId: string): string | null {
    return this.db.getTask(taskId)?.cwd ?? null;
  }

  private finishTurn(
    taskId: string,
    turn: number,
    peer: string,
    sessionId: string | null,
    status: 'done' | 'error' | 'cancelled',
    text: string,
    usage?: Record<string, unknown>,
  ): void {
    const key = turnKey(taskId, turn);
    this.cancelRequested.delete(key);

    const cur = this.db.getTurn(taskId, turn);
    if (!cur || TERMINAL_TURN_STATES.has(cur.state)) return;

    const now = this.now();
    const payload: Record<string, unknown> = {
      status,
      text,
      ...(usage ? { usage } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    this.mailbox.enqueue(peer, 'task.result', toWireId(taskId), turn, payload, () => {
      this.db.updateTurnState(taskId, turn, status, now);
      this.db.updateTaskState(taskId, status, now);
    });
  }
}
