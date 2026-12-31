import { createHash } from 'node:crypto';
import type { QueueMode, ReplySource } from '@cosyee/shared';
import { pasteDigest } from '../pastes.js';
import type { Store } from '../engine/runtime/store.js';

// 分段数组保留路径占位、顺序及原文空白；引用编号属于被引用的目标，不是本次发送编号。
export function userDigest(text: string, mode: QueueMode, replies: readonly ReplySource[]) {
  const parts: string[] = [];
  let offset = 0;
  const known = new Map<string, string>();
  for (const match of text.matchAll(/@"([^"\r\n]+)"/g)) {
    const file = match[1];
    const digest = known.get(file) ?? pasteDigest(file);
    if (!digest) return;
    known.set(file, digest);
    parts.push(text.slice(offset, match.index), digest);
    offset = match.index + match[0].length;
  }
  parts.push(text.slice(offset));
  const refs = replies.map(r => [r.msgId, r.toolUseId, r.exact, r.prefix, r.suffix]);
  return createHash('sha256').update(JSON.stringify([mode, parts, refs])).digest('hex');
}

export function userDedup(store: Store) {
  return store.attach(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS recent_user_inputs(
      s TEXT NOT NULL, digest TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(s,digest));
      CREATE INDEX IF NOT EXISTS recent_user_time ON recent_user_inputs(at);
      CREATE TRIGGER IF NOT EXISTS recent_user_clear AFTER DELETE ON inputs
        WHEN NOT EXISTS(SELECT 1 FROM inputs WHERE s=OLD.s) BEGIN
          DELETE FROM recent_user_inputs WHERE s=OLD.s;
        END`);
    const find = db.prepare('SELECT at FROM recent_user_inputs WHERE s=? AND digest=?');
    const expire = db.prepare(`DELETE FROM recent_user_inputs WHERE rowid IN
      (SELECT rowid FROM recent_user_inputs WHERE at<? ORDER BY at LIMIT 16)`);
    const save = db.prepare('INSERT OR REPLACE INTO recent_user_inputs(s,digest,at) VALUES(?,?,?)');
    // 合并没有投递尝试。沿用终态墓碑和会话清理，不生成 inputs 或虚构开轮确认。
    const discard = db.prepare("INSERT INTO delivery_receipts(s,id,state) VALUES(?,?,'discarded')");
    const merged = db.prepare("SELECT 1 FROM delivery_receipts WHERE s=? AND id=? AND state='discarded' AND attempt IS NULL");
    return {
      merged: (s: string, id: string) => !!merged.get(s, id),
      // 与原件入队同一写事务，拒收或回滚不会推进窗口。
      check(s: string, id: string, digest: string, now: number) {
        const last = find.get(s, digest)?.at;
        if (typeof last === 'number' && now >= last && now - last <= 1000) {
          discard.run(s, id);
          return true;
        }
        expire.run(now - 1000);
        save.run(s, digest, now);
        return false;
      },
    };
  });
}
