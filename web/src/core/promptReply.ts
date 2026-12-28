import type { ClientMsg, PromptReply, ServerMsg } from '@cosyee/shared';

export type PromptReplyResultMsg = Extract<ServerMsg, { t: 'prompt.reply.result' }>;

export interface PendingPromptReply {
  sessionId: string;
  id: string;
  reply: PromptReply;
}

export interface PromptReplyHandlers {
  /** 当前选中的会话 id */
  currentSessionId: () => string | null;
  /** approve 成功后把指定会话切到 auto 模式（isCurrent=true 表示仍在当前会话） */
  onApproveOk: (sessionId: string, isCurrent: boolean) => void;
  /** 请求已失效且有可退回的文本时，填回输入框 */
  restoreText: (sessionId: string, text: string) => void;
  /** 顶部提示 */
  flash: (message: string) => void;
}

/** 从 PromptReply 提取用户输入文本（请求失效时放回输入框） */
export function promptReplyFallbackText(reply: PromptReply): string {
  if (reply.kind === 'intentCorrect') return reply.text.trim();
  if (reply.kind === 'revise') return reply.feedback.trim();
  if (reply.kind === 'answer') {
    const entries = Object.entries(reply.answers)
      .map(([q, a]) => [q.trim(), a.trim()] as const)
      .filter(([, a]) => a.length > 0);
    if (entries.length === 0) return '';
    if (entries.length === 1) return entries[0]![1];
    return entries.map(([q, a]) => (q ? `${q}：${a}` : a)).join('\n');
  }
  return '';
}

/**
 * 跟踪发出的 prompt.reply 请求，等待服务端 prompt.reply.result 回执后再执行后续副作用：
 * - approve 只有在收到 ok: true 后才切换配置到 auto；
 * - 收到 stale 时不切配置，把用户填写的文本（若有）退回输入框并弹出提示。
 */
export function createPromptReplyTracker(
  sendMsg: (msg: ClientMsg) => void,
  genReqId: () => string,
) {
  const pending = new Map<string, PendingPromptReply>();

  const send = (sessionId: string, id: string, reply: PromptReply): string => {
    const reqId = genReqId();
    pending.set(reqId, { sessionId, id, reply });
    sendMsg({ t: 'prompt.reply', sessionId, id, reply, reqId });
    return reqId;
  };

  const handleResult = (m: PromptReplyResultMsg, handlers: PromptReplyHandlers): void => {
    if (!m.reqId) return;
    const entry = pending.get(m.reqId);
    if (!entry || entry.sessionId !== m.sessionId || entry.id !== m.id) return;
    pending.delete(m.reqId);
    const isCurrent = handlers.currentSessionId() === m.sessionId;
    if (m.ok) {
      if (entry.reply.kind === 'approve') handlers.onApproveOk(m.sessionId, isCurrent);
      return;
    }
    const text = promptReplyFallbackText(entry.reply);
    if (text) handlers.restoreText(entry.sessionId, text);
    if (!isCurrent) return;
    if (text) {
      handlers.flash('这个请求已失效，内容已放回输入框');
    } else {
      handlers.flash('这个请求已失效');
    }
  };

  return {
    send, handleResult,
    disconnect(queued: ReadonlySet<string>) {
      for (const reqId of pending.keys()) if (!queued.has(reqId)) pending.delete(reqId);
    },
    forget(ids: ReadonlySet<string>) {
      for (const [reqId, entry] of pending) if (ids.has(entry.sessionId)) pending.delete(reqId);
    },
  };
}
