// 委派执行过程的落盘：会话记录里 delegate 只有最终结果，刷新 / 重启后想看过程只能靠这里。
// 每个委派一个文件 <dir>/<会话 id>/<toolUseId>.jsonl，条目形状同 claude 的子代理记录，前端用同一套代码还原成子代理的会话流。
import { DelegateStore, type DelegateCommit } from './store.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  type CachePoint,
  COSYEE_USAGE_SUBTYPE,
  DELEGATE_COMPACT_SUBTYPE,
  DELEGATE_ROUTE_SUBTYPE,
  type DelegateAccountGroup,
  type DelegateJobState,
  type DelegateNotification,
  type DelegateRunFallback,
  type DelegateRunRoute,
  delegateRouteOf,
  isCosyeeUsageEvent,
  isDelegateAccountGroup,
  isDelegateBackendId,
  pushCachePoint,
  type SubagentRoute,
} from '@cosyee/shared';
import { isSafeId } from '../paths.js';
import { parseLine, type Json } from '../transcript.js';
import { ACCOUNT_ID_RE } from '../workspaces.js';
import { DELEGATE_PROMPT_SUBTYPE } from '../systemPrompt/delegate.js';
import { DELEGATE_WARN_SUBTYPE } from './mcp.js';

const DELEGATE_USAGE_CACHE_MAX = 512;
const DELEGATE_USAGE_CONCURRENCY = 16;
const INDEX_FILE_CACHE_MAX = 256;
const JOBS_FILE_CACHE_MAX = 256;

const delegateUsageFileCache = new Map<string, { mtimeMs: number; size: number; points: CachePoint[] }>();
const indexFileCache = new Map<string, { mtimeMs: number; size: number; entries: DelegateIndexEntry[] }>();
const jobsFileCache = new Map<string, { mtimeMs: number; size: number; data: PersistedJobs | null }>();

function lruSet<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function readDelegateUsagePoints(file: string): Promise<CachePoint[]> {
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return [];
  }
  const hit = delegateUsageFileCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    lruSet(delegateUsageFileCache, file, hit, DELEGATE_USAGE_CACHE_MAX);
    return hit.points;
  }
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch {
    return [];
  }
  const points: CachePoint[] = [];
  for (const line of raw.split('\n')) {
    if (!line || !line.includes(COSYEE_USAGE_SUBTYPE)) continue;
    const e = parseLine(line);
    if (isCosyeeUsageEvent(e)) pushCachePoint(points, e.point);
  }
  lruSet(delegateUsageFileCache, file, { mtimeMs: st.mtimeMs, size: st.size, points }, DELEGATE_USAGE_CACHE_MAX);
  return points;
}

export interface DelegateIdRecord {
  backend: string;
  /** 账号类型（group）；旧记录缺失时按 backend / 账号推断 */
  group?: DelegateAccountGroup;
  sessionId?: string;
  /** 创建或当前续接该委派会话的后端账号 id；旧记录缺失视为 'default' */
  accountId?: string;
  agent: string;
  cwd: string;
  createdAt: number;
  /** 原始委派的 toolUseId：job 被回收后续接沿用它，记录仍写原 <toolUseId>.jsonl；旧记录缺失 */
  toolUseId?: string;
}

export interface PersistedJob {
  conversationId: string;
  toolUseId: string;
  description: string;
  agent: string;
  background: boolean;
  state: DelegateJobState;
  startedAt: number;
  endedAt?: number;
  error?: string;
  /** 原始任务参数：服务重启恢复 running 任务时用于续接或重发 */
  prompt?: string;
  cwd?: string;
  /** cwd 由调用方显式指定（跨机后端只在这种情况下带目录过去） */
  cwdExplicit?: boolean;
  route?: SubagentRoute | null;
  /** 仅用于自动恢复这一次运行，主动续聊时不沿用。 */
  requestedAccountId?: string;
  skills?: string[];
  /** 累计工具调用次数（跨 gen 累计，重启后恢复） */
  toolCalls?: number;
  /** 原为前台委派，因服务重启转为后台续跑 */
  wasForeground?: boolean;
  /** 最近一次宿主自动压缩的交接笔记（随任务持久化，不写入项目目录） */
  compactNote?: string;
}

export interface PersistedJobs {
  jobs: PersistedJob[];
  pendingNotifications: DelegateNotification[];
  /** 已送达主会话但尚未用 delegate_result 读完的通知（重启保留，供压缩后提醒） */
  unreadNotifications?: DelegateNotification[];
}

/** 会话级委派索引条目（落盘在 <dir>/<sid>/index.json，不随 MAX_JOBS 淘汰） */
export interface DelegateIndexEntry {
  toolUseId: string;
  conversationId: string;
  description: string;
  agent: string;
  background: boolean;
  state: DelegateJobState;
  startedAt: number;
  endedAt?: number;
  route?: DelegateRunRoute;
  error?: string;
  wasForeground?: boolean;
}

export type DelegateUsageSource = 'claude' | 'codex' | 'agy' | 'codebuddy' | 'dsh' | 'pi' | 'kirocli';

