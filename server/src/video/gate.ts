// 平台安全闸门：全局单下载、同平台串行与间隔、任务内请求间隔、风控冷却、每日上限与落盘持久化。

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { VideoFailure } from './api.js';
import { detectRisk } from './risk.js';
import type { SocialPlatform } from '@cosyee/shared';
import { SOCIAL_SITES } from '../browser/sites.js';
import { ALL_PLATFORMS, type Platform } from './source.js';

/** 非视频站点（X、linux.do、公众号）：只记风控冷却，不计每日用量、不走下载闸门 */
const EXTRA_SITES: readonly Exclude<SocialPlatform, Platform>[] = SOCIAL_SITES
  .filter((s) => s.category !== 'video')
  .map((s) => s.platform as Exclude<SocialPlatform, Platform>);

/** 可记录冷却的站点：视频平台 + 非视频站点 */
export type GatePlatform = Platform | Exclude<SocialPlatform, Platform>;
const GATE_PLATFORMS: readonly GatePlatform[] = [...ALL_PLATFORMS, ...EXTRA_SITES];

const MIN_TASK_GAP_MS = 20_000;
const EXTRA_TASK_GAP_MS = 20_000;
const MIN_PACE_MS = 2_000;
const EXTRA_PACE_MS = 3_000;
const COOLDOWN_MS = 60 * 60 * 1000;
const NETWORK_RETRY_DELAY_MS = 30_000;
const DEFAULT_DAILY_LIMIT = 30;

export interface PlatformGateOptions {
  file: string;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  limit?: () => number;
}

export interface PlatformGateSnapshot {
  cooldownUntil: number | null;
  cooldownReason?: string;
  today: number;
  limit: number;
}

interface PersistedPlatformState {
  cooldownUntil: number | null;
  cooldownReason?: string;
  today: number;
  date: string;
}

interface PersistedGateFile {
  version: 1;
  platforms: Partial<Record<GatePlatform, PersistedPlatformState>>;
}

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

function localDateKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(new VideoFailure('CANCELLED', '操作已取消'));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new VideoFailure('CANCELLED', '操作已取消'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new VideoFailure('CANCELLED', '操作已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const NETWORK_ERR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPIPE',
]);

function isNetworkCode(code: unknown): boolean {
  if (typeof code !== 'string') return false;
  return NETWORK_ERR_CODES.has(code) || code.startsWith('UND_ERR_');
}

function isPureNetworkError(err: unknown): boolean {
  if (err instanceof VideoFailure) {
    return err.code === 'NETWORK';
  }
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    body?: unknown;
    cause?: { code?: unknown; message?: unknown };
  };

  const status = typeof e.status === 'number'
    ? e.status
    : (typeof e.statusCode === 'number' ? e.statusCode : undefined);

  if (status !== undefined) {
    // 4xx（含风控 403/412/429/461）绝不重试
    if (status < 500 || status >= 600) return false;
    const body = typeof e.body === 'string' ? e.body : undefined;
    if (detectRisk({ status, body })) return false;
    return true;
  }

  if (isNetworkCode(e.code) || isNetworkCode(e.cause?.code)) {
    return true;
  }

  const msg = typeof e.message === 'string' ? e.message : '';
  const causeMsg = typeof e.cause?.message === 'string' ? e.cause.message : '';
  const combined = `${msg} ${causeMsg}`;
  if (/(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_|socket hang up|fetch failed)/i.test(combined)) {
    return true;
  }

  return false;
}

export class PlatformGate {
  private readonly file: string;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly limitFn: () => number;

  private readonly state = new Map<GatePlatform, PersistedPlatformState>();
  private readonly lastReleaseAt = new Map<Platform, number>();
  private readonly lastPaceAt = new Map<Platform, number>();

  /** 全局单下载任务互斥锁（同时自然保证同平台串行） */
  private busy = false;
  private readonly queue: Waiter[] = [];

  constructor(o: PlatformGateOptions) {
    this.file = o.file;
    this.now = o.now ?? (() => Date.now());
    this.sleepFn = o.sleep ?? defaultSleep;
    this.random = o.random ?? (() => Math.random());
    this.limitFn = o.limit ?? (() => DEFAULT_DAILY_LIMIT);
    this.load();
  }

  private getPlatformState(p: GatePlatform): PersistedPlatformState {
    const today = localDateKey(this.now());
    let st = this.state.get(p);
    if (!st) {
      st = { cooldownUntil: null, today: 0, date: today };
      this.state.set(p, st);
    } else if (st.date !== today) {
      st.today = 0;
      st.date = today;
    }
    if (st.cooldownUntil !== null && st.cooldownUntil <= this.now()) {
      st.cooldownUntil = null;
      delete st.cooldownReason;
    }
    return st;
  }

  private assertNotBlockedOrLimited(p: Platform): void {
    const st = this.getPlatformState(p);
    const now = this.now();
    if (st.cooldownUntil !== null && st.cooldownUntil > now) {
      const remainMin = Math.max(1, Math.ceil((st.cooldownUntil - now) / 60_000));
      const detail = st.cooldownReason ? `（${st.cooldownReason}）` : '';
      throw new VideoFailure(
        'COOLDOWN',
        `该平台正在冷却中，剩余约 ${remainMin} 分钟${detail}`,
        '在内置浏览器手动打开该站确认正常后再试',
      );
    }
    const maxDaily = Math.max(1, Math.floor(this.limitFn()));
    if (st.today >= maxDaily) {
      throw new VideoFailure(
        'DAILY_LIMIT',
        `该平台今日已达处理上限（${maxDaily} 条），请明天再试`,
        '可在视频设置中调整每平台每日上限',
      );
    }
  }

