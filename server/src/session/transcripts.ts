// 会话列表 / 历史 / 子代理 / 改名 / 分支：读 ~/.claude/projects 下的 jsonl。
// 写入只有两处：改名往末尾追加两行；分支写出一份新的 <新id>.jsonl（源记录始终只读）。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  type CachePoint, type CostParts, type ModelTokenTotals, type PeerOrigin, type PinKind, type PlanBrief, type PriceTable, type ReplyMap, type RequestUsage, type TranslationMap,
  type SessionConfig, type SessionDetail, type SessionSummary, type SessionUsage, type SubagentCost, type TokenTotals, type TokenUsageSide,
  ZERO_COST, addCost, cachePointOf, mergeTools, requestCost, uncachedCost,
} from '@cosyee/shared';
import type { DelegateUsageRecord } from '../delegate/record.js';
import { cosyeeHome, projectsDir } from '../paths.js';
import { encodeCwdCandidates, isSafeId, isSessionUuid } from '../engine/shared/pathIds.js';
import type { DotState } from '../state.js';
import { DetailScan, HistoryFilter, type HistoryPageMeta, type HistoryRange, type ParsedHistory, type Scan, hasTalkInEntry, mergeScans, newScan, realUserText, pickLastActive, pickTitle, scanLines, sliceHistoryPage } from '../engine/shared/history.js';
import { LineSplitter, type Json, parseLine, splitLines } from '../engine/shared/jsonLines.js';
import { TitleStore } from '../claude/titleStore.js';
import { invalidTitle, titleSeedText } from '../claude/autotitle.js';
import { HttpError } from '../workspaces.js';

const WINDOW = 64 * 1024;
const CONCURRENCY = 16;
/** 分支链最多往上追几层（防环、防无意义的深链） */
const FORK_CHAIN_MAX = 20;
/** 会话详情缓存上限，超出淘汰最早写入的条目 */
const DETAIL_CACHE_MAX = 200;
/** 摘要扫描缓存落盘版本与上限 */
const SCAN_CACHE_VERSION = 3;
const SCAN_CACHE_MAX = 2000;
const SCAN_CACHE_SAVE_DELAY_MS = 1000;
/** 大文件头尾窗口漏读跨界超长行时的分段补扫参数 */
const SCAN_FALLBACK_CHUNK_BYTES = 256 * 1024;
const SCAN_FALLBACK_TITLE_EXTRA_BYTES = 512 * 1024;

function hasUserTitle(scan: Scan): boolean {
  return Boolean(scan.userTitle || scan.customTitle || scan.agentName);
}

function isValidScan(v: unknown): v is Scan {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.hasMessages !== 'boolean') return false;
  for (const k of ['cwd', 'firstPrompt', 'commandPrompt', 'customTitle', 'agentName', 'userTitle', 'aiTitle', 'model'] as const) {
    if (o[k] !== undefined && typeof o[k] !== 'string') return false;
  }
  if (o.lastTs !== undefined && (typeof o.lastTs !== 'number' || !Number.isFinite(o.lastTs))) return false;
  if (o.talk !== undefined && typeof o.talk !== 'boolean') return false;
  return true;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  scan: Scan;
}

interface DetailCacheEntry {
  mtimeMs: number;
  size: number;
  detail: SessionDetail;
}

interface MainUsageCacheEntry {
  version?: string;
  mtimeMs: number;
  size: number;
  side: TokenUsageSide;
}

function parseTimestamp(v: unknown): number | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

/**
 * 流式扫描一个 jsonl 记录文件，提取所有带 usage 的 assistant 请求并按 message.id 去重合并。
 * 不受前端 MAX_CACHE_POINTS 上限限制；同 id 跨行合并 tools、output / at 取较大值。
 */
const JSONL_POINTS_CACHE_MAX = 512;

interface JsonlPointsCacheEntry {
  mtimeMs: number;
  size: number;
  points: CachePoint[];
}

const jsonlPointsCache = new Map<string, JsonlPointsCacheEntry>();
const jsonlPointsInflight = new Map<string, Promise<CachePoint[]>>();

interface PointOptions { skipSidechain?: boolean; skipProjection?: boolean }
async function readJsonlPointsUncached(file: string, opts: PointOptions = {}): Promise<CachePoint[]> {
  const points: CachePoint[] = [];
  const byId = new Map<string, number>();
  const pendingTools = new Map<string, string[]>();
  let anon = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.includes('"usage"') && !line.includes('"tool_use"')) continue;
      const e = parseLine(line);
      if (!e || e.type !== 'assistant') continue;
      if (opts.skipSidechain && e.isSidechain === true) continue;
      if (opts.skipProjection && typeof e.v2Line === 'number') continue;
      const msg = e.message;
      if (!msg || typeof msg !== 'object') continue;
      if (typeof msg.model === 'string' && msg.model.startsWith('<')) continue;

      const hasUsage = !!msg.usage && typeof msg.usage === 'object';
      const rawId = typeof msg.id === 'string' && msg.id ? msg.id : '';
      if (hasUsage) {
        const at = parseTimestamp(e.timestamp);
        const target = rawId ? msg : { ...msg, id: `#${anon++}` };
        const pt = cachePointOf(target, 0, at);
        if (pt) {
          const extra = rawId ? pendingTools.get(rawId) : undefined;
          if (extra) {
            const merged = mergeTools(extra, pt.tools);
            if (merged) pt.tools = merged;
            pendingTools.delete(rawId);
          }
          const idx = byId.get(pt.id);
          if (idx !== undefined) {
            const o = points[idx]!;
            const tools = mergeTools(o.tools, pt.tools);
            const output = Math.max(o.output ?? 0, pt.output ?? 0);
            const model = pt.model ?? o.model;
            const create1h = pt.create1h ?? o.create1h;
            const fast = pt.fast ?? o.fast;
            const usGeo = pt.usGeo ?? o.usGeo;
            const mergedAt = o.at !== undefined && pt.at !== undefined ? Math.max(o.at, pt.at) : (pt.at ?? o.at);
            const n: CachePoint = { ...pt, turn: o.turn, output };
            if (tools) n.tools = tools;
            else delete n.tools;
            if (model) n.model = model;
            if (create1h !== undefined) n.create1h = create1h;
            if (fast) n.fast = fast;
            if (usGeo) n.usGeo = usGeo;
            if (mergedAt !== undefined) n.at = mergedAt;
            else delete n.at;
            points[idx] = n;
          } else {
            byId.set(pt.id, points.length);
            points.push(pt);
          }
        }
      } else if (rawId && Array.isArray(msg.content)) {
        const tids: string[] = [];
        for (const b of msg.content) {
          if (b && typeof b === 'object' && b.type === 'tool_use' && typeof b.id === 'string' && b.id) tids.push(b.id);
        }
        if (tids.length) {
          const idx = byId.get(rawId);
          if (idx !== undefined) {
            const merged = mergeTools(points[idx]!.tools, tids);
            if (merged && merged !== points[idx]!.tools) points[idx] = { ...points[idx]!, tools: merged };
          } else {
            pendingTools.set(rawId, mergeTools(pendingTools.get(rawId), tids) ?? tids);
          }
        }
      }
    }
  } finally {
    rl.close();
  }
  return points;
}

/**
 * 流式扫描一个 jsonl 记录文件，提取所有带 usage 的 assistant 请求并按 message.id 去重合并。
 * 不受前端 MAX_CACHE_POINTS 上限限制；同 id 跨行合并 tools、output / at 取较大值。
 * 按单个文件的 mtimeMs + size 做模块级有上限 LRU 缓存，避免重复全量读取原生子代理等 jsonl。
 */
export async function readJsonlPoints(file: string, opts: PointOptions = {}): Promise<CachePoint[]> {
  const st = await fs.promises.stat(file);
  const cacheKey = `${file}\0${opts.skipSidechain ? 1 : 0}:${opts.skipProjection ? 1 : 0}`;
  const hit = jsonlPointsCache.get(cacheKey);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    jsonlPointsCache.delete(cacheKey);
    jsonlPointsCache.set(cacheKey, hit);
    return hit.points;
  }
  const inflightKey = `${cacheKey}\0${st.mtimeMs}\0${st.size}`;
  const pending = jsonlPointsInflight.get(inflightKey);
  if (pending) return pending;

  const job = readJsonlPointsUncached(file, opts)
    .then((points) => {
      jsonlPointsCache.delete(cacheKey);
      jsonlPointsCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, points });
      if (jsonlPointsCache.size > JSONL_POINTS_CACHE_MAX) {
        const oldest = jsonlPointsCache.keys().next().value;
        if (oldest !== undefined) jsonlPointsCache.delete(oldest);
      }
      return points;
    })
    .finally(() => {
      jsonlPointsInflight.delete(inflightKey);
    });
  jsonlPointsInflight.set(inflightKey, job);
  return job;
}

