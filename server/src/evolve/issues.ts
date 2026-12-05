// 问题清单：只收内置对象上能靠优化解决的问题，按 key 去重计数，攒够阈值后提醒。
// 内存中维护，防抖后原子写到 <数据目录>/evolve/issues.json。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ISSUE_LAYERS,
  WATCH_REOPEN_COUNT,
  type Evidence,
  type EvolveIssue,
  type EvolveSummary,
  type EvolveTarget,
  type EvolveTargetSummary,
  type EvolveTriageInput,
  type IssueAnchor,
  type IssueKind,
  type IssueLayer,
  type IssueSource,
  type IssueStatus,
  LEGACY_POINT,
} from '@cosyee/shared';
import { ISSUES_VERSION, migrateIssues } from './migrate.js';
import { factoryGrowthDir, kindOfPoint, PointRegistry } from './points.js';

export class IssueValidationError extends Error {
  constructor(
    message: string,
    readonly details: string[],
  ) {
    super(message);
    this.name = 'IssueValidationError';
  }
}

export interface IssueStoreOptions {
  /** <数据目录>/evolve/issues.json */
  file: string;
  config: () => { threshold: number; archiveDays: number; windowDays?: number; verifyDays?: number };
  now?: () => number;
  /** 带 trigger = 有对象新达到阈值或出现新的严重问题；不带 = 静默刷新（已节流） */
  onSummary?: (s: EvolveSummary) => void;
  isBuiltinTarget: (t: string) => boolean;
  targetLabel?: (t: EvolveTarget) => string;
  sourceMode?: () => boolean;
  sourceRepo?: () => string | null;
  /** 是否开启自我优化（写入 summary.enabled，关闭时推送不带 trigger） */
  enabled?: () => boolean;
  targetInfo?: (t: EvolveTarget) => Partial<EvolveTargetSummary>;
  /** 校验修复提交确实存在；返回 false 时 resolveWithCommit 拒绝 */
  verifyCommit?: (hash: string) => boolean;
  /** 验证期内复发：把复发记进对应变更（changeId 为空 = bug 模式修复，没有变更记录） */
  onRegression?: (issueId: string, changeId: string | undefined, at: number) => void;
  /** 上报点注册表；缺省只读出厂层 + 内置点 */
  points?: PointRegistry;
  /** 每次上报被接受（含被忽略对象的重复上报）时回调，记上报点命中事件 */
  onHit?: (hit: { point: string; target: string; anchor?: IssueAnchor }) => void;
}

export interface IssueReport {
  target: string;
  /** 上报点 id（必填；kind 由它派生用于显示） */
  point: string;
  /** 按上报点声明取去重键用的字段值（sys.* 不需要，取标题） */
  fields?: Record<string, string>;
  /** 定位点（本部分只透传 sessionId，其余由后续部分填） */
  anchor?: IssueAnchor;
  title: string;
  layer?: IssueLayer;
  severe?: boolean;
  suggestion?: string;
  evidence?: Evidence;
  source?: IssueSource;
}

const LAYERS: ReadonlySet<string> = new Set(ISSUE_LAYERS);
const EVIDENCE_MAX = 5;
const TITLE_MAX = 200;
const SUGGESTION_MAX = 1000;
const NOTE_MAX = 2000;
const DAY_MS = 24 * 60 * 60_000;
const ARCHIVE_EVERY_MS = 60 * 60_000;
const PERSIST_DEBOUNCE_MS = 200;
const SUMMARY_THROTTLE_MS = 1000;
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const HITS_MAX = 200;
const DEFAULT_WINDOW_DAYS = 14;
const DEFAULT_VERIFY_DAYS = 7;
/** 可以被一次改动 / 修复关闭的状态 */
const RESOLVABLE: ReadonlySet<IssueStatus> = new Set<IssueStatus>(['open', 'watching']);

const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? '';

