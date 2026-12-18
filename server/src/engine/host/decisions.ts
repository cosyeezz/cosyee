import type { Decision } from '@cosyee/shared';
import { cleanCompactFocus, precompactChecklist } from '../../claude/compactChecklist.js';
import { renderDecisions, type DecisionStore } from '../../claude/decisionStore.js';
import type { CosyeeToolCall, CosyeeToolResult } from '../contract.js';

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
  markCompacted(sessionId: string): void;
  resetCycle(sessionId: string): void;
  takeReminders(accountId: string, sessionId: string): string[];
  returnReminders(accountId: string, sessionId: string): void;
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
  const pendingReminders = new Set<string>();

  const record_decision: DecisionToolHandler = (call) => {
    if (call.subagent) {
      return text('record_decision 只能在主会话调用，不能在子代理中调用。', true);
    }
    const args = call.args ?? {};
    const hasText = args.text !== undefined;
    const hasAll = args.all !== undefined;
    if (hasText === hasAll) {
      return text('text 和 all 必须且只能传一个。', true);
    }
    if (hasText) {
      if (typeof args.text !== 'string') return text('text 必须是字符串', true);
      const res = store.append(call.sessionId, args.text, now());
      if (!res.ok) return text(res.error, true);
      onChange?.(call.sessionId, res.items, store.archivedCount(call.sessionId));
      return text(`已记录 ${res.count} 条。接着写回复，不必提及记录。`);
    }
    if (typeof args.all !== 'string') return text('all 必须是字符串', true);
    const res = store.replaceAll(call.sessionId, args.all, now());
    if (!res.ok) return text(res.error, true);
    onChange?.(call.sessionId, res.items, store.archivedCount(call.sessionId));
    return text(`已整理为 ${res.count} 条。`);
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
    const items = store.list(call.sessionId);
    return text(`${precompactChecklist(items)}\n\n完成后以一行状态结束本轮。`);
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
        return `${precompactChecklist(store.list(sessionId))}\n\n上下文已到压缩线，先执行清单，然后立刻调用 request_compaction 并结束本轮。`;
      }
      const items = store.list(sessionId);
      if (!items.length) return null;
      return renderDecisions(items, store.archivePath(sessionId)) || null;
    },
    markCompacted(sessionId: string) {
      checklistIssued.delete(sessionId);
      pendingReminders.add(sessionId);
    },
    resetCycle(sessionId: string) {
      checklistIssued.delete(sessionId);
    },
    takeReminders(_accountId: string, sessionId: string) {
      if (!pendingReminders.delete(sessionId)) return [];
      const items = store.list(sessionId);
      if (!items.length) return [];
      const rendered = renderDecisions(items, store.archivePath(sessionId));
      return rendered ? [rendered] : [];
    },
    returnReminders(_accountId: string, sessionId: string) {
      pendingReminders.add(sessionId);
    },
    snapshot(sessionId: string) {
      return { items: store.list(sessionId), archived: store.archivedCount(sessionId) };
    },
  };
}
