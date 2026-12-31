// 跨机协作信箱核心：每台服务端一份，负责发件箱按对端 FIFO 投递与退避重试、收件箱去重落盘与异步分发、来源 IP 校验。
import { randomUUID } from 'node:crypto';
import type { CollabPeer } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';
import { isLoopbackAddr, isTailscaleAddr, plainAddr } from '../security.js';
import type { CollabDb, MailInRow, MailOutRow, MailType } from './db.js';

export function taskPeerKey(peer: string): string {
  return peer.trim().toLowerCase();
}

/** 已选定的机器离线时，不能把同名代理当成投递目标。 */
export function taskTarget<T extends { name: string }>(peer: string, target: T | undefined): T | undefined {
  return target && taskPeerKey(target.name) === taskPeerKey(peer) ? target : undefined;
}

export const MAIL_BACKOFF_MS: readonly number[] = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000];
export const MAIL_OLD_VERSION_ERROR = '对方版本过旧，不支持跨机信箱';
/** 与对端 /api/collab/mail 的请求体上限一致；超限的邮件入队即失败，投递时对端回 413 也按永久失败处理 */
export const MAIL_MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAIL_TOO_LARGE_ERROR = '邮件体积超限（HTTP 413）';
/** 对端 400：信封校验不过，多半是对方版本不认识这类邮件（如 session.msg），重试也不会成功 */
export const MAIL_REJECTED_ERROR = '对方拒收（HTTP 400），可能版本过旧，不支持这类消息';
/** vault.* 邮件在发件箱里最多保留 7 天，过期后不再重试（后续由 GitHub 补齐） */
export const VAULT_MAIL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAIL_VAULT_EXPIRED_ERROR = 'vault 同步邮件超过 7 天已过期';
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const MAIL_REDISPATCH_JOB = 'collab.mailbox.redispatch';
const MAIL_RETRY_JOB = 'collab.mailbox.retry';

const VALID_MAIL_TYPES: ReadonlySet<string> = new Set<MailType>([
  'task.new',
  'task.append',
  'task.cancel',
  'task.status',
  'task.result',
  'session.msg',
  'session.create.bound',
  'session.create.accepted',
  'session.msg.failed',
  'vault.change',
  'vault.key.request',
  'vault.key.grant',
]);

