// 同一 S1 只有服务一个写者；同步提交内不等待模型。guard 必须同步、无副作用，
// 核对当前 S1、来源回合/绑定、请求/尝试、授权、取消及独占写权，不能只认旧快照。
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isSafeId } from '../engine/shared/pathIds.js';
import { ATOMIC_DETAIL_PUBLICATION, isRealDir, writeTextAtomicSync } from './files.js';
import { isRemovableNotesDir, NOTES_FILE } from './location.js';
import { appendBullets, parseDecisionsMarkdown } from './markdown.js';

export interface NotesRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly bindingId: string;
  readonly generation: number;
  readonly contextRef: string;
  readonly requestId: string;
  readonly attemptId: string;
}
export type NotesGuard = (request: NotesRequest) => boolean;
interface ReadPart { readonly text: string; readonly version: string; readonly endBytes: number }
export interface NotesSnapshot extends ReadPart {
  readonly request: NotesRequest;
  readonly boundary: number | null; // 分界行起点（UTF-8 字节）
  readonly details: readonly (ReadPart & { readonly id: string })[];
}
export interface NotesCandidate {
  lines: readonly { text: string; refs?: readonly ({ id: string } | { temp: string })[] }[];
  details: readonly ({ id: string; text: string } | { temp: string; text: string })[];
  gaps: readonly string[];
}
type Allocation = { temp: string; id: string; version: string };
export type NotesOutcome =
  | { status: 'committed'; version: string; assigned: readonly Allocation[] }
  | { status: 'absent' | 'aborted' | 'conflict' | 'denied' | 'invalid' | 'restricted' | 'unknown' };

const number = /^[1-9]\d{0,8}$/;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
// 请求号仅作防重占位；凭据与回执必须匹配完整分叉点身份。
const key = (r: NotesRequest) => hash(JSON.stringify([r.sessionId, r.turnId, r.bindingId, r.generation, r.contextRef, r.requestId, r.attemptId]));
const valid = (r: NotesRequest) => isSafeId(r?.sessionId) && Number.isSafeInteger(r.generation) && r.generation >= 0
  && r.requestId !== r.attemptId && [r.requestId, r.attemptId, r.turnId, r.bindingId, r.contextRef].every(clean);
function freezeRequest({ sessionId, turnId, bindingId, generation, contextRef, requestId, attemptId }: NotesRequest) {
  return Object.freeze({ sessionId, turnId, bindingId, generation, contextRef, requestId, attemptId });
}
const clean = (s: string) => typeof s === 'string' && !!s.trim() && Buffer.from(s).toString() === s && !s.includes('\0');
const part = (text: string): ReadPart => ({ text, version: hash(text), endBytes: Buffer.byteLength(text) });
const detail = (dir: string, id: string) => path.join(dir, `${id}.md`);

function read(file: string): string {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('纪要路径不安全');
  const bytes = fs.readFileSync(file);
  const text = bytes.toString();
  if (!Buffer.from(text).equals(bytes)) throw new Error('纪要编码损坏');
  return text;
}

function boundary(text: string): number | null {
  const matches = [...text.matchAll(/^(?:- )?已整理至此[ \t]*\r?$/gm)];
  if (matches.length > 1) throw new Error('纪要分界不唯一');
  return matches.length ? Buffer.byteLength(text.slice(0, matches[0].index)) : null;
}

// 既有编号只能沿用已提供的详情，未读编号可原样保留引用，不能凭空引入或丢弃。
function references(text: string): Set<string> {
  const ids = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    let at = line.length;
    while (at) {
      while (at && /[\s、，,]/.test(line[at - 1])) at--;
      const end = at;
      while (at && /\d/.test(line[at - 1])) at--;
      if (end === at || line[at - 1] !== '#') break;
      const id = line.slice(at, end);
      if (!number.test(id) || (at > 1 && !/[\s、，,]/.test(line[at - 2]))) break;
      ids.add(id);
      at--;
    }
  }
  return ids;
}

// 未交给模型的详情只能随原行原样保留，包括多处引用的次数、顺序及同行关联。
function anchors(text: string, unread: ReadonlyMap<string, string>) {
  return text.split(/\r?\n/).filter((line) => [...references(line)].some((id) => unread.has(id)));
}

