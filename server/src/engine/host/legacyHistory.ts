import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import type { HistoryQuery } from '@cosyee/shared';
import {
  HistoryFilter, newScan, pickLastActive, pickTitle, scanLines, sliceHistoryPage,
  type HistoryPage, type Json, type ParsedHistory, type Scan,
} from '../../transcript.js';

export type LegacyLineIssue = 'invalid-line' | 'invalid-utf8' | 'incomplete-tail' | 'session-mismatch';

export interface LegacyHistory {
  version: string;
  sha256: string;
  createdAt: number;
  lastActiveAt: number;
  title: string;
  scan: Scan;
  parsed: ParsedHistory;
  /** 每类只记首次命中的物理行和总数。不能把历史正文带进诊断。 */
  issues: { code: LegacyLineIssue; line: number; count: number }[];
  page(query?: HistoryQuery): { version: string; unchanged?: true } & Partial<HistoryPage>;
}

export class LegacyReadError extends Error {
  constructor(readonly code: 'source-changed' | 'unsafe-path' | 'invalid-native') {
    super(code);
  }
}

// 与 Sessions.historyVersioned 一致，定位范围先按活动分支和 before 限定，再补齐真实提问轮。
function pageOf(parsed: ParsedHistory, q: HistoryQuery): Pick<HistoryPage, 'entries'> & Partial<HistoryPage> {
  const before = q.before !== undefined && Number.isFinite(q.before) && q.before > 0 ? Math.floor(q.before) : undefined;
  const target = q.locate;
  if (target) {
    const { active, realTurnOpeners } = parsed;
    const index = active.findIndex(({ line, entry }) =>
      (before === undefined || line < before) && (
        entry.uuid === target || entry.message?.id === target || entry.attachment?.source_uuid === target ||
        (Array.isArray(entry.message?.content) && entry.message.content.some((b: Json) =>
          b?.type === 'tool_use' && b.id === target))
      ));
    if (index < 0) return { entries: [] };
    let turns = 1;
    for (const opener of realTurnOpeners) {
      if (before !== undefined && active[opener].line >= before) break;
      if (opener > index) turns++;
    }
    return sliceHistoryPage(parsed, { turns, before });
  }
  if (q.turns !== undefined) {
    const turns = q.turns === 'all' ? 'all' : Math.min(200, Math.max(1, Math.floor(q.turns)));
    return sliceHistoryPage(parsed, { turns, before });
  }
  return sliceHistoryPage(parsed, { limit: Math.min(2000, Math.max(1, Math.floor(q.limit ?? 120))), before });
}

/** 只解析调用方已经核验并打开的描述符。按物理行拼完字节再解码，末行不要求换行。 */
export async function readLegacyHistory(file: FileHandle, id: string, signal?: AbortSignal): Promise<LegacyHistory> {
  signal?.throwIfAborted();
  const stat = await file.stat();
  signal?.throwIfAborted();
  const version = '6.' + stat.size + '.' + stat.mtimeMs;
  const hash = createHash('sha256');
  const filter = new HistoryFilter();
  const scan = newScan();
  const issues: LegacyHistory['issues'] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let line = 0;
  function report(code: LegacyLineIssue) {
    const old = issues.find(item => item.code === code);
    if (old) old.count++;
    else issues.push({ code, line, count: 1 });
  }
  function consume(bytes: Buffer, tail: boolean) {
    line++;
    let text: string;
    try {
      // 末行先保留未完的多字节序列。非法字节立即失败，只有截断的前缀会在结束解码时失败。
      text = tail ? decoder.decode(bytes, { stream: true }) : decoder.decode(bytes);
    } catch {
      report('invalid-utf8');
      return;
    }
    if (tail) {
      try {
        text += decoder.decode();
      } catch {
        report('incomplete-tail');
        return;
      }
    }
    // 物理行已经计数。只跳过 JSON 空白，不能把其他 Unicode 空白或 BOM 当成空行。
    if (/^[ \t\r\n]*$/.test(text)) return;
    if (text.endsWith('\r')) text = text.slice(0, -1);
    // JSON 已经闭合但结构非法时，换行与否不影响诊断。null 也是完整的 JSON 值。
    let row: Json | null;
    try {
      row = JSON.parse(text);
    } catch {
      report(tail ? 'incomplete-tail' : 'invalid-line');
      return;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.type !== 'string') {
      report('invalid-line');
      return;
    }
    if (row.sessionId !== undefined && row.sessionId !== id) {
      report('session-mismatch');
      return;
    }
    scanLines([text], scan);
    filter.push(text, line);
  }

  const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, stat.size));
  let carry: Buffer[] = [];
  for (let pos = 0; pos < stat.size;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - pos), pos);
    signal?.throwIfAborted();
    if (!bytesRead) throw new LegacyReadError('source-changed');
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      const part = chunk.subarray(start, end);
      if (carry.length) {
        carry.push(part);
        consume(Buffer.concat(carry), false);
        carry = [];
      } else consume(part, false);
      start = end + 1;
    }
    if (start < bytesRead) carry.push(Buffer.from(chunk.subarray(start)));
    pos += bytesRead;
    if (pos < stat.size) await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (carry.length) consume(Buffer.concat(carry), true);
  signal?.throwIfAborted();
  const parsed = filter.parsed();
  return {
    version, sha256: hash.digest('hex'), createdAt: stat.birthtimeMs,
    lastActiveAt: pickLastActive(scan.lastTs, stat.mtimeMs), title: pickTitle(scan, id), scan, parsed, issues,
    page(q = {}) {
      if (q.since === version && !q.locate && q.before === undefined) return { version, unchanged: true };
      if (q.turns === undefined && q.before === undefined && q.limit === undefined && q.locate === undefined) {
        return { version, entries: filter.result() };
      }
      return { version, ...pageOf(parsed, q) };
    },
  };
}
