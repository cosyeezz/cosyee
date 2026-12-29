import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { fault, type CompactionSince } from '../contract.js';

type Entry = { type?: unknown; subtype?: unknown; timestamp?: unknown };

/** 引擎自己的 JSONL 里，since 之后有没有压缩完成的记录。读不出来就抛错，免得调用方再压一次 */
export async function compactedIn(file: string, since: CompactionSince, mark: string, match: (entry: Entry) => boolean): Promise<boolean> {
  const start = typeof since === 'number' ? since : since.at;
  let skip = typeof since === 'number' ? 0 : since.consumed;
  const input = createReadStream(file, { encoding: 'utf8' });
  const reader = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (!line.includes(mark)) continue;
      const entry = JSON.parse(line) as Entry;
      if (!match(entry)) continue;
      const at = Date.parse(String(entry.timestamp));
      if (Number.isNaN(at)) throw new Error('缺少时间');
      if (at === start && skip > 0) { skip--; continue; }
      if (at < start) continue;
      if (typeof since !== 'number') {
        since.onMatch?.({ at, consumed: at === start ? since.consumed + 1 : 1 });
      }
      return true;
    }
    return false;
  } catch {
    throw fault('ENGINE_UNAVAILABLE', '无法读取会话记录，不能确认是否已压缩');
  } finally {
    reader.close();
    input.destroy();
  }
}