export interface DelegateUsageRecord {
  /** 委派任务 conversationId；没有 jobs.json 元信息时回退为 toolUseId */
  agentId: string;
  /** 委派工具调用 id */
  toolUseId: string;
  /** 子代理类型（来自 jobs.json 或 ids/<convId>.json）；没有时省略 */
  agentType?: string;
  /** 委派后端来源；未知时省略 */
  source?: DelegateUsageSource;
  /** 按 point.id 去重合并后的逐次请求用量 */
  points: CachePoint[];
}

const DELEGATE_SOURCES = new Set<DelegateUsageSource>(['claude', 'codex', 'agy', 'codebuddy', 'dsh', 'pi', 'kirocli']);

function asDelegateSource(v: unknown): DelegateUsageSource | undefined {
  return typeof v === 'string' && DELEGATE_SOURCES.has(v as DelegateUsageSource) ? (v as DelegateUsageSource) : undefined;
}

export function inferSourceFromPoints(points: readonly CachePoint[]): DelegateUsageSource | undefined {
  for (const p of points) {
    if (p.id.startsWith('codex:')) return 'codex';
    if (p.id.startsWith('agy:')) return 'agy';
    if (p.id.startsWith('codebuddy:')) return 'codebuddy';
    if (p.id.startsWith('dsh:')) return 'dsh';
    if (p.id.startsWith('pi:')) return 'pi';
    if (p.id.startsWith('kirocli:')) return 'kirocli';
    if (p.id.startsWith('msg_')) return 'claude';
  }
  return undefined;
}

export interface DelegateRecorderOptions {
  retentionMs?: number;
  now?: () => number;
  forkSrcOf?: (id: string) => string | null;
}

/** 单个委派的记录上限，超过后不再写 */
const FILE_MAX = 8 * 1024 * 1024;
/** 全局结果与 id 映射保留 30 天 */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const JOB_STATES = new Set<DelegateJobState>(['running', 'resuming', 'paused', 'done', 'error', 'stopped']);

interface Rec {
  file: string;
  /** 已写入（含排队中）的字节数；null = 还没看过文件现有大小 */
  size: number | null;
  /** 当前流式消息的元信息（跨同消息内多个内容块保持，遇到新消息或完整 assistant/user 条目时重置） */
  msg: { id: string; model?: string } | null;
  /** 还在流式输出、没写盘的内容块（文字或思考） */
  open: { id: string; model?: string; kind: 'text' | 'thinking'; text: string; at: string } | null;
  effort?: string;
  chain: Promise<void>;
}

const EDIT_TOOL_NAMES = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'edit', 'write', 'delete', 'move']);

function parsePersistedRoute(v: unknown): SubagentRoute | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Partial<SubagentRoute>;
  if (!isDelegateBackendId(r.backend) || !isDelegateAccountGroup(r.group)) return undefined;
  return {
    backend: r.backend,
    group: r.group,
    model: typeof r.model === 'string' ? r.model : null,
    effort: typeof r.effort === 'string' ? r.effort : null,
  };
}

function parseStoredFallback(v: unknown): DelegateRunFallback | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const from = o.from && typeof o.from === 'object' ? (o.from as Record<string, unknown>) : null;
  if (typeof o.reason !== 'string' || (o.to !== 'default' && o.to !== 'accountDefault' && o.to !== 'chain') || !from) return undefined;
  if (!isDelegateBackendId(from.backend) || typeof from.accountId !== 'string' || !from.accountId) return undefined;
  return {
    reason: o.reason,
    to: o.to,
    ...(o.skipped === true ? { skipped: true } : {}),
    from: {
      backend: from.backend,
      accountId: from.accountId,
      ...(typeof from.model === 'string' && from.model ? { model: from.model } : {}),
    },
  };
}

function parseStoredRunRoute(v: unknown): DelegateRunRoute | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if ((!isDelegateBackendId(o.backend) && o.backend !== 'remote') || typeof o.accountId !== 'string' || !o.accountId) return undefined;
  const fallback = parseStoredFallback(o.fallback);
  return {
    backend: o.backend,
    accountId: o.accountId,
    ...(typeof o.model === 'string' && o.model ? { model: o.model } : {}),
    ...(typeof o.effort === 'string' && o.effort ? { effort: o.effort } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

function parseIndexEntry(v: unknown): DelegateIndexEntry | null {
  if (!v || typeof v !== 'object') return null;
  const j = v as Partial<DelegateIndexEntry>;
  if (
    typeof j.toolUseId !== 'string' ||
    !j.toolUseId ||
    typeof j.conversationId !== 'string' ||
    typeof j.description !== 'string' ||
    typeof j.agent !== 'string' ||
    typeof j.background !== 'boolean' ||
    !j.state ||
    !JOB_STATES.has(j.state) ||
    typeof j.startedAt !== 'number' ||
    !Number.isFinite(j.startedAt)
  ) {
    return null;
  }
  const route = parseStoredRunRoute(j.route);
  return {
    toolUseId: j.toolUseId,
    conversationId: j.conversationId,
    description: j.description,
    agent: j.agent,
    background: j.background,
    state: j.state,
    startedAt: j.startedAt,
    ...(typeof j.endedAt === 'number' && Number.isFinite(j.endedAt) ? { endedAt: j.endedAt } : {}),
    ...(route ? { route } : {}),
    ...(typeof j.error === 'string' && j.error ? { error: j.error } : {}),
    ...(j.wasForeground === true ? { wasForeground: true } : {}),
  };
}

async function readJsonlRouteMeta(file: string): Promise<{ route?: DelegateRunRoute; firstTs?: number; lastTs?: number }> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch {
    return {};
  }
  let route: DelegateRunRoute | undefined;
  let firstTs: number | undefined;
  let lastTs: number | undefined;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const e = parseLine(line);
    if (!e) continue;
    if (typeof e.timestamp === 'string') {
      const ts = Date.parse(e.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (firstTs === undefined) firstTs = ts;
        lastTs = ts;
      }
    }
    if (e.type === 'system' && e.subtype === DELEGATE_ROUTE_SUBTYPE) {
      const r = delegateRouteOf(e);
      if (r) route = r;
    }
  }
  return {
    ...(route ? { route } : {}),
    ...(firstTs !== undefined ? { firstTs } : {}),
    ...(lastTs !== undefined ? { lastTs } : {}),
  };
}

