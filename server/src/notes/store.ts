// 会话纪要的存取。每个会话一个目录：notes.md 是纪要，<编号>.md 是详情。
// 模型会直接编辑这些文件，所以程序只在文件尾部追加，不把解析结果写回；解析只用于显示。
import fs from 'node:fs';
import path from 'node:path';
import type { Decision } from '@cosyee/shared';
import { isSafeId } from '../engine/shared/pathIds.js';
import { isRealDir, isRealFile, lstatOrNull, readTextOrNull, renameWithRetry, tmpSuffix, writeFileSynced, writeTextAtomicSync } from './files.js';
import { canWriteNotesDir, createNotesDir, fallbackNotesDir, isRemovableNotesDir, NOTES_FILE, projectNotesDir } from './location.js';
import { parseDecisionsMarkdown, readLegacyJson, toBullets } from './markdown.js';
import { countNoteChars, nextTidy } from './prompts.js';
import { checkBundle, collectFiles, type NoteFile } from './transfer.js';

export interface NotesStoreOptions {
  /** 会话的工作目录；不知道时返回 undefined，纪要落在数据目录 */
  cwdOf?: (sessionId: string) => string | undefined;
}

/** 会话纪要目录的位置记录，删除和冷会话读取都靠它，不必再问 cwd */
interface NotesRecord {
  dir: string;
  /** 上次提醒整理时的字数，0 表示没提醒过 */
  remindedAt: number;
}

