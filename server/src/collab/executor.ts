// B 侧（执行方）跨机协作执行器：接收信箱投递的 task.new / task.append / task.cancel，
// 通过 Manager 驱动本地 peer 会话执行，轮次开始/结束时回发 task.status / task.result，并在启动时扫描恢复残留轮次。
import { randomUUID } from 'node:crypto';
import { isSafeId } from '../engine/shared/pathIds.js';
import {
  type CachePoint,
  type PeerOrigin,
  type SessionConfig,
  type SessionDetail,
} from '@cosyee/shared';
import type { PeerTurnEvent, PeerTurnListener, PeerTurnStartParams } from '../claude/manager.js';
import { ownsPeerMessage, type SessionMailbox } from '../session/mailbox.js';
import type { TurnEndInfo } from '../claude/runnerTypes.js';
import { ClaudeUsageAdapter } from '../delegate/usage/claudeUsage.js';
import { safePush } from '../delegate/usage/index.js';
import { isExistingDir, normalizeDir, pathKey } from '../paths.js';
import { TERMINAL_TURN_STATES, type CollabDb, type CollabTaskRow, type ActiveTurnWithTask, type MailInRow } from './db.js';
import { taskPeerKey, type Mailbox } from './mailbox.js';

export interface PeerSessionManager {
  entries: { peer(params: PeerTurnStartParams): Promise<void> };
  coordinator: Pick<import('../session/types.js').Coordinator, 'run'>;
  readonly peerStopping?: boolean;
  isSessionActiveOrPendingResume(sessionId: string): boolean;
  setPeerTurnListener(fn: PeerTurnListener | null): void;
  whenPeerMailboxReady?(fn: (box: SessionMailbox) => void): void;
}

export interface CollabExecutorOptions {
  db: CollabDb;
  mailbox: Mailbox;
  manager: PeerSessionManager;
  sessions: { detail(id: string, cwd: string, opts?: { full?: boolean; replyTo?: string; continuations?: string[] }): Promise<SessionDetail> };
  collabWorkspace: () => string;
  defaultConfig: () => SessionConfig;
  /** 指定 cwd 时校验目录可用（不存在 / 不是目录返回 false）；失败按永久失败回执。不传 = 只校验非空 */
  checkCwd?: (cwd: string) => boolean;
  /** 新建非协作工作空间的执行方会话后回调（加入工作空间并刷新侧栏） */
  onSessionCreated?: (sessionId: string, cwd: string) => void;
  now?: () => number;
}

interface TurnTracker {
  target: ActiveTurnWithTask;
  usage: ClaudeUsageAdapter;
  points: Map<string, CachePoint>;
  resultUsage?: Record<string, unknown>;
  matchedStart?: string;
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

function endingKey(row: ActiveTurnWithTask): string {
  return JSON.stringify([row.task_id, row.turn, row.msg_id]);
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
  const sessionId = asStr(origin.sessionId).trim();
  return { machine, sessionId: isSafeId(sessionId) ? sessionId : '', title: asStr(origin.title).trim() };
}

function sourceKey(mail: MailInRow, payload: Record<string, unknown>): string {
  return JSON.stringify([taskPeerKey(mail.peer), parseOrigin(payload.origin, mail.peer).sessionId]);
}

function sameSource(task: CollabTaskRow | null, mail: MailInRow, payload: Record<string, unknown>): boolean {
  const id = parseOrigin(payload.origin, mail.peer).sessionId;
  return !!id && (!task || parseStoredOrigin(task.origin, mail.peer).sessionId === id);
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
  private readonly sessions: CollabExecutorOptions['sessions'];
  private box?: SessionMailbox;
  private readonly ending = new Set<string>();
  private readonly waitingIdle = new Set<string>();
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
    this.mailbox.registerHandler('task.cancel', (mail, payload) => this.handleTaskCancel(mail, payload));
    this.manager.setPeerTurnListener((sessionId, ev) => this.onPeerTurn(sessionId, ev));
    this.manager.whenPeerMailboxReady?.(box => this.attachReceipts(box));
  }

