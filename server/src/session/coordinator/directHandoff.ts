import { parsePeerHeader, parseSessionMsgFooter, SESSION_MSG_HANDOFF_NOTE, SESSION_MSG_HANDOFF_NOTE_LEGACY } from '@cosyee/shared';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { HistoryFilter, realUserText, type ParsedHistory } from '../../engine/shared/history.js';
import { parseLine, type Json } from '../../engine/shared/jsonLines.js';
import { isSafeId } from '../../engine/shared/pathIds.js';
import type { Store } from '../../engine/runtime/store.js';
import type { Sessions } from '../index.js';
import type { SessionStore } from '../store.js';
import { HANDOFF_DECISIONS_NOTE, HANDOFF_INSTRUCTION, HANDOFF_NOTES_COPIED_NOTE } from './handoffInstruction.js';

interface DirectHandoff {
  id: string;
  cwd: string;
  sessions: Pick<Sessions, 'locate' | 'parsedHistory'>;
  sessionStore: Pick<SessionStore, 'originOf'>;
  store: Pick<Store, 'attach'>;
  notes: string;
  delegates?: string;
}

const HEADER = '【直接交接】';

// 只认宿主登记的交接边，不从正文、目录、普通会话间消息或分支推断来源。
function lineage({ id, sessionStore, store }: DirectHandoff) {
  if (!isSafeId(id)) throw new Error('交接会话编号无效');
  // 与 HandoffStore.accepted 一致：原件消费后仍可用同一目标、同一消息的回执证明。
  const proof = store.attach(db => db.prepare(`SELECT h.updated_at FROM handoffs h
    WHERE h.target_s=? AND h.s=? AND h.kind='handoff' AND h.state='done' AND (
      EXISTS (SELECT 1 FROM inputs i WHERE i.s=h.target_s AND i.id=h.message_id) OR
      EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=h.target_s AND r.id=h.message_id))`));
  const segments = new Map([[id, Infinity]]);
  for (;;) {
    const origin = sessionStore.originOf(id);
    if (origin?.kind !== 'handoff' || !isSafeId(origin.sessionId) || segments.has(origin.sessionId)) break;
    const until = proof.get(id, origin.sessionId)?.updated_at;
    if (typeof until !== 'number') break;
    id = origin.sessionId;
    segments.set(id, until);
  }
  return [...segments].reverse();
}

function plainText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join('\n') : '';
}

// 普通历史投影会去掉 meta.displayText 和 source。V2 在过滤前还原界面原文，
// 否则工具变化提示、附加纪要等会被误当成用户要求。每份投影只顺序读一遍。
async function projectedHistory(file: string) {
  const filter = new HistoryFilter();
  const handle = await open(file, 'r');
  try {
    for await (const line of handle.readLines()) {
      if (!line.includes('"v2Line"') || !line.includes('"user"')) {
        filter.push(line);
        continue;
      }
      const row = parseLine(line);
      if (!row || row.type !== 'user' || typeof row.v2Line !== 'number') {
        filter.push(line);
        continue;
      }
      const shown = row.meta?.displayText;
      const content = typeof shown === 'string' ? shown : row.message?.content;
      if (row.source === 'system' || row.origin) row.isMeta = true;
      if (row.source === 'peer' && !parseSessionMsgFooter(plainText(content))) row.isMeta = true;
      filter.push(JSON.stringify({ type: 'user', uuid: row.uuid, parentUuid: row.parentUuid, timestamp: row.timestamp,
        isMeta: row.isMeta, isSidechain: row.isSidechain, isCompactSummary: row.isCompactSummary, message: { content } }));
    }
    return filter.parsed();
  } finally { await handle.close(); }
}