export interface MailEnvelope {
  id: string;
  from: string;
  type: MailType;
  taskId: string;
  turn: number;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface MailboxPeers {
  resolve(nameOrAgent: string): CollabPeer | undefined;
  selfName(): string;
  refresh(force?: boolean): Promise<CollabPeer[]>;
  onPeerOnline?(fn: (peer: CollabPeer) => void): () => void;
  isOverrideMode?(): boolean;
}

/** 永久拒收返回错误原因；抛错或返回 retry 均保留来信。 */
export type MailOutcome = void | 'retry' | { error: string };
export type MailHandler = (mail: MailInRow, payload: Record<string, unknown>) => Promise<MailOutcome> | MailOutcome;

export interface MailboxOptions {
  db: CollabDb;
  peers: MailboxPeers;
  fetch?: typeof fetch;
  now?: () => number;
  backoffMs?: readonly number[];
  sendTimeoutMs?: number;
  /** 非任务信返回 'retry' 或收件扫描失败后的重分发间隔，默认 30s */
  redispatchMs?: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 校验并解析 POST /api/collab/mail 请求体 */
export function parseMailEnvelope(raw: unknown): MailEnvelope | null {
  if (!isObj(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const from = typeof raw.from === 'string' ? raw.from.trim() : '';
  const type = typeof raw.type === 'string' ? raw.type : '';
  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
  const turn = typeof raw.turn === 'number' ? raw.turn : Number.NaN;
  const payload = isObj(raw.payload) ? raw.payload : null;
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now();
  if (!id || !from || !VALID_MAIL_TYPES.has(type) || !taskId || !Number.isInteger(turn) || turn < 1 || !payload) {
    return null;
  }
  return {
    id,
    from,
    type: type as MailType,
    taskId,
    turn,
    payload,
    createdAt,
  };
}

function extractPeerHost(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.replace(/^\[|\]$/g, '').trim();
    return host || null;
  } catch {
    return null;
  }
}

function matchRemoteToPeer(remotePlain: string, isLoop: boolean, peer: CollabPeer | undefined): string | false {
  if (!peer?.url) return false;
  const host = extractPeerHost(peer.url);
  if (!host) return false;
  const expected = plainAddr(host).toLowerCase();
  return expected === remotePlain || (isLoop && (expected === 'localhost' || isLoopbackAddr(expected)))
    ? peer.name : false;
}

/**
 * 校验 POST /api/collab/mail 来源 IP：
 * - 来源地址必须是 tailnet 地址或本机回环（便于同机测试与 COSYEE_COLLAB_PEERS 覆盖模式）；
 * - 来源 IP 必须等于 from 机器名在 CollabPeers 里解析出的地址（缓存未命中或不匹配时强制刷新一次再比对）。
 */
export async function verifyMailSource(
  remoteAddr: string | undefined,
  fromMachine: string,
  peers: Pick<MailboxPeers, 'resolve' | 'refresh'> | undefined,
): Promise<string | false> {
  if (!remoteAddr || !fromMachine.trim() || !peers) return false;
  const remotePlain = plainAddr(remoteAddr).toLowerCase();
  if (!remotePlain) return false;
  const isLoop = isLoopbackAddr(remotePlain);
  const isTs = isTailscaleAddr(remotePlain);
  if (!isLoop && !isTs) return false;

  const cached = matchRemoteToPeer(remotePlain, isLoop, peers.resolve(fromMachine));
  if (cached) return cached;

  try {
    await peers.refresh(true);
  } catch { /* 刷新失败按校验不通过处理 */ }

  const refreshed = peers.resolve(fromMachine);
  return matchRemoteToPeer(remotePlain, isLoop, refreshed);
}

export class Mailbox {
  private readonly db: CollabDb;
  private readonly peers: MailboxPeers;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly backoffMs: readonly number[];
  private readonly sendTimeoutMs: number;
  private readonly redispatchMs: number;
  private redispatchAt = Infinity;
  private readonly deferred = new Map<string, { id: string; at: number; attempts: number }>();

  private readonly handlers = new Map<MailType, MailHandler>();
  private readonly deliveredListeners = new Set<(mail: MailOutRow) => void>();
  private readonly failedListeners = new Set<(mail: MailOutRow, error: string) => void>();

  private readonly sendingPeers = new Set<string>();
  private readonly pendingForceFlush = new Set<string>();
  private readonly retryJobs = new Map<string, string>();

  private unsubOnline: (() => void) | null = null;
  private dispatching = false;
  private dispatchQueued = false;
  private started = false;
  private stopped = false;

  constructor(opts: MailboxOptions) {
    this.db = opts.db;
    this.peers = opts.peers;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
    this.backoffMs = opts.backoffMs && opts.backoffMs.length > 0 ? [...opts.backoffMs] : MAIL_BACKOFF_MS;
    this.sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.redispatchMs = opts.redispatchMs ?? 30_000;
  }

  /** 注册某类邮件的接收处理器（每个类型一个处理器） */
  registerHandler(type: MailType, handler: MailHandler): () => void {
    this.handlers.set(type, handler);
    if (this.started && !this.stopped) {
      this.scheduleDispatch();
    }
    return () => {
      if (this.handlers.get(type) === handler) this.handlers.delete(type);
    };
  }

  /** 订阅邮件成功送达事件 */
  onDelivered(fn: (mail: MailOutRow) => void): () => void {
    this.deliveredListeners.add(fn);
    return () => {
      this.deliveredListeners.delete(fn);
    };
  }

  /** 订阅邮件永久失败事件（如对方 404 不支持信箱） */
  onDeliveryFailed(fn: (mail: MailOutRow, error: string) => void): () => void {
    this.failedListeners.add(fn);
    return () => {
      this.failedListeners.delete(fn);
    };
  }

  /** 启动信箱：订阅机器上线回调、重分发未处理收件、冲刷所有未确认发件 */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubOnline = this.peers.onPeerOnline?.((peer) => {
      this.flushPeer(peer.name, true);
    }) ?? null;
    this.scheduleDispatch();
    this.flushAll(true);
  }

  /** 停止信箱：清理所有重试定时器与订阅 */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubOnline?.();
    this.unsubOnline = null;
    for (const id of this.retryJobs.values()) {
      scheduler.unregister(id);
    }
    this.retryJobs.clear();
    this.pendingForceFlush.clear();
    scheduler.unregister(MAIL_REDISPATCH_JOB);
    this.deferred.clear();
  }

