// WorkBuddy 签到 HTTP 客户端与 CodeBuddy 凭据临时读取。
// 安全要求：
// - token 只在内存中临时读取，不缓存、不落盘、不写日志、不进入错误信息和返回值；
// - 请求头必须且仅为约定集合；redirect: 'error' 防止跨站跳转泄露凭据；
// - 绝不自动重试。
import fs from 'node:fs';
import path from 'node:path';
import { CODEBUDDY_CRED_FILE, credFileIn } from '../accounts/codebuddy-env.js';
import { lstat } from '../accounts/fs.js';

export const WORKBUDDY_STATUS_URL = 'https://www.workbuddy.cn/v2/billing/meter/checkin-activity-status';
export const WORKBUDDY_BALANCE_URL = 'https://www.workbuddy.cn/billing/meter/get-user-resource-summary';
export const WORKBUDDY_PAID_PACKAGES_URL = 'https://www.workbuddy.cn/billing/meter/get-user-resource-paid-packages';
export const WORKBUDDY_FREE_PACKAGES_URL = 'https://www.workbuddy.cn/billing/meter/get-user-resource-free-packages';
export const WORKBUDDY_CLAIM_URL = 'https://www.workbuddy.cn/v2/billing/meter/daily-checkin';

const CRED_FILE_MAX = 256 * 1024;
const BODY_MAX = 256 * 1024;
const NICK_MAX = 60;
const DEFAULT_DOMAIN = 'www.codebuddy.cn';
const DEFAULT_TIMEOUT_MS = 15_000;

export interface CheckinCredentialOk {
  kind: 'ok';
  accessToken: string;
  uid: string;
  domain: string;
  nickname: string | null;
}

export type CheckinCredentialResult =
  | CheckinCredentialOk
  | { kind: 'expired'; nickname: string | null }
  | { kind: 'unavailable'; nickname: string | null };

export interface WorkbuddyStatusData {
  active: boolean;
  today_checked_in: boolean;
  streak_days: number;
  daily_credit: number;
  today_credit: number;
  week_progress: boolean[];
  total_credits: number;
  theme_name: string;
  season: number;
  start_time: string;
  end_time: string;
}

export type WorkbuddyClaimResult =
  | {
      alreadyChecked: false;
      credit: number;
      streak_days: number;
      is_streak_day: boolean;
    }
  | {
      alreadyChecked: true;
    };

export class CheckinApiError extends Error {
  constructor(
    readonly kind: 'expired' | 'failed',
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'CheckinApiError';
  }
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max);
  return s || null;
}

function finiteNonNeg(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** 规范化 7 天进度数组（周一到周日，固定长度 7） */
export function normalizeWeekProgress(raw: unknown): boolean[] {
  const out = [false, false, false, false, false, false, false];
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < 7; i++) out[i] = Boolean(raw[i]);
  return out;
}

/**
 * 临时从账号目录读取 CodeBuddy 凭据（不缓存 token，不跟进软链接）。
 * 已登出（.logged-out）或缺少有效凭据返回 unavailable；
 * accessToken 或 refreshToken 已过期返回 expired（不自行刷新）。
 */
