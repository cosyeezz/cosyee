import type { ServerMsg, SessionConfig } from '@cosyee/shared';

interface Entry {
  sessionId: string;
  id: string;
  /** 输入框里的可编辑原文，不是改写后发给引擎的正文 */
  text: string;
  cwd: string;
  /** 新会话首条消息指定的执行账号 */
  account?: string;
  /** 发送时的引擎、模型和强度，会话退回草稿时一起恢复 */
  config?: SessionConfig;
  rejected: boolean;
}

const LIMIT = 100;
const keyOf = (sessionId: string, id: string) => sessionId + '\0' + id;

/** event / replay 里出现 cosyee_user，说明引擎已接收这条消息 */
function acceptedIds(m: ServerMsg): string[] {
  const events = m.t === 'event' ? [m.e] : m.t === 'replay' ? m.events : [];
  return events.flatMap((e) => {
    const v = e as { type?: unknown; id?: unknown } | null;
    return v?.type === 'cosyee_user' && typeof v.id === 'string' ? [v.id] : [];
  });
}

/**
 * 已发出、还不知道引擎收没收的原文，按会话和消息 id 记。只有服务端明确拒发才恢复；
 * 断线、通用 error、投递未确认和接收后执行失败都不恢复，否则用户可能重复发送。
 */
export function createRejectedSends(limit = LIMIT) {
  type Recovery = { sessionId: string; text: string; how: 'append' | 'replace'; rejected: true };
  const entries = new Map<string | symbol, Entry | Recovery>();
  const trim = () => {
    if (entries.size <= limit) return;
    const oldest = [...entries].find(([, e]) => !e.rejected) ?? [...entries][0]!;
    entries.delete(oldest[0]);
  };
  return {
    record(entry: Omit<Entry, 'rejected'>): void {
      if (!entry.text.trim()) return;
      entries.set(keyOf(entry.sessionId, entry.id), { ...entry, rejected: false });
      trim();
    },
    /** 主动撤回、回退和失效回复也可能要等对应输入框挂载。 */
    recover(sessionId: string, text: string, how: Recovery['how']) {
      entries.set(Symbol(), { sessionId, text, how, rejected: true });
      trim();
    },
    /** 处理一条服务端消息；刚被拒发时返回对应记录 */
    handle(m: ServerMsg): Entry | undefined {
      if (m.t === 'send.rejected') {
        const entry = entries.get(keyOf(m.sessionId, m.id));
        if (!entry || entry.rejected) return undefined;
        entry.rejected = true;
        return entry;
      }
      // 撤回已把原文放回输入框
      if (m.t === 'queue.cancelled') {
        if (m.ok) entries.delete(keyOf(m.sessionId, m.id));
        return undefined;
      }
      if (entries.size && (m.t === 'event' || m.t === 'replay')) {
        for (const id of acceptedIds(m)) entries.delete(keyOf(m.sessionId, id));
      }
      return undefined;
    },
    /** 把该会话被拒的原文按发送顺序写回；restore 返回 false（未挂载、禁用、输入法组合中）时留待下次 */
    flush(sessionId: string | null | undefined, restore: (sessionId: string, text: string, how?: Recovery['how']) => boolean): void {
      if (!sessionId || !entries.size) return;
      for (const [key, entry] of entries) {
        if (entry.sessionId !== sessionId || !entry.rejected) continue;
        if (!restore(sessionId, entry.text, 'how' in entry ? entry.how : undefined)) return;
        entries.delete(key);
      }
    },
    /** 原会话已不是该目录的新会话草稿：改为恢复到现有草稿 */
    move(entry: Entry, sessionId: string): void {
      if (!entries.delete(keyOf(entry.sessionId, entry.id))) return;
      entry.sessionId = sessionId;
      entries.set(keyOf(sessionId, entry.id), entry);
    },
    get size() { return entries.size; },
  };
}