  /**
   * 将一封邮件写入发件箱并立即触发投递。
   * extraTx 可选：在同一事务内同步写入 collab_task / collab_turn，保证任务状态与邮件原子落盘。
   */
  enqueue(
    peer: string,
    type: MailType,
    taskId: string,
    turn: number,
    payload: Record<string, unknown>,
    extraTx?: () => void,
    /** 指定邮件 id（缺省随机生成）；会话间消息用它让 msgId 等于邮件 id */
    fixedId?: string,
  ): MailOutRow {
    const id = fixedId ?? randomUUID();
    const createdAt = this.now();
    const payloadStr = JSON.stringify(payload);
    const row = this.db.transaction(() => {
      extraTx?.();
      const mail = this.db.insertMailOut({
        id,
        peer,
        type,
        task_id: taskId,
        turn,
        payload: payloadStr,
        created_at: createdAt,
      });
      if (Buffer.byteLength(this.serializeEnvelope(mail)) > MAIL_MAX_BODY_BYTES) {
        return this.markFailed(mail, MAIL_TOO_LARGE_ERROR);
      }
      return mail;
    });
    if (row.failed_at != null) {
      this.notifyFailed(row, MAIL_TOO_LARGE_ERROR);
    } else if (!this.stopped) {
      this.flushPeer(peer, true);
    }
    return row;
  }

  /**
   * 接收一封入站邮件：INSERT OR IGNORE 落盘（写盘成功才返回），重复邮件返回 dup: true，新邮件异步分发。
   */
  receive(envelope: MailEnvelope, verifiedPeer?: string): { ok: true; dup: boolean } {
    const sessionMail = envelope.type.startsWith('session.');
    if (!envelope.type.startsWith('task.') && !sessionMail) return this.storeIncoming(envelope, envelope.from);
    const peer = verifiedPeer ?? this.peers.resolve(envelope.from)?.name ?? envelope.from.trim();
    // 远端别名可以恰好等于本机名，但解析后的机器不能冒充自投。
    if (this.isSelfPeer(peer)) {
      return this.db.transaction(() => {
        const result = this.storeIncoming(envelope, peer);
        if (!result.dup) this.db.markMailInProcessed(envelope.id, this.now(),
          sessionMail ? '远端消息来源与本机同名' : '远端任务来源与本机同名');
        return result;
      });
    }
    return this.storeIncoming(envelope, peer);
  }

  private storeIncoming(envelope: Pick<MailEnvelope, 'id' | 'type' | 'taskId' | 'turn' | 'payload'>, peer: string) {
    const { inserted } = this.db.insertMailIn({
      id: envelope.id,
      peer,
      type: envelope.type,
      task_id: envelope.taskId,
      turn: envelope.turn,
      payload: JSON.stringify(envelope.payload),
      received_at: this.now(),
    });
    if (inserted && !this.stopped) {
      this.scheduleDispatch();
    }
    return { ok: true as const, dup: !inserted };
  }