// 只放行 Markdown 字面井号。偶数个反斜杠后仍是裸号，真实引用只能通过 refs 提交。
function hasBareNumber(text: string): boolean {
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    if (!escaped && text[i] === '#' && /\d/.test(text[i + 1] ?? '')) return true;
    escaped = text[i] === '\\' && !escaped;
  }
  return false;
}

function plan(s: NotesSnapshot, c: NotesCandidate, dir: string, current: string, high: number, unread: ReadonlyMap<string, string>) {
  const tail = current.slice(s.text.length);
  let appended: string[] = [];
  if (tail) {
    // 字节前缀未变仍可能由续行、子项等改写已读条目，不能将它们移到分界之后。
    const before = parseDecisionsMarkdown(s.text);
    const now = parseDecisionsMarkdown(current);
    if (now.length < before.length || before.some((item, i) => now[i] !== item)) return 'conflict';
    appended = now.slice(before.length);
  }
  if (!Array.isArray(c?.gaps) || c.gaps.length || !Array.isArray(c.lines) || !c.lines.length || !Array.isArray(c.details)
    || Object.keys(c).some((k) => !['lines', 'details', 'gaps'].includes(k))) return null;
  const existing = new Map(s.details.map((d) => [d.id, d]));
  const keep = references(s.text);
  let last = high;
  for (const name of fs.readdirSync(dir)) {
    const id = /^([1-9]\d{0,8})\.md$/i.exec(name)?.[1];
    if (id) last = Math.max(last, Number(id));
  }
  for (const id of references(current)) if (number.test(id)) last = Math.max(last, Number(id));
  const additions = new Map<string, Allocation & { text: string }>();
  for (const d of c.details) {
    if (!d || !clean(d.text) || Object.keys(d).length !== 2 || ('id' in d) === ('temp' in d)) return null;
    if ('id' in d) {
      if (!existing.has(d.id)) return null;
      // 固定路径没有跨文件的原子切换；连短暂覆盖再回滚也不安全。
      return 'restricted';
    }
    if (!clean(d.temp) || additions.has(d.temp) || !number.test(String(++last))) return null;
    additions.set(d.temp, { temp: d.temp, id: String(last), text: d.text, version: hash(d.text) });
  }
  const used = new Set<string>();
  const lines: string[] = [];
  for (const line of c.lines) {
    if (!line || !clean(line.text) || /[\r\n\u2028\u2029]|已整理至此/.test(line.text) || hasBareNumber(line.text)) return null;
    if (Object.keys(line).some((k) => k !== 'text' && k !== 'refs') || (line.refs !== undefined && !Array.isArray(line.refs))) return null;
    let text = line.text.trim();
    for (const ref of line.refs ?? []) {
      if (!ref || typeof ref !== 'object' || Object.keys(ref).length !== 1 || ('id' in ref) === ('temp' in ref)) return null;
      if ('id' in ref) {
        if (typeof ref.id !== 'string' || !number.test(ref.id) || (!existing.has(ref.id) && !keep.has(ref.id))) return null;
        if (!existing.has(ref.id) && !unread.has(ref.id)) return 'restricted';
        text += ` #${ref.id}`;
        used.add(ref.id);
      } else {
        const d = additions.get(ref.temp);
        if (!d) return null;
        used.add(d.id);
        text += ` #${d.id}`;
      }
    }
    lines.push(text);
  }
  for (const id of keep) if (!used.has(id)) return null;
  for (const d of additions.values()) if (!used.has(d.id)) return null;
  const core = appendBullets(false, lines) + '- 已整理至此\n';
  if (unread.size && JSON.stringify(anchors(s.text, unread)) !== JSON.stringify(anchors(core, unread))) return 'restricted';
  if (JSON.stringify(parseDecisionsMarkdown(core)) !== JSON.stringify([...lines, '已整理至此'])) return null;
  // 保留段头前原有的空行条件；快照未换行时由尾部原样提供分界行的换行。
  let prefix = core;
  if (s.text && !s.text.endsWith('\n') && /^\r?\n/.test(tail)) prefix = core.slice(0, -1);
  else if (tail && /\n\r?\n$/.test(s.text) && !/^[\r\n]/.test(tail)) prefix += '\n';
  const after = prefix + tail;
  if (tail) {
    const merged = parseDecisionsMarkdown(after);
    if (merged.length !== lines.length + 1 + appended.length || merged[lines.length] !== '已整理至此'
      || lines.some((item, i) => merged[i] !== item)
      || appended.some((item, i) => merged[lines.length + 1 + i] !== item)) return 'conflict';
  }
  return { after, additions: [...additions.values()] };
}