export type AppendNoteResult =
  | { ok: true; added: Decision[]; items: Decision[] }
  | { ok: false; error: string };

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class NotesStore {
  private readonly stateDir: string;
  private readonly cwdOf: (sessionId: string) => string | undefined;
  /** 每条的记录时间只在内存里保留，重启后用文件修改时间代替 */
  private readonly mem = new Map<string, { raw: string; items: Decision[] }>();

  constructor(stateDir: string, options: NotesStoreOptions = {}) {
    this.stateDir = path.resolve(stateDir);
    this.cwdOf = options.cwdOf ?? (() => undefined);
  }

  /** 旧版纪要位置，main 版本仍在读，只读不写 */
  legacyPath(sessionId: string, ext: 'md' | 'json' | 'archive.md'): string {
    this.assertId(sessionId);
    return path.join(this.stateDir, 'decisions', `${sessionId}.${ext}`);
  }

  /** 建好目录并带入旧纪要，返回给提示词用的位置 */
  prepare(sessionId: string, cwd?: string): { dir: string; file: string } {
    const { dir } = this.ensure(sessionId, cwd);
    return { dir, file: path.join(dir, NOTES_FILE) };
  }

  /** 只读解析会话纪要目录（不创建任何目录或文件），与 prepare() 选址口径一致 */
  resolveDir(sessionId: string, cwd = this.cwdOf(sessionId)): string {
    this.assertId(sessionId);
    const found = this.locate(sessionId);
    if (found) return found.dir;
    const preferred = projectNotesDir(cwd, sessionId);
    if (preferred && canWriteNotesDir(preferred)) return preferred;
    return fallbackNotesDir(this.stateDir, sessionId);
  }

  /** 纪要文件的位置，不创建 */
  filePath(sessionId: string): string {
    return path.join(this.resolveDir(sessionId), NOTES_FILE);
  }

  /** notes.md 原文；没有纪要返回空串 */
  raw(sessionId: string): string {
    if (!isSafeId(sessionId)) return '';
    const dir = this.openForRead(sessionId);
    if (dir) return readTextOrNull(path.join(dir, NOTES_FILE)) ?? '';
    return this.legacyRaw(sessionId) ?? '';
  }

  /** 拆成条目供界面显示，不截断 */
  list(sessionId: string): Decision[] {
    if (!isSafeId(sessionId)) return [];
    const dir = this.openForRead(sessionId);
    if (!dir) return this.legacyItems(sessionId);
    const file = path.join(dir, NOTES_FILE);
    const raw = readTextOrNull(file);
    if (raw === null) return [];
    return this.itemsOf(sessionId, raw, Math.floor(fs.statSync(file).mtimeMs));
  }

  append(sessionId: string, text: string, at = Date.now()): AppendNoteResult {
    if (!isSafeId(sessionId)) return { ok: false, error: '非法的 sessionId' };
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: '内容不能为空' };
    const parsed = parseDecisionsMarkdown(text);
    // 只有标题或符号时解析不出条目，按行原样记下
    const texts = parsed.length ? parsed : text.split(/\r?\n/).map((line) => line.replace(/^\s*-\s+/, '').trim()).filter(Boolean);
    try {
      const file = path.join(this.ensure(sessionId).dir, NOTES_FILE);
      // 先取一次条目，让已有条目的时间留在内存里
      this.list(sessionId);
      const before = readTextOrNull(file) ?? '';
      const chunk = (before && !before.endsWith('\n') ? '\n' : '') + toBullets(texts);
      const fd = fs.openSync(file, 'a');
      try {
        fs.writeFileSync(fd, chunk, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const items = this.itemsOf(sessionId, readTextOrNull(file) ?? '', at);
      return { ok: true, added: texts.map((t) => ({ text: t, at })), items };
    } catch (e) {
      return { ok: false, error: `纪要没有写入：${errorText(e)}` };
    }
  }

  /** 整份替换，只供旧链路的 record_decision(all) 使用 */
  replaceAll(sessionId: string, all: string, at = Date.now()): AppendNoteResult {
    if (!isSafeId(sessionId)) return { ok: false, error: '非法的 sessionId' };
    const body = all.replace(/\r\n?/g, '\n').trim();
    const raw = !body ? '' : /^\s*-\s+/m.test(body) ? `${body}\n` : toBullets(parseDecisionsMarkdown(body));
    try {
      if (!raw && !this.raw(sessionId)) return { ok: true, added: [], items: [] };
      writeTextAtomicSync(path.join(this.ensure(sessionId).dir, NOTES_FILE), raw);
      this.mem.delete(sessionId);
      const items = this.itemsOf(sessionId, raw, at);
      return { ok: true, added: items, items };
    } catch (e) {
      return { ok: false, error: `纪要没有写入：${errorText(e)}` };
    }
  }

  /** 编号详情的原文；编号不合法或文件不存在返回 null */
  detail(sessionId: string, id: string): string | null {
    if (!isSafeId(sessionId) || !/^\d{1,9}$/.test(id)) return null;
    const dir = this.openForRead(sessionId);
    if (!dir) return null;
    const file = path.join(dir, `${id}.md`);
    return isRealFile(file) ? readTextOrNull(file) : null;
  }

  /** 该提醒整理时返回当前字数，并记下这次提醒；否则返回 null。重启后不重复提醒 */
  takeTidyReminder(sessionId: string): number | null {
    if (!isSafeId(sessionId)) return null;
    const record = this.locate(sessionId);
    if (!record) return null;
    const count = countNoteChars(this.raw(sessionId));
    const next = nextTidy(count, record.remindedAt);
    if (next.base !== record.remindedAt) {
      // 内容已经记下，提醒状态写不进去最多多提醒一次，不能让记录报错
      try {
        this.saveRecord(sessionId, { ...record, remindedAt: next.base });
      } catch { /* 下次再写 */ }
    }
    return next.remind ? count : null;
  }

  /** 会话的全部纪要文件，供跨机交接打包 */
  exportBundle(sessionId: string): NoteFile[] {
    if (!isSafeId(sessionId)) return [];
    const dir = this.openForRead(sessionId);
    if (dir) return collectFiles(dir);
    const raw = this.legacyRaw(sessionId);
    return raw ? [{ path: NOTES_FILE, data: Buffer.from(raw, 'utf8').toString('base64') }] : [];
  }

  /**
   * 把整套文件放进会话的纪要目录。目标已有内容时不动，返回 false，重复调用结果不变。
   * 路径不合法时抛出，一个文件都不写。
   */
  importBundle(sessionId: string, files: readonly NoteFile[], cwd?: string): boolean {
    this.assertId(sessionId);
    const checked = checkBundle(files);
    if (!checked.length) return false;
    const { dir } = this.ensure(sessionId, cwd);
    if (fs.readdirSync(dir).length) return false;
    // 先在旁边写全再改名，中途失败不会留下半套
    const tmp = path.join(path.dirname(dir), `.${sessionId}.${tmpSuffix()}`);
    try {
      for (const { segments, data } of checked) {
        const target = path.join(tmp, ...segments);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        writeFileSynced(target, data);
      }
      fs.rmdirSync(dir);
      renameWithRetry(tmp, dir);
      return true;
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  /** 分支、本机交接：复制整个目录，之后两边各记各的 */
  copyTo(sourceId: string, targetId: string, targetCwd?: string): boolean {
    if (sourceId === targetId) return false;
    return this.importBundle(targetId, this.exportBundle(sourceId), targetCwd);
  }

  /** 会话永久删除时调用；软删除不要调用 */
  delete(sessionId: string): void {
    if (!isSafeId(sessionId)) return;
    this.mem.delete(sessionId);
    const dirs = new Set([
      this.readRecord(sessionId)?.dir,
      projectNotesDir(this.cwdOf(sessionId), sessionId),
      fallbackNotesDir(this.stateDir, sessionId),
    ]);
    let left = false;
    for (const dir of dirs) {
      if (!dir || !isRemovableNotesDir(dir, sessionId, this.stateDir)) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        left = true;
      }
    }
    // 目录没删掉时留着位置记录，方便以后找到
    const files = [this.legacyPath(sessionId, 'md'), this.legacyPath(sessionId, 'json'), this.legacyPath(sessionId, 'archive.md')];
    if (!left) files.push(this.recordPath(sessionId));
    for (const file of files) {
      try {
        fs.rmSync(file, { force: true });
      } catch { /* 单个文件删不掉不影响其余 */ }
    }
  }

  private assertId(sessionId: string): void {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
  }

  private recordPath(sessionId: string): string {
    return path.join(this.stateDir, 'notes-index', `${sessionId}.json`);
  }

  private readRecord(sessionId: string): NotesRecord | null {
    try {
      const value = JSON.parse(readTextOrNull(this.recordPath(sessionId)) ?? 'null') as Partial<NotesRecord> | null;
      if (typeof value?.dir !== 'string' || !path.isAbsolute(value.dir) || path.basename(value.dir) !== sessionId) return null;
      return { dir: value.dir, remindedAt: typeof value.remindedAt === 'number' ? value.remindedAt : 0 };
    } catch {
      return null;
    }
  }

  private saveRecord(sessionId: string, record: NotesRecord): void {
    writeTextAtomicSync(this.recordPath(sessionId), `${JSON.stringify(record)}\n`);
  }

  /** 已有的纪要目录；目录被整个清掉时返回 null */
  private locate(sessionId: string): NotesRecord | null {
    const record = this.readRecord(sessionId);
    if (record && isRealDir(record.dir)) return record;
    // 位置记录丢了，但目录还在
    for (const dir of [projectNotesDir(this.cwdOf(sessionId), sessionId), fallbackNotesDir(this.stateDir, sessionId)]) {
      if (dir && isRealFile(path.join(dir, NOTES_FILE))) return { dir, remindedAt: 0 };
    }
    return null;
  }

  /** 读取用的目录：有旧纪要且知道项目位置时顺带带入，其余情况不创建任何东西 */
  private openForRead(sessionId: string): string | null {
    const found = this.locate(sessionId);
    if (found) return found.dir;
    if (this.cwdOf(sessionId) === undefined || this.legacyRaw(sessionId) === null) return null;
    try {
      return this.ensure(sessionId).dir;
    } catch {
      return null;
    }
  }

  private ensure(sessionId: string, cwd = this.cwdOf(sessionId)): NotesRecord {
    this.assertId(sessionId);
    const found = this.locate(sessionId);
    const dir = found?.dir ?? this.createDir(sessionId, cwd);
    if (!found) {
      const file = path.join(dir, NOTES_FILE);
      const legacy = lstatOrNull(file) ? null : this.legacyRaw(sessionId);
      if (legacy !== null) {
        writeTextAtomicSync(file, legacy);
        this.mem.set(sessionId, { raw: legacy, items: this.legacyItems(sessionId) });
      }
    }
    const record = found ?? { dir, remindedAt: 0 };
    if (this.readRecord(sessionId)?.dir !== dir) this.saveRecord(sessionId, record);
    return record;
  }

  private createDir(sessionId: string, cwd: string | undefined): string {
    const preferred = projectNotesDir(cwd, sessionId);
    if (preferred) {
      try {
        createNotesDir(preferred);
        return preferred;
      } catch { /* 项目目录写不了，退回数据目录 */ }
    }
    const fallback = fallbackNotesDir(this.stateDir, sessionId);
    createNotesDir(fallback);
    return fallback;
  }

  private legacyRaw(sessionId: string): string | null {
    const raw = readTextOrNull(this.legacyPath(sessionId, 'md'));
    if (raw !== null) return raw;
    const items = readLegacyJson(this.legacyPath(sessionId, 'json'));
    return items.length ? toBullets(items.map((item) => item.text)) : null;
  }

  private legacyItems(sessionId: string): Decision[] {
    const file = this.legacyPath(sessionId, 'md');
    const raw = readTextOrNull(file);
    if (raw === null) return readLegacyJson(this.legacyPath(sessionId, 'json'));
    return this.itemsOf(sessionId, raw, Math.floor(fs.statSync(file).mtimeMs));
  }

  /** 解析成条目；和上次相同的条目沿用原时间，新出现的用 stamp */
  private itemsOf(sessionId: string, raw: string, stamp: number): Decision[] {
    const cached = this.mem.get(sessionId);
    if (cached?.raw !== raw) {
      const known = new Map<string, number[]>();
      for (const item of cached?.items ?? []) known.set(item.text, [...(known.get(item.text) ?? []), item.at]);
      const items = parseDecisionsMarkdown(raw).map((text) => ({ text, at: known.get(text)?.shift() ?? stamp }));
      this.mem.set(sessionId, { raw, items });
    }
    return this.mem.get(sessionId)!.items.map((item) => ({ ...item }));
  }
}
