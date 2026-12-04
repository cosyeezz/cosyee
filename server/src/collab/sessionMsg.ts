// 会话间消息（session_send）：会话 A 把一段文字发给本机或其他机器上的会话 B，立即返回消息 id，不等结果。
// 经持久化信箱（mail_out / mail_in）保证送达：本机直接走入箱逻辑，跨机走发件箱 → 对端 POST /api/collab/mail。
// 接收方分发 session.msg：先写 local_turn，再经 Manager 投递，投递成功才标已处理；永久失败给发送方会话插入失败通知。
import { randomUUID } from 'node:crypto';
import { appendSessionMsgFooter, sanitizeSessionMsgTitle } from '@cosyee/shared';
import { isSafeId, isSessionUuid } from '../paths.js';
import type { CollabDb, MailInRow, MailOutRow } from './db.js';
import type { Mailbox } from './mailbox.js';

export const SESSION_SEND_TOOL_NAME = 'session_send';
export const SESSION_SEND_FULL_NAME = 'mcp__cosyee__session_send';

/** 直接加载，不经 ToolSearch */
const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true };

export const SESSION_SEND_TOOL = {
  name: SESSION_SEND_TOOL_NAME,
  description: '把一条消息发给另一个 Cosyee 会话（本机或其他机器），立即返回消息 id，不等对方处理。',
  inputSchema: {
    type: 'object',
    properties: {
      session_id: { type: 'string', description: '目标会话的 sessionId' },
      machine: { type: 'string', description: '目标会话所在的机器名，本机不填' },
      message: {
        type: 'string',
        description: '要发给对方的完整内容。对方看不到本会话的上下文，结论和要求要写全。',
      },
      mode: {
        type: 'string',
        enum: ['steer', 'queue'],
        description:
          'steer（默认）：对方正在执行时插入当前这一轮，用于纠正或补充对方手上的任务；queue：对方当前任务结束后再执行，用于交给对方一件独立的事。',
      },
    },
    required: ['session_id', 'message'],
  },
  _meta: ALWAYS_LOAD,
};

export type SessionMsgMode = 'steer' | 'queue';

export type SessionSendResult = { ok: true; msgId: string } | { ok: false; error: string };

/** 工具成功返回的文本 */
export function sessionSendOkText(msgId: string): string {
  return `消息 id：${msgId}`;
}

/** 送达失败时插入发送方会话的通知 */
export function buildSessionMsgFailedNotice(o: { msgId: string; toSession: string; reason: string }): string {
  return `⟦会话间消息送达失败｜消息 id: ${o.msgId}｜目标 sessionId: ${o.toSession}｜原因：${o.reason}⟧`;
}

/** payload：session.msg */
export interface SessionMsgPayload {
  msgId: string;
  fromSession: string;
  fromMachine: string;
  fromTitle: string;
  toSession: string;
  text: string;
  mode: SessionMsgMode;
}

/** payload：session.msg.failed */
export interface SessionMsgFailedPayload {
  msgId: string;
  toSession: string;
  reason: string;
  fromSession: string;
}

export interface SessionMsgDelivery {
  toId: string;
  text: string;
  msgId: string;
  mode: 'next' | 'later';
  /** 通知类消息用 'system'，会话间消息用 'peer'（默认） */
  source?: 'peer' | 'system';
}

export interface SessionMsgManager {
  /** 返回 'ok' = 已写入 stdin / 已开始执行 / 已写入排队；'not_found' = 目标会话不存在；临时失败抛错 */
  deliverSessionMessage(p: SessionMsgDelivery): Promise<'ok' | 'not_found'>;
  /** 本机是否有这个会话（内存 cwd 或磁盘找得到） */
  sessionExists(id: string): Promise<boolean>;
}

export interface SessionMsgPeers {
  selfName(): string;
  resolve(nameOrAgent: string): { name: string } | undefined;
  refresh(force?: boolean): Promise<unknown>;
}

