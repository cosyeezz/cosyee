// 会话查询只拼装读取结果。文件定位、扫描和缓存由转录层负责。
import fs from 'node:fs';
import type { Pins } from '../pins.js';
import type { Trash } from '../trash.js';
import { SessionActivityService, type SessionActivityDeps } from '../activity.js';
import type { ServerMsg, PermissionMode, RunStatus, WaitingDetail, StopInfo, HandoffProgress, QueueItem, CompressionProgress, PendingPrompt, DelegateJobInfo } from '@cosyee/shared';
import { EventNameIndex, stripEventImages } from '../engine/shared/history.js';
import path from 'node:path';
import type { CachePoint, PeerOrigin, PinKind, PlanBrief, PriceTable, ReplyMap, TranslationMap,
  SessionPhase, SessionConfig, SessionDetail, SessionSummary, SessionUsage, SubagentCost } from '@cosyee/shared';
import type { DelegateUsageRecord } from '../delegate/record.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import type { DotState } from '../state.js';
import type { Scan } from '../engine/shared/history.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { HttpError } from '../workspaces.js';
import { aggregatePoints, mapLimit, readJsonlPoints, type HistoryPageOptions, type HistoryVersionedResult, type Transcripts } from './transcripts.js';

import { ADAPTER_DECLARATIONS } from '../engine/adapters/declarations.js';
import { numericSegmentHistory } from './segmentHistory.js';
import { segmentUsage } from './segmentUsage.js';
import { forkHistoryPrefix, readPurgeIdentity, segmentSources, type Segment } from './segmentSources.js';

const CONCURRENCY = 16;

async function segmentDiagnostics(file: string, segment: Segment) {
  const owner = await readPurgeIdentity(file);
  const expected = ADAPTER_DECLARATIONS[segment.engine].history === 'runtime' ? segment.sessionId : segment.native;
  return { badLines: owner === null, identityMatches: owner === null ? null : owner === expected };
}
/** 分支链最多往上追几层（防环、防无意义的深链） */
const FORK_CHAIN_MAX = 20;

export type AccountBatch = { states: Map<string, { id: string | null; missing: boolean }>; active?: string | null };

export interface SessionDeps {
  transcripts: Transcripts;
  dots: DotState;
  pins: Pick<Pins, 'list' | 'isRunning'>;
  trash: Pick<Trash, 'list'>;
  hasLiveRunner?(id: string): boolean;
  activity?: Pick<SessionActivityDeps, 'delegateRecord' | 'liveDelegateIndex'>;
  phase(id: string): SessionPhase;
  actionableStop?(id: string): boolean;
  directoryState(): (id: string) => SessionPhase;
  engineOf?(id: string): SessionSummary['engine'];
  engineUsage?(id: string): { version?: string; points: Iterable<CachePoint> } | undefined;
  segmentDirectory?(id: string): readonly Segment[];
  forkHead?(id: string): Segment | undefined;
  segmentUsageData?(id: string): { turns: string[]; runtime: { turnId: string; point: CachePoint }[] };
  segmentPrices?(): PriceTable;
  isDeleted?(id: string): boolean;
  /** 首条消息没发出去、已退回草稿的会话 */
  isDraft?(id: string): boolean;
  pinKind?(id: string): PinKind | null;
  /** 分支会话的来源会话 id（子代理记录留在来源会话下，要顺着它去找）；不是分支返回 null */
  forkOf?(id: string): { src: string; at: number; until?: number } | undefined;
  /** 委派（Antigravity）的执行过程记录；没有返回 null */
  delegateEntries?(id: string, toolUseId: string): Promise<Json[] | null>;
  /** 委派子代理的逐次用量记录（按会话 id 列出）；没有返回空数组 */
  delegateUsages?(id: string, until?: number): Promise<DelegateUsageRecord[]>;
  /** 选中翻译产生的逐次用量（单会话 sidecar，已按 point.id 合并）；没有返回空数组 */
  translateUsageOf?(id: string, until?: number): CachePoint[];
  accountBinding?(id: string): { engine: string; accountId?: string };
  /** 会话实际使用的账号 id（未启用多账号时返回 null / 不提供） */
  accountOf?(id: string, batch?: AccountBatch): string | null;
  /** 会话绑定了账号但该账号已不存在（被移除或隐藏的 default）时为 true */
  accountMissingOf?(id: string): boolean;
  /** 会话正在进行中的单会话账号切换摘要（无则返回 null） */
  accountSwitchingOf?(id: string): { to: string; since: number } | null;
  /** 会话最近一次使用的配置（发送 / 切换时记下）；没有记录返回 null */
  configOf?(id: string, lastModel?: string): SessionConfig | null;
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
  talkSessions?(ids: readonly string[]): Set<string>;
  /** 跨机协同入站任务的各轮消息 uuid（用于历史记录标记 fromPeer）；无或未启用协同库时返回空数组 */
  peerMsgIdsOf?(id: string): string[];
  /** Skill 优化阶段隐藏会话标记：非空时该会话不在左侧列表展示，summarize 带 hidden:true + skillOpt */
  hiddenOf?(id: string): NonNullable<SessionSummary['skillOpt']> | null | undefined;
}