  /**
   * 本机收件：不走 HTTP，直接以本机名义走与远端收件相同的入箱逻辑（按 id 去重）并异步分发。
   * 同一 id 重复调用返回 dup: true。
   */
  receiveLocal(
    id: string,
    type: MailType,
    taskId: string,
    turn: number,
    payload: Record<string, unknown>,
  ): { ok: true; dup: boolean } {
    return this.storeIncoming({ id, type, taskId, turn, payload }, this.peers.selfName());
  }

  /** 本机名（与 CollabPeers.selfName 一致） */
  selfName(): string {
    return this.peers.selfName();
  }

  matchesTaskPeer(mail: MailInRow, expected: string): boolean {
    if (taskPeerKey(mail.peer) === taskPeerKey(expected)) return true;
    console.warn('[collab] 任务来源不符', JSON.stringify([mail.task_id, expected, mail.peer]));
    return false;
  }

  /** 对端是否就是本机（本机委派本机：邮件不走 HTTP） */
  isSelfPeer(peer: string): boolean {
    const key = taskPeerKey(peer);
    return key !== '' && key === taskPeerKey(this.peers.selfName());
  }

  /** 冲刷所有有待投递邮件的机器 */
  flushAll(forceNow = true): void {
    if (this.stopped || this.db.isClosed) return;
    for (const peer of this.db.listPendingMailOutPeers()) {
      this.flushPeer(peer, forceNow);
    }
  }

  /** 冲刷某台机器的发件箱（FIFO 串行） */
  flushPeer(peer: string, forceNow = false): void {
    if (this.stopped || this.db.isClosed) return;
    const key = peer.trim();
    if (!key) return;
    if (forceNow) {
      const jobId = this.retryJobs.get(key);
      if (jobId) {
        scheduler.unregister(jobId);
        this.retryJobs.delete(key);
      }
    }
    if (this.sendingPeers.has(key)) {
      if (forceNow) this.pendingForceFlush.add(key);
      return;
    }
    void this.runPeerWorker(key, forceNow);
  }

  /** 等待当前已入队的收件分发全部完成（测试用） */
  async drainDispatch(): Promise<void> {
    if (this.stopped || this.db.isClosed) return;
    await this.dispatchLoop();
  }

  private scheduleDispatch(): void {
    if (this.stopped || this.db.isClosed) return;
    if (this.dispatching) {
      this.dispatchQueued = true;
      return;
    }
    queueMicrotask(() => {
      void this.dispatchLoop();
    });
  }

  private scheduleRedispatch(at: number): void {
    if (this.stopped || this.db.isClosed || at >= this.redispatchAt) return;
    this.redispatchAt = at;
    scheduler.register({
      id: MAIL_REDISPATCH_JOB,
      owner: 'collab.mailbox',
      title: '重分发协作信箱收件',
      group: 'collab',
      lane: 'disk',
      cost: 'low',
      critical: true,
      schedule: { kind: 'once', at },
      run: () => {
        this.redispatchAt = Infinity;
        this.scheduleDispatch();
      },
    });
  }

