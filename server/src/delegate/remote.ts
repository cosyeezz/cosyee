// 远端委派后端（跨机协作信箱）：
// A 侧通过 Mailbox 向 B 投递 task.new / task.append / task.cancel，等待 B 通过信箱回传 task.status / task.result；
// 拿到 B 的 sessionId / msgId 后用现有 WS 订阅 + ClaudeStreamTranslator 尽力而为推送实时进度（断线不影响结果）。

import { scheduler } from '../scheduler/index.js';
import type { ClientMsg, CollabInfo, DelegateModelList, ServerMsg } from '@cosyee/shared';
import { WebSocket, type RawData } from 'ws';
import {
  TERMINAL_TURN_STATES,
  type CollabDb,
  type CollabTaskRow,
  type MailInRow,
  type MailOutRow,
  type TurnState,
} from '../collab/db.js';
import { MAIL_OLD_VERSION_ERROR, taskPeerKey, taskTarget, type Mailbox } from '../collab/mailbox.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { ClaudeStreamTranslator } from '../engine/host/claudeDelegateProtocol.js';
import { ClaudeUsageAdapter } from './usage/claudeUsage.js';
import { safePush } from './usage/index.js';

interface RemotePeerTarget {
  name: string;
  /** 形如 http://100.x.y.z:7878 */
  url: string;
  online?: boolean;
}

interface RemotePeerResolver {
  /** 未知时返回 undefined */
  resolve(machine: string): RemotePeerTarget | undefined;
  selfName(): string;
  selfPeer(): RemotePeerTarget;
}

interface RemoteBackendOptions {
  owns(owner: string, taskId: string): boolean;
  peers: RemotePeerResolver;
  db: CollabDb;
  mailbox: Mailbox;
  WebSocketImpl?: typeof WebSocket;
  fetchImpl?: typeof fetch;
  /** 进度 WS 重连退避序列（毫秒），超出后循环取最后一个；默认 [2000, 5000, 15000, 60000] */
  backoffMs?: number[];
  now?: () => number;
}

interface StoredTurnResult {
  status: 'done' | 'error' | 'cancelled';
  text: string;
  usage?: Json;
  sessionId?: string;
}

interface TurnWaiter {
  onStatus(info: { state?: 'queued' | 'running'; sessionId?: string | null; msgId?: string | null }): void;
  onResult(res: StoredTurnResult): void;
}

const DEFAULT_BACKOFF_MS = [2_000, 5_000, 15_000, 60_000];
const INFO_PROBE_TIMEOUT_MS = 5_000;