export function createSessions(deps: SessionDeps) {
  return new SessionReader(deps);
}

export type Sessions = ReturnType<typeof createSessions>;

class SessionReader {
  private readonly stats: SessionActivityService;
  constructor(private readonly deps: SessionDeps) {
    this.stats = new SessionActivityService({ sessions: this, forkSrcOf: id => deps.forkOf?.(id)?.src ?? null, ...deps.activity });
  }

  async pins() {
    const pins = this.deps.pins.list();
    if (!pins.length) return [];
    const state = this.deps.directoryState();
    const titles = this.deps.transcripts.titles.pinTitles(pins);
    const rows = await mapLimit(pins, CONCURRENCY, async ({ id, cwd }) =>
      (await this.get(id, cwd, state, titles)) ?? (this.deps.pins.isRunning(id) ? this.placeholder(id, cwd, state) : null));
    return this.finishBatch(rows.filter((row): row is SessionSummary => row !== null));
  }

  deleted() { return this.deps.trash.list(); }
  activity(id: string, cwd: string) { return this.stats.get(id, cwd); }
  skillContent(id: string, cwd: string, name: string, historyId: string) {
    return this.stats.skillContent(id, cwd, name, historyId);
  }

  *snapshot(id: string, source: {
    status: RunStatus; mode?: PermissionMode; waiting?: WaitingDetail | null;
    stop: StopInfo | null; handoff: HandoffProgress | null;
    replay(): { events: unknown[]; status: RunStatus } | undefined;
    compression(): CompressionProgress | undefined; queue(): QueueItem[];
    prompts(): PendingPrompt[]; jobs(): DelegateJobInfo[];
  }, omitImages: boolean): Generator<ServerMsg> {
    // 按原有顺序惰性生成，先发送状态，再读取可能较大的回放。
    yield { t: 'status', sessionId: id, status: source.status };
    if (source.mode) yield { t: 'mode', sessionId: id, permissionMode: source.mode };
    if (source.waiting) yield { t: 'waiting', sessionId: id, waiting: source.waiting };
    yield { t: 'stop', sessionId: id, info: source.stop };
    yield { t: 'handoff', sessionId: id, info: source.handoff };
    const snap = source.replay();
    if (snap?.events.length) {
      const names = new EventNameIndex();
      const events = snap.events.map(e => {
        names.observe(e);
        return stripEventImages(e, names, omitImages);
      });
      yield { t: 'replay', sessionId: id, events, status: snap.status };
    }
    yield { t: 'queue', sessionId: id, compression: source.compression(), items: source.queue() };
    yield { t: 'prompts', sessionId: id, items: source.prompts() };
    yield { t: 'delegates', sessionId: id, jobs: source.jobs() };
  }

  locate = (id: string, cwd?: string) => this.deps.transcripts.locate(id, cwd);
  locateSync = (id: string, cwd?: string, accountDir?: string | null) => this.deps.transcripts.locateSync(id, cwd, accountDir);
  findCwd = (id: string) => this.deps.transcripts.findCwd(id);
  cachedTitle = (id: string) => this.deps.transcripts.cachedTitle(id);
  cachedIds = () => this.deps.transcripts.cachedIds();
  parsedHistory = (file: string, st?: fs.Stats) => this.deps.transcripts.parsedHistory(file, st);

  titleVisible(id: string) {
    return !this.deps.isDeleted?.(id) && !this.deps.hiddenOf?.(id);
  }

