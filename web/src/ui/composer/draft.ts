// 输入框草稿的本地存储：按会话分别保存正文与引用卡片，localStorage 不可用 / 写满时静默降级。
// 键：`cosyee.draft.<sessionId>`，值：JSON `{ v: 1, text, quotes, at }`。
// 首次加载时若存在旧版全局键 `cosyee.draft`（纯字符串），自动迁到当前会话并删除旧键；最多保留最近 50 个会话。
import type { ReplySource } from '@cosyee/shared';
import type { QuoteReply } from '../../core/quote';

/** 旧版全局草稿键（迁移用） */
export const DRAFT_KEY = 'cosyee.draft';
/** 按会话存储的草稿键前缀 */
export const DRAFT_PREFIX = 'cosyee.draft.';
/** 最多保留的会话草稿数（按 at 淘汰最旧的） */
export const DRAFT_MAX_SESSIONS = 50;
/** 内容变化后多久写入一次 */
export const DRAFT_DELAY_MS = 300;

export interface SessionDraft {
  v: 1;
  text: string;
  quotes: QuoteReply[];
  at: number;
}

export function draftKey(sessionId: string): string {
  return `${DRAFT_PREFIX}${sessionId}`;
}

function parseSource(raw: unknown): ReplySource | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.msgId !== 'string' || !o.msgId || typeof o.exact !== 'string' || !o.exact) return undefined;
  return {
    msgId: o.msgId,
    ...(typeof o.toolUseId === 'string' && o.toolUseId && o.toolUseId.length <= 200 ? { toolUseId: o.toolUseId } : {}),
    exact: o.exact,
    ...(typeof o.prefix === 'string' && o.prefix ? { prefix: o.prefix } : {}),
    ...(typeof o.suffix === 'string' && o.suffix ? { suffix: o.suffix } : {}),
  };
}

function parseQuotesList(raw: unknown): QuoteReply[] {
  if (!Array.isArray(raw)) return [];
  const out: QuoteReply[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.quote !== 'string' || !o.quote.trim() || typeof o.reply !== 'string') continue;
    const source = parseSource(o.source);
    out.push(source ? { quote: o.quote, reply: o.reply, source } : { quote: o.quote, reply: o.reply });
  }
  return out;
}

function parseDraft(raw: string | null): SessionDraft | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || o.v !== 1 || typeof o.text !== 'string') return null;
    const at = typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : 0;
    return { v: 1, text: o.text, quotes: parseQuotesList(o.quotes), at };
  } catch {
    return null;
  }
}

/** 超过上限时按 at 从旧到新淘汰（不删刚写入的 keepKey） */
function pruneDrafts(storage: Storage, keepKey: string): void {
  const entries: Array<{ key: string; at: number }> = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (!k || !k.startsWith(DRAFT_PREFIX)) continue;
    const parsed = parseDraft(storage.getItem(k));
    entries.push({ key: k, at: parsed?.at ?? 0 });
  }
  if (entries.length <= DRAFT_MAX_SESSIONS) return;
  entries.sort((a, b) => a.at - b.at);
  let excess = entries.length - DRAFT_MAX_SESSIONS;
  for (const e of entries) {
    if (excess <= 0) break;
    if (e.key === keepKey) continue;
    storage.removeItem(e.key);
    excess--;
  }
}

/** 若存在旧全局草稿，迁到当前会话（该会话无草稿时写入）并删除旧键 */
function migrateLegacy(storage: Storage, sessionId: string, now: number): void {
  const legacy = storage.getItem(DRAFT_KEY);
  if (legacy === null) return;
  const key = draftKey(sessionId);
  if (!legacy || storage.getItem(key) !== null) {
    storage.removeItem(DRAFT_KEY);
    return;
  }
  const payload: SessionDraft = { v: 1, text: legacy, quotes: [], at: now };
  storage.setItem(key, JSON.stringify(payload));
  storage.removeItem(DRAFT_KEY);
  pruneDrafts(storage, key);
}

/** 读取某个会话的草稿（首次调用时顺带迁移旧全局草稿） */
export function readSessionDraft(sessionId: string | null | undefined, now: number = Date.now()): { text: string; quotes: QuoteReply[] } {
  if (!sessionId) return { text: '', quotes: [] };
  try {
    const storage = window.localStorage;
    migrateLegacy(storage, sessionId, now);
    const parsed = parseDraft(storage.getItem(draftKey(sessionId)));
    return parsed ? { text: parsed.text, quotes: parsed.quotes } : { text: '', quotes: [] };
  } catch {
    return { text: '', quotes: [] };
  }
}

/** 写入某个会话的草稿；正文与引用都为空时清除 */
export function writeSessionDraft(
  sessionId: string | null | undefined,
  draft: { text: string; quotes?: readonly QuoteReply[] },
  now: number = Date.now(),
): void {
  if (!sessionId) return;
  try {
    const storage = window.localStorage;
    const key = draftKey(sessionId);
    const text = draft.text ?? '';
    const quotes = (draft.quotes ?? []).filter((q) => q.quote.trim() !== '');
    if (!text && quotes.length === 0) {
      storage.removeItem(key);
      return;
    }
    const payload: SessionDraft = { v: 1, text, quotes, at: now };
    storage.setItem(key, JSON.stringify(payload));
    pruneDrafts(storage, key);
  } catch {
    /* 隐私模式 / 配额：忽略 */
  }
}

/** 清除某个会话的草稿 */
export function clearSessionDraft(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  try {
    window.localStorage.removeItem(draftKey(sessionId));
  } catch {
    /* 隐私模式 / 配额：忽略 */
  }
}