  stop(): void {
    this.stopped = true;
    this.manager.setPeerTurnListener(null);
    this.box?.setPeerSettlement(undefined);
    this.waitingIdle.clear();
    this.trackers.clear();
    this.cancelRequested.clear();
  }

  /** 等待所有正在收尾的轮次结束（测试用） */
  async drain(): Promise<void> {
    await Promise.all([...this.endChains.values()]);
  }

  attachReceipts(box: SessionMailbox) {
    if (this.stopped) return;
    this.box = box;
    box.setPeerSettlement({
      allow: (sid, id, peer) => {
        if (this.stopped || this.db.isClosed) return !peer;
        const row = this.byMessage(sid, id);
        return row ? !!parseStoredOrigin(row.origin, row.peer).sessionId : !peer;
      },
      settled: (sid, id) => {
        if (this.stopped || this.db.isClosed) return;
        const row = this.byMessage(sid, id, true);
        if (!row) return;
        const active = this.reconcile(row);
        if (active?.state !== 'running') return;
        this.waitingIdle.add(sid);
        if (this.retryCancellation(sid, active)) return;
        if (this.manager.isSessionActiveOrPendingResume(sid)) {
          if (!this.trackers.has(sid)) this.ensureTracker(sid, active);
        }
        else this.enqueueEnd(sid, undefined, () => this.resumeRunning(active));
      },
    });
  }

  private byMessage(sid: string, id: string, includeContinuations = false) {
    const rows = this.db.listTurnsByRoleAndStates('in', ['queued', 'running'], sid);
    return rows.find(t => t.msg_id === id) ?? (includeContinuations ? rows.find(t => ownsPeerMessage(this.box, sid, t.msg_id, id)) : undefined);
  }

  private currentTurn(taskId: string, turn: number, peer: string, sid: string | null, expectedId?: string | null) {
    const cur = this.db.getTurnForFinish(taskId, turn);
    if (!cur || TERMINAL_TURN_STATES.has(cur.state) || cur.session_id !== sid || cur.peer !== peer ||
        (expectedId !== undefined && cur.msg_id !== expectedId)) return;
    return cur;
  }

  private failSource(row: ActiveTurnWithTask) {
    const now = this.now();
    this.db.transaction(() => {
      const cur = this.currentTurn(row.task_id, row.turn, row.peer, row.session_id, row.msg_id);
      if (!cur || parseStoredOrigin(cur.origin, cur.peer).sessionId) return;
      this.db.updateTurnState(row.task_id, row.turn, 'error', now, {
        resultPayload: JSON.stringify({ status: 'error', text: '来源会话缺失或无效，拒绝恢复' }),
      });
      this.db.updateTaskState(row.task_id, 'error', now);
    });
  }

  // 信箱先提交，协同库可能落后多次换号。启动重放和在线核销均从当前编号沿凭证前进。
  private reconcile(row: ActiveTurnWithTask, valid = !!parseStoredOrigin(row.origin, row.peer).sessionId): ActiveTurnWithTask | undefined {
    const sid = row.session_id;
    if (!sid || !row.msg_id || !this.box) return row;
    const seen = new Set<string>();
    while (row.msg_id && !seen.has(row.msg_id)) {
      seen.add(row.msg_id);
      const receipt = this.box.deliveryReceipt(sid, row.msg_id);
      if (!receipt) return row;
      if (receipt.state === 'reserved') return;
      if (!valid) { this.failSource(row); return; }
      if (receipt.state === 'discarded') {
        this.finishTurn(row.task_id, row.turn, row.peer, sid, 'cancelled', '');
        return;
      }
      const msgId = receipt.state === 'resent' ? receipt.replacement : undefined;
      if (!msgId && (receipt.state !== 'confirmed' || row.state === 'running')) return row;
      if (msgId) {
        this.cancelRequested.delete(turnKey(row.task_id, row.turn));
        if (this.trackers.get(sid)?.target.msg_id === row.msg_id) this.trackers.delete(sid);
      }
      const state = msgId ? 'queued' : 'running';
      const now = this.now();
      this.db.transaction(() => {
        this.db.updateTurnState(row.task_id, row.turn, state, now, { msgId });
        this.db.updateTaskState(row.task_id, state, now);
      });
      row = { ...row, state, msg_id: msgId ?? row.msg_id };
      if (!msgId) return row;
    }
  }

