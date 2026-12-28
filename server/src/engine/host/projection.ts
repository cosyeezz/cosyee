import { mkdir, open, stat, truncate, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DeliveryLane } from '../runtime/deliveryLane.js';
import { fault, type EngineSession } from '../contract.js';
import { TranscriptStore } from '../kit/transcript.js';

// 只投影已经在 runtime 提交的帧。游标和帧同一行，不另写 checkpoint；旧行不参与计数。
// 文件和引擎库对不上时以引擎库为准：回退后或断电后截到共同部分再补写。
type Row = Record<string, unknown>;
interface Line { uuid: string; start: number }
/** 回退已提交、文件还没截断的标记 */
export interface PendingCut { pending(): boolean; done(): void; projectionId?: string }

function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('CONFLICT', '历史行损坏');
  return value as Row;
}

/** 最后一个换行之后的位置 */
async function lineEnd(file: FileHandle, size: number): Promise<number> {
  const chunk = Buffer.alloc(65536);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - chunk.length);
    const { bytesRead } = await file.read(chunk, 0, end - start, start);
    const at = chunk.subarray(0, bytesRead).lastIndexOf(10);
    if (at >= 0) return start + at + 1;
    end = start;
  }
  return 0;
}

export class CodexProjection {
  readonly file: string;
  private parent: string | null = null;
  private cursor = 0;
  private size = 0;
  private loaded = false;
  private last?: string;
  private chain = Promise.resolve();
  constructor(private readonly session: EngineSession, private readonly cwd: string, private readonly cut?: PendingCut) {
    this.file = new TranscriptStore(cut?.projectionId ?? session.sessionId, cwd).file;
  }

  /** 给了 lines 就记下每条投影行的位置，供截断用 */
  private async scan(lines?: Line[]) {
    const file = await open(this.file, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    this.parent = null;
    this.cursor = this.size = 0;
    this.last = undefined;
    if (!file) return;
    let torn = false;
    try {
      const { size } = await file.stat();
      const end = await lineEnd(file, size);
      if (end) for await (const line of file.readLines({ start: 0, end: end - 1 })) {
        if (line.trim()) {
          const data = row(JSON.parse(line));
          if (typeof data.uuid === 'string' && data.type !== 'custom-title') this.parent = data.uuid;
          if (typeof data.v2Line === 'number') {
            if (data.v2Line !== ++this.cursor || typeof data.uuid !== 'string') throw fault('CONFLICT', '投影历史不连续');
            this.last = data.uuid;
            lines?.push({ uuid: data.uuid, start: this.size });
          }
        }
        this.size += Buffer.byteLength(line) + 1;
      }
      torn = end < size;
      // 写到一半断电留下的残行，内容能从引擎库补回来。旧历史补不回来，不动。
      if (torn && !this.cursor) throw fault('CONFLICT', '会话历史末行不完整，已暂停写入');
      // readLines 会去掉 CR，截断不能猜测偏移。
      if ((lines || torn) && this.size !== end) throw fault('CONFLICT', '历史换行格式不支持安全回退');
      this.size = end;
    } finally { await file.close(); }
    if (torn) await truncate(this.file, this.size);
  }

  /** 引擎库第 n 行的编号，没有这一行时为空 */
  private async uuidAt(n: number): Promise<unknown> {
    const page = await this.session.history({ before: n + 1, limit: 1 });
    return page.range?.endLine === n && page.entries.length ? row(page.entries.at(-1)).uuid : undefined;
  }

  /** 截到和引擎库一致的地方。历史只会整段截掉再续写，所以可以二分。 */
  private async align() {
    const lines: Line[] = [];
    await this.scan(lines);
    let low = 0, high = lines.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (await this.uuidAt(middle) === lines[middle - 1].uuid) low = middle;
      else high = middle - 1;
    }
    if (low === lines.length) return;
    // 一行都对不上又没有回退过，多半是绑错了会话，不能清掉别人的历史。
    if (!low && !this.cut?.pending()) throw fault('CONFLICT', '投影与会话分支不一致，请核对绑定');
    if ((await stat(this.file)).size !== this.size) throw fault('CONFLICT', '历史已变更，未截断');
    await truncate(this.file, lines[low].start);
    await this.scan();
  }

  /** 读事件和回退都会来同步，一次只做一个 */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const task = this.chain.then(work);
    this.chain = task.then(() => {}, () => {});
    return task;
  }

  sync(): Promise<void> { return this.exclusive(() => this.update()); }

  private async update() {
    try {
      if (!this.loaded) { await this.scan(); this.loaded = true; }
      if (!await this.append()) {
        await this.align();
        if (!await this.append()) throw fault('CONFLICT', '投影与会话分支不一致');
      }
    } catch (error) { this.loaded = false; throw error; }
    if (this.cut?.pending()) this.cut.done();
  }

  /** 补写引擎库里多出来的行。文件和引擎库对不上时什么都不写，返回假 */
  private async append(): Promise<boolean> {
    const pages: Row[][] = [];
    let before: number | undefined;
    let end = 0;
    for (;;) {
      const page = await this.session.history({ before, limit: 256 });
      const start = Number(page.range?.startLine ?? 1);
      if (!before) end = Number(page.range?.endLine ?? 0);
      if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end)) throw fault('CONFLICT', '历史范围异常');
      if (end < this.cursor || !page.entries.length && this.cursor) return false;
      if (this.cursor >= start && row(page.entries[this.cursor - start]).uuid !== this.last) return false;
      pages.push(page.entries.slice(Math.max(0, this.cursor - start + 1)).map(row));
      if (start <= Math.max(1, this.cursor)) break;
      if (before && start >= before) throw fault('CONFLICT', '历史分页异常');
      before = start;
    }
    // 首轮完成前也要能打开已登记的会话，包括驱动启动失败后重试。
    if (end === this.cursor && this.size) return true;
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
    } finally { await file.close(); }
    return true;
  }

  rewind(target: string, discard?: string[]) {
    return this.exclusive(async () => {
      await this.update();
      // 先确认文件能安全截断，免得引擎已回退、历史却改不了。
      const lines: Line[] = [];
      await this.scan(lines);
      if (!lines.some(line => line.uuid === target)) throw fault('INVALID_ARGUMENT', '缺少可回退的历史锚点');
      const result = await this.session.invoke('rewind', 'apply', DeliveryLane.rewindRequest(target, discard));
      await this.update();
      return result;
    });
  }
}
