import { createReadStream, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { DamagedRecord } from '../../engine/shared/persisted.js';
import type { RecoveryPorts } from './recovery.js';

// 只用于退役旧轮，不恢复工具、审批卡或权限。正文里提及工具名不是调用证据。
const retired = /^(?:mcp__cosyee__|mcp_cosyee_|cosyee__|cosyee[.:/])*(?:EnterPlanMode|ExitPlanMode|enter_plan_mode|exit_plan_mode)$/;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function trace(messages: readonly string[], since?: number, tool?: string) {
  const pending = new Set<string>();
  let uncertain = false;
  return {
    read(frame: unknown) {
      if (!object(frame) || typeof frame.type !== 'string') throw new DamagedRecord('历史帧损坏');
      if (frame.parent_tool_use_id != null || frame.isSidechain === true || !object(frame.message) || frame.message.parent_tool_use_id != null) return;
      const content = frame.message.content;
      if (frame.type === 'user' && (typeof frame.uuid === 'string' && messages.includes(frame.uuid) || (!messages.length &&
          (typeof content === 'string' || Array.isArray(content) && content.some(b => object(b) && b.type === 'text'))))) {
        pending.clear(); uncertain = false;
      }
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (!object(block) || block.parent_tool_use_id != null) continue;
        if (frame.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') pending.delete(block.tool_use_id);
        if (frame.type !== 'assistant' || block.type !== 'tool_use' || typeof block.name !== 'string' || !retired.test(block.name)) continue;
        const at = typeof frame.timestamp === 'string' ? Date.parse(frame.timestamp) : NaN;
        if (since !== undefined && at < since && block.id !== tool) continue;
        if (typeof block.id !== 'string' || !block.id.trim() || !object(block.input)) uncertain = true;
        else pending.add(block.id);
      }
    },
    unresolved: () => uncertain || pending.size > 0,
  };
}

function stamp(file: string) {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join(':');
}

// 冷启动逐会话流式核对。读到一半文件被替换或消失，不用不完整的历史签发续跑许可。
export function interruptedEvidence(p: RecoveryPorts, id: string, turn?: string) {
  const { store } = p.dual.local;
  const row = store.get(id);
  const dot = p.dots.getInflight?.(id);
  const receipt = !turn && store.receipts.hasPending(id) ? store.receipts.blocked(id)[0] : undefined;
  const detail = turn ? store.recoveryTurn(id, turn) : undefined;
  const messages = detail?.messageIds ?? (receipt ? [receipt.item.messageId] : []);
  if ((row?.account.type ?? p.sessionStore.knownEngineId(id)) !== 'claude') {
    if (!turn) return;
    const frames = trace(messages);
    for (const frame of store.turnFrames(id, turn)) frames.read(frame);
    return frames.unresolved;
  }
  const locate = () => p.sessions?.locateSync?.(row?.native?.id ?? id, row?.cwd ?? dot?.cwd, p.accountDir(id))?.file;
  const file = locate();
  if (!file) return () => !!locate();
  const frames = trace(messages, detail?.startedAt ?? receipt?.item.at, dot?.toolUseId);
  return (async () => {
    const before = stamp(file);
    const stream = createReadStream(file);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) if (line.trim()) frames.read(JSON.parse(line));
    } finally { lines.close(); stream.destroy(); }
    return () => frames.unresolved() || locate() !== file || stamp(file) !== before;
  })();
}
