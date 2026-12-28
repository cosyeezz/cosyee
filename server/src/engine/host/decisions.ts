import type { Decision } from '@cosyee/shared';
import type { DecisionStore } from '../../claude/decisionStore.js';
import { editFileHint, PRECOMPACT_PROMPT, RECORDED_REPLY, tidyReminder } from '../../notes/index.js';
import type { CosyeeToolCall, CosyeeToolResult } from '../contract.js';

export function cleanCompactFocus(focus: string): string {
  return focus.replace(/\s+/g, ' ').trim();
}

type DecisionToolHandler = (call: CosyeeToolCall) => CosyeeToolResult;

export interface DecisionHostOptions {
  store: DecisionStore;
  now?: () => number;
  onChange?: (sessionId: string, items: Decision[], archived: number) => void;
}

export interface DecisionHost {
  handlers: { record_decision: DecisionToolHandler; request_compaction: DecisionToolHandler };
  record_decision: DecisionToolHandler;
  request_compaction: DecisionToolHandler;
  takeCompactRequest(sessionId: string): string | null;
  compactContext(q: { sessionId: string; phase: 'before' | 'after' }): string | null;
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
  const checklistIssued = new Set<string>();

  const afterText = (sessionId: string) => `【纪要】执行前先读完本会话核心纪要 ${JSON.stringify(store.notes.filePath(sessionId).replaceAll('\\', '/'))}，包括分界线下未整理追加。按需读取同目录 #<id> 对应的 <id>.md 详情。若从未记录则沿用已有背景；应有记录却不可读时说明缺口，不猜测。`;

  const record_decision: DecisionToolHandler = (call) => {
    if (call.subagent) {
      return text('record_decision 只能在主会话调用，不能在子代理中调用。', true);
    }
    const args = call.args ?? {};
    // 整理改由模型直接编辑文件；沿用旧工具定义的模型传 all 时告诉它文件在哪
    if (args.all !== undefined) return text(editFileHint(store.notes.prepare(call.sessionId).file), true);
    if (typeof args.text !== 'string') return text('text 必须是字符串', true);
    const res = store.append(call.sessionId, args.text, now());
    if (!res.ok) return text(res.error, true);
    onChange?.(call.sessionId, res.items, store.archivedCount(call.sessionId));
    const count = store.notes.takeTidyReminder(call.sessionId);
    return text(count === null ? RECORDED_REPLY : `${RECORDED_REPLY}\n\n${tidyReminder(count)}`);
  };

  const request_compaction: DecisionToolHandler = (call) => {
    if (call.subagent) {
      return text('request_compaction can only be called from the main conversation, not from a subagent.', true);
    }
    const args = call.args ?? {};
    const focus = typeof args.focus === 'string' ? cleanCompactFocus(args.focus) : '';
    compactRequests.set(call.sessionId, focus);
    if (checklistIssued.has(call.sessionId)) {
      return text('Compaction scheduled. End your turn now with a one-line status.');
    }
    checklistIssued.add(call.sessionId);
    return text(`${PRECOMPACT_PROMPT}\n\n完成后以一行状态结束本轮。`);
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
    compactContext({ sessionId, phase }) {
      if (phase === 'before') {
        checklistIssued.add(sessionId);
        return PRECOMPACT_PROMPT;
      }
      return afterText(sessionId) || null;
    },
    resetCycle(sessionId: string) {
      checklistIssued.delete(sessionId);
    },
    snapshot(sessionId: string) {
      return { items: store.list(sessionId), archived: store.archivedCount(sessionId) };
    },
  };
}