/** 去掉标题里的大小写、目录、数字和空白差异（路径只留文件名）；去完什么都不剩时保留原文，避免不相干的问题并到一起 */
export function normalizeTitle(title: string): string {
  const lower = title.toLowerCase();
  const stripped = lower
    .replace(/(?:\b[a-z]:)?(?:[\w.~@-]*[\\/])+[\w.~@-]*/g, (m) => ` ${basename(m)} `)
    .replace(/\d+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || lower.replace(/\s+/g, ' ').trim();
}

/** evolve skill 本身不能作为优化对象，不依赖调用方的名单 */
const isEvolveSkill = (target: string): boolean => /^skill:.*evolve/i.test(target);

function defaultLayer(target: string, kind: IssueKind): IssueLayer {
  if (kind === 'orphan') return 'code';
  if (target === 'config:delegate') return 'config';
  if (kind === 'invalid_override' && target.startsWith('tool:')) return 'schema';
  return 'text';
}

function trimEvidence(e: Evidence): Evidence {
  const out = structuredClone(e);
  if (out.note && out.note.length > NOTE_MAX) out.note = out.note.slice(0, NOTE_MAX);
  return out;
}

export class IssueStore {
  private readonly issues = new Map<string, EvolveIssue>();
  private readonly now: () => number;
  private archivedAt = -Infinity;
  private dirty = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private cooldown: ReturnType<typeof setTimeout> | null = null;
  private summaryPending = false;
  /** 迁移前备份失败：不覆盖原文件 */
  private persistBlocked = false;
  readonly points: PointRegistry;

  constructor(private readonly opts: IssueStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.points = opts.points ?? new PointRegistry({ factoryDir: factoryGrowthDir() });
    this.load();
    // 构造期间不推送：回调里可能引用还没赋值的实例
    this.archivedAt = this.now();
    if (this.archive()) this.schedulePersist();
  }

  /** 记一次问题；对象不在内置名单内或参数无效时抛错 */
  report(input: IssueReport): EvolveIssue {
    const target = input.target as EvolveTarget;
    if (typeof target !== 'string' || !target || isEvolveSkill(target) || !this.opts.isBuiltinTarget(target)) {
      throw new Error(`不是可优化的内置对象: ${String(input.target)}`);
    }
    const point = input.point;
    if (typeof point !== 'string' || !point) throw new Error('缺少上报点 id');
    if (point === LEGACY_POINT) throw new Error('legacy 是迁移留下的旧通用上报，不能再上报');
    if (!this.points.get(point)) throw new Error(`未登记的上报点: ${point}`);
    const kind = kindOfPoint(point) as IssueKind;
    if (input.layer !== undefined && !LAYERS.has(input.layer)) {
      throw new Error(`未知的问题层级: ${String(input.layer)}`);
    }
    const title = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX) : '';
    if (!title) throw new Error('问题标题不能为空');

    this.archiveIfDue();
    const now = this.now();
    try {
      this.opts.onHit?.({ point, target, ...(input.anchor ? { anchor: input.anchor } : {}) });
    } catch (e) {
      console.warn('[evolve] 记录上报点命中失败:', e instanceof Error ? e.message : e);
    }
    const key = [target, point, ...this.points.dedupeParts(point, input.fields, title).map(normalizeTitle)].join('|');
    const wasDue = this.isDue(target);
    let issue = [...this.issues.values()].find((i) => i.key === key);
    const wasOpenSevere = issue?.status === 'open' && issue.severe;
    const suggestion = input.suggestion?.trim().slice(0, SUGGESTION_MAX);

    let reopenedFromWatch = false;
    if (issue?.status === 'ignored') {
      // 已忽略的只留证据：不计数、不升级为严重，也不推送
      if (input.evidence) issue.evidence = [...issue.evidence, trimEvidence(input.evidence)].slice(-EVIDENCE_MAX);
      this.schedulePersist();
      return structuredClone(issue);
    }
    if (issue) {
      issue.count++;
      issue.hits = [...(issue.hits ?? []), now].slice(-HITS_MAX);
      issue.lastAt = now;
      if (input.anchor && Object.keys(input.anchor).length) issue.anchor = { ...input.anchor };
      issue.severe = issue.severe || !!input.severe;
      if (input.layer) issue.layer = input.layer;
      if (suggestion) issue.suggestion = suggestion;
      // 验证中 / 已解决 / 已归档的又出现了就重开（改动记进 history，验证期内的还记进变更）；观察中的再出现达到阈值或本次为严重问题时重开，否则只累加
      // 验证期已满但定时器还没跑到：按已解决处理，不算进这次变更的复发
      if (issue.status === 'verifying' && (issue.verifyUntil ?? 0) <= now) this.applyStatus(issue, 'resolved');
      if (issue.status === 'verifying') {
        const changeId = issue.changeId;
        this.regress(issue, now);
        try {
          this.opts.onRegression?.(issue.id, changeId, now);
        } catch (e) {
          console.warn('[evolve] 记录复发失败:', e instanceof Error ? e.message : e);
        }
      } else if (issue.status === 'resolved' || issue.status === 'archived') {
        this.regress(issue, now);
      } else if (issue.status === 'watching') {
        if (issue.count - (issue.watchBase ?? issue.count) >= WATCH_REOPEN_COUNT || !!input.severe) {
          this.applyStatus(issue, 'open');
          reopenedFromWatch = true;
        }
      }
    } else {
      issue = {
        id: `iss_${randomBytes(8).toString('hex')}`,
        key,
        target,
        point,
        kind,
        ...(input.anchor && Object.keys(input.anchor).length ? { anchor: { ...input.anchor } } : {}),
        layer: input.layer ?? defaultLayer(target, kind),
        severe: !!input.severe,
        title,
        ...(suggestion ? { suggestion } : {}),
        count: 1,
        hits: [now],
        firstAt: now,
        lastAt: now,
        status: 'open',
        evidence: [],
        ...(input.source ? { source: input.source } : {}),
      };
      this.issues.set(issue.id, issue);
    }
    if (input.evidence) issue.evidence = [...issue.evidence, trimEvidence(input.evidence)].slice(-EVIDENCE_MAX);

    this.schedulePersist();
    const newSevere = issue.status === 'open' && issue.severe && !wasOpenSevere;
    if (newSevere || reopenedFromWatch || (!wasDue && this.isDue(target))) this.emitNow(target);
    else this.emitThrottled();
    return structuredClone(issue);
  }

  /** 按最近出现时间倒序 */
  list(status?: IssueStatus): EvolveIssue[] {
    return [...this.issues.values()]
      .filter((i) => !status || i.status === status)
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((i) => structuredClone(i));
  }

  get(id: string): EvolveIssue | undefined {
    const issue = this.issues.get(id);
    return issue && structuredClone(issue);
  }

  setStatus(id: string, status: IssueStatus, changeId?: string): EvolveIssue | undefined {
    const issue = this.issues.get(id);
    if (!issue) return undefined;
    this.applyStatus(issue, status, changeId);
    this.changed();
    return structuredClone(issue);
  }

  setLayer(id: string, layer: IssueLayer): EvolveIssue | undefined {
    const issue = this.issues.get(id);
    if (!issue) return undefined;
    issue.layer = layer;
    this.changed();
    return structuredClone(issue);
  }

  /** 把一次改动关联的问题转入验证期；不存在或不是 open / watching 的 id 忽略 */
  resolveMany(ids: readonly string[], changeId: string): EvolveIssue[] {
    const done: EvolveIssue[] = [];
    for (const id of ids) {
      const issue = this.issues.get(id);
      if (!issue || !RESOLVABLE.has(issue.status)) continue;
      this.applyStatus(issue, 'verifying', changeId);
      done.push(structuredClone(issue));
    }
    if (done.length) this.changed();
    return done;
  }

  /** bug 模式：把问题转入验证期并记录修复提交哈希；不存在或不是 open / watching 的 id 忽略 */
  resolveWithCommit(ids: readonly string[], commit: string): EvolveIssue[] {
    const hash = typeof commit === 'string' ? commit.trim() : '';
    if (!COMMIT_RE.test(hash)) {
      throw new Error('提交哈希不合法（需要 7-40 位十六进制字符）');
    }
    if (this.opts.verifyCommit && !this.opts.verifyCommit(hash)) {
      throw new Error(`源码仓库里找不到提交 ${hash}`);
    }
    const done: EvolveIssue[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const issue = this.issues.get(id);
      if (!issue || !RESOLVABLE.has(issue.status)) continue;
      this.applyStatus(issue, 'verifying');
      delete issue.changeId;
      issue.fixCommit = hash;
      done.push(structuredClone(issue));
    }
    if (done.length) this.changed();
    return done;
  }

  /** 按条件判定的问题（如记忆收件箱整理完成）：把该对象下 open 的问题直接标为已解决 */
  resolveCondition(target: string): EvolveIssue[] {
    const done: EvolveIssue[] = [];
    for (const issue of this.issues.values()) {
      if (issue.target !== target || issue.status !== 'open') continue;
      this.applyStatus(issue, 'resolved');
      done.push(structuredClone(issue));
    }
    if (done.length) this.changed();
    return done;
  }

  /** 优化收尾：把仍为 open 的问题转代码层（layer=code）或转入观察（status=watching）；先全量校验再修改 */
  triage(input: EvolveTriageInput): EvolveIssue[] {
    const codeIds: string[] = [];
    const codeSet = new Set<string>();
    for (const raw of input.codeIds ?? []) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (id && !codeSet.has(id)) {
        codeSet.add(id);
        codeIds.push(id);
      }
    }
    const watchIds: string[] = [];
    const watchSet = new Set<string>();
    for (const raw of input.watchIds ?? []) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (id && !watchSet.has(id)) {
        watchSet.add(id);
        watchIds.push(id);
      }
    }
    if (!codeIds.length && !watchIds.length) {
      throw new IssueValidationError('codeIds 和 watchIds 至少需要提供一个', ['codeIds 和 watchIds 不能同时为空']);
    }

    const overlap = codeIds.filter((id) => watchSet.has(id));
    const missing: string[] = [];
    const nonOpen: string[] = [];
    const checked = new Set<string>();
    for (const id of [...codeIds, ...watchIds]) {
      if (checked.has(id)) continue;
      checked.add(id);
      const issue = this.issues.get(id);
      if (!issue) missing.push(id);
      else if (issue.status !== 'open') nonOpen.push(`${id} (${issue.status})`);
    }

    const details: string[] = [];
    if (overlap.length) details.push(`codeIds 与 watchIds 不能重叠: ${overlap.join(', ')}`);
    if (missing.length) details.push(`问题不存在: ${missing.join(', ')}`);
    if (nonOpen.length) details.push(`仅允许处理 open 状态的问题: ${nonOpen.join(', ')}`);
    if (details.length) {
      throw new IssueValidationError(`分流校验失败：${details.join('；')}`, details);
    }

    const now = this.now();
    const updated: EvolveIssue[] = [];
    for (const id of codeIds) {
      const issue = this.issues.get(id)!;
      issue.layer = 'code';
      updated.push(structuredClone(issue));
    }
    for (const id of watchIds) {
      const issue = this.issues.get(id)!;
      issue.status = 'watching';
      issue.watchBase = issue.count;
      issue.watchedAt = now;
      updated.push(structuredClone(issue));
    }
    this.changed();
    return updated;
  }

  /** 超过 archiveDays 天没再出现的 open / watching 问题、对象已下线的问题归档，验证期满的转已解决；返回变动条数 */
  archiveStale(): number {
    this.archivedAt = this.now();
    const n = this.archive();
    if (n) this.changed();
    return n;
  }

  summary(): EvolveSummary {
    const { threshold } = this.opts.config();
    const since = this.windowStart();
    const agg = new Map<EvolveTarget, { count: number; severe: boolean }>();
    for (const i of this.issues.values()) {
      if (i.status !== 'open') continue;
      const a = agg.get(i.target) ?? { count: 0, severe: false };
      a.count += windowCount(i, since);
      a.severe = a.severe || (i.severe && i.lastAt >= since);
      agg.set(i.target, a);
    }
    const targets: EvolveTargetSummary[] = [...agg].map(([target, a]) => {
      const info = this.opts.targetInfo?.(target) ?? {};
      return {
        ...info,
        target,
        label: info.label ?? this.opts.targetLabel?.(target) ?? target,
        count: a.count,
        severe: a.severe,
        due: (a.count > 0 && a.count >= threshold) || a.severe,
      };
    });
    targets.sort(
      (a, b) => Number(b.due) - Number(a.due) || Number(b.severe) - Number(a.severe) || b.count - a.count || a.target.localeCompare(b.target),
    );
    const sourceRepo = this.opts.sourceRepo?.() || undefined;
    return {
      enabled: this.opts.enabled?.() ?? true,
      threshold,
      targets,
      due: targets.filter((t) => t.due).map((t) => t.target),
      sourceMode: this.opts.sourceMode?.() ?? false,
      ...(sourceRepo ? { sourceRepo } : {}),
    };
  }

  /** 立即写盘并等写完（服务退出和测试用） */
  flush(): Promise<void> {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    if (!this.dirty || this.persistBlocked) return this.writing;
    this.dirty = false;
    const data = JSON.stringify({ version: ISSUES_VERSION, issues: [...this.issues.values()] });
    this.writing = this.writing.then(async () => {
      const dir = path.dirname(this.opts.file);
      const tmp = `${this.opts.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(tmp, data);
        await fs.promises.rename(tmp, this.opts.file);
      } catch (e) {
        await fs.promises.unlink(tmp).catch(() => {});
        console.warn('[evolve] 写问题清单失败:', e instanceof Error ? e.message : e);
      }
    });
    return this.writing;
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.opts.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[evolve] 读问题清单失败:', e instanceof Error ? e.message : e);
      }
      return;
    }
    try {
      const data = JSON.parse(raw) as { version?: unknown; issues?: unknown };
      if (!Array.isArray(data?.issues)) throw new Error('缺少 issues 数组');
      const loaded: EvolveIssue[] = [];
      for (const i of data.issues as Partial<EvolveIssue>[]) {
        if (!i || typeof i.id !== 'string' || typeof i.key !== 'string' || typeof i.target !== 'string' || typeof i.count !== 'number') continue;
        const issue: EvolveIssue = { ...(i as EvolveIssue), evidence: Array.isArray(i.evidence) ? i.evidence : [] };
        // 老数据没有 hits：只能用最近一次出现补，窗口计数前期会偏低
        if (!Array.isArray(issue.hits)) issue.hits = typeof issue.lastAt === 'number' ? [issue.lastAt] : [];
        loaded.push(issue);
      }
      const version = typeof data.version === 'number' ? data.version : 1;
      if (version < ISSUES_VERSION) {
        // 先把原文件复制成备份再迁移写回；备份失败时只在内存里迁移、本次运行不写盘，原文件保持不动
        const bak = `${this.opts.file}.bak-${this.now()}`;
        try {
          fs.copyFileSync(this.opts.file, bak);
        } catch (e) {
          this.persistBlocked = true;
          console.warn(`[evolve] 备份 ${bak} 失败，本次运行不写回问题清单: ${e instanceof Error ? e.message : e}`);
        }
        const res = migrateIssues(loaded, normalizeTitle);
        for (const l of res.log) console.warn('[evolve] 迁移合并:', l);
        console.warn(`[evolve] issues.json v${version} → v${ISSUES_VERSION}：${loaded.length} 条 → ${res.issues.length} 条（合并 ${res.merged}），备份 ${bak}`);
        for (const i of res.issues) this.issues.set(i.id, i);
        this.schedulePersist();
      } else {
        for (const i of loaded) this.issues.set(i.id, i);
      }
    } catch (e) {
      console.warn('[evolve] 问题清单损坏，另存后从空清单开始:', e instanceof Error ? e.message : e);
      try {
        fs.copyFileSync(this.opts.file, `${this.opts.file}.corrupt-${this.now()}`);
      } catch { /* 备份失败也继续 */ }
    }
  }

  private archiveIfDue(): void {
    if (this.now() - this.archivedAt >= ARCHIVE_EVERY_MS) this.archiveStale();
  }

  private archive(): number {
    const cutoff = this.now() - this.opts.config().archiveDays * DAY_MS;
    const now = this.now();
    let n = 0;
    for (const issue of this.issues.values()) {
      if (issue.status === 'verifying') {
        if ((issue.verifyUntil ?? 0) <= now) {
          this.applyStatus(issue, 'resolved');
          n++;
        }
        continue;
      }
      if (issue.status !== 'open' && issue.status !== 'watching') continue;
      const retired = isEvolveSkill(issue.target) || !this.opts.isBuiltinTarget(issue.target);
      const last = Math.max(issue.lastAt, issue.reopenedAt ?? 0, issue.status === 'watching' ? (issue.watchedAt ?? 0) : 0);
      if (retired || last < cutoff) {
        this.applyStatus(issue, 'archived');
        n++;
      }
    }
    return n;
  }

  private windowStart(): number {
    const days = this.opts.config().windowDays ?? DEFAULT_WINDOW_DAYS;
    return this.now() - days * DAY_MS;
  }

  private isDue(target: EvolveTarget): boolean {
    const since = this.windowStart();
    let count = 0;
    for (const i of this.issues.values()) {
      if (i.target !== target || i.status !== 'open') continue;
      if (i.severe && i.lastAt >= since) return true;
      count += windowCount(i, since);
    }
    return count > 0 && count >= this.opts.config().threshold;
  }

  /** 改动 / 修复后又出现：把关联的改动记进 history 再重开 */
  private regress(issue: EvolveIssue, at: number): void {
    if (issue.changeId || issue.fixCommit) {
      issue.history = [
        ...(issue.history ?? []),
        {
          at,
          ...(issue.changeId ? { changeId: issue.changeId } : {}),
          ...(issue.fixCommit ? { fixCommit: issue.fixCommit } : {}),
          outcome: 'regressed' as const,
        },
      ];
    }
    this.applyStatus(issue, 'open');
  }

  private applyStatus(issue: EvolveIssue, status: IssueStatus, changeId?: string): void {
    // 手动重开后重新计归档期限，不然下一次清理又被归档
    if (status === 'open' && issue.status !== 'open') issue.reopenedAt = this.now();
    if (issue.status === 'watching' && status !== 'watching') {
      delete issue.watchBase;
      delete issue.watchedAt;
    } else if (status === 'watching' && issue.status !== 'watching') {
      issue.watchBase = issue.count;
      issue.watchedAt = this.now();
    }
    if (status === 'verifying') {
      issue.verifyUntil = this.now() + (this.opts.config().verifyDays ?? DEFAULT_VERIFY_DAYS) * DAY_MS;
    } else delete issue.verifyUntil;
    issue.status = status;
    if (changeId) issue.changeId = changeId;
    else if (status === 'open') {
      delete issue.changeId;
      delete issue.fixCommit;
    }
  }

  private changed(): void {
    this.schedulePersist();
    this.emitThrottled();
  }

  private schedulePersist(): void {
    this.dirty = true;
    this.persistTimer ??= setTimeout(() => void this.flush(), PERSIST_DEBOUNCE_MS);
  }

  private emitNow(trigger?: EvolveTarget): void {
    // 这次推送带的就是最新状态，排队中的静默刷新不用再发
    this.summaryPending = false;
    if (!this.opts.onSummary) return;
    const effectiveTrigger = this.opts.enabled?.() === false ? undefined : trigger;
    try {
      this.opts.onSummary({ ...this.summary(), ...(effectiveTrigger ? { trigger: effectiveTrigger } : {}) });
    } catch (e) {
      console.warn('[evolve] 推送问题汇总失败:', e instanceof Error ? e.message : e);
    }
  }

  /** 静默刷新：立即发一次，之后 1 秒内的变化合并成一次 */
  private emitThrottled(): void {
    if (this.cooldown) {
      this.summaryPending = true;
      return;
    }
    // 先占住冷却期：onSummary 里再触发变化时不会递归推送
    this.startCooldown();
    this.emitNow();
  }

  private startCooldown(): void {
    this.cooldown = setTimeout(() => {
      this.cooldown = null;
      if (this.summaryPending) this.emitThrottled();
    }, SUMMARY_THROTTLE_MS);
    this.cooldown.unref?.();
  }
}

/** 窗口期内的出现次数；没有 hits 的老数据按最近一次出现算 */
function windowCount(issue: EvolveIssue, since: number): number {
  const hits = issue.hits?.length ? issue.hits : [issue.lastAt];
  let n = 0;
  for (const t of hits) if (t >= since) n++;
  return n;
}
