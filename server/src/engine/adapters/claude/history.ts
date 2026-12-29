import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { HistoryPage, HistoryQuery, SessionKind } from '@cosyee/shared';
import { encodeCwd, encodeCwdCandidates, isSafeId, isSessionUuid } from '../../shared/pathIds.js';
import { branchTarget, HistoryFilter, newScan, pickTitle, scanLines, sliceHistoryPage, type ParsedHistory } from '../../shared/history.js';
import { parseLine } from '../../shared/jsonLines.js';
import { EngineFault, fault, type AdoptedSession, type CompactionSince, type NativeHistory, type NativeSessionRef } from '../../contract.js';
import { compactedIn } from '../compacted.js';
import type { AccountSites } from './accounts.js';
import type { Json } from './resources.js';

/** 原生 JSONL 不记录宿主消息元数据。按一页的消息 ID 批量查，避免逐条往返。 */
export type ClaudeMessageMeta = (native: NativeSessionRef, ids: readonly string[]) =>
  Promise<ReadonlyMap<string, Record<string, unknown>>>;

export interface LegacySession {
  accountId?: string;
  cwd?: string;
  kind?: SessionKind;
  parent?: AdoptedSession['parent'];
  model?: string;
  effort?: string;
  title?: string;
  /** 主目录找不到记录时再查的项目根目录 */
  fallbackRoot?(): string;
}

const invalid = () => fault('INVALID_ARGUMENT', '无效的 Claude 历史定位');
const missing = () => fault('SESSION_NOT_FOUND', '未找到 Claude 会话记录');

function check(ref: NativeSessionRef) {
  if (ref?.kind !== 'claude' || !isSessionUuid(ref.id)) throw invalid();
}

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw fault('ENGINE_UNAVAILABLE', '无法访问 Claude 历史目录');
  }
}

async function* lines(file: string) {
  const input = createReadStream(file, { encoding: 'utf8' });
  const reader = createInterface({ input, crlfDelay: Infinity });
  try { yield* reader; }
  catch { throw fault('ENGINE_UNAVAILABLE', '无法读取 Claude 历史'); }
  finally {
    reader.close();
    input.destroy();
  }
}

function matches(entry: Json, id: string) {
  const content = entry.message?.content;
  return entry.uuid === id || entry.attachment?.source_uuid === id || entry.message?.id === id ||
    Array.isArray(content) && content.some(b => b?.type === 'tool_use' && b.id === id);
}

function pageOf(parsed: ParsedHistory, version: string, q: HistoryQuery): HistoryPage {
  const before = q.before;
  let turns = typeof q.turns === 'number' ? Math.min(200, Math.max(1, q.turns)) : q.turns;
  if (q.locate) {
    const i = parsed.active.findIndex(x => (before === undefined || x.line < before) && matches(x.entry, q.locate!));
    if (i < 0) return { version, entries: [] };
    turns = 1;
    for (const start of parsed.realTurnOpeners) {
      if (before !== undefined && parsed.active[start].line >= before) break;
      if (start > i) turns++;
    }
  }
  const page = sliceHistoryPage(parsed, { before, turns, limit: Math.min(2000, Math.max(1, q.limit ?? 120)) });
  return { ...page, range: { ...page.range }, meta: page.meta && { ...page.meta }, version };
}

type Cached = { version: string; parsed: ParsedHistory; bytes: number };

export class ClaudeHistory implements NativeHistory {
  private readonly root: string;
  private readonly cache = new Map<string, Cached>();

  constructor(private sites: AccountSites, private legacy: (id: string) => LegacySession,
    private hostPath: (cwd: string) => string, private messageMeta?: ClaudeMessageMeta) {
    this.root = path.join(sites.base, 'projects');
  }

  // 不跟随项目目录或记录文件上的重解析点。冷认领不依赖 CLI 或账号在线。
  private async locate(id: string, cwd?: string, root = this.root) {
    if (!isSessionUuid(id)) throw invalid();
    const inDir = async (name: string) => {
      const dir = path.join(root, name);
      if (!(await stat(dir))?.isDirectory()) return null;
      const file = path.join(dir, id + '.jsonl');
      return (await stat(file))?.isFile() ? file : null;
    };
    if (cwd) {
      for (const name of encodeCwdCandidates(cwd)) {
        const file = await inDir(name);
        if (file) return file;
      }
      return null;
    }
    if (!(await stat(root))?.isDirectory()) return null;
    for await (const entry of await fs.opendir(root)) {
      if (!entry.isDirectory()) continue;
      const file = await inDir(entry.name);
      if (file) return file;
    }
    return null;
  }

