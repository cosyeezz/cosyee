import fs from 'node:fs';
import crypto from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { guestCheckinScript } from './checkin/guestCodeBuddy.js';
import { codeBuddyFile } from './accounts/guestCodeBuddy.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { scheduler } from './scheduler/index.js';
import { CODEBUDDY_CRED_FILE, credFileIn } from './accounts/codebuddy-env.js';
import {
  ACCOUNT_INTERVAL_MIN_MS,
  CheckinService as Service,
  type CheckinServiceDeps,
  WORKBUDDY_BALANCE_URL,
  WORKBUDDY_CLAIM_URL,
  WORKBUDDY_STATUS_URL,
  beijingDateKey,
  beijingDayStartMs,
  beijingWeekdayIndex,
  buildWorkbuddyHeaders,
  computeAccountIntervalMs,
  computeDayStartMs,
  computeLateStartMs,
  computePreClaimDelayMs,
  computeRefreshGapMs,
  fetchWorkbuddyBalance,
  fetchWorkbuddyPackages,
  readCheckinCredential,
  type CheckinAccountSource,
} from './checkin/index.js';
import { codebuddy } from './accounts/sources/codebuddy.js';
import { enrichCreditGroups } from './checkin/credits.js';
import { Manager } from './claude/manager.js';
import { createHandler } from './http.js';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { HttpError, StateStore, Workspaces } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

const SECRET_ACCESS = 'wb_secret_access_token_99887766';
const SECRET_REFRESH = 'wb_secret_refresh_token_11223344';

it.each(['refresh', 'concurrent', 'busy', 'logout', 'expired'] as const)('客体签到探针：%s，互斥刷新且只输出白名单', async mode => {
  const hash = crypto.createHash('sha256').update('codebuddy:synthetic').digest('hex');
  const original = { account: { uid: 'synthetic' }, auth: { accessToken: SECRET_ACCESS, refreshToken: SECRET_REFRESH,
    expiresAt: 1, refreshExpiresAt: mode === 'expired' ? 1 : Date.now() + 60000 } };
  let live = JSON.stringify(original), locked = mode === 'busy', staged = '', output = '';
  const lock = path.posix.join(path.posix.dirname(codeBuddyFile), '.' + path.posix.basename(codeBuddyFile) + '.workbuddy.lock');
  const io = {
    realpathSync: (f: string) => f,
    lstatSync: (f: string) => f === codeBuddyFile ? { isFile: () => true, size: live.length } :
      f === lock && locked ? { ino: 2 } : mode === 'logout' && f.endsWith('.logged-out') ? {} : undefined,
    readFileSync: () => live,
    mkdirSync(f: string) { expect(f).toBe(lock); if (locked) throw Error(); locked = true; },
    rmdirSync() { locked = false; },
    writeFileSync(f: string, text: string, opts: object) {
      expect(locked).toBe(true); expect(f).not.toBe(codeBuddyFile); expect(opts).toMatchObject({ mode: 0o600, flag: 'wx' }); staged = text;
    },
    renameSync(_: string, f: string) { expect(f).toBe(codeBuddyFile); live = staged; },
    unlinkSync() { staged = ''; },
  };
  const refresh = 'rotated-refresh', access = 'rotated-access';
  const request = vi.fn(async (url: string, init: RequestInit) => {
    const renew = url.endsWith('/token/refresh');
    if (renew && mode === 'concurrent') live = JSON.stringify({ ...original, auth: { ...original.auth, accessToken: 'newer' } });
    if (!renew) expect(init.headers).toMatchObject({ Authorization: 'Bearer '+access });
    return new Response(JSON.stringify({code:0,msg:SECRET_REFRESH,data:renew ? {accessToken:access,refreshToken:refresh} :
      {active:true,week_progress:[true],unexpected:SECRET_ACCESS,accessToken:access,refreshToken:refresh}}));
  });
  const proc = { argv: ['node','0',hash,'{}'], exitCode: 0, stdout: { write: (s: string) => { output += s; } } };
  await runInNewContext(guestCheckinScript, { process: proc, fetch: request, AbortSignal, Buffer,
    require: (name: string) => ({'node:fs':io,'node:path':path.posix,'node:crypto':crypto})[name] });
  expect(locked).toBe(mode === 'busy'); expect(staged).toBe('');
  expect(request).toHaveBeenCalledTimes(mode === 'refresh' ? 2 : mode === 'concurrent' ? 1 : 0);
  if (mode === 'refresh') {
    expect(JSON.parse(live).auth).toMatchObject({ accessToken: access, refreshToken: refresh });
    expect(JSON.parse(output)).toEqual({code:0,data:{active:true,today_checked_in:false,week_progress:[true]}});
  } else {
    expect(JSON.parse(live).auth.accessToken).toBe(mode === 'concurrent' ? 'newer' : SECRET_ACCESS);
    expect(output).toBe(mode === 'expired' ? '{"code":401}' : '');
  }
});

let tmp: string;
const services: CheckinService[] = [];
const samples = new Map<string, import('@cosyee/shared').CodeBuddyCredits>();
class CheckinService extends Service {
  constructor(deps: CheckinServiceDeps) {
    const key = (id: string, generation?: number) => `${deps.file}:${id}:${generation}`;
    super({ ...deps,
      readBalance: (id, generation) => samples.get(key(id, generation)) ?? null,
      observeBalance(id, generation, _at, value) {
        if (value) samples.set(key(id, generation), value);
        return true;
      },
    });
  }
}

beforeEach(() => {
  samples.clear();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-checkin-'));
});

afterEach(async () => {
  for (const s of services.splice(0)) s.stop();
  await scheduler.shutdown();
  vi.useRealTimers();
  expect(path.dirname(tmp)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(tmp)).toMatch(/^cosyee-checkin-/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function track<T extends CheckinService>(s: T): T {
  services.push(s);
  return s;
}

/** 北京时间 YYYY-MM-DD HH:MM:SS 转 UTC 毫秒时间戳 */
function bjMs(y: number, m: number, d: number, hh = 0, mm = 0, ss = 0): number {
  return Date.UTC(y, m - 1, d, hh - 8, mm, ss, 0);
}

function makeAccountDir(
  id: string,
  opts: {
    uid?: string;
    nickname?: string;
    domain?: string;
    accessToken?: string | null;
    expiresAt?: number;
    refreshExpiresAt?: number;
    loggedOut?: boolean;
    noFile?: boolean;
  } = {},
): CheckinAccountSource {
  const dir = path.join(tmp, 'accounts', id);
  fs.mkdirSync(dir, { recursive: true });
  if (!opts.noFile) {
    const file = credFileIn(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        account: {
          uid: opts.uid ?? `uid-${id}`,
          nickname: opts.nickname ?? `用户_${id}`,
          type: 'personal',
        },
        auth: {
          ...(opts.accessToken === null ? {} : { accessToken: opts.accessToken ?? `${SECRET_ACCESS}_${id}` }),
          refreshToken: `${SECRET_REFRESH}_${id}`,
          domain: opts.domain ?? 'www.codebuddy.cn',
          expiresAt: opts.expiresAt ?? bjMs(2099, 1, 1),
          refreshExpiresAt: opts.refreshExpiresAt ?? bjMs(2099, 1, 10),
        },
      }),
    );
    if (opts.loggedOut) {
      fs.writeFileSync(path.join(path.dirname(file), `${CODEBUDDY_CRED_FILE}.logged-out`), '{}');
    }
  }
  return { id, dir, label: '', nickname: opts.nickname ?? null };
}

it('签到余额请求期间同号续期，不把旧请求的余额绑定到新凭据', async () => {
  const acc = makeAccountDir('renew');
  const status = vi.fn(async () => jsonResponse(statusPayload({ today_checked_in: true })));
  const balance = vi.fn(() => {
    makeAccountDir(acc.id, { accessToken: 'renewed' });
    return jsonResponse(balancePayload(73));
  });
  const svc = track(new CheckinService({ listAccounts: () => [acc], balanceGeneration: () => 1,
    file: path.join(tmp, 'checkin.json'), fetch: withBalance(status, balance) }));
  await svc.overview({ refresh: true });
  expect(status).toHaveBeenCalledOnce();
  expect(balance).toHaveBeenCalledOnce();
  expect(balance.mock.results[0].value.bodyUsed).toBe(true);
  expect(svc.currentCredits(acc.id)).toBeNull();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function statusPayload(overrides: Record<string, unknown> = {}) {
  return {
    code: 0,
    msg: 'OK',
    requestId: 'req-status-1',
    data: {
      active: true,
      today_checked_in: false,
      streak_days: 5,
      daily_credit: 100,
      today_credit: 100,
      week_progress: [true, false, false, false, false, false, false],
      total_credits: 500,
      theme_name: 'Buddy加油站',
      season: 10,
      start_time: '2026-09-30 00:00:00',
      end_time: '2026-12-31 23:59:59',
      ...overrides,
    },
  };
}

function claimPayload(overrides: Record<string, unknown> = {}) {
  return {
    code: 0,
    msg: 'OK',
    requestId: 'req-claim-1',
    data: {
      credit: 100,
      streak_days: 6,
      is_streak_day: false,
      ...overrides,
    },
  };
}

function balancePayload(total: string | number = '1755.23000461', plan = '标准版') {
  return {
    code: 0,
    msg: 'OK',
    data: {
      TotalCredits: total,
      SubscriptionPackageName: plan,
      CreditGroups: [{ Kind: 'benefit', CycleRemainCapacity: String(total) }],
    },
  };
}

const BALANCE_URL_PART = '/billing/meter/get-user-resource-summary';
const PACKAGES_URL_PART = '/billing/meter/get-user-resource-';

/** 按 URL 分路由：额度接口走固定响应（不进入原 mock 的调用记录），其余交给原 mock */
function withBalance(
  inner: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  balance: () => Response | Promise<Response> = () => jsonResponse(balancePayload()),
) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(BALANCE_URL_PART)) return balance();
    if (url.includes(PACKAGES_URL_PART)) return jsonResponse({ code: 0, msg: 'OK', data: { Accounts: [], TotalCount: 0 } });
    return inner(input, init);
  };
}

// ───────────── 1. 时间计算与凭据读取 ─────────────