  /** 账号与进行中的单会话账号切换字段 */
  private accountField(id: string, batch?: AccountBatch): Pick<SessionSummary, 'account' | 'accountMissing' | 'accountSwitching'> {
    const binding = batch && this.deps.accountBinding?.(id);
    const key = binding && `${binding.engine}:${binding.accountId ?? ''}`;
    let account = key ? batch?.states.get(key) : undefined;
    if (!account) {
      account = { id: this.deps.accountOf?.(id, batch) ?? null, missing: !!this.deps.accountMissingOf?.(id) };
      if (key) batch?.states.set(key, account);
    }
    const { id: a, missing } = account;
    const switching = this.deps.accountSwitchingOf?.(id);
    return {
      ...(a ? { account: a } : {}),
      ...(missing ? { accountMissing: true } : {}),
      ...(switching !== undefined ? { accountSwitching: switching } : {}),
    };
  }

  async historyModel(id: string, cwd: string) {
    return (await this.deps.transcripts.scan(id, cwd))?.model;
  }

  /** 目录已有扫描结果，不另读历史文件。 */
  private configField(id: string, scan?: Scan): { config?: SessionConfig; lastModel?: string } {
    const c = this.deps.configOf?.(id, scan?.model);
    if (c) return { config: { ...c } };
    return scan?.model ? { lastModel: scan.model } : {};
  }

  readonly listedDirs = new Set<string>();
  async list(cwd: string) {
    this.listedDirs.add(cwd);
    let state: ((id: string) => SessionPhase) | undefined;
    const rows = await this.deps.transcripts.list(cwd, id => this.titleVisible(id), (id, cwd, title, at, scan) => {
      state ??= this.deps.directoryState();
      return this.summary(id, cwd, title, at, scan, state(id), true);
    });
    return this.finishBatch(rows);
  }

  private finishBatch(rows: SessionSummary[]) {
    // 文件读取全部结束才创建；账号可用性结论不跨 await 或请求。
    const accounts: AccountBatch = { states: new Map() };
    for (const row of rows) Object.assign(row, this.accountField(row.id, accounts));
    if (rows.length && this.deps.talkSessions) {
      const ids = this.deps.talkSessions(rows.map(row => row.id));
      for (const row of rows) if (ids.has(row.id)) row.talk = true;
    }
    return rows;
  }

  cachedCwd = (id: string) => this.deps.transcripts.cachedCwd(id);

  cachedSummary(id: string, cwd: string) {
    const prepared = this.deps.transcripts.cachedSummary(id, cwd, (sid, dir, title, at, scan) => {
      if (this.deps.isDeleted?.(id) || this.deps.isDraft?.(id)) return null;
      return this.summary(sid, dir, title, at, scan, this.deps.phase(id), false, true);
    });
    if (!prepared) return null;
    return { verify: prepared.verify, read: (accounts?: AccountBatch) => {
      const row = prepared.read();
      return row && Object.assign(row, this.accountField(id, accounts));
    } };
  }

  /** 单个会话的摘要（置顶区用）；文件不存在 / 没有消息 / 已删除返回 null。 */
  async get(id: string, cwd: string, state = this.deps.phase, titles?: ReadonlyMap<string, string>): Promise<SessionSummary | null> {
    if (!isSafeId(id) || this.deps.isDeleted?.(id)) return null;
    const loc = await this.locate(id, cwd);
    if (!loc) return null;
    return this.deps.transcripts.summarize(id, cwd, loc.file, (sid, dir, title, at, scan) =>
      this.summary(sid, dir, title, at, scan, state(sid), !!titles), undefined, undefined, undefined, titles);
  }

  /**
   * 执行中、但记录文件还没写出第一条消息的会话（新会话刚发出第一条消息时）的占位摘要：
   * 置顶区先显示「新会话」，等这一轮结束（sessions.changed）后再换成真正的标题。已删除返回 null。
   */
  private placeholder(id: string, cwd: string, state: SessionDeps['phase']): SessionSummary | null {
    if (!isSafeId(id) || this.deps.isDeleted?.(id)) return null;
    return {
      id,
      cwd,
      title: '',
      lastActiveAt: Date.now(),
      ...this.deps.dots.indicators(id, state(id)),
      ...(this.deps.actionableStop?.(id) ? { actionableStop: true } : {}),
      ...(this.deps.isDraft?.(id) ? { draft: true as const } : {}),
      pinned: this.deps.pinKind?.(id) ?? null,
      engine: this.deps.engineOf?.(id),
      ...this.configField(id),
      ...this.planField(id),
      ...this.persistentField(id),
      ...this.peerField(id),
      ...this.createdByField(id),
      ...this.talkField(id, undefined, true),
    };
  }