export interface SessionMessengerOptions {
  db: CollabDb;
  mailbox: Mailbox;
  peers: SessionMsgPeers;
  manager: SessionMsgManager;
  /** 发送方会话的标题（缓存值；没有返回空串） */
  titleOf: (sessionId: string) => string;
  log?: (msg: string) => void;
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

export class SessionMessenger {
  private readonly db: CollabDb;
  private readonly mailbox: Mailbox;
  private readonly peers: SessionMsgPeers;
  private readonly manager: SessionMsgManager;
  private readonly titleOf: (sessionId: string) => string;
  private readonly log: (msg: string) => void;
  private readonly unsubFailed: () => void;

  constructor(opts: SessionMessengerOptions) {
    this.db = opts.db;
    this.mailbox = opts.mailbox;
    this.peers = opts.peers;
    this.manager = opts.manager;
    this.titleOf = opts.titleOf;
    this.log = opts.log ?? ((m) => console.warn(`[session_send] ${m}`));
    this.mailbox.registerHandler('session.msg', (mail, payload) => this.handleMsg(mail, payload));
    this.mailbox.registerHandler('session.msg.failed', (mail, payload) => this.handleFailed(mail, payload));
    this.unsubFailed = this.mailbox.onDeliveryFailed((mail, error) => this.handleDeliveryFailed(mail, error));
  }

  dispose(): void {
    this.unsubFailed();
  }

  /** 工具入口：同步校验通过并写盘成功后立即返回消息 id，不等对方处理 */
  async send(fromSessionId: string, args: Record<string, unknown>): Promise<SessionSendResult> {
    const fail = (error: string): SessionSendResult => ({ ok: false, error });
    const toSession = typeof args.session_id === 'string' ? args.session_id.trim() : '';
    if (!toSession) return fail('session_id 不能为空');
    if (!isSafeId(toSession)) return fail('session_id 不合法');
    const message = typeof args.message === 'string' ? args.message : '';
    if (!message.trim()) return fail('message 不能为空');
    const modeRaw = args.mode;
    if (modeRaw !== undefined && modeRaw !== null && modeRaw !== 'steer' && modeRaw !== 'queue') {
      return fail('mode 只能是 steer 或 queue');
    }
    const mode: SessionMsgMode = modeRaw === 'queue' ? 'queue' : 'steer';
    const machineRaw = typeof args.machine === 'string' ? args.machine.trim() : '';
    const self = this.peers.selfName();
    const isLocal = !machineRaw || machineRaw.toLowerCase() === self.toLowerCase();

    let target: string | null = null;
    if (isLocal) {
      if (toSession === fromSessionId) return fail('不能把消息发给自己');
      if (!(await this.manager.sessionExists(toSession))) return fail(`目标会话不存在：${toSession}`);
    } else {
      let peer = this.peers.resolve(machineRaw);
      if (!peer) {
        try {
          await this.peers.refresh(true);
        } catch { /* 刷新失败按未知机器处理 */ }
        peer = this.peers.resolve(machineRaw);
      }
      if (!peer) return fail(`未知的协作机器：${machineRaw}`);
      target = peer.name;
    }

    const msgId = randomUUID();
    const payload: SessionMsgPayload = {
      msgId,
      fromSession: fromSessionId,
      fromMachine: self,
      fromTitle: sanitizeSessionMsgTitle(this.titleOf(fromSessionId) ?? ''),
      toSession,
      text: message,
      mode,
    };
    try {
      if (target === null) this.mailbox.receiveLocal(msgId, 'session.msg', msgId, 1, { ...payload });
      else this.mailbox.enqueue(target, 'session.msg', msgId, 1, { ...payload }, undefined, msgId);
    } catch (e) {
      return fail(`消息写入信箱失败：${errMsg(e)}`);
    }
    return { ok: true, msgId };
  }