export function readCheckinCredential(dir: string, now: number = Date.now()): CheckinCredentialResult {
  const file = credFileIn(dir);
  const st = lstat(file);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > CRED_FILE_MAX) {
    return { kind: 'unavailable', nickname: null };
  }
  const loggedOut = !!lstat(path.join(path.dirname(file), `${CODEBUDDY_CRED_FILE}.logged-out`));
  if (loggedOut) return { kind: 'unavailable', nickname: null };

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch {
    return { kind: 'unavailable', nickname: null };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'unavailable', nickname: null };
  }
  const j = raw as Record<string, unknown>;
  const acc = j.account && typeof j.account === 'object' && !Array.isArray(j.account) ? (j.account as Record<string, unknown>) : {};
  const auth = j.auth && typeof j.auth === 'object' && !Array.isArray(j.auth) ? (j.auth as Record<string, unknown>) : {};

  const nickname = cleanText(acc.nickname, NICK_MAX);
  const accessToken = typeof auth.accessToken === 'string' && auth.accessToken.length > 0 ? auth.accessToken : '';
  const uid = typeof acc.uid === 'string' && acc.uid.trim().length > 0 ? acc.uid.trim() : '';
  if (!accessToken || !uid) {
    return { kind: 'unavailable', nickname };
  }

  const expiresAt = typeof auth.expiresAt === 'number' && Number.isFinite(auth.expiresAt) && auth.expiresAt > 0 ? auth.expiresAt : null;
  const refreshExpiresAt =
    typeof auth.refreshExpiresAt === 'number' && Number.isFinite(auth.refreshExpiresAt) && auth.refreshExpiresAt > 0
      ? auth.refreshExpiresAt
      : null;
  if ((expiresAt !== null && expiresAt <= now) || (refreshExpiresAt !== null && refreshExpiresAt <= now)) {
    return { kind: 'expired', nickname };
  }

  const domain = typeof auth.domain === 'string' && auth.domain.trim().length > 0 ? auth.domain.trim() : DEFAULT_DOMAIN;
  return { kind: 'ok', accessToken, uid, domain, nickname };
}