  private peerField(id: string): Pick<SessionSummary, 'peer'> {
    const peer = this.deps.peerOf?.(id);
    return peer ? { peer } : {};
  }

  private createdByField(id: string): Pick<SessionSummary, 'createdBy'> {
    const createdBy = this.deps.createdByOf?.(id);
    return createdBy ? { createdBy } : {};
  }

  private talkField(id: string, scan?: Scan, batch = false): Pick<SessionSummary, 'talk'> {
    return scan?.talk || (!(batch && this.deps.talkSessions) && this.deps.hasTalk?.(id)) ? { talk: true } : {};
  }

  private planField(id: string): Pick<SessionSummary, 'plan' | 'planHandoffs' | 'planFrom' | 'origin'> {
    const info = this.deps.planOf?.(id);
    if (!info) return {};
    return {
      ...(info.plan ? { plan: info.plan } : {}),
      ...(info.planHandoffs && info.planHandoffs.length > 0 ? { planHandoffs: info.planHandoffs } : {}),
      ...(info.planFrom ? { planFrom: info.planFrom } : {}),
      ...(info.origin ? { origin: info.origin } : {}),
    };
  }

  private persistentField(id: string): Pick<SessionSummary, 'persistent'> {
    const n = this.deps.persistentOf?.(id) ?? 0;
    return n > 0 ? { persistent: n } : {};
  }

  private hiddenField(id: string): Pick<SessionSummary, 'hidden' | 'skillOpt'> {
    const opt = this.deps.hiddenOf?.(id);
    return opt ? { hidden: true, skillOpt: { ...opt } } : {};
  }


  private summary = (id: string, cwd: string, title: string, lastActiveAt: number, scan: Scan, phase: SessionPhase,
    batch = false, deferAccount = batch): SessionSummary => {
    return {
    id, cwd, title, lastActiveAt,
    ...this.deps.dots.indicators(id, phase),
    ...(this.deps.actionableStop?.(id) ? { actionableStop: true } : {}),
    pinned: this.deps.pinKind?.(id) ?? null,
    ...(!deferAccount && this.accountField(id)),
    engine: this.deps.engineOf?.(id),
    ...this.configField(id, scan),
    ...this.planField(id),
    ...this.persistentField(id),
    ...this.peerField(id),
    ...this.createdByField(id),
    ...this.talkField(id, scan, batch),
    ...this.hiddenField(id),
    };
  };

  async detail(id: string, cwd: string, opts?: { full?: boolean; replyTo?: string; continuations?: string[] }): Promise<SessionDetail> {
    const detail = await this.deps.transcripts.detail(id, cwd, opts);
    const sw = this.deps.accountSwitchingOf?.(id);
    return sw !== undefined ? { ...detail, accountSwitching: sw } : detail;
  }

  async history(id: string, cwd: string, since?: string | null, opts?: HistoryPageOptions) {
    try { return await this.historyVersioned(id, cwd, since, opts); }
    catch (e) {
      // 首轮已启动但尚未写出转录，内容随实时事件到达。
      if (e instanceof HttpError && e.status === 404 && this.deps.hasLiveRunner?.(id)) return { entries: [] };
      throw e;
    }
  }

