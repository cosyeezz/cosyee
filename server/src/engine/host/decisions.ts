import type { OrganizationBoundary } from '../../notes/store.js';
import type { Decision } from '@cosyee/shared';
import type { DecisionStore } from '../../claude/decisionStore.js';
import { APPEND_ONLY_ERROR, notesLocation, RECORDED_REPLY } from '../../notes/prompts.js';
import type { CosyeeToolCall, CosyeeToolResult } from '../contract.js';

type DecisionToolHandler = (call: CosyeeToolCall) => CosyeeToolResult;
/** Manager 在多个会话间共享宿主；写入目标必须来自登记上下文，而非工具调用。 */
type RecordDecisionHandler = (call: CosyeeToolCall, ownerSessionId: string) => CosyeeToolResult;

export interface DecisionHostOptions {
  store: DecisionStore;
  now?: () => number;
  onChange?: (sessionId: string, items: Decision[], archived: number) => void;
}

export interface DecisionHost {
  handlers: { record_decision: RecordDecisionHandler; organize_decision: RecordDecisionHandler; request_compaction: DecisionToolHandler };
  record_decision: RecordDecisionHandler;
  organize_decision: RecordDecisionHandler;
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
  const compactRequests = new Set<string>();
  // 未提交的快照只属于本宿主和本轮；限制未完成读取占用的内存。
  const reads = new Map<string, { turnId?: string; boundary: OrganizationBoundary }>();

  const record_decision: RecordDecisionHandler = (call, ownerSessionId) => {
    if (!ownerSessionId || call.sessionId !== ownerSessionId) return text('纪要会话归属不符', true);
    if (call.subagent) {
      return text('record_decision 只能在主会话调用，不能在子代理中调用。', true);
    }
    const args = call.args ?? {};
    if (Object.keys(args).some(key => key !== 'text')) return text(APPEND_ONLY_ERROR, true);
    if (typeof args.text !== 'string') return text('text 必须是字符串', true);
    if (/[\r\n\u2028\u2029]|[。！？!?]\s*[^。！？!?\s」』”’）)\]]|\.\s+\S/.test(args.text)) {
      return text('每次只能追加一句纪要。', true);
    }
    const res = store.append(ownerSessionId, args.text, now());
    if (!res.ok) return text(res.error, true);
    const remind = store.notes.takeTidyReminder(ownerSessionId, res.items);
    onChange?.(ownerSessionId, res.items, store.archivedCount(ownerSessionId));
    return text(remind ? `${RECORDED_REPLY}\n纪要已超过 2000 字，请使用 organize_decision 工具读取并整理纪要。` : RECORDED_REPLY);
  };

  const organize_decision: RecordDecisionHandler = (call, ownerSessionId) => {
    if (!ownerSessionId || call.sessionId !== ownerSessionId) return text('纪要会话归属不符', true);
    if (call.subagent) return text('organize_decision 只能在主会话调用，不能在子代理中调用。', true);
    const args = call.args ?? {};
    const { turnId } = call;
    if (args.action === 'read' && Object.keys(args).every(key => key === 'action')) {
      const first = reads.get(ownerSessionId);
      reads.delete(ownerSessionId);
      try {
        const snapshot = store.notes.readForOrganization(ownerSessionId, first?.turnId === turnId ? first?.boundary : undefined);
        if (reads.size >= 128) reads.delete(reads.keys().next().value!);
        reads.set(ownerSessionId, { turnId, boundary: snapshot.boundary });
        return text(snapshot.text);
      } catch {
        return text('纪要已变化或读取失败，请核对原件后重新读取。', true);
      }
    }
    if (args.action !== 'organize' || Object.keys(args).some(key => key !== 'action' && key !== 'text') ||
        typeof args.text !== 'string' || !args.text.trim()) return text('请用 action: read 读取，或用 action: organize 和 text 提交完整简短纪要。', true);
    const snapshot = reads.get(ownerSessionId);
    if (!snapshot || snapshot.turnId !== turnId) return text('请先用 action: read 读取本轮纪要。', true);
    reads.delete(ownerSessionId);
    const result = store.notes.organize(ownerSessionId, snapshot.boundary, args.text, now());
    if (!result.ok) return text(result.error, true);
    onChange?.(ownerSessionId, result.items, store.archivedCount(ownerSessionId));
    return text('已整理，继续');
  };

  const request_compaction: DecisionToolHandler = (call) => {
    if (call.subagent) {
      return text('request_compaction can only be called from the main conversation, not from a subagent.', true);
    }
    if (Object.keys(call.args ?? {}).length) return text('request_compaction 不接受参数。', true);
    compactRequests.add(call.sessionId);
    return text('压缩请求已受理，将在安全点压缩。请结束本轮。');
  };

  return {
    handlers: { record_decision, organize_decision, request_compaction },
    record_decision,
    organize_decision,
    request_compaction,
    takeCompactRequest(sessionId: string) {
      return compactRequests.delete(sessionId) ? '' : null;
    },
    compactContext({ sessionId, phase, recordAllowed }) {
      if (phase !== 'after' || recordAllowed !== true) return null;
      const path = store.notes.filePath(sessionId);
      return path ? notesLocation(path) : null;
    },
    resetCycle(sessionId) { reads.delete(sessionId); },
    snapshot(sessionId: string) {
      return { items: store.list(sessionId), archived: store.archivedCount(sessionId) };
    },
  };
}