interface Receipt {
  owner: string;
  request: string;
  candidate: string;
  identity: string;
  original: string;
  replacement: string;
  before: Pick<ReadPart, 'version' | 'endBytes'>;
  after: Pick<ReadPart, 'version' | 'endBytes'>;
  assigned: Allocation[];
  staged: Record<string, string>;
  high: number;
  status: 'prepared' | 'committed' | 'aborted';
}
function fileId(file: string) {
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || !st.ino) throw new Error('无法确认纪要文件身份');
  return `${st.dev}:${st.ino}`;
}
function physical(file: string, directory = false) {
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.ino || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1n)) throw new Error('纪要受限：文件身份不明');
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}
class Unproven extends Error {
  constructor() { super('纪要受限：详情缺少独立发布证明或原件已变化'); }
}
class DetailChanged extends Unproven {}
function stamp(text: string) {
  return { version: hash(text), endBytes: Buffer.byteLength(text) };
}
function prefix(bytes: Buffer, v: Receipt['after']) {
  return Number.isSafeInteger(v.endBytes) && v.endBytes > 0 && bytes.length >= v.endBytes
    && createHash('sha256').update(bytes.subarray(0, v.endBytes)).digest('hex') === v.version;
}

// 临时文件只在同目录生成，交接打包会跳过 .tmp。新增详情用 link 独占安装，绝不替换已有文件。
function stage(dir: string, text: string) {
  const file = path.join(dir, `.${randomUUID()}.tmp`);
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (read(file) !== text) throw new Error('纪要暂存校验失败');
    return file;
  } catch (e) {
    try { fs.unlinkSync(file); } catch { /* 未发布 */ }
    throw e;
  }
}

// 防止同步回调重入（含同一进程内其他 NotesStore 实例），不替代跨进程写权。
const publishing = new Set<string>();
const issuers = new WeakMap<NotesSnapshot, NotesPublisher>();

// 内部预结算口，必须在登记事务之外执行。authorizeSeal 必须核实同一持久登记、
// 服务独占写权、原快照归属及不可撤销的终止决定；取消/超时/无记录本身不是授权。
// 仅将已取得的不可撤销终证交给 ForkRegistryPorts.publication，不在其回调内做文件 I/O。
export function sealPublication(s: NotesSnapshot, authorizeSeal: NotesGuard) {
  const outcome = issuers.get(s)?.seal(s, authorizeSeal);
  if (outcome !== 'committed' && outcome !== 'aborted') return undefined;
  const { bindingId: segmentId, ...rest } = s.request;
  return Object.freeze({ source: Object.freeze({ ...rest, segmentId }), status: outcome });
}

export class NotesPublisher {
  private readonly issued = new WeakMap<NotesSnapshot, { dir: string; original: string; unread: Map<string, string> }>();
  private fence(dir: string) { return path.join(dir, '.publication.tmp'); }
  constructor(private readonly state: string, private readonly locate: (id: string) => string | undefined) {}

  private dir(id: string) {
    const dir = this.locate(id);
    if (!dir || !isRemovableNotesDir(dir, id, this.state)) throw new Error('纪要原件不可用');
    return dir;
  }

  snapshot(request: NotesRequest, detailIds: readonly string[], guard: NotesGuard): NotesSnapshot {
    const r = freezeRequest(request);
    if (!valid(r) || guard(r) !== true) throw new Error('纪要请求无效');
    const dir = this.dir(r.sessionId);
    const verified = this.reader(r.sessionId, dir);
    const file = path.join(dir, NOTES_FILE);
    const original = fileId(file);
    const text = read(file);
    if (!clean(text)) throw new Error('缺少完整纪要');
    const details = [...new Set(detailIds)].map((id) => {
      if (typeof id !== 'string' || !number.test(id)) throw new Error('非法详情编号');
      const body = verified(id);
      if (!clean(body)) throw new Error('详情为空');
      return Object.freeze({ id, ...part(body) });
    });
    const unread = new Map<string, string>();
    const provided = new Set(details.map((d) => d.id));
    for (const id of references(text)) {
      if (provided.has(id)) continue;
      const body = verified(id);
      if (!clean(body)) throw new Error('无法固定引用版本');
      unread.set(id, hash(body));
    }
    const s = Object.freeze({ request: r, ...part(text), details: Object.freeze(details), boundary: boundary(text) });
    if (guard(r) !== true || !this.matches(s, dir, text, unread)) throw new Error('纪要快照已变化');
    if (original !== fileId(file)) throw new Error('纪要原件已替换');
    this.issued.set(s, { dir, original, unread });
    issuers.set(s, this);
    return s;
  }