  private async read(file: string, q: HistoryQuery, sidechain = false): Promise<HistoryPage> {
    const st = await stat(file);
    if (!st?.isFile()) throw missing();
    const version = 'claude.1.' + st.size + '.' + st.mtimeMs;
    if (!q.locate && q.before === undefined && q.since === version) return { version, unchanged: true, entries: [] };
    let item = this.cache.get(file);
    this.cache.delete(file);
    if (item?.version !== version) {
      const filter = new HistoryFilter();
      for await (const line of lines(file)) {
        if (sidechain) {
          const entry = parseLine(line);
          if (entry?.isSidechain) {
            filter.push(JSON.stringify({ ...entry, isSidechain: false }));
            continue;
          }
        }
        filter.push(line);
      }
      item = { parsed: filter.parsed(), bytes: filter.estimatedBytes, version };
    }
    // 复用同一版活动分支，限制长会话和大量冷会话的常驻内存。
    const max = 32 * 1024 * 1024;
    if (item.bytes <= max) {
      let bytes = [...this.cache.values()].reduce((sum, c) => sum + c.bytes, item.bytes);
      for (const [key, old] of this.cache) {
        if (bytes <= max && this.cache.size < 8) break;
        bytes -= old.bytes;
        this.cache.delete(key);
      }
      this.cache.set(file, item);
    }
    return structuredClone(pageOf(item.parsed, version, q));
  }

  async page(ref: NativeSessionRef, cwd: string, q: HistoryQuery) {
    check(ref);
    const file = await this.locate(ref.id, cwd);
    if (!file) return { version: '', entries: [] };
    const page = await this.read(file, q);
    if (this.messageMeta && page.entries.length) {
      const users = new Map<string, Json>();
      for (const entry of page.entries as Json[]) {
        const id = entry.attachment?.source_uuid ?? (entry.type === 'user' ? entry.uuid : undefined);
        if (typeof id === 'string') users.set(id, entry);
      }
      if (users.size) {
        const meta = await this.messageMeta(ref, [...users.keys()]);
        for (const [id, entry] of users) if (meta.has(id)) entry.meta = meta.get(id);
      }
    }
    return page;
  }

  async compactedAfter(ref: NativeSessionRef, cwd: string, since: CompactionSince) {
    check(ref);
    const file = await this.locate(ref.id, cwd);
    if (!file) throw missing();
    return compactedIn(file, since, 'compact_boundary', e => e.type === 'system' && e.subtype === 'compact_boundary');
  }

  async toolDetail(ref: NativeSessionRef, cwd: string, id: string) {
    check(ref);
    const file = await this.locate(ref.id, cwd);
    if (!file || !id) return null;
    let call: Json | undefined;
    for await (const line of lines(file)) {
      if (!line.includes(id)) continue;
      const e = parseLine(line);
      if (!Array.isArray(e?.message?.content)) continue;
      for (const b of e.message.content) {
        if (b?.type === 'tool_use' && b.id === id) call = b;
        if (b?.type === 'tool_result' && b.tool_use_id === id) return { call, result: b, toolUseResult: e.toolUseResult };
      }
    }
    return call ? { call } : null;
  }

  async subagent(ref: NativeSessionRef, cwd: string, id: string, q: HistoryQuery) {
    check(ref);
    if (!isSafeId(id)) throw invalid();
    const file = await this.locate(ref.id, cwd);
    if (!file) throw missing();
    const sources = Array.isArray(ref.extra?.parents) ? ref.extra.parents.filter(isSessionUuid) : [];
    const fallback = (await this.toolDetail(ref, cwd, id))?.toolUseResult?.agentId;
    for (const sid of [ref.id, ...sources]) {
      const parent = path.join(path.dirname(file), sid);
      const dir = path.join(parent, 'subagents');
      if (!(await stat(parent))?.isDirectory() || !(await stat(dir))?.isDirectory()) continue;
      if (isSafeId(fallback)) {
        const target = path.join(dir, 'agent-' + fallback + '.jsonl');
        if ((await stat(target))?.isFile()) return this.read(target, q, true);
      }
      for await (const item of await fs.opendir(dir)) {
        const key = /^agent-([A-Za-z0-9_-]+)\.meta\.json$/.exec(item.name)?.[1];
        if (!item.isFile() || !key) continue;
        const meta = path.join(dir, item.name);
        if (((await stat(meta))?.size ?? 0) > 64 * 1024) continue;
        const raw = await fs.readFile(meta, 'utf8').catch(() => '');
        if (parseLine(raw)?.toolUseId === id) return this.read(path.join(dir, 'agent-' + key + '.jsonl'), q, true);
      }
    }
    throw missing();
  }

  async remove(ref: NativeSessionRef, cwd: string) {
    check(ref);
    const file = await this.locate(ref.id, cwd);
    if (!file) return;
    const dir = path.join(path.dirname(file), ref.id);
    // 只删除该 UUID 的原生数据，不递归跟随用户目录中的 junction。
    const sub = path.join(dir, 'subagents');
    if ((await stat(dir))?.isDirectory() && (await stat(sub))?.isDirectory()) {
      for await (const item of await fs.opendir(sub)) {
        if (!item.isFile() || !/^agent-[\w-]+\.(meta\.json|jsonl)$/.test(item.name)) continue;
        const target = path.join(sub, item.name);
        await fs.unlink(target);
        this.cache.delete(target);
      }
      await fs.rmdir(sub).catch(() => {});
      await fs.rmdir(dir).catch(() => {});
    }
    await fs.unlink(file);
    this.cache.delete(file);
  }