describe('北京时间边界与调度间隔计算', () => {
  it('按北京时间（UTC+8）划分跨日与周几索引', () => {
    const beforeMidnight = Date.UTC(2026, 11, 1, 15, 59, 59); // 北京 2026-12-01 23:59:59（周二）
    const atMidnight = Date.UTC(2026, 11, 1, 16, 0, 0); // 北京 2026-12-02 00:00:00（周三）
    expect(beijingDateKey(beforeMidnight)).toBe('2026-12-01');
    expect(beijingDateKey(atMidnight)).toBe('2026-12-02');
    expect(beijingDayStartMs(beforeMidnight)).toBe(bjMs(2026, 12, 1, 0, 0, 0));
    expect(beijingDayStartMs(atMidnight)).toBe(bjMs(2026, 12, 2, 0, 0, 0));
    expect(beijingWeekdayIndex(beforeMidnight)).toBe(1); // 周二 = 1
    expect(beijingWeekdayIndex(atMidnight)).toBe(2); // 周三 = 2
    expect(beijingWeekdayIndex(bjMs(2026, 11, 30, 12, 0, 0))).toBe(0); // 周一 = 0
    expect(beijingWeekdayIndex(bjMs(2026, 12, 6, 12, 0, 0))).toBe(6); // 周日 = 6
  });

  it('账号间隔严格落在 10–15 分钟，各随机窗口边界正确', () => {
    for (const r of [0, 0.001, 0.5, 0.999999]) {
      const interval = computeAccountIntervalMs(() => r);
      expect(interval).toBeGreaterThanOrEqual(10 * 60_000);
      expect(interval).toBeLessThanOrEqual(15 * 60_000);

      const preClaim = computePreClaimDelayMs(() => r);
      expect(preClaim).toBeGreaterThanOrEqual(2_000);
      expect(preClaim).toBeLessThanOrEqual(5_000);

      const refreshGap = computeRefreshGapMs(() => r);
      expect(refreshGap).toBeGreaterThanOrEqual(300);
      expect(refreshGap).toBeLessThanOrEqual(800);

      const dayStart = bjMs(2026, 12, 1, 0, 0, 0);
      const startAt = computeDayStartMs(dayStart, () => r);
      expect(startAt).toBeGreaterThanOrEqual(bjMs(2026, 12, 1, 8, 0, 0));
      expect(startAt).toBeLessThanOrEqual(bjMs(2026, 12, 1, 10, 0, 0));

      const now = bjMs(2026, 12, 1, 11, 0, 0);
      const late = computeLateStartMs(now, () => r);
      expect(late).toBeGreaterThanOrEqual(now + 2 * 60_000);
      expect(late).toBeLessThanOrEqual(now + 6 * 60_000);
    }
  });

  it('凭据读取区分 ok / unavailable（无文件、.logged-out、缺 token）/ expired', () => {
    const now = bjMs(2026, 12, 1, 9, 0, 0);
    const okAcc = makeAccountDir('ok');
    const noFileAcc = makeAccountDir('nofile', { noFile: true });
    const loggedOutAcc = makeAccountDir('out', { loggedOut: true });
    const noTokenAcc = makeAccountDir('notoken', { accessToken: null });
    const expiredAcc = makeAccountDir('exp', { expiresAt: now - 1000 });
    const refreshExpiredAcc = makeAccountDir('rexp', { refreshExpiresAt: now - 1000 });

    const okRes = readCheckinCredential(okAcc.dir, now);
    expect(okRes.kind).toBe('ok');
    if (okRes.kind === 'ok') {
      const headers = buildWorkbuddyHeaders(okRes);
      expect(Object.keys(headers).sort()).toEqual([
        'Accept',
        'Authorization',
        'Content-Type',
        'User-Agent',
        'X-Client-Platform',
        'X-Client-Product',
        'X-Client-Version',
        'X-Domain',
        'X-User-Id',
      ]);
      expect(headers['X-Client-Version']).toBe('5.11.3');
      expect(headers['X-Client-Platform']).toBe('windows');
      expect(headers['X-Client-Product']).toBe('workbuddy-desktop');
      expect(headers['User-Agent']).toBe('axios/1.16.1');
    }

    expect(readCheckinCredential(noFileAcc.dir, now).kind).toBe('unavailable');
    expect(readCheckinCredential(loggedOutAcc.dir, now).kind).toBe('unavailable');
    expect(readCheckinCredential(noTokenAcc.dir, now).kind).toBe('unavailable');
    expect(readCheckinCredential(expiredAcc.dir, now).kind).toBe('expired');
    expect(readCheckinCredential(refreshExpiredAcc.dir, now).kind).toBe('expired');
  });
});

// ───────────── 2. 核心安全规则：已签跳过、1001 视为已签、失败不重试、token 不泄露 ─────────────

describe('CheckinService 核心行为与安全规则', () => {
  it('虚拟机停机跳过，状态、签到、余额和套餐只走客体，重启不重复签到', async () => {
    const acc = { ...makeAccountDir('guest'), place: 'vm' as const };
    let running = false;
    const host = vi.fn(async () => { throw Error('不能从本机发出'); });
    const guest = vi.fn(withBalance(async input => jsonResponse(String(input) === WORKBUDDY_STATUS_URL
      ? statusPayload({ today_checked_in: false }) : claimPayload())));
    const svc = track(new CheckinService({ listAccounts: () => [acc], file: path.join(tmp, 'checkin.json'),
      now: () => bjMs(2026, 12, 1, 9, 30, 0), hostBlocked: () => '本机出口不可用', fetch: host,
      vmRunning: () => running, vmFetch: (id, url, init) => { expect(id).toBe(acc.id); expect(init?.headers).toBeUndefined(); return guest(url, init); } }));
    await svc.overview({ refresh: true });
    await expect(svc.claim(acc.id)).rejects.toThrow('虚拟机未运行');
    expect(await svc.collectBalance(acc.id)).toBe(false);
    expect(guest).not.toHaveBeenCalled();
    running = true;
    expect((await svc.claim(acc.id)).state).toBe('checked');
    expect(guest.mock.calls.map(([input]) => String(input))).toEqual([
      WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL, WORKBUDDY_BALANCE_URL, expect.stringContaining(PACKAGES_URL_PART), expect.stringContaining(PACKAGES_URL_PART),
    ]);
    running = false;
    expect((await svc.overview({ refresh: true })).accounts[0]).toMatchObject({ state: 'checked', balance: 1755.23 });
    running = true;
    await expect(svc.claim(acc.id)).rejects.toThrow('今日已签到');
    expect(guest).toHaveBeenCalledTimes(5);
    expect(host).not.toHaveBeenCalled();
  });

  it('手动签到：请求头严格匹配，先查状态再立即签到，已签返回 409 且不发请求', async () => {
    const acc = makeAccountDir('a1', { nickname: '拾年' });
    const calls: Array<{ url: string; headers: Record<string, string>; body: string; redirect?: string }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        headers: init?.headers as Record<string, string>,
        body: String(init?.body ?? ''),
        redirect: init?.redirect,
      });
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false }));
      if (url === WORKBUDDY_CLAIM_URL) return jsonResponse(claimPayload({ credit: 100, streak_days: 6 }));
      throw new Error('unexpected url');
    });

    const nowTs = bjMs(2026, 12, 1, 9, 30, 0); // 北京周二（index 1）
    const file = path.join(tmp, 'checkin.json');
    const svc = track(
      new CheckinService({
        listAccounts: () => [acc],
        file,
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        now: () => nowTs,
        sleep: async () => {
          throw new Error('手动签到不应等待');
        },
      }),
    );

    const entry = await svc.claim('a1');
    expect(entry.state).toBe('checked');
    expect(entry.todayCredit).toBe(100);
    expect(entry.streakDays).toBe(6);
    expect(entry.totalCredits).toBe(600);
    expect(entry.weekProgress[1]).toBe(true);
    expect(entry.checkedAt).toBe(nowTs);
    expect(calls.map((c) => c.url)).toEqual([WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL]);
    expect(calls[0]!.body).toBe('{}');
    expect(calls[0]!.redirect).toBe('error');
    expect(Object.keys(calls[0]!.headers).sort()).toEqual([
      'Accept',
      'Authorization',
      'Content-Type',
      'User-Agent',
      'X-Client-Platform',
      'X-Client-Product',
      'X-Client-Version',
      'X-Domain',
      'X-User-Id',
    ]);

    // 再次 claim 直接 409，不发任何网络请求
    const beforeCalls = calls.length;
    await expect(svc.claim('a1')).rejects.toMatchObject({ status: 409, message: '今日已签到' });
    expect(calls.length).toBe(beforeCalls);

    // 持久化文件中不含任何 token
    const rawFile = fs.readFileSync(file, 'utf8');
    expect(rawFile).not.toContain(SECRET_ACCESS);
    expect(rawFile).not.toContain(SECRET_REFRESH);
  });

  it('签到前查状态发现 today_checked_in 为真：直接 409，绝不发 daily-checkin 请求', async () => {
    const acc = makeAccountDir('a1');
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url === WORKBUDDY_STATUS_URL) {
        return jsonResponse(statusPayload({ today_checked_in: true, today_credit: 100, streak_days: 7, total_credits: 700 }));
      }
      throw new Error('不应调用 daily-checkin');
    });

    const svc = track(
      new CheckinService({
        listAccounts: () => [acc],
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        now: () => bjMs(2026, 12, 1, 10, 0, 0),
      }),
    );

    await expect(svc.claim('a1')).rejects.toMatchObject({ status: 409, message: '今日已签到' });
    expect(urls).toEqual([WORKBUDDY_STATUS_URL]);

    const ov = await svc.overview();
    expect(ov.accounts[0]!.state).toBe('checked');
    expect(ov.accounts[0]!.todayCredit).toBe(100);
    expect(ov.todayCredit).toBe(100);

    // 再次 claim 命中缓存，不再发任何请求
    await expect(svc.claim('a1')).rejects.toMatchObject({ status: 409, message: '今日已签到' });
    expect(urls).toEqual([WORKBUDDY_STATUS_URL]);
  });

  it('业务码 1001 视为已签；后续再次 claim 直接返回 409 不发请求', async () => {
    const acc = makeAccountDir('a1');
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false, streak_days: 4, total_credits: 400 }));
      if (url === WORKBUDDY_CLAIM_URL) return jsonResponse({ code: 1001, msg: '今日已领', data: null });
      throw new Error('unexpected');
    });

    const svc = track(
      new CheckinService({
        listAccounts: () => [acc],
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        now: () => bjMs(2026, 12, 1, 10, 0, 0),
      }),
    );

    const entry = await svc.claim('a1');
    expect(entry.state).toBe('checked');
    expect(entry.todayCredit).toBe(100);
    expect(urls).toEqual([WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL]);

    // 再次 claim 直接 409 且不发请求
    await expect(svc.claim('a1')).rejects.toMatchObject({ status: 409, message: '今日已签到' });
    expect(urls).toEqual([WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL]);
  });

  it('token 绝不出现在返回值、错误信息和持久化文件里（即便上游报错回显了 token）', async () => {
    const acc = makeAccountDir('a1');
    const token = `${SECRET_ACCESS}_a1`;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false }));
      return jsonResponse({ code: 5000, msg: `invalid Bearer ${token} raw=${token}`, data: null });
    });

    const file = path.join(tmp, 'checkin.json');
    const svc = track(
      new CheckinService({
        listAccounts: () => [acc],
        file,
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        now: () => bjMs(2026, 12, 1, 10, 0, 0),
      }),
    );

    let caught: unknown;
    try {
      await svc.claim('a1');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(502);
    expect((caught as HttpError).message).not.toContain(token);
    expect((caught as HttpError).message).not.toContain(SECRET_ACCESS);

    const ovJson = JSON.stringify(await svc.overview());
    expect(ovJson).not.toContain(token);
    expect(ovJson).not.toContain(SECRET_ACCESS);
    expect(ovJson).not.toContain(SECRET_REFRESH);

    const disk = fs.readFileSync(file, 'utf8');
    expect(disk).not.toContain(token);
    expect(disk).not.toContain(SECRET_ACCESS);
    expect(disk).not.toContain(SECRET_REFRESH);
  });

  it('同账号并发 claim 加锁：仅发一次签到请求，第二个返回 409，进行中状态为 signing', async () => {
    const acc = makeAccountDir('a1');
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((r) => {
      releaseStatus = r;
    });
    let statusCalls = 0;
    let claimCalls = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === WORKBUDDY_STATUS_URL) {
        statusCalls++;
        await statusGate;
        return jsonResponse(statusPayload({ today_checked_in: false }));
      }
      if (url === WORKBUDDY_CLAIM_URL) {
        claimCalls++;
        return jsonResponse(claimPayload());
      }
      throw new Error('unexpected');
    });

    const svc = track(
      new CheckinService({
        listAccounts: () => [acc],
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        now: () => bjMs(2026, 12, 1, 10, 0, 0),
      }),
    );

    const p1 = svc.claim('a1');
    const p2 = svc.claim('a1');

    // 等待 p1 进入 signing
    await Promise.resolve();
    const midOverview = await svc.overview();
    expect(midOverview.accounts[0]!.state).toBe('signing');

    releaseStatus();
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('rejected');
    expect((r2 as PromiseRejectedResult).reason).toMatchObject({ status: 409, message: '今日已签到' });
    expect(statusCalls).toBe(1);
    expect(claimCalls).toBe(1);
  });

  it('refresh=1 顺序查状态（间隔 300–800ms），60 秒内节流命中缓存，跳过 unavailable/expired', async () => {
    const a1 = makeAccountDir('a1');
    const a2 = makeAccountDir('a2');
    const a3 = makeAccountDir('a3', { loggedOut: true });
    let nowTs = bjMs(2026, 12, 1, 10, 0, 0);
    const sleeps: number[] = [];
    const fetchedUids: string[] = [];

    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      fetchedUids.push(headers['X-User-Id']!);
      return jsonResponse(statusPayload({ today_checked_in: false, total_credits: 300 }));
    });

    const svc = track(
      new CheckinService({
        listAccounts: () => [a1, a2, a3],
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        now: () => nowTs,
        random: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    );

    // 不带 refresh 不发网络请求
    const cached = await svc.overview();
    expect(fetchedUids).toEqual([]);
    expect(cached.accounts.find((x) => x.id === 'a3')!.state).toBe('unavailable');

    // 带 refresh=1 顺序查 a1、a2，跳过 a3；中间随机等 300–800ms
    const r1 = await svc.overview({ refresh: true });
    expect(fetchedUids).toEqual(['uid-a1', 'uid-a2']);
    expect(sleeps.length).toBe(1);
    expect(sleeps[0]!).toBeGreaterThanOrEqual(300);
    expect(sleeps[0]!).toBeLessThanOrEqual(800);
    expect(r1.activity?.themeName).toBe('Buddy加油站');
    expect(r1.totalCredits).toBe(600);
    expect(r1.todayCredit).toBe(0); // today_checked_in=false，今日已领为 0

    // 30 秒内再次 refresh=1 命中节流，不再请求
    nowTs += 30_000;
    await svc.overview({ refresh: true });
    expect(fetchedUids).toEqual(['uid-a1', 'uid-a2']);

    // 超过 60 秒后再次 refresh=1 才会重新查询
    nowTs += 31_000;
    await svc.overview({ refresh: true });
    expect(fetchedUids).toEqual(['uid-a1', 'uid-a2', 'uid-a1', 'uid-a2']);
  });
});

