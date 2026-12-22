import type { Decision } from '@cosyee/shared';
import { cleanCompactFocus, precompactChecklist } from '../../claude/compactChecklist.js';
import { renderDecisions, type DecisionStore } from '../../claude/decisionStore.js';
import { editFileHint, PRECOMPACT_PROMPT, RECORDED_REPLY, renderNotes, tidyReminder } from '../../notes/index.js';
import type { CosyeeToolCall, CosyeeToolResult } from '../contract.js';

type DecisionToolHandler = (call: CosyeeToolCall) => CosyeeToolResult;

export interface DecisionHostOptions {
  store: DecisionStore;
  now?: () => number;
  onChange?: (sessionId: string, items: Decision[], archived: number) => void;
  /** 压缩前后改用纪要定稿提示：压缩前一句话提醒，压缩后带回 notes.md 原文。统一压缩流程接入时打开 */
  notesPrompts?: boolean;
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

/** 兼容应用现用的压缩端口。首次只登记清单，不能提前让 advisor 在轮末发起压缩。 */
export function requestAppCompaction(
  host: DecisionHost, call: CosyeeToolCall,
  init: Pick<import('../../claude/runner.js').RunnerInit, 'compression' | 'advisor'>,
  onRequest?: () => void,
) {
  const result = host.request_compaction(call);
  if (result.isError) return result;
  const focus = host.takeCompactRequest(call.sessionId);
  if (focus === null) init.compression?.checklist();
  else {
    onRequest?.();
    if (init.compression) init.compression.request(focus);
    else init.advisor?.request(focus);
  }
  return result;
}

/** 纪要工具与压缩上下文的宿主处理器（只依赖 DecisionStore，不访问生产状态）。 */
export function createDecisionHost(options: DecisionHostOptions): DecisionHost {
  const { store, now = Date.now, onChange, notesPrompts = false } = options;
  const compactRequests = new Map<string, string>();
  const checklistIssued = new Set<string>();
  const pendingReminders = new Set<string>();

  const beforeText = (sessionId: string) => (notesPrompts ? PRECOMPACT_PROMPT : precompactChecklist(store.list(sessionId)));
  const afterText = (sessionId: string) => (notesPrompts
    ? renderNotes(store.notes.raw(sessionId))
    : renderDecisions(store.list(sessionId), store.archivePath(sessionId)));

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
    // 新链路先让模型整理，第二次提交的才是接力重点。
    if (!notesPrompts || checklistIssued.has(call.sessionId)) compactRequests.set(call.sessionId, focus);
    if (checklistIssued.has(call.sessionId)) {
      return text('Compaction scheduled. End your turn now with a one-line status.');
    }
    checklistIssued.add(call.sessionId);
    return text(`${beforeText(call.sessionId)}\n\n完成后以一行状态结束本轮。`);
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
        const text = beforeText(sessionId);
        return notesPrompts ? text : `${text}\n\n上下文已到压缩线，先执行清单，然后立刻调用 request_compaction 并结束本轮。`;
      }
      return afterText(sessionId) || null;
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
      const rendered = afterText(sessionId);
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
