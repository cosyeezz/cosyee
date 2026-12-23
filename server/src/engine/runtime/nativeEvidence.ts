import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { RecordData } from './store.js';

export type Evidence = 'present' | 'absent' | 'unknown';

const missing = (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  throw error;
};

/** null 表示已确认文件不存在，undefined 表示查不清 */
export async function nativeFile(row: RecordData, home: string): Promise<string | null | undefined> {
  const id = row.native?.id;
  if (!id || basename(id) !== id || !/^[\w-][\w.-]*$/.test(id)) return;
  const root = join(home, 'sessions');
  if (row.account.type === 'pi') {
    const file = join(root, id);
    return stat(file).then(info => (info.isFile() ? file : undefined), missing);
  }
  if (row.account.type !== 'codex') return;
  const names = await readdir(root, { recursive: true }).catch(missing);
  const paths = names?.filter(name => name.endsWith(`-${id}.jsonl`)) ?? [];
  if (!paths.length) return null;
  if (paths.length === 1) return join(root, paths[0]!);
}

// 只认原生用户消息编号。请求编号未写入历史、压缩截断、末行残缺都不能证明没有投递。
// 一组消息同批投递，查到任一条就算整组已送达。
export async function nativeEvidence(file: string | undefined, engine: string, ids: readonly string[]): Promise<Evidence> {
  if (!file || !ids.length) return 'unknown';
  const wanted = (id: unknown) => typeof id === 'string' && ids.includes(id);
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
        if (engine === 'claude') {
          // 插话写成附件，原消息编号在 source_uuid。
          if (wanted(entry.attachment?.source_uuid)) found = true;
          if (entry.type !== 'user') continue;
          if (typeof entry.uuid !== 'string') complete = false;
          if (wanted(entry.uuid)) found = true;
          users++;
        } else if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
          if (wanted(entry.payload.client_user_message_id ?? entry.payload.clientUserMessageId)) found = true;
        } else if (entry.type === 'message' && entry.message?.role === 'user' && wanted(entry.message.clientMessageId)) found = true;
      }
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return 'unknown';
      return found ? 'present' : complete && users ? 'absent' : 'unknown';
    } finally { await handle.close(); }
  } catch { return 'unknown'; }
}
