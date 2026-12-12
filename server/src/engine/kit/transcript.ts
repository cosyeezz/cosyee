import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cosyeeHome, encodeCwd, isSafeId } from '../../paths.js';
import { parseLine, type Json } from '../../transcript.js';

/** 一个活动会话持有一个 writer。按调用顺序串行落盘，重启和 fork 后接上原链。 */
export class TranscriptStore {
  readonly file: string;
  private parent: string | null = null;
  private pending?: Promise<void>;

  constructor(readonly sessionId: string, readonly cwd: string, private readonly includeLifecycle = false) {
    if (!isSafeId(sessionId)) throw new Error('会话 id 不合法');
    this.file = path.join(cosyeeHome(), 'engine-projects', encodeCwd(cwd), sessionId + '.jsonl');
  }

  private async resume() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const file = await fs.open(this.file, 'a+');
    try {
      for await (const line of file.readLines()) {
        const row = parseLine(line);
        if (row?.uuid && row.type !== 'custom-title') this.parent = row.uuid;
      }
    } finally {
      await file.close();
    }
  }

  append(msg: Json): Promise<void> {
    const boundary = msg.type === 'system' && msg.subtype === 'compact_boundary';
    const title = msg.type === 'custom-title';
    const lifecycle = this.includeLifecycle && (msg.type === 'result' || (msg.type === 'system' && msg.subtype === 'init'));
    if (!lifecycle && !title && !boundary && msg.type !== 'assistant' && msg.type !== 'user') {
      return this.pending ?? Promise.resolve();
    }
    const { session_id, ...fields } = msg;
    const uuid = msg.uuid ?? randomUUID();
    const timestamp = msg.timestamp ?? new Date().toISOString();
    this.pending = (this.pending ?? this.resume()).then(async () => {
      const row = title ? { type: msg.type, customTitle: msg.customTitle, sessionId: this.sessionId }
        : {
            ...fields, uuid, parentUuid: boundary ? null : this.parent, sessionId: this.sessionId,
            cwd: this.cwd, timestamp, isSidechain: false,
            ...(boundary ? { logicalParentUuid: this.parent, compactMetadata: msg.compact_metadata } : {}),
          };
      await fs.appendFile(this.file, JSON.stringify(row) + '\n');
      if (!title) this.parent = uuid;
    });
    return this.pending;
  }

  user(content: string | unknown[], uuid?: string) {
    return this.append({ type: 'user', uuid, message: { role: 'user', content } });
  }

  inject(content: string) {
    return this.append({ type: 'user', isMeta: true, message: { role: 'user', content } });
  }

  title(customTitle: string) {
    return this.append({ type: 'custom-title', customTitle });
  }
}
