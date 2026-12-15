// 浏览器登录态统一只读判定、调度、人工登录辅助与站点规则服务（KeepLoginService）。
// 所有数据经由隐私库 loginStore 读写；绝不读取凭据或 Cookie，常规检查零模型调用。
import type {
  BrowserDisplay,
  KeepLoginCheckRecord,
  KeepLoginConflictDetail,
  KeepLoginGroup,
  KeepLoginInput,
  KeepLoginItem,
  KeepLoginRuleHistoryResponse,
  KeepLoginRuleProposeResponse,
  KeepLoginRuleSample,
  KeepLoginRuleSpec,
  KeepLoginRuleVersion,
  KeepLoginSampleBranch,
  KeepLoginStatus,
  SocialPlatform,
} from '@cosyee/shared';
import { ScheduleError } from '../scheduler/spec.js';
import { scheduler } from '../scheduler/index.js';
import { HttpError } from '../workspaces.js';
import { withBackgroundTab } from './cdpTab.js';
import { isHeadlessHost as defaultIsHeadlessHost } from './chrome.js';
import { hostMatches } from './keepLoginCookies.js';
import { settledPage, type LoadedPage, type PageSnapshot } from './keepLoginPage.js';
import {
  buildDeterministicRuleProposal,
  buildFixedSimulatedSamples,
  buildSanitizedEvidence,
  createRuleVersionId,
  evaluateWithRule,
  evidenceToSampleSnapshot,
  exactHostMatches,
  extractHost,
  getRegisteredHosts,
  normalizeSiteId,
  resolveSiteRule,
  RULE_FORMAT_VERSION,
  sanitizeErrorText,
  sanitizeMarker,
  validateRuleProposal,
  validateRuleSpec,
  type ResolvedSiteRule,
  type SanitizedPageEvidence,
} from './keepLoginRules.js';
import { SOCIAL_SITES } from './sites.js';

export { evaluateWithRule, extractHost, hostMatches };
export type { PageSnapshot };

const KEEP_LOGIN_JOB = 'browser.keepLogin.check';
const jobId = (id: string) => KEEP_LOGIN_JOB + ':' + id;
const DEFAULT_INTERVAL_MS = 24 * 3_600_000;
const STALE_MS = 24 * 3_600_000;
const TAB_TIMEOUT_MS = 45_000;
const TAB_DWELL_MS: [number, number] = [2_000, 4_000];
const RISK_BACKOFF_HOURS = [6, 24, 72] as const;
const MAX_HISTORY = 30;
const STAGGER_MS = 5_000;

export class KeepLoginConflict extends HttpError {
  constructor(readonly code: string, message: string) { super(409, message); }
}

/** 计算风控退避时长（小时）：6h / 24h / 72h 递增 */
export function riskBackoffHours(streak: number): number {
  const idx = Math.max(0, Math.min(streak - 1, RISK_BACKOFF_HOURS.length - 1));
  return RISK_BACKOFF_HOURS[idx]!;
}

/** 数据代理 loginStore.ts 提供的账号行结构 */
export interface LoginRow {
  id: string;
  vaultItemId: string;
  rowId: string;
  siteId: string;
  url: string;
  account: string;
  profile: string;
  logicalId: string;
  revision: string;
  conflict: boolean;
  conflictDetails?: KeepLoginConflictDetail[];
  paused: boolean;
  verifiedId?: string;
  local?: Record<string, unknown>;
  name?: string;
}

/** 数据代理 loginStore.ts 提供的存储接口 */
export interface LoginStoreLike {
  list(): LoginRow[];
  save(input: {
    id?: string;
    url?: string;
    account?: string;
    profile?: string;
    localOnly?: boolean;
    paused?: boolean;
    verifiedId?: string;
    name?: string;
  }): LoginRow;
  writeLocal(id: string, revision: string, local: Record<string, unknown>): void;
  removeProfile(profile: string): void;
  groups(): KeepLoginGroup[];
  saveGroups(groups: KeepLoginGroup[]): KeepLoginGroup[];
  migrate(file: string, profiles: string[], mail?: unknown[]): Promise<unknown>;
  migrationReport?(): Record<string, unknown> | null;
  rules(siteId: string): Record<string, unknown>[];
  appendRule(siteId: string, version: Record<string, unknown>): void;
}

export interface KeepLoginSessionLike {
  isUserControl(): boolean;
  displayState(): BrowserDisplay;
  cdpUrl(): Promise<string>;
  loadedLoginPage?(targetId: string): Promise<LoadedPage | undefined>;
}

/** 社交站点风控冷却接口（仅用于共享风控冷却，不读取 Cookie） */
export interface KeepLoginSocial {
  cooldownUntil(p: SocialPlatform): number | null;
  markBlocked(p: SocialPlatform, reason: string): void;
}

/** 仅向服务端模型路由暴露的非敏感规则建议上下文（零私密原文） */
export interface RuleSuggestContext {
  siteId: string;
  registeredHosts: string[];
  currentRule: KeepLoginRuleSpec;
  expected: KeepLoginStatus;
  marker: string;
  currentStatus: KeepLoginStatus;
  currentReason: string;
  evidenceSummary?: {
    finalHost: string;
    finalPath: string;
    status: number | null;
    complete: boolean;
    signedIn: boolean;
    accountKind: 'matched' | 'mismatch' | 'none';
  };
}

export interface KeepLoginOptions {
  store: LoginStoreLike;
  getSession: (profile: string) => KeepLoginSessionLike;
  listProfiles?: () => string[];
  isVaultLocked?: () => boolean;
  /** 启动时是否等待旧数据迁移完成后再开启自动调度 */
  awaitMigration?: boolean;
  /** 快照恢复 / 离线复核期间返回 true，禁止自动调度和手动检查 */
  isSnapshotRestoring?: () => boolean;
  /** 仅用户显式请求 rulePropose 时调用的结构化规则建议回调（常规检查零模型调用） */
  suggestRule?: (ctx: RuleSuggestContext) => Promise<{ summary?: string; rule: KeepLoginRuleSpec } | null>;
  onLoggedOut?: (item: KeepLoginItem) => void;
  onChanged?: () => void;
  visitTab?: (
    cdpUrl: string,
    url: string,
    opts: { timeoutMs: number; dwellMs: [number, number] },
  ) => Promise<PageSnapshot>;
  now?: () => number;
  random?: () => number;
  platform?: NodeJS.Platform;
  isHeadlessHost?: () => boolean;
  scheduler?: Pick<typeof scheduler, 'upsertKeyed' | 'pause' | 'resume' | 'unregister' | 'reschedule'>;
  social?: KeepLoginSocial;
}

interface LocalLoginState {
  revision: string;
  profile: string;
  ruleVersion: string;
  status?: KeepLoginStatus;
  reason?: string;
  actual?: string;
  candidateUserId?: string;
  evidenceSource?: string;
  attemptAt?: number;
  confirmedAt?: number;
  manual?: boolean;
  cooldownUntil?: number;
  riskStreak?: number;
  notifiedAt?: number;
  lastEvidence?: SanitizedPageEvidence;
  history?: KeepLoginCheckRecord[];
}

interface RuleDraft {
  summary: string;
  expected: KeepLoginStatus;
  marker: string;
  updatedAt: number;
}

interface ScheduleInfo {
  nextAt?: number;
  nextReason?: string;
}

interface ManualLoginWatch {
  profile: string;
  siteId: string;
  startedAt: number;
}

async function defaultVisitTab(
  cdpUrl: string,
  url: string,
  opts: { timeoutMs: number; dwellMs: [number, number] },
): Promise<PageSnapshot> {
  return withBackgroundTab(
    cdpUrl,
    url,
    settledPage,
    { timeoutMs: opts.timeoutMs, dwellMs: opts.dwellMs },
  );
}

function readSanitizedEvidence(raw: unknown): SanitizedPageEvidence | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.finalHost !== 'string' || typeof o.capturedAt !== 'number') return undefined;
  const accountKind = o.accountKind === 'matched' || o.accountKind === 'mismatch' ? o.accountKind : 'none';
  const userIdKind = o.userIdKind === 'matched' || o.userIdKind === 'mismatch' ? o.userIdKind : 'none';
  return {
    finalHost: o.finalHost,
    finalPath: typeof o.finalPath === 'string' ? o.finalPath : '/',
    title: typeof o.title === 'string' ? o.title : '',
    sanitizedText: typeof o.sanitizedText === 'string' ? o.sanitizedText : '',
    status: typeof o.status === 'number' ? o.status : null,
    complete: Boolean(o.complete),
    signedIn: Boolean(o.signedIn),
    accountKind,
    userIdKind,
    capturedAt: o.capturedAt,
  };
}

