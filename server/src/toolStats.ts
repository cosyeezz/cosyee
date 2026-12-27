// 跨会话的工具累计调用次数：扫描 projects 下所有会话记录（含子智能体的 agent-*.jsonl），按工具名计数。
// 会话记录只追加不改写，所以每个文件记下已读到的字节位置，之后只读新增部分；结果落盘到 ~/.cosyee/tool-stats.json，
// 重启后也是增量扫描。文件变短（被改写）就从头重扫；文件不在了（会话被删除）它的计数一并去掉。
// 只数 type:"assistant" 行里的 tool_use：同一文件里的 api-request-blob 行是请求体副本，会重复出现同一批 tool_use。
// 同时按 skill 名计数：模型调用 Skill 工具（input.skill）与用户输入 /名字（user 行的 <command-name>）。
// 斜杠命令里也有 /clear 之类的内置命令，这里不区分，前端只取 skill 列表里有的名字。
import fs from 'node:fs';
import path from 'node:path';
import { canonicalCosyeeToolName, type RecentCall, type RecentCalls, type ToolStats } from '@cosyee/shared';
import { cosyeeHome, projectsDir } from './paths.js';
import { parseLine } from './engine/shared/jsonLines.js';

export interface RecentRecord {
  at: number;
  summary: string;
}

export interface FileRecent {
  tools: Record<string, RecentRecord[]>;
  skills: Record<string, RecentRecord[]>;
}

interface FileEntry {
  /** 已统计到的字节位置（总在某个换行之后） */
  offset: number;
  counts: Record<string, number>;
  /** skill 名 -> 调用次数（模型调用 + 用户 /名字） */
  skills: Record<string, number>;
  /** 每个工具 / skill 在该文件里最近 5 条调用记录 */
  recent: FileRecent;
}

interface CacheFile {
  /** v3 起带 recent；旧版本（含 v2）缓存直接丢弃重扫 */
  v: 3;
  files: Record<string, FileEntry>;
}

const CHUNK = 256 * 1024;
const SCAN_CONCURRENCY = 16;
const NL = 0x0a;
const RECENT_PER_FILE = 5;
const SUMMARY_MAX = 120;
const SUMMARY_FIELDS = [
  'command',
  'file_path',
  'path',
  'pattern',
  'url',
  'query',
  'skill',
  'description',
  'prompt',
] as const;

const CMD_NAME_RE = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;
const CMD_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;

/** 压成单行并截断到 SUMMARY_MAX 字符以内 */
function truncateSummary(raw: string): string {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length <= SUMMARY_MAX) return s;
  return `${s.slice(0, SUMMARY_MAX - 1)}…`;
}

/** 从 tool_use.input 提取简短摘要（≤120 字符） */
export function summarizeInput(input: unknown): string {
  if (typeof input === 'string') return truncateSummary(input);
  if (!input || typeof input !== 'object') return '';
  if (!Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const k of SUMMARY_FIELDS) {
      const v = rec[k];
      if (typeof v === 'string' && v.trim()) return truncateSummary(v);
    }
    if (Object.keys(rec).length === 0) return '';
  }
  try {
    return truncateSummary(JSON.stringify(input));
  } catch {
    return '';
  }
}

function parseTimestamp(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

function pushRecent(map: Record<string, RecentRecord[]>, name: string, rec: RecentRecord): void {
  const list = map[name];
  if (!list) {
    map[name] = [rec];
  } else {
    list.push(rec);
    if (list.length > RECENT_PER_FILE) list.shift();
  }
}

function cloneRecentMap(m: Record<string, RecentRecord[]> | undefined): Record<string, RecentRecord[]> {
  const out: Record<string, RecentRecord[]> = {};
  if (!m) return out;
  for (const [k, v] of Object.entries(m)) out[k] = v.slice();
  return out;
}

function parseFileMeta(root: string, file: string): { project: string; sessionId: string; subagent: boolean } {
  const rel = path.relative(root, file);
  const parts = rel.split(path.sep);
  const project = parts[0] ?? '';
  if (parts.length >= 4 && parts[2] === 'subagents') {
    return { project, sessionId: parts[1] ?? '', subagent: true };
  }
  const base = parts[parts.length - 1] ?? '';
  return { project, sessionId: base.replace(/\.jsonl$/, ''), subagent: false };
}

/** user 行的文字（字符串或 text 块拼接） */
function userText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('\n');
}