  /** 普通信箱也会主动投递，须在开闸前撤回无来源消息。 */
  async rejectInvalidSources() {
    if (this.stopped || this.db.isClosed) return [];
    const valid = [];
    for (const original of this.db.listTurnsByRoleAndStates('in', ['running', 'queued'])) {
      if (this.stopped || this.db.isClosed) break;
      const allowed = !!parseStoredOrigin(original.origin, original.peer).sessionId;
      const row = this.reconcile(original, allowed);
      if (!row) continue;
      if (allowed) {
        valid.push(row);
        continue;
      }
      if (row.state === 'queued' && row.session_id && row.msg_id) {
        if (await this.stopDelivery(row.session_id, row.msg_id, row.peer, true) === 'reserved') continue;
        if (this.stopped || this.db.isClosed) break;
      }
      this.failSource(row);
    }
    return valid;
  }

  /**
   * B 启动扫描：
   * - running 的轮：会话在 inflight 续跑中或正在运行 → 等它结束；否则取最后回复补发（无回复标 error）。
   * - queued 的轮：按原消息编号补受理，再唤醒对应会话。
   */
  async scanOnStartup(): Promise<void> {
    if (this.stopped || this.db.isClosed) return;
    const queuedSessions = new Set<string>();
    await this.resumeRows(await this.rejectInvalidSources(), queuedSessions);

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
    const peer = sourceKey(mail, payload);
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
          task_id: taskId, role: 'in', peer: taskPeerKey(mail.peer), session_id: null, state: 'cancelled',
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
    if (!sameSource(task, mail, payload)) return;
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
      if (this.db.earlyCancel(sourceKey(mail, payload), taskId, mail.turn)) return 'retry';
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
      this.db.bindEarlyCancels(sourceKey(mail, payload), taskId, now);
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
    if (!sameSource(task, mail, payload)) return;
    const rawText = asStr(payload.text) || asStr(payload.prompt);
    if (!rawText.trim()) return;
    if (this.replyIfCancelled(mail, taskId, payload) || !task) return;
    if (!task.session_id && !this.db.startsAfterEarlyCancel(taskId, mail.turn)) return;
    const turn = this.db.getTurn(taskId, mail.turn);
    if (turn) return this.resumeQueued(mail, task, rawText, this.db.startsAfterEarlyCancel(taskId, mail.turn), turn, payload.cwd);
    const cwd = this.appendCwd(mail, task, payload.cwd, false);
    if (cwd === null) return;

    const nextOrigin = parseStoredOrigin(task.origin, mail.peer);

    const sessionId = task.session_id ?? randomUUID();
    const msgId = randomUUID();
    const config = this.defaultConfig();
    const text = rawText;
    const now = this.now();

    const inserted = this.db.transaction(() => {
      if (this.db.earlyCancel(sourceKey(mail, payload), taskId, mail.turn)) return 'retry';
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
      await this.manager.entries.peer(params);
    } catch (e) {
      if (this.stopped || this.db.isClosed) return 'retry';
      if (isObj(e) && asStr(e.code).startsWith('ERR_SQLITE')) throw e;
      if (this.db.getTurn(taskId, mail.turn)?.state === 'queued') {
        this.finishTurn(taskId, mail.turn, peer, sessionId, 'error', `${isNew ? '启动执行' : '追加任务'}失败: ${errMsg(e)}`, undefined, msgId);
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

  private async handleTaskCancel(mail: MailInRow, payload: Record<string, unknown>): Promise<void> {
    const taskId = this.inIdOf(mail);
    const active = this.db.transaction(() => {
      const task = this.db.getTask(taskId);
      if (task && (task.role !== 'in' || !this.mailbox.matchesTaskPeer(mail, task.peer))) return;
      if (!sameSource(task, mail, payload)) return;
      const turn = this.db.getTurn(taskId, mail.turn);
      if (!task || !turn) {
        this.db.recordEarlyCancel(sourceKey(mail, payload), taskId, mail.turn, mail.received_at);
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

    await this.cancelDelivery(task.session_id, taskId, mail.turn, turn.msg_id);
  }

  private retryCancellation(sid: string, row: ActiveTurnWithTask) {
    if (!this.cancelRequested.has(turnKey(row.task_id, row.turn))) return false;
    this.enqueueEnd(sid, undefined, () => this.cancelDelivery(sid, row.task_id, row.turn, row.msg_id));
    return true;
  }

  private async stopDelivery(sessionId: string, messageId: string, machine: string, queuedOnly = false) {
    const result = await this.manager.coordinator.run({ type: 'stop', sessionId, messageId, queuedOnly }, { by: 'peer', machine });
    if (result.status === 'failed') throw new Error(result.error);
    if (result.status !== 'done' || !result.stopped) throw new Error('未确认撤回状态');
    return result.stopped;
  }

  private async cancelDelivery(sid: string, taskId: string, turn: number, id: string | null) {
    if (this.stopped || this.db.isClosed || !this.cancelRequested.has(turnKey(taskId, turn))) return;
    let outcome;
    const task = this.db.getTask(taskId);
    if (!task || !id) return;
    try { outcome = await this.stopDelivery(sid, id, task.peer); }
    catch (error) {
      if (!this.stopped && !this.db.isClosed && this.cancelRequested.has(turnKey(taskId, turn))) this.waitingIdle.add(sid);
      if (isObj(error) && asStr(error.code).startsWith('ERR_SQLITE')) throw error;
      return;
    }

    if (this.stopped || this.db.isClosed) return;
    // 空闲通知可能先于驱动清掉 turnId；重复中断时只接受有效尾号已提交的结果。
    const tail = outcome === 'stopped' && !this.manager.isSessionActiveOrPendingResume(sid) && this.replyChain(sid, id).id;
    if (outcome === 'reserved' || (outcome === 'stopped' && !(tail && this.box?.committedTurn(sid, tail)?.outcome)) || !this.canEnd(sid, id)) {
      if (this.cancelRequested.has(turnKey(taskId, turn))) this.waitingIdle.add(sid);
      return;
    }
    const row = this.activeTurns(sid).find(t => t.task_id === taskId && t.turn === turn);
    if (!row || row.msg_id !== id) return;
    if (outcome === 'queued') this.finishTurn(taskId, turn, row.peer, sid, 'cancelled', '', undefined, id);
    else await this.resumeRunning(row);
  }

  private onPeerTurn(sessionId: string, ev: PeerTurnEvent): void {
    if (this.stopped || this.db.isClosed) return;
    if (ev.kind === 'activity') {
      if (!this.waitingIdle.has(sessionId)) return;
      this.waitingIdle.delete(sessionId);
      this.enqueueEnd(sessionId, undefined, () => this.resumeIdle(sessionId));
    } else if (ev.kind === 'start') {
      this.handlePeerTurnStart(sessionId, ev.msgId);
    } else if (ev.kind === 'event') {
      this.handlePeerEvent(sessionId, ev.event);
    } else if (ev.kind === 'end') {
      // 下一轮可能先开轮。闭包保留本轮快照，核销或重试仍须能取到它。
      const turns = this.activeTurns(sessionId);
      if (turns.length) this.waitingIdle.add(sessionId);
      const matched = ev.msgId && turns.find(t => ownsPeerMessage(this.box, sessionId, t.msg_id, ev.msgId!));
      if (!matched && ev.msgId && this.box?.deliveryReceipt(sessionId, ev.msgId)?.state === 'resent') return;
      const target = matched || (!ev.msgId && this.runningTurn(sessionId, turns));
      if (target && this.canEnd(sessionId, target.msg_id)) {
        const current = this.trackers.get(sessionId);
        const tracker = current?.target.msg_id === target.msg_id ? current : undefined;
        if (ev.msgId && this.replyChain(sessionId, target.msg_id).id !== ev.msgId) return;
        const snapshot = ev.msgId && tracker?.matchedStart !== ev.msgId ? undefined : tracker;
        this.enqueueEnd(sessionId, target, () => this.handlePeerTurnEnd(sessionId, target, snapshot, matched ? ev.info : undefined, ev.msgId));
      }
      // 结束回调返回后再看空闲状态；不为遗留轮占住编号，真实结束事件仍可先摘走快照。
      if (turns.some(t => t !== target && t.state === 'running')) {
        this.enqueueEnd(sessionId, undefined, () => this.resumeIdle(sessionId));
      }
    }
  }

  private waitIfBusy(sid: string) {
    if (!this.manager.isSessionActiveOrPendingResume(sid)) return false;
    this.waitingIdle.add(sid);
    return true;
  }

  private deferFinish(sid: string | null, error: unknown) {
    if (this.stopped || this.db.isClosed) return;
    if (sid) this.waitingIdle.add(sid);
    if (!this.manager.peerStopping) console.warn('[collab] 收尾失败，等待下次通知', sid, errMsg(error));
  }

  private async resumeIdle(sid: string) {
    try {
      if (this.stopped || this.db.isClosed || this.waitIfBusy(sid)) return;
      const rows = this.activeTurns(sid);
      if (!rows.length) { this.waitingIdle.delete(sid); return; }
      await this.resumeRows(rows);
      if (!this.stopped && !this.db.isClosed && this.activeTurns(sid).length) this.waitingIdle.add(sid);
    } catch (error) { this.deferFinish(sid, error); }
  }

  private async resumeRows(rows: ActiveTurnWithTask[], queuedSessions?: Set<string>) {
    for (const row of rows) {
      if (this.stopped || this.db.isClosed) return;
      try {
        if (!queuedSessions && row.session_id && this.cancelRequested.has(turnKey(row.task_id, row.turn))) {
          await this.cancelDelivery(row.session_id, row.task_id, row.turn, row.msg_id);
          continue;
        }
        if (row.state === 'queued' && row.session_id) queuedSessions?.add(row.session_id);
        if (row.state !== 'running') continue;
        // 启动扫描已核销；在线只读当前凭证，换号和放弃由核销回调接管，避免用旧快照改写新轮。
        if (!queuedSessions && row.session_id && !this.canEnd(row.session_id, row.msg_id)) continue;
        await this.resumeRunning(row);
      } catch (error) { this.deferFinish(row.session_id, error); }
    }
  }

  private enqueueEnd(sid: string, row: ActiveTurnWithTask | undefined, work: () => Promise<void>) {
    const key = row && endingKey(row);
    if (key) this.ending.add(key);
    const next = (this.endChains.get(sid) ?? Promise.resolve()).then(work).catch(error => this.deferFinish(sid, error)).finally(() => {
      if (key) this.ending.delete(key);
      if (this.endChains.get(sid) === next) this.endChains.delete(sid);
    });
    this.endChains.set(sid, next);
  }

  private ensureTracker(sessionId: string, target: ActiveTurnWithTask): TurnTracker {
    let t = this.trackers.get(sessionId);
    if (!t || t.target.task_id !== target.task_id || t.target.turn !== target.turn) {
      t = { target, usage: new ClaudeUsageAdapter(), points: new Map(), lastErrorText: '' };
      this.trackers.set(sessionId, t);
    }
    return t;
  }

  private handlePeerTurnStart(sessionId: string, msgId: string): void {
    const matched = this.activeTurns(sessionId).find(t => ownsPeerMessage(this.box, sessionId, t.msg_id, msgId));
    if (matched) {
      this.waitingIdle.add(sessionId);
      const task = matched;
      if (this.trackers.get(sessionId)?.matchedStart !== msgId) this.trackers.delete(sessionId);
      this.ensureTracker(sessionId, matched).matchedStart = msgId;
      this.retryCancellation(sessionId, matched);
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
    // 后续流事件不带开轮编号，不能沿用上一轮的跟踪器。
    this.trackers.delete(sessionId);
  }

  private handlePeerEvent(sessionId: string, raw: unknown): void {
    if (!isObj(raw)) return;
    // 忽略子代理内部事件
    if (typeof raw.parent_tool_use_id === 'string' && raw.parent_tool_use_id) return;
    const tracker = this.trackers.get(sessionId);
    if (!tracker?.matchedStart) return;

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

  private async handlePeerTurnEnd(sessionId: string, targetTurn: ActiveTurnWithTask, tracker?: TurnTracker, info?: TurnEndInfo, msgId?: string): Promise<void> {
    if (this.stopped || this.db.isClosed) return;
    const { reply, outcome, id } = await this.readReply(sessionId, targetTurn.msg_id, targetTurn.cwd, info?.text, msgId);
    if (this.stopped || this.db.isClosed) return;
    if (outcome === 'reserved') {
      this.waitingIdle.add(sessionId);
      return;
    }
    const key = turnKey(targetTurn.task_id, targetTurn.turn);
    const cancelled = Boolean(info?.interrupted) || outcome === 'interrupted' || this.cancelRequested.has(key);
    const status: 'done' | 'error' | 'cancelled' = cancelled
      ? 'cancelled'
      : info?.ok === false || outcome === 'error'
        ? 'error'
        : 'done';

    let text = reply ?? '';
    if (status === 'error' && !text) {
      text = tracker?.lastErrorText || '未获取到回复';
    }
    const usage = buildUsageSummary(tracker);
    const missing = !text && status === 'done';
    this.finishTurn(targetTurn.task_id, targetTurn.turn, targetTurn.peer, sessionId, missing ? 'error' : status,
      missing ? '未获取到回复' : text, usage, targetTurn.msg_id, id);
  }

  private canEnd(sid: string, id: string | null) {
    return this.canEndState(id ? this.box?.deliveryReceipt(sid, id)?.state : undefined);
  }

  private canEndState(state?: string) {
    return state !== 'reserved' && state !== 'resent' && state !== 'discarded';
  }

  private activeTurns(sessionId: string) {
    return this.db.listTurnsByRoleAndStates('in', ['running', 'queued'], sessionId)
      .filter(t => !this.ending.has(endingKey(t)) && parseStoredOrigin(t.origin, t.peer).sessionId);
  }

  private runningTurn(sessionId: string, turns = this.activeTurns(sessionId)) {
    const running = turns.filter(t => t.state === 'running');
    return running.length === 1 ? running[0] : null;
  }

  private async resumeRunning(row: ActiveTurnWithTask) {
    if (this.stopped || this.db.isClosed || this.manager.peerStopping) return;
    const sid = row.session_id;
    if (!sid) return this.finishTurn(row.task_id, row.turn, row.peer, null, 'error', '执行中断，缺少会话 id');
    const waiting = this.waitingIdle.has(sid);
    if (this.waitIfBusy(sid)) {
      if (!waiting && !this.trackers.has(sid)) {
        const running = this.runningTurn(sid);
        if (running) this.ensureTracker(sid, running);
      }
      return;
    }
    const { reply, outcome, id } = await this.readReply(sid, row.msg_id, row.cwd);
    if (outcome === 'reserved' && !this.stopped && !this.db.isClosed) { this.waitingIdle.add(sid); return; }
    if (this.stopped || this.db.isClosed || this.manager.peerStopping || this.ending.has(endingKey(row)) || this.waitIfBusy(sid)) return;
    const cancelled = outcome === 'interrupted' || this.cancelRequested.has(turnKey(row.task_id, row.turn));
    const status = cancelled ? 'cancelled' : outcome === 'error' || !reply ? 'error' : 'done';
    const tracker = this.trackers.get(sid);
    const usage = tracker?.matchedStart && tracker.target.msg_id === row.msg_id && ownsPeerMessage(this.box, sid, row.msg_id, tracker.matchedStart)
      ? buildUsageSummary(tracker) : undefined;
    this.finishTurn(row.task_id, row.turn, row.peer, sid, status, reply || (cancelled ? '' : '未获取到回复'), usage, row.msg_id, id);
  }

  private replyChain(sid: string, root: string | null) {
    const continuations = root && this.box ? this.box.continuations(sid, root) : [];
    for (let i = continuations.length - 1; i >= 0; i--) {
      const id = continuations[i]!;
      const state = this.box?.deliveryReceipt(sid, id)?.state;
      if (state !== 'discarded') return { id, state, continuations: continuations.slice(0, i + 1) };
    }
    return { id: root, state: undefined, continuations: [] };
  }

  private async readReply(sessionId: string, replyTo: string | null, cwd: string | null | undefined, nativeText?: string, msgId?: string): Promise<{ id: string | null; reply?: string; outcome?: string }> {
    const { id, state, continuations } = this.replyChain(sessionId, replyTo);
    if (!replyTo || !id) return { id };
    if (state === 'reserved' || (msgId && msgId !== id)) return { id, outcome: 'reserved' };
    let saved = this.box?.committedTurn(sessionId, id);
    // turnOfMessage 在开轮时就能命中，只有写入 outcome 才是已提交结果。
    const incomplete = !saved?.outcome && state === 'confirmed';
    if (incomplete && this.waitIfBusy(sessionId)) return { id, outcome: 'reserved' };
    if (nativeText?.trim() && msgId === id) return { id, reply: nativeText, outcome: saved?.outcome };
    for (let i = continuations.length - 2; !saved?.outcome && i >= 0; i--) {
      saved = this.box?.committedTurn(sessionId, continuations[i]!);
    }
    if (!saved?.outcome && id !== replyTo) saved = this.box?.committedTurn(sessionId, replyTo);
    const outcome = incomplete && saved?.outcome !== 'interrupted' ? 'error' : saved?.outcome;
    if (saved?.text?.trim()) return { id, reply: saved.text, outcome };
    try {
      const detail = await this.sessions.detail(sessionId, cwd ?? this.collabWorkspace(), { full: true, replyTo,
        ...(continuations?.length && { continuations }) });
      return { id, reply: detail.lastReplyFull || undefined, outcome };
    } catch (error) {
      if (isObj(error) && asStr(error.code).startsWith('ERR_SQLITE')) throw error;
      return { id, outcome };
    }
  }

  private finishTurn(
    taskId: string,
    turn: number,
    peer: string,
    sessionId: string | null,
    status: 'done' | 'error' | 'cancelled',
    text: string,
    usage?: Record<string, unknown>,
    expectedId?: string | null,
    expectedTail?: string | null,
  ): void {
    const cur = this.currentTurn(taskId, turn, peer, sessionId, expectedId);
    if (!cur || !parseStoredOrigin(cur.origin, peer).sessionId) return;
    // 读取正文时信箱可能已换号，而协同库尚未收到核销通知。
    if (expectedId !== undefined && sessionId && cur.msg_id) {
      const receipt = this.box?.deliveryReceipt(sessionId, cur.msg_id);
      if (receipt && !this.canEndState(receipt.state)) return;
      // 续接递归从原号凭证起步；没有原号凭证时不再做第二次递归查询。
      if (receipt && expectedTail && this.replyChain(sessionId, cur.msg_id).id !== expectedTail) {
        this.waitingIdle.add(sessionId);
        return;
      }
    }

    const now = this.now();
    const payload: Record<string, unknown> = {
      status,
      text,
      ...(usage ? { usage } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    try {
      this.mailbox.enqueue(peer, 'task.result', toWireId(taskId), turn, payload, () => {
        this.db.updateTurnState(taskId, turn, status, now);
        this.db.updateTaskState(taskId, status, now);
      });
    } catch (error) {
      // 交给收尾链、逐行补发或收件处理入口告警，收件入口还须保留原信重试。
      if (sessionId && !this.stopped && !this.db.isClosed) this.waitingIdle.add(sessionId);
      throw error;
    }
    this.cancelRequested.delete(turnKey(taskId, turn));
    if (sessionId && this.trackers.get(sessionId)?.target.msg_id === cur.msg_id) this.trackers.delete(sessionId);
    if (sessionId && this.waitingIdle.has(sessionId) && !this.activeTurns(sessionId).length) this.waitingIdle.delete(sessionId);
  }
}