  async adopt(id: string): Promise<AdoptedSession | null> {
    if (!isSessionUuid(id)) return null;
    const legacy = this.legacy(id);
    let file = await this.locate(id, legacy.cwd);
    let isolated = false;
    if (!file && legacy.fallbackRoot) {
      file = await this.locate(id, legacy.cwd, legacy.fallbackRoot());
      isolated = !!file;
    }
    if (!file) return null;
    const scan = newScan();
    for await (const line of lines(file)) scanLines([line], scan);
    const cwd = legacy.cwd ?? (scan.cwd && this.hostPath(scan.cwd));
    if (!cwd || !path.isAbsolute(cwd) || !legacy.accountId) throw missing();
    if (isolated) await this.publish(file, id, cwd, undefined, true);
    return { native: { kind: 'claude', id }, cwd, accountId: legacy.accountId, kind: legacy.kind, parent: legacy.parent,
      model: legacy.model ?? scan.model, effort: legacy.effort, title: legacy.title ?? pickTitle(scan, id),
      createdAt: (await stat(file))?.birthtimeMs };
  }

  async migrate(m: { native: NativeSessionRef; from: string; to: string; cwd: string }) {
    check(m.native);
    const { home } = await this.sites.resolve(m.to);
    const source = await this.locate(m.native.id, m.cwd);
    if (!source) throw missing();
    // 订阅和 API 账号经 projects 链接访问同一份记录。切换只验证可达性，不改源文件。
    const projects = path.join(home, 'projects');
    const [shared, target] = await Promise.all([this.root, projects].map(dir => fs.realpath(dir).catch(() => null)));
    if (!shared || shared !== target) throw fault('ACCOUNT_UNAVAILABLE', '目标账号未连接共享 Claude 历史');
    return m.native;
  }

  async fork(ref: NativeSessionRef, cwd: string, anchor?: string): Promise<NativeSessionRef> {
    check(ref);
    if (anchor !== undefined && !isSafeId(anchor)) throw invalid();
    const host = this.hostPath(cwd);
    const file = await this.locate(ref.id, host);
    if (!file) throw missing();
    const id = crypto.randomUUID();
    await this.publish(file, id, host, anchor);
    const parents = Array.isArray(ref.extra?.parents) ? ref.extra.parents.filter(isSessionUuid) : [];
    return { kind: 'claude', id, extra: { parents: [ref.id, ...parents] } };
  }

  // 同目录临时文件，截断到最后一条完整对话记录，发布前读者看不到半份历史。
  private async publish(file: string, id: string, cwd: string, anchor?: string, importLegacy = false) {
    const dir = path.join(this.root, encodeCwd(cwd));
    await fs.mkdir(dir, { recursive: true });
    if (!(await stat(dir))?.isDirectory()) throw invalid();
    const dest = path.join(dir, id + '.jsonl');
    const tmp = dest + '.' + crypto.randomUUID() + '.tmp';
    try {
      if (importLegacy) await fs.copyFile(file, tmp, fs.constants.COPYFILE_EXCL);
      else await this.writeFork(file, tmp, id, anchor);
      if (await stat(dest)) throw fault('CONFLICT', 'Claude 会话已存在');
      await fs.rename(tmp, dest);
    } catch (e) {
      await fs.unlink(tmp).catch(() => {});
      if (e instanceof EngineFault) throw e;
      throw fault('ENGINE_UNAVAILABLE', '无法写入 Claude 历史');
    }
  }

  private async writeFork(file: string, tmp: string, id: string, anchor?: string) {
    const out = await fs.open(tmp, 'wx', 0o600);
    try {
      let found = anchor === undefined;
      let size = 0, keep = 0, buffer = '';
      for await (const line of lines(file)) {
        const e = parseLine(line);
        if (!e) continue;
        const target = anchor !== undefined && branchTarget(e, anchor);
        if (typeof target === 'string') throw fault('INVALID_ARGUMENT', target);
        if (target) {
          found = true;
          break;
        }
        e.sessionId = id;
        const data = JSON.stringify(e) + '\n';
        buffer += data;
        if (buffer.length >= 65536) {
          await out.writeFile(buffer);
          buffer = '';
        }
        size += Buffer.byteLength(data);
        if (['user', 'assistant', 'system'].includes(e.type)) keep = size;
      }
      if (!found || !keep) throw fault('INVALID_ARGUMENT', '未找到可分叉的历史内容');
      if (buffer) await out.writeFile(buffer);
      await out.truncate(keep);
    } finally {
      await out.close();
    }
  }
}
