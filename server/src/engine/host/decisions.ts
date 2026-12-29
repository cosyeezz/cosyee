import type { Decision } from '@cosyee/shared';
import type { DecisionStore } from '../../claude/decisionStore.js';
import { APPEND_ONLY_ERROR, notesLocation, RECORDED_REPLY } from '../../notes/prompts.js';
import type { CosyeeToolCall, CosyeeToolResult } from '../contract.js';

export function cleanCompactFocus(focus: string): string {
  return focus.replace(/\s+/g, ' ').trim();
}

type DecisionToolHandler = (call: CosyeeToolCall) => CosyeeToolResult;
/** Manager 在多个会话间共享宿主；写入目标必须来自登记上下文，而非工具调用。 */
type RecordDecisionHandler = (call: CosyeeToolCall, ownerSessionId: string) => CosyeeToolResult;

export interface DecisionHostOptions {
  store: DecisionStore;
  now?: () => number;
  onChange?: (sessionId: string, items: Decision[], archived: number) => void;
}

export interface DecisionHost {
  handlers: { record_decision: RecordDecisionHandler; request_compaction: DecisionToolHandler };
  record_decision: RecordDecisionHandler;
  request_compaction: DecisionToolHandler;
  takeCompactRequest(sessionId: string): string | null;
  compactContext(q: { sessionId: string; phase: 'before' | 'after'; recordAllowed?: boolean }): string | null;
  resetCycle(sessionId: string): void;
  snapshot(sessionId: string): { items: Decision[]; archived: number };
}

const text = (value: string, isError = false): CosyeeToolResult => ({
  content: [{ type: 'text', text: value }],
  ...(isError ? { isError: true } : {}),
});

/** 纪要工具与压缩上下文的宿主处理器（只依赖 DecisionStore，不访问生产状态）。 */
export function createDecisionHost(options: DecisionHostOptions): DecisionHost {
  const { store, now = Date.now, onChange } = options;
  const compactRequests = new Map<string, string>();

  const record_decision: RecordDecisionHandler = (call, ownerSessionId) => {
    if (!ownerSessionId || call.sessionId !== ownerSessionId) return text('纪要会话归属不符', true);
    if (call.subagent) {
      return text('record_decision 只能在主会话调用，不能在子代理中调用。', true);
    }
    const args = call.args ?? {};
    if (Object.keys(args).some(key => key !== 'text')) return text(APPEND_ONLY_ERROR, true);
    if (typeof args.text !== 'string') return text('text 必须是字符串', true);
    const res = store.append(ownerSessionId, args.text, now());
    if (!res.ok) return text(res.error, true);
    onChange?.(ownerSessionId, res.items, store.archivedCount(ownerSessionId));
    return text(RECORDED_REPLY);
  };

  const request_compaction: DecisionToolHandler = (call) => {
    if (call.subagent) {
      return text('request_compaction can only be called from the main conversation, not from a subagent.', true);
    }
    const args = call.args ?? {};
    const focus = typeof args.focus === 'string' ? cleanCompactFocus(args.focus) : '';
    compactRequests.set(call.sessionId, focus);
    return text('压缩请求已受理，将在安全点压缩。请结束本轮。');
  };

  return {
    handlers: { record_decision, request_compaction },
    record_decision,
    request_compaction,
    takeCompactRequest(sessionId: string) {
      const focus = compactRequests.get(sessionId);
      if (focus === undefined) return null;
      compactRequests.delete(sessionId);
      return focus;
    },
    compactContext({ sessionId, phase, recordAllowed }) {
      if (phase !== 'after' || recordAllowed !== true) return null;
      const path = store.notes.filePath(sessionId);
      return path ? notesLocation(path) : null;
    },
    // 兼容既有轮末回调；不再维护清单状态，也不清除尚未取走的请求。
    resetCycle() {},
    snapshot(sessionId: string) {
      return { items: store.list(sessionId), archived: store.archivedCount(sessionId) };
    },
  };
}