  private async dispatchLoop(): Promise<void> {
    if (this.dispatching || this.stopped || this.db.isClosed) return;
    this.dispatching = true;
    try {
      do {
        this.dispatchQueued = false;
        for (const row of this.db.pendingMailIn()) {
          if (this.stopped || this.db.isClosed) return;
          const handler = this.handlers.get(row.type);
          if (!handler) continue;
          const head = this.deferred.get(row.task_id);
          if (head && head.id !== row.id) continue;
          if (head && head.at > Date.now()) {
            this.scheduleRedispatch(head.at);
            continue;
          }
          try {
            const mail = this.db.getMailIn(row.id);
            if (!mail || mail.processed_at != null) {
              this.deferred.delete(row.task_id);
              continue;
            }
            let payload: unknown;
            try { payload = JSON.parse(mail.payload); } catch { /* 非法载荷永久拒收 */ }
            const outcome = isObj(payload) ? await handler(mail, payload) : { error: '无效的邮件载荷 JSON' };
            if (outcome !== 'retry') {
              if (!this.db.isClosed && mail.processed_at == null) {
                this.db.markMailInProcessed(row.id, this.now(), outcome?.error ?? null);
              }
              this.deferred.delete(row.task_id);
              continue;
            }
            if (!head && !row.type.startsWith('task.')) {
              this.scheduleRedispatch(Date.now() + this.redispatchMs);
              continue;
            }
          } catch (e) {
            console.warn('[collab] 收件处理失败，稍后重试', row.id, errMsg(e));
          }
          if (this.stopped || this.db.isClosed) return;
          // 只暂扣失败任务的队头；新邮件触发的扫描也不能绕过退避。
          const attempts = (head?.attempts ?? 0) + 1;
          const delay = this.backoffMs[Math.min(attempts - 1, this.backoffMs.length - 1)] ?? 60_000;
          const at = Date.now() + Math.max(1, delay);
          this.deferred.set(row.task_id, { id: row.id, at, attempts });
          this.scheduleRedispatch(at);
        }
      } while (this.dispatchQueued && !this.stopped && !this.db.isClosed);
    } catch (e) {
      console.warn('[collab] 收件扫描失败，稍后重试', errMsg(e));
      this.scheduleRedispatch(Date.now() + this.redispatchMs);
    } finally {
      this.dispatching = false;
    }
  }

  private scheduleRetry(peer: string, delayMs: number): void {
    if (this.stopped || this.db.isClosed) return;
    const prev = this.retryJobs.get(peer);
    if (prev) scheduler.unregister(prev);
    const id = scheduler.upsertKeyed({
      id: MAIL_RETRY_JOB,
      owner: `peer:${peer}`,
      title: '重试协作信箱投递',
      group: 'collab',
      lane: 'network',
      cost: 'low',
      critical: true,
      schedule: { kind: 'once', at: Date.now() + Math.max(0, delayMs) },
      run: () => {
        scheduler.unregister(id);
        this.retryJobs.delete(peer);
        if (!this.stopped && !this.db.isClosed) return this.runPeerWorker(peer, false);
      },
    }, peer);
    this.retryJobs.set(peer, id);
  }

  private async runPeerWorker(peer: string, initialForce: boolean): Promise<void> {
    if (this.sendingPeers.has(peer)) return;
    this.sendingPeers.add(peer);
    let forceNow = initialForce;
    try {
      while (!this.stopped && !this.db.isClosed) {
        const row = this.db.nextPendingMailOutForPeer(peer);
        if (!row) break;

        const now = this.now();
        if (!forceNow && row.next_at > now) {
          this.scheduleRetry(peer, row.next_at - now);
          break;
        }
        forceNow = false;

        const outcome = await this.deliverOne(row);
        if (this.stopped || this.db.isClosed) break;

        if (outcome.kind === 'acked') {
          this.db.markMailOutAcked(row.id, this.now());
          const updated: MailOutRow = { ...row, acked_at: this.now(), last_error: null };
          for (const fn of this.deliveredListeners) {
            try {
              fn(updated);
            } catch { /* ignore */ }
          }
          continue;
        }

        if (outcome.kind === 'failed') {
          this.notifyFailed(this.markFailed(row, outcome.error), outcome.error);
          continue;
        }

        // retryable: 保持 FIFO 顺序，当前队头未确认前不发后续邮件
        const attempts = row.attempts + 1;
        const delay = this.backoffMs[Math.min(attempts - 1, this.backoffMs.length - 1)] ?? 60_000;
        const nextAt = this.now() + delay;
        this.db.markMailOutRetry(row.id, attempts, nextAt, outcome.error);
        if (this.pendingForceFlush.delete(peer)) {
          forceNow = true;
          continue;
        }
        this.scheduleRetry(peer, delay);
        break;
      }
    } finally {
      this.sendingPeers.delete(peer);
      if (this.pendingForceFlush.delete(peer) && !this.stopped && !this.db.isClosed) {
        this.flushPeer(peer, true);
      }
    }
  }