// ───────────── 3. 自动调度：失败不重试、10–15 分钟间隔、重启约束、北京时间跨日 ─────────────

describe('CheckinService 自动调度与重启安全', () => {
  it('按随机窗口启动、每账号查状态→等 2–5s→签到，账号间隔 10–15 分钟，已签账号跳过不发签到', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    const startTs = bjMs(2026, 12, 1, 7, 30, 0); // 北京 07:30（早于 08:00–10:00 窗口）
    vi.setSystemTime(startTs);

    const a1 = makeAccountDir('a1');
    const a2 = makeAccountDir('a2');
    const events: Array<{ at: number; url: string; uid: string }> = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const uid = (init?.headers as Record<string, string>)['X-User-Id']!;
      events.push({ at: Date.now(), url, uid });
      if (url === WORKBUDDY_STATUS_URL) {
        // 第一个账号模拟未签，第二个账号模拟已在别处签过
        const checked = uid === 'uid-a2';
        return jsonResponse(statusPayload({ today_checked_in: checked }));
      }
      if (url === WORKBUDDY_CLAIM_URL) return jsonResponse(claimPayload());
      throw new Error('unexpected');
    });

    // random 固定 0.5：窗口起点 09:00，preClaim=3500ms，账号间隔=12.5 分钟
    const svc = track(
      new CheckinService({
        listAccounts: () => [a1, a2],
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        random: () => 0.5,
      }),
    );

    svc.start();
    const nr1 = svc.nextRun();
    expect(nr1).not.toBeNull();
    expect(nr1!.at).toBe(bjMs(2026, 12, 1, 9, 0, 0));

    // 推进到 09:00:00（刚好触发第一个账号查状态）
    await vi.advanceTimersByTimeAsync(90 * 60_000);
    // 推进 4 秒完成 2–5 秒等待并执行签到
    await vi.advanceTimersByTimeAsync(4_000);

    const firstEvents = events.filter((e) => e.uid === `uid-${nr1!.accountId}`);
    expect(firstEvents.length).toBeGreaterThanOrEqual(1);
    if (nr1!.accountId === 'a1') {
      expect(firstEvents.map((e) => e.url)).toEqual([WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL]);
      const gap = firstEvents[1]!.at - firstEvents[0]!.at;
      expect(gap).toBeGreaterThanOrEqual(2_000);
      expect(gap).toBeLessThanOrEqual(5_000);
    } else {
      // a2 状态已签 → 绝不发 daily-checkin
      expect(firstEvents.map((e) => e.url)).toEqual([WORKBUDDY_STATUS_URL]);
    }

    // 第二个账号应排在 10–15 分钟之后
    const nr2 = svc.nextRun();
    expect(nr2).not.toBeNull();
    expect(nr2!.accountId).not.toBe(nr1!.accountId);
    const interGap = nr2!.at - Date.now();
    expect(interGap).toBeGreaterThanOrEqual(10 * 60_000 - 10_000);
    expect(interGap).toBeLessThanOrEqual(15 * 60_000);

    // 推进到第二个账号完成
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const a2Events = events.filter((e) => e.uid === 'uid-a2');
    expect(a2Events.map((e) => e.url)).toEqual([WORKBUDDY_STATUS_URL]); // 已签不发 daily-checkin
    expect(svc.nextRun()).toBeNull(); // 今日全部完成
  });

  it('没选直连的账号：不查状态和余额、不能手动签到、不进自动队列；选了以后照常', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    vi.setSystemTime(bjMs(2026, 12, 1, 7, 30));
    const ready = new Set(['a2']);
    const uids: string[] = [];
    const f = async (input: string | URL | Request, init?: RequestInit) => {
      uids.push((init?.headers as Record<string, string>)['X-User-Id']!);
      const url = String(input);
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload());
      if (url === WORKBUDDY_CLAIM_URL) return jsonResponse(claimPayload());
      if (url.includes(BALANCE_URL_PART)) return jsonResponse(balancePayload());
      return jsonResponse({ code: 0, msg: 'OK', data: { Accounts: [], TotalCount: 0 } });
    };
    const accounts = [makeAccountDir('a1'), makeAccountDir('a2')];
    const svc = track(new CheckinService({
      listAccounts: () => accounts,
      hostBlocked: (id) => ready.has(id) ? undefined : '请先到「虚拟机与网络」给这个账号选择直连',
      file: path.join(tmp, 'checkin.json'),
      fetch: f as unknown as typeof fetch,
      random: () => 0.5,
      sleep: async () => {},
    }));
    svc.start();
    expect(svc.nextRun()?.accountId).toBe('a2');
    await expect(svc.claim('a1')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('选择直连') });
    expect(await svc.collectBalance('a1')).toBe(false);
    await svc.overview({ refresh: true });
    await vi.advanceTimersByTimeAsync(6 * 3600_000);
    expect(uids).toContain('uid-a2');
    expect(uids).not.toContain('uid-a1');
    expect(svc.nextRun()).toBeNull();

    ready.add('a1');
    expect((await svc.claim('a1')).state).toBe('checked');
    expect(uids).toContain('uid-a1');
  });

  it('虚拟机停机时只调度本机，刷新总览不把客体凭据异常写成签到记录', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    vi.setSystemTime(bjMs(2026, 12, 1, 7, 30));
    const guest = { ...makeAccountDir('guest'), place: 'vm' as const };
    const expired = { ...makeAccountDir('expired', { expiresAt: Date.now() - 1 }), place: 'vm' as const };
    const host = makeAccountDir('host');
    const file = path.join(tmp, 'checkin.json');
    const vmFetch = vi.fn();
    const local = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)['X-User-Id']).toBe('uid-host');
      return jsonResponse(String(url) === WORKBUDDY_STATUS_URL ? statusPayload({ today_checked_in: false }) : claimPayload());
    });
    const svc = track(new CheckinService({ listAccounts: () => [guest, expired, host], file,
      vmRunning: () => false, vmFetch, fetch: withBalance(local), random: () => 0.99 }));
    svc.start();
    expect(svc.nextRun()?.accountId).toBe(host.id);
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 6_000);
    expect(svc.nextRun()).toBeNull();
    await svc.overview({ refresh: true });
    expect(vmFetch).not.toHaveBeenCalled();
    expect(local.mock.calls.map(([url]) => url)).toEqual([WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL]);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).accounts;
    expect(saved.host.state).toBe('checked');
    expect(saved.guest).toBeUndefined();
    expect(saved.expired).toBeUndefined();
  });

  it('本机自动签到等待期间换代，不提交也不记失败', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    vi.setSystemTime(bjMs(2026, 12, 1, 7, 30));
    const acc = { ...makeAccountDir('a1'), place: 'host' as const };
    let generation = 1;
    const fetch = vi.fn(async (url: string | URL | Request) => jsonResponse(String(url) === WORKBUDDY_STATUS_URL
      ? statusPayload({ today_checked_in: false }) : claimPayload()));
    const svc = track(new CheckinService({ listAccounts: () => [acc], file: path.join(tmp, 'checkin.json'),
      fetch, random: () => 0.99, balanceGeneration: () => generation }));
    svc.start();
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 500);
    expect(fetch).toHaveBeenCalledOnce();
    generation++;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([WORKBUDDY_STATUS_URL]);
    expect((await svc.overview()).accounts[0]?.state).toBe('unchecked');
  });

  it.each(['换代', '换位置'])('虚拟机自动签到等待期间%s，不再用旧凭据提交', async change => {
    vi.useFakeTimers();
    scheduler.startForTest();
    vi.setSystemTime(bjMs(2026, 12, 1, 7, 30));
    let acc: CheckinAccountSource = { ...makeAccountDir('a1'), place: 'vm' };
    let generation = 1;
    const local = vi.fn();
    const vmFetch = vi.fn(async (_id: string, url: string) => jsonResponse(url === WORKBUDDY_STATUS_URL
      ? statusPayload({ today_checked_in: false }) : claimPayload()));
    const svc = track(new CheckinService({ listAccounts: () => [acc], file: path.join(tmp, 'checkin.json'),
      vmRunning: () => true, vmFetch, fetch: local, random: () => 0.99, balanceGeneration: () => generation }));
    svc.start();
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 500);
    expect(vmFetch).toHaveBeenCalledOnce();
    if (change === '换代') generation++;
    else acc = { ...acc, place: 'host' };
    await vi.advanceTimersByTimeAsync(6_000);
    expect(vmFetch.mock.calls.map(([, url]) => url)).toEqual([WORKBUDDY_STATUS_URL]);
    expect(local).not.toHaveBeenCalled();
    expect((await svc.overview()).accounts[0]?.state).toBe('unchecked');
  });

  it.each(['状态', '签到'])('虚拟机自动%s请求返回时换代，不记旧结果也不查余额', async stage => {
    vi.useFakeTimers();
    scheduler.startForTest();
    vi.setSystemTime(bjMs(2026, 12, 1, 7, 30));
    const acc = { ...makeAccountDir('a1'), place: 'vm' as const };
    let generation = 1;
    const vmFetch = vi.fn(async (_id: string, url: string) => {
      if (url === WORKBUDDY_STATUS_URL && stage === '签到') return jsonResponse(statusPayload({ today_checked_in: false }));
      generation++;
      return jsonResponse(stage === '状态' ? statusPayload({ today_checked_in: true }) : claimPayload());
    });
    const svc = track(new CheckinService({ listAccounts: () => [acc], file: path.join(tmp, 'checkin.json'),
      vmRunning: () => true, vmFetch, fetch: vi.fn(), random: () => 0.99, balanceGeneration: () => generation }));
    svc.start();
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 6_000);
    expect(vmFetch).toHaveBeenCalledTimes(stage === '状态' ? 1 : 2);
    expect((await svc.overview()).accounts[0]?.state).toBe('unchecked');
  });

  it.each(['状态', '签到', '余额'])('虚拟机%s请求中换代或换位置，旧结果不写入', async stage => {
    const file = path.join(tmp, 'checkin.json');
    let acc: CheckinAccountSource = { ...makeAccountDir('a1'), place: 'vm' };
    let generation = 1;
    const local = vi.fn();
    const remote = withBalance(async url => {
      if (String(url) === WORKBUDDY_STATUS_URL) {
        if (stage === '状态') generation++;
        return jsonResponse(statusPayload({ today_checked_in: stage === '状态' }));
      }
      generation++;
      return jsonResponse(claimPayload());
    }, () => {
      acc = { ...acc, place: 'host' };
      return jsonResponse(balancePayload(30));
    });
    const svc = track(new CheckinService({ listAccounts: () => [acc], file, fetch: local, vmRunning: () => true,
      placeOf: () => acc.place, vmFetch: (_, url, init) => remote(url, init), balanceGeneration: () => generation }));
    if (stage === '余额') expect(await svc.collectBalance(acc.id)).toBe(false);
    else if (stage === '状态') await svc.overview({ refresh: true });
    else await expect(svc.claim(acc.id)).rejects.toThrow('账号已变化');
    expect((await svc.overview()).accounts[0]?.state).toBe('unchecked');
    expect(svc.currentCredits(acc.id)).toBeNull();
    expect(local).not.toHaveBeenCalled();
  });

  it('虚拟机启动后重排自动签到，停机再启动不重复提交', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    vi.setSystemTime(bjMs(2026, 12, 1, 7, 30));
    const acc = { ...makeAccountDir('a1'), place: 'vm' as const };
    let running = false, change = () => {};
    const off = vi.fn(), host = vi.fn();
    const inner = vi.fn(async (url: string | URL | Request) => jsonResponse(String(url) === WORKBUDDY_STATUS_URL
      ? statusPayload({ today_checked_in: false }) : claimPayload()));
    const fetch = withBalance(inner);
    const svc = track(new CheckinService({
      listAccounts: () => [acc], file: path.join(tmp, 'checkin.json'), fetch: host,
      vmRunning: () => running, onVmChange: cb => { change = cb; return off; },
      vmFetch: (_, url, init) => fetch(url, init), random: () => 0.99,
    }));
    svc.start();
    expect(svc.nextRun()).toBeNull();
    running = true; change();
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 6_000);
    running = false; change(); running = true; change();
    expect(svc.nextRun()).toBeNull();
    expect(inner.mock.calls.map(([url]) => String(url))).toEqual([WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL]);
    expect(host).not.toHaveBeenCalled();
    svc.stop();
    expect(off).toHaveBeenCalledOnce();
  });

  it.each([true, false])('自动流程（已签=%s）：状态查询期间换代不再附带查旧余额，同代正常更新', async (checked) => {
    vi.useFakeTimers();
    scheduler.startForTest();
    vi.setSystemTime(bjMs(2026, 12, 1, 7, 30));
    const accounts = [makeAccountDir('a1'), makeAccountDir('a2')];
    let generation = 1;
    const balance = vi.fn(() => jsonResponse(balancePayload(30)));
    const inner = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === WORKBUDDY_STATUS_URL) {
        generation = 2;
        return jsonResponse(statusPayload({ today_checked_in: checked }));
      }
      return jsonResponse(claimPayload());
    });
    const svc = track(new CheckinService({
      listAccounts: () => accounts,
      balanceGeneration: () => generation,
      file: path.join(tmp, 'checkin.json'),
      fetch: withBalance(inner, balance),
      random: () => 0.99,
    }));
    svc.start();
    expect(svc.nextRun()?.accountId).toBe('a1');
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 6_000);
    expect(svc.currentCredits('a1')).toBeNull();
    expect(balance).not.toHaveBeenCalled();
    expect(svc.nextRun()?.accountId).toBe('a2');
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 6_000);
    expect(svc.currentCredits('a2')?.credits).toBe(30);
    expect(balance).toHaveBeenCalledTimes(1);
    const urls = () => inner.mock.calls.map(([url]) => String(url));
    const sameGeneration = checked ? [WORKBUDDY_STATUS_URL] : [WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL];
    expect(urls()).toEqual([WORKBUDDY_STATUS_URL, ...sameGeneration]);
    expect(svc.nextRun()?.accountId).toBe('a1');
    await vi.advanceTimersByTimeAsync(svc.nextRun()!.at - Date.now() + 6_000);
    expect(urls()).toEqual([WORKBUDDY_STATUS_URL, ...sameGeneration, ...sameGeneration]);
    expect(svc.currentCredits('a1')?.credits).toBe(30);
    expect(balance).toHaveBeenCalledTimes(2);
    expect(svc.nextRun()).toBeNull();
  });

  it('自动签到失败绝不自动重试；重启后遵守 10 分钟间隔约束且不重复已签/已失败账号', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    const startTs = bjMs(2026, 12, 1, 11, 0, 0); // 已过 08:00–10:00 窗口
    vi.setSystemTime(startTs);

    const a1 = makeAccountDir('a1');
    const a2 = makeAccountDir('a2');
    const file = path.join(tmp, 'checkin.json');
    const calls: Array<{ uid: string; url: string; at: number }> = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const uid = (init?.headers as Record<string, string>)['X-User-Id']!;
      calls.push({ uid, url, at: Date.now() });
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false }));
      // 第一个触发的账号失败（1002）
      if (uid === 'uid-a1') return jsonResponse({ code: 1002, msg: 'not eligible', data: null });
      return jsonResponse(claimPayload());
    });

    // random = 0 → shuffle 把 a1 放前面? Fisher-Yates i=1,j=0 交换 [a1,a2]→[a2,a1];
    // random = 0.99 → j=1 不交换，顺序保持 [a1, a2]！
    const svc1 = track(
      new CheckinService({
        listAccounts: () => [a1, a2],
        file,
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        random: () => 0.99,
      }),
    );
    svc1.start();

    const firstRun = svc1.nextRun()!;
    expect(firstRun.accountId).toBe('a1');
    // 已过开始时间 → 启动后 2–6 分钟开始
    expect(firstRun.at - startTs).toBeGreaterThanOrEqual(2 * 60_000);
    expect(firstRun.at - startTs).toBeLessThanOrEqual(6 * 60_000);

    // 推进到 a1 执行并失败
    await vi.advanceTimersByTimeAsync(firstRun.at - startTs + 6_000);
    const a1RunAt = calls[calls.length - 1]!.at;
    const ov1 = await svc1.overview();
    expect(ov1.accounts.find((x) => x.id === 'a1')!.state).toBe('failed');
    expect(ov1.accounts.find((x) => x.id === 'a1')!.error).toBe('不符合签到条件');

    // 模拟 3 分钟后服务重启
    svc1.stop();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    const restartAt = Date.now();

    const svc2 = track(
      new CheckinService({
        listAccounts: () => [a1, a2],
        file,
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        random: () => 0, // late start 仅 2 分钟（restartAt + 2m < a1RunAt + 10m），应被重启间隔约束推迟！
      }),
    );
    svc2.start();

    const afterRestartRun = svc2.nextRun()!;
    // a1 已失败不再碰，直接排 a2
    expect(afterRestartRun.accountId).toBe('a2');
    // 距上次自动签到至少 10 分钟
    expect(afterRestartRun.at).toBeGreaterThanOrEqual(a1RunAt + ACCOUNT_INTERVAL_MIN_MS);
    expect(afterRestartRun.at).toBeGreaterThan(restartAt + 2 * 60_000);

    // 推进到当天结束前（再过 2 小时）：a2 完成签到，a1 绝不再被自动重试
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(calls.filter((c) => c.uid === 'uid-a1' && c.url === WORKBUDDY_CLAIM_URL).length).toBe(1);
    expect(calls.filter((c) => c.uid === 'uid-a2' && c.url === WORKBUDDY_CLAIM_URL).length).toBe(1);
    expect(svc2.nextRun()).toBeNull();

    // 手动仍可点 a1（且不受自动间隔约束）
    const recoverFetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false }));
      return jsonResponse(claimPayload());
    });
    const svc3 = track(
      new CheckinService({
        listAccounts: () => [a1, a2],
        file,
        fetch: withBalance(recoverFetch) as unknown as typeof fetch,
      }),
    );
    const manualRes = await svc3.claim('a1');
    expect(manualRes.state).toBe('checked');
  });

  it('北京时间跨日后：昨日已签与昨日失败状态全部重置，次日 08:00–10:00 重新调度', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    const day1Late = bjMs(2026, 12, 1, 23, 50, 0);
    vi.setSystemTime(day1Late);

    const a1 = makeAccountDir('a1');
    const a2 = makeAccountDir('a2');
    let day = 1;
    const claimCalls: Array<{ day: number; uid: string }> = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const uid = (init?.headers as Record<string, string>)['X-User-Id']!;
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false }));
      claimCalls.push({ day, uid });
      if (day === 1 && uid === 'uid-a2') return jsonResponse({ code: 1002, msg: 'fail day 1', data: null });
      return jsonResponse(claimPayload());
    });

    const svc = track(
      new CheckinService({
        listAccounts: () => [a1, a2],
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        random: () => 0.5,
      }),
    );

    // 第 1 天：a1 手动签到成功，a2 手动签到失败
    await svc.claim('a1');
    await expect(svc.claim('a2')).rejects.toMatchObject({ status: 502 });
    svc.start();
    // 第 1 天两个账号都已处理（一个 checked、一个 failed），今日无 nextRun
    expect(svc.nextRun()).toBeNull();

    // 推进 11 分钟 → 跨过北京时间 00:00 进入 2026-12-02 00:01
    day = 2;
    await vi.advanceTimersByTimeAsync(11 * 60_000);

    const day2Overview = await svc.overview();
    expect(day2Overview.accounts.find((x) => x.id === 'a1')!.state).toBe('unchecked');
    expect(day2Overview.accounts.find((x) => x.id === 'a1')!.todayCredit).toBe(0);
    expect(day2Overview.accounts.find((x) => x.id === 'a2')!.state).toBe('unchecked');
    expect(day2Overview.accounts.find((x) => x.id === 'a2')!.error).toBeUndefined();
    expect(day2Overview.nextRun).not.toBeNull();
    expect(day2Overview.nextRun!.at).toBeGreaterThanOrEqual(bjMs(2026, 12, 2, 8, 0, 0));
    expect(day2Overview.nextRun!.at).toBeLessThanOrEqual(bjMs(2026, 12, 2, 10, 0, 0));

    // 第 2 天两个账号均可再次签到
    await svc.claim('a1');
    await svc.claim('a2');
    expect(claimCalls.filter((c) => c.day === 2).map((c) => c.uid).sort()).toEqual(['uid-a1', 'uid-a2']);
  });

  it('自动签到 1001 视为已签；HTTP 401 标为 expired；手动签到或关闭 auto 立即更新 nextRun', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    const startTs = bjMs(2026, 12, 1, 7, 30, 0);
    vi.setSystemTime(startTs);

    const a1 = makeAccountDir('a1');
    const a2 = makeAccountDir('a2');
    const a3 = makeAccountDir('a3');
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const uid = (init?.headers as Record<string, string>)['X-User-Id']!;
      if (uid === 'uid-a2') return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false }));
      if (uid === 'uid-a3') return jsonResponse({ code: 1001, msg: '今日已领', data: null });
      return jsonResponse(claimPayload());
    });

    // random = 0.99 保持队列顺序 [a1, a2, a3]
    const svc = track(
      new CheckinService({
        listAccounts: () => [a1, a2, a3],
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        random: () => 0.99,
      }),
    );
    svc.start();
    expect(svc.nextRun()?.accountId).toBe('a1');

    // 手动签到 a1 后，nextRun 立即推进到 a2（当天自动流程跳过 a1）
    await svc.claim('a1');
    expect(svc.nextRun()?.accountId).toBe('a2');

    // 推进到 a2 执行 → 收到 HTTP 401 → 标为 expired（"登录已过期"）
    const a2At = svc.nextRun()!.at;
    await vi.advanceTimersByTimeAsync(a2At - Date.now() + 1_000);
    const ovMid = await svc.overview();
    expect(ovMid.accounts.find((x) => x.id === 'a2')).toMatchObject({ state: 'expired', error: '登录已过期' });
    expect(svc.nextRun()?.accountId).toBe('a3');

    // 推进到 a3 执行 → 1001 视为已签
    const a3At = svc.nextRun()!.at;
    await vi.advanceTimersByTimeAsync(a3At - Date.now() + 6_000);
    const ovEnd = await svc.overview();
    expect(ovEnd.accounts.find((x) => x.id === 'a3')?.state).toBe('checked');
    expect(svc.nextRun()).toBeNull();
  });
});