/** 按模型汇总一组 CachePoint 的 token 用量，models 按 input+create+read+output 降序排 */
export function aggregatePoints(points: Iterable<CachePoint>): TokenUsageSide {
  interface Bucket {
    requests: number;
    input: number;
    create: number;
    read: number;
    output: number;
    estimated: number;
    credits: number;
  }
  const empty = (): Bucket => ({ requests: 0, input: 0, create: 0, read: 0, output: 0, estimated: 0, credits: 0 });
  const totalB = empty();
  const byModel = new Map<string, Bucket>();

  const add = (b: Bucket, inp: number, cre: number, rd: number, out: number, hasTokens: boolean, estimated: boolean, credits: number) => {
    if (hasTokens) {
      b.requests++;
      b.input += inp;
      b.create += cre;
      b.read += rd;
      b.output += out;
      if (estimated) b.estimated++;
    }
    if (credits > 0) b.credits += credits;
  };

  for (const p of points) {
    const inp = p.input > 0 ? p.input : 0;
    const cre = p.create > 0 ? p.create : 0;
    const rd = p.read > 0 ? p.read : 0;
    const out = (p.output ?? 0) > 0 ? (p.output ?? 0) : 0;
    const hasTokens = inp + cre + rd + out > 0;
    const credits = typeof p.credits === 'number' && Number.isFinite(p.credits) && p.credits > 0 ? p.credits : 0;
    if (!hasTokens && credits <= 0) continue;

    const model = p.model && !p.model.startsWith('<') ? p.model : 'unknown';
    let mb = byModel.get(model);
    if (!mb) {
      mb = empty();
      byModel.set(model, mb);
    }
    const est = p.estimated === true;
    add(totalB, inp, cre, rd, out, hasTokens, est, credits);
    add(mb, inp, cre, rd, out, hasTokens, est, credits);
  }

  const finish = (b: Bucket): TokenTotals => {
    const roundedCredits = b.credits > 0 ? Math.round(b.credits * 1e6) / 1e6 : 0;
    return {
      requests: b.requests,
      input: b.input,
      create: b.create,
      read: b.read,
      output: b.output,
      ...(b.estimated > 0 ? { estimated: b.estimated } : {}),
      ...(roundedCredits > 0 ? { credits: roundedCredits } : {}),
    };
  };

  const models: ModelTokenTotals[] = [...byModel.entries()]
    .map(([model, b]) => ({ model, ...finish(b) }))
    .sort((a, b) => {
      const diff = (b.input + b.create + b.read + b.output) - (a.input + a.create + a.read + a.output);
      if (diff !== 0) return diff;
      const cdiff = (b.credits ?? 0) - (a.credits ?? 0);
      if (cdiff !== 0) return cdiff;
      return a.model.localeCompare(b.model);
    });

  return { total: finish(totalB), models };
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readRange(file: string, start: number, length: number, signal?: AbortSignal): Promise<string> {
  const fh = await fs.promises.open(file, 'r');
  try {
    signal?.throwIfAborted();
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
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

/** 历史过滤规则 / 分页格式变化时递增，让前端缓存的旧结果失效 */
const HISTORY_FORMAT = 6;
/** 分页历史的解析结果 LRU 总字节上限（约 300MB，按估算内存计费；单会话超过上限时不缓存） */
export const PAGED_HISTORY_CACHE_MAX_BYTES = 300 * 1024 * 1024;
/** 增量解析校验文件头部的字节数 */
const HEAD_FINGERPRINT_BYTES = 4096;
/** 增量解析单次块读大小 */
const HISTORY_READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_HISTORY_PAGE_LIMIT = 120;
const MAX_HISTORY_PAGE_LIMIT = 2000;
const MAX_HISTORY_PAGE_TURNS = 200;

export interface HistoryPageOptions {
  locate?: string;
  turns?: number | 'all';
  limit?: number;
  before?: number;
}

export interface HistoryVersionedResult {
  version: string;
  entries?: Json[];
  unchanged?: true;
  replies: ReplyMap;
  /** 选中翻译保存的译文（msgId → 译文列表）；没有为 {} */
  translations: TranslationMap;
  hasMore?: boolean;
  range?: HistoryRange;
  meta?: HistoryPageMeta;
  /** 跨机协同入站任务的消息 uuid 列表（用于前端标记对应轮次为跨机消息）；空则省略 */
  peerMsgIds?: string[];
}

/** 分支会话的标题：「分支 · 原标题」（原标题已经带前缀时不重复加） */
const FORK_PREFIX = '分支 · ';
function forkTitle(src: string): string {
  const base = src.startsWith(FORK_PREFIX) ? src.slice(FORK_PREFIX.length) : src;
  return (FORK_PREFIX + base).slice(0, 200);
}

export interface LocatedSession {
  file: string;
  dir: string;
}

const LOCATE_CACHE_MAX = 300;
const LOCATE_SCAN_TTL_MS = 5000;
interface LocateCacheEntry {
  root: string;
  location: LocatedSession;
  expires: number;
  /** 写入缓存时 Claude 根目录是否存在；之后出现/消失都要重新判定跨根优先级。 */
  claudeRootPresent: boolean;
}
const locateCache = new Map<string, LocateCacheEntry>();
const locateInflight = new Map<string, Promise<LocatedSession | null>>();
const WATCH_MAX = 64;
const STAT_TTL_MS = 1000;
interface DirectoryWatch {
  watcher: fs.FSWatcher;
  lifetime: AbortController;
  revision: number;
  all: number;
  changed: Map<string, number>;
}
const watches = new Map<string, DirectoryWatch>();

function releaseWatch(key: string, state: DirectoryWatch) {
  if (watches.get(key) !== state) return;
  watches.delete(key);
  locateCache.clear();
  state.all = ++state.revision;
  state.changed.clear();
  state.lifetime.abort();
  state.watcher.close();
}

function watchLocateDir(dir: string): DirectoryWatch | undefined {
  const key = path.resolve(dir);
  const prior = watches.get(key);
  if (prior) {
    watches.delete(key);
    watches.set(key, prior);
    return prior;
  }
  try {
    const watcher = fs.watch(key, { persistent: false }, (_, name) => {
      locateCache.clear();
      // 事件可能在读文件期间到达；记录代次而非可被旧请求清除的脏标记。
      if (!name || state.changed.size >= SCAN_CACHE_MAX) {
        state.all = ++state.revision;
        state.changed.clear();
      } else {
        state.changed.set(name.toLowerCase(), ++state.revision);
      }
    });
    const state: DirectoryWatch = { watcher, lifetime: new AbortController(), revision: 0, all: 0, changed: new Map() };
    watcher.on('error', () => releaseWatch(key, state));
    watcher.on('close', () => releaseWatch(key, state));
    watches.set(key, state);
    if (watches.size > WATCH_MAX) releaseWatch(...watches.entries().next().value!);
    return state;
  } catch {
    // 不支持监听时列表逐文件核验，定位仍有 5 秒 TTL。
    return undefined;
  }
}
/** 让出一次事件循环，派发已排队但尚未送达的 fs.watch 事件（Windows 上写文件后立即查询时尤其需要）。 */
const flushWatchEvents = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function scanSession(root: string, id: string): Promise<LocatedSession | null> {
  const names = await fs.promises.readdir(root).catch(() => []);
  for (const name of names) {
    const dir = path.join(root, name);
    const file = path.join(dir, id + '.jsonl');
    if (await exists(file)) return { file, dir };
  }
  return null;
}

async function locateInRoot(root: string, id: string): Promise<LocatedSession | null> {
  const key = root + '\0' + id;
  let task = locateInflight.get(key);
  if (!task) {
    task = scanSession(root, id).finally(() => locateInflight.delete(key));
    locateInflight.set(key, task);
  }
  return task;
}

/** 置顶 / 软删除对列表的影响（由 Pins / Trash 提供；不设置则列表不过滤、都不置顶） */
export interface SessionFlags {
  engineOf?(id: string): SessionSummary['engine'];
  engineUsage?(id: string): { version?: string; points: Iterable<CachePoint> } | undefined;
  isDeleted(id: string): boolean;
  /** 首条消息没发出去、已退回草稿的会话 */
  isDraft?(id: string): boolean;
  pinKind(id: string): PinKind | null;
  /** 分支会话的来源会话 id（子代理记录留在来源会话下，要顺着它去找）；不是分支返回 null */
  forkSrcOf?(id: string): string | null;
  /** 委派（Antigravity）的执行过程记录；没有返回 null */
  delegateEntries?(id: string, toolUseId: string): Promise<Json[] | null>;
  /** 委派子代理的逐次用量记录（按会话 id 列出）；没有返回空数组 */
  delegateUsages?(id: string): Promise<DelegateUsageRecord[]>;
  /** 选中翻译产生的逐次用量（单会话 sidecar，已按 point.id 合并）；没有返回空数组 */
  translateUsageOf?(id: string): CachePoint[];
  /** 会话实际使用的账号 id（未启用多账号时返回 null / 不提供） */
  accountOf?(id: string): string | null;
  /** 会话绑定了账号但该账号已不存在（被移除或隐藏的 default）时为 true */
  accountMissingOf?(id: string): boolean;
  /** 会话正在进行中的单会话账号切换摘要（无则返回 null） */
  accountSwitchingOf?(id: string): { to: string; since: number } | null;
  /** 会话最近一次使用的配置（发送 / 切换时记下）；没有记录返回 null */
  configOf?(id: string): SessionConfig | null;
  /** 会话记下的回复关系（消息 id → 被回复的原文列表）；没有记录返回 {} */
  repliesOf?(id: string): ReplyMap;
  /** 会话保存的选中翻译译文（消息 id → 译文列表）；没有记录返回 {} */
  translationsOf?(id: string): TranslationMap;
  /** 会话的计划摘要 / 转新会话记录 / 计划来源 */
  planOf?(id: string): { plan?: PlanBrief; planHandoffs?: { toolUseId: string; to: string }[]; planFrom?: { sessionId: string; toolUseId?: string }; origin?: SessionSummary['origin'] } | null;
  /** 会话正在运行的常驻后台任务数（不卡住一轮）；0 不带 */
  persistentOf?(id: string): number;
  /** 跨机协同来源（别的机器委派过来的会话）；本机会话返回 undefined / null */
  peerOf?(id: string): PeerOrigin | null | undefined;
  /** 跨机经 session_send 新建会话的来源机器名；非跨机新建返回 undefined / null */
  createdByOf?(id: string): string | null | undefined;
  /** 协同库里是否有该会话收到的会话间消息（local_turn）；供新会话占位摘要与大文件快速识别 */
  hasTalk?(id: string): boolean;
  /** 跨机协同入站任务的各轮消息 uuid（用于历史记录标记 fromPeer）；无或未启用协同库时返回空数组 */
  peerMsgIdsOf?(id: string): string[];
  /** Skill 优化阶段隐藏会话标记：非空时该会话不在左侧列表展示，summarize 带 hidden:true + skillOpt */
  hiddenOf?(id: string): NonNullable<SessionSummary['skillOpt']> | null | undefined;
}

interface PagedHistoryResult {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  parsed: ParsedHistory;
}

interface PagedHistoryCacheEntry extends PagedHistoryResult {
  offset: number;
  lineNo: number;
  headLen: number;
  headHash: string;
  endHash: string;
  filter: HistoryFilter;
  estimatedBytes: number;
}

function sha1Hex(buf: Buffer): string {
  return createHash('sha1').update(buf).digest('hex');
}

export class Transcripts {
  readonly titles: TitleStore;

  titleVisible(id: string) {
    return !this.flags?.isDeleted(id) && !this.flags?.hiddenOf?.(id);
  }

  // One streaming pass per legacy session. Never infer an absent title from
  // just the two summary windows, and never overwrite a concurrent rename.
  async importTitle(id: string, cwd: string) {
    if (!this.titleVisible(id) || this.titles.lookup(id, cwd) !== undefined) return;
    const loc = await this.locate(id, cwd);
    if (!loc) return;
    const stream = fs.createReadStream(loc.file, { encoding: 'utf8' });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let prompt = '';
    let manual = '';
    let generated = '';
    try {
      for await (const line of lines) {
        if (prompt && !/custom-title|agent-name|ai-title/.test(line)) continue;
        const entry = parseLine(line);
        if (!entry) continue;
        if (!prompt) {
          const text = realUserText(entry)?.text;
          if (text) prompt = titleSeedText(text);
        }
        const title = entry.type === 'custom-title' ? entry.customTitle :
          entry.type === 'agent-name' ? entry.agentName : entry.type === 'ai-title' ? entry.aiTitle : '';
        if (typeof title !== 'string' || !title.trim()) continue;
        if (entry.type === 'ai-title' || entry.source === 'auto') {
          if (!invalidTitle(title)) generated = title;
        } else if (entry.source === 'manual' || !/^(?:<[｜|]*DSML|<tool_call>|(?:是的|好的|当然)[，。].{32,})/i.test(title)) {
          manual = title;
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    if (!this.titleVisible(id)) return;
    if (manual || generated || prompt) {
      this.titles.seed(id, cwd, prompt, manual ? 'manual' : generated ? 'generated' : 'pending', manual || generated);
    }
  }

  private withTitle(scan: Scan, id: string, cwd: string): Scan {
    const title = this.titles.lookup(id, cwd);
    if (title === undefined) return scan;
    return { ...scan, userTitle: title || undefined, customTitle: title || undefined,
      agentName: undefined, aiTitle: undefined };
  }

  // 引擎只有文件路径，不持有 Transcripts；弱引用避免缓存实例被全局注册表保活。
  private static readonly instances = new Set<WeakRef<Transcripts>>();

  static invalidateHistory(file: string): void {
    for (const ref of Transcripts.instances) {
      const sessions = ref.deref();
      if (!sessions) Transcripts.instances.delete(ref);
      else {
        sessions.deletePagedHistoryCache(file);
        sessions.pagedHistoryInflight.delete(file);
      }
    }
  }

  private cache = new Map<string, CacheEntry>();
  // 只信任本进程在同一监听期间核验过的扫描，不改变落盘格式。
  private verified = new WeakMap<Scan, { watch?: DirectoryWatch; revision: number; until: number; ctimeMs: number; ino: number }>();
  private readonly rechecks = new Map<DirectoryWatch, string[]>();
  private scanCacheLoaded: Promise<void> | null = null;
  private scanCacheDirty = false;
  private scanCacheTimer: ReturnType<typeof setTimeout> | null = null;
  private scanCacheWriting: Promise<void> = Promise.resolve();
  private detailCache = new Map<string, DetailCacheEntry>();
  /** 同一文件（路径 + mtime + size）的并发详情读取合并成一次 */
  private detailInflight = new Map<string, Promise<SessionDetail>>();
  private mainUsageCache = new Map<string, MainUsageCacheEntry>();
  private mainUsageInflight = new Map<string, Promise<TokenUsageSide>>();
  private pagedHistoryCache = new Map<string, PagedHistoryCacheEntry>();
  private pagedHistoryCacheBytes = 0;
  private pagedHistoryInflight = new Map<string, Promise<PagedHistoryResult>>();
  private readonly pagedHistoryCacheMaxBytes: number;

  constructor(
    private readonly dots: DotState,
    private flags: SessionFlags | null = null,
    private readonly scanCacheFile: string | null = null,
    opts?: { pagedHistoryCacheMaxBytes?: number; titleFile?: string },
  ) {
    this.titles = new TitleStore(opts?.titleFile);
    Transcripts.instances.add(new WeakRef(this));
    this.pagedHistoryCacheMaxBytes = opts?.pagedHistoryCacheMaxBytes ?? PAGED_HISTORY_CACHE_MAX_BYTES;
  }

  private ensureScanCacheLoaded(): Promise<void> {
    if (!this.scanCacheFile) return Promise.resolve();
    if (this.scanCacheLoaded) return this.scanCacheLoaded;
    const file = this.scanCacheFile;
    this.scanCacheLoaded = (async () => {
      try {
        const raw = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { v?: unknown; entries?: unknown };
        if (!raw || typeof raw !== 'object' || (raw.v !== SCAN_CACHE_VERSION && raw.v !== 2)) return;
        const isV2 = raw.v === 2;
        if (!raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) return;
        for (const [k, v] of Object.entries(raw.entries as Record<string, unknown>)) {
          if (this.cache.has(k)) continue;
          if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
          const e = v as { mtimeMs?: unknown; size?: unknown; scan?: unknown };
          if (typeof e.mtimeMs !== 'number' || !Number.isFinite(e.mtimeMs)) continue;
          if (typeof e.size !== 'number' || !Number.isFinite(e.size)) continue;
          if (!isValidScan(e.scan)) continue;
          if (isV2 && e.size > WINDOW * 2 && !e.scan.hasMessages) continue;
          this.cache.set(k, { mtimeMs: e.mtimeMs, size: e.size, scan: e.scan });
          if (this.cache.size >= SCAN_CACHE_MAX) break;
        }
      } catch { /* 没有缓存文件或损坏：按冷缓存处理 */ }
    })();
    return this.scanCacheLoaded;
  }

  private scheduleSaveScanCache(): void {
    if (!this.scanCacheFile) return;
    this.scanCacheDirty = true;
    if (this.scanCacheTimer) return;
    this.scanCacheTimer = setTimeout(() => {
      this.scanCacheTimer = null;
      void this.saveScanCache();
    }, SCAN_CACHE_SAVE_DELAY_MS);
    this.scanCacheTimer.unref?.();
  }

  /** 退出前释放共享目录监听并落盘；定时保存不能打断监听。 */
  flushScanCache(): Promise<void> {
    for (const [key, state] of watches) releaseWatch(key, state);
    return this.saveScanCache();
  }

  private saveScanCache(): Promise<void> {
    if (this.scanCacheTimer) {
      clearTimeout(this.scanCacheTimer);
      this.scanCacheTimer = null;
    }
    const file = this.scanCacheFile;
    if (!file || !this.scanCacheDirty) return this.scanCacheWriting;
    this.scanCacheDirty = false;
    const entries: Record<string, CacheEntry> = {};
    for (const [k, v] of this.cache) entries[k] = v;
    const payload = JSON.stringify({ v: SCAN_CACHE_VERSION, entries });
    const run = this.scanCacheWriting.then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, payload, 'utf8');
        try {
          await fs.promises.rename(tmp, file);
        } catch {
          await fs.promises.unlink(tmp).catch(() => {});
        }
      } catch { /* 只是缓存，写失败不影响主流程 */ }
    });
    this.scanCacheWriting = run;
    return run;
  }

  /** server.ts 在 Pins / Trash 构造好之后接上 */
  setFlags(flags: SessionFlags): void {
    this.flags = flags;
  }

  /** 账号与进行中的单会话账号切换字段 */
  private accountField(id: string): Pick<SessionSummary, 'account' | 'accountMissing' | 'accountSwitching'> {
    const a = this.flags?.accountOf?.(id);
    const missing = this.flags?.accountMissingOf?.(id);
    const switching = this.flags?.accountSwitchingOf?.(id);
    return {
      ...(a ? { account: a } : {}),
      ...(missing ? { accountMissing: true } : {}),
      ...(switching !== undefined ? { accountSwitching: switching } : {}),
    };
  }

  /** 会话配置字段：有记录带 config；没有记录时带从会话记录推断的 lastModel */
  private configField(id: string, scan?: Scan): { config?: SessionConfig; lastModel?: string } {
    const c = this.flags?.configOf?.(id);
    if (c) return { config: { ...c } };
    return scan?.model ? { lastModel: scan.model } : {};
  }

  /** cwd 对应的 projects 子目录；不存在返回 null。 */
  async projectDir(cwd: string, root = projectsDir()): Promise<string | null> {
    for (const name of encodeCwdCandidates(cwd)) {
      const d = path.join(root, name);
      if (await exists(d)) return d;
    }
    return null;
  }

  /** 找会话文件：先按 cwd 编码找，找不到则扫描 projects 下所有目录。 */
  async locate(id: string, cwd?: string): Promise<LocatedSession | null> {
    if (!isSafeId(id)) return null;
    const claude = projectsDir();
    const engine = path.join(cosyeeHome(), 'engine-projects');
    const key = [claude, engine, id, cwd].join('\0');
    const fast = async (root: string) => {
      const dir = cwd ? await this.projectDir(cwd, root) : null;
      if (!dir) return null;
      const file = path.join(dir, id + '.jsonl');
      return await exists(file) ? { file, dir } : null;
    };
    const direct = await fast(claude);
    if (direct) return direct;

    // 只缓存确实存在的文件。fs.watch 监听两个根与命中目录，收到变更即作废缓存；
    // 5 秒 TTL 与 Claude 根存在性校验兜底跨根/同根新副本的优先级变化。
    await flushWatchEvents();
    watchLocateDir(claude);
    watchLocateDir(engine);
    const claudeRootPresent = await exists(claude);
    const cached = locateCache.get(key);
    if (cached) {
      if (cached.expires > Date.now() && cached.claudeRootPresent === claudeRootPresent && await exists(cached.location.file)) return cached.location;
      if (locateCache.get(key) === cached) locateCache.delete(key);
    }

    for (const root of [claude, engine]) {
      const match = root === engine ? await fast(root) : null;
      const location = match ?? await locateInRoot(root, id);
      if (!location) continue;
      locateCache.set(key, { root, location, expires: Date.now() + LOCATE_SCAN_TTL_MS, claudeRootPresent });
      if (locateCache.size > LOCATE_CACHE_MAX) locateCache.delete(locateCache.keys().next().value!);
      watchLocateDir(claude);
      watchLocateDir(engine);
      watchLocateDir(location.dir);
      return location;
    }
    return null;
  }

  /** 同步找会话文件：先按 cwd 编码找，再扫 projects 目录；传了额外账号目录时也一并检查其 projects/。 */
  locateSync(id: string, cwd?: string, accountDir?: string | null): LocatedSession | null {
    if (!isSafeId(id)) return null;
    const roots = [projectsDir()];
    if (accountDir) {
      const accProjects = path.join(accountDir, 'projects');
      if (path.resolve(accProjects) !== path.resolve(roots[0]!)) roots.push(accProjects);
    }
    roots.push(path.join(cosyeeHome(), 'engine-projects'));
    for (const root of roots) {
      if (cwd) {
        for (const name of encodeCwdCandidates(cwd)) {
          const d = path.join(root, name);
          const f = path.join(d, `${id}.jsonl`);
          if (fs.existsSync(f)) return { file: f, dir: d };
        }
      }
      let names: string[];
      try {
        names = fs.readdirSync(root);
      } catch {
        continue;
      }
      for (const n of names) {
        const d = path.join(root, n);
        const f = path.join(d, `${id}.jsonl`);
        if (fs.existsSync(f)) return { file: f, dir: d };
      }
    }
    return null;
  }

  /** 从会话文件头部读出它记录的 cwd（context refresh 没带 cwd 时用）。 */
  async findCwd(id: string): Promise<string | null> {
    const loc = await this.locate(id);
    if (!loc) return null;
    try {
      const text = await readRange(loc.file, 0, WINDOW);
      const s = scanLines(splitLines(text, { dropLast: text.length >= WINDOW }));
      return s.cwd ?? null;
    } catch {
      return null;
    }
  }

  // ───────────── 列表 ─────────────

  async list(cwd: string): Promise<SessionSummary[]> {
    const expired = new Map<DirectoryWatch, string[]>();
    const rows = await Promise.all([projectsDir(), path.join(cosyeeHome(), 'engine-projects')]
      .map(root => this.listRoot(cwd, root, expired)));
    for (const [watch, files] of expired) {
      if (watch.lifetime.signal.aborted || this.rechecks.has(watch)) continue;
      this.rechecks.set(watch, files);
      if (this.rechecks.size === 1) setImmediate(() => void this.recheckDirectories());
      if (this.rechecks.size > WATCH_MAX) {
        for (const queued of this.rechecks.keys()) {
          if (queued.lifetime.signal.aborted) this.rechecks.delete(queued);
        }
      }
    }
    return rows.flat().sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  // 两根都返回后再启动；目录串行，避免同时打开多个工作区时按目录数放大并发。
  private async recheckDirectories() {
    for (const [watch, files] of this.rechecks) {
      const { signal } = watch.lifetime;
      const worker = async () => {
        while (!signal.aborted && files.length) {
          const file = files.pop()!;
          const entry = this.cache.get(file);
          const checked = entry && this.verified.get(entry.scan);
          if (!entry || !checked || checked.watch !== watch || performance.now() < checked.until) continue;
          const name = path.basename(file).toLowerCase();
          const current = () => !signal.aborted && this.cache.get(file) === entry && this.verified.get(entry.scan) === checked &&
            (watch.changed.get(name) ?? watch.all) === checked.revision;
          if (!current()) continue;
          try {
            const st = await fs.promises.stat(file);
            if (current()) await this.scanFile(file, st, watch, checked.revision, current);
          } catch {
            // 删除或失去权限后，下一次前台查询必须重新核验。
            if (current()) this.cache.delete(file);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
      this.rechecks.delete(watch);
    }
  }

  private async listRoot(cwd: string, root: string, expired: Map<DirectoryWatch, string[]>): Promise<SessionSummary[]> {
    const dir = await this.projectDir(cwd, root);
    if (!dir) return [];
    const watch = dir.startsWith('\\\\') ? undefined : watchLocateDir(dir);
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return [];
    }
    const released = new Set(
      names.filter((n) => n.endsWith('.desktop-released.json')).map((n) => n.slice(0, -'.desktop-released.json'.length)),
    );
    const ids = names
      .filter((n) => n.endsWith('.jsonl'))
      .map((n) => n.slice(0, -'.jsonl'.length))
      .filter((id) => isSafeId(id) && !released.has(id) && !this.flags?.isDeleted(id) && !this.flags?.hiddenOf?.(id));

    const now = performance.now();
    const prefix = path.join(dir, path.sep);
    const files: string[] = [];
    const rows = await mapLimit(ids, CONCURRENCY, (id) => this.summarize(id, cwd, `${prefix}${id}.jsonl`, watch, now, files));
    if (watch && files.length) expired.set(watch, files);
    return rows.filter((r): r is SessionSummary => r !== null);
  }

  /** 单个会话的摘要（置顶区用）；文件不存在 / 没有消息 / 已删除返回 null。 */
  async get(id: string, cwd: string): Promise<SessionSummary | null> {
    if (!isSafeId(id) || this.flags?.isDeleted(id)) return null;
    const loc = await this.locate(id, cwd);
    if (!loc) return null;
    return this.summarize(id, cwd, loc.file);
  }

  /**
   * 执行中、但记录文件还没写出第一条消息的会话（新会话刚发出第一条消息时）的占位摘要：
   * 置顶区先显示「新会话」，等这一轮结束（sessions.changed）后再换成真正的标题。已删除返回 null。
   */
  placeholder(id: string, cwd: string): SessionSummary | null {
    if (!isSafeId(id) || this.flags?.isDeleted(id)) return null;
    return {
      id,
      cwd,
      title: '',
      lastActiveAt: Date.now(),
      dot: this.dots.dot(id),
      running: this.dots.isRunning(id),
      ...(this.flags?.isDraft?.(id) ? { draft: true as const } : {}),
      pinned: this.flags?.pinKind(id) ?? null,
      ...this.accountField(id),
      engine: this.flags?.engineOf?.(id),
      ...this.configField(id),
      ...this.planField(id),
      ...this.persistentField(id),
      ...this.peerField(id),
      ...this.createdByField(id),
      ...this.talkField(id),
    };
  }

  private peerField(id: string): Pick<SessionSummary, 'peer'> {
    const peer = this.flags?.peerOf?.(id);
    return peer ? { peer } : {};
  }

  private createdByField(id: string): Pick<SessionSummary, 'createdBy'> {
    const createdBy = this.flags?.createdByOf?.(id);
    return createdBy ? { createdBy } : {};
  }

  private talkField(id: string, scan?: Scan): Pick<SessionSummary, 'talk'> {
    return scan?.talk || this.flags?.hasTalk?.(id) ? { talk: true } : {};
  }

  private planField(id: string): Pick<SessionSummary, 'plan' | 'planHandoffs' | 'planFrom' | 'origin'> {
    const info = this.flags?.planOf?.(id);
    if (!info) return {};
    return {
      ...(info.plan ? { plan: info.plan } : {}),
      ...(info.planHandoffs && info.planHandoffs.length > 0 ? { planHandoffs: info.planHandoffs } : {}),
      ...(info.planFrom ? { planFrom: info.planFrom } : {}),
      ...(info.origin ? { origin: info.origin } : {}),
    };
  }

  private persistentField(id: string): Pick<SessionSummary, 'persistent'> {
    const n = this.flags?.persistentOf?.(id) ?? 0;
    return n > 0 ? { persistent: n } : {};
  }

  private hiddenField(id: string): Pick<SessionSummary, 'hidden' | 'skillOpt'> {
    const opt = this.flags?.hiddenOf?.(id);
    return opt ? { hidden: true, skillOpt: { ...opt } } : {};
  }

  private async summarize(id: string, cwd: string, file: string, watch?: DirectoryWatch, now = performance.now(), expired?: string[]): Promise<SessionSummary | null> {
    try {
      const hit = this.cache.get(file);
      const checked = hit && this.verified.get(hit.scan);
      const revision = watch ? watch.changed.get(`${id.toLowerCase()}.jsonl`) ?? watch.all : 0;
      let entry: CacheEntry;
      if (watch && hit && checked?.watch === watch && checked.revision === revision && !watch.lifetime.signal.aborted) {
        if (now >= checked.until) expired?.push(file);
        this.cache.delete(file);
        this.cache.set(file, hit);
        entry = hit;
      } else {
        const st = await fs.promises.stat(file);
        entry = await this.scanFile(file, st, watch, revision);
      }
      const scan = this.withTitle(entry.scan, id, cwd);
      if (!scan.hasMessages) return null;
      return {
        id,
        cwd,
        title: pickTitle(scan, id),
        lastActiveAt: pickLastActive(scan.lastTs, entry.mtimeMs),
        dot: this.dots.dot(id),
        running: this.dots.isRunning(id),
        pinned: this.flags?.pinKind(id) ?? null,
        ...this.accountField(id),
        engine: this.flags?.engineOf?.(id),
        ...this.configField(id, scan),
        ...this.planField(id),
        ...this.persistentField(id),
        ...this.peerField(id),
        ...this.createdByField(id),
        ...this.talkField(id, scan),
        ...this.hiddenField(id),
      };
    } catch {
      return null;
    }
  }

  /** 会话文件的扫描结果（标题、首条消息等）；找不到 / 读失败返回 null。 */
  async scan(id: string, cwd: string): Promise<Scan | null> {
    try {
      const loc = await this.locate(id, cwd);
      if (!loc) return null;
      return this.withTitle((await this.scanFile(loc.file, await fs.promises.stat(loc.file))).scan, id, cwd);
    } catch {
      return null;
    }
  }

  /** 同步取已缓存扫描里的会话标题（跨机协同填 origin.title 用）；未命中返回空串 */
  cachedTitle(id: string): string {
    if (!id) return '';
    const title = this.titles.lookup(id);
    if (title !== undefined) return title;
    const suffix = `${id}.jsonl`;
    for (const [file, entry] of this.cache) {
      if (file.endsWith(suffix)) {
        const sep = file.length - suffix.length - 1;
        if (sep < 0 || file[sep] === '/' || file[sep] === '\\') {
          return pickTitle(entry.scan, id);
        }
      }
    }
    return '';
  }

  /** 同步取已缓存扫描里的全部会话 id（浏览器调用方按 caller 反查主会话用） */
  cachedIds(): string[] {
    const out: string[] = [];
    for (const file of this.cache.keys()) {
      if (file.endsWith('.jsonl')) {
        const base = path.basename(file, '.jsonl');
        if (base) out.push(base);
      }
    }
    return out;
  }

  private async scanFile(file: string, st: fs.Stats, watch?: DirectoryWatch, revision = 0, current?: () => boolean): Promise<CacheEntry> {
    // 后台只处理已加载的条目，核对身份后到命中写回之间不能让出事件循环。
    if (!current) await this.ensureScanCacheLoaded();
    const signal = current ? watch?.lifetime.signal : undefined;
    let hit = this.cache.get(file);
    const prior = hit && this.verified.get(hit.scan);
    const checked = { watch, revision, until: performance.now() + STAT_TTL_MS, ctimeMs: st.ctimeMs, ino: st.ino };
    // Windows 读取也可能触发 change。用文件身份和变更时间识别保留 mtime 的覆盖，不能每次通知都重读。
    if (prior && (prior.ino !== st.ino || (hit?.size === st.size && prior.ctimeMs !== st.ctimeMs))) hit = undefined;
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      // 后台核验不改变前台访问顺序。
      if (!current) {
        this.cache.delete(file);
        this.cache.set(file, hit);
      }
      if (watch || !prior) this.verified.set(hit.scan, checked);
      return hit;
    }
    let scan: Scan;
    if (st.size <= WINDOW * 2) {
      const text = await readRange(file, 0, st.size, signal);
      scan = scanLines(splitLines(text));
    } else {
      const [headText, tailText] = await Promise.all([
        readRange(file, 0, WINDOW, signal),
        readRange(file, st.size - WINDOW, WINDOW, signal),
      ]);
      const head = scanLines(splitLines(headText, { dropLast: true }), newScan());
      const tail = scanLines(splitLines(tailText, { dropFirst: true }), newScan());
      scan = mergeScans(head, tail);
      let fallbackReachedEof = false;
      if (!scan.hasMessages) {
        signal?.throwIfAborted();
        const fallback = await this.scanFallback(file, st.size, tail, signal);
        fallbackReachedEof = fallback.reachedEof;
        scan = mergeScans(fallback.scan, tail);
      }
      if (!scan.talk) {
        if (hit && hit.scan.talk && st.size >= hit.size) {
          scan.talk = true;
        } else if (!fallbackReachedEof && scan.hasMessages) {
          // 大文件头尾窗口之外的未扫区间：仅冷缓存或单次增长超过 WINDOW 时流式快扫，命中即停，结果随扫描缓存持久化
          const gapStart = hit && st.size >= hit.size ? Math.max(0, hit.size - WINDOW) : 0;
          const needsGap = !hit || st.size - hit.size > WINDOW;
          if (needsGap && (await this.scanRangeForTalk(file, gapStart, signal))) {
            scan.talk = true;
          }
        }
      }
    }
    const entry = { mtimeMs: st.mtimeMs, size: st.size, scan };
    if (current && !current()) return entry;
    this.cache.delete(file);
    this.verified.set(scan, checked);
    this.cache.set(file, entry);
    if (this.cache.size > SCAN_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.scheduleSaveScanCache();
    return entry;
  }

  /**
   * 大文件头尾 64KiB 窗口因跨界超长行漏读时的分段补扫：
   * 按块切出完整记录并沿用 scanLines 判定；识别到消息后尽早停止，同时在有限字节预算内兼顾中间标题。
   */
  private async scanFallback(file: string, size: number, tail: Scan, signal?: AbortSignal): Promise<{ scan: Scan; reachedEof: boolean }> {
    const scan = newScan();
    const splitter = new LineSplitter();
    const buf = Buffer.allocUnsafe(SCAN_FALLBACK_CHUNK_BYTES);
    const tailHasUserTitle = hasUserTitle(tail);
    let pos = 0;
    let msgFoundAt = -1;
    let stoppedEarly = false;

    const fh = await fs.promises.open(file, 'r');
    try {
      while (pos < size) {
        signal?.throwIfAborted();
        const toRead = Math.min(SCAN_FALLBACK_CHUNK_BYTES, size - pos);
        const { bytesRead } = await fh.read(buf, 0, toRead, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const lines = splitter.push(buf.subarray(0, bytesRead));
        for (const line of lines) {
          scanLines([line], scan);
          if (msgFoundAt < 0 && scan.hasMessages) msgFoundAt = pos;
          if (scan.hasMessages && (tailHasUserTitle || hasUserTitle(scan))) {
            stoppedEarly = true;
            break;
          }
        }
        if (stoppedEarly) break;
        if (msgFoundAt >= 0 && pos - msgFoundAt >= SCAN_FALLBACK_TITLE_EXTRA_BYTES) {
          stoppedEarly = true;
          break;
        }
        if (pos < size) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      if (!stoppedEarly) {
        const rest = splitter.flush();
        if (rest.length > 0) scanLines(rest, scan);
      }
      return { scan, reachedEof: !stoppedEarly };
    } finally {
      await fh.close();
    }
  }

  /** 流式快扫文件从 start 起是否有会话间互动记录：先按关键字过滤再 parseLine，命中即停。 */
  private async scanRangeForTalk(file: string, start: number, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const stream = fs.createReadStream(file, { encoding: 'utf8', signal, ...(start > 0 ? { start } : {}) });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let skipFirst = start > 0;
    let linesSinceYield = 0;
    try {
      for await (const line of rl) {
        if (skipFirst) {
          skipFirst = false;
          continue;
        }
        if (++linesSinceYield >= 2000) {
          linesSinceYield = 0;
          await new Promise<void>((r) => setImmediate(r));
        }
        if (!line.includes('mcp__cosyee__session_send') && !line.includes('⟦会话间消息｜')) continue;
        const e = parseLine(line);
        if (e && hasTalkInEntry(e)) return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      rl.close();
      stream.destroy();
    }
  }

  // ───────────── 历史 / 子代理 ─────────────

  private async filterFile(file: string): Promise<Json[]> {
    const f = new HistoryFilter();
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    try {
      for await (const line of rl) if (line) f.push(line);
    } finally {
      rl.close();
    }
    return f.result();
  }

  private async scanHistoryFromOffset(
    fh: fs.promises.FileHandle,
    filter: HistoryFilter,
    startOffset: number,
    startLineNo: number,
    limitSize: number,
  ): Promise<{ offset: number; lineNo: number; trailingLine: string | null; endPos: number }> {
    const buf = Buffer.allocUnsafe(HISTORY_READ_CHUNK_BYTES);
    let pos = startOffset;
    let committedOffset = startOffset;
    let lineNo = startLineNo;
    let carryChunks: Buffer[] = [];

    while (pos < limitSize) {
      const toRead = Math.min(HISTORY_READ_CHUNK_BYTES, limitSize - pos);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      let sliceStart = 0;
      for (;;) {
        const nlIdx = chunk.indexOf(0x0a, sliceStart);
        if (nlIdx === -1) break;
        let lineBuf: Buffer;
        if (carryChunks.length > 0) {
          carryChunks.push(chunk.subarray(sliceStart, nlIdx));
          lineBuf = Buffer.concat(carryChunks);
          carryChunks = [];
        } else {
          lineBuf = chunk.subarray(sliceStart, nlIdx);
        }
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        lineNo++;
        if (lineBuf.length > 0) filter.push(lineBuf.toString('utf8'), lineNo);
        committedOffset = pos + nlIdx + 1;
        sliceStart = nlIdx + 1;
      }
      if (sliceStart < bytesRead) {
        carryChunks.push(Buffer.from(chunk.subarray(sliceStart, bytesRead)));
      }
      pos += bytesRead;
      // 大文件或一次追加较多字节时，在 256KB 块之间让出事件循环，避免饿死并发 HTTP 请求与定时器
      if (pos < limitSize) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    let trailingLine: string | null = null;
    if (carryChunks.length > 0) {
      let tailBuf = carryChunks.length === 1 ? carryChunks[0]! : Buffer.concat(carryChunks);
      if (tailBuf.length > 0 && tailBuf[tailBuf.length - 1] === 0x0d) {
        tailBuf = tailBuf.subarray(0, tailBuf.length - 1);
      }
      if (tailBuf.length > 0) trailingLine = tailBuf.toString('utf8');
    }
    return { offset: committedOffset, lineNo, trailingLine, endPos: pos };
  }

  private async parseHistoryIncremental(file: string, prev: PagedHistoryCacheEntry | undefined): Promise<PagedHistoryCacheEntry> {
    const fh = await fs.promises.open(file, 'r');
    try {
      const fhSt = await fh.stat();
      const headWant = Math.min(HEAD_FINGERPRINT_BYTES, fhSt.size);
      const headBuf = headWant > 0 ? Buffer.allocUnsafe(headWant) : Buffer.alloc(0);
      let headRead = 0;
      while (headRead < headWant) {
        const { bytesRead } = await fh.read(headBuf, headRead, headWant - headRead, headRead);
        if (bytesRead === 0) break;
        headRead += bytesRead;
      }
      const headSlice = headBuf.subarray(0, headRead);
      const headHash = headRead > 0 ? sha1Hex(headSlice) : '';

      const endHashAt = async (offset: number) => {
        const length = Math.min(offset, HEAD_FINGERPRINT_BYTES);
        if (offset <= headRead) return sha1Hex(headSlice.subarray(0, offset));
        const tail = Buffer.allocUnsafe(length);
        const { bytesRead } = await fh.read(tail, 0, length, offset - length);
        return bytesRead === length ? sha1Hex(tail) : '';
      };

      const canResume =
        prev !== undefined &&
        fhSt.dev === prev.dev && fhSt.ino === prev.ino &&
        fhSt.size > prev.size &&
        fhSt.size >= prev.offset &&
        prev.headLen <= headRead &&
        (prev.headLen === 0 || sha1Hex(headSlice.subarray(0, prev.headLen)) === prev.headHash) &&
        prev.endHash !== '' && await endHashAt(prev.offset) === prev.endHash;

      const filter = canResume ? prev.filter : new HistoryFilter();
      const startOffset = canResume ? prev.offset : 0;
      const startLineNo = canResume ? prev.lineNo : 0;
      // 仅读到本次 fstat 的 fhSt.size，保证实际读到的字节范围与记录的 size / mtimeMs 严格一致
      const { offset, lineNo, trailingLine, endPos } = await this.scanHistoryFromOffset(fh, filter, startOffset, startLineNo, fhSt.size);
      const parsed = trailingLine !== null ? filter.parsedWithTrailingLine(trailingLine, lineNo + 1) : filter.parsed();

      // 若读取过程中文件被截断导致提前 EOF，重取 fstat 并按实际读到的字节数记账
      const actualMtimeMs = endPos < fhSt.size ? (await fh.stat()).mtimeMs : fhSt.mtimeMs;
      const actualSize = endPos;

      return {
        mtimeMs: actualMtimeMs,
        size: actualSize,
        offset,
        lineNo,
        headLen: headRead,
        headHash,
        endHash: await endHashAt(offset),
        dev: fhSt.dev,
        ino: fhSt.ino,
        filter,
        parsed,
        estimatedBytes: filter.estimatedBytes,
      };
    } finally {
      await fh.close();
    }
  }

  private deletePagedHistoryCache(file: string): void {
    const old = this.pagedHistoryCache.get(file);
    if (!old) return;
    this.pagedHistoryCache.delete(file);
    this.pagedHistoryCacheBytes = Math.max(0, this.pagedHistoryCacheBytes - old.estimatedBytes);
  }

  private putPagedHistoryCache(file: string, entry: PagedHistoryCacheEntry): void {
    this.deletePagedHistoryCache(file);
    if (entry.estimatedBytes > this.pagedHistoryCacheMaxBytes) return;
    this.pagedHistoryCache.set(file, entry);
    this.pagedHistoryCacheBytes += entry.estimatedBytes;
    while (this.pagedHistoryCacheBytes > this.pagedHistoryCacheMaxBytes && this.pagedHistoryCache.size > 0) {
      const oldest = this.pagedHistoryCache.keys().next().value;
      if (oldest === undefined) break;
      this.deletePagedHistoryCache(oldest);
    }
  }

  private coversStats(res: PagedHistoryResult, st: fs.Stats): boolean {
    if (res.dev !== st.dev || res.ino !== st.ino) return false;
    if (res.size === st.size && res.mtimeMs === st.mtimeMs) return true;
    return res.size > st.size && res.mtimeMs >= st.mtimeMs;
  }

  private runParsedHistoryJob(file: string, current: () => boolean): Promise<PagedHistoryResult> {
    return (async (): Promise<PagedHistoryResult> => {
      const prev = this.pagedHistoryCache.get(file);
      let next: PagedHistoryCacheEntry;
      try {
        next = await this.parseHistoryIncremental(file, prev);
      } catch (err) {
        if (!prev) throw err;
        // 增量解析中途抛错时 prev.filter 可能已被部分推进，先丢弃缓存再以全新 HistoryFilter 整份重读
        if (current()) this.deletePagedHistoryCache(file);
        next = await this.parseHistoryIncremental(file, undefined);
      }
      if (current()) this.putPagedHistoryCache(file, next);
      return { dev: next.dev, ino: next.ino, mtimeMs: next.mtimeMs, size: next.size, parsed: next.parsed };
    })();
  }

  private async getParsedHistory(file: string, st: fs.Stats): Promise<ParsedHistory> {
    for (;;) {
      const hit = this.pagedHistoryCache.get(file);
      if (hit && this.coversStats(hit, st)) {
        this.pagedHistoryCache.delete(file);
        this.pagedHistoryCache.set(file, hit);
        return hit.parsed;
      }
      const pending = this.pagedHistoryInflight.get(file);
      if (pending) {
        const res = await pending;
        if (this.coversStats(res, st)) return res.parsed;
        // inflight 结果旧于调用方 st（如解析期间文件又追加），回到循环在串行队列上续解析
        continue;
      }

      const job: Promise<PagedHistoryResult> = this.runParsedHistoryJob(file, () => this.pagedHistoryInflight.get(file) === job).finally(() => {
        if (this.pagedHistoryInflight.get(file) === job) this.pagedHistoryInflight.delete(file);
      });
      this.pagedHistoryInflight.set(file, job);
      const res = await job;
      return res.parsed;
    }
  }

  /** 共享增量解析缓存入口（供 SessionActivityService 等复用，避免重复全量读主转录） */
  async parsedHistory(file: string, st?: fs.Stats): Promise<ParsedHistory> {
    const stat = st ?? (await fs.promises.stat(file));
    return this.getParsedHistory(file, stat);
  }

  private async readDetail(file: string, full = false): Promise<SessionDetail> {
    const scan = new DetailScan({ fullReply: full });
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    try {
      for await (const line of rl) if (line) scan.push(line);
    } finally {
      rl.close();
    }
    return scan.result();
  }

  /** 会话悬浮卡片详情：按 mtimeMs + size 缓存，并发请求合并成一次流式读取。已软删除但文件仍在的会话也可读。 */
  async detail(id: string, cwd: string, opts?: { full?: boolean }): Promise<SessionDetail> {
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(loc.file);
    } catch {
      throw new HttpError(404, '会话不存在');
    }
    const withLive = (detail: SessionDetail): SessionDetail => {
      const sw = this.flags?.accountSwitchingOf?.(id);
      return sw !== undefined ? { ...detail, accountSwitching: sw } : detail;
    };
    if (opts?.full) {
      const key = `${loc.file}\0${st.mtimeMs}\0${st.size}\0full`;
      const pending = this.detailInflight.get(key);
      if (pending) return withLive(await pending);
      const job = this.readDetail(loc.file, true).finally(() => {
        this.detailInflight.delete(key);
      });
      this.detailInflight.set(key, job);
      return withLive(await job);
    }
    const hit = this.detailCache.get(loc.file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return withLive(hit.detail);

    const key = `${loc.file}\0${st.mtimeMs}\0${st.size}`;
    const pending = this.detailInflight.get(key);
    if (pending) return withLive(await pending);

    const job = this.readDetail(loc.file)
      .then((detail) => {
        this.detailCache.delete(loc.file);
        this.detailCache.set(loc.file, { mtimeMs: st.mtimeMs, size: st.size, detail });
        if (this.detailCache.size > DETAIL_CACHE_MAX) {
          const oldest = this.detailCache.keys().next().value;
          if (oldest !== undefined) this.detailCache.delete(oldest);
        }
        return detail;
      })
      .finally(() => {
        this.detailInflight.delete(key);
      });
    this.detailInflight.set(key, job);
    return withLive(await job);
  }

  async history(id: string, cwd: string): Promise<Json[]> {
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    return this.filterFile(loc.file);
  }

  /**
   * 带版本号的历史：版本号由文件大小 + 修改时间（+ 过滤格式版本）组成。
   * since 与当前版本相同时不读文件，只回 unchanged，前端直接复用上次构建好的状态（切回刚看过的会话时省掉下载和重建）。
   * 传 limit / before 时按活跃分支分页返回（before 为 1-based JSONL 行号游标）；不传则行为与旧版完全一致。
   * 先取版本再读文件：读的过程中文件又追加了，下次版本对不上会重新拉，不会漏。
   */
  async historyVersioned(id: string, cwd: string, since?: string | null, opts?: HistoryPageOptions): Promise<HistoryVersionedResult> {
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(loc.file);
    } catch {
      throw new HttpError(404, '会话不存在');
    }
    const version = `${HISTORY_FORMAT}.${st.size}.${st.mtimeMs}`;
    const replies = this.flags?.repliesOf?.(id) ?? {};
    const translations = this.flags?.translationsOf?.(id) ?? {};
    const paged = opts !== undefined && (opts.locate !== undefined || opts.turns !== undefined || opts.limit !== undefined || opts.before !== undefined);
    // 仅在未指定 before（请求最新范围 / 全量）时 since 命中 unchanged 才成立
    if (since && since === version && !opts?.locate && opts?.before === undefined) return { version, unchanged: true, replies, translations };
    const peerMsgIds = this.flags?.peerMsgIdsOf?.(id);
    const peerField = peerMsgIds && peerMsgIds.length > 0 ? { peerMsgIds } : {};
    if (!paged) {
      return { version, entries: await this.filterFile(loc.file), replies, translations, ...peerField };
    }
    const before = opts.before !== undefined && Number.isFinite(opts.before) && opts.before > 0 ? Math.floor(opts.before) : undefined;
    const parsed = await this.getParsedHistory(loc.file, st);
    // 从目标所在的真实提问轮补到当前页，保证 prepend 后没有轮次空洞。
    const target = opts.locate;
    let locateTurns: number | undefined;
    if (target) {
      const { active, realTurnOpeners } = parsed;
      const index = active.findIndex(({ entry, line }) =>
        (before === undefined || line < before) && (
          entry.uuid === target || entry.message?.id === target || entry.attachment?.source_uuid === target ||
          (Array.isArray(entry.message?.content) && entry.message.content.some((block: Json) =>
            block?.type === 'tool_use' && block.id === target))
        ));
      if (index < 0) return { version, entries: [], replies, translations };
      locateTurns = 1;
      for (const opener of realTurnOpeners) {
        if (before !== undefined && active[opener]!.line >= before) break;
        if (opener > index) locateTurns++;
      }
    }
    const page =
      locateTurns !== undefined ? sliceHistoryPage(parsed, { turns: locateTurns, before }) :
      opts.turns !== undefined
        ? sliceHistoryPage(parsed, {
            turns: opts.turns === 'all' ? 'all' : Math.min(MAX_HISTORY_PAGE_TURNS, Math.max(1, Math.floor(opts.turns))),
            before,
          })
        : sliceHistoryPage(parsed, {
            limit: Math.min(MAX_HISTORY_PAGE_LIMIT, Math.max(1, Math.floor(opts.limit ?? DEFAULT_HISTORY_PAGE_LIMIT))),
            before,
          });
    return {
      version,
      entries: page.entries,
      replies,
      translations,
      hasMore: page.hasMore,
      range: page.range,
      ...(page.meta ? { meta: page.meta } : {}),
      ...peerField,
    };
  }

  /**
   * 会话自身加上它的来源会话（分支链，最多 FORK_CHAIN_MAX 层）。
   * 分支只复制主记录，分支点之前的子代理记录还在来源会话的目录下。
   */
  private forkChain(id: string): string[] {
    const chain = [id];
    for (let i = 0; i < FORK_CHAIN_MAX; i++) {
      const src = this.flags?.forkSrcOf?.(chain[chain.length - 1]!);
      if (!src || chain.includes(src)) break;
      chain.push(src);
    }
    return chain;
  }

  async subagent(id: string, toolUseId: string, cwd: string): Promise<Json[]> {
    if (!isSafeId(toolUseId)) throw new HttpError(400, 'toolUseId 不合法');
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    // 分支会话与来源会话同属一个 projects 子目录，直接在 loc.dir 下按 id 取各自的 subagents
    const chain = this.forkChain(id);
    // 委派（Antigravity）不是 claude 的子代理，过程由 Cosyee 自己记录
    for (const sid of chain) {
      const own = await this.flags?.delegateEntries?.(sid, toolUseId);
      if (own) return own;
    }
    const subDirs = chain.map((sid) => path.join(loc.dir, sid, 'subagents'));
    let agentId: string | null = null;

    // 1) meta.json 里的 toolUseId
    for (const subDir of subDirs) {
      let names: string[] = [];
      try {
        names = await fs.promises.readdir(subDir);
      } catch { /* 没有子代理目录 */ }
      for (const n of names) {
        const m = /^agent-(.+)\.meta\.json$/.exec(n);
        if (!m) continue;
        try {
          const meta = JSON.parse(await fs.promises.readFile(path.join(subDir, n), 'utf8')) as Json;
          if (meta.toolUseId === toolUseId) {
            agentId = m[1]!;
            break;
          }
        } catch { /* 忽略坏文件 */ }
      }
      if (agentId) break;
    }

    // 2) 老会话没有 meta：在主会话里找这个 tool_use 的 tool_result.toolUseResult.agentId
    if (!agentId) agentId = await this.findAgentIdInMain(loc.file, toolUseId);
    if (!agentId || !isSafeId(agentId)) throw new HttpError(404, '找不到该子代理的记录');

    for (const subDir of subDirs) {
      const file = path.join(subDir, `agent-${agentId}.jsonl`);
      if (await exists(file)) return this.filterFile(file);
    }
    throw new HttpError(404, '找不到该子代理的记录');
  }

  /** 收集分支链上所有原生子代理文件（按 agentId 去重，当前会话优先） */
  private async collectNativeSubagents(loc: LocatedSession, chain: string[]): Promise<{ subDir: string; agentId: string }[]> {
    const targets: { subDir: string; agentId: string }[] = [];
    const seenAgents = new Set<string>();
    for (const sid of chain) {
      const subDir = path.join(loc.dir, sid, 'subagents');
      let names: string[] = [];
      try {
        names = await fs.promises.readdir(subDir);
      } catch { /* 没有子代理目录 */ }
      const ids = names
        .map((n) => /^agent-(.+)\.jsonl$/.exec(n)?.[1])
        .filter((a): a is string => !!a && isSafeId(a))
        .sort();
      for (const agentId of ids) {
        if (seenAgents.has(agentId)) continue;
        seenAgents.add(agentId);
        targets.push({ subDir, agentId });
      }
    }
    return targets;
  }

  /** 收集分支链上所有委派子代理的逐次用量记录（按 toolUseId 去重，当前会话优先） */
  private async collectDelegateUsages(chain: string[]): Promise<DelegateUsageRecord[]> {
    if (!this.flags?.delegateUsages) return [];
    const out: DelegateUsageRecord[] = [];
    const seenTools = new Set<string>();
    for (const sid of chain) {
      const recs = await this.flags.delegateUsages(sid);
      for (const rec of recs) {
        if (seenTools.has(rec.toolUseId)) continue;
        seenTools.add(rec.toolUseId);
        out.push(rec);
      }
    }
    return out;
  }

  /** 沿分支链收集选中翻译的用量点（同 point.id 当前会话优先；翻译的点 id 是后端消息 id，跨会话不重复，去重只是保险） */
  private collectTranslateUsage(chain: string[]): CachePoint[] {
    if (!this.flags?.translateUsageOf) return [];
    const out: CachePoint[] = [];
    const seen = new Set<string>();
    for (const sid of chain) {
      for (const p of this.flags.translateUsageOf(sid)) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
      }
    }
    return out;
  }

  /** 主会话完整 token 用量：按 mtimeMs + size 缓存，并发请求合并成一次流式读取 */
  private async mainUsage(file: string, id: string): Promise<TokenUsageSide> {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(file);
    } catch {
      throw new HttpError(404, '会话不存在');
    }
    const engine = this.flags?.engineUsage?.(id);
    const version = engine?.version;
    const hit = this.mainUsageCache.get(file);
    if (hit && hit.version === version && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.side;

    const key = `${file}\0${st.mtimeMs}\0${st.size}\0${version ?? ''}`;
    const pending = this.mainUsageInflight.get(key);
    if (pending) return pending;

    // 旧历史仍按帧统计；直连投影不一定含 usage，统一按运行时请求编号计一次。
    const job = readJsonlPoints(file, { skipSidechain: true, skipProjection: !!engine })
      .then((points) => {
        const side = aggregatePoints(engine ? (function* () { yield* points; yield* engine.points; })() : points);
        this.mainUsageCache.delete(file);
        this.mainUsageCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, version, side });
        if (this.mainUsageCache.size > DETAIL_CACHE_MAX) {
          const oldest = this.mainUsageCache.keys().next().value;
          if (oldest !== undefined) this.mainUsageCache.delete(oldest);
        }
        return side;
      })
      .finally(() => {
        this.mainUsageInflight.delete(key);
      });
    this.mainUsageInflight.set(key, job);
    return job;
  }

  /** 会话完整 token 用量统计：主会话扫完整 jsonl（跳过 isSidechain），子代理复用原生 + 委派记录 */
  async usage(id: string, cwd: string): Promise<SessionUsage> {
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    const chain = this.forkChain(id);

    const [main, nativeTargets, delegateRecs] = await Promise.all([
      this.mainUsage(loc.file, id),
      this.collectNativeSubagents(loc, chain),
      this.collectDelegateUsages(chain),
    ]);
    const nativePointLists = await mapLimit(nativeTargets, CONCURRENCY, ({ subDir, agentId }) =>
      readJsonlPoints(path.join(subDir, `agent-${agentId}.jsonl`)).catch(() => [] as CachePoint[]),
    );
    const subPoints: CachePoint[] = [];
    for (const pts of nativePointLists) subPoints.push(...pts);
    for (const rec of delegateRecs) subPoints.push(...rec.points);
    subPoints.push(...this.collectTranslateUsage(chain));

    return {
      main,
      subs: aggregatePoints(subPoints),
      at: Date.now(),
    };
  }

  /** 每个子代理的花费：原生 agent-<id>.jsonl + 委派记录 cosyee_usage，均按 forkChain 查找并按价格表计价 */
  async subagentCosts(id: string, cwd: string, table: PriceTable): Promise<SubagentCost[]> {
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    const chain = this.forkChain(id);

    // 1) 原生子代理（subagents/agent-<id>.jsonl），沿分支链去重（当前会话优先）
    const nativeTargets = await this.collectNativeSubagents(loc, chain);
    const nativeCosts = await mapLimit(nativeTargets, CONCURRENCY, async ({ subDir, agentId }) => {
      let meta: Json = {};
      try {
        meta = JSON.parse(await fs.promises.readFile(path.join(subDir, `agent-${agentId}.meta.json`), 'utf8')) as Json;
      } catch { /* 没有 meta（老会话）或坏文件 */ }
      return this.costOfAgent(path.join(subDir, `agent-${agentId}.jsonl`), agentId, meta, table);
    });

    // 2) 委派子代理（~/.cosyee/delegates/<sid>/<toolUseId>.jsonl 里的 cosyee_usage），沿分支链去重
    const delegateRecs = await this.collectDelegateUsages(chain);
    const delegateCosts: SubagentCost[] = delegateRecs.map((rec) => {
      const { cost, uncached, unpriced, models, credits, creditPoints } = this.pricePoints(rec.points, table);
      return {
        agentId: rec.agentId,
        toolUseId: rec.toolUseId,
        ...(rec.agentType ? { agentType: rec.agentType } : {}),
        ...(rec.source ? { source: rec.source } : {}),
        requests: rec.points.length - creditPoints,
        cost,
        uncached,
        unpriced,
        models,
        ...(credits > 0 ? { credits } : {}),
        points: rec.points,
      };
    });

    // 3) 选中翻译：整个会话（含分支链）合成一条，source = translate
    const translatePoints = this.collectTranslateUsage(chain);
    const translateCosts: SubagentCost[] = [];
    if (translatePoints.length > 0) {
      const { cost, uncached, unpriced, models, credits, creditPoints } = this.pricePoints(translatePoints, table);
      translateCosts.push({
        agentId: 'translate',
        toolUseId: null,
        agentType: '翻译',
        source: 'translate',
        requests: translatePoints.length - creditPoints,
        cost,
        uncached,
        unpriced,
        models,
        ...(credits > 0 ? { credits } : {}),
        points: translatePoints,
      });
    }

    return [...nativeCosts, ...delegateCosts, ...translateCosts];
  }

  private pricePoints(points: readonly CachePoint[], table: PriceTable): {
    cost: CostParts;
    uncached: number;
    unpriced: number;
    models: string[];
    credits: number;
    creditPoints: number;
  } {
    let cost: CostParts = ZERO_COST;
    let uncached = 0;
    let unpriced = 0;
    let credits = 0;
    let creditPoints = 0;
    const models = new Set<string>();
    for (const p of points) {
      if (p.model) models.add(p.model);
      // Kiro CLI 按 credits 计量、没有 token：单独累计，不按价格表折成美元，也不算「没定价」
      if (typeof p.credits === 'number' && p.credits > 0) {
        credits += p.credits;
        creditPoints++;
        continue;
      }
      const req: RequestUsage = {
        model: p.model,
        input: p.input,
        create: p.create,
        create1h: p.create1h ?? 0,
        read: p.read,
        output: p.output ?? 0,
        fast: p.fast === true,
        usGeo: p.usGeo === true,
      };
      const c = requestCost(table, req);
      if (!c) {
        unpriced++;
        continue;
      }
      cost = addCost(cost, c);
      uncached += uncachedCost(table, req) ?? 0;
    }
    return { cost, uncached, unpriced, models: [...models].sort(), credits: Math.round(credits * 1e4) / 1e4, creditPoints };
  }

  private async costOfAgent(file: string, agentId: string, meta: Json, table: PriceTable): Promise<SubagentCost> {
    const points = await readJsonlPoints(file);
    const { cost, uncached, unpriced, models } = this.pricePoints(points, table);
    return {
      agentId,
      toolUseId: typeof meta.toolUseId === 'string' ? meta.toolUseId : null,
      agentType: typeof meta.agentType === 'string' ? meta.agentType : undefined,
      source: 'native',
      requests: points.length,
      cost,
      uncached,
      unpriced,
      models,
      points,
    };
  }

  private async findAgentIdInMain(file: string, toolUseId: string): Promise<string | null> {
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line.includes(toolUseId) || !line.includes('agentId')) continue;
        const e = parseLine(line);
        if (!e || e.type !== 'user') continue;
        const c = e.message?.content;
        if (!Array.isArray(c)) continue;
        if (c.some((b: Json) => b && b.type === 'tool_result' && b.tool_use_id === toolUseId)) {
          const a = e.toolUseResult?.agentId;
          if (typeof a === 'string') return a;
        }
      }
    } finally {
      rl.close();
    }
    return null;
  }

  // ───────────── 分支（fork） ─────────────

  /**
   * 分支出一个新会话：
   * - 传 targetId：把源记录里这条用户消息（含插话）「之前」的行写成一份新的 <新id>.jsonl；
   * - 省略 targetId：复制整份记录（用于从最后一条回复之后分支）。
   * 每行的 sessionId 改成新 id（不改就会被 CLI 当作 stale_target）。源会话不受任何改动。
   *
   * 截断点取「最后一条对话消息（user / assistant / system）之后」：截断点前（或文件末尾）
   * 未被对话消息带出的附属行（attachment、last-prompt 等）一并丢掉，新文件的内容正好等于界面上看到的分支点之前。
   * 返回新会话 id；新会话还会追加一个「分支 · 原标题」的标题，便于在侧栏区分。
   * resume：接着完成上次断电中断的同一个分支，已复制完就直接返回。
   */
  async fork(id: string, cwd: string, targetId?: string, branchId?: string, resume = false): Promise<{ sessionId: string }> {
    if (targetId !== undefined && !isSessionUuid(targetId)) throw new HttpError(400, '消息 id 不合法');
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    const scan = await this.scan(id, cwd);

    const newId = branchId ?? randomUUID();
    if (!isSessionUuid(newId) || newId === id) throw new HttpError(409, '分支会话编号无效');
    const outFile = path.join(loc.dir, `${newId}.jsonl`);
    const tmpFile = `${outFile}.tmp`;
    if (branchId && resume) {
      // 临时文件最后才删：它还在说明上次没复制完，正式文件也可能只写了一半。
      if (!fs.existsSync(tmpFile)) {
        if (fs.existsSync(outFile)) return { sessionId: newId };
      } else {
        for (const file of [outFile, tmpFile]) {
          if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
        }
      }
    }
    if (branchId && (fs.existsSync(outFile) || fs.existsSync(tmpFile))) throw new HttpError(409, '分支会话已存在');
    const srcTag = `"sessionId":"${id}"`;
    const newTag = `"sessionId":"${newId}"`;

    // rename 会覆盖预检后才出现的目标。创建和发布都必须独占，回收时也不能只认路径。
    const create = async (file: string, flags: 'wx+' | 'wx') => {
      const handle = await fs.promises.open(file, flags).catch(err => {
        if (err.code === 'EEXIST') throw new HttpError(409, '分支会话已存在');
        throw err;
      });
      const original = await handle.stat({ bigint: true }).catch(async err => {
        await handle.close();
        throw err;
      });
      const track = (name: string) => {
        let released = false;
        const owned = () => {
          const st = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
          return st?.isFile() && original.ino !== 0n && st.dev === original.dev && st.ino === original.ino &&
            st.birthtimeNs === original.birthtimeNs;
        };
        const remove = () => {
          if (released || !owned()) return;
          fs.unlinkSync(name);
          released = true;
        };
        return { owned, remove };
      };
      return { handle, track, ...track(file) };
    };
    const tmp = await create(tmpFile, 'wx+');
    const write = (s: string) => tmp.handle.writeFile(s, 'utf8');
    let dest: ReturnType<typeof tmp.track> | undefined;
    let source: fs.ReadStream | undefined;

    let found = false;
    let kept = 0;
    /** 还没遇到下一条对话消息的附属行：遇到对话消息就跟着写出，到截断点或文件末尾则一起丢掉 */
    let pending: string[] = [];
    try {
      source = fs.createReadStream(loc.file, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: source, crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line) continue;
        if (targetId !== undefined && line.includes(targetId)) {
          const e = parseLine(line);
          // 普通消息是 uuid 相同的 user 条目；插话（steering）在记录里没有 user 条目，只有 source_uuid 相同的 queued_command 附件
          if (e && e.type === 'user' && e.uuid === targetId) {
            found = true;
            break;
          }
          if (e && e.type === 'attachment' && e.attachment?.type === 'queued_command' && e.attachment.source_uuid === targetId) {
            found = true;
            break;
          }
        }
        const type = /^\{"type":"([A-Za-z0-9_-]+)"/.exec(line)?.[1] ?? parseLine(line)?.type;
        if (type === 'user' || type === 'assistant' || type === 'system') {
          for (const p of pending) await write(p.split(srcTag).join(newTag) + '\n');
          kept += pending.length;
          pending = [];
          await write(line.split(srcTag).join(newTag) + '\n');
          kept++;
        } else {
          pending.push(line);
        }
      }
      source.destroy();
      if (targetId !== undefined && !found) throw new HttpError(404, '在会话记录里找不到这条消息');
      if (kept === 0) {
        throw new HttpError(400, targetId !== undefined ? '这已经是第一条消息，它之前没有可分支的内容' : '会话里还没有可分支的内容');
      }

      const forkName = forkTitle(scan ? pickTitle(scan, id) : id);
      await write(JSON.stringify({ type: 'custom-title', customTitle: forkName, sessionId: newId }) + '\n' +
        JSON.stringify({ type: 'agent-name', agentName: forkName, sessionId: newId }) + '\n');

      // 只发布本次完成的普通临时文件；同卷硬链接让目标首次可见时就包含完整标题。
      if (!tmp.owned()) throw new HttpError(409, '分支会话文件已变更');
      try {
        await fs.promises.link(tmpFile, outFile);
        dest = tmp.track(outFile);
        if (!dest.owned() || !tmp.owned()) throw new HttpError(409, '分支会话文件已变更');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw new HttpError(409, '分支会话已存在');
        if (dest || !code || !['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EACCES'].includes(code)) throw err;

        // 无硬链接能力时才复制。先读首块再独占创建，缩短目标可见但尚未写完的窗口。
        const buffer = Buffer.allocUnsafe(256 * 1024);
        let { bytesRead } = await tmp.handle.read(buffer, 0, buffer.length, 0);
        if (!bytesRead || !tmp.owned()) throw new HttpError(409, '分支会话文件已变更');
        const copy = await create(outFile, 'wx');
        dest = copy;
        try {
          let offset = 0;
          while (bytesRead) {
            await copy.handle.writeFile(buffer.subarray(0, bytesRead));
            offset += bytesRead;
            ({ bytesRead } = await tmp.handle.read(buffer, 0, buffer.length, offset));
          }
        } finally {
          await copy.handle.close();
        }
      }
      await tmp.handle.close();
      tmp.remove();
      if (!dest.owned()) throw new HttpError(409, '分支会话文件已变更');
      this.titles.seed(newId, cwd, '', 'generated', forkName);
      return { sessionId: newId };
    } catch (err) {
      source?.destroy();
      await tmp.handle.close().catch(() => {});
      for (const file of [dest, tmp]) {
        try { file?.remove(); } catch { /* 清理失败不掩盖原错误 */ }
      }
      throw err;
    }
  }

  // ───────────── 改名（进程不在线时） ─────────────

  /** 往会话 jsonl 末尾追加 custom-title + agent-name 两行（先确认文件以换行结尾）。 */
  async appendTitle(id: string, cwd: string, title: string): Promise<void> {
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    const st = await fs.promises.stat(loc.file);
    let prefix = '';
    if (st.size > 0) {
      const last = await readRange(loc.file, st.size - 1, 1);
      if (last !== '\n') prefix = '\n';
    }
    const lines =
      JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }) + '\n' +
      JSON.stringify({ type: 'agent-name', agentName: title, sessionId: id }) + '\n';
    await fs.promises.appendFile(loc.file, prefix + lines, 'utf8');
  }
}
