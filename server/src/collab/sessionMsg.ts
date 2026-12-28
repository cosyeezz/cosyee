// 会话间消息（session_send）：会话 A 把一段文字发给本机或其他机器上的会话 B，立即返回消息 id，不等结果。
// 经持久化信箱（mail_out / mail_in）保证送达：本机直接走入箱逻辑，跨机走发件箱 → 对端 POST /api/collab/mail。
// 接收方分发 session.msg：先写 local_turn，再经 Manager 投递，投递成功才标已处理；永久失败给发送方会话插入失败通知。
import { createHash, randomUUID } from 'node:crypto';
import type { NoteFile } from '../notes/index.js';
import { appendSessionMsgFooter, isMainEffort, isMainEngineId, sanitizeSessionMsgTitle, type Effort, type HandoffChoice } from '@cosyee/shared';
import { isSafeId, isSessionUuid } from '../engine/shared/pathIds.js';
import type { CollabDb, MailInRow, MailOutRow } from './db.js';
import type { Mailbox, MailOutcome } from './mailbox.js';

export const SESSION_SEND_TOOL_NAME = 'session_send';
export const SESSION_SEND_FULL_NAME = 'mcp__cosyee__session_send';

/** 直接加载，不经 ToolSearch */
const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true };

export const SESSION_SEND_TOOL = {
  name: SESSION_SEND_TOOL_NAME,
  description:
    '把一条消息发给另一个 Cosyee 会话（本机或其他机器），立即返回消息 id，不等对方处理。不传 session_id 时新建一个会话并把这句作为它的第一条消息，返回文本里会给出新会话 id。',
  inputSchema: {
    type: 'object',
    properties: {
      session_id: {
        type: 'string',
        description: '目标会话的 sessionId；不填则新建一个会话，新会话 id 在返回文本里给出',
      },
      machine: { type: 'string', description: '目标会话所在的机器名，本机不填' },
      cwd: {
        type: 'string',
        description:
          '新建会话的工作目录（绝对路径）；不填时本机目标用你当前的工作目录，跨机目标用对端的协作工作空间。目标会话已存在时忽略',
      },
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
    required: ['message'],
  },
  _meta: ALWAYS_LOAD,
};

export type SessionMsgMode = 'steer' | 'queue';

export type SessionSendResult =
  | { ok: true; msgId: string; sessionId: string; created?: boolean }
  | { ok: false; error: string };

/** 工具成功返回的文本：已有会话只给消息 id；新建时一并给出新会话 id */
export function sessionSendOkText(r: { msgId: string; sessionId: string; created?: boolean }): string {
  if (r.created) return `消息 id：${r.msgId}；已新建会话，sessionId：${r.sessionId}`;
  return `消息 id：${r.msgId}`;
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
  /** 目标会话 id；create 为 true 时是发送方预先生成的新会话 id */
  toSession: string;
  /** true = 新建会话（发送方已生成 toSession），false / 缺省 = 发给已有会话 */
  create?: boolean;
  /** 新建会话的目录；缺省时本机目标用发送方会话目录、跨机目标用对端协作工作空间（发送方解析后写入） */
  cwd?: string;
  /** 旧版本机交接信件携带的新会话设置 */
  handoff?: HandoffChoice;
  text: string;
  notesBundle?: NoteFile[];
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
  verifyRecipient?: () => void;
  trigger?: import('../session/types.js').Trigger;
  notesBundle?: NoteFile[];
  toId: string;
  text: string;
  msgId: string;
  mode: 'next' | 'later';
  /** 通知类消息用 'system'，会话间消息用 'peer'（默认） */
  source?: 'peer' | 'system';
  /** 目标不存在时按普通会话新建的目录（空 = 不新建） */
  createCwd?: string;
  /** 交接任务：新建会话时绑定该账号并设模型 / 思考程度 */
  handoff?: HandoffChoice;
  /** 交接的原会话 id（只在本机交接新建时带） */
  handoffFrom?: string;
  /** 普通本机新建的发送方会话 id */
  sendFrom?: string;
}

export interface SessionMsgManager {
  sessionRecipient(original: string, msgId?: string): { id: string; accepted: boolean };
  /** 返回 'ok' = 信箱已受理或同编号已受理，不代表整轮完成；'not_found' = 目标会话不存在且没指定新建目录；'bad_cwd' = 新建目录不可用；临时失败抛错 */
  entries: { session(p: SessionMsgDelivery): Promise<'ok' | 'not_found' | 'bad_cwd'> };
  /** 本机是否有这个会话（内存 cwd 或磁盘找得到） */
  sessionExists(id: string): Promise<boolean>;
  /** 本机会话的工作目录（内存或磁盘记录；找不到返回 null） */
  cwdOfSession(id: string): Promise<string | null>;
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
  /** 本机协作工作空间：跨机新建会话且 payload 未给 cwd 时使用 */
  collabWorkspace: () => string;
  /** 其他机器经 session_send 新建会话成功时的回调（记录来源机器名） */
  onRemoteSessionCreated?: (sessionId: string, fromMachine: string) => void;
  log?: (msg: string) => void;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** payload.handoff 解析：账号和模型须是非空字符串，思考程度不合法时丢弃（后续由 Manager 再校验账号 / 模型） */
function parseHandoff(v: unknown): HandoffChoice | null {
  if (!isObj(v)) return null;
  const account = asStr(v.account);
  const model = asStr(v.model);
  if (!account || !model) return null;
  const out: HandoffChoice = { account, model };
  if (isMainEngineId(v.engine)) out.engine = v.engine;
  if (isMainEffort(out.engine ?? 'claude', v.effort)) out.effort = v.effort;
  return out;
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
  private readonly collabWorkspace: () => string;
  private readonly onRemoteSessionCreated?: (sessionId: string, fromMachine: string) => void;
  private readonly log: (msg: string) => void;
  private readonly unsubFailed: () => void;

  constructor(opts: SessionMessengerOptions) {
    this.db = opts.db;
    this.mailbox = opts.mailbox;
    this.peers = opts.peers;
    this.manager = opts.manager;
    this.titleOf = opts.titleOf;
    this.collabWorkspace = opts.collabWorkspace;
    this.onRemoteSessionCreated = opts.onRemoteSessionCreated;
    this.log = opts.log ?? ((m) => console.warn(`[session_send] ${m}`));
    this.mailbox.registerHandler('session.msg', (mail, payload) => this.handleMsg(mail, payload));
    this.mailbox.registerHandler('session.msg.failed', (mail, payload) => this.handleFailed(mail, payload));
    this.unsubFailed = this.mailbox.onDeliveryFailed((mail, error) => this.handleDeliveryFailed(mail, error));
  }

  dispose(): void {
    this.unsubFailed();
  }

  /** 只处理升级前已入箱的交接。 */
  legacyFailure?: (id: string, msgId: string, toId: string, error: unknown) => boolean;

  handoffText(id: string, text: string, toId: string, msgId: string) {
    const origin = { title: sanitizeSessionMsgTitle(this.titleOf(id) ?? ''), machine: this.peers.selfName(), sessionId: id };
    this.db.insertLocalTurn({ msg_id: msgId, session_id: toId, origin: JSON.stringify(origin), created_at: Date.now() });
    return appendSessionMsgFooter(text, origin, { handoff: true });
  }

  mailState(msgId: string): 'pending' | 'done' | { error: string } | undefined {
    if (this.db.getMailOut(msgId)) return 'done';
    const mail = this.db.getMailIn(msgId);
    return mail ? mail.processed_at === null ? 'pending' : mail.error ? { error: mail.error } : 'done' : undefined;
  }

  /** 工具入口：同步校验通过并写盘成功后立即返回消息 id，不等对方处理 */
  async send(fromSessionId: string, args: Record<string, unknown>): Promise<SessionSendResult> {
    const fail = (error: string): SessionSendResult => ({ ok: false, error });
    const toSession = typeof args.session_id === 'string' ? args.session_id.trim() : '';
    if (toSession && !isSafeId(toSession)) return fail('session_id 不合法');
    const message = typeof args.message === 'string' ? args.message : '';
    if (!message.trim()) return fail('message 不能为空');
    const modeRaw = args.mode;
    if (modeRaw !== undefined && modeRaw !== null && modeRaw !== 'steer' && modeRaw !== 'queue') {
      return fail('mode 只能是 steer 或 queue');
    }
    const mode: SessionMsgMode = modeRaw === 'queue' ? 'queue' : 'steer';
    const cwdRaw = typeof args.cwd === 'string' ? args.cwd.trim() : '';
    const machineRaw = typeof args.machine === 'string' ? args.machine.trim() : '';
    const self = this.peers.selfName();
    const isLocal = !machineRaw || machineRaw.toLowerCase() === self.toLowerCase();

    let target: string | null = null;
    const creating = !toSession;
    // 新建会话时发给对方的目录：本机不加 cwd 用发送方会话目录兜底，跨机不加 cwd 交给对方用协作工作空间
    let cwd: string | undefined;
    if (isLocal) {
      if (toSession) {
        if (toSession === fromSessionId) return fail('不能把消息发给自己');
        try {
          let { id } = this.manager.sessionRecipient(toSession);
          for (let checks = 0; ; checks++) {
            if (id === fromSessionId) return fail('不能把消息发给自己');
            if (checks >= 8) return fail('接收会话持续变化，请稍后重试');
            const exists = await this.manager.sessionExists(id);
            // 查目录期间可能又确认了交接，旧终点的成功和失败都不能替新终点作决定。
            const latest = this.manager.sessionRecipient(toSession).id;
            if (latest === id) {
              if (!exists) return fail(`目标会话不存在：${toSession}`);
              break;
            }
            id = latest;
          }
        } catch (e) { return fail(errMsg(e)); }
      } else {
        cwd = cwdRaw || (await this.manager.cwdOfSession(fromSessionId)) || '';
        if (!cwd) return fail('新建会话需要工作目录：给 cwd，或让发送方会话先有工作目录');
      }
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
      if (creating) cwd = cwdRaw || undefined;
    }

    const msgId = randomUUID();
    const newSessionId = creating ? randomUUID() : toSession;
    const payload: SessionMsgPayload = {
      msgId,
      fromSession: fromSessionId,
      fromMachine: self,
      fromTitle: sanitizeSessionMsgTitle(this.titleOf(fromSessionId) ?? ''),
      toSession: newSessionId,
      ...(creating ? { create: true } : {}),
      ...(cwd ? { cwd } : {}),
      text: message,
      mode,
    };
    try {
      if (target === null) this.mailbox.receiveLocal(msgId, 'session.msg', msgId, 1, { ...payload });
      else this.mailbox.enqueue(target, 'session.msg', msgId, 1, { ...payload }, undefined, msgId);
    } catch (e) {
      return fail(`消息写入信箱失败：${errMsg(e)}`);
    }
    return creating
      ? { ok: true, msgId, sessionId: newSessionId, created: true }
      : { ok: true, msgId, sessionId: toSession };
  }

  /** 接收方分发 session.msg */
  private async handleMsg(mail: MailInRow, raw: Record<string, unknown>): Promise<MailOutcome> {
    const msgId = asStr(raw.msgId) || mail.id;
    const toSession = asStr(raw.toSession);
    const fromSession = asStr(raw.fromSession);
    const fromMachine = asStr(raw.fromMachine).trim() || mail.peer;
    const fromTitle = asStr(raw.fromTitle);
    const text = asStr(raw.text);
    const mode = raw.mode === 'queue' ? 'queue' : 'steer';
    const creating = raw.create === true;
    const rawCwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : '';
    // 新建会话时缺 cwd = 对方用协作工作空间；给了就按它建，不可用则永久失败，不悄悄换目录
    const cwd = creating ? rawCwd || this.collabWorkspace() : rawCwd;
    const selfName = this.peers.selfName().toLowerCase();
    const isSelf = mail.peer.toLowerCase() === selfName;
    // 交接设置只信本机发来的：跨机消息不能指定本机新会话的账号 / 模型
    const handoff = creating && isSelf ? parseHandoff(raw.handoff) : null;

    if (!isSessionUuid(msgId) || !isSafeId(toSession) || !text.trim()) {
      const reason = '消息格式无效';
      await this.reportFailure(mail, { msgId, toSession, reason, fromSession });
      return { error: reason };
    }

    let outcome: 'ok' | 'not_found' | 'bad_cwd';
    try {
      const resolve = () => {
        const route = this.manager.sessionRecipient(toSession, msgId);
        if (isSelf && route.id === fromSession) throw new Error('不能把消息发给自己');
        if (route.id !== toSession && !isSelf && !this.peers.resolve(mail.peer)) throw new Error('发送方已无协作权限');
        return route;
      };
      const route = creating ? { id: toSession, accepted: false } : resolve();
      const actual = route.id;
      // 受理回执优先于链的最新终点，只有尚未受理的来信才允许更改预登记。
      if (route.accepted && this.db.hasLocalTurn(msgId)) return;
      this.db.insertLocalTurn({ msg_id: msgId, session_id: actual, created_at: Date.now(),
        origin: JSON.stringify({ machine: fromMachine, sessionId: fromSession, title: fromTitle, toSession, actual, mode }) });
      if (route.accepted) return;
      const verifyRecipient = () => {
        if (resolve().id !== actual) throw new Error('接收会话已变化，请重新寻址');
      };
      outcome = await this.manager.entries.session({
        toId: actual,
        ...(!creating ? { verifyRecipient } : {}),
        text: appendSessionMsgFooter(text, { title: fromTitle, machine: fromMachine, sessionId: fromSession }, handoff ? { handoff: true } : {}),
        msgId,
        mode: mode === 'queue' ? 'later' : 'next',
        source: 'peer',
        trigger: isSelf ? { by: 'tool', sessionId: fromSession } : { by: 'peer', machine: mail.peer },
        ...(creating ? { createCwd: cwd } : {}),
        ...(creating && !isSelf && Array.isArray(raw.notesBundle) ? { notesBundle: raw.notesBundle } : {}),
        ...(handoff ? { handoff } : {}),
        ...(creating && isSelf && isSafeId(fromSession)
          ? (handoff ? { handoffFrom: fromSession } : { sendFrom: fromSession })
          : {}),
      });
      if (outcome !== 'ok' && !creating) {
        const latest = resolve();
        if (latest.accepted) return;
        if (latest.id !== actual) return 'retry';
      }
    } catch (e) {
      if (handoff && this.legacyFailure?.(fromSession, msgId, toSession, e)) {
        await this.reportFailure(mail, { msgId, toSession, reason: errMsg(e), fromSession });
        return { error: errMsg(e) };
      }
      this.log(`投递给 ${toSession} 暂时失败，稍后重试：${errMsg(e)}`);
      return 'retry';
    }
    if (outcome === 'ok') {
      if (creating && !isSelf && fromMachine && fromMachine.toLowerCase() !== selfName) {
        try {
          this.onRemoteSessionCreated?.(toSession, fromMachine);
        } catch { /* 记录来源失败不影响消息投递 */ }
      }
      return;
    }
    const reason =
      outcome === 'bad_cwd' ? `工作目录不可用：${cwd}` : creating ? '新建会话失败' : `目标会话不存在：${toSession}`;
    await this.reportFailure(mail, { msgId, toSession, reason, fromSession });
    return { error: reason };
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
      // 失败通知受理后、来信标记前断电，重放必须沿用同一编号。
      const key = createHash('sha256').update(`session.msg.failed:${fromSession}:${n.msgId}`).digest('hex');
      const res = await this.manager.entries.session({
        toId: fromSession,
        text: buildSessionMsgFailedNotice(n),
        msgId: `${key.slice(0, 8)}-${key.slice(8, 12)}-5${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`,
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
