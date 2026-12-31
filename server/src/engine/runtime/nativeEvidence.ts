import { storageFor } from '../adapters/declarations.js';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { RecordData } from './store.js';
import { localOutput } from './outputCursor.js';

export type Evidence = 'present' | 'absent' | 'unknown';

const missing = (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  throw error;
};

/** null 表示已确认文件不存在，undefined 表示查不清 */
export async function nativeFile(row: RecordData, home: string): Promise<string | null | undefined> {
  const id = row.native?.id;
  if (!id || basename(id) !== id || !/^[\w-][\w.-]*$/.test(id)) return;
  const storage = storageFor(row.account.type);
  if (storage && 'file' in storage) return storage.file(join(home, 'sessions'), id).catch(missing);
}

// 原生历史是持久游标丢失时的兜底。限制到文件尾部，截断时只能证明存在，绝不能推断未投递。
const evidenceWindow = 2 * 1024 * 1024;

function assistantOutput(entry: any): boolean {
  const msg = entry.type === 'response_item' ? entry.payload : entry.message;
  if (msg?.role !== 'assistant' || msg.errorMessage || msg.stopReason === 'error' || localOutput(entry) || localOutput(msg)) return false;
  const nonempty = (value: unknown) => typeof value === 'string' && !!value.trim();
  if (nonempty(msg.content)) return true;
  return Array.isArray(msg.content) && msg.content.some((block: any) => block && !localOutput(block) && (
    ((block.type === 'text' || block.type === 'output_text') && nonempty(block.text)) ||
    (block.type === 'thinking' && nonempty(block.thinking)) ||
    (['tool_use', 'server_tool_use', 'toolCall'].includes(block.type) && nonempty(block.id) && nonempty(block.name))));
}

// 同一会话所有未确认尝试只读一次。只接受原生输入之后的独立新助手消息，不接受旧流同 ID 续写。
export async function nativeOutputEvidence(file: string, engine: string, groups: readonly (readonly string[])[]): Promise<string[]> {
  const targets = new Map<string, readonly string[]>();
  for (const group of groups) for (const id of group) targets.set(id, group);
  if (!targets.size) return [];
  const delivered = new Set<string>();
  const waiting = new Set<string>();
  const started = new Set<string>();
  let closedStream = false;
  const storage = storageFor(engine);
  const evidence = storage && 'evidence' in storage ? storage.evidence : undefined;
  const stable = await scanTail(file, (entry, clipped) => {
    if (entry.isSidechain) return;
    if (entry.subtype === 'compact_boundary' || entry.type === 'compaction' || entry.type === 'compacted') {
      waiting.clear();
      closedStream = true;
      return;
    }
    if (entry.isReplay || entry.isSynthetic || entry.parent_tool_use_id != null) return;
    const input = (id: unknown) => {
      const group = typeof id === 'string' && targets.get(id);
      if (group) for (const item of group) waiting.add(item);
      return !!group;
    };
    if (evidence) evidence(entry, input, { user: false, complete: false, found: false });
    else if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
      input(entry.payload.client_user_message_id ?? entry.payload.clientUserMessageId);
    } else if (entry.type === 'message' && entry.message?.role === 'user') input(entry.message.clientMessageId);
    const msg = entry.type === 'response_item' ? entry.payload : entry.message;
    if (msg?.role !== 'assistant') return;
    const key = msg.id ?? msg.responseId ?? entry.id ?? entry.uuid;
    // Claude 同一助手流可拆为多行。截断时须先看到前一条主流结束，不能拿第一段残流确认插话。
    const ambiguous = clipped && engine === 'claude' && !closedStream;
    if (msg.stop_reason && !localOutput(entry) && !localOutput(msg)) closedStream = true;
    if (!key || started.has(key)) return;
    started.add(key);
    if (ambiguous || !waiting.size || !assistantOutput(entry)) return;
    for (const id of waiting) delivered.add(id);
    waiting.clear();
  });
  return stable ? [...delivered] : [];
}

async function scanTail(file: string, visit: (entry: any, clipped: boolean) => void) {
  const handle = await open(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.size || (await handle.read(Buffer.alloc(1), 0, 1, before.size - 1)).buffer[0] !== 10) return false;
    const start = Math.max(0, before.size - evidenceWindow);
    let skip = start > 0;
    for await (const line of handle.readLines({ autoClose: false, start, end: before.size - 1 })) {
      if (skip) { skip = false; continue; }
      if (line.trim()) visit(JSON.parse(line), start > 0);
    }
    const after = await handle.stat();
    return before.size === after.size && before.mtimeMs === after.mtimeMs;
  } finally { await handle.close(); }
}

// 只认原生用户消息编号。请求编号未写入历史、压缩截断、末行残缺都不能证明没有投递。
// 一组消息同批投递，查到任一条就算整组已送达。
export async function nativeEvidence(file: string | undefined, engine: string, ids: readonly string[]): Promise<Evidence> {
  if (!file || !ids.length) return 'unknown';
  const wanted = (id: unknown) => typeof id === 'string' && ids.includes(id);
  try {
    const storage = storageFor(engine);
    const evidence = storage && 'evidence' in storage ? storage.evidence : undefined;
    const state = { user: false, complete: !!evidence, found: false };
    const stable = await scanTail(file, (entry, clipped) => {
        if (clipped || entry.subtype === 'compact_boundary' || entry.type === 'compaction') state.complete = false;
        if (evidence) evidence(entry, wanted, state);
        else if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
          if (wanted(entry.payload.client_user_message_id ?? entry.payload.clientUserMessageId)) state.found = true;
        } else if (entry.type === 'message' && entry.message?.role === 'user' && wanted(entry.message.clientMessageId)) state.found = true;
    });
    if (!stable) return 'unknown';
    return state.found ? 'present' : state.complete && state.user ? 'absent' : 'unknown';
  } catch { return 'unknown'; }
}
