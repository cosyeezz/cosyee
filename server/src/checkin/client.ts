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

async function postWorkbuddy(
  url: string,
  cred: CheckinCredentialOk,
  opts: WorkbuddyRequestOpts = {},
): Promise<Envelope> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: buildWorkbuddyHeaders(cred),
      body: '{}',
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

export interface WorkbuddyBalance {
  balance: number;
  planName: string;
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
  return { balance: n, planName };
}
