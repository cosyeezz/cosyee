// 会话纪要的存取。每个会话一个目录：notes.md 是纪要，<编号>.md 是详情。
// 日常只追加；后台整理仅凭已读快照发布，显示用的解析结果不写回。
import { NotesPublisher, type NotesRequest, type NotesSnapshot, type NotesCandidate, type NotesGuard } from './publish.js';
export type { NotesRequest, NotesSnapshot, NotesCandidate, NotesGuard, NotesOutcome } from './publish.js';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Decision } from '@cosyee/shared';
import { isSafeId } from '../engine/shared/pathIds.js';
import { isRealDir, isRealFile, lstatOrNull, readTextOrNull, renameWithRetry, tmpSuffix, writeFileSynced, writeTextAtomicSync } from './files.js';
import { canWriteNotesDir, createNotesDir, fallbackNotesDir, isRemovableNotesDir, NOTES_FILE, projectNotesDir } from './location.js';
import { appendBullets, escapeTickets, parseDecisionsMarkdown, parseNotes, readLegacyJson, toBullets } from './markdown.js';
import { countNoteChars, TIDY_START, SAVED_UNVERIFIED, SAVE_UNCERTAIN } from './prompts.js';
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

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export interface OrganizationBoundary {
  sessionId: string; file: string; identity: string; end: number; version: string;
}