/**
 * 从委派过程记录（jsonl 条目）中提取前一会话已完成工作的摘要（最后的回答文本 + 改过的文件），
 * 控制总长度，用于会话迁移失败时的兜底新会话提示词。
 */
export function extractTranscriptSummary(
  entries: readonly Json[] | null | undefined,
  opts: { maxChars?: number; extraFiles?: readonly string[]; extraText?: string } = {},
): string {
  const maxChars = opts.maxChars ?? 3000;
  const texts: string[] = [];
  const files = new Set<string>(opts.extraFiles ?? []);

  for (const e of entries ?? []) {
    if (e?.type !== 'assistant') continue;
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text.trim());
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : null;
        if (EDIT_TOOL_NAMES.has(block.name) && input) {
          const fp = input.file_path ?? input.notebook_path ?? input.path;
          if (typeof fp === 'string' && fp.trim()) files.add(fp.trim());
        }
      }
    }
  }

  if (opts.extraText?.trim()) {
    const extra = opts.extraText.trim();
    if (!texts.length || texts[texts.length - 1] !== extra) texts.push(extra);
  }

  const parts: string[] = [];
  if (files.size > 0) {
    const list = [...files].slice(0, 30);
    const more = files.size > 30 ? `（另有 ${files.size - 30} 个文件）` : '';
    parts.push(`已修改的文件：${list.join(', ')}${more}`);
  }
  const budget = Math.max(400, maxChars - parts.join('\n').length - 40);
  if (texts.length > 0) {
    let joined = texts.join('\n\n');
    if (joined.length > budget) {
      joined = `…${joined.slice(-(budget - 1))}`;
    }
    parts.push(`最后的进展/回答：\n${joined}`);
  }
  return parts.join('\n\n');
}

export class DelegateRecorder {
  private readonly recs = new Map<string, Rec>();
  private readonly store: DelegateStore;
  readonly forkSrcOf?: DelegateRecorderOptions['forkSrcOf'];
  private readonly indexChains = new Map<string, Promise<void>>();
  /** 构造时启动的异步过期清理 Promise（便于测试等待） */
  readonly cleanupDone: Promise<void>;