  /** 接收方分发 session.msg */
  private async handleMsg(mail: MailInRow, raw: Record<string, unknown>): Promise<void | 'retry'> {
    const msgId = asStr(raw.msgId) || mail.id;
    const toSession = asStr(raw.toSession);
    const fromSession = asStr(raw.fromSession);
    const fromMachine = asStr(raw.fromMachine).trim() || mail.peer;
    const fromTitle = asStr(raw.fromTitle);
    const text = asStr(raw.text);
    const mode = raw.mode === 'queue' ? 'queue' : 'steer';

    if (!isSessionUuid(msgId) || !isSafeId(toSession) || !text.trim()) {
      const reason = '消息格式无效';
      await this.reportFailure(mail, { msgId, toSession, reason, fromSession });
      throw new Error(reason);
    }

    // 先写 local_turn（按 msg_id 幂等），历史接口据此在刷新后仍标 fromPeer
    this.db.insertLocalTurn({
      msg_id: msgId,
      session_id: toSession,
      origin: JSON.stringify({ machine: fromMachine, sessionId: fromSession, title: fromTitle }),
      created_at: Date.now(),
    });

    let outcome: 'ok' | 'not_found';
    try {
      outcome = await this.manager.deliverSessionMessage({
        toId: toSession,
        text: appendSessionMsgFooter(text, { title: fromTitle, machine: fromMachine, sessionId: fromSession }),
        msgId,
        mode: mode === 'queue' ? 'later' : 'next',
        source: 'peer',
      });
    } catch (e) {
      this.log(`投递给 ${toSession} 暂时失败，稍后重试：${errMsg(e)}`);
      return 'retry';
    }
    if (outcome === 'ok') return;
    const reason = `目标会话不存在：${toSession}`;
    await this.reportFailure(mail, { msgId, toSession, reason, fromSession });
    throw new Error(reason);
  }

  /** 来源机器收到 session.msg.failed：给发送方会话插入失败通知 */
  private async handleFailed(_mail: MailInRow, raw: Record<string, unknown>): Promise<void | 'retry'> {
    const notice = {
      msgId: asStr(raw.msgId),
      toSession: asStr(raw.toSession),
      reason: asStr(raw.reason) || '未知原因',
    };
    const fromSession = asStr(raw.fromSession);
    if (!isSafeId(fromSession)) return;
    const res = await this.notifySender(fromSession, notice);
    if (res === 'retry') return 'retry';
  }

  /** 发件箱里的 session.msg 永久失败（对端 404 版本过旧）：给发送方会话插入失败通知 */
  private handleDeliveryFailed(mail: MailOutRow, error: string): void {
    if (mail.type !== 'session.msg') return;
    let fromSession = '';
    let toSession = '';
    try {
      const p = JSON.parse(mail.payload) as unknown;
      if (isObj(p)) {
        fromSession = asStr(p.fromSession);
        toSession = asStr(p.toSession);
      }
    } catch { /* 载荷损坏：只能记日志 */ }
    if (!isSafeId(fromSession)) {
      this.log(`消息 ${mail.id} 送达失败且找不到发送方会话：${error}`);
      return;
    }
    void this.notifySender(fromSession, { msgId: mail.id, toSession, reason: error });
  }

  /** 接收方永久失败：本机来源直接通知发送方会话，跨机来源回发 session.msg.failed */
  private async reportFailure(mail: MailInRow, f: SessionMsgFailedPayload): Promise<void> {
    if (!isSafeId(f.fromSession)) {
      this.log(`消息 ${f.msgId} 送达失败且缺少发送方会话：${f.reason}`);
      return;
    }
    if (mail.peer.toLowerCase() === this.peers.selfName().toLowerCase()) {
      await this.notifySender(f.fromSession, f);
      return;
    }
    try {
      this.mailbox.enqueue(mail.peer, 'session.msg.failed', f.msgId, 1, { ...f });
    } catch (e) {
      this.log(`回发送达失败回执给 ${mail.peer} 失败：${errMsg(e)}`);
    }
  }

  private async notifySender(
    fromSession: string,
    n: { msgId: string; toSession: string; reason: string },
  ): Promise<'done' | 'retry'> {
    try {
      const res = await this.manager.deliverSessionMessage({
        toId: fromSession,
        text: buildSessionMsgFailedNotice(n),
        msgId: randomUUID(),
        mode: 'next',
        source: 'system',
      });
      if (res === 'not_found') this.log(`失败通知送不到发送方会话 ${fromSession}（会话不存在）：消息 ${n.msgId}，${n.reason}`);
      return 'done';
    } catch (e) {
      this.log(`失败通知送不到发送方会话 ${fromSession}：${errMsg(e)}`);
      return 'retry';
    }
  }
}