function readLocalState(raw: Record<string, unknown> | undefined): LocalLoginState | null {
  if (!raw || typeof raw !== 'object') return null;
  const revision = typeof raw.revision === 'string' ? raw.revision : '';
  const profile = typeof raw.profile === 'string' ? raw.profile : '';
  const ruleVersion = typeof raw.ruleVersion === 'string' ? raw.ruleVersion : '';
  const status = raw.status === 'in' || raw.status === 'out' || raw.status === 'unknown'
    || raw.status === 'mismatch' || raw.status === 'error' ? raw.status : undefined;
  const history = Array.isArray(raw.history)
    ? (raw.history as KeepLoginCheckRecord[]).filter(r => r && typeof r.at === 'number' && typeof r.status === 'string').slice(-MAX_HISTORY)
    : undefined;
  const lastEvidence = readSanitizedEvidence(raw.lastEvidence);
  return {
    revision,
    profile,
    ruleVersion,
    ...(status ? { status } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    ...(typeof raw.actual === 'string' ? { actual: raw.actual } : {}),
    ...(typeof raw.candidateUserId === 'string' ? { candidateUserId: raw.candidateUserId } : {}),
    ...(typeof raw.evidenceSource === 'string' ? { evidenceSource: raw.evidenceSource } : {}),
    ...(typeof raw.attemptAt === 'number' ? { attemptAt: raw.attemptAt } : {}),
    ...(typeof raw.confirmedAt === 'number' ? { confirmedAt: raw.confirmedAt } : {}),
    ...(typeof raw.manual === 'boolean' ? { manual: raw.manual } : {}),
    ...(typeof raw.cooldownUntil === 'number' ? { cooldownUntil: raw.cooldownUntil } : {}),
    ...(typeof raw.riskStreak === 'number' ? { riskStreak: raw.riskStreak } : {}),
    ...(typeof raw.notifiedAt === 'number' ? { notifiedAt: raw.notifiedAt } : {}),
    ...(lastEvidence ? { lastEvidence } : {}),
    ...(history?.length ? { history } : {}),
  };
}

function socialPlatformFor(siteId: string, url: string): SocialPlatform | undefined {
  const host = extractHost(url) || siteId;
  return SOCIAL_SITES.find(s => hostMatches(host, s.cookieDomain))?.platform;
}

function expectedToBranch(expected: KeepLoginStatus): KeepLoginSampleBranch {
  if (expected === 'in') return 'match';
  if (expected === 'mismatch') return 'mismatch';
  if (expected === 'out') return 'logged_out';
  return 'missing_evidence';
}

export class KeepLoginService {
  private readonly opts: KeepLoginOptions;
  private started = false;
  private migrationReady: boolean;
  private lockEpoch = 0;
  private reqSeq = 0;
  private readonly latestSeq = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<KeepLoginItem>>();
  private readonly scheduleMap = new Map<string, ScheduleInfo>();
  private readonly registeredIds = new Set<string>();
  private readonly pendingPages = new Map<string, NodeJS.Timeout>();
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  private readonly manualLoginWatch = new Map<string, ManualLoginWatch>();
  private readonly ruleDrafts = new Map<string, RuleDraft>();
  private checkChain: Promise<void> = Promise.resolve();

  private get engine() { return this.opts.scheduler ?? scheduler; }
  private get store() { return this.opts.store; }

  constructor(opts: KeepLoginOptions) {
    this.opts = opts;
    this.migrationReady = !opts.awaitMigration;
  }

  setSocial(social: KeepLoginSocial): void {
    this.opts.social = social;
  }

  /** 标记迁移流程已就绪，允许启动自动调度 */
  markMigrationReady(): void {
    if (this.migrationReady) return;
    this.migrationReady = true;
    this.rebuildSchedules();
    this.emitChanged();
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private random(): number {
    return this.opts.random ? this.opts.random() : Math.random();
  }

  private platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  private isHeadless(): boolean {
    return this.opts.isHeadlessHost ? this.opts.isHeadlessHost() : defaultIsHeadlessHost(this.platform());
  }

  private canRunBackgroundScan(): boolean {
    return this.platform() === 'win32' || this.isHeadless();
  }

  private isLocked(): boolean {
    return this.opts.isVaultLocked?.() ?? false;
  }

  private isSnapshotRestoring(): boolean {
    return this.opts.isSnapshotRestoring?.() ?? false;
  }

  private assertUnlocked(): void {
    if (this.isLocked()) {
      throw new KeepLoginConflict('vault_locked', '隐私库已锁定');
    }
  }

  private localProfiles(): Set<string> | null {
    if (!this.opts.listProfiles) return null;
    return new Set(this.opts.listProfiles());
  }

  private hasLocalProfile(profile: string): boolean {
    if (!profile) return false;
    const set = this.localProfiles();
    return set ? set.has(profile) : true;
  }

  private emitChanged(): void {
    try { this.opts.onChanged?.(); } catch { /* ignore */ }
  }

  private emitLoggedOut(item: KeepLoginItem): void {
    try { this.opts.onLoggedOut?.(item); } catch { /* ignore */ }
  }

  private siteCooldownUntil(row: LoginRow, local: LocalLoginState | null): number | undefined {
    const now = this.now();
    const localCd = local?.cooldownUntil && local.cooldownUntil > now ? local.cooldownUntil : 0;
    const plat = socialPlatformFor(row.siteId, row.url);
    const socialRaw = plat ? this.opts.social?.cooldownUntil(plat) ?? 0 : 0;
    const socialCd = socialRaw > now ? socialRaw : 0;
    const max = Math.max(localCd, socialCd);
    return max > now ? max : undefined;
  }

  private extraHostsFor(row: LoginRow): string[] {
    const h = extractHost(row.url);
    return h ? [h] : [];
  }

  private resolveRule(row: LoginRow): ResolvedSiteRule {
    const siteId = normalizeSiteId(row.siteId, row.url);
    return resolveSiteRule(siteId, this.store.rules(siteId), this.extraHostsFor(row));
  }

  private buildConflictDetails(row: LoginRow, allRows?: LoginRow[]): KeepLoginConflictDetail[] | undefined {
    if (!row.conflict) return undefined;
    if (Array.isArray(row.conflictDetails) && row.conflictDetails.length > 0) {
      return row.conflictDetails.map(d => ({
        account: String(d.account ?? ''),
        profile: String(d.profile ?? ''),
        device: String(d.device ?? ''),
      }));
    }
    const siteId = normalizeSiteId(row.siteId, row.url);
    const rows = allRows ?? this.store.list();
    const related = rows.filter(r =>
      normalizeSiteId(r.siteId, r.url) === siteId
      && (r.conflict || (row.logicalId && r.logicalId === row.logicalId) || (row.profile && r.profile === row.profile)),
    );
    const details = (related.length ? related : [row]).map(r => ({
      account: r.account || r.name || r.id,
      profile: r.profile || '',
      device: '本机',
    }));
    return details;
  }

  private buildItem(row: LoginRow, allRows?: LoginRow[]): KeepLoginItem {
    const now = this.now();
    const rule = this.resolveRule(row);
    const rawLocal = readLocalState(row.local);
    const localValid = rawLocal !== null
      && rawLocal.revision === row.revision
      && rawLocal.profile === row.profile
      && rawLocal.ruleVersion === rule.version;
    const local = localValid ? rawLocal : null;
    const cooldownUntil = this.siteCooldownUntil(row, rawLocal);
    const sched = this.scheduleMap.get(row.id);

    let status: KeepLoginStatus;
    let reason: string;
    let actual: string | undefined;
    let candidateUserId: string | undefined;
    let evidenceSource: string | undefined;
    let confirmedAt: number | undefined;
    let manual: boolean | undefined;
    let attemptAt = local?.attemptAt ?? rawLocal?.attemptAt;

    // 冲突优先于无映射 / 未绑定，确保用户先看到并解决绑定冲突
    if (row.conflict) {
      status = 'unknown';
      reason = '存在绑定冲突，请先解决冲突';
    } else if (!row.logicalId) {
      status = 'out';
      reason = '未绑定浏览器身份';
    } else if (!row.profile || !this.hasLocalProfile(row.profile)) {
      status = 'out';
      reason = '本机缺少对应身份';
    } else if (rule.error) {
      status = 'unknown';
      reason = rule.error;
    } else if (local?.status) {
      actual = local.actual;
      candidateUserId = local.candidateUserId;
      evidenceSource = local.evidenceSource;
      confirmedAt = local.confirmedAt;
      manual = local.manual;
      if (local.status === 'in') {
        if (confirmedAt !== undefined && now - confirmedAt >= STALE_MS) {
          status = 'unknown';
          reason = '上次确认已超过 24 小时';
        } else {
          status = 'in';
          reason = local.reason || (manual ? '已登录 · 手动确认' : '已登录');
        }
      } else {
        status = local.status;
        reason = local.reason || '状态未确认';
      }
    } else {
      status = 'unknown';
      reason = '尚未检查';
      attemptAt = undefined;
    }

    const name = row.name?.trim() || row.account || extractHost(row.url) || row.siteId;
    const conflictDetails = this.buildConflictDetails(row, allRows);

    return {
      id: row.id,
      vaultItemId: row.vaultItemId,
      rowId: row.rowId,
      siteId: normalizeSiteId(row.siteId, row.url),
      url: row.url,
      account: row.account,
      profile: row.profile,
      logicalId: row.logicalId,
      name,
      conflict: row.conflict,
      ...(conflictDetails?.length ? { conflictDetails } : {}),
      paused: row.paused,
      revision: row.revision,
      status,
      reason,
      ...(row.verifiedId ? { verifiedId: row.verifiedId } : {}),
      ...(actual ? { actual } : {}),
      ...(candidateUserId ? { candidateUserId } : {}),
      ...(evidenceSource ? { evidenceSource } : {}),
      ...(attemptAt !== undefined ? { attemptAt } : {}),
      ...(confirmedAt !== undefined ? { confirmedAt } : {}),
      ...(manual !== undefined ? { manual } : {}),
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      ...(sched?.nextAt !== undefined ? { nextAt: sched.nextAt } : {}),
      ...(sched?.nextReason ? { nextReason: sched.nextReason } : {}),
      ruleSource: rule.source,
      ruleVersion: rule.version,
      ...(rule.forked ? { ruleForked: true } : {}),
      ...(local?.history?.length ? { history: local.history } : {}),
    };
  }

  /** 同步列出所有账号行判定结果（零网站访问、零模型调用；锁定时返回空数组） */
  list(profile?: string): KeepLoginItem[] {
    if (this.isLocked()) return [];
    const p = profile?.trim();
    const rows = this.store.list();
    const filtered = p ? rows.filter(r => r.profile === p) : rows;
    return filtered.map(r => this.buildItem(r, rows));
  }

  /** 异步别名（兼容原有 listView 调用方，零网站访问） */
  async listView(profile?: string): Promise<KeepLoginItem[]> {
    return this.list(profile);
  }

  private findRow(id: string): LoginRow | undefined {
    if (this.isLocked()) return undefined;
    return this.store.list().find(r => r.id === id);
  }

  get(id: string): KeepLoginItem {
    this.assertUnlocked();
    if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, '缺少 id');
    const rows = this.store.list();
    const row = rows.find(r => r.id === id.trim());
    if (!row) throw new HttpError(404, '未找到该登录态条目');
    return this.buildItem(row, rows);
  }

  groups(): KeepLoginGroup[] {
    if (this.isLocked()) return [];
    return this.store.groups();
  }

  setGroups(input: unknown): KeepLoginGroup[] {
    this.assertUnlocked();
    if (!Array.isArray(input)) throw new HttpError(400, '分组必须是数组');
    const saved = this.store.saveGroups(input as KeepLoginGroup[]);
    this.emitChanged();
    return saved;
  }

  /** 返回脱敏后的旧数据迁移报告（已解锁会话可读，仅保留必要字段并去除 URL 与路径） */
  migrationReport(): Record<string, unknown> | null {
    this.assertUnlocked();
    const raw = this.store.migrationReport?.() ?? null;
    if (!raw || typeof raw !== 'object') return null;
    const pendingRaw = Array.isArray(raw.pending) ? raw.pending : [];
    const pending = pendingRaw
      .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === 'object')
      .map(p => ({
        ...(typeof p.sourceId === 'string' ? { sourceId: p.sourceId } : {}),
        ...(typeof p.source === 'string' ? { source: p.source } : {}),
        ...(typeof p.siteId === 'string' ? { siteId: p.siteId } : {}),
        ...(typeof p.profile === 'string' ? { profile: p.profile } : {}),
        ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
      }));
    const verifiedRaw = raw.verified && typeof raw.verified === 'object'
      ? (raw.verified as Record<string, unknown>)
      : null;
    return {
      ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
      ...(typeof raw.dryRun === 'boolean' ? { dryRun: raw.dryRun } : {}),
      ...(typeof raw.total === 'number' ? { total: raw.total } : {}),
      ...(typeof raw.merged === 'number' ? { merged: raw.merged } : {}),
      ...(typeof raw.imported === 'number' ? { imported: raw.imported } : {}),
      ...(typeof raw.skipped === 'number' ? { skipped: raw.skipped } : {}),
      pending,
      ...(typeof raw.groups === 'number' ? { groups: raw.groups } : {}),
      ...(verifiedRaw ? {
        verified: {
          ...(typeof verifiedRaw.ok === 'boolean' ? { ok: verifiedRaw.ok } : {}),
          ...(typeof verifiedRaw.accountCount === 'number' ? { accountCount: verifiedRaw.accountCount } : {}),
          ...(typeof verifiedRaw.groupCount === 'number' ? { groupCount: verifiedRaw.groupCount } : {}),
          ...(typeof verifiedRaw.pendingCount === 'number' ? { pendingCount: verifiedRaw.pendingCount } : {}),
          ...(typeof verifiedRaw.conflictCount === 'number' ? { conflictCount: verifiedRaw.conflictCount } : {}),
        },
      } : {}),
    };
  }

  /** 新增或部分更新账号行（换绑/改账号会生成新修订并自动作废旧结论） */
  upsert(input: KeepLoginInput): KeepLoginItem {
    this.assertUnlocked();
    if (!input || typeof input !== 'object') throw new HttpError(400, '请求体不合法');
    const prev = input.id ? this.findRow(input.id) : undefined;
    const saved = this.store.save(input);
    const item = this.buildItem(saved);
    const bindingChanged = !prev || prev.revision !== saved.revision || prev.profile !== saved.profile;
    if (bindingChanged) {
      this.latestSeq.set(saved.id, ++this.reqSeq);
      this.manualLoginWatch.delete(saved.id);
    }
    this.syncRowSchedule(saved, item, bindingChanged ? this.now() : undefined);
    this.emitChanged();
    return item;
  }

  /** 删除本机浏览器身份：仅清除本机映射，保留共享绑定 */
  removeProfile(profileId: string): void {
    if (!profileId || profileId === 'default') return;
    if (!this.isLocked()) {
      this.store.removeProfile(profileId);
    }
    for (const [id, watch] of this.manualLoginWatch) {
      if (watch.profile === profileId) this.manualLoginWatch.delete(id);
    }
    for (const [key, timer] of this.pendingPages) {
      if (key.startsWith(profileId + ':')) {
        clearTimeout(timer);
        this.pendingPages.delete(key);
      }
    }
    this.rebuildSchedules();
    this.emitChanged();
  }

  /** 隐私库锁定时清空上下文、取消待运行任务并递增 epoch 拒绝迟到写入 */
  onVaultLocked(): void {
    this.lockEpoch++;
    this.clearPendingTimers();
    this.manualLoginWatch.clear();
    this.ruleDrafts.clear();
    this.scheduleMap.clear();
    this.unregisterAllJobs();
    this.emitChanged();
  }

  /** 隐私库解锁后重新加载配置、核对版本并重建调度 */
  onVaultUnlocked(): void {
    this.lockEpoch++;
    this.rebuildSchedules();
    this.emitChanged();
  }

  /** 外部同步或恢复快照后通知重建调度 */
  onStoreChanged(): void {
    if (this.isLocked()) return;
    this.rebuildSchedules();
    this.emitChanged();
  }

  /** 触发旧 keep-login.json 迁移（由数据代理事务执行） */
  async migrateFromLegacy(file: string, mail?: unknown[]): Promise<unknown> {
    this.assertUnlocked();
    const profiles = this.opts.listProfiles ? this.opts.listProfiles() : ['default'];
    const result = await this.store.migrate(file, profiles, mail);
    this.migrationReady = true;
    this.rebuildSchedules();
    this.emitChanged();
    return result;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.rebuildSchedules();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.lockEpoch++;
    this.clearPendingTimers();
    this.manualLoginWatch.clear();
    this.unregisterAllJobs();
  }

  private clearPendingTimers(): void {
    for (const timer of this.pendingPages.values()) clearTimeout(timer);
    this.pendingPages.clear();
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
  }

  private syncExpiryTimer(rowId: string, item: KeepLoginItem): void {
    const prev = this.expiryTimers.get(rowId);
    if (prev) {
      clearTimeout(prev);
      this.expiryTimers.delete(rowId);
    }
    if (!this.started || this.isLocked()) return;
    if (item.status !== 'in' || item.confirmedAt === undefined) return;
    const remaining = item.confirmedAt + STALE_MS - this.now();
    if (remaining <= 0) return;
    const delay = Math.min(remaining + 10, 2_147_483_647);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(rowId);
      if (!this.started || this.isLocked()) return;
      this.emitChanged();
    }, delay);
    timer.unref?.();
    this.expiryTimers.set(rowId, timer);
  }

  private unregisterAllJobs(): void {
    for (const id of this.registeredIds) {
      this.engine.unregister(jobId(id));
    }
    this.registeredIds.clear();
  }

  private canAutoSchedule(row: LoginRow, item: KeepLoginItem): boolean {
    if (!this.migrationReady || this.isSnapshotRestoring()) return false;
    if (row.conflict) return false;
    if (!row.logicalId || !row.profile || !this.hasLocalProfile(row.profile)) return false;
    if (row.paused) return false;
    if (item.status === 'out') return false;
    const rule = this.resolveRule(row);
    if (rule.error) return false;
    return true;
  }

  private computeNextSchedule(row: LoginRow, item: KeepLoginItem, immediateAt?: number): ScheduleInfo {
    const now = this.now();
    if (!this.migrationReady) return { nextReason: '等待旧数据迁移完成' };
    if (this.isSnapshotRestoring()) return { nextReason: '快照恢复复核期间暂停检查' };
    if (row.conflict) return { nextReason: '等待解决绑定冲突' };
    if (!row.logicalId) return { nextReason: '未绑定身份' };
    if (!row.profile || !this.hasLocalProfile(row.profile)) return { nextReason: '本机缺少对应身份' };
    if (row.paused) return { nextReason: '已暂停自动检查' };
    if (item.status === 'out') return { nextReason: '等待用户手动登录' };
    const rule = this.resolveRule(row);
    if (rule.error) return { nextReason: '等待修复站点规则' };

    if (item.cooldownUntil && item.cooldownUntil > now) {
      return { nextAt: item.cooldownUntil, nextReason: '冷却结束后检查' };
    }
    if (immediateAt !== undefined) {
      return { nextAt: Math.max(now, immediateAt), nextReason: '待复查' };
    }
    const base = item.confirmedAt ?? item.attemptAt;
    if (base === undefined) {
      const jitter = Math.round((1 + this.random() * 4) * 60_000);
      return { nextAt: now + jitter, nextReason: '首次例行检查' };
    }
    const jitter = Math.round(this.random() * 2 * 3_600_000);
    return { nextAt: Math.max(now + 60_000, base + DEFAULT_INTERVAL_MS + jitter), nextReason: '例行检查' };
  }

  private syncRowSchedule(row: LoginRow, item: KeepLoginItem, immediateAt?: number): void {
    const info = this.computeNextSchedule(row, item, immediateAt);
    this.scheduleMap.set(row.id, info);
    this.syncExpiryTimer(row.id, item);
    if (!this.started || this.isLocked()) return;

    if (!this.canAutoSchedule(row, item) || info.nextAt === undefined) {
      if (this.registeredIds.has(row.id)) {
        this.engine.unregister(jobId(row.id));
        this.registeredIds.delete(row.id);
      }
      return;
    }

    const sched = { kind: 'nextAt' as const, nextAt: () => this.scheduleMap.get(row.id)?.nextAt ?? null };
    const jid = this.engine.upsertKeyed({
      id: KEEP_LOGIN_JOB,
      owner: 'browser.keepLogin',
      title: '登录态检查：' + (row.account ? `${item.siteId} · ${row.account}` : item.name),
      group: 'browser',
      lane: 'network',
      cost: 'medium',
      overlap: 'skip',
      timeoutMs: 90_000,
      schedule: sched,
      initialAt: info.nextAt,
      onPauseChange: paused => {
        if (this.isLocked()) return;
        this.store.save({ id: row.id, paused });
        this.rebuildSchedules();
        this.emitChanged();
      },
      beforeManualRun: () => {
        try {
          const fresh = this.findRow(row.id);
          if (!fresh) throw new HttpError(404, '未找到条目');
          this.assertCheckable(fresh);
        } catch (e) {
          if (e instanceof KeepLoginConflict) throw new ScheduleError(e.status, e.code, e.message);
          throw e;
        }
      },
      run: async ctx => {
        if (ctx.signal.aborted || !this.started || this.isLocked() || this.isSnapshotRestoring()) {
          ctx.skip('服务未运行、隐私库已锁定或处于快照恢复复核期');
          return;
        }
        const fresh = this.findRow(row.id);
        if (!fresh) {
          ctx.skip('条目已删除');
          return;
        }
        const current = this.buildItem(fresh);
        if (!ctx.manual) {
          if (!this.canAutoSchedule(fresh, current)) {
            ctx.skip(this.scheduleMap.get(row.id)?.nextReason ?? '当前不执行自动检查');
            ctx.setNextAt(null);
            return;
          }
          if (current.cooldownUntil && current.cooldownUntil > this.now()) {
            this.scheduleMap.set(row.id, { nextAt: current.cooldownUntil, nextReason: '冷却结束后检查' });
            ctx.skip('站点冷却中');
            ctx.setNextAt(current.cooldownUntil);
            return;
          }
          if (!this.canRunBackgroundScan()) {
            const later = this.now() + 1_800_000;
            this.scheduleMap.set(row.id, { nextAt: later, nextReason: '当前主机不支持后台访问' });
            ctx.skip('当前主机不支持后台访问');
            ctx.setNextAt(later);
            return;
          }
          const session = this.opts.getSession(fresh.profile);
          if (session.isUserControl() || session.displayState() === 'front') {
            const later = this.now() + 60_000;
            this.scheduleMap.set(row.id, { nextAt: later, nextReason: '用户正在操作浏览器' });
            ctx.skip('用户正在操作');
            ctx.setNextAt(later);
            return;
          }
        }
        await this.checkNow(row.id);
        ctx.setNextAt(this.scheduleMap.get(row.id)?.nextAt ?? null);
      },
    }, row.id);
    this.registeredIds.add(row.id);
    if (row.paused) this.engine.pause(jid);
    else this.engine.resume(jid);
    this.engine.reschedule(jid, sched);
  }

  private rebuildSchedules(): void {
    if (this.isLocked()) {
      this.scheduleMap.clear();
      this.clearPendingTimers();
      this.unregisterAllJobs();
      return;
    }
    const rows = this.store.list();
    const keepIds = new Set(rows.map(r => r.id));
    for (const id of [...this.registeredIds]) {
      if (!keepIds.has(id)) {
        this.engine.unregister(jobId(id));
        this.registeredIds.delete(id);
        this.scheduleMap.delete(id);
      }
    }
    for (const [id, timer] of this.expiryTimers) {
      if (!keepIds.has(id)) {
        clearTimeout(timer);
        this.expiryTimers.delete(id);
      }
    }
    for (const row of rows) {
      const item = this.buildItem(row, rows);
      const prev = this.scheduleMap.get(row.id);
      this.syncRowSchedule(row, item, prev?.nextAt);
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.checkChain.then(fn, fn);
    this.checkChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private assertCheckable(row: LoginRow): KeepLoginSessionLike {
    this.assertUnlocked();
    if (this.isSnapshotRestoring()) {
      throw new KeepLoginConflict('snapshot_restoring', '快照恢复复核期间暂停登录态检查');
    }
    if (row.conflict) throw new KeepLoginConflict('binding_conflict', '存在绑定冲突，请先解决冲突');
    if (!row.logicalId) throw new KeepLoginConflict('unbound', '尚未绑定浏览器身份');
    if (!row.profile || !this.hasLocalProfile(row.profile)) {
      throw new KeepLoginConflict('missing_profile', '本机缺少对应浏览器身份');
    }
    const rule = this.resolveRule(row);
    if (rule.error) throw new KeepLoginConflict('rule_error', rule.error);
    const local = readLocalState(row.local);
    const cooldown = this.siteCooldownUntil(row, local);
    if (cooldown) throw new KeepLoginConflict('cooldown', '站点冷却至 ' + new Date(cooldown).toISOString());
    const session = this.opts.getSession(row.profile);
    if (session.isUserControl() || session.displayState() === 'front') {
      throw new KeepLoginConflict('browser_busy', '用户正在操作内置浏览器');
    }
    return session;
  }

  /** 立即执行只读检查（同账号重复请求自动合并，跨身份串行排队，发起前复核目标是否变更） */
  checkNow(id: string): Promise<KeepLoginItem> {
    let initialRow: LoginRow;
    let initialRule: ResolvedSiteRule;
    let trimmed: string;
    try {
      this.assertUnlocked();
      trimmed = typeof id === 'string' ? id.trim() : '';
      if (!trimmed) throw new HttpError(400, '缺少 id');
      const existing = this.inFlight.get(trimmed);
      if (existing) return existing;

      const found = this.findRow(trimmed);
      if (!found) throw new HttpError(404, '未找到该登录态条目');
      this.assertCheckable(found);
      initialRow = found;
      initialRule = this.resolveRule(found);
    } catch (e) {
      return Promise.reject(e);
    }

    const reqSeq = ++this.reqSeq;
    this.latestSeq.set(trimmed, reqSeq);
    const lockEpoch = this.lockEpoch;
    const expectedRevision = initialRow.revision;
    const expectedProfile = initialRow.profile;
    const expectedRuleVersion = initialRule.version;

    const promise = this.enqueue(async () => {
      // 旧检查发起前复核：排队期间若锁库、恢复快照、换绑、改规则或有更新请求，直接中止不访问网站
      if (this.lockEpoch !== lockEpoch || this.isLocked()) {
        throw new KeepLoginConflict('vault_locked', '隐私库已锁定');
      }
      if (this.isSnapshotRestoring()) {
        throw new KeepLoginConflict('snapshot_restoring', '快照恢复复核期间暂停登录态检查');
      }
      if (this.latestSeq.get(trimmed) !== reqSeq) {
        throw new KeepLoginConflict('stale_check', '账号绑定或规则已变更，已取消旧检查');
      }
      const row = this.findRow(trimmed);
      if (!row) throw new HttpError(404, '条目已不存在');
      if (row.revision !== expectedRevision || row.profile !== expectedProfile) {
        throw new KeepLoginConflict('stale_check', '账号绑定已变更，已取消旧检查');
      }
      const rule = this.resolveRule(row);
      if (rule.version !== expectedRuleVersion || rule.error) {
        throw new KeepLoginConflict('stale_check', '站点规则已变更，已取消旧检查');
      }
      const session = this.assertCheckable(row);
      await this.runSingleCheck(row, rule, session, reqSeq, lockEpoch);
      const after = this.findRow(trimmed);
      return after ? this.buildItem(after) : this.buildItem(row);
    }).finally(() => {
      if (this.inFlight.get(trimmed) === promise) {
        this.inFlight.delete(trimmed);
      }
    });

    this.inFlight.set(trimmed, promise);
    return promise;
  }

  private async runSingleCheck(
    row: LoginRow,
    rule: ResolvedSiteRule,
    session: KeepLoginSessionLike,
    reqSeq: number,
    lockEpoch: number,
  ): Promise<void> {
    const visit = this.opts.visitTab ?? defaultVisitTab;
    const checkedAt = this.now();
    const expectedRevision = row.revision;
    const expectedProfile = row.profile;
    const expectedRuleVersion = rule.version;

    let snap: PageSnapshot | null = null;
    let visitError: string | null = null;
    try {
      const cdp = await session.cdpUrl();
      snap = await visit(cdp, row.url, { timeoutMs: TAB_TIMEOUT_MS, dwellMs: TAB_DWELL_MS });
    } catch (e) {
      visitError = sanitizeErrorText(e);
    }

    // 写入前严格校验：锁定状态、快照恢复态、账号修订、本机身份实例、规则版本、请求序号全部必须仍匹配
    if (this.lockEpoch !== lockEpoch || this.isLocked() || this.isSnapshotRestoring()) return;
    if (this.latestSeq.get(row.id) !== reqSeq) return;
    const fresh = this.findRow(row.id);
    if (!fresh || fresh.revision !== expectedRevision || fresh.profile !== expectedProfile) return;
    if (!this.hasLocalProfile(fresh.profile)) return;
    const freshRule = this.resolveRule(fresh);
    if (freshRule.version !== expectedRuleVersion || freshRule.error) return;

    const prevRaw = readLocalState(fresh.local);
    const prevValid = prevRaw !== null
      && prevRaw.revision === expectedRevision
      && prevRaw.profile === expectedProfile
      && prevRaw.ruleVersion === expectedRuleVersion;
    const prev = prevValid ? prevRaw : null;
    const history = [...(prev?.history ?? [])];

    let nextLocal: LocalLoginState;
    let notify = false;

    if (visitError !== null || snap === null) {
      const reason = visitError || '访问站点失败';
      history.push({ at: checkedAt, status: 'error', reason, ruleSource: rule.source, ruleVersion: rule.version });
      nextLocal = {
        revision: expectedRevision,
        profile: expectedProfile,
        ruleVersion: expectedRuleVersion,
        status: 'error',
        reason,
        evidenceSource: 'network_error',
        attemptAt: checkedAt,
        ...(prev?.confirmedAt !== undefined ? { confirmedAt: prev.confirmedAt } : {}),
        ...(prev?.manual !== undefined ? { manual: prev.manual } : {}),
        ...(prev?.actual ? { actual: prev.actual } : {}),
        ...(prev?.notifiedAt !== undefined ? { notifiedAt: prev.notifiedAt } : {}),
        ...(prev?.lastEvidence ? { lastEvidence: prev.lastEvidence } : {}),
        history: history.slice(-MAX_HISTORY),
      };
    } else {
      const sanitizedEvidence = buildSanitizedEvidence(snap, fresh.account, fresh.verifiedId, checkedAt);
      const evaluation = evaluateWithRule(snap, fresh.account, fresh.verifiedId, rule.spec);

      history.push({
        at: checkedAt,
        status: evaluation.status,
        reason: evaluation.reason,
        ...(evaluation.actual ? { actual: evaluation.actual } : {}),
        ruleSource: rule.source,
        ruleVersion: rule.version,
      });

      if (evaluation.status === 'in') {
        this.manualLoginWatch.delete(fresh.id);
        nextLocal = {
          revision: expectedRevision,
          profile: expectedProfile,
          ruleVersion: expectedRuleVersion,
          status: 'in',
          reason: evaluation.reason,
          ...(evaluation.actual ? { actual: evaluation.actual } : {}),
          evidenceSource: evaluation.evidenceSource,
          attemptAt: checkedAt,
          confirmedAt: checkedAt,
          manual: false,
          lastEvidence: sanitizedEvidence,
          history: history.slice(-MAX_HISTORY),
        };
      } else if (evaluation.status === 'out' || evaluation.status === 'mismatch') {
        notify = prev?.status !== evaluation.status || prev?.notifiedAt === undefined;
        nextLocal = {
          revision: expectedRevision,
          profile: expectedProfile,
          ruleVersion: expectedRuleVersion,
          status: evaluation.status,
          reason: evaluation.reason,
          ...(evaluation.actual ? { actual: evaluation.actual } : {}),
          evidenceSource: evaluation.evidenceSource,
          attemptAt: checkedAt,
          notifiedAt: notify ? checkedAt : prev?.notifiedAt,
          lastEvidence: sanitizedEvidence,
          history: history.slice(-MAX_HISTORY),
        };
      } else if (evaluation.status === 'error' && evaluation.risk) {
        const streak = (prev?.riskStreak ?? 0) + 1;
        const cooldownUntil = checkedAt + riskBackoffHours(streak) * 3_600_000;
        const plat = socialPlatformFor(fresh.siteId, fresh.url);
        if (plat) {
          try { this.opts.social?.markBlocked(plat, evaluation.reason); } catch { /* ignore */ }
        }
        nextLocal = {
          revision: expectedRevision,
          profile: expectedProfile,
          ruleVersion: expectedRuleVersion,
          status: 'error',
          reason: evaluation.reason,
          evidenceSource: evaluation.evidenceSource,
          attemptAt: checkedAt,
          ...(prev?.confirmedAt !== undefined ? { confirmedAt: prev.confirmedAt } : {}),
          ...(prev?.manual !== undefined ? { manual: prev.manual } : {}),
          ...(prev?.actual ? { actual: prev.actual } : {}),
          riskStreak: streak,
          cooldownUntil,
          lastEvidence: sanitizedEvidence,
          history: history.slice(-MAX_HISTORY),
        };
      } else {
        nextLocal = {
          revision: expectedRevision,
          profile: expectedProfile,
          ruleVersion: expectedRuleVersion,
          status: evaluation.status,
          reason: evaluation.reason,
          ...(evaluation.actual ? { actual: evaluation.actual } : {}),
          ...(evaluation.candidateUserId ? { candidateUserId: evaluation.candidateUserId } : {}),
          evidenceSource: evaluation.evidenceSource,
          attemptAt: checkedAt,
          ...(prev?.confirmedAt !== undefined ? { confirmedAt: prev.confirmedAt } : {}),
          ...(prev?.manual !== undefined ? { manual: prev.manual } : {}),
          ...(prev?.notifiedAt !== undefined ? { notifiedAt: prev.notifiedAt } : {}),
          lastEvidence: sanitizedEvidence,
          history: history.slice(-MAX_HISTORY),
        };
      }
    }

    this.store.writeLocal(fresh.id, expectedRevision, nextLocal as unknown as Record<string, unknown>);
    const updatedRow = this.findRow(fresh.id) ?? { ...fresh, local: nextLocal as unknown as Record<string, unknown> };
    const updatedItem = this.buildItem(updatedRow);
    this.syncRowSchedule(updatedRow, updatedItem);
    this.emitChanged();
    if (notify) this.emitLoggedOut(updatedItem);
  }

  /** 统一动作入口：open / confirm / verifyId / map / ruleHistory / rulePropose / ruleRollback */
  async action(id: string, actionName: string, input?: unknown): Promise<any> {
    this.assertUnlocked();
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed) throw new HttpError(400, '缺少 id');
    const row = this.findRow(trimmed);
    if (!row) throw new HttpError(404, '未找到该登录态条目');
    if (input && typeof input === 'object' && 'revision' in input && (input as { revision?: unknown }).revision !== undefined) {
      const rev = (input as { revision?: unknown }).revision;
      if (typeof rev !== 'string' || rev.trim() !== row.revision) {
        throw new KeepLoginConflict('stale_revision', '账号状态已更新，请刷新后重试');
      }
    }

    switch (actionName) {
      case 'open':
        return this.actionOpen(row);
      case 'confirm':
        return this.actionConfirm(row);
      case 'verifyId':
        return this.actionVerifyId(row, input);
      case 'map':
        return this.actionMap(row, input);
      case 'ruleHistory':
        return this.actionRuleHistory(row);
      case 'rulePropose':
        return this.actionRulePropose(row, input);
      case 'ruleRollback':
        return this.actionRuleRollback(row, input);
      default:
        throw new HttpError(400, `不支持的操作：${actionName}`);
    }
  }

  /** 手动去登录：仅校验绑定并返回 { url, profile }，由 UI 打开浏览器，绝不填表或提交 */
  private actionOpen(row: LoginRow): { url: string; profile: string } {
    if (row.conflict) throw new KeepLoginConflict('binding_conflict', '请先解决绑定冲突');
    if (!row.logicalId) throw new KeepLoginConflict('unbound', '请先绑定浏览器身份');
    if (!row.profile || !this.hasLocalProfile(row.profile)) {
      throw new KeepLoginConflict('missing_profile', '本机缺少对应浏览器身份，请先选择本机身份');
    }
    this.manualLoginWatch.set(row.id, {
      profile: row.profile,
      siteId: normalizeSiteId(row.siteId, row.url),
      startedAt: this.now(),
    });
    return { url: row.url, profile: row.profile };
  }

  /** 本机手动确认：仅在未确认/失败且无冲突、未明确退出、非账号不符时允许 */
  private actionConfirm(row: LoginRow): KeepLoginItem {
    if (row.conflict) throw new KeepLoginConflict('binding_conflict', '存在绑定冲突，不能手动确认');
    if (!row.logicalId) throw new KeepLoginConflict('unbound', '未绑定浏览器身份，不能手动确认');
    if (!row.profile || !this.hasLocalProfile(row.profile)) {
      throw new KeepLoginConflict('missing_profile', '本机缺少对应身份，不能手动确认');
    }
    const current = this.buildItem(row);
    if (current.status === 'out') {
      throw new KeepLoginConflict('cannot_override_out', '当前已明确退出，请先完成手动登录并重新检查');
    }
    if (current.status === 'mismatch') {
      throw new KeepLoginConflict('cannot_override_mismatch', '当前账号不符，不能手动确认覆盖');
    }
    const now = this.now();
    const rule = this.resolveRule(row);
    const prevRaw = readLocalState(row.local);
    const prevValid = prevRaw !== null
      && prevRaw.revision === row.revision
      && prevRaw.profile === row.profile
      && prevRaw.ruleVersion === rule.version;
    const prev = prevValid ? prevRaw : null;
    const history = [...(prev?.history ?? []), {
      at: now,
      status: 'in' as const,
      reason: '已登录 · 手动确认',
      ruleSource: rule.source,
      ruleVersion: rule.version,
      manual: true,
    }].slice(-MAX_HISTORY);

    const nextLocal: LocalLoginState = {
      revision: row.revision,
      profile: row.profile,
      ruleVersion: rule.version,
      status: 'in',
      reason: '已登录 · 手动确认',
      evidenceSource: 'manual_confirm',
      attemptAt: now,
      confirmedAt: now,
      manual: true,
      ...(prev?.lastEvidence ? { lastEvidence: prev.lastEvidence } : {}),
      history,
    };
    this.store.writeLocal(row.id, row.revision, nextLocal as unknown as Record<string, unknown>);
    const updated = this.findRow(row.id) ?? { ...row, local: nextLocal as unknown as Record<string, unknown> };
    const item = this.buildItem(updated);
    this.syncRowSchedule(updated, item);
    this.emitChanged();
    return item;
  }

  /** 用户确认站点用户 ID 归属（强校验：必须与服务端最近一次识别到的 candidateUserId 完全一致） */
  private actionVerifyId(row: LoginRow, input: unknown): KeepLoginItem {
    if (row.conflict) throw new KeepLoginConflict('binding_conflict', '存在绑定冲突，不能确认用户标识');
    if (!row.logicalId || !row.profile || !this.hasLocalProfile(row.profile)) {
      throw new KeepLoginConflict('missing_profile', '缺少有效本机身份映射，不能确认用户标识');
    }
    const body = (input && typeof input === 'object' ? input : {}) as { verifiedId?: unknown };
    const verifiedId = typeof body.verifiedId === 'string' ? body.verifiedId.trim() : '';
    if (!verifiedId) throw new HttpError(400, '缺少 verifiedId');

    const rule = this.resolveRule(row);
    const rawLocal = readLocalState(row.local);
    const localValid = rawLocal !== null
      && rawLocal.revision === row.revision
      && rawLocal.profile === row.profile
      && rawLocal.ruleVersion === rule.version;
    const candidate = localValid ? rawLocal.candidateUserId : undefined;
    if (!candidate || candidate !== verifiedId) {
      throw new KeepLoginConflict('invalid_candidate_id', '仅允许确认当前页面识别到的候选用户标识');
    }

    const saved = this.store.save({ id: row.id, verifiedId });
    this.latestSeq.set(saved.id, ++this.reqSeq);
    const item = this.buildItem(saved);
    this.syncRowSchedule(saved, item, this.now());
    this.emitChanged();
    return item;
  }

  /** 将共享逻辑身份映射到本机已有浏览器身份（不改变其他设备的绑定） */
  private actionMap(row: LoginRow, input: unknown): KeepLoginItem {
    const body = (input && typeof input === 'object' ? input : {}) as { profile?: unknown };
    const profile = typeof body.profile === 'string' ? body.profile.trim() : '';
    if (!profile) throw new HttpError(400, '缺少 profile');
    if (!this.hasLocalProfile(profile)) throw new HttpError(400, `本机不存在浏览器身份：${profile}`);
    const saved = this.store.save({ id: row.id, profile, localOnly: true });
    this.latestSeq.set(saved.id, ++this.reqSeq);
    const item = this.buildItem(saved);
    this.syncRowSchedule(saved, item, this.now());
    this.emitChanged();
    return item;
  }

  /** 规则历史与非敏感上下文（未绑定或冷却中也可查看，绝不含账号原文、凭据或整页内容） */
  private actionRuleHistory(row: LoginRow): KeepLoginRuleHistoryResponse {
    const siteId = normalizeSiteId(row.siteId, row.url);
    const rule = this.resolveRule(row);
    const item = this.buildItem(row);
    const draft = this.ruleDrafts.get(siteId);
    return {
      siteId,
      fallbackSource: rule.fallbackSource,
      ...(draft ? { draft: { summary: draft.summary } } : {}),
      active: {
        source: rule.source,
        version: rule.version,
        spec: rule.spec,
        forked: rule.forked,
        ...(rule.error ? { error: rule.error } : {}),
      },
      heads: rule.heads,
      versions: rule.versions,
      context: {
        siteId,
        profile: row.profile,
        status: item.status,
        reason: item.reason,
        notice: '保存后适用于此网站的全部账号',
      },
    };
  }

  /**
   * 提议并回归验证新规则版本：
   * - 接收 { expected: KeepLoginStatus, marker: string, parent: string }（绝不信任客户端自造 rule/samples）
   * - 仅在用户主动请求时可调用服务端模型路由生成结构化建议，无路由时回退确定性安全建议
   * - 仅使用服务端脱敏当前证据 + 固定四分支安全模拟样例进行回归，不可越过锁定、冷却、未绑定、冲突
   * - 失败时安全持久化草稿，支持继续优化
   */
  private async actionRulePropose(row: LoginRow, input: unknown): Promise<KeepLoginRuleProposeResponse> {
    const body = (input && typeof input === 'object' ? input : {}) as {
      expected?: unknown;
      marker?: unknown;
      parent?: unknown;
    };

    const expected = body.expected;
    if (expected !== 'in' && expected !== 'out' && expected !== 'unknown' && expected !== 'mismatch') {
      throw new HttpError(400, 'expected 必须为 in / out / unknown / mismatch');
    }
    const marker = sanitizeMarker(body.marker);
    if (!marker) {
      throw new HttpError(400, '请提供可见页面标志（非敏感短语）');
    }
    const requestedParent = typeof body.parent === 'string' ? body.parent.trim() : '';
    const siteId = normalizeSiteId(row.siteId, row.url);
    const extraHosts = this.extraHostsFor(row);
    const currentRule = this.resolveRule(row);
    const item = this.buildItem(row);
    const rawLocal = readLocalState(row.local);
    const localValid = rawLocal !== null
      && rawLocal.revision === row.revision
      && rawLocal.profile === row.profile
      && rawLocal.ruleVersion === currentRule.version;
    const lastEvidence = localValid ? rawLocal.lastEvidence : undefined;

    const blockingGaps: string[] = [];
    const pushGap = (msg: string) => {
      if (!blockingGaps.includes(msg)) blockingGaps.push(msg);
    };
    if (this.isSnapshotRestoring()) {
      pushGap('快照恢复复核期间禁止保存站点规则');
    }
    if (row.conflict) {
      pushGap('存在绑定冲突，不能自动保存规则');
    } else if (!row.logicalId || !row.profile || !this.hasLocalProfile(row.profile)) {
      pushGap('当前账号尚未绑定有效本机浏览器身份，不能自动保存规则');
    }
    if (row.paused) {
      pushGap('当前账号已暂停自动检查，请先恢复后再保存规则');
    }
    const cooldown = this.siteCooldownUntil(row, rawLocal);
    if (cooldown) {
      pushGap('站点处于冷却期，暂不能自动保存规则');
    }
    if (currentRule.forked) {
      pushGap('当前规则存在多端分叉，请先合并后再优化');
    } else if (!requestedParent || requestedParent !== currentRule.version) {
      pushGap(`父版本不匹配（期望 ${currentRule.version}，收到 ${requestedParent || '空'}）`);
    }
    if (!lastEvidence) {
      pushGap('缺少服务端最近一次检查的脱敏页面证据，请先执行一次检查');
    } else if (this.now() - lastEvidence.capturedAt >= STALE_MS) {
      pushGap('服务端页面证据已超过 24 小时，请先重新检查');
    }

    // 生成候选规则：仅在无未绑定/冷却/冲突/恢复/暂停阻塞时调用服务端模型路由（零私密原文），不可用或非法时回退确定性建议
    const deterministic = buildDeterministicRuleProposal(currentRule.spec, expected, marker, siteId, extraHosts);
    let proposedSpec: KeepLoginRuleSpec = deterministic.rule;
    let summary = deterministic.summary;

    const lockEpoch = this.lockEpoch;
    const canCallModel = !this.isSnapshotRestoring()
      && !row.conflict
      && Boolean(row.logicalId)
      && Boolean(row.profile)
      && this.hasLocalProfile(row.profile)
      && !cooldown
      && !row.paused;

    if (this.opts.suggestRule && canCallModel) {
      try {
        const ctx: RuleSuggestContext = {
          siteId,
          registeredHosts: getRegisteredHosts(siteId, extraHosts),
          currentRule: currentRule.spec,
          expected,
          marker,
          currentStatus: item.status,
          currentReason: item.reason,
          ...(lastEvidence ? {
            evidenceSummary: {
              finalHost: lastEvidence.finalHost,
              finalPath: '/',
              status: lastEvidence.status,
              complete: lastEvidence.complete,
              signedIn: lastEvidence.signedIn,
              accountKind: lastEvidence.accountKind,
            },
          } : {}),
        };
        const suggested = await this.opts.suggestRule(ctx);
        if (suggested?.rule && validateRuleSpec(suggested.rule, siteId, extraHosts).ok) {
          proposedSpec = suggested.rule;
          if (typeof suggested.summary === 'string' && sanitizeMarker(suggested.summary)) {
            summary = sanitizeMarker(suggested.summary);
          }
        }
      } catch {
        // 模型建议失败时静默回退确定性安全建议
      }

      // 模型返回后复查：锁定 epoch、账号修订、规则版本、证据时效、冷却、冲突与暂停状态
      if (this.lockEpoch !== lockEpoch || this.isLocked()) {
        throw new KeepLoginConflict('vault_locked', '隐私库已锁定');
      }
      const fresh = this.findRow(row.id);
      if (!fresh || fresh.revision !== row.revision || fresh.profile !== row.profile || fresh.logicalId !== row.logicalId) {
        pushGap('账号绑定或修订已变更，请重新检查后再保存规则');
      } else {
        if (this.isSnapshotRestoring()) {
          pushGap('快照恢复复核期间禁止保存站点规则');
        }
        if (fresh.conflict) {
          pushGap('存在绑定冲突，不能自动保存规则');
        }
        if (fresh.paused) {
          pushGap('当前账号已暂停自动检查，请先恢复后再保存规则');
        }
        const freshRawLocal = readLocalState(fresh.local);
        if (this.siteCooldownUntil(fresh, freshRawLocal)) {
          pushGap('站点处于冷却期，暂不能自动保存规则');
        }
        const freshRule = this.resolveRule(fresh);
        if (freshRule.forked || freshRule.version !== currentRule.version || freshRule.error) {
          pushGap('站点规则版本已变更，请刷新后重试');
        }
        const freshLocalValid = freshRawLocal !== null
          && freshRawLocal.revision === fresh.revision
          && freshRawLocal.profile === fresh.profile
          && freshRawLocal.ruleVersion === freshRule.version;
        const freshEvidence = freshLocalValid ? freshRawLocal.lastEvidence : undefined;
        if (!freshEvidence) {
          pushGap('缺少服务端最近一次检查的脱敏页面证据，请先执行一次检查');
        } else if (freshEvidence.capturedAt !== lastEvidence?.capturedAt) {
          pushGap('核验依据已更新，请重新验证建议');
        } else if (this.now() - freshEvidence.capturedAt >= STALE_MS) {
          pushGap('服务端页面证据已超过 24 小时，请先重新检查');
        }
      }
    }

    // 构造服务端专属回归样例：固定四分支安全模拟样例 + 服务端脱敏当前证据
    const primaryHost = extractHost(row.url) || siteId;
    const samples: KeepLoginRuleSample[] = buildFixedSimulatedSamples(
      siteId,
      primaryHost,
      proposedSpec,
      row.account,
      row.verifiedId,
    );
    if (lastEvidence) {
      const snap = evidenceToSampleSnapshot(lastEvidence, row.account, row.verifiedId);
      samples.unshift({
        id: 'server:current',
        branch: expectedToBranch(expected),
        simulated: false,
        expected,
        account: row.account,
        verifiedId: row.verifiedId,
        evidence: {
          finalUrl: snap.finalUrl,
          title: snap.title,
          text: snap.text,
          status: snap.status,
          complete: snap.complete,
          signedIn: snap.signedIn,
          account: snap.account,
          userId: snap.userId,
        },
      });
    }

    const validation = validateRuleProposal(
      siteId,
      currentRule.spec,
      proposedSpec,
      samples,
      extraHosts,
      blockingGaps,
    );

    if (!validation.ok) {
      const draft: RuleDraft = { summary, expected, marker, updatedAt: this.now() };
      this.ruleDrafts.set(siteId, draft);
      return {
        ok: false,
        autoSaved: false,
        summary,
        validation,
        draft: { summary: draft.summary },
      };
    }

    const version: KeepLoginRuleVersion = {
      id: createRuleVersionId(),
      parent: currentRule.version,
      siteId,
      formatVersion: RULE_FORMAT_VERSION,
      summary,
      createdAt: this.now(),
      source: 'user',
      rule: proposedSpec,
      validation: { ok: true, gaps: [] },
    };

    this.ruleDrafts.delete(siteId);
    this.store.appendRule(siteId, version as unknown as Record<string, unknown>);
    this.onSiteRuleUpdated(siteId, row.id);
    return {
      ok: true,
      autoSaved: true,
      summary,
      version,
      validation: { ...validation, autoSaved: true },
    };
  }

  /**
   * 回滚规则或合并分叉版本（创建新版本保留完整轨迹）：
   * - 分叉状态下必须传入 merge: true，且目标仅限当前分叉头版本或默认规则
   * - 写入前对目标规则重做白名单、精确主机、安全正则与固定四分支模拟回归校验
   */
  private actionRuleRollback(row: LoginRow, input: unknown) {
    const body = (input && typeof input === 'object' ? input : {}) as {
      targetVersionId?: unknown;
      merge?: unknown;
      parent?: unknown;
      summary?: unknown;
    };
    const targetId = typeof body.targetVersionId === 'string' ? body.targetVersionId.trim() : '';
    if (!targetId) throw new HttpError(400, '缺少 targetVersionId');
    if (this.isSnapshotRestoring()) {
      throw new KeepLoginConflict('snapshot_restoring', '快照恢复复核期间禁止修改站点规则');
    }
    if (row.conflict) {
      throw new KeepLoginConflict('binding_conflict', '存在绑定冲突，不能修改站点规则');
    }
    if (!row.logicalId || !row.profile || !this.hasLocalProfile(row.profile)) {
      throw new KeepLoginConflict('missing_profile', '当前账号尚未绑定有效本机浏览器身份，不能修改站点规则');
    }
    const cooldown = this.siteCooldownUntil(row, readLocalState(row.local));
    if (cooldown) {
      throw new KeepLoginConflict('cooldown', '站点处于冷却期，暂不能修改站点规则');
    }

    const siteId = normalizeSiteId(row.siteId, row.url);
    const extraHosts = this.extraHostsFor(row);
    const currentRule = this.resolveRule(row);
    const versions = currentRule.versions;
    const isMerge = body.merge === true;
    const requestedParent = typeof body.parent === 'string' ? body.parent.trim() : '';

    if (currentRule.forked) {
      if (!isMerge) {
        throw new KeepLoginConflict('rule_forked', '当前规则存在多端分叉，请使用 merge: true 明确选择合并保留版本');
      }
      const headIds = new Set(currentRule.heads.map(h => h.id));
      if (targetId !== 'builtin' && targetId !== 'generic' && !headIds.has(targetId)) {
        throw new HttpError(400, '分叉合并只能选择当前分叉头版本或默认规则');
      }
    } else if (requestedParent && requestedParent !== currentRule.version) {
      throw new KeepLoginConflict('rule_parent_mismatch', `父版本已变化（当前为 ${currentRule.version}）`);
    }

    let targetSpec: KeepLoginRuleSpec | null;
    if (targetId === 'builtin' || targetId === 'generic') {
      targetSpec = null;
    } else {
      const target = versions.find(v => v.id === targetId);
      if (!target) throw new HttpError(404, `未找到规则版本：${targetId}`);
      targetSpec = target.rule;
    }

    if (targetSpec !== null) {
      const specCheck = validateRuleSpec(targetSpec, siteId, extraHosts);
      if (!specCheck.ok) {
        throw new KeepLoginConflict('invalid_rule', `目标规则未通过安全校验：${specCheck.errors[0]}`);
      }
      const simSamples = buildFixedSimulatedSamples(
        siteId,
        extractHost(row.url) || siteId,
        targetSpec,
        row.account,
        row.verifiedId,
      );
      const simVal = validateRuleProposal(siteId, currentRule.spec, targetSpec, simSamples, extraHosts);
      if (!simVal.ok) {
        throw new KeepLoginConflict('invalid_rule', `目标规则未通过四分支回归校验：${simVal.gaps[0]}`);
      }
    }

    const parentId = currentRule.forked
      ? (currentRule.heads[0]?.id ?? currentRule.version)
      : currentRule.version;
    const mergedParents = currentRule.forked ? currentRule.heads.map(h => h.id) : undefined;
    const defaultSummary = currentRule.forked ? `合并分叉并采用 ${targetId}` : `回滚至 ${targetId}`;
    const customSummary = typeof body.summary === 'string' ? sanitizeMarker(body.summary) : '';

    const version: KeepLoginRuleVersion = {
      id: createRuleVersionId(),
      parent: parentId,
      ...(mergedParents?.length ? { mergedParents } : {}),
      siteId,
      formatVersion: RULE_FORMAT_VERSION,
      summary: customSummary || defaultSummary,
      createdAt: this.now(),
      source: currentRule.forked ? 'merge' : 'rollback',
      rule: targetSpec,
      rollbackOf: targetId,
    };

    this.ruleDrafts.delete(siteId);
    this.store.appendRule(siteId, version as unknown as Record<string, unknown>);
    this.onSiteRuleUpdated(siteId, row.id);
    const active = this.resolveRule(row);
    return { ok: true, version, active: { source: active.source, version: active.version, forked: active.forked } };
  }

  /**
   * 供主会话 / Agent 复用的非敏感规则优化入口（与 UI RuleButton 共用同一逻辑，绝不暴露私密原文或账号名）
   */
  async proposeRuleForAgent(input: {
    siteId: string;
    expected: KeepLoginStatus;
    marker: string;
    parent?: string;
  }): Promise<KeepLoginRuleProposeResponse & { siteId: string; ruleSource: string; ruleVersion: string }> {
    this.assertUnlocked();
    const targetSite = normalizeSiteId(input?.siteId ?? '');
    if (!targetSite) throw new HttpError(400, '缺少有效 siteId');
    const rows = this.store.list().filter(r => normalizeSiteId(r.siteId, r.url) === targetSite);
    if (!rows.length) throw new HttpError(404, `未找到站点 ${targetSite} 的账号条目`);

    const now = this.now();
    // 优先选择未暂停、非冷却、已绑定、无冲突且已有未过期服务端脱敏证据的账号行
    const row = rows.find(r => {
      if (r.conflict || r.paused || !r.logicalId || !r.profile || !this.hasLocalProfile(r.profile)) return false;
      const rule = this.resolveRule(r);
      const local = readLocalState(r.local);
      if (!local || local.revision !== r.revision || local.profile !== r.profile || local.ruleVersion !== rule.version) return false;
      if (this.siteCooldownUntil(r, local)) return false;
      return Boolean(local.lastEvidence && now - local.lastEvidence.capturedAt < STALE_MS);
    }) ?? rows[0]!;

    const currentRule = this.resolveRule(row);
    const parent = typeof input.parent === 'string' && input.parent.trim() ? input.parent.trim() : currentRule.version;
    const res = await this.actionRulePropose(row, {
      expected: input.expected,
      marker: input.marker,
      parent,
    });
    const afterRule = this.resolveRule(row);
    return {
      siteId: targetSite,
      ok: res.ok,
      autoSaved: res.autoSaved,
      summary: res.summary,
      validation: res.validation,
      ...(res.draft ? { draft: res.draft } : {}),
      ruleSource: afterRule.source,
      ruleVersion: afterRule.version,
    };
  }

  /** 规则生效后作废同站旧结论，优先安排当前可检查账号，同站其他账号错峰复核 */
  private onSiteRuleUpdated(siteId: string, priorityRowId: string): void {
    const now = this.now();
    const rows = this.store.list().filter(r => normalizeSiteId(r.siteId, r.url) === siteId);
    let staggerIndex = 0;
    for (const row of rows) {
      this.latestSeq.set(row.id, ++this.reqSeq);
      const item = this.buildItem(row);
      if (!this.canAutoSchedule(row, item)) {
        this.syncRowSchedule(row, item);
        continue;
      }
      const due = row.id === priorityRowId ? now : now + (++staggerIndex) * STAGGER_MS;
      this.syncRowSchedule(row, item, due);
    }
    this.emitChanged();
  }

  /** 监听手动登录后的页面变化，触发一次只读核验（打开/关闭页面本身绝不判成功） */
  observeTabs(profile: string, tabs: readonly { targetId: string; url: string }[]): void {
    if (!this.started || this.isLocked() || this.isSnapshotRestoring()) return;
    const watched = [...this.manualLoginWatch.entries()].filter(([, w]) => w.profile === profile);
    if (!watched.length) return;

    for (const { targetId, url } of tabs) {
      if (!URL.canParse(url)) continue;
      const tabHost = extractHost(url);
      const matchingIds = watched
        .filter(([id]) => {
          const row = this.findRow(id);
          if (!row || row.profile !== profile) return false;
          const rule = this.resolveRule(row);
          const hosts = rule.spec.hosts.length ? rule.spec.hosts : [extractHost(row.url)].filter(Boolean);
          return hosts.some(h => exactHostMatches(tabHost, h));
        })
        .map(([id]) => id);
      if (!matchingIds.length) continue;

      const key = `${profile}:${targetId}`;
      if (this.pendingPages.has(key)) continue;
      const timer = setTimeout(() => {
        this.pendingPages.delete(key);
        for (const rowId of matchingIds) {
          const row = this.findRow(rowId);
          if (!row) continue;
          const item = this.buildItem(row);
          if (item.cooldownUntil && item.cooldownUntil > this.now()) continue;
          void this.checkNow(rowId).catch(() => {});
        }
      }, 1500);
      timer.unref?.();
      this.pendingPages.set(key, timer);
    }
  }
}