  private matches(s: NotesSnapshot, dir: string, current: string, unread: ReadonlyMap<string, string>) {
    if (this.dir(s.request.sessionId) !== dir || read(path.join(dir, NOTES_FILE)) !== current) return false;
    const verified = this.reader(s.request.sessionId, dir);
    // 仅快照已固定的详情、且凭据有效时，身份或正文漂移才是版本冲突。
    try {
      for (const [id, version] of unread) if (hash(verified(id)) !== version) return false;
      for (const d of s.details) if (verified(d.id) !== d.text) return false;
    } catch (error) {
      if (error instanceof DetailChanged) return false;
      throw error;
    }
    for (const id of references(current.slice(s.text.length))) verified(id);
    return true;
  }

  private ledger(id: string) { return path.join(this.state, 'notes-publications', hash(id)); }

  forget(id: string) {
    const root = this.ledger(id);
    try {
      if (!isRealDir(path.dirname(root)) || !isRealDir(root)) return;
      for (const name of fs.readdirSync(root)) if (/^(pending|head|copy|detail-[1-9]\d{0,8}|(?:slot-)?[a-f0-9]{64})\.json$/.test(name)) fs.unlinkSync(path.join(root, name));
      fs.rmdirSync(root);
    } catch { /* 与位置索引一样，永久删除尽力清理 */ }
  }

  private load(file: string): Receipt | undefined {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
    const { data, checksum } = JSON.parse(read(file));
    if (hash(JSON.stringify(data)) !== checksum || !/^[a-f0-9]{64}$/.test(data.request) || !/^[a-f0-9]{64}$/.test(data.identity)
      || !['prepared', 'committed', 'aborted'].includes(data.status) || !Number.isSafeInteger(data.high) || data.high < 0
      || !Array.isArray(data.assigned) || data.assigned.some((d: Allocation) => !number.test(d.id) || !data.staged[d.id])) {
      throw new Error('纪要凭据损坏');
    }
    return data;
  }

  private save(file: string, data: Receipt) {
    writeTextAtomicSync(file, JSON.stringify({ data, checksum: hash(JSON.stringify(data)) }));
  }

  // 目录内只放临时栅栏，不含正文。凭据丢失、目录换主时不能把新文件误认成旧版。
  private pending(root: string, dir: string) {
    for (const folder of [path.dirname(root), root]) {
      const st = fs.lstatSync(folder, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) throw new Error('纪要凭据目录异常');
    }
    const p = this.load(path.join(root, 'pending.json'));
    const fence = this.fence(dir);
    if (fs.lstatSync(fence, { throwIfNoEntry: false }) && (!p || read(fence) !== hash(JSON.stringify(p)))) {
      throw new Error('纪要发布凭据缺失');
    }
    if (p && (p.owner !== hash(dir) || p.status !== 'prepared')) throw new Error('纪要归属变化');
    return p;
  }

  private published(p: Receipt, dir: string) {
    const core = path.join(dir, NOTES_FILE);
    const bytes = Buffer.from(read(core));
    const id = fileId(core);
    const before = id === p.original && prefix(bytes, p.before);
    const after = id === p.replacement && prefix(bytes, p.after);
    if (before === after) throw new Error('无法判定纪要版本');
    if (after && p.assigned.some((d) => physical(detail(dir, d.id)) !== p.staged[d.id] || hash(read(detail(dir, d.id))) !== d.version)) {
      throw new Error('已发布详情不可核实');
    }
    return after;
  }