// ───────────── 4. HTTP 路由契约测试 ─────────────

describe('HTTP 路由 /api/checkin*', () => {
  const stores = new TestStores();
  afterEach(async () => {
    try { await stores.close(); } finally { vi.unstubAllEnvs(); }
  });

  async function startHttpServer(svc: CheckinService) {
    // 合成凭据在 tmp/accounts，不能让新装检查把它当作待迁移的账号根。
    const stateDir = path.join(tmp, 'state');
    stubFixtureHome(stateDir);
    const file = path.join(stateDir, 'state.json');
    const initial = stores.track(new StateStore(file));
    expect(initial.accountDb.revision).toBe(1);
    const migrationId = initial.accountDb.migrationId;
    await stores.close();
    const store = stores.track(new StateStore(file));
    expect(store.accountDb.migrationId).toBe(migrationId);
    expect(store.accountDb.revision).toBe(1);
    const workspaces = new Workspaces(store);
    const pins = new Pins(store);
    const dots = new DotState(store);
    const trash = new Trash(store, dots, pins);
    const sessions = testSessions(dots);
    onTestFinished(() => sessions.transcripts.titles.close());
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins });
    const previews = new Previews();
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: 'test',
      webDist: null,
      workspaces,
      sessions,
      manager,
      pricing: { table: () => ({ fetchedAt: 0, source: 'builtin', models: [] }) },
      store,
      previews,
      pins,
      trash,
      checkin: svc,
    });
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    return {
      base,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('GET /api/checkin、POST /api/checkin/auto、POST /api/checkin/claim 契约与动态账号变化', async () => {
    const a1 = makeAccountDir('a1', { nickname: '账号一' });
    const a2 = makeAccountDir('a2', { nickname: '账号二' });
    let list: CheckinAccountSource[] = [a1];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const uid = (init?.headers as Record<string, string>)['X-User-Id']!;
      if (url === WORKBUDDY_STATUS_URL) return jsonResponse(statusPayload({ today_checked_in: false }));
      if (uid === 'uid-a2') return jsonResponse({ code: 1003, msg: 'ended', data: null });
      return jsonResponse(claimPayload());
    });

    const svc = track(
      new CheckinService({
        listAccounts: () => list,
        file: path.join(tmp, 'checkin.json'),
        fetch: withBalance(fetchMock) as unknown as typeof fetch,
        now: () => bjMs(2026, 12, 1, 9, 0, 0),
        sleep: async () => {},
      }),
    );

    const srv = await startHttpServer(svc);
    try {
      // 1) GET /api/checkin?refresh=1
      const r1 = await fetch(`${srv.base}/api/checkin?refresh=1`);
      expect(r1.status).toBe(200);
      const ov1 = (await r1.json()) as Record<string, unknown>;
      expect(Object.keys(ov1).sort()).toEqual([
        'accounts',
        'activity',
        'balance',
        'balanceToday',
        'balanceYesterday',
        'nextRun',
        'refreshedAt',
        'todayCredit',
        'totalCredits',
      ]);
      expect(ov1.activity).toEqual({
        active: true,
        themeName: 'Buddy加油站',
        season: 10,
        endTime: '2026-12-31 23:59:59',
        dailyCredit: 100,
      });

      // 2) POST /api/checkin/auto
      const rAutoBad = await fetch(`${srv.base}/api/checkin/auto`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'a1', auto: 'yes' }),
      });
      expect(rAutoBad.status).toBe(400);

      const rAuto = await fetch(`${srv.base}/api/checkin/auto`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'a1', auto: false }),
      });
      expect(rAuto.status).toBe(200);
      expect(await rAuto.json()).toEqual({ ok: true });

      // 3) 动态新增账号 a2（默认 auto=true）
      list = [a1, a2];
      const ov2 = (await (await fetch(`${srv.base}/api/checkin`)).json()) as {
        accounts: Array<{ id: string; auto: boolean }>;
      };
      expect(ov2.accounts.map((x) => ({ id: x.id, auto: x.auto }))).toEqual([
        { id: 'a1', auto: false },
        { id: 'a2', auto: true },
      ]);

      // 4) POST /api/checkin/claim 成功 → 200；重复 → 409；失败 → 502 带中文原因
      const rClaim1 = await fetch(`${srv.base}/api/checkin/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'a1' }),
      });
      expect(rClaim1.status).toBe(200);
      const claimed = (await rClaim1.json()) as { id: string; state: string; todayCredit: number };
      expect(claimed.id).toBe('a1');
      expect(claimed.state).toBe('checked');
      expect(claimed.todayCredit).toBe(100);

      const rClaimDup = await fetch(`${srv.base}/api/checkin/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'a1' }),
      });
      expect(rClaimDup.status).toBe(409);
      expect(await rClaimDup.json()).toEqual({ error: '今日已签到' });

      const rClaimFail = await fetch(`${srv.base}/api/checkin/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'a2' }),
      });
      expect(rClaimFail.status).toBe(502);
      expect(await rClaimFail.json()).toEqual({ error: '签到活动已结束' });
    } finally {
      await srv.close();
    }
  });
});

describe('额度（剩余积分）查询与按天变化', () => {
  const okCred = { kind: 'ok', accessToken: 'tk', uid: 'u1', domain: 'd.example', nickname: 'n' } as const;
  const statusOnly = async () => jsonResponse(statusPayload({ today_checked_in: true }));

  it('fetchWorkbuddyBalance：请求 /billing/meter 无 v2 前缀，解析字符串小数与套餐名', async () => {
    let seenUrl = '';
    const f = vi.fn(async (input: string | URL | Request) => {
      seenUrl = String(input);
      return jsonResponse(balancePayload('1755.23000461', '标准版'));
    });
    const r = await fetchWorkbuddyBalance(okCred, { fetch: f as unknown as typeof fetch });
    expect(seenUrl).toBe(WORKBUDDY_BALANCE_URL);
    expect(seenUrl).not.toContain('/v2/');
    expect(r.balance).toBeCloseTo(1755.23, 5);
    expect(r.planName).toBe('标准 版');
    for (const bad of ['abc', '-1', '', null]) {
      const g = async () => jsonResponse(balancePayload(bad as unknown as string));
      await expect(fetchWorkbuddyBalance(okCred, { fetch: g as unknown as typeof fetch })).rejects.toMatchObject({
        kind: 'failed',
      });
    }
  });

  it('余额请求失败（含 401）不影响签到与账号状态', async () => {
    const acc = makeAccountDir('a1');
    for (const failing of [() => jsonResponse({}, 401), () => jsonResponse({ code: 5, msg: 'x' }, 500)]) {
      const svc = track(
        new CheckinService({
          listAccounts: () => [acc],
          file: path.join(tmp, `c-${Math.random()}.json`),
          fetch: withBalance(statusOnly, failing) as unknown as typeof fetch,
          now: () => bjMs(2026, 12, 1, 9, 0, 0),
          sleep: async () => {},
        }),
      );
      const ov = await svc.overview({ refresh: true });
      expect(ov.accounts[0]!.state).toBe('checked');
      expect(ov.accounts[0]!.balance).toBeUndefined();
      expect(ov.balance).toBeNull();
      expect(ov.balanceToday).toBeNull();
    }
  });

  it('跨日 change：无昨日记录用当日 last-first，有昨日记录用 last(d)-last(d-1)；overview 求和；持久化后重载', async () => {
    const a1 = makeAccountDir('a1');
    const a2 = makeAccountDir('a2');
    const file = path.join(tmp, 'checkin.json');
    let now = bjMs(2026, 12, 1, 9, 0, 0);
    const bal: Record<string, string> = { 'uid-a1': '100', 'uid-a2': '50' };
    const f = async (input: string | URL | Request, init?: RequestInit) => {
      const uid = (init?.headers as Record<string, string>)['X-User-Id']!;
      if (String(input).includes(BALANCE_URL_PART)) return jsonResponse(balancePayload(bal[uid]!, '体验版'));
      return jsonResponse(statusPayload({ today_checked_in: true }));
    };
    const mk = () =>
      track(
        new CheckinService({
          listAccounts: () => [a1, a2],
          file,
          fetch: f as unknown as typeof fetch,
          now: () => now,
          random: () => 0,
          sleep: async () => {},
        }),
      );
    const svc = mk();
    let ov = await svc.overview({ refresh: true });
    expect(ov.balance).toBe(150);
    expect(ov.accounts[0]!.planName).toBe('体验版');
    expect(ov.accounts[0]!.balanceToday).toBe(0);
    expect(ov.balanceToday).toBe(0);
    expect(ov.balanceYesterday).toBeNull();

    // 当天内消耗：a1 100 -> 90.555（无昨日记录：last-first = -9.45）
    now = bjMs(2026, 12, 1, 15, 0, 0) + 120_000;
    bal['uid-a1'] = '90.555';
    ov = await svc.overview({ refresh: true });
    expect(ov.accounts[0]!.balance).toBe(90.56);
    expect(ov.accounts[0]!.balanceToday).toBe(-9.44);
    expect(ov.accounts[1]!.balanceToday).toBe(0);
    expect(ov.balanceToday).toBe(-9.44);

    // 次日：今日变化 = last(today)-last(yesterday)；昨日无更早记录 = last-first
    now = bjMs(2026, 12, 2, 9, 0, 0);
    bal['uid-a1'] = '80';
    bal['uid-a2'] = '70';
    ov = await svc.overview({ refresh: true });
    expect(ov.accounts[0]!.balanceToday).toBe(Math.round((80 - 90.555) * 100) / 100);
    expect(ov.accounts[1]!.balanceToday).toBe(20);
    expect(ov.accounts[0]!.balanceYesterday).toBe(-9.44);
    expect(ov.balance).toBe(150);
    expect(ov.balanceToday).toBe(Math.round((80 - 90.555 + 20) * 100) / 100);

    // 重载后保持
    const svc2 = mk();
    const ov2 = await svc2.overview();
    expect(ov2.balance).toBe(150);
    expect(ov2.accounts[1]!.balanceToday).toBe(20);
    expect(ov2.accounts[0]!.balanceYesterday).toBe(-9.44);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      accounts: Record<string, { balanceDays: Record<string, unknown> }>;
    };
    expect(Object.keys(persisted.accounts.a1!.balanceDays).sort()).toEqual(['2026-12-01', '2026-12-02']);
  });
});

describe('积分分组与节流刷新', () => {
  const okCred = { kind: 'ok', accessToken: 'tk', uid: 'u1', domain: 'd.example', nickname: 'n' } as const;
  const groupsPayload = {
    code: 0,
    msg: 'OK',
    data: {
      TotalCredits: '5226.0900013',
      SubscriptionPackageName: '体验版',
      CreditGroups: [
        { Kind: 'plan_base', Name: '套餐基础积分', CycleTotalCapacity: '500', CycleRemainCapacity: '159.69000103', CycleUsedCapacity: '340.30999897' },
        { Kind: 'plan_bonus', Name: '套餐赠送积分', CycleTotalCapacity: '0', CycleRemainCapacity: '0', CycleUsedCapacity: '0' },
        { Kind: 'benefit', Name: '平台奖励积分', CycleTotalCapacity: '6617', CycleRemainCapacity: '5066.4', CycleUsedCapacity: '2981.76999539000000000000000000000000001' },
        { Kind: 'bad', Name: '坏数据', CycleTotalCapacity: 'abc', CycleRemainCapacity: '1', CycleUsedCapacity: '1' },
      ],
    },
  };

  it('fetchWorkbuddyBalance 解析 CreditGroups（两位小数、超长小数、跳过非法），旧返回得到空数组', async () => {
    const f = async () => jsonResponse(groupsPayload);
    const r = await fetchWorkbuddyBalance(okCred, { fetch: f as unknown as typeof fetch });
    expect(r.groups).toEqual([
      { kind: 'plan_base', name: '套餐基础积分', total: 500, used: 340.31, remain: 159.69 },
      { kind: 'plan_bonus', name: '套餐赠送积分', total: 0, used: 0, remain: 0 },
      { kind: 'benefit', name: '平台奖励积分', total: 6617, used: 2981.77, remain: 5066.4 },
    ]);
    const old = async () => jsonResponse({ code: 0, msg: 'OK', data: { TotalCredits: '10' } });
    expect((await fetchWorkbuddyBalance(okCred, { fetch: old as unknown as typeof fetch })).groups).toEqual([]);
  });

  it.each([[false, 0, 2], [true, 1, 2], [false, 1, 1]] as const)('排队采集积分：手动 %s，缓存晚 %i 毫秒，查询 %i 次', async (manual, delta, expected) => {
    const acc = makeAccountDir('a1');
    let now = bjMs(2026, 12, 4, 9, 0, 0);
    let calls = 0;
    const svc = track(new CheckinService({ listAccounts: () => [acc], file: path.join(tmp, 'queue.json'),
      now: () => now, sleep: async () => {}, fetch: async url => {
        if (!String(url).includes(BALANCE_URL_PART)) return jsonResponse({ code: 0, data: { Accounts: [], TotalCount: 0 } });
        calls++;
        return jsonResponse(groupsPayload);
      } }));
    const first = svc.collectBalance('a1');
    const queued = svc.collectBalance('a1', undefined, undefined, manual);
    now += delta;
    expect(await Promise.all([first, queued])).toEqual([true, true]);
    expect(calls).toBe(expected);
  });

  it('积分来源保留切片前缀并校验切片名称', () => {
    const parse = (kind: string) => codebuddy.parseCredits!({ at: 1, credits: 1,
      groups: [{ kind, name: '今日', total: 2, used: 1, remain: 1 }] });
    expect(parse('slice:daily').groups[0].kind).toBe('slice:daily');
    expect(() => parse('slice:../daily')).toThrow();
  });

  it('积分采集不触发签到，观测汇总 total>0 的组', async () => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, `thr-${Math.random()}.json`);
    let now = bjMs(2026, 12, 4, 9, 0, 0);
    const calls: string[] = [];
    const f = async (input: string | URL | Request) => {
      if (!String(input).includes(BALANCE_URL_PART)) return jsonResponse({ code: 0, msg: 'OK', data: { Accounts: [], TotalCount: 0 } });
      calls.push(String(input));
      return jsonResponse(groupsPayload);
    };
    const mk = () =>
      track(new CheckinService({ listAccounts: () => [acc], file, fetch: f as unknown as typeof fetch, now: () => now, sleep: async () => {} }));
    const svc = mk();
    expect(svc.currentCredits('a1')).toBeNull();
    expect(await svc.collectBalance('a1')).toBe(true);
    now += 4 * 60_000;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(BALANCE_URL_PART);
    const snap = svc.currentCredits('a1')!;
    expect(snap.credits).toBe(5226.09);
    expect(snap.total).toBe(7117);
    expect(snap.used).toBe(3322.08);
    expect(snap.planName).toBe('体验版');
    expect(snap.groups).toHaveLength(3);
    now += 2 * 60_000;
    expect(await svc.collectBalance('a1')).toBe(true);
    expect(calls).toHaveLength(2);
    // 没有碰签到状态
    expect((await svc.overview()).accounts[0]!.state).toBe('unchecked');
    // 重开读账号观测，签到文件不含当前值。
    expect(mk().currentCredits('a1')?.groups).toHaveLength(3);
  });

  it('collectBalance：请求失败只吞掉，返回 false', async () => {
    const acc = makeAccountDir('a1');
    const svc = track(
      new CheckinService({
        listAccounts: () => [acc],
        file: path.join(tmp, `thr-${Math.random()}.json`),
        fetch: (async () => jsonResponse({}, 500)) as unknown as typeof fetch,
        now: () => bjMs(2026, 12, 4, 9, 0, 0),
        sleep: async () => {},
      }),
    );
    expect(await svc.collectBalance('a1')).toBe(false);
    expect(await svc.collectBalance('nope')).toBe(false);
    expect(svc.currentCredits('a1')).toBeNull();
  });
});

describe('余额代次与签到记录隔离', () => {
  const now = bjMs(2026, 12, 4, 9);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  it('损坏文件不覆盖，原子保存失败不破坏旧内容', () => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, 'checkin.json');
    const open = () => track(new CheckinService({ listAccounts: () => [acc], file }));
    fs.writeFileSync(file, '{');
    open().setAuto(acc.id, false);
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
    const old = JSON.stringify({ version: 1, accounts: { a1: { auto: true, balance: 12 } } });
    fs.writeFileSync(file, old);
    const svc = open();
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('写入失败'); });
    try {
      svc.setAuto(acc.id, false);
      expect(rename).toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe(old);
    } finally { rename.mockRestore(); }
  });

  it('旧余额不回填；正常保存只移除四项副本，首采沿用当日基线，手动绕过节流', async () => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, 'checkin.json');
    const history = { auto: false, date: '2026-12-04', state: 'checked', checkedAt: now, streakDays: 4,
      todayCredit: 10, totalCredits: 40, balanceGeneration: 1, planName: '历史套餐',
      balanceDays: { '2026-12-04': { first: 50, last: 47 } } };
    const base = { version: 1, lastAutoAt: null, dayKey: null, dayStartAt: null, activity: null, refreshedAt: null };
    const old = JSON.stringify({ ...base, accounts: { a1: { ...history, balance: 77, balanceAt: now, creditGroups: [], packages: [] } } });
    fs.writeFileSync(file, old);
    const balance = vi.fn(() => jsonResponse(balancePayload(42)));
    const svc = track(new CheckinService({ listAccounts: () => [acc], file, balanceGeneration: () => 1,
      fetch: withBalance(async () => jsonResponse({}, 500), balance) }));
    const overview = await svc.overview();
    expect(overview.balance).toBeNull();
    expect(overview.accounts).toMatchObject([{ id: acc.id, auto: false }]);
    expect(fs.readFileSync(file, 'utf8')).toBe(old);
    svc.setAuto(acc.id, false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...base, accounts: { a1: history } });
    expect(await svc.collectBalance(acc.id, 1, new AbortController().signal, true)).toBe(true);
    expect((await svc.overview()).balanceToday).toBe(-8);
    vi.advanceTimersByTime(1);
    expect(await svc.collectBalance(acc.id, 1, new AbortController().signal, true)).toBe(true);
    expect(balance).toHaveBeenCalledTimes(2);
  });

  it('旧版无来源或非法代次：不显示、不阻挡本代首次刷新，不改签到历史与开关', async () => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, 'checkin.json');
    const history = { auto: false, date: '2026-12-04', state: 'checked', checkedAt: now, streakDays: 4, todayCredit: 10, totalCredits: 40 };
    const balance = vi.fn(() => jsonResponse(balancePayload(12)));
    const deps = { listAccounts: () => [acc], file, balanceGeneration: () => 0, fetch: withBalance(async () => jsonResponse({}, 500), balance) };
    for (const balanceGeneration of [undefined, -1, 0.5, '0', Number.MAX_SAFE_INTEGER + 1]) {
      samples.clear();
      const a1 = { ...history, balanceGeneration, balance: 77, balanceAt: now, planName: '旧套餐' };
      fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: { a1 } }));
      const svc = track(new CheckinService(deps));
      expect(svc.currentCredits(acc.id)).toBeNull();
      expect((await svc.overview()).balance).toBeNull();
      svc.setAuto(acc.id, false);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')).accounts.a1;
      expect(saved).toEqual({ ...history, planName: '旧套餐' });
      expect(saved).not.toHaveProperty('balanceGeneration');
      expect(await svc.collectBalance(acc.id)).toBe(true);
      svc.stop();
    }
    const reopened = track(new CheckinService(deps));
    expect(reopened.currentCredits(acc.id)).toMatchObject({ credits: 12, at: now });
    expect((await reopened.overview()).balance).toBe(12);
    expect(balance).toHaveBeenCalledTimes(5);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).accounts.a1).toMatchObject({ ...history, balanceGeneration: 0 });
  });

  it('换代隐藏旧快照和总览；同毫秒新余额不继承日期、分组或失败的积分包；同代失败保留原值原时间', async () => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, 'checkin.json');
    let generation = 1;
    let failed = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === WORKBUDDY_BALANCE_URL) {
        if (failed) return jsonResponse({}, 500);
        if (generation === 2) return jsonResponse({ code: 0, data: { TotalCredits: 21 } });
        return jsonResponse({ code: 0, data: {
          TotalCredits: 100, SubscriptionPackageName: '旧套餐',
          CreditGroups: [{ Kind: 'benefit', CycleTotalCapacity: 100, CycleRemainCapacity: 100, CycleUsedCapacity: 0 }],
        } });
      }
      if (generation === 2) return jsonResponse({}, 500);
      return jsonResponse({ code: 0, data: { Accounts: [{
        PackageCode: 'old', Status: 0, CapacityType: 4, CycleCapacitySizePrecise: 100, CycleCapacityRemainPrecise: 100,
        SlicePeriodUsageDetails: [{ SlicePeriodCapacitySizePrecise: 10, SlicePeriodCapacityRemainPrecise: 5 }],
      }] } });
    });
    const deps = { listAccounts: () => [acc], file, balanceGeneration: () => generation, fetch: fetchMock };
    const svc = track(new CheckinService(deps));
    vi.setSystemTime(now - 86_400_000);
    expect(await svc.collectBalance(acc.id)).toBe(true);
    vi.setSystemTime(now);
    expect(await svc.collectBalance(acc.id)).toBe(true);
    expect(svc.currentCredits(acc.id)?.groups.length).toBeGreaterThan(1);
    expect((await svc.overview()).balanceYesterday).toBe(0);
    generation = 2;
    expect(svc.currentCredits(acc.id)).toBeNull();
    const ov = await svc.overview();
    expect(ov).toMatchObject({ balance: null, balanceToday: null, balanceYesterday: null });
    for (const key of ['balance', 'balanceAt', 'planName', 'balanceToday', 'balanceYesterday']) {
      expect(ov.accounts[0]).not.toHaveProperty(key);
    }
    expect(await svc.collectBalance(acc.id)).toBe(true);
    const current = { credits: 21, at: now, today: 0, groups: [] };
    expect(svc.currentCredits(acc.id)).toEqual(current);
    const disk = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(disk).accounts.a1).toEqual({
      auto: true, balanceGeneration: 2,
      balanceDays: { '2026-12-04': { first: 21, last: 21 } },
    });
    failed = true;
    vi.setSystemTime(now + 301_000);
    expect(await svc.collectBalance(acc.id)).toBe(false);
    expect(svc.currentCredits(acc.id)).toEqual(current);
    expect(fs.readFileSync(file, 'utf8')).toBe(disk);
    svc.stop();
    const reopened = track(new CheckinService(deps));
    expect(reopened.currentCredits(acc.id)).toEqual(current);
    generation = 3;
    expect(reopened.currentCredits(acc.id)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(12);
  });

  it('同 id 1→2：旧代在途结果不落盘，新代排队只发一次，同代并发去重', async () => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, 'checkin.json');
    let generation = 1;
    let release!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const balance = vi.fn(() => generation === 1 ? pending : jsonResponse(balancePayload(22)));
    const svc = track(new CheckinService({
      listAccounts: () => [acc], file, balanceGeneration: () => generation,
      fetch: withBalance(async () => jsonResponse({}, 500), balance),
    }));
    const first = svc.collectBalance(acc.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(balance).toHaveBeenCalledTimes(1);
    makeAccountDir(acc.id, { uid: 'new' });
    generation = 2;
    const next = svc.collectBalance(acc.id);
    expect(balance).toHaveBeenCalledTimes(1);
    release(jsonResponse(balancePayload(11)));
    expect(await first).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(await next).toBe(true);
    expect(balance).toHaveBeenCalledTimes(2);
    expect(svc.currentCredits(acc.id)).toMatchObject({ credits: 22, today: 0 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).accounts.a1.balanceGeneration).toBe(2);
  });

  it.each(['断开', '销毁'])('%s时丢弃迟到余额；无账号、未注册或代次不可用不请求', async (mode) => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, 'checkin.json');
    let generation: number | undefined;
    const balance = vi.fn(() => {
      if (mode === '断开') generation = undefined;
      else svc.stop();
      return jsonResponse(balancePayload(11));
    });
    const svc = track(new CheckinService({
      listAccounts: () => [acc], file, balanceGeneration: () => generation,
      fetch: withBalance(async () => jsonResponse({}, 500), balance),
    }));
    expect(await svc.collectBalance(acc.id)).toBe(false);
    generation = -1;
    expect(await svc.collectBalance(acc.id)).toBe(false);
    generation = 1;
    expect(await svc.collectBalance('missing')).toBe(false);
    expect(balance).not.toHaveBeenCalled();
    expect(await svc.collectBalance(acc.id)).toBe(false);
    expect(balance).toHaveBeenCalledTimes(1);
    expect(svc.currentCredits(acc.id)).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each(['总览', '手动签到'])('%s：首次查状态期间换代，保留签到结果但不拿旧凭据附查新代余额', async (route) => {
    const acc = makeAccountDir('a1');
    let generation = 1;
    const balance = vi.fn(() => jsonResponse(balancePayload(44)));
    const svc = track(new CheckinService({
      listAccounts: () => [acc], file: path.join(tmp, 'checkin.json'), balanceGeneration: () => generation,
      fetch: withBalance(async (input) => {
        generation = 2;
        return jsonResponse(String(input) === WORKBUDDY_STATUS_URL ? statusPayload({ today_checked_in: route === '总览' }) : claimPayload());
      }, balance),
    }));
    const entry = route === '总览' ? (await svc.overview({ refresh: true })).accounts[0] : await svc.claim(acc.id);
    expect(entry).toMatchObject({ state: 'checked', todayCredit: 100, auto: true });
    expect(entry).not.toHaveProperty('balance');
    expect(svc.currentCredits(acc.id)).toBeNull();
    expect(balance).not.toHaveBeenCalled();
    expect(await svc.collectBalance(acc.id)).toBe(true);
    expect(svc.currentCredits(acc.id)?.credits).toBe(44);
  });
});

describe('积分包：重置 / 过期 / 今日切片', () => {
  const okCred = { kind: 'ok', accessToken: 'tk', uid: 'u1', domain: 'd.example', nickname: 'n' } as const;
  // 北京 2026-12-05 10:00
  const NOW = bjMs(2026, 12, 5, 10, 0, 0);
  const PAID_URL_PART = 'get-user-resource-paid-packages';
  const FREE_URL_PART = 'get-user-resource-free-packages';

  const pkg = (o: Record<string, unknown>) => ({
    AccountId: 'secret-account-id',
    Uin: 'secret-uin',
    ResourceId: 'secret-res',
    payerUin: 'secret-payer',
    PackageName: 'Buddy AI个人标准版',
    CapacityType: 2,
    Status: 0,
    CycleStartTime: '2026-11-06 00:00:00',
    CycleEndTime: '2026-12-06 23:59:59',
    CycleCapacitySizePrecise: '2000',
    CycleCapacityRemainPrecise: '1500.123456',
    CycleCapacityUsedPrecise: '499.876544',
    ...o,
  });
  const pkgPage = (accounts: unknown[], total: number) => jsonResponse({ code: 0, msg: 'OK', data: { Accounts: accounts, TotalCount: total } });

  const paidList = [
    pkg({ PackageCode: 'TCACA_code_002_AkiJS3ZHF5' }),
    pkg({ PackageCode: 'TCACA_code_028_NtpWi0jzXs', PackageName: '赠送', CycleEndTime: '2026-12-07 23:59:59' }),
    pkg({ PackageCode: 'TCACA_code_003_FAnt7lcmRT', Status: 3 }),
  ];
  const freeList = [
    pkg({
      PackageCode: 'TCACA_code_008_cfWoLwvjU4',
      PackageName: 'CodeBuddy个人体验版',
      CapacityType: 4,
      CycleStartTime: '2026-12-01 00:00:00',
      CycleEndTime: '2026-12-31 23:59:59',
      CycleCapacitySizePrecise: '500',
      CycleCapacityRemainPrecise: '159.69',
      CycleCapacityUsedPrecise: '340.31',
    }),
    pkg({ PackageCode: 'TCACA_code_007_nzdH5h4Nl0', CapacityType: 1, CycleCapacitySizePrecise: '100', CycleCapacityRemainPrecise: '100', CycleCapacityUsedPrecise: '0', DeductionEndTime: NOW + 3 * 86_400_000 }),
    pkg({ PackageCode: 'TCACA_code_007_nzdH5h4Nl0', CapacityType: 1, CycleCapacitySizePrecise: '100', CycleCapacityRemainPrecise: '40', CycleCapacityUsedPrecise: '60', DeductionEndTime: NOW + 10 * 86_400_000 }),
    pkg({ PackageCode: 'TCACA_code_007_nzdH5h4Nl0', CapacityType: 1, Status: 3, CycleCapacityRemainPrecise: '0', CycleCapacityUsedPrecise: '100', CycleCapacitySizePrecise: '100', DeductionEndTime: NOW + 86_400_000 }),
  ];

  it('请求形状：两个接口都带全部 PackageCodes / Accept-Language，free 带当天切片区间，paid 带 NeedRenewInfo', async () => {
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const f = async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) });
      return String(input).includes(PAID_URL_PART) ? pkgPage(paidList, 3) : pkgPage(freeList, 4);
    };
    const r = await fetchWorkbuddyPackages(okCred, { fetch: f as unknown as typeof fetch, now: NOW });
    const paid = seen.find((s) => s.url.includes(PAID_URL_PART))!;
    const free = seen.find((s) => s.url.includes(FREE_URL_PART))!;
    expect(paid.headers['Accept-Language']).toBe('zh');
    expect(paid.body).toMatchObject({ PageNumber: 1, PageSize: 200, Status: [0, 3], IsDisplayTotalInfo: true, NeedRenewInfo: true });
    expect((paid.body.PackageCodes as string[]).length).toBe(18);
    expect(paid.body.SlicePeriodStartTime).toBeUndefined();
    expect(free.body).toMatchObject({ SlicePeriodStartTime: '2026-12-05 00:00:00', SlicePeriodEndTime: '2026-12-05 23:59:59' });
    expect(free.body.NeedRenewInfo).toBeUndefined();
    // Status 3 的包丢弃；时间按北京时间解析；标识字段不保留
    expect(r.paid!.map((p) => p.code)).toEqual(['TCACA_code_002_AkiJS3ZHF5', 'TCACA_code_028_NtpWi0jzXs']);
    expect(r.free).toHaveLength(3);
    expect(r.paid![0]!.cycleEnd).toBe(bjMs(2026, 12, 6, 23, 59, 59));
    expect(r.paid![0]!.remain).toBe(1500.12);
    expect(JSON.stringify(r)).not.toMatch(/secret-/);
  });

  it('翻页：按 TotalCount 继续取下一页，最多 10 页', async () => {
    const pages: number[] = [];
    const f = async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes(PAID_URL_PART)) return pkgPage([], 0);
      const body = JSON.parse(String(init!.body)) as { PageNumber: number };
      pages.push(body.PageNumber);
      return pkgPage([pkg({ PackageCode: `TCACA_code_00${body.PageNumber}` }), pkg({ PackageCode: `TCACA_code_00${body.PageNumber}b` })], 5);
    };
    const r = await fetchWorkbuddyPackages(okCred, { fetch: f as unknown as typeof fetch, now: NOW, pageSize: 2 });
    expect(pages).toEqual([1, 2, 3]);
    expect(r.paid).toHaveLength(6);
    // TotalCount 永远很大时也最多 10 页
    pages.length = 0;
    const g = async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes(PAID_URL_PART)) return pkgPage([], 0);
      pages.push((JSON.parse(String(init!.body)) as { PageNumber: number }).PageNumber);
      return pkgPage([pkg({ PackageCode: 'x' }), pkg({ PackageCode: 'y' })], 99999);
    };
    await fetchWorkbuddyPackages(okCred, { fetch: g as unknown as typeof fetch, now: NOW, pageSize: 2 });
    expect(pages).toHaveLength(10);
  });

  it('单接口失败互不影响：失败的一侧为 null，另一侧照常', async () => {
    const f = async (input: string | URL | Request) =>
      String(input).includes(PAID_URL_PART) ? jsonResponse({}, 500) : pkgPage(freeList, 4);
    const r = await fetchWorkbuddyPackages(okCred, { fetch: f as unknown as typeof fetch, now: NOW });
    expect(r.paid).toBeNull();
    expect(r.free).toHaveLength(3);
  });

  const groups = [
    { kind: 'plan_base', name: '套餐基础积分', total: 2500, used: 840, remain: 1660 },
    { kind: 'plan_bonus', name: '套餐赠送积分', total: 2000, used: 0, remain: 2000 },
    { kind: 'benefit', name: '平台奖励积分', total: 200, used: 60, remain: 140 },
  ];
  const parsed = async (free: unknown[] = freeList) => {
    const f = async (input: string | URL | Request) => (String(input).includes(PAID_URL_PART) ? pkgPage(paidList, 3) : pkgPage(free, free.length));
    const r = await fetchWorkbuddyPackages(okCred, { fetch: f as unknown as typeof fetch, now: NOW });
    return [...r.paid!, ...r.free!];
  };

  it('重置 / 过期推算：周期组取最早 CycleEndTime+1s，奖励组取最早过期的有效包及其剩余', async () => {
    const out = enrichCreditGroups(groups, await parsed(), NOW);
    expect(out).toHaveLength(3);
    // 标准版 code_002 周期 12-06 23:59:59 → +1s = 12-07 00:00:00；体验版 12-31 → 次年 1-1
    expect(out[0]!.resetsAt).toBe(bjMs(2026, 12, 7, 0, 0, 0));
    expect(out[1]!.resetsAt).toBe(bjMs(2026, 12, 8, 0, 0, 0));
    expect(out[2]!.expiresAt).toBe(NOW + 3 * 86_400_000);
    expect(out[2]!.expiringCredits).toBe(100);
    // 最早的包已过期（或已用完）时跳过，取下一个
    const later = enrichCreditGroups(groups, await parsed(), NOW + 4 * 86_400_000);
    expect(later[2]!.expiresAt).toBe(NOW + 10 * 86_400_000);
    expect(later[2]!.expiringCredits).toBe(40);
    // 没有包数据时不带时间
    expect(enrichCreditGroups(groups, undefined, NOW)[0]!.resetsAt).toBeUndefined();
  });

  it('切片：有 SlicePeriodUsageDetails 时多一个「今日」组，次日 0 点重置；缺失或隔天作废则没有', async () => {
    const sliced = freeList.map((p, i) =>
      i === 0
        ? { ...p, SlicePeriodUsageDetails: [{ SlicePeriodCapacitySizePrecise: '50', SlicePeriodCapacityRemainPrecise: '12.5' }] }
        : p,
    );
    const pk = await parsed(sliced);
    const out = enrichCreditGroups(groups, pk, NOW);
    expect(out).toHaveLength(4);
    expect(out[3]).toMatchObject({ kind: 'slice:TCACA_code_008_cfWoLwvjU4', total: 50, remain: 12.5, used: 37.5, resetsAt: bjMs(2026, 12, 6, 0, 0, 0) });
    expect(enrichCreditGroups(groups, pk, NOW + 86_400_000)).toHaveLength(3);
    expect(enrichCreditGroups(groups, await parsed(), NOW)).toHaveLength(3);
  });

  it('服务：积分观测带时间且合计不含切片；包接口失败沿用有效重置时间、余额照常', async () => {
    const acc = makeAccountDir('a1');
    const file = path.join(tmp, `pk-${Math.random()}.json`);
    let now = NOW;
    let paidFails = false;
    const sliced = freeList.map((p, i) =>
      i === 0 ? { ...p, SlicePeriodUsageDetails: [{ SlicePeriodCapacitySizePrecise: '50', SlicePeriodCapacityRemainPrecise: '12.5' }] } : p,
    );
    const f = async (input: string | URL | Request) => {
      const u = String(input);
      if (u.includes(PAID_URL_PART)) return paidFails ? jsonResponse({}, 500) : pkgPage(paidList, 3);
      if (u.includes(FREE_URL_PART)) return pkgPage(sliced, 4);
      return jsonResponse({
        code: 0,
        msg: 'OK',
        data: {
          TotalCredits: '3800',
          SubscriptionPackageName: '标准版',
          CreditGroups: [
            { Kind: 'plan_base', Name: '套餐基础积分', CycleTotalCapacity: '2500', CycleRemainCapacity: '1660', CycleUsedCapacity: '840' },
            { Kind: 'benefit', Name: '平台奖励积分', CycleTotalCapacity: '200', CycleRemainCapacity: '140', CycleUsedCapacity: '60' },
          ],
        },
      });
    };
    const mk = () => track(new CheckinService({ listAccounts: () => [acc], file, fetch: f as unknown as typeof fetch, now: () => now, sleep: async () => {} }));
    const svc = mk();
    expect(await svc.collectBalance('a1')).toBe(true);
    let snap = svc.currentCredits('a1')!;
    expect(snap.total).toBe(2700);
    expect(snap.groups.map((g) => g.kind)).toEqual(['plan_base', 'benefit', 'slice:TCACA_code_008_cfWoLwvjU4']);
    expect(snap.groups[0]!.resetsAt).toBe(bjMs(2026, 12, 7, 0, 0, 0));
    expect(snap.groups[1]!.expiringCredits).toBe(100);
    // 重载后仍在；标识字段不落盘
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/secret-/);
    now += 6 * 60_000;
    paidFails = true;
    expect(await svc.collectBalance('a1')).toBe(true);
    snap = svc.currentCredits('a1')!;
    expect(snap.credits).toBe(3800);
    expect(snap.groups[0]!.resetsAt).toBe(bjMs(2026, 12, 7, 0, 0, 0)); // 付费包沿用旧数据
    expect(mk().currentCredits('a1')!.groups).toHaveLength(3);
  });
});