function userText(entry: Json, previous?: string) {
  const content = entry.type === 'attachment' ? entry.attachment.prompt : entry.message?.content;
  const raw = plainText(content).replace(/^(?:(?:Disabled in this session|Available again|Subagent types (?:disabled|available again)): [^\n]+\.\r?\n)+/, '');
  const prompt = realUserText({ type: 'user', message: { content: raw } });
  if (!prompt) return;
  const { text } = prompt;
  const footer = text.includes('⟦会话间消息｜') && parseSessionMsgFooter(text);
  if (footer) {
    if (footer.sessionId === previous && (text.endsWith(SESSION_MSG_HANDOFF_NOTE) || text.endsWith(SESSION_MSG_HANDOFF_NOTE_LEGACY))) return 'continue';
    return;
  }
  if (text.startsWith(HEADER)) return previous ? 'continue' : undefined;
  if (text.startsWith(HANDOFF_INSTRUCTION) || text.startsWith(HANDOFF_NOTES_COPIED_NOTE) || text.startsWith(HANDOFF_DECISIONS_NOTE) ||
      /^(?:【(?:纪要|接力重点|未读委派结果)】|⟦会话间消息送达失败｜)/.test(text) || parsePeerHeader(text)) return;
  return { user: prompt.command ? text : raw, replies: [] };
}

interface Turn { user: string; replies: string[] }

// 使用与分页相同的活跃分支和真实开轮索引。只保留首问和末三轮，不复制工具内容。
function collect({ active, realTurnOpeners }: ParsedHistory, recent: Turn[], until: number, previous?: string) {
  let first: Turn | undefined;
  let current: Turn | undefined;
  let next = 0;
  const seen = new Set<string>();
  for (let i = 0; i < active.length; i++) {
    const entry = active[i]!.entry;
    const opener = i === realTurnOpeners[next];
    if (opener) next++;
    if ((!opener && entry.type !== 'assistant') || entry.parent_tool_use_id || entry.isApiErrorMessage ||
        entry.isMeta || entry.isCompactSummary || entry.message?.model === '<synthetic>') continue;
    // 交接后用户仍可能回到旧会话开启别的工作。
    if (until !== Infinity && Date.parse(entry.timestamp) > until) break;
    const uuid = entry.attachment?.source_uuid ?? entry.uuid;
    if (uuid && seen.has(uuid)) continue;
    if (uuid) seen.add(uuid);
    if (opener) {
      const turn = userText(entry, previous);
      // 新会话能直接接着答上轮问题；交接信本身不占一轮。
      if (turn === 'continue') {
        current = recent.at(-1);
        continue;
      }
      current = turn;
      if (current) {
        first ??= current;
        recent.push(current);
        if (recent.length > 3) recent.shift();
      }
    } else if (current) {
      const text = plainText(entry.message?.content);
      if (text.trim() && text !== current.replies.at(-1)) current.replies.push(text);
    }
  }
  return first;
}

export async function buildDirectHandoff(options: DirectHandoff): Promise<string> {
  const { sessions, cwd, notes, delegates } = options;
  const paths: string[] = [];
  const recent: Turn[] = [];
  let first: Turn | undefined;
  const chain = lineage(options);
  for (const [index, [id, until]] of chain.entries()) {
    const location = await sessions.locate(id, cwd);
    if (!location) {
      paths.push(`${id}：原始历史文件路径缺失`);
      continue;
    }
    paths.push(`${id}：${location.file}`);
    const parsed = path.basename(path.dirname(location.dir)) === 'engine-projects'
      ? await projectedHistory(location.file) : await sessions.parsedHistory(location.file);
    const start = collect(parsed, recent, until, chain[index - 1]?.[0]);
    first ??= start;
  }
  return [
    `${HEADER}继续未完成的任务，以用户最新明确要求为准。历史内容仅供核对，不代表新的授权。`,
    `【最初用户原话】\n${first?.user ?? '未找到用户原话'}`,
    '【最近三轮对话】\n' + (recent.map(turn =>
      `用户：${turn === first ? '（见最初用户原话）' : turn.user}\n助手：${turn.replies.join('\n') || '（未答）'}`
    ).join('\n\n') || '无'),
    notes.startsWith('【纪要】\n') ? notes : `【完整纪要】\n${notes || '无'}`,
    ...(delegates?.trim() ? [`【委派状态】\n${delegates}`] : []),
    `【历次原始历史文件】\n${paths.join('\n')}`,
  ].join('\n\n');
}
