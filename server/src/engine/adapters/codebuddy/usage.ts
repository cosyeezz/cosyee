import { open, opendir, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EngineUsage } from '@cosyee/shared';
import { number } from '../acp/session.js';
import type { Json } from '../acp/rpc.js';
import { tokens } from './protocol.js';

const limit = 32 * 1024 * 1024;

async function locate(config: string, sid: string) {
  if (!/^[\w-]+$/.test(sid)) return;
  const root = path.join(config, 'projects');
  const entries = await opendir(root).catch(() => null);
  if (!entries) return;
  for await (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, sid + '.jsonl');
    if ((await stat(file).catch(() => null))?.isFile()) return file;
  }
}

export interface RecordedUsage {
  /** request：所属请求，同一轮的多次模型调用相同 */
  points: { id: string; usage: Partial<EngineUsage>; request?: string }[];
  /** 最近一次请求的真实占用；没有记录时不填 */
  contextTokens?: number;
}

/** 会话记录里的真实用量。接口上报的占用是本地估算，以这里为准。只读上次之后追加的行。 */
export class CodeBuddyLog {
  private file?: string;
  private offset = 0;
  private started = false;
  constructor(private config: string, private sid: string) {}

  /** 首次使用前定位到文件末尾，续接会话的旧用量不算进来。 */
  async begin() {
    if (this.started) return;
    this.file = await locate(this.config, this.sid);
    if (this.file) this.offset = (await stat(this.file)).size;
    this.started = true;
  }

  /** expected：接口已报过、应能在记录里找到的请求。写盘略晚时最多等 1 秒。 */
  async read(expected: Iterable<string>, signal?: AbortSignal): Promise<RecordedUsage> {
    const wanted = new Set(expected);
    const found = new Map<string, { usage: Partial<EngineUsage>; request?: string }>();
    let contextTokens: number | undefined;
    for (let i = 0; i <= 10; i++) {
      if (i) await sleep(100, undefined, { signal }).catch(() => {});
      if (signal?.aborted) break;
      for (const row of await this.rows()) {
        if (row.type === 'context-usage') {
          const used = number(row.contextTokens);
          if (used) contextTokens = used;
          continue;
        }
        if (row.type !== 'function_call' && !(row.type === 'message' && row.role === 'assistant')) continue;
        const data = row.providerData;
        if (!data?.messageId || !(number(data.rawUsage?.prompt_tokens) ?? 0)) continue;
        const id = 'codebuddy:' + this.sid + ':' + data.messageId;
        // 同一请求的多个工具调用各写一行，用量相同，只算一次。
        found.set(id, { usage: { ...tokens(data.rawUsage), ...(data.model && { model: data.model }) }, request: data.conversationRequestId });
      }
      if (!this.file) break;
      if (![...wanted].some(id => !found.has(id)) && (contextTokens !== undefined || !found.size)) break;
    }
    return { points: [...found].map(([id, value]) => ({ id, ...value })), contextTokens };
  }

  private async rows(): Promise<Json[]> {
    this.file ??= await locate(this.config, this.sid);
    if (!this.file) return [];
    const size = (await stat(this.file)).size - this.offset;
    if (size <= 0) return [];
    if (size > limit) {
      this.offset += size;
      return [];
    }
    const data = Buffer.alloc(size);
    const handle = await open(this.file, 'r');
    let length = 0;
    try {
      while (length < size) {
        const { bytesRead } = await handle.read(data, length, size - length, this.offset + length);
        if (!bytesRead) break;
        length += bytesRead;
      }
    } finally { await handle.close(); }
    // 末行可能还没写完，留到下次。
    const end = data.subarray(0, length).lastIndexOf(10) + 1;
    this.offset += end;
    return data.toString('utf8', 0, end).split('\n').flatMap(line => {
      try { return [JSON.parse(line) ?? {}]; } catch { return []; }
    });
  }
}