  async historyVersioned(id: string, cwd: string, since?: string | null, opts?: HistoryPageOptions): Promise<HistoryVersionedResult> {
    const extra = (unchanged: boolean) => {
      const replies = this.deps.repliesOf?.(id) ?? {};
      const translations = this.deps.translationsOf?.(id) ?? {};
      const peerMsgIds = unchanged ? undefined : this.deps.peerMsgIdsOf?.(id);
      return { replies, translations, ...(peerMsgIds?.length ? { peerMsgIds } : {}) };
    };
    const { segmentDirectory, forkOf, forkHead } = this.deps;
    const prefix = segmentDirectory && forkOf ? forkHistoryPrefix(id, segmentDirectory, forkOf, FORK_CHAIN_MAX) : [];
    const owners = prefix.length ? new Map<string, Segment>() : undefined;
    const own = this.sources(id, cwd, undefined, owners);
    if (prefix.length && !own.length) {
      const head = forkHead?.(id);
      if (head) own.push(...this.sources(id, cwd, [head], owners));
    }
    // 拼接仅作用于历史；计费、委派授权和回退仍使用本会话的真实目录。
    const sources = own.length && prefix.length
      ? [...prefix.flatMap(rows => this.sources(rows[0]!.sessionId, cwd, rows, owners)), ...own] : own;
    if (!sources.length) return this.deps.transcripts.historyVersioned(id, cwd, since, opts, extra);
    const page = await numericSegmentHistory(sources, opts ?? {}, since);
    return { ...page, ...extra(!!page.unchanged) };
  }

  private sources(id: string, cwd: string, directory = this.deps.segmentDirectory?.(id) ?? [], owners?: Map<string, Segment>) {
    const { transcripts } = this.deps;
    return segmentSources(directory, cwd, {
      adapter: engine => ADAPTER_DECLARATIONS[engine],
      native: (key, dir) => transcripts.locateSegment('native', key, dir),
      runtime: (key, dir) => transcripts.locateSegment('runtime', key, dir),
      stat: file => fs.promises.stat(file),
      parsedHistory: async (file, segment) => {
        const diagnostics = await segmentDiagnostics(file, segment);
        // 解析器会跳过坏行；不能把无法核验的坏文件当作空段或身份冲突。
        if (diagnostics.badLines) throw new Error('分段历史无法核验');
        if (!diagnostics.identityMatches) return diagnostics;
        return { ...diagnostics, parsed: await transcripts.parsedHistory(file) };
      },
    }, owners);
  }

  /**
   * 会话自身加上它的来源会话（分支链，最多 FORK_CHAIN_MAX 层）。
   * 分支只复制主记录，分支点之前的子代理记录还在来源会话的目录下。
   */
  private forkChain(id: string, history = false) {
    const chain = new Map<string, number | undefined>([[id, undefined]]);
    let until = Infinity;
    for (let i = 0; i < FORK_CHAIN_MAX; i++) {
      const fork = this.deps.forkOf?.(id);
      if (!fork?.src || chain.has(fork.src)) break;
      // 旧分支没有可靠时间时只保留历史查找，不继承未知范围的费用。
      if (!history) {
        if (!fork.until || !Number.isFinite(fork.until) || fork.until <= 0) break;
        until = Math.min(until, fork.until);
      }
      id = fork.src;
      chain.set(id, until);
    }
    return chain;
  }

  async subagent(id: string, toolUseId: string, cwd: string): Promise<Json[]> {
    if (!isSafeId(toolUseId)) throw new HttpError(400, 'toolUseId 不合法');
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    // 分支会话与来源会话同属一个 projects 子目录，直接在 loc.dir 下按 id 取各自的 subagents
    const chain = [...this.forkChain(id, true).keys()];
    // 委派（Antigravity）不是 claude 的子代理，过程由 Cosyee 自己记录
    const own = await this.deps.delegateEntries?.(id, toolUseId);
    if (own) return own;
    return this.deps.transcripts.nativeSubagent(loc, chain, toolUseId);
  }

  /** 收集分支链上所有委派子代理的逐次用量记录（按 toolUseId 去重，当前会话优先） */
  private async collectDelegateUsages(chain: ReadonlyMap<string, number | undefined>): Promise<DelegateUsageRecord[]> {
    if (!this.deps.delegateUsages) return [];
    const out: DelegateUsageRecord[] = [];
    const seenTools = new Set<string>();
    for (const [sid, until] of chain) {
      const recs = await this.deps.delegateUsages(sid, until);
      for (const rec of recs) {
        if (seenTools.has(rec.toolUseId)) continue;
        seenTools.add(rec.toolUseId);
        out.push(until === undefined ? rec : { ...rec, agentId: rec.toolUseId });
      }
    }
    return out;
  }