/**
 * 统计一段完整行里的工具调用，累加到 counts；seen 用来去掉同一文件里重复的 tool_use id。
 * 传了 skills 时顺带按 skill 名计数（Skill 工具的 input.skill；用户输入的 /名字）。
 * 传了 recent 时顺带为每个工具 / skill 保留最近 RECENT_PER_FILE 条调用记录。
 */
export function countToolUses(
  lines: Iterable<string>,
  counts: Record<string, number>,
  seen?: Set<string>,
  skills?: Record<string, number>,
  recent?: FileRecent,
): void {
  const addSkill = (name: unknown, at: number, summary: string): void => {
    if (!skills || typeof name !== 'string') return;
    const n = name.trim().replace(/^\//, '');
    if (!n) return;
    skills[n] = (skills[n] ?? 0) + 1;
    if (recent) pushRecent(recent.skills, n, { at, summary });
  };
  for (const line of lines) {
    // 用户输入 /名字：只看真实的 user 行（isMeta 是注入的正文，不算）
    if (skills && line.includes('<command-name>') && line.includes('"user"')) {
      const e = parseLine(line);
      if (e?.type === 'user' && !e.isMeta) {
        const text = userText(e.message?.content);
        const m = CMD_NAME_RE.exec(text);
        if (m) {
          const argsMatch = CMD_ARGS_RE.exec(text);
          const summary = argsMatch ? truncateSummary(argsMatch[1]) : '';
          addSkill(m[1], parseTimestamp(e.timestamp), summary);
        }
      }
      continue;
    }
    // 绝大多数行没有工具调用，先用字符串判断，省掉 JSON 解析
    if (!line.includes('"tool_use"') || !line.includes('"assistant"')) continue;
    const e = parseLine(line);
    if (e?.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
    const at = parseTimestamp(e.timestamp);
    for (const b of e.message.content) {
      if (b?.type !== 'tool_use' || typeof b.name !== 'string' || !b.name) continue;
      if (seen && typeof b.id === 'string') {
        if (seen.has(b.id)) continue;
        seen.add(b.id);
      }
      const statName = typeof b.rawTool === 'string' && b.rawTool ? canonicalCosyeeToolName(b.rawTool) : b.name;
      counts[statName] = (counts[statName] ?? 0) + 1;
      const summary = recent ? summarizeInput(b.input) : '';
      if (recent) pushRecent(recent.tools, statName, { at, summary });
      if (statName === 'Skill' || b.name === 'Skill') {
        const skillSummary =
          recent && typeof b.input?.args === 'string' && b.input.args.trim()
            ? truncateSummary(b.input.args)
            : summary;
        addSkill(b.input?.skill, at, skillSummary);
      }
    }
  }
}

/** 从 offset 读到文件末尾最后一个换行，返回新的 offset（没有完整新行时不变） */
async function scanFrom(
  file: string,
  offset: number,
  size: number,
  counts: Record<string, number>,
  skills: Record<string, number>,
  recent: FileRecent,
): Promise<number> {
  const fh = await fs.promises.open(file, 'r');
  const seen = new Set<string>();
  try {
    let pos = offset;
    let carry = Buffer.alloc(0);
    while (pos < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const end = data.lastIndexOf(NL);
      if (end < 0) {
        carry = Buffer.from(data);
        continue;
      }
      countToolUses(data.subarray(0, end).toString('utf8').split('\n'), counts, seen, skills, recent);
      carry = Buffer.from(data.subarray(end + 1));
      offset = pos - carry.length;
    }
    return offset;
  } finally {
    await fh.close();
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** projects 下所有会话记录：<项目>/<会话>.jsonl 与 <项目>/<会话>/subagents/agent-*.jsonl */
async function listTranscripts(root: string): Promise<{ files: string[]; sessions: number }> {
  const files: string[] = [];
  let sessions = 0;
  const dirs = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  const projDirs = dirs.filter((d) => d.isDirectory()).map((d) => path.join(root, d.name));
  const subDirs: string[] = [];

  await mapLimit(projDirs, SCAN_CONCURRENCY, async (proj) => {
    const items = await fs.promises.readdir(proj, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      if (it.isFile() && it.name.endsWith('.jsonl')) {
        files.push(path.join(proj, it.name));
        sessions++;
      } else if (it.isDirectory()) {
        subDirs.push(path.join(proj, it.name, 'subagents'));
      }
    }
  });

  await mapLimit(subDirs, SCAN_CONCURRENCY, async (sub) => {
    const agents = await fs.promises.readdir(sub).catch(() => [] as string[]);
    for (const a of agents) {
      if (a.startsWith('agent-') && a.endsWith('.jsonl')) files.push(path.join(sub, a));
    }
  });

  return { files, sessions };
}

export class ToolStatsStore {
  private cache: CacheFile | null = null;
  private running: Promise<ToolStats> | null = null;
  private lastResult: { at: number; stats: ToolStats } | null = null;

  constructor(
    private readonly root: () => string = projectsDir,
    private readonly cacheFile: string = path.join(cosyeeHome(), 'tool-stats.json'),
    private readonly ttlMs: number = 0,
  ) {}

  /** 增量扫描并返回合计；同时只跑一次，并发请求共用结果 */
  get(): Promise<ToolStats> {
    if (this.ttlMs > 0 && this.lastResult && Date.now() - this.lastResult.at < this.ttlMs) {
      return Promise.resolve(this.lastResult.stats);
    }
    this.running ??= this.scan()
      .then((stats) => {
        this.lastResult = { at: Date.now(), stats };
        return stats;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** 跨会话查询单个工具或 skill 的近期调用记录（复用 get() 的增量扫描与并发去重） */
  async recent(kind: 'tool' | 'skill', name: string, limit = 10): Promise<RecentCalls> {
    const stats = await this.get();
    const cache = this.cache;
    const total = kind === 'tool' ? (stats.counts[name] ?? 0) : (stats.skills?.[name] ?? 0);
    const items: RecentCall[] = [];
    if (cache) {
      const root = this.root();
      for (const [file, ent] of Object.entries(cache.files)) {
        const bucket = kind === 'tool' ? ent.recent?.tools : ent.recent?.skills;
        const list = bucket?.[name];
        if (!list?.length) continue;
        const meta = parseFileMeta(root, file);
        for (const r of list) {
          items.push({
            at: r.at,
            summary: r.summary,
            sessionId: meta.sessionId,
            project: meta.project,
            ...(meta.subagent ? { subagent: true } : {}),
          });
        }
      }
    }
    items.sort((a, b) => b.at - a.at);
    const capped = Math.max(0, Math.floor(limit));
    return { name, kind, total, items: items.slice(0, capped) };
  }

  private async load(): Promise<CacheFile> {
    if (this.cache) return this.cache;
    try {
      const j = JSON.parse(await fs.promises.readFile(this.cacheFile, 'utf8'));
      if (j?.v === 3 && j.files && typeof j.files === 'object') return (this.cache = j as CacheFile);
    } catch {
      // 没有缓存或已损坏：从头扫
    }
    return (this.cache = { v: 3, files: {} });
  }

  private async scan(): Promise<ToolStats> {
    const cache = await this.load();
    const { files, sessions } = await listTranscripts(this.root());
    const next: Record<string, FileEntry> = {};
    let changed = files.length !== Object.keys(cache.files).length;
    await mapLimit(files, SCAN_CONCURRENCY, async (f) => {
      const st = await fs.promises.stat(f).catch(() => null);
      if (!st) return;
      let ent = cache.files[f];
      if (!ent || st.size < ent.offset) {
        ent = { offset: 0, counts: {}, skills: {}, recent: { tools: {}, skills: {} } };
      }
      if (st.size > ent.offset) {
        const counts = { ...ent.counts };
        const skills = { ...ent.skills };
        const recent: FileRecent = {
          tools: cloneRecentMap(ent.recent?.tools),
          skills: cloneRecentMap(ent.recent?.skills),
        };
        try {
          const offset = await scanFrom(f, ent.offset, st.size, counts, skills, recent);
          if (offset !== ent.offset) {
            ent = { offset, counts, skills, recent };
            changed = true;
          }
        } catch {
          // 读失败（被占用 / 刚被删）：沿用上次的结果
        }
      }
      next[f] = ent;
    });
    cache.files = next;
    if (changed) await this.save(cache);

    const counts: Record<string, number> = {};
    const skills: Record<string, number> = {};
    for (const e of Object.values(next)) {
      for (const [k, n] of Object.entries(e.counts)) counts[k] = (counts[k] ?? 0) + n;
      for (const [k, n] of Object.entries(e.skills ?? {})) skills[k] = (skills[k] ?? 0) + n;
    }
    return { counts, skills, sessions, at: Date.now() };
  }

  private async save(cache: CacheFile): Promise<void> {
    try {
      await fs.promises.mkdir(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(cache));
      await fs.promises.rename(tmp, this.cacheFile);
    } catch {
      // 写缓存失败不影响结果，下次重扫
    }
  }
}