function readCore(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('纪要路径不安全');
  const bytes = fs.readFileSync(file);
  const text = bytes.toString();
  if (!text.trim() || !bytes.equals(Buffer.from(text))) throw new Error('纪要缺失或损坏');
  return { text, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
}

function bodyLength(items: readonly { text: string }[]): number {
  return items.reduce((sum, item) => sum + (item.text === '已整理至此' ? 0 : countNoteChars(item.text)), 0);
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class NotesStore {
  private readonly stateDir: string;
  private readonly cwdOf: (sessionId: string) => string | undefined;
  /** 每条的记录时间只在内存里保留，重启后用文件修改时间代替 */
  private readonly mem = new Map<string, { raw: string; items: Decision[]; separate?: boolean }>();

  private readonly publisher: NotesPublisher;

  constructor(stateDir: string, options: NotesStoreOptions = {}) {
    this.stateDir = path.resolve(stateDir);
    this.cwdOf = options.cwdOf ?? (() => undefined);
    this.publisher = new NotesPublisher(this.stateDir, (id) => this.locate(id)?.dir);
  }

  snapshot(request: NotesRequest, detailIds: readonly string[], guard: NotesGuard) {
    return this.publisher.snapshot(request, detailIds, guard);
  }

  commitCandidate(snapshot: NotesSnapshot, candidate: NotesCandidate, guard: NotesGuard) {
    return this.publisher.commitCandidate(snapshot, candidate, guard);
  }

  reconcile(request: NotesRequest, guard: NotesGuard) {
    return this.publisher.reconcile(request, guard);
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
    const texts = text.split(/\r\n?|\n/).map(line => line.trim().replace(/^-\s+/, '')).filter(Boolean).map(escapeTickets);
    let writing = false;
    let saved = false;
    try {
      const file = path.join(this.ensure(sessionId).dir, NOTES_FILE);
      // 先取一次条目，让已有条目的时间留在内存里
      this.list(sessionId);
      const before = readTextOrNull(file) ?? '';
      const prior = this.mem.get(sessionId);
      const separate = prior?.raw === before ? prior.separate : undefined;
      const chunk = (before && !before.endsWith('\n') ? '\n' : '') + appendBullets(separate ?? parseNotes(before).separate, texts);
      const fd = fs.openSync(file, 'a');
      try {
        writing = true;
        fs.writeFileSync(fd, chunk, 'utf8');
        fs.fsyncSync(fd);
        saved = true;
      } finally {
        fs.closeSync(fd);
      }
      const raw = readTextOrNull(file);
      if (raw === null || !raw.endsWith(chunk)) return { ok: false, error: SAVED_UNVERIFIED };
      const items = this.itemsOf(sessionId, raw, at);
      return { ok: true, added: texts.map((t) => ({ text: t, at })), items };
    } catch (e) {
      if (saved) return { ok: false, error: SAVED_UNVERIFIED };
      if (writing) return { ok: false, error: SAVE_UNCERTAIN };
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
    try {
      return this.publisher.reader(sessionId, dir)(id);
    } catch { return null; /* 凭据不明时不能按猜测的编号回读 */ }
  }

  /** 只数正文，不计列表前缀、分帧标记和整理分界。追加时复用已核实的列表。 */
  takeTidyReminder(sessionId: string, items?: readonly Decision[]): number | null {
    if (!isSafeId(sessionId)) return null;
    const record = this.locate(sessionId);
    if (!record) return null;
    const count = bodyLength(items ?? this.list(sessionId));
    const remindedAt = count <= TIDY_START ? 0 : record.remindedAt || count;
    if (remindedAt === record.remindedAt) return null;
    try {
      this.saveRecord(sessionId, { ...record, remindedAt });
    } catch { /* 提醒状态写不进去不能让已保存的记录报错 */ }
    return remindedAt || null;
  }

  /** 主会话只整理正文，和需要固定编号详情的后台发布分开。 */
  readForOrganization(sessionId: string, first?: OrganizationBoundary) {
    const { file } = this.prepare(sessionId);
    const { text, identity } = readCore(file);
    // 提交不携带版本号，同轮重读不得把后来追加的内容纳入可替换范围。
    if (first) {
      const prefix = text.slice(0, first.end);
      if (first.sessionId !== sessionId || first.file !== file || first.identity !== identity || digest(prefix) !== first.version) {
        throw new Error('纪要已变化，请重新读取本任务纪要。');
      }
      return { text: prefix, boundary: first };
    }
    return { text, boundary: { sessionId, file, identity, end: text.length, version: digest(text) } };
  }

  organize(sessionId: string, boundary: OrganizationBoundary, text: string, at = Date.now()): AppendNoteResult {
    const conflict = { ok: false, error: '纪要已变化，请重新读取本任务纪要。' } as const;
    if (sessionId !== boundary.sessionId || !isSafeId(sessionId)) return conflict;
    const lines = text.split(/\r\n?|\n/).map(line => line.trim().replace(/^-\s+/, '')).filter(Boolean).map(escapeTickets);
    if (!lines.length || text.includes('\0') || Buffer.from(text).toString() !== text) return { ok: false, error: '请提交完整简短纪要。' };
    const { file, end } = boundary;
    const tmp = `${file}.${randomUUID()}.tmp`;
    let staged = false;
    try {
      const record = this.locate(sessionId);
      if (!record || path.join(record.dir, NOTES_FILE) !== file) return conflict;
      const current = readCore(file);
      const before = current.text.slice(0, end);
      const tail = current.text.slice(end);
      if (current.identity !== boundary.identity || digest(before) !== boundary.version ||
          (tail && !before.endsWith('\n') && !/^\r?\n/.test(tail))) return conflict;
      const prior = parseDecisionsMarkdown(before);
      const all = parseDecisionsMarkdown(current.text);
      if (prior.some((item, i) => all[i] !== item)) return conflict;
      const raw = appendBullets(false, lines) + tail;
      const expected = [...lines, ...all.slice(prior.length)];
      const merged = parseDecisionsMarkdown(raw);
      if (expected.length !== merged.length || expected.some((item, i) => merged[i] !== item)) return conflict;
      // 同一服务同步提交，临时文件落盘后再次核对，不能覆盖暂存期间的外部变化。
      const fd = fs.openSync(tmp, 'wx');
      staged = true;
      try {
        fs.writeFileSync(fd, raw, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const latest = readCore(file);
      if (latest.identity !== current.identity || latest.text !== current.text || this.locate(sessionId)?.dir !== record.dir) return conflict;
      fs.renameSync(tmp, file);
      staged = false;
      const items = this.itemsOf(sessionId, raw, at);
      if (record.remindedAt && bodyLength(items) <= TIDY_START) {
        try { this.saveRecord(sessionId, { ...record, remindedAt: 0 }); } catch { /* 不影响已发布的正文 */ }
      }
      return { ok: true, items, added: [] };
    } catch {
      return { ok: false, error: '整理失败，请重新读取本任务纪要。' };
    } finally {
      if (staged) try { fs.unlinkSync(tmp); } catch { /* 临时文件不参与正文读取 */ }
    }
  }

  /** 会话的全部纪要文件，供跨机交接打包 */
  exportBundle(sessionId: string): NoteFile[] {
    if (!isSafeId(sessionId)) return [];
    const dir = this.openForRead(sessionId);
    if (dir) return collectFiles(dir, this.publisher.bundleReader(sessionId, dir));
    const raw = this.legacyRaw(sessionId);
    if (raw) this.publisher.requireStandalone(raw);
    return raw ? [{ path: NOTES_FILE, data: Buffer.from(raw, 'utf8').toString('base64') }] : [];
  }

  /**
   * 把整套文件放进会话的纪要目录。目标已有内容时不动，返回 false，重复调用结果不变。
   * 路径不合法时抛出，一个文件都不写。
   */
  importBundle(sessionId: string, files: readonly NoteFile[], cwd?: string): boolean {
    return this.install(sessionId, files, cwd) === 'copied';
  }

  private install(sessionId: string, files: readonly NoteFile[], cwd?: string, source?: string): 'copied' | 'restored' | 'occupied' | 'absent' {
    this.assertId(sessionId);
    const checked = checkBundle(files);
    if (!checked.length) {
      if (source && this.publisher.hasCopy(sessionId)) throw new Error('纪要复制未完成：来源已变化');
      return 'absent';
    }
    const ids: string[] = [];
    for (const { segments, data } of checked) {
      if (segments.length === 1 && segments[0].toLowerCase() === NOTES_FILE && !source) {
        this.publisher.requireStandalone(data.toString());
      }
      if (!segments.some((s) => /^\d+\.md$/i.test(s))) continue;
      const id = /^([1-9]\d{0,8})\.md$/.exec(segments[0])?.[1];
      if (!source || !id || segments.length !== 1) throw new Error('纪要受限：外部详情不能继承本机发布凭据');
      ids.push(id);
    }
    const { dir } = this.ensure(sessionId, cwd);
    const stage = (tmp: string) => {
      for (const { segments, data } of checked) {
        const target = path.join(tmp, ...segments);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        writeFileSynced(target, data);
      }
    };
    const install = (tmp: string) => {
      fs.rmdirSync(dir); // 只移走空占位；并发写入即失败
      renameWithRetry(tmp, dir);
    };
    if (source) return this.publisher.localCopy(source, sessionId, dir, cwd, checked, ids, stage, install);
    if (fs.readdirSync(dir).length) return 'occupied';
    if (this.publisher.hasCopy(sessionId)) throw new Error('纪要受限：目标已有本机复制意图');
    const tmp = path.join(path.dirname(dir), `.${sessionId}.${tmpSuffix()}`);
    try {
      stage(tmp);
      install(tmp);
      return 'copied';
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  /** 分支、本机交接：复制整个目录，之后两边各记各的 */
  copyTo(sourceId: string, targetId: string, targetCwd?: string): boolean {
    if (sourceId === targetId) return false;
    this.assertId(targetId);
    const target = this.locate(targetId);
    if (target && fs.readdirSync(target.dir).length) return false;
    return this.install(targetId, this.localSource(sourceId), targetCwd, sourceId) === 'copied';
  }

  // 分支不能把读取错误、丢失位置记录或已占用目标当作“没有纪要”。
  private localSource(id: string) {
    this.assertId(id);
    const record = this.readRecord(id);
    const exists = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false });
    if (exists(this.recordPath(id)) && (!record || !isRealDir(record.dir))) throw new Error('纪要来源目录不可用');
    const files = this.exportBundle(id);
    if (files.length) {
      if (!files.some((f) => f.path === NOTES_FILE)) throw new Error('纪要正文缺失');
      return files;
    }
    // 索引、回退目录及旧版都没找到时，子会话的 cwd 不能证明来源项目为空。
    const project = projectNotesDir(this.cwdOf(id), id);
    if (!record && !project) throw new Error('纪要来源位置无法核实');
    const dirs = [record?.dir, project, fallbackNotesDir(this.stateDir, id)];
    if (dirs.some((dir) => dir && exists(dir) && (!isRealDir(dir) || fs.readdirSync(dir).length))
      || exists(this.legacyPath(id, 'md')) || exists(this.legacyPath(id, 'json')) || this.publisher.hasCopy(id)) {
      throw new Error('纪要来源无法核实');
    }
    return files;
  }

  checkForkSource(id: string) { this.localSource(id); }

  copyForFork(from: string, child: string, cwd: string) {
    if (from === child) throw new Error('纪要目标不能是来源');
    const result = this.install(child, this.localSource(from), cwd, from);
    if (result === 'occupied') throw new Error('分支纪要目标已有其他内容');
    return result;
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
    if (!left) {
      files.push(this.recordPath(sessionId));
      this.publisher.forget(sessionId);
    }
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
      const parsed = parseNotes(raw);
      const items = parsed.items.map((text) => ({ text, at: known.get(text)?.shift() ?? stamp }));
      this.mem.set(sessionId, { raw, items, separate: parsed.separate });
    }
    return this.mem.get(sessionId)!.items.map((item) => ({ ...item }));
  }
}