  /** 沿分支链收集选中翻译的用量点（同 point.id 当前会话优先；翻译的点 id 是后端消息 id，跨会话不重复，去重只是保险） */
  private collectTranslateUsage(chain: ReadonlyMap<string, number | undefined>): CachePoint[] {
    if (!this.deps.translateUsageOf) return [];
    const out: CachePoint[] = [];
    const seen = new Set<string>();
    for (const [sid, until] of chain) {
      for (const p of this.deps.translateUsageOf(sid, until)) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
      }
    }
    return out;
  }

  /** 会话完整 token 用量统计：主会话扫完整 jsonl（跳过 isSidechain），子代理复用原生 + 委派记录 */
  async usage(id: string, cwd: string): Promise<SessionUsage> {
    const sources = this.sources(id, cwd);
    if (sources.length) {
      const { transcripts, segmentUsageData, segmentPrices } = this.deps;
      if (!segmentUsageData || !segmentPrices) throw new Error('分段用量服务不可用');
      const table = segmentPrices();
      const chain = this.forkChain(id);
      const { main, subs } = await segmentUsage(sources, async () => {
        const nativeSubs: CachePoint[] = [];
        const seen = new Set<string>();
        for (const source of sources) {
          if (source.root !== 'native' || !source.id) continue;
          const loc = await source.locate();
          if (loc.status !== 'located' || seen.has(loc.key)) continue;
          if (!(await segmentDiagnostics(loc.file, source.segment)).identityMatches) continue;
          seen.add(loc.key);
          const agents = await transcripts.collectNativeSubagents({ file: loc.file, dir: path.dirname(loc.file) }, new Map([[source.id, undefined]]));
          const lists = await mapLimit(agents, CONCURRENCY, ({ subDir, agentId }) => readJsonlPoints(path.join(subDir, `agent-${agentId}.jsonl`)));
          for (const list of lists) for (const point of list) nativeSubs.push(point);
        }
        return { ...segmentUsageData(id), nativeSubs, delegates: await this.collectDelegateUsages(chain), translations: this.collectTranslateUsage(chain) };
      }, {
        aggregatePoints, prices: () => table, pricePoints: (points, prices) => transcripts.pricePoints(points, prices),
        readJsonlPoints: async (file, options, segment) => ({ ...await segmentDiagnostics(file, segment), points: await readJsonlPoints(file, options) }),
      }, async () => { throw new Error('分段目录为空'); });
      return { main, subs, at: Date.now() };
    }
    const loc = await this.locate(id, cwd);
    if (!loc) throw new HttpError(404, '会话不存在');
    const chain = this.forkChain(id);

    const [main, nativeTargets, delegateRecs] = await Promise.all([
      this.deps.transcripts.mainUsage(loc.file, () => this.deps.engineUsage?.(id)),
      this.deps.transcripts.collectNativeSubagents(loc, chain),
      this.collectDelegateUsages(chain),
    ]);
    const nativePointLists = await mapLimit(nativeTargets, CONCURRENCY, ({ subDir, agentId, until }) =>
      readJsonlPoints(path.join(subDir, `agent-${agentId}.jsonl`), { until }).catch(() => [] as CachePoint[]),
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
    const nativeTargets = await this.deps.transcripts.collectNativeSubagents(loc, chain);
    const nativeCosts = await mapLimit(nativeTargets, CONCURRENCY, async ({ subDir, agentId, until }) => {
      let meta: Json = {};
      try {
        meta = JSON.parse(await fs.promises.readFile(path.join(subDir, `agent-${agentId}.meta.json`), 'utf8')) as Json;
      } catch { /* 没有 meta（老会话）或坏文件 */ }
      return this.deps.transcripts.costOfAgent(path.join(subDir, `agent-${agentId}.jsonl`), agentId, meta, table, until);
    });

    // 2) 委派子代理（~/.cosyee/delegates/<sid>/<toolUseId>.jsonl 里的 cosyee_usage），沿分支链去重
    const delegateRecs = await this.collectDelegateUsages(chain);
    const delegateCosts: SubagentCost[] = delegateRecs.map((rec) => {
      const { cost, uncached, unpriced, models, credits, creditPoints } = this.deps.transcripts.pricePoints(rec.points, table);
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
      const { cost, uncached, unpriced, models, credits, creditPoints } = this.deps.transcripts.pricePoints(translatePoints, table);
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

    return [...nativeCosts.filter((c, i) => nativeTargets[i]!.until === undefined || c.points?.length), ...delegateCosts, ...translateCosts];
  }

}