  private markFailed(row: MailOutRow, error: string): MailOutRow {
    const failedAt = this.now();
    // 永久失败与本机回执一起提交，避免断电或通知暂时失败丢失回执。回执自身不再生成回执。
    if (row.type === 'session.msg' || row.type === 'session.create.bound') {
      this.db.transaction(() => {
        this.db.markMailOutFailed(row.id, failedAt, error);
        this.receiveLocal(randomUUID(), 'session.msg.failed', row.task_id, row.turn, { msgId: row.id });
      });
    } else {
      this.db.markMailOutFailed(row.id, failedAt, error);
    }
    return { ...row, failed_at: failedAt, last_error: error };
  }

  private notifyFailed(row: MailOutRow, error: string): void {
    for (const fn of this.failedListeners) {
      try {
        fn(row, error);
      } catch { /* ignore */ }
    }
  }

  private serializeEnvelope(row: MailOutRow): string {
    let payloadObj: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (isObj(parsed)) payloadObj = parsed;
    } catch { /* empty */ }

    const envelope: MailEnvelope = {
      id: row.id,
      from: this.peers.selfName(),
      type: row.type,
      taskId: row.task_id,
      turn: row.turn,
      payload: payloadObj,
      createdAt: row.created_at,
    };
    return JSON.stringify(envelope);
  }

  private async deliverOne(
    row: MailOutRow,
  ): Promise<{ kind: 'acked' } | { kind: 'failed'; error: string } | { kind: 'retry'; error: string }> {
    if (row.type.startsWith('vault.')) {
      if (this.now() - row.created_at > VAULT_MAIL_TTL_MS) {
        return { kind: 'failed', error: MAIL_VAULT_EXPIRED_ERROR };
      }
      if (this.isSelfPeer(row.peer)) {
        return { kind: 'failed', error: '本机不自投 vault 邮件' };
      }
    }
    const sessionRemote = row.type.startsWith('session.create.') || row.type === 'session.msg.failed' || row.type === 'session.msg';
    if (this.isSelfPeer(row.peer)) {
      // 会话消息和回执的本机路径直接入箱，跨机发件不能因改名变成本机自投。
      if (sessionRemote) return { kind: 'retry', error: '远端消息目标与本机同名' };
      // 本机目标：直接入本机收件箱（与远端收件同一 receive），不走 HTTP / 来源 IP 校验
      let local: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.payload) as unknown;
        if (isObj(parsed)) local = parsed;
      } catch { /* empty */ }
      try {
        this.receiveLocal(row.id, row.type, row.task_id, row.turn, local);
        return { kind: 'acked' };
      } catch (e) {
        return { kind: 'retry', error: errMsg(e) };
      }
    }
    const resolved = this.peers.resolve(row.peer);
    const target = row.type.startsWith('task.') || sessionRemote ? taskTarget(row.peer, resolved) : resolved;
    if (!target?.url) {
      return { kind: 'retry', error: `机器 ${row.peer} 离线或未发现` };
    }
    const baseUrl = target.url.replace(/\/+$/, '');
    try {
      const res = await this.fetchFn(`${baseUrl}/api/collab/mail`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: this.serializeEnvelope(row),
        signal: AbortSignal.timeout(this.sendTimeoutMs),
      });
      if (res.status === 413) {
        return { kind: 'failed', error: MAIL_TOO_LARGE_ERROR };
      }
      if (res.status === 404) {
        return { kind: 'failed', error: MAIL_OLD_VERSION_ERROR };
      }
      if (res.status === 400) {
        return { kind: 'failed', error: MAIL_REJECTED_ERROR };
      }
      if (res.ok) {
        return { kind: 'acked' };
      }
      return { kind: 'retry', error: `HTTP ${res.status}` };
    } catch (e) {
      return { kind: 'retry', error: errMsg(e) };
    }
  }
}
