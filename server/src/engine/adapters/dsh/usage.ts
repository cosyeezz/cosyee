import { open, opendir, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import type { EngineUsage } from '@cosyee/shared';
import { number } from '../acp/session.js';
import type { Json } from '../acp/rpc.js';

const decompress = promisify(zstdDecompress);
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const limit = 8 * 1024 * 1024;

async function locate(home: string, sid: string) {
  if (!/^[\w-]+$/.test(sid)) return;
  const root = path.join(home, 'sessions');
  const entries = await opendir(root).catch(() => null);
  if (!entries) return;
  for await (const entry of entries) {
    if (!entry.isDirectory()) continue;
    for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
      const file = path.join(root, entry.name, sid, name);
      if ((await stat(file).catch(() => null))?.isFile()) return file;
    }
  }
}

async function decode(buffer: Buffer) {
  let text = '';
  let start = buffer.indexOf(magic);
  while (start >= 0) {
    const next = buffer.indexOf(magic, start + 4);
    const bytes = await decompress(buffer.subarray(start, next < 0 ? undefined : next), { maxOutputLength: limit });
    text += bytes.toString();
    if (text.length > limit) return '';
    start = next;
  }
  return text;
}

/** 只读本轮追加的字节，避免把 resume 前已经结束的最后一轮当成刚落盘的数据。 */
export class DshUsage {
  private file?: string;
  private offset = 0;
  private named = new Set<string>();
  private anonymous: string[] = [];
  private mid?: string;
  constructor(private home: string, private id: string, private turn: string) {}

  async begin() {
    this.file = await locate(this.home, this.id);
    if (this.file) this.offset = (await stat(this.file)).size;
  }

  live(update: Json) {
    if (['agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate) && update.messageId) this.mid = update.messageId;
    if (update.sessionUpdate === 'tool_call' && this.mid && this.named.has(this.mid)) this.mid = undefined;
    if (update.sessionUpdate !== 'usage_update' || !(number(update.used) ?? 0)) return;
    if (this.mid) {
      if (this.named.has(this.mid)) return;
      this.named.add(this.mid);
      return 'dsh:' + this.mid;
    }
    const id = ['dsh', this.id, 'live', this.turn, this.anonymous.length + 1].join(':');
    this.anonymous.push(id);
    return id;
  }

  async settle(emit: (id: string, usage: Partial<EngineUsage>) => void, signal?: AbortSignal) {
    let previous = -1;
    for (let i = 0; i <= 10; i++) {
      if (i) await sleep(150, undefined, { signal });
      if (signal?.aborted) return;
      this.file ??= await locate(this.home, this.id);
      if (!this.file) continue;
      const size = (await stat(this.file)).size - this.offset;
      if (size <= 0 || size === previous && i < 10) continue;
      if (size > limit) return;
      previous = size;
      const h = await open(this.file, 'r');
      const data = Buffer.alloc(size);
      try {
        let read = 0;
        while (read < size) {
          const { bytesRead } = await h.read(data, read, size - read, this.offset + read);
          if (!bytesRead) break;
          read += bytesRead;
        }
      } finally { await h.close(); }
      const text = this.file.endsWith('.zstd') ? await decode(data).catch(() => '') : data.toString();
      let turn, ended = false;
      const exact = new Map<string, Json>();
      for (const line of text.split('\n')) {
        let event: Json;
        try { event = JSON.parse(line); } catch { continue; }
        const d = event?.data;
        if (!d) continue;
        if (event.type === 'turn/start') { turn = d.turn; ended = false; exact.clear(); }
        if (turn === undefined || d.turn !== turn) continue;
        if (event.type === 'turn/end') ended = true;
        if (event.type === 'assistant/message' && d.message?.id && d.usage) exact.set(d.message.id, d);
      }
      if (signal?.aborted) return;
      if ((!ended || !exact.size && (this.named.size || this.anonymous.length)) && i < 10) continue;
      let pos = 0;
      for (const [mid, d] of exact) {
        const id = this.named.has(mid) ? 'dsh:' + mid : this.anonymous[pos++] ?? 'dsh:' + mid;
        const u = d.usage;
        emit(id, { input: number(u.inputTokens), output: number(u.outputTokens), cacheRead: number(u.cacheReadTokens),
          cacheWrite: number(u.cacheWriteTokens), reasoning: number(u.reasoningTokens), estimated: false,
          ...(d.message.source?.model && { model: d.message.source.model }) });
      }
      return;
    }
  }
}
