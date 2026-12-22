import { mkdir, open, stat, truncate } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fault, type EngineSession } from '../contract.js';
import { TranscriptStore } from '../kit/transcript.js';

// 只投影已经在 runtime 提交的帧。游标和帧同一行，不另写 checkpoint；旧行不参与计数。
type Row = Record<string, unknown>;
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('CONFLICT', '历史行损坏');
  return value as Row;
}

export class CodexProjection {
  readonly file: string;
  private parent: string | null = null;
  private cursor = 0;
  private size = 0;
  private loaded = false;
  private last?: string;
  constructor(private readonly session: EngineSession, private readonly cwd: string) {
    this.file = new TranscriptStore(session.sessionId, cwd).file;
  }

  private async scan(target?: string) {
    const file = await open(this.file, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    this.parent = null;
    this.cursor = this.size = 0;
    this.last = undefined;
    if (!file) return;
    try {
      const size = (await file.stat()).size;
      if (size && (await file.read(Buffer.alloc(1), 0, 1, size - 1)).buffer[0] !== 10) {
        throw fault('CONFLICT', '会话历史末行不完整，已暂停写入');
      }
      let cut: number | undefined;
      for await (const line of file.readLines()) {
        if (line.trim()) {
          const data = row(JSON.parse(line));
          if (data.uuid === target && target && data.v2Line) cut = this.size;
          if (typeof data.uuid === 'string' && data.type !== 'custom-title') this.parent = data.uuid;
          if (typeof data.v2Line === 'number') {
            if (data.v2Line !== ++this.cursor || typeof data.uuid !== 'string') throw fault('CONFLICT', '投影历史不连续');
            this.last = data.uuid;
          }
        }
        this.size += Buffer.byteLength(line) + 1;
      }
      // readLines 会去掉 CR，回退不能猜测偏移。
      if (target && this.size !== size) throw fault('CONFLICT', '历史换行格式不支持安全回退');
      this.size = size;
      return cut;
    } finally { await file.close(); }
  }

  async sync() {
    if (!this.loaded) { await this.scan(); this.loaded = true; }
    const pages: Row[][] = [];
    let before: number | undefined;
    let end = 0;
    for (;;) {
      const page = await this.session.history({ before, limit: 256 });
      const start = Number(page.range?.startLine ?? 1);
      if (!before) end = Number(page.range?.endLine ?? 0);
      if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end)) throw fault('CONFLICT', '历史范围异常');
      if (end < this.cursor || !page.entries.length && this.cursor) throw fault('CONFLICT', '历史版本已回退，请核对绑定');
      if (this.cursor >= start && row(page.entries[this.cursor - start]).uuid !== this.last) {
        throw fault('CONFLICT', '投影与会话分支不一致');
      }
      pages.push(page.entries.slice(Math.max(0, this.cursor - start + 1)).map(row));
      if (start <= Math.max(1, this.cursor)) break;
      if (before && start >= before) throw fault('CONFLICT', '历史分页异常');
      before = start;
    }
    // 首轮完成前也要能打开已登记的会话，包括驱动启动失败后重试。
    if (end === this.cursor && this.size) return;
    await mkdir(dirname(this.file), { recursive: true });
    const file = await open(this.file, 'a');
    try {
      if ((await file.stat()).size !== this.size) throw fault('CONFLICT', '历史已被其他写入者修改');
      for (const page of pages.reverse()) {
        const lines = page.map(data => {
          if (typeof data.uuid !== 'string') throw fault('CONFLICT', '历史帧缺少编号');
          const boundary = data.type === 'system' && data.subtype === 'compact_boundary';
          const entry = { ...data, v2Line: ++this.cursor, sessionId: this.session.sessionId, cwd: this.cwd,
            parentUuid: boundary ? null : this.parent, isSidechain: false,
            ...(boundary ? { logicalParentUuid: this.parent, compactMetadata: data.compact_metadata } : {}) };
          this.parent = this.last = data.uuid;
          return JSON.stringify(entry) + '\n';
        }).join('');
        await file.appendFile(lines);
        this.size += Buffer.byteLength(lines);
      }
    } catch (error) { this.loaded = false; throw error; }
    finally { await file.close(); }
  }

  async rewind(target: string) {
    await this.sync();
    const cut = await this.scan(target);
    if (cut === undefined) throw fault('INVALID_ARGUMENT', '缺少可回退的历史锚点');
    const result = await this.session.invoke('rewind', 'apply', { messageId: target });
    this.loaded = false;
    if ((await stat(this.file)).size !== this.size) throw fault('CONFLICT', '历史已变更，未截断');
    await truncate(this.file, cut);
    await this.sync();
    return result;
  }
}