  constructor(private readonly dir: string, private readonly maxBytes = FILE_MAX, opts: DelegateRecorderOptions = {}) {
    const now = opts.now ?? Date.now;
    this.forkSrcOf = opts.forkSrcOf;
    this.store = new DelegateStore(dir, now);
    this.store.cleanup(now() - (opts.retentionMs ?? RETENTION_MS));
    this.cleanupDone = Promise.resolve();
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.indexChains.values(), ...Array.from(this.recs.values(), r => r.chain)]);
    this.store.close();
  }

  /** 记下一批推给前端的过程事件（AcpProgress 产出的 CLI 形状事件） */
  write(sessionId: string, evs: Json[]): void {
    for (const e of evs) {
      if (e?.type === 'system' && e.subtype === 'cosyee_agent_params') {
        const r = this.rec(sessionId, e.tool_use_id);
        if (r && typeof e.effort === 'string') r.effort = e.effort;
        continue;
      }
      if (e?.type === 'system' && e.subtype === DELEGATE_ROUTE_SUBTYPE) {
        // 实际用的后端 / 账号 / 模型：前端回放时取最后一条
        const r = this.rec(sessionId, e.tool_use_id);
        if (!r) continue;
        const entry: Json = { ...e };
        delete entry.tool_use_id;
        this.append(r, entry);
        continue;
      }
      const r = this.rec(sessionId, e?.parent_tool_use_id);
      if (!r) continue;
      if (e.type === 'system' && e.subtype === DELEGATE_PROMPT_SUBTYPE) {
        // 新会话首轮组装的系统提示各段：只存档，不进过程渲染（read 会过滤）
        const { parent_tool_use_id: _p, ...rest } = e;
        this.append(r, rest);
        continue;
      }
      if (e.type === 'system' && e.subtype === COSYEE_USAGE_SUBTYPE) {
        this.append(r, {
          type: e.type,
          subtype: e.subtype,
          parent_tool_use_id: e.parent_tool_use_id,
          point: e.point,
          ...(e.window !== undefined ? { window: e.window } : {}),
        });
      } else if (e.type === 'system' && e.subtype === DELEGATE_WARN_SUBTYPE) {
        this.append(r, {
          type: e.type,
          subtype: e.subtype,
          parent_tool_use_id: e.parent_tool_use_id,
          message: e.message,
          ...(e.at !== undefined ? { at: e.at } : {}),
        });
      } else if (e.type === 'system' && e.subtype === DELEGATE_COMPACT_SUBTYPE) {
        this.append(r, {
          type: e.type,
          subtype: e.subtype,
          parent_tool_use_id: e.parent_tool_use_id,
          phase: e.phase,
          ...(e.tokens !== undefined ? { tokens: e.tokens } : {}),
          ...(e.before !== undefined ? { before: e.before } : {}),
          ...(e.after !== undefined ? { after: e.after } : {}),
          ...(e.detail !== undefined ? { detail: e.detail } : {}),
          ...(e.note !== undefined ? { note: e.note } : {}),
          ...(e.at !== undefined ? { at: e.at } : {}),
        });
      } else if (e.type === 'stream_event') this.stream(r, e);
      else if (e.type === 'assistant' || e.type === 'user') {
        this.closeBlock(r);
        r.msg = null;
        this.append(r, { type: e.type, message: e.message, ...(e.type === 'user' && typeof e.steer === 'boolean' ? { steer: e.steer } : {}), ...(e.type === 'assistant' && r.effort ? { effort: r.effort } : {}) });
      }
    }
  }

  /** 一个委派至今的过程（含正在输出的文字或思考）；没有记录返回 null */
  async read(sessionId: string, toolUseId: string): Promise<Json[] | null> {
    const file = this.fileOf(sessionId, toolUseId);
    if (!file) return null;
    const rec = this.recs.get(file);
    if (rec) await rec.chain;
    let raw = '';
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch {
      if (!rec?.open) return null;
    }
    const out = raw.split('\n').map((l) => (l ? parseLine(l) : null)).filter((x): x is Json => !!x && !(x.type === 'system' && x.subtype === DELEGATE_PROMPT_SUBTYPE));
    if (rec?.open?.text) out.push(this.blockEntry(rec, rec.open));
    return out.length ? out : null;
  }

  /** 首轮组装时存档的系统提示事件（at = 写入时间 ms）；没有（旧记录）返回 null */
  async readPrompt(sessionId: string, toolUseId: string): Promise<Json | null> {
    const file = this.fileOf(sessionId, toolUseId);
    if (!file) return null;
    const rec = this.recs.get(file);
    if (rec) await rec.chain;
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch {
      return null;
    }
    for (const line of raw.split('\n')) {
      if (!line || !line.includes(DELEGATE_PROMPT_SUBTYPE)) continue;
      const e = parseLine(line);
      if (e?.type === 'system' && e.subtype === DELEGATE_PROMPT_SUBTYPE) {
        const ms = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
        return Number.isFinite(ms) ? { ...e, at: ms } : e;
      }
    }
    return null;
  }

  /** 读取一个会话下所有委派落盘文件里的 cosyee_usage，按 point.id 去重合并后返回 */
  async listUsage(sessionId: string): Promise<DelegateUsageRecord[]> {
    if (this.store.deleted(sessionId)) return [];
    if (!isSafeId(sessionId)) return [];
    const sessionDir = path.join(this.dir, sessionId);
    const prefix = sessionDir + path.sep;
    // 先等内存中该会话尚未落盘的写链完成
    const waits: Promise<void>[] = [];
    for (const [file, r] of this.recs) {
      if (file.startsWith(prefix)) waits.push(r.chain.catch(() => {}));
    }
    if (waits.length) await Promise.all(waits);

    let names: string[];
    try {
      names = await fs.promises.readdir(sessionDir);
    } catch {
      return [];
    }
    const toolUseIds = names
      .filter((n) => n.endsWith('.jsonl'))
      .map((n) => n.slice(0, -'.jsonl'.length))
      .filter((id) => isSafeId(id))
      .sort();
    if (toolUseIds.length === 0) return [];

    const persisted = await this.readJobsAsync(sessionId);
    const jobByTool = new Map<string, PersistedJob>();
    if (persisted) {
      for (const j of persisted.jobs) jobByTool.set(j.toolUseId, j);
    }

    const records = await mapLimit(toolUseIds, DELEGATE_USAGE_CONCURRENCY, async (toolUseId): Promise<DelegateUsageRecord | null> => {
      const points = await readDelegateUsagePoints(path.join(sessionDir, `${toolUseId}.jsonl`));
      if (points.length === 0) return null;

      const job = jobByTool.get(toolUseId);
      const idRec = job ? await this.readId(job.conversationId, this.owners(sessionId)) : null;
      const agentId = job?.conversationId ?? toolUseId;
      const agentType = job?.agent || idRec?.agent || undefined;
      const source = asDelegateSource(idRec?.backend) ?? inferSourceFromPoints(points);
      return {
        agentId,
        toolUseId,
        ...(agentType ? { agentType } : {}),
        ...(source ? { source } : {}),
        points,
      };
    });
    return records.filter((r): r is DelegateUsageRecord => r !== null);
  }

  /** 能读到的会话：自己，再沿分支来源往上 */
  private owners(sessionId: string): string[] {
    const chain = [sessionId];
    while (chain.length < 64) {
      const src = this.forkSrcOf?.(chain[chain.length - 1]!);
      if (!src || chain.includes(src)) break;
      chain.push(src);
    }
    return chain;
  }

  /** 绑定到一个会话的读写口：只写本会话，可读本会话和分支来源 */
  ports(sessionId: string) {
    return {
      results: { readResult: (id: string) => this.readResult(id, this.owners(sessionId)) },
      ids: {
        saveId: (id: string, rec: DelegateIdRecord) => this.saveId(id, rec, sessionId),
        readId: (id: string) => this.readId(id, this.owners(sessionId)),
      },
      readRecord: (toolUseId: string) => this.read(sessionId, toolUseId),
      persist: {
        save: (data: PersistedJobs, commit?: DelegateCommit) => this.saveJobs(sessionId, data, commit),
        load: () => this.readJobs(sessionId),
        upsertIndex: (entries: DelegateIndexEntry[]) => this.upsertIndex(sessionId, entries),
      },
    };
  }

  private lookup(kind: 'results' | 'conversations', id: string, owners: readonly string[]) {
    for (const owner of owners) {
      if (!isSafeId(owner)) continue;
      if (!this.store.loaded(owner)) this.readJobs(owner);
      const value = this.store.lookup(kind, owner, id);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  async readResult(id: string, owners: readonly string[]): Promise<string | null> {
    if (!isSafeId(id)) return null;
    const value = this.lookup('results', id, owners);
    if (value !== null) return value ?? null;
    try {
      return await fs.promises.readFile(path.join(this.dir, 'results', `${id}.txt`), 'utf8');
    } catch {
      return null;
    }
  }

  /** 存一份 conversation_id -> 后端会话的映射（服务重启后仍可续聊） */
  async saveId(id: string, rec: DelegateIdRecord, owner: string): Promise<void> {
    if (!isSafeId(id) || !isSafeId(owner) || this.store.deleted(owner)) return;
    this.store.saveId(owner, id, rec);
  }

  async readId(id: string, owners: readonly string[]): Promise<DelegateIdRecord | null> {
    if (!isSafeId(id)) return null;
    const value = this.lookup('conversations', id, owners);
    if (value === undefined) return null;
    if (value === null && /^[A-Za-z0-9-]{8,128}$/.test(id)) {
      return { backend: 'agy', group: 'agy', sessionId: id, agent: 'general-purpose', cwd: '', createdAt: 0 };
    }
    try {
      const raw = JSON.parse(value ?? await fs.promises.readFile(path.join(this.dir, 'ids', `${id}.json`), 'utf8')) as Partial<DelegateIdRecord> | null;
      if (!raw || typeof raw.backend !== 'string' || typeof raw.agent !== 'string' || typeof raw.cwd !== 'string' || typeof raw.createdAt !== 'number') {
        return null;
      }
      const accountId =
        typeof raw.accountId === 'string' && (raw.accountId === 'default' || ACCOUNT_ID_RE.test(raw.accountId))
          ? raw.accountId
          : undefined;
      const group = isDelegateAccountGroup(raw.group) ? raw.group : undefined;
      return {
        backend: raw.backend,
        ...(group ? { group } : {}),
        ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
        ...(accountId ? { accountId } : {}),
        agent: raw.agent,
        cwd: raw.cwd,
        createdAt: raw.createdAt,
        ...(typeof raw.toolUseId === 'string' && raw.toolUseId ? { toolUseId: raw.toolUseId } : {}),
      };
    } catch {
      return null;
    }
  }

  /** 任务快照连同本次的结果、交接授权在一个事务里写入 */
  async saveJobs(sessionId: string, data: PersistedJobs, commit?: DelegateCommit): Promise<void> {
    if (!isSafeId(sessionId)) return;
    // 写过之后就不再导入旧任务，所以先把旧归属导进来
    if (!this.store.loaded(sessionId)) this.readJobs(sessionId);
    this.store.transaction(() => this.store.save(sessionId, data, commit));
  }

  private async readIndexFile(file: string): Promise<DelegateIndexEntry[] | null> {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      return null;
    }
    const hit = indexFileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      lruSet(indexFileCache, file, hit, INDEX_FILE_CACHE_MAX);
      return hit.entries;
    }
    try {
      const raw = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { entries?: unknown } | unknown[] | null;
      const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray(raw.entries) ? raw.entries : null;
      if (!list) return null;
      const out: DelegateIndexEntry[] = [];
      for (const item of list) {
        const parsed = parseIndexEntry(item);
        if (parsed) out.push(parsed);
      }
      lruSet(indexFileCache, file, { mtimeMs: st.mtimeMs, size: st.size, entries: out }, INDEX_FILE_CACHE_MAX);
      return out;
    } catch {
      return null;
    }
  }

  private async ensureIndex(sessionId: string, legacyOnly = false): Promise<void> {
    if (this.store.stamp(sessionId, true) || this.store.deleted(sessionId)) return;
    const old = await this.readIndexFile(path.join(this.dir, sessionId, 'index.json')) ?? await this.backfillIndex(sessionId, legacyOnly);
    if (old && !this.store.stamp(sessionId, true)) this.store.transaction(() => this.store.upsert(sessionId, old));
  }

  /**
   * 旧会话没有 index.json 时的一次性回填：
   * 合并 jobs.json 与同目录下 <toolUseId>.jsonl 里的 cosyee_delegate_route 事件。
   * 若会话目录不存在或没有任何委派数据，返回 null（不落空文件）。
   */
  private async backfillIndex(sessionId: string, legacyOnly: boolean): Promise<DelegateIndexEntry[] | null> {
    const sessionDir = path.join(this.dir, sessionId);
    let names: string[];
    try {
      names = await fs.promises.readdir(sessionDir);
    } catch {
      names = [];
    }
    const persisted = legacyOnly
      ? await fs.promises.readFile(path.join(sessionDir, 'jobs.json'), 'utf8').then(text => this.parseJobsText(text), () => null)
      : await this.readJobsAsync(sessionId);
    const toolUseIds = names
      .filter((n) => n.endsWith('.jsonl'))
      .map((n) => n.slice(0, -'.jsonl'.length))
      .filter((id) => isSafeId(id))
      .sort();
    if ((!persisted || persisted.jobs.length === 0) && toolUseIds.length === 0) return null;

    const metaByTool = new Map<string, { route?: DelegateRunRoute; firstTs?: number; lastTs?: number; mtimeMs?: number }>();
    for (const toolUseId of toolUseIds) {
      const file = path.join(sessionDir, `${toolUseId}.jsonl`);
      const [meta, st] = await Promise.all([
        readJsonlRouteMeta(file),
        fs.promises.stat(file).catch(() => null),
      ]);
      metaByTool.set(toolUseId, { ...meta, ...(st ? { mtimeMs: st.mtimeMs } : {}) });
    }

    const byTool = new Map<string, DelegateIndexEntry>();
    for (const j of persisted?.jobs ?? []) {
      if (!j.toolUseId) continue;
      const m = metaByTool.get(j.toolUseId);
      byTool.set(j.toolUseId, {
        toolUseId: j.toolUseId,
        conversationId: j.conversationId,
        description: j.description,
        agent: j.agent,
        background: j.background,
        state: j.state,
        startedAt: j.startedAt,
        ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
        ...(m?.route ? { route: m.route } : {}),
        ...(j.error ? { error: j.error } : {}),
        ...(j.wasForeground ? { wasForeground: true } : {}),
      });
    }
    // 已被 jobs.json MAX_JOBS 淘汰、但仍有 .jsonl 过程记录的旧委派也一并回填
    for (const toolUseId of toolUseIds) {
      if (byTool.has(toolUseId)) continue;
      const m = metaByTool.get(toolUseId);
      const startedAt = m?.firstTs ?? m?.mtimeMs ?? 0;
      const endedAt = m?.lastTs ?? m?.mtimeMs;
      byTool.set(toolUseId, {
        toolUseId,
        conversationId: '',
        description: '',
        agent: '',
        background: false,
        state: 'done',
        startedAt,
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(m?.route ? { route: m.route } : {}),
      });
    }
    return [...byTool.values()];
  }

  /** 按 toolUseId 合并，不淘汰历史条目。 */
  upsertIndex(sessionId: string, incoming: readonly DelegateIndexEntry[]): Promise<void> {
    if (!isSafeId(sessionId) || incoming.length === 0) return Promise.resolve();
    if (this.store.stamp(sessionId, true) && !this.indexChains.has(sessionId)) {
      this.store.transaction(() => this.store.upsert(sessionId, incoming));
      return Promise.resolve();
    }
    const prev = this.indexChains.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        await this.ensureIndex(sessionId, true);
        this.store.transaction(() => this.store.upsert(sessionId, incoming));
      }).finally(() => {
        if (this.indexChains.get(sessionId) === next) this.indexChains.delete(sessionId);
      });
    this.indexChains.set(sessionId, next);
    return next;
  }

  /** 读取会话级委派索引；旧会话缺少 index.json 时首次读取用 jobs.json + <toolUseId>.jsonl 回填一次 */
  async readIndex(sessionId: string): Promise<DelegateIndexEntry[]> {
    if (!isSafeId(sessionId)) return [];
    const pending = this.indexChains.get(sessionId);
    if (pending) await pending.catch(() => {});

    await this.ensureIndex(sessionId);
    return this.store.index(sessionId);
  }

  /** 取委派索引文件的 mtimeMs（用于会话活动缓存版本；不存在时回退 jobs.json mtimeMs 或 0） */
  async indexMtime(sessionId: string): Promise<number> {
    if (!isSafeId(sessionId)) return 0;
    const pending = this.indexChains.get(sessionId);
    if (pending) await pending.catch(() => {});
    if (this.store.deleted(sessionId)) return 0;
    const stamp = this.store.stamp(sessionId);
    if (stamp) return stamp;
    for (const name of ['index.json', 'jobs.json']) {
      try {
        const st = await fs.promises.stat(path.join(this.dir, sessionId, name));
        if (st.isFile()) return st.mtimeMs;
      } catch { /* ignore */ }
    }
    return 0;
  }

  private parseJobsText(text: string): PersistedJobs | null {
    try {
      const raw = JSON.parse(text) as Partial<PersistedJobs> | null;
      if (!raw || !Array.isArray(raw.jobs)) return null;
      const jobs: PersistedJob[] = [];
      for (const j of raw.jobs) {
        if (
          !j ||
          typeof j.conversationId !== 'string' ||
          typeof j.toolUseId !== 'string' ||
          typeof j.description !== 'string' ||
          typeof j.agent !== 'string' ||
          typeof j.background !== 'boolean' ||
          !JOB_STATES.has(j.state) ||
          typeof j.startedAt !== 'number'
        ) {
          continue;
        }
        const route = parsePersistedRoute((j as Partial<PersistedJob>).route);
        const skills = Array.isArray((j as Partial<PersistedJob>).skills)
          ? (j as Partial<PersistedJob>).skills!.filter((s): s is string => typeof s === 'string' && s.length > 0)
          : undefined;
        const rawToolCalls = (j as Partial<PersistedJob>).toolCalls;
        const toolCalls =
          typeof rawToolCalls === 'number' && Number.isFinite(rawToolCalls) && rawToolCalls >= 0
            ? Math.floor(rawToolCalls)
            : undefined;
        const wasForeground = (j as Partial<PersistedJob>).wasForeground === true ? true : undefined;
        jobs.push({
          conversationId: j.conversationId,
          toolUseId: j.toolUseId,
          description: j.description,
          agent: j.agent,
          background: j.background,
          state: j.state,
          startedAt: j.startedAt,
          ...(typeof j.endedAt === 'number' ? { endedAt: j.endedAt } : {}),
          ...(typeof j.error === 'string' ? { error: j.error } : {}),
          ...(typeof (j as Partial<PersistedJob>).prompt === 'string' ? { prompt: (j as Partial<PersistedJob>).prompt } : {}),
          ...(typeof (j as Partial<PersistedJob>).cwd === 'string' ? { cwd: (j as Partial<PersistedJob>).cwd } : {}),
          ...((j as Partial<PersistedJob>).cwdExplicit === true ? { cwdExplicit: true } : {}),
          ...(route !== undefined ? { route } : {}),
          ...(typeof j.requestedAccountId === 'string' && j.requestedAccountId ? { requestedAccountId: j.requestedAccountId } : {}),
          ...(skills && skills.length ? { skills } : {}),
          ...(toolCalls !== undefined ? { toolCalls } : {}),
          ...(wasForeground ? { wasForeground } : {}),
          ...(typeof (j as Partial<PersistedJob>).compactNote === 'string' && (j as Partial<PersistedJob>).compactNote
            ? { compactNote: (j as Partial<PersistedJob>).compactNote }
            : {}),
        });
      }
      const parseNotifications = (list: unknown, requireResultId = false): DelegateNotification[] => {
        const out: DelegateNotification[] = [];
        if (!Array.isArray(list)) return out;
        for (const n of list) {
          if (
            !n ||
            typeof n.conversationId !== 'string' ||
            typeof n.toolUseId !== 'string' ||
            (n.status !== 'done' && n.status !== 'error' && n.status !== 'stopped') ||
            typeof n.description !== 'string' ||
            typeof n.result !== 'string' ||
            (requireResultId && (typeof n.resultId !== 'string' || !n.resultId))
          ) {
            continue;
          }
          out.push({
            conversationId: n.conversationId,
            toolUseId: n.toolUseId,
            status: n.status,
            description: n.description,
            ...(typeof n.resultId === 'string' ? { resultId: n.resultId } : {}),
            result: n.result,
            ...(typeof n.error === 'string' ? { error: n.error } : {}),
          });
        }
        return out;
      };
      const pendingNotifications = parseNotifications(raw.pendingNotifications);
      const unreadNotifications = parseNotifications(raw.unreadNotifications, true);
      return {
        jobs,
        pendingNotifications,
        ...(unreadNotifications.length ? { unreadNotifications } : {}),
      };
    } catch {
      return null;
    }
  }

  /** 异步读取会话的委派任务快照（带 mtime+size 内存缓存，供请求路径使用） */
  private async readJobsAsync(sessionId: string): Promise<PersistedJobs | null> {
    if (!isSafeId(sessionId)) return null;
    if (this.store.deleted(sessionId)) return null;
    const current = this.store.read(sessionId);
    if (current) return current;
    const file = path.join(this.dir, sessionId, 'jobs.json');
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      return null;
    }
    const hit = jobsFileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      lruSet(jobsFileCache, file, hit, JOBS_FILE_CACHE_MAX);
      return this.importJobs(sessionId, hit.data);
    }
    try {
      const data = this.parseJobsText(await fs.promises.readFile(file, 'utf8'));
      lruSet(jobsFileCache, file, { mtimeMs: st.mtimeMs, size: st.size, data }, JOBS_FILE_CACHE_MAX);
      return this.importJobs(sessionId, data);
    } catch {
      return null;
    }
  }

  private importJobs(owner: string, data: PersistedJobs | null): PersistedJobs | null {
    if (data) this.store.transaction(() => this.store.save(owner, data, {}, true));
    return this.store.read(owner);
  }

  readJobs(sessionId: string): PersistedJobs | null {
    if (!isSafeId(sessionId)) return null;
    if (this.store.deleted(sessionId)) return null;
    const current = this.store.read(sessionId);
    if (current) return current;
    let text: string;
    try { text = fs.readFileSync(path.join(this.dir, sessionId, 'jobs.json'), 'utf8'); }
    catch { return null; }
    return this.importJobs(sessionId, this.parseJobsText(text));
  }

  listJobSessions(): string[] {
    const out = this.store.sessions();
    const loaded = new Set(out);
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      const name = entry.name;
      if (!entry.isDirectory() || loaded.has(name) || name === 'ids' || name === 'results' || !isSafeId(name) || this.store.deleted(name)) continue;
      const file = path.join(this.dir, name, 'jobs.json');
      try {
        if (fs.statSync(file).isFile()) out.push(name);
      } catch { /* ignore */ }
    }
    return out;
  }

  // 旧版本建的目录原样保留，只用墓碑屏蔽读取；新版本自己建的随会话删除。
  async deleteSession(sessionId: string): Promise<void> {
    if (!isSafeId(sessionId)) return;
    const sessionDir = path.join(this.dir, sessionId);
    const prefix = sessionDir + path.sep;
    const waits: Promise<void>[] = [];
    for (const [file, r] of [...this.recs]) {
      if (file.startsWith(prefix)) {
        this.recs.delete(file);
        waits.push(r.chain.catch(() => {}));
      }
    }
    // 先导入旧任务的归属，分支会话之后还要凭它读结果
    this.readJobs(sessionId);
    this.store.deleteSession(sessionId);
    const ic = this.indexChains.get(sessionId);
    if (ic) {
      this.indexChains.delete(sessionId);
      waits.push(ic.catch(() => {}));
    }
    await Promise.all(waits);
    // 有 jobs.json 说明旧版本也写过这个目录
    if (!this.store.ownsDir(sessionId) || fs.existsSync(path.join(sessionDir, 'jobs.json'))) return;
    await fs.promises.rm(sessionDir, { recursive: true, force: true });
    this.store.dropDir(sessionId);
  }

  private fileOf(sessionId: unknown, toolUseId: unknown): string | null {
    if (!isSafeId(sessionId) || !isSafeId(toolUseId) || this.store.deleted(sessionId)) return null;
    return path.join(this.dir, sessionId, `${toolUseId}.jsonl`);
  }

  private rec(sessionId: string, toolUseId: unknown): Rec | null {
    const file = this.fileOf(sessionId, toolUseId);
    if (!file) return null;
    let r = this.recs.get(file);
    if (!r) this.recs.set(file, (r = { file, size: null, msg: null, open: null, chain: Promise.resolve() }));
    return r;
  }

  private openBlock(r: Rec, kind: 'text' | 'thinking', fallbackId: string, init = ''): void {
    const msg = r.msg ?? { id: fallbackId };
    r.open = { id: msg.id, ...(msg.model ? { model: msg.model } : {}), kind, text: init, at: new Date().toISOString() };
  }

  private stream(r: Rec, e: Json): void {
    const ev = e.event;
    if (ev?.type === 'message_start') {
      this.closeBlock(r);
      const model = typeof ev.message?.model === 'string' ? ev.message.model : undefined;
      r.msg = { id: String(ev.message?.id ?? e.api_message_id ?? ''), ...(model ? { model } : {}) };
    } else if (ev?.type === 'content_block_start') {
      const t = ev.content_block?.type;
      if (t === 'text' || t === 'thinking') {
        this.closeBlock(r);
        const init = t === 'thinking'
          ? (typeof ev.content_block?.thinking === 'string' ? ev.content_block.thinking : '')
          : (typeof ev.content_block?.text === 'string' ? ev.content_block.text : '');
        this.openBlock(r, t, String(e.api_message_id ?? ''), init);
      }
    } else if (ev?.type === 'content_block_delta') {
      const d = ev.delta;
      if (d?.type === 'text_delta') {
        if (!r.open && r.msg) this.openBlock(r, 'text', r.msg.id);
        if (r.open?.kind === 'text') r.open.text += String(d.text ?? '');
      } else if (d?.type === 'thinking_delta') {
        if (!r.open && r.msg) this.openBlock(r, 'thinking', r.msg.id);
        if (r.open?.kind === 'thinking') r.open.text += String(d.thinking ?? '');
      }
    } else if (ev?.type === 'content_block_stop') {
      this.closeBlock(r);
    }
  }

  private blockEntry(r: Rec, o: NonNullable<Rec['open']>): Json {
    const block = o.kind === 'thinking' ? { type: 'thinking', thinking: o.text } : { type: 'text', text: o.text };
    return {
      type: 'assistant',
      timestamp: o.at,
      ...(r.effort ? { effort: r.effort } : {}),
      message: { id: o.id, role: 'assistant', ...(o.model ? { model: o.model } : {}), content: [block] },
    };
  }

  private closeBlock(r: Rec): void {
    const o = r.open;
    r.open = null;
    if (o?.text) this.append(r, this.blockEntry(r, o));
  }

  private append(r: Rec, entry: Json): void {
    const line = JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n';
    const bytes = Buffer.byteLength(line);
    r.chain = r.chain
      .then(async () => {
        if (r.size === null) {
          const dir = path.dirname(r.file);
          if (await fs.promises.mkdir(dir, { recursive: true })) this.store.addDir(path.basename(dir));
          r.size = await fs.promises.stat(r.file).then((s) => s.size, () => 0);
        }
        if (r.size + bytes > this.maxBytes) return;
        r.size += bytes;
        await fs.promises.appendFile(r.file, line);
      })
      .catch((e) => console.warn('[delegate] 写过程记录失败:', e instanceof Error ? e.message : e));
  }
}