/** 构造 WorkBuddy 请求头：必须且仅为约定字段 */
export function buildWorkbuddyHeaders(cred: Pick<CheckinCredentialOk, 'accessToken' | 'uid' | 'domain'>): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cred.accessToken}`,
    'X-User-Id': cred.uid,
    'X-Domain': cred.domain,
    'X-Client-Version': '5.11.3',
    'X-Client-Platform': 'windows',
    'X-Client-Product': 'workbuddy-desktop',
    'User-Agent': 'axios/1.16.1',
  };
}

/** 清理上游错误文案：绝不泄露 token / Bearer 片段 */
function sanitizeUpstreamMsg(msg: unknown, accessToken: string): string {
  if (typeof msg !== 'string') return '';
  let s = msg;
  if (accessToken) s = s.split(accessToken).join('[redacted]');
  s = s.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  s = s.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return s.slice(0, 120);
}

interface Envelope {
  code: number;
  msg: string;
  data: unknown;
}

export interface WorkbuddyRequestOpts {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface PostExtra {
  body?: unknown;
  headers?: Record<string, string>;
}

async function postWorkbuddy(
  url: string,
  cred: CheckinCredentialOk,
  opts: WorkbuddyRequestOpts = {},
  extra: PostExtra = {},
): Promise<Envelope> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { ...buildWorkbuddyHeaders(cred), ...extra.headers },
      body: extra.body === undefined ? '{}' : JSON.stringify(extra.body),
      redirect: 'error',
      signal,
    });
  } catch (e) {
    if (timeout.aborted) throw new CheckinApiError('failed', '接口请求超时');
    if (opts.signal?.aborted) throw new CheckinApiError('failed', '签到请求已取消');
    // 绝不把底层错误对象直接拼出去，防止某些实现把请求头带进消息
    void e;
    throw new CheckinApiError('failed', '接口网络请求失败');
  }

  if (res.status === 401) {
    await res.body?.cancel().catch(() => {});
    throw new CheckinApiError('expired', '登录已过期', 401);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new CheckinApiError('failed', `接口请求失败（HTTP ${res.status}）`);
  }

  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new CheckinApiError('failed', '读取接口响应失败');
  }
  if (text.length > BODY_MAX) {
    throw new CheckinApiError('failed', '接口响应过大');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new CheckinApiError('failed', '接口返回格式异常');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CheckinApiError('failed', '接口返回格式异常');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.code !== 'number' || !Number.isFinite(obj.code)) {
    throw new CheckinApiError('failed', '接口返回缺少状态码');
  }
  const msg = sanitizeUpstreamMsg(obj.msg, cred.accessToken);
  return { code: obj.code, msg, data: obj.data };
}

function mapBusinessError(code: number, msg: string): CheckinApiError {
  if (code === 401 || code === 40100 || code === 40101) {
    return new CheckinApiError('expired', '登录已过期', code);
  }
  if (code === 1002) return new CheckinApiError('failed', '不符合签到条件', 1002);
  if (code === 1003) return new CheckinApiError('failed', '签到活动已结束', 1003);
  if (code === 1001) return new CheckinApiError('failed', '今日已签到', 1001);
  return new CheckinApiError('failed', msg ? `签到接口异常（${code}）：${msg}` : `签到接口异常（${code}）`, code);
}

/** 只读查询 WorkBuddy 签到活动与今日状态 */
export async function fetchWorkbuddyStatus(
  cred: CheckinCredentialOk,
  opts: WorkbuddyRequestOpts = {},
): Promise<WorkbuddyStatusData> {
  const env = await postWorkbuddy(WORKBUDDY_STATUS_URL, cred, opts);
  if (env.code !== 0) throw mapBusinessError(env.code, env.msg);
  if (!env.data || typeof env.data !== 'object' || Array.isArray(env.data)) {
    throw new CheckinApiError('failed', '签到状态返回数据异常');
  }
  const d = env.data as Record<string, unknown>;
  return {
    active: Boolean(d.active),
    today_checked_in: Boolean(d.today_checked_in),
    streak_days: finiteNonNeg(d.streak_days, 0),
    daily_credit: finiteNonNeg(d.daily_credit, 0),
    today_credit: finiteNonNeg(d.today_credit, 0),
    week_progress: normalizeWeekProgress(d.week_progress),
    total_credits: finiteNonNeg(d.total_credits, 0),
    theme_name: typeof d.theme_name === 'string' ? d.theme_name.trim().slice(0, 100) : '',
    season: finiteNonNeg(d.season, 0),
    start_time: typeof d.start_time === 'string' ? d.start_time.trim().slice(0, 64) : '',
    end_time: typeof d.end_time === 'string' ? d.end_time.trim().slice(0, 64) : '',
  };
}

/** 执行 WorkBuddy 每日签到；业务码 1001 视为已签（不抛错） */
export async function fetchWorkbuddyClaim(
  cred: CheckinCredentialOk,
  opts: WorkbuddyRequestOpts = {},
): Promise<WorkbuddyClaimResult> {
  const env = await postWorkbuddy(WORKBUDDY_CLAIM_URL, cred, opts);
  if (env.code === 1001) return { alreadyChecked: true };
  if (env.code !== 0) throw mapBusinessError(env.code, env.msg);
  const d = env.data && typeof env.data === 'object' && !Array.isArray(env.data) ? (env.data as Record<string, unknown>) : {};
  return {
    alreadyChecked: false,
    credit: finiteNonNeg(d.credit, 0),
    streak_days: finiteNonNeg(d.streak_days, 0),
    is_streak_day: Boolean(d.is_streak_day),
  };
}

export interface WorkbuddyCreditGroup {
  kind: string;
  name: string;
  total: number;
  used: number;
  remain: number;
}

export interface WorkbuddyBalance {
  balance: number;
  planName: string;
  /** 按积分类别的额度；旧返回（无 CreditGroups）为空数组 */
  groups: WorkbuddyCreditGroup[];
}

function numLoose(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function cleanCreditText(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/[ -]+/g, ' ').trim().slice(0, max) : '';
}

function parseCreditGroups(raw: unknown): WorkbuddyCreditGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkbuddyCreditGroup[] = [];
  for (const g of raw.slice(0, 20)) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
    const o = g as Record<string, unknown>;
    const total = numLoose(o.CycleTotalCapacity);
    const used = numLoose(o.CycleUsedCapacity);
    const remain = numLoose(o.CycleRemainCapacity);
    if (total === null || used === null || remain === null) continue;
    const kind = cleanCreditText(o.Kind, 40);
    const name = cleanCreditText(o.Name, 40);
    if (!kind && !name) continue;
    const r2 = (x: number) => Math.round(x * 100) / 100;
    out.push({ kind, name: name || kind, total: r2(total), used: r2(used), remain: r2(remain) });
  }
  return out;
}

/** 只读查询 WorkBuddy 剩余积分（TotalCredits）与套餐名 */
export async function fetchWorkbuddyBalance(
  cred: CheckinCredentialOk,
  opts: WorkbuddyRequestOpts = {},
): Promise<WorkbuddyBalance> {
  const env = await postWorkbuddy(WORKBUDDY_BALANCE_URL, cred, opts);
  if (env.code !== 0) throw mapBusinessError(env.code, env.msg);
  if (!env.data || typeof env.data !== 'object' || Array.isArray(env.data)) {
    throw new CheckinApiError('failed', '额度返回数据异常');
  }
  const d = env.data as Record<string, unknown>;
  const raw = d.TotalCredits;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) throw new CheckinApiError('failed', '额度返回数据异常');
  const planName =
    typeof d.SubscriptionPackageName === 'string'
      ? d.SubscriptionPackageName.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 40)
      : '';
  return { balance: n, planName, groups: parseCreditGroups(d.CreditGroups) };
}

/** WorkBuddy 客户端内置的套餐编码（两个包列表接口都传全部） */
export const WORKBUDDY_PACKAGE_CODES: readonly string[] = [
  'TCACA_code_001_PqouKr6QWV',
  'TCACA_code_002_AkiJS3ZHF5',
  'TCACA_code_005_maRGyrHhw1',
  'TCACA_code_006_DbXS0lrypC',
  'TCACA_code_007_nzdH5h4Nl0',
  'TCACA_code_003_FAnt7lcmRT',
  'TCACA_code_008_cfWoLwvjU4',
  'TCACA_code_009_0XmEQc2xOf',
  'TCACA_code_023_4xbGhMrE6q',
  'TCACA_code_026_BaESVICNoi',
  'TCACA_code_027_0FCGVA6vSa',
  'TCACA_code_028_NtpWi0jzXs',
  'TCACA_code_029_6wCGEWquYy',
  'TCACA_code_030_BjSt89qTvr',
  'TCACA_code_038_OhvqZtiPKr',
  'TCACA_code_039_KRcQj7wUat',
  'TCACA_code_040_mi9rCYg46x',
  'TCACA_code_043_6oIkxT7Z0S',
];

const PACKAGE_PAGE_SIZE = 200;
const PACKAGE_MAX_PAGES = 10;
const PACKAGE_KEEP_MAX = 200;

/**
 * 精简后的积分包：只留展示需要的字段，绝不保留 AccountId / Uin / ResourceId / payerUin 等标识。
 * 时间一律是毫秒时间戳（接口里的北京时间字符串已解析）。
 */
export interface WorkbuddyPackage {
  /** 来自哪个接口：付费包 / 免费包 */
  src: 'paid' | 'free';
  code: string;
  name: string;
  /** 1 一次性包 / 2 订阅周期 / 4 切片周期 */
  capacityType: number;
  /** 0 有效 / 3 用完 */
  status: number;
  cycleStart: number | null;
  cycleEnd: number | null;
  /** 包可用截止（DeductionEndTime） */
  deductionEnd: number | null;
  total: number;
  remain: number;
  used: number;
  /** 切片周期包当天的切片额度；day 为北京日期，隔天作废 */
  slice?: { day: string; total: number; remain: number };
}

export interface WorkbuddyPackagesResult {
  /** 接口失败为 null */
  paid: WorkbuddyPackage[] | null;
  free: WorkbuddyPackage[] | null;
}

/** 北京时间「YYYY-MM-DD HH:mm:ss」→ 毫秒时间戳；格式不对返回 null */
export function parseBeijingTime(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/.exec(v.trim());
  if (!m) return null;
  const ms = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) - 8 * 3_600_000;
  return Number.isFinite(ms) ? ms : null;
}

function beijingDay(ts: number): string {
  return new Date(ts + 8 * 3_600_000).toISOString().slice(0, 10);
}

function parsePackage(raw: unknown, src: 'paid' | 'free', today: string): WorkbuddyPackage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const code = cleanCreditText(o.PackageCode, 60);
  const status = numLoose(o.Status);
  const capacityType = numLoose(o.CapacityType);
  const total = numLoose(o.CycleCapacitySizePrecise);
  const remain = numLoose(o.CycleCapacityRemainPrecise);
  if (!code || status === null || capacityType === null || total === null || remain === null) return null;
  const used = numLoose(o.CycleCapacityUsedPrecise);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const deduction = numLoose(o.DeductionEndTime);
  const pkg: WorkbuddyPackage = {
    src,
    code,
    name: cleanCreditText(o.PackageName, 40) || code,
    capacityType,
    status,
    cycleStart: parseBeijingTime(o.CycleStartTime),
    cycleEnd: parseBeijingTime(o.CycleEndTime),
    deductionEnd: deduction !== null && deduction > 0 ? deduction : null,
    total: r2(total),
    remain: r2(remain),
    used: r2(used ?? Math.max(0, total - remain)),
  };
  const details = o.SlicePeriodUsageDetails;
  const d0 = Array.isArray(details) && details[0] && typeof details[0] === 'object' ? (details[0] as Record<string, unknown>) : null;
  if (d0) {
    const st = numLoose(d0.SlicePeriodCapacitySizePrecise);
    const sr = numLoose(d0.SlicePeriodCapacityRemainPrecise);
    if (st !== null && sr !== null && st > 0) pkg.slice = { day: today, total: r2(st), remain: r2(sr) };
  }
  return pkg;
}

async function fetchPackagePages(
  url: string,
  src: 'paid' | 'free',
  cred: CheckinCredentialOk,
  opts: WorkbuddyRequestOpts,
  now: number,
  pageSize: number,
): Promise<WorkbuddyPackage[]> {
  const today = beijingDay(now);
  const out: WorkbuddyPackage[] = [];
  for (let page = 1; page <= PACKAGE_MAX_PAGES; page++) {
    const body: Record<string, unknown> = {
      PageNumber: page,
      PageSize: pageSize,
      PackageCodes: WORKBUDDY_PACKAGE_CODES,
      Status: [0, 3],
      IsDisplayTotalInfo: true,
      ...(src === 'paid'
        ? { NeedRenewInfo: true }
        : { SlicePeriodStartTime: `${today} 00:00:00`, SlicePeriodEndTime: `${today} 23:59:59` }),
    };
    const env = await postWorkbuddy(url, cred, opts, { body, headers: { 'Accept-Language': 'zh' } });
    if (env.code !== 0) throw mapBusinessError(env.code, env.msg);
    if (!env.data || typeof env.data !== 'object' || Array.isArray(env.data)) {
      throw new CheckinApiError('failed', '积分包返回数据异常');
    }
    const d = env.data as Record<string, unknown>;
    const list = Array.isArray(d.Accounts) ? d.Accounts : [];
    for (const it of list) {
      const p = parsePackage(it, src, today);
      if (p) out.push(p);
    }
    const totalCount = numLoose(d.TotalCount);
    if (list.length === 0 || list.length < pageSize || (totalCount !== null && page * pageSize >= totalCount)) break;
  }
  return out;
}

/**
 * 只读查询 WorkBuddy 积分包（付费 + 免费两个接口并发，各自失败互不影响，失败的一侧为 null）。
 * 只保留有效（Status 0）的包，用于推算各积分类别的重置 / 过期时间与当天切片额度。
 */
export async function fetchWorkbuddyPackages(
  cred: CheckinCredentialOk,
  opts: WorkbuddyRequestOpts & { now?: number; pageSize?: number } = {},
): Promise<WorkbuddyPackagesResult> {
  const now = opts.now ?? Date.now();
  const pageSize = opts.pageSize ?? PACKAGE_PAGE_SIZE;
  const [paid, free] = await Promise.allSettled([
    fetchPackagePages(WORKBUDDY_PAID_PACKAGES_URL, 'paid', cred, opts, now, pageSize),
    fetchPackagePages(WORKBUDDY_FREE_PACKAGES_URL, 'free', cred, opts, now, pageSize),
  ]);
  const keep = (r: PromiseSettledResult<WorkbuddyPackage[]>) =>
    r.status === 'fulfilled' ? r.value.filter((p) => p.status === 0).slice(0, PACKAGE_KEEP_MAX) : null;
  return { paid: keep(paid), free: keep(free) };
}