const STATE_RANK: Record<TurnState, number> = {
  sent: 0,
  queued: 1,
  running: 2,
  done: 3,
  error: 3,
  cancelled: 3,
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function turnKey(taskId: string, turn: number): string {
  return `${taskId}:${turn}`;
}

function toWsUrl(httpUrl: string): string {
  const base = httpUrl.replace(/\/+$/, '');
  if (/^https:\/\//i.test(base)) return base.replace(/^https:\/\//i, 'wss://') + '/ws';
  if (/^http:\/\//i.test(base)) return base.replace(/^http:\/\//i, 'ws://') + '/ws';
  if (/^wss?:\/\//i.test(base)) return base.endsWith('/ws') ? base : `${base}/ws`;
  return `ws://${base}/ws`;
}

function isTurnStartEvent(e: unknown, msgId: string): boolean {
  return isObj(e) && e.type === 'cosyee_user' && e.id === msgId;
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function parseStoredResult(raw: string | null, fallbackState: TurnState, fallbackSessionId?: string | null): StoredTurnResult {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isObj(parsed)) {
        const status =
          parsed.status === 'done' || parsed.status === 'error' || parsed.status === 'cancelled'
            ? parsed.status
            : fallbackState === 'cancelled'
              ? 'cancelled'
              : fallbackState === 'error'
                ? 'error'
                : 'done';
        return {
          status,
          text: asStr(parsed.text),
          ...(isObj(parsed.usage) ? { usage: parsed.usage as Json } : {}),
          ...(typeof parsed.sessionId === 'string' && parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        };
      }
    } catch { /* ignore */ }
  }
  return {
    status: fallbackState === 'cancelled' ? 'cancelled' : fallbackState === 'error' ? 'error' : 'done',
    text: '',
    ...(fallbackSessionId ? { sessionId: fallbackSessionId } : {}),
  };
}

export class RemoteBackend implements DelegateBackend {
  readonly id = 'remote';
  readonly label = '远端';
  private readonly peers: RemotePeerResolver;
  private readonly db: CollabDb;
  private readonly mailbox: Mailbox;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly fetchImpl: typeof fetch;
  private readonly backoffMs: readonly number[];
  private readonly now: () => number;

  private readonly waiters = new Map<string, TurnWaiter>();
  private readonly unsubFailed: () => void;

  private source(task: CollabTaskRow | null): string | null {
    if (task?.role !== 'out' || !task.origin) return null;
    try {
      const origin = JSON.parse(task.origin);
      if (taskPeerKey(origin.machine) !== taskPeerKey(this.peers.selfName()) || !asStr(origin.sessionId) ||
          !this.opts.owns(origin.sessionId, task.task_id)) return null;
      return origin.sessionId;
    } catch { return null; }
  }

  pending(taskId: string) {
    const hit = this.db.getPendingOutTask(taskId);
    return hit && this.source(hit.task) ? { peer: hit.task.peer, sessionId: hit.task.session_id } : null;
  }

  private current(task: CollabTaskRow, turn: number): boolean {
    return !!this.source(task) && this.db.getLatestTurn(task.task_id)?.turn === turn;
  }

  constructor(private readonly opts: RemoteBackendOptions) {
    this.peers = opts.peers;
    this.db = opts.db;
    this.mailbox = opts.mailbox;
    this.WebSocketImpl = opts.WebSocketImpl ?? WebSocket;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.backoffMs = opts.backoffMs && opts.backoffMs.length > 0 ? [...opts.backoffMs] : DEFAULT_BACKOFF_MS;
    this.now = opts.now ?? Date.now;

    this.mailbox.registerHandler('task.status', (mail, payload) => this.handleTaskStatus(mail, payload));
    this.mailbox.registerHandler('task.result', (mail, payload) => this.handleTaskResult(mail, payload));
    this.unsubFailed = this.mailbox.onDeliveryFailed((mail, error) => this.handleDeliveryFailed(mail, error));
  }

  dispose(): void {
    this.unsubFailed();
    this.waiters.clear();
  }

  available(): true {
    return true;
  }

  async models(): Promise<DelegateModelList> {
    return { models: [], current: null, at: Date.now() };
  }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    if (o.signal.aborted) {
      throw new Error('已取消');
    }

    const taskId = o.taskId?.trim();
    const owner = o.origin?.sessionId;
    if (!taskId || !owner || (o.parentSessionId && o.parentSessionId !== owner) || !this.opts.owns(owner, taskId))
      throw new BackendError('未找到跨机任务记录');
    const existingTask = this.db.getTask(taskId);
    if (existingTask && this.source(existingTask) !== owner) throw new BackendError('未找到跨机任务记录');
    let machine: string;
    let turn: number;

    if (o.attach) {
      const task = existingTask;
      const latestTurn = this.db.getLatestTurn(taskId);
      if (!task || task.role !== 'out' || !latestTurn) {
        throw new BackendError('未找到跨机任务记录', o.sessionId, o.accountId ?? o.routeAccountId);
      }
      machine = task.peer;
      turn = latestTurn.turn;
    } else {
      const selfName = this.peers.selfName();
      const origin = {
        machine: selfName,
        sessionId: owner,
        title: o.origin?.title ?? '',
      };

      if (!existingTask) {
        // 路由传的是 remote.machine，不是用户选择的代理名。
        machine = taskPeerKey((o.sessionId ? o.accountId : o.routeAccountId) ?? o.accountId ?? '');
        if (!machine) {
          throw new BackendError('未指定目标机器', o.sessionId);
        }
        // 新任务发出前：若对方当前可达，先查 /api/collab/info 确认具备 mailbox 能力
        const target = this.mailbox.isSelfPeer(machine) ? undefined : taskTarget(machine, this.peers.resolve(machine));
        if (target?.url && target.online !== false) {
          await this.checkMailboxCapability(target.url, machine, o.sessionId, o.signal);
          if (o.signal.aborted) {
            throw new Error('已取消');
          }
        }
        if (this.db.getTask(taskId) || !this.opts.owns(owner, taskId) || selfName !== this.peers.selfName())
          throw new BackendError('未找到跨机任务记录');
        turn = 1;
        const now = this.now();
        // 显式指定了目录才带过去；不填时对端用协作工作空间
        const cwdPayload = o.cwdExplicit && o.cwd.trim() ? { cwd: o.cwd.trim() } : {};
        this.mailbox.enqueue(
          machine,
          'task.new',
          taskId,
          turn,
          { prompt: o.prompt, origin, ...cwdPayload },
          () => {
            this.db.insertTask({
              task_id: taskId,
              role: 'out',
              peer: machine,
              session_id: null,
              origin: JSON.stringify(origin),
              state: 'sent',
              created_at: now,
              updated_at: now,
            });
            this.db.upsertTurn({
              task_id: taskId,
              turn,
              msg_id: null,
              state: 'sent',
              updated_at: now,
            });
          },
        );
      } else {
        machine = existingTask.peer;
        if (!machine) {
          throw new BackendError('未指定目标机器', existingTask.session_id ?? o.sessionId);
        }
        const latest = this.db.getLatestTurn(taskId);
        turn = (latest?.turn ?? 0) + 1;
        const now = this.now();
        this.mailbox.enqueue(
          machine,
          'task.append',
          taskId,
          turn,
          { text: o.prompt, origin },
          () => {
            this.db.upsertTurn({
              task_id: taskId,
              turn,
              msg_id: null,
              state: 'sent',
              updated_at: now,
            });
            this.db.updateTaskState(taskId, 'sent', now);
          },
        );
      }
    }

    return this.waitForTurnResult(taskId, turn, machine, o);
  }

  private async checkMailboxCapability(
    baseUrl: string,
    machine: string,
    sessionId: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const cleanUrl = baseUrl.replace(/\/+$/, '');
    let res: Response;
    try {
      const timeoutSig = AbortSignal.timeout(INFO_PROBE_TIMEOUT_MS);
      const combined = AbortSignal.any ? AbortSignal.any([signal, timeoutSig]) : signal;
      res = await this.fetchImpl(`${cleanUrl}/api/collab/info`, { signal: combined });
    } catch {
      if (signal.aborted) throw new Error('已取消');
      // 网络不可达 / 超时：视作对方暂离线，不阻断入箱，等上线后再投递（若不支持信箱，POST /api/collab/mail 会回 404）
      return;
    }
    if (res.status === 404) {
      throw new BackendError(MAIL_OLD_VERSION_ERROR, sessionId, machine);
    }
    if (!res.ok) return;
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return;
    }
    const info = isObj(data) ? (data as unknown as Partial<CollabInfo>) : null;
    if (!info || typeof info.mailbox !== 'number' || info.mailbox < 1) {
      throw new BackendError(MAIL_OLD_VERSION_ERROR, sessionId, machine);
    }
  }

  private waitForTurnResult(
    taskId: string,
    turn: number,
    machine: string,
    o: BackendRunOptions,
  ): Promise<BackendResult> {
    const taskRow = this.db.getTask(taskId);
    const owner = this.source(taskRow);
    if (!owner || owner !== o.origin?.sessionId) throw new BackendError('未找到跨机任务记录');
    const turnRow = this.db.getTurn(taskId, turn);
    const knownSessionId = taskRow?.session_id ?? o.sessionId ?? '';

    // 先查库：结果可能已经到达（尤其在 A 重启 attach 恢复时）
    if (turnRow && TERMINAL_TURN_STATES.has(turnRow.state)) {
      const res = parseStoredResult(turnRow.result_payload, turnRow.state, knownSessionId);
      const sid = res.sessionId || knownSessionId;
      if (sid) {
        try {
          o.onSession?.(sid, machine);
        } catch { /* ignore */ }
      }
      return this.settleStoredResult(res, sid, machine, 0);
    }

    const key = turnKey(taskId, turn);

    return new Promise<BackendResult>((resolve, reject) => {
      let settled = false;
      let sessionId = knownSessionId;
      let msgId = turnRow?.msg_id ?? '';
      let sessionReported = false;
      let turnStarted = false;
      let reportedModel = false;
      let ws: WebSocket | null = null;
      let reconnectJob: string | null = null;
      let reconnectAttempt = 0;

      let translator = new ClaudeStreamTranslator();
      const usage = o.onUsage ? new ClaudeUsageAdapter() : null;

      const clearTimers = () => {
        if (reconnectJob) {
          scheduler.unregister(reconnectJob);
          reconnectJob = null;
        }
      };

      const closeSocket = (sock: WebSocket | null) => {
        if (!sock) return;
        sock.removeAllListeners('open');
        sock.removeAllListeners('message');
        sock.removeAllListeners('close');
        if (sock.listenerCount('error') === 0) {
          sock.on('error', () => { /* ignore */ });
        }
        try {
          if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
            sock.close();
          }
        } catch { /* ignore */ }
      };

      const cleanup = () => {
        o.signal.removeEventListener('abort', onAbort);
        if (this.waiters.get(key) === waiter) {
          this.waiters.delete(key);
        }
        clearTimers();
        const cur = ws;
        ws = null;
        closeSocket(cur);
      };

      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      const reportSession = (sid: string) => {
        if (!sid) return;
        sessionId = sid;
        if (!sessionReported) {
          sessionReported = true;
          try {
            o.onSession?.(sid, machine);
          } catch { /* ignore */ }
        }
      };

      const sendMsg = (sock: WebSocket, msg: ClientMsg): boolean => {
        if (sock.readyState !== WebSocket.OPEN) return false;
        try {
          sock.send(JSON.stringify(msg));
          return true;
        } catch {
          return false;
        }
      };

      const handleLiveEvent = (ev: unknown) => {
        if (!isObj(ev)) return;
        if (ev.type === 'cosyee_user') {
          if (msgId && ev.id === msgId) {
            turnStarted = true;
          }
          return;
        }
        if (!turnStarted || !this.opts.owns(owner, taskId)) return;
        if (typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id) return;

        const msg = ev as Json;
        const step = translator.push(msg);
        if (step.model && !reportedModel) {
          reportedModel = true;
          try {
            o.onModel?.({ model: step.model });
          } catch { /* ignore */ }
        }
        for (const u of step.updates) {
          try {
            o.onUpdate?.(u);
          } catch { /* ignore */ }
        }
        if (usage) {
          for (const pt of safePush(usage, msg)) {
            try {
              o.onUsage?.(pt, usage.window());
            } catch { /* ignore */ }
          }
        }
      };

      const handleReplay = (events: unknown[]) => {
        if (!msgId) return;
        const startIdx = events.findIndex((ev) => isTurnStartEvent(ev, msgId));
        if (startIdx < 0) return;

        turnStarted = true;
        const replayTranslator = new ClaudeStreamTranslator();
        for (let i = startIdx + 1; i < events.length; i += 1) {
          const ev = events[i];
          if (!isObj(ev)) continue;
          if (ev.type === 'cosyee_user') continue;
          if (typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id) continue;
          replayTranslator.push(ev as Json);
        }
        translator = replayTranslator;
      };

      const handleMessage = (raw: RawData) => {
        if (settled) return;
        let parsed: ServerMsg;
        try {
          parsed = JSON.parse(rawDataToString(raw)) as ServerMsg;
        } catch {
          return;
        }
        if (!isObj(parsed)) return;
        if ('sessionId' in parsed && parsed.sessionId !== sessionId) return;

        if (parsed.t === 'event') {
          handleLiveEvent(parsed.e);
        } else if (parsed.t === 'replay' && Array.isArray(parsed.events)) {
          handleReplay(parsed.events);
        }
      };

      const scheduleReconnect = () => {
        if (settled || !sessionId) return;
        const delay = this.backoffMs[Math.min(reconnectAttempt, this.backoffMs.length - 1)] ?? 60_000;
        reconnectAttempt += 1;
        reconnectJob = scheduler.upsertKeyed({
          id: 'delegate.remote.ws-reconnect',
          owner: `delegate:${taskId}`,
          title: '远端委派进度连接重连',
          group: 'delegate',
          lane: 'network',
          cost: 'low',
          schedule: { kind: 'delay', delayMs: Math.max(1, delay) },
          run: () => {
            clearTimers();
            if (!settled) ensureProgressWs();
          },
        }, key);
      };

      const ensureProgressWs = () => {
        if (settled || ws || !sessionId || !msgId) return;
        const candidate = this.mailbox.isSelfPeer(machine) ? this.peers.selfPeer() : this.peers.resolve(machine);
        const target = taskTarget(machine, candidate);
        if (!target?.url) {
          scheduleReconnect();
          return;
        }
        const wsUrl = toWsUrl(target.url);
        let sock: WebSocket;
        try {
          sock = new this.WebSocketImpl(wsUrl);
        } catch {
          scheduleReconnect();
          return;
        }
        ws = sock;

        sock.on('error', () => {
          // 尽力而为进度连接：错误吞掉，close 时按退避重连，绝不影响任务结果
        });

        sock.on('open', () => {
          if (settled || ws !== sock) {
            closeSocket(sock);
            return;
          }
          reconnectAttempt = 0;
          sendMsg(sock, { t: 'subscribe', sessionId, omitImages: true });
        });

        sock.on('message', (data: RawData) => {
          if (ws !== sock) return;
          handleMessage(data);
        });

        sock.on('close', () => {
          if (ws === sock) ws = null;
          if (!settled) scheduleReconnect();
        });
      };

      const settleResult = (res: StoredTurnResult) => {
        const sid = res.sessionId || sessionId;
        if (sid) reportSession(sid);
        if (res.status === 'cancelled') {
          done(() => reject(new Error('已取消')));
          return;
        }
        if (res.status === 'error') {
          done(() => reject(new BackendError(res.text || `${machine} 执行失败`, sid || undefined, machine)));
          return;
        }
        done(() =>
          resolve({
            stopReason: 'end_turn',
            response: res.text,
            sessionId: sid,
            accountId: machine,
            toolCalls: translator.toolCalls,
            ...(res.usage ? { usage: res.usage } : {}),
          }),
        );
      };

      const waiter: TurnWaiter = {
        onStatus: (info) => {
          if (settled) return;
          if (info.sessionId) reportSession(info.sessionId);
          if (info.msgId) msgId = info.msgId;
          if (sessionId && msgId) ensureProgressWs();
        },
        onResult: (res) => {
          settleResult(res);
        },
      };

      const onAbort = () => {
        if (settled) return;
        try {
          const task = this.db.getTask(taskId);
          if (task && this.source(task) === owner && task.peer === machine)
            this.mailbox.enqueue(machine, 'task.cancel', taskId, turn, { origin: { sessionId: owner } });
        } catch { /* ignore */ }
        done(() => reject(new Error('已取消')));
      };

      this.waiters.set(key, waiter);
      o.signal.addEventListener('abort', onAbort, { once: true });

      if (sessionId) {
        reportSession(sessionId);
        if (msgId) ensureProgressWs();
      }

      // 邮件尚未送达（例如对方离线）：推送一条「等待送达 <机器名>」进度提示
      if (!this.mailbox.isSelfPeer(machine) && this.db.hasPendingMailOut(taskId, turn)) {
        const target = taskTarget(machine, this.peers.resolve(machine));
        if (!target || target.online === false) {
          try {
            o.onUpdate?.({
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: `等待送达 ${machine}` },
            });
          } catch { /* ignore */ }
        }
      }
    });
  }

  private settleStoredResult(
    res: StoredTurnResult,
    sessionId: string,
    machine: string,
    toolCalls: number,
  ): Promise<BackendResult> {
    if (res.status === 'cancelled') {
      return Promise.reject(new Error('已取消'));
    }
    if (res.status === 'error') {
      return Promise.reject(new BackendError(res.text || `${machine} 执行失败`, sessionId || undefined, machine));
    }
    return Promise.resolve({
      stopReason: 'end_turn',
      response: res.text,
      sessionId,
      accountId: machine,
      toolCalls,
      ...(res.usage ? { usage: res.usage } : {}),
    });
  }

  private handleTaskStatus(mail: MailInRow, payload: Record<string, unknown>): void {
    const task = this.db.getTask(mail.task_id);
    if (!task || task.role !== 'out' || !this.mailbox.matchesTaskPeer(mail, task.peer)) return;
    const turn = this.db.getTurn(mail.task_id, mail.turn);
    if (!turn || TERMINAL_TURN_STATES.has(turn.state) || !this.current(task, mail.turn)) return;

    const rawState = payload.state;
    if (rawState !== 'queued' && rawState !== 'running') return;
    const nextState = rawState;
    const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : null;
    const msgId = typeof payload.msgId === 'string' && payload.msgId.trim() ? payload.msgId.trim() : null;
    const now = this.now();

    // 状态只进不退
    const shouldAdvance = STATE_RANK[nextState] > STATE_RANK[turn.state];
    const effectiveState: TurnState = shouldAdvance ? nextState : turn.state;

    this.db.transaction(() => {
      if (sessionId && sessionId !== task.session_id) {
        this.db.updateTaskSession(mail.task_id, sessionId, now);
      }
      if (shouldAdvance) {
        this.db.updateTaskState(mail.task_id, effectiveState, now);
      }
      if (shouldAdvance || (msgId && !turn.msg_id)) {
        this.db.updateTurnState(mail.task_id, mail.turn, effectiveState, now, { msgId });
      }
    });

    const waiter = this.waiters.get(turnKey(mail.task_id, mail.turn));
    if (waiter) {
      waiter.onStatus({
        state: nextState,
        sessionId: sessionId ?? task.session_id,
        msgId: msgId ?? turn.msg_id,
      });
    }
  }

  private handleTaskResult(mail: MailInRow, payload: Record<string, unknown>): void {
    const task = this.db.getTask(mail.task_id);
    if (!task || task.role !== 'out' || !this.mailbox.matchesTaskPeer(mail, task.peer)) return;
    const turn = this.db.getTurn(mail.task_id, mail.turn);
    if (!turn || !this.current(task, mail.turn)) return;
    // 幂等去重：该轮已有终态结果则忽略
    if (TERMINAL_TURN_STATES.has(turn.state)) return;

    const status = payload.status;
    if (status !== 'done' && status !== 'error' && status !== 'cancelled') return;
    const text = asStr(payload.text);
    const sessionId =
      typeof payload.sessionId === 'string' && payload.sessionId.trim()
        ? payload.sessionId.trim()
        : task.session_id ?? undefined;
    const usage = isObj(payload.usage) ? (payload.usage as Json) : undefined;

    const stored: StoredTurnResult = {
      status,
      text,
      ...(usage ? { usage } : {}),
      ...(sessionId ? { sessionId } : {}),
    };

    const now = this.now();
    this.db.transaction(() => {
      if (sessionId && sessionId !== task.session_id) {
        this.db.updateTaskSession(mail.task_id, sessionId, now);
      }
      this.db.updateTaskState(mail.task_id, status, now);
      this.db.updateTurnState(mail.task_id, mail.turn, status, now, {
        resultPayload: JSON.stringify(stored),
      });
    });

    const waiter = this.waiters.get(turnKey(mail.task_id, mail.turn));
    if (waiter) {
      waiter.onResult(stored);
    }
  }

  private handleDeliveryFailed(mail: MailOutRow, error: string): void {
    if (mail.type !== 'task.new' && mail.type !== 'task.append') return;
    const task = this.db.getTask(mail.task_id);
    if (!task || !this.current(task, mail.turn)) return;
    const turn = this.db.getTurn(mail.task_id, mail.turn);
    if (!turn || TERMINAL_TURN_STATES.has(turn.state)) return;

    const stored: StoredTurnResult = {
      status: 'error',
      text: error,
      ...(task.session_id ? { sessionId: task.session_id } : {}),
    };
    const now = this.now();
    this.db.transaction(() => {
      this.db.updateTaskState(mail.task_id, 'error', now);
      this.db.updateTurnState(mail.task_id, mail.turn, 'error', now, {
        resultPayload: JSON.stringify(stored),
      });
    });

    const waiter = this.waiters.get(turnKey(mail.task_id, mail.turn));
    if (waiter) {
      waiter.onResult(stored);
    }
  }
}