  // 信任边界是服务私有 state，不是可编辑的项目目录。校验和只检测损坏，不替代目录权限。
  // 仅在确认正文切换后或本机已核实复制时写入。凭据不能随文件包迁移。
  private attest(session: string, dir: string, actual: string, id: string, version: string, origin: string, identity: string) {
    if (!number.test(id)) throw new Unproven();
    const file = detail(actual, id);
    if (physical(file) !== identity || hash(read(file)) !== version || physical(file) !== identity) throw new Unproven();
    const data = { session: hash(session), owner: hash(dir), directory: physical(actual, true), id, identity, version, origin };
    const target = path.join(this.ledger(session), `detail-${id}.json`);
    const value = JSON.stringify({ data, checksum: hash(JSON.stringify(data)) });
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      if (read(target) !== value) throw new Unproven();
      return;
    }
    writeTextAtomicSync(target, value);
  }

  // 只读核对未结算事务：独立凭据、正文切换、文件身份和版本缺一不可。读者不结算。
  reader(session: string, dir: string, hidden?: Set<string>): (id: string) => string {
    const root = this.ledger(session);
    const p = this.pending(root, dir);
    const switched = p && this.published(p, dir);
    const assignments = new Map(p?.assigned.map((d) => [d.id, d] as const));
    if (p && !switched && hidden) for (const d of p.assigned) {
      const file = detail(dir, d.id);
      if (fs.lstatSync(file, { throwIfNoEntry: false }) && physical(file) === p.staged[d.id]) hidden.add(`${d.id}.md`);
    }
    return (id) => {
      if (!number.test(id)) throw new Unproven();
      const assigned = assignments.get(id);
      if (assigned && p) {
        if (!switched || physical(detail(dir, id)) !== p.staged[id]) throw new Unproven();
        const body = read(detail(dir, id));
        if (hash(body) !== assigned.version || physical(detail(dir, id)) !== p.staged[id]) throw new Unproven();
        return body;
      }
      try {
        const { data, checksum } = JSON.parse(read(path.join(root, `detail-${id}.json`)));
        if (hash(JSON.stringify(data)) !== checksum || data.session !== hash(session) || data.owner !== hash(dir)
          || data.directory !== physical(dir, true) || data.id !== id || !/^[a-f0-9]{64}$/.test(data.origin)) throw new Unproven();
        const file = detail(dir, id);
        if (physical(file) !== data.identity) throw new DetailChanged();
        const body = read(file);
        if (physical(file) !== data.identity || hash(body) !== data.version) throw new DetailChanged();
        return body;
      } catch (error) {
        if (error instanceof DetailChanged) throw error;
        throw new Unproven();
      }
    };
  }

  // 旧版单文件和外部包没有本机详情凭据；不能把带编号的残缺正文当作完整交接。
  requireStandalone(text: string) {
    if (references(text).size) throw new Unproven();
  }

  // 打包只使用已核实的那份字节，不在校验之后重新按路径取内容。
  bundleReader(session: string, dir: string) {
    const hidden = new Set<string>();
    const verified = this.reader(session, dir, hidden);
    const included = new Set<string>();
    return {
      read(name: string) {
        if (hidden.has(name)) return null;
        const id = /^([1-9]\d{0,8})\.md$/.exec(name)?.[1];
        if (id) {
          const body = verified(id);
          included.add(id);
          return Buffer.from(body);
        }
        if (/(?:^|[\\/])\d+\.md[ .]*$/i.test(name)) throw new Unproven();
        return undefined;
      },
      check(text: string) {
        for (const id of references(text)) if (!included.has(id)) throw new Unproven();
      },
    };
  }

  hasCopy(target: string) {
    const root = this.ledger(target);
    return !!fs.lstatSync(path.join(root, 'copy.json'), { throwIfNoEntry: false });
  }

  // 仅保存本机复制的指纹与随机暂存名。中断后复用同一个目录，不重签不同原件。
  localCopy(source: string, target: string, dir: string, cwd: string | undefined,
    entries: readonly { segments: string[]; data: Buffer }[], ids: string[],
    stage: (tmp: string) => void, install: (tmp: string) => void): 'copied' | 'restored' | 'occupied' {
    const root = this.ledger(target);
    const marker = path.join(root, 'copy.json');
    const from = this.locate(source);
    const files = new Map(entries.map(({ segments, data }) => [segments.join('/'), createHash('sha256').update(data).digest('hex')]));
    const intent = hash(JSON.stringify([source, target, dir, cwd && path.resolve(cwd), from, from && physical(from, true),
      [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]));
    const occupied = fs.readdirSync(dir).length !== 0;
    if (!isRemovableNotesDir(dir, target, this.state) || source === target) throw new Unproven();
    fs.mkdirSync(path.dirname(root), { recursive: true });
    if (!isRealDir(path.dirname(root))) throw new Unproven();
    if (fs.lstatSync(root, { throwIfNoEntry: false }) && !isRealDir(root)) throw new Unproven();
    let tmp: string;
    let identity: string;
    if (this.hasCopy(target)) {
      const { data, checksum } = JSON.parse(read(marker));
      if (hash(JSON.stringify(data)) !== checksum || data.intent !== intent || !/^[a-f0-9-]{36}$/.test(data.token)) throw new Unproven();
      tmp = path.join(path.dirname(dir), `.${target}.${data.token}.tmp`);
      identity = data.identity;
    } else {
      if (occupied) return 'occupied';
      fs.mkdirSync(root, { recursive: true });
      if (fs.readdirSync(root).length) throw new Unproven();
      const token = randomUUID();
      tmp = path.join(path.dirname(dir), `.${target}.${token}.tmp`);
      fs.mkdirSync(tmp);
      stage(tmp);
      identity = physical(tmp, true);
      const data = { intent, token, identity };
      writeTextAtomicSync(marker, JSON.stringify({ data, checksum: hash(JSON.stringify(data)) }));
    }
    const actual = occupied ? dir : tmp;
    if (physical(actual, true) !== identity) throw new Unproven();
    const walk = (folder: string, prefix: string) => {
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        const name = prefix + item.name;
        const file = path.join(folder, item.name);
        if (item.isDirectory()) walk(file, `${name}/`);
        else {
          if (!item.isFile() || !files.has(name) || fs.lstatSync(file).nlink !== 1
            || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== files.get(name)) throw new Unproven();
          files.delete(name);
        }
      }
    };
    walk(actual, '');
    if (files.size || physical(actual, true) !== identity) throw new Unproven();
    if (occupied) {
      const verified = this.reader(target, dir);
      for (const id of ids) verified(id);
      return 'restored';
    }
    this.attestCopy(source, target, dir, tmp, ids);
    if (physical(tmp, true) !== identity) throw new Unproven();
    install(tmp);
    return 'copied';
  }

  // 只给本机复制的全新目标签发；再次从源凭据取得版本，绝不信任包内的内容或编号。
  // 目录改名前绑定临时目录及文件的物理身份，切换失败的残留凭据不能用于其他目录。
  private attestCopy(source: string, target: string, dir: string, tmp: string, ids: string[]) {
    if (!ids.length) return;
    if (source === target || this.dir(target) !== dir) throw new Unproven();
    const from = this.dir(source);
    const verified = this.reader(source, from);
    for (const id of ids) {
      const version = hash(verified(id));
      this.attest(target, dir, tmp, id, version, hash(JSON.stringify([source, from, id, version])), physical(detail(tmp, id)));
    }
  }

  // 结算前不移除栅栏。失败只隔离本次独占安装且身份完全吻合的文件，不读其正文，
  // 不碰旧编号；隔离文件用 .tmp 后缀，交接不会携带。中断后重复执行可跳过已移走的项。
  private settle(root: string, dir: string, r: NotesRequest, guard: NotesGuard) {
    const p = this.pending(root, dir);
    if (!p || p.identity !== key(r) || p.request !== hash(r.requestId) || guard(r) !== true) {
      throw new Error('不能结算其他请求或已失效的授权');
    }
    const after = this.published(p, dir);
    if (!after) for (const d of p.assigned) {
      const target = detail(dir, d.id);
      if (!fs.lstatSync(target, { throwIfNoEntry: false })) continue;
      if (physical(target) !== p.staged[d.id]) throw new Error('详情归属不明');
      fs.renameSync(target, path.join(dir, `.${randomUUID()}.aborted.tmp`));
    }
    if (after) for (const d of p.assigned) this.attest(r.sessionId, dir, dir, d.id, d.version, p.identity, p.staged[d.id]);
    const final: Receipt = { ...p, status: after ? 'committed' : 'aborted' };
    this.save(path.join(root, `${p.identity}.json`), final);
    writeTextAtomicSync(path.join(root, `slot-${p.request}.json`), p.identity);
    this.save(path.join(root, 'head.json'), final);
    if (fs.lstatSync(this.fence(dir), { throwIfNoEntry: false })) fs.unlinkSync(this.fence(dir));
    fs.unlinkSync(path.join(root, 'pending.json'));
  }

  seal(s: NotesSnapshot, authorizeSeal: NotesGuard): 'committed' | 'aborted' | undefined {
    const issued = this.issued.get(s);
    if (!issued) return;
    const r = s.request;
    const root = this.ledger(r.sessionId);
    if (publishing.has(root)) return;
    publishing.add(root);
    try {
      const result = this.check(r, authorizeSeal);
      if (result.status === 'committed' || result.status === 'aborted') return result.status;
      if (result.status !== 'absent' || authorizeSeal(r) !== true) return;
      const { dir, original, unread } = issued;
      const file = path.join(dir, NOTES_FILE);
      const current = read(file);
      const tail = current.slice(s.text.length);
      if (fileId(file) !== original || !current.startsWith(s.text) || (tail && !s.text.endsWith('\n') && !/^\r?\n/.test(tail))
        || boundary(tail) !== null || !this.matches(s, dir, current, unread) || this.pending(root, dir)) return;
      // 仅凭 absent 不签发。原快照仍在同一文件、无未决发布后，原子写入永久拒交占位，
      // 即使写入后丢回执，重启也先检查该占位；不允许同号或其他尝试绕过。
      const slot = path.join(root, `slot-${hash(r.requestId)}.json`);
      if (fs.lstatSync(slot, { throwIfNoEntry: false })) return;
      writeTextAtomicSync(slot, `sealed:${key(r)}:${hash(dir)}`);
      if (this.check(r, authorizeSeal).status === 'aborted') return 'aborted';
    } catch { return; } finally { publishing.delete(root); }
  }

  reconcile(request: NotesRequest, guard: NotesGuard): NotesOutcome {
    if (!valid(request)) return { status: 'denied' };
    const r = freezeRequest(request);
    const root = this.ledger(r.sessionId);
    if (publishing.has(root)) return { status: 'unknown' };
    publishing.add(root);
    try { return this.check(r, guard); } finally { publishing.delete(root); }
  }

  private check(r: NotesRequest, guard: NotesGuard, candidate?: string): NotesOutcome {
    try {
      if (!valid(r) || guard(r) !== true) return { status: 'denied' };
      const root = this.ledger(r.sessionId);
      const dir = this.dir(r.sessionId);
      const pending = this.pending(root, dir);
      if (pending && (pending.request !== hash(r.requestId) || pending.identity !== key(r)
        || (candidate !== undefined && pending.candidate !== candidate))) return { status: 'conflict' };
      if (pending) this.settle(root, dir, r, guard);
      fs.mkdirSync(path.dirname(root), { recursive: true });
      if (!isRealDir(path.dirname(root))) return { status: 'unknown' };
      fs.mkdirSync(root, { recursive: true });
      if (!isRealDir(root)) return { status: 'unknown' };
      const head = this.load(path.join(root, 'head.json'));
      if (head && (head.owner !== hash(dir) || head.status === 'prepared')) return { status: 'unknown' };
      const slot = path.join(root, `slot-${hash(r.requestId)}.json`);
      const identity = fs.lstatSync(slot, { throwIfNoEntry: false }) ? read(slot) : undefined;
      if (guard(r) !== true) return { status: 'denied' };
      const p = this.load(path.join(root, `${key(r)}.json`));
      if (identity === `sealed:${key(r)}:${hash(dir)}`) {
        return { status: p || head?.request === hash(r.requestId) ? 'unknown' : 'aborted' };
      }
      if (identity !== undefined && identity !== key(r)) return { status: 'conflict' };
      if (!p && !identity && head?.request !== hash(r.requestId)) return { status: 'absent' };
      if (!p || !identity) return { status: 'unknown' };
      if (p.request !== hash(r.requestId) || p.owner !== hash(dir) || p.status === 'prepared') return { status: 'unknown' };
      if (p.identity !== key(r) || (candidate !== undefined && candidate !== p.candidate)) return { status: 'conflict' };
      return p.status === 'committed' ? { status: 'committed', assigned: p.assigned, version: p.after.version } : { status: 'aborted' };
    } catch { return { status: 'unknown' }; }
  }

  commitCandidate(s: NotesSnapshot, candidate: NotesCandidate, guard: NotesGuard): NotesOutcome {
    const issued = this.issued.get(s);
    if (!issued) return { status: 'invalid' };
    const { dir, unread } = issued;
    const r = s.request;
    const root = this.ledger(r.sessionId);
    const file = path.join(dir, NOTES_FILE);
    let tmp: string | undefined;
    let preparing = false;
    const staged = new Map<string, string>();
    if (publishing.has(root)) return { status: 'unknown' };
    publishing.add(root);
    try {
      const digest = hash(JSON.stringify([key(r), s.version, s.details.map((d) => [d.id, d.version]), [...unread], candidate]));
      const known = this.check(r, guard, digest);
      if (known.status !== 'absent') return known;
      if (this.dir(r.sessionId) !== dir) return { status: 'conflict' };
      const current = read(file);
      const tail = current.slice(s.text.length);
      if (!current.startsWith(s.text) || (tail && !s.text.endsWith('\n') && !/^\r?\n/.test(tail))
        || boundary(tail) !== null || !this.matches(s, dir, current, unread)) return { status: 'conflict' };
      const high = this.load(path.join(root, 'head.json'))?.high ?? 0;
      const next = plan(s, candidate, dir, current, high, unread);
      if (!next) return { status: 'invalid' };
      if (next === 'conflict' || next === 'restricted') return { status: next };
      const { after, additions } = next;
      if (additions.length && !ATOMIC_DETAIL_PUBLICATION) return { status: 'restricted' };
      // 即使两版互为前缀，文件身份也可区分改名与普通追加。
      tmp = stage(dir, after);
      const original = fileId(file);
      const replacement = fileId(tmp);
      if (original !== issued.original) return { status: 'conflict' };
      if (original === replacement) return { status: 'restricted' };
      for (const d of additions) staged.set(d.id, stage(dir, d.text));
      const receipt: Receipt = {
        owner: hash(dir), request: hash(r.requestId), identity: key(r), candidate: digest,
        original, replacement, before: stamp(current), after: stamp(after), status: 'prepared',
        assigned: additions.map(({ id, temp, version }) => ({ id, temp, version })),
        staged: Object.fromEntries([...staged].map(([id, name]) => [id, physical(name)])),
        high: additions.length ? Number(additions[additions.length - 1].id) : high,
      };
      if (guard(r) !== true) return { status: 'denied' };
      preparing = true;
      this.save(path.join(root, 'pending.json'), receipt);
      writeTextAtomicSync(this.fence(dir), hash(JSON.stringify(receipt)));
      for (const [id, name] of staged) {
        fs.linkSync(name, detail(dir, id));
        fs.unlinkSync(name);
        staged.delete(id);
      }
      if (guard(r) !== true) return { status: 'denied' };
      if (!this.matches(s, dir, current, unread) || fileId(file) !== original || fileId(tmp) !== replacement || read(tmp) !== after
        || additions.some((d) => physical(detail(dir, d.id)) !== receipt.staged[d.id] || read(detail(dir, d.id)) !== d.text)
        || JSON.stringify(this.pending(root, dir)) !== JSON.stringify(receipt) || read(file) !== current) {
        this.settle(root, dir, r, guard);
        return { status: 'conflict' };
      }
      fs.renameSync(tmp, file); // 唯一发布点；原路径的旧读者仍可访问全部旧详情。
      tmp = undefined;
      this.settle(root, dir, r, guard);
      return { status: 'committed', version: receipt.after.version, assigned: receipt.assigned };
    } catch (error) {
      return { status: error instanceof Unproven && !preparing ? 'restricted' : 'unknown' };
    } finally {
      publishing.delete(root);
      for (const name of staged.values()) try { fs.unlinkSync(name); } catch { /* 交接忽略暂存文件 */ }
      if (tmp) try { fs.unlinkSync(tmp); } catch { /* 没有正文引用 */ }
    }
  }
}