  private acquireSlot(signal?: AbortSignal, onWait?: (ms: number) => void): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new VideoFailure('CANCELLED', '操作已取消'));
    }
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    // 通知调用方正在排队等待前序任务释放
    onWait?.(0);
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new VideoFailure('CANCELLED', '操作已取消'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.queue.push(waiter);
    });
  }

  private releaseSlot(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.cleanup?.();
      next.resolve();
      return;
    }
    this.busy = false;
  }

  /**
   * 获取平台下载许可：
   * - 全局同时最多 1 个下载任务，同平台串行
   * - 同平台两条视频之间间隔 20–40 秒（从上一条 release 起算）
   * - 冷却中抛 COOLDOWN，达到每日上限抛 DAILY_LIMIT
   * - 成功获取即计入今日用量并落盘
   */
  async acquire(
    p: Platform,
    signal?: AbortSignal,
    onWait?: (ms: number) => void,
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw new VideoFailure('CANCELLED', '操作已取消');
    }
    this.assertNotBlockedOrLimited(p);

    await this.acquireSlot(signal, onWait);

    try {
      if (signal?.aborted) {
        throw new VideoFailure('CANCELLED', '操作已取消');
      }
      this.assertNotBlockedOrLimited(p);

      const lastRel = this.lastReleaseAt.get(p);
      if (lastRel !== undefined) {
        const gap = MIN_TASK_GAP_MS + Math.floor(this.random() * EXTRA_TASK_GAP_MS);
        const remain = lastRel + gap - this.now();
        if (remain > 0) {
          onWait?.(remain);
          await this.sleepCancelable(remain, signal);
        }
      }

      if (signal?.aborted) {
        throw new VideoFailure('CANCELLED', '操作已取消');
      }
      this.assertNotBlockedOrLimited(p);

      const st = this.getPlatformState(p);
      st.today += 1;
      this.save();
    } catch (err) {
      this.releaseSlot();
      throw err;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.lastReleaseAt.set(p, this.now());
      this.releaseSlot();
    };
  }

  private async sleepCancelable(ms: number, signal?: AbortSignal): Promise<void> {
    try {
      await this.sleepFn(ms, signal);
    } catch (err) {
      if (err instanceof VideoFailure) throw err;
      if (signal?.aborted) throw new VideoFailure('CANCELLED', '操作已取消');
      throw err;
    }
    if (signal?.aborted) {
      throw new VideoFailure('CANCELLED', '操作已取消');
    }
  }

  /** 任务内请求间隔：距上次 pace 至少 2–5 秒随机 */
  async pace(p: Platform, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new VideoFailure('CANCELLED', '操作已取消');
    }
    const last = this.lastPaceAt.get(p);
    if (last !== undefined) {
      const gap = MIN_PACE_MS + Math.floor(this.random() * EXTRA_PACE_MS);
      const remain = last + gap - this.now();
      if (remain > 0) {
        await this.sleepCancelable(remain, signal);
      }
    }
    this.lastPaceAt.set(p, this.now());
  }

  /** 标记平台命中风控：进入 60 分钟冷却并落盘 */
  markBlocked(p: GatePlatform, reason: string): void {
    const st = this.getPlatformState(p);
    st.cooldownUntil = this.now() + COOLDOWN_MS;
    st.cooldownReason = reason;
    this.save();
  }

  /** 手动解除冷却并落盘 */
  clearCooldown(p: GatePlatform): void {
    const st = this.getPlatformState(p);
    st.cooldownUntil = null;
    delete st.cooldownReason;
    this.save();
  }

  /** 返回所有平台的冷却与今日用量快照 */
  status(): Record<GatePlatform, PlatformGateSnapshot> {
    const maxDaily = Math.max(1, Math.floor(this.limitFn()));
    const out = {} as Record<GatePlatform, PlatformGateSnapshot>;
    for (const p of GATE_PLATFORMS) {
      const extra = (EXTRA_SITES as readonly string[]).includes(p);
      const st = this.getPlatformState(p);
      out[p] = {
        cooldownUntil: st.cooldownUntil,
        ...(st.cooldownReason ? { cooldownReason: st.cooldownReason } : {}),
        today: extra ? 0 : st.today,
        limit: extra ? 0 : maxDaily,
      };
    }
    return out;
  }

  /** 仅在纯网络错误（且非风控、非 4xx）时等待 30 秒重试一次 */
  async withNetworkRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new VideoFailure('CANCELLED', '操作已取消');
    }
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted) {
        throw new VideoFailure('CANCELLED', '操作已取消');
      }
      if (!isPureNetworkError(err)) {
        throw err;
      }
      await this.sleepCancelable(NETWORK_RETRY_DELAY_MS, signal);
      return await fn();
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as PersistedGateFile;
      if (!parsed || typeof parsed !== 'object' || !parsed.platforms) return;
      for (const p of GATE_PLATFORMS) {
        const item = parsed.platforms[p];
        if (!item || typeof item !== 'object') continue;
        this.state.set(p, {
          cooldownUntil: typeof item.cooldownUntil === 'number' ? item.cooldownUntil : null,
          ...(typeof item.cooldownReason === 'string' ? { cooldownReason: item.cooldownReason } : {}),
          today: typeof item.today === 'number' && item.today >= 0 ? Math.floor(item.today) : 0,
          date: typeof item.date === 'string' ? item.date : localDateKey(this.now()),
        });
      }
    } catch {
      // 文件不存在或损坏时忽略，使用空状态
    }
  }

  private save(): void {
    const payload: PersistedGateFile = { version: 1, platforms: {} };
    for (const p of GATE_PLATFORMS) {
      const st = this.state.get(p);
      if (st) payload.platforms[p] = { ...st };
    }
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp.${randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
}
