import { open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { RecordData } from './store.js';

export async function nativeFile(row: RecordData, home: string) {
  const id = row.native?.id;
  if (!id || basename(id) !== id || !/^[\w-]+(?:\.jsonl)?$/.test(id)) return;
  const root = join(home, 'sessions');
  if (row.account.type === 'pi') return join(root, id);
  if (row.account.type !== 'codex') return;
  const paths = (await readdir(root, { recursive: true })).filter(name => name.endsWith(`-${id}.jsonl`));
  if (paths.length === 1) return join(root, paths[0]!);
}

// 只认原生用户消息编号。请求编号未写入历史、压缩截断、末行残缺都不能证明没有投递。
export async function nativeEvidence(file: string | undefined, engine: string, id: string): Promise<'present' | 'absent' | 'unknown'> {
  if (!file) return 'unknown';
  try {
    const handle = await open(file, 'r');
    try {
      const before = await handle.stat();
      if (!before.size || (await handle.read(Buffer.alloc(1), 0, 1, before.size - 1)).buffer[0] !== 10) return 'unknown';
      let users = 0, complete = engine === 'claude', found = false;
      for await (const line of handle.readLines({ autoClose: false })) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (entry.subtype === 'compact_boundary' || entry.type === 'compaction') complete = false;
        if (engine === 'claude' && entry.type === 'user') {
          if (typeof entry.uuid !== 'string') complete = false;
          if (entry.uuid === id) found = true;
          users++;
        } else if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
          if ((entry.payload.client_user_message_id ?? entry.payload.clientUserMessageId) === id) found = true;
        } else if (entry.type === 'message' && entry.message?.role === 'user' && entry.message.clientMessageId === id) found = true;
      }
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return 'unknown';
      return found ? 'present' : complete && users ? 'absent' : 'unknown';
    } finally { await handle.close(); }
  } catch { return 'unknown'; }
}
