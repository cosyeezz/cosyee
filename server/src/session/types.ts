import type {
  ConfigReceipt, Effort, SessionPatch, SessionPhase, MainEngineId, CompactTarget, CosyeeUserEvent, HandoffPref, QueueItem, QueueMode, SessionConfig, StopResetAction,
} from '@cosyee/shared';
import type { DrainReason } from '../claude/runnerTypes.js';
import type { SessionSpec } from '../engine/spec.js';

/** 失败说明直接给用户看，不含上游原文、网址、路径、密钥 */
export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string; code: 400 | 404 | 409 | 410 | 500 };

// ── 消息 ──

/** 暂扣原因。同一会话可同时有多个，全部解除才放行。env：等虚拟机环境 */
export type HoldReason = 'compact' | 'restart' | 'handoff' | 'switch' | 'env' | 'imported' | 'binding';

export interface IncomingMessage {
  /** 幂等键：同一编号重复受理只算一次，重启后仍有效 */
  messageId: string;
  sessionId: string;
  text: string;
  mode: QueueMode;
  opening?: { cwd: string; engine: MainEngineId; machine: string; accountId: string; isNew: boolean };
  /** 显式首发的不可改派目标，与可编辑的 config 分开保存。 */
  bound?: import('../collab/sessionMsg.js').SessionMsgDelivery['bound'] & { fingerprint: string };
  /** 发送时的会话配置 */
  config?: SessionConfig;
  origin?: CosyeeUserEvent['origin'];
  source?: CosyeeUserEvent['source'];
  /** 本机受理的外部业务输入，重启后仍可在普通停止记录下投递。 */
  external?: boolean;
  /** 无人值守消息不视为用户主动发送，不能解开导入暂扣 */
  auto?: true;
  /** 跨机消息的来源机器，本机不填 */
  machine?: string;
}

export interface Accepted {
  messageId: string;
  /** 之前已经受理过 */
  duplicate: boolean;
  held?: HoldReason[];
}

/** 本机和跨机消息的唯一受理口。只管消息本身，不决定何时启动、压缩、换号 */
export interface Mailbox {
  /** 先落库再返回 */
  accept(m: IncomingMessage): Promise<Accepted>;
  queue(sessionId: string): QueueItem[];
  /** 撤回成功时带回原文 */
  cancel(sessionId: string, messageId: string): Promise<Result<{ text: string }>>;
  sendNow(sessionId: string, messageId: string): Promise<Result>;
  hold(sessionId: string, reason: HoldReason): Promise<void>;
  release(sessionId: string, reason: HoldReason): Promise<void>;
  /** 投递结果不明时由用户决定，程序不自动重发 */
  resolve(sessionId: string, messageId: string, choice: 'resend' | 'discard' | 'confirm'): Promise<Result>;
}

// ── 执行 ──

/** 谁触发的。只用于记录和决定提示方式，不改变前置检查 */
export type Trigger =
  | { by: 'user' }
  | { by: 'tool'; sessionId: string }
  | { by: 'schedule'; jobId: string; machine?: string }
  | { by: 'peer'; machine: string }
  | { by: 'system'; reason: 'recovery' | 'retry' | 'idle' | 'context-threshold' | 'quota' | 'shutdown' | 'notification' | 'delegate-result' | 'evolve' | 'tab-search' | 'browser' | 'restart' };

export type { SessionPatch, ConfigReceipt };

export type StopDisposition = 'session' | 'unqueued' | 'interrupted' | 'ended' | 'other-turn' | 'unknown';
export type TurnOutcome = ({ status: 'success' } | { status: 'failed' | 'unknown'; error: string } | { status: 'cancelled' })
  & { lastText?: string };

export type SessionCommand = { sessionId: string } & (
  | { type: 'send'; message: Omit<IncomingMessage, 'sessionId'>; fallbackCwd?: string }
  | { type: 'stop'; messageId?: string }
  | { type: 'compact'; focus?: string; target?: CompactTarget }
  | { type: 'handoff'; choice: HandoffPref }
  | { type: 'switch-account'; account: string; model?: string; effort?: Effort; force?: boolean; run?: boolean }
  | { type: 'configure'; config: SessionPatch; cwd?: string }
  | { type: 'retry'; action: StopResetAction | 'now' | 'cancel'; target?: CompactTarget }
  | { type: 'resume' }
);

/** 每次受理有且只有一个结束结果，异步命令也一样 */
export type CommandResult =
  | { status: 'done'; newSessionId?: string; accepted?: Accepted; configured?: ConfigReceipt; stopped?: StopDisposition }
  | { status: 'failed'; error: string; code: 400 | 404 | 409 | 410 | 422 | 500 }
  | { status: 'cancelled' };

export interface DrainOutcome {
  sessions: Record<string, 'drained' | 'forced' | 'cancelled'>;
  timedOut: boolean;
}

/** 所有触发方的唯一执行口。前置检查只写在这里 */
export interface Coordinator {
  run(cmd: SessionCommand, by: Trigger): Promise<CommandResult>;
  state(sessionId: string): SessionPhase;
  /** 启动时调用一次 */
  recover(): Promise<void>;
  drainAll(reason: DrainReason): Promise<DrainOutcome>;
  dispose(): Promise<void>;
}

// ── 给任务协作（fleet 分支）的接口 ──

export interface HostSession {
  id: string;
  role?: string;
  cwd: string;
  phase: SessionPhase;
}

/** 由程序发起的会话。内部走 Coordinator，不另开执行通道 */
export type HostRunSpec = SessionSpec | {
  kind: 'automation'; sessionId?: string; cwd: string; model?: string; effort?: string;
  account: { type: string; machine?: string; accountId?: string }; boundAccount?: string;
  policy: { readOnly?: boolean }; title: string; number: number;
};

export interface HostSessions {
  /** 不带 sessionId 时新建；打开失败时没有会话编号。 */
  run(spec: HostRunSpec, text: string, o: { trigger: Trigger; messageId: string; signal?: AbortSignal;
    onSession?: (sessionId: string, accountId: string) => void | Promise<void> }): Promise<{ sessionId?: string; result: TurnOutcome }>;
  tell(sessionId: string, text: string, messageId: string): Promise<Accepted>;
  stop(sessionId: string, messageId?: string): Promise<CommandResult>;
  /** 结束占用，保留会话和历史 */
  release(sessionId: string): Promise<void>;
  busy(sessionId: string): boolean;
  find(sessionId: string): HostSession | null;
  list(filter?: { role?: string; parent?: string }): HostSession[];
}

/** 会话间消息，内部就是 Mailbox */
export interface HostMessaging {
  send(m: IncomingMessage): Promise<Accepted>;
  onMessage(cb: (m: IncomingMessage) => void): () => void;
}

export interface LocatedSession {
  file: string;
  dir: string;
}

export type TranscriptWrites = Pick<import('./transcripts.js').Transcripts,
  'titles' | 'fork' | 'importTitle' | 'appendTitle' | 'invalidateHistory'>;

export type SessionQueries = Pick<import('./index.js').Sessions,
  'list' | 'get' | 'pins' | 'deleted' | 'activity' | 'skillContent' | 'findCwd' | 'locate' | 'parsedHistory' | 'detail' | 'history' | 'usage' | 'subagent' | 'subagentCosts'>;
