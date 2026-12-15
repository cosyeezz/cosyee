import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDisplay, KeepLoginItem } from '@cosyee/shared';
import { createHandler, type HttpDeps } from '../http.js';
import { StateStore, Workspaces } from '../workspaces.js';
import { MemoryVaultKeystore } from '../vault/keystore.js';
import { VaultService } from '../vault/service.js';
import { FakeVaultGitHub } from '../vault/testHelpers.js';
import { ensureRestoreOnStartup } from './chrome.js';
import {
  KeepLoginService,
  evaluateKeepLoginPage,
  riskBackoffHours,
  type KeepLoginSessionLike,
  type PageCheckSnapshot,
} from './keepLogin.js';
import type { InternalJob } from '../scheduler/types.js';
import { computeNextRefreshAt, pickLoginCookie, renewalResult, extractAccountFromTitle } from './keepLoginCookies.js';
import { credentialCandidates, resolveLoginPlan } from './keepLoginCredentials.js';
import type { VaultItemView } from '../vault/db.js';
import { runLoginSteps } from './keepLoginFlow.js';
import type { BrowserCookie } from './manager.js';
import { settledPage, wasWaiting } from './keepLoginPage.js';
import type { BackgroundTab } from './cdpTab.js';

const tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-keep-login-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('ensureRestoreOnStartup', () => {
  it('Default 目录和 Preferences 均不存在时创建目录与只含 session.restore_on_startup=1 的文件', () => {
    const profileDir = mkTmp();
    const ok = ensureRestoreOnStartup(profileDir);
    expect(ok).toBe(true);
    const prefPath = path.join(profileDir, 'Default', 'Preferences');
    expect(fs.existsSync(prefPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(prefPath, 'utf8'))).toEqual({
      session: { restore_on_startup: 1 },
    });
    // 无残留临时文件
    const files = fs.readdirSync(path.join(profileDir, 'Default'));
    expect(files).toEqual(['Preferences']);
  });

  it('已有 Preferences 时只改 session.restore_on_startup=1，保留其他所有键', () => {
    const profileDir = mkTmp();
    const defaultDir = path.join(profileDir, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefPath = path.join(defaultDir, 'Preferences');
    fs.writeFileSync(
      prefPath,
      JSON.stringify({
        profile: { name: 'Person 1' },
        session: { restore_on_startup: 4, startup_urls: ['https://example.com'] },
        intl: { accept_languages: 'zh-CN,en' },
      }),
    );

    const ok = ensureRestoreOnStartup(profileDir);
    expect(ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
    expect(saved).toEqual({
      profile: { name: 'Person 1' },
      session: { restore_on_startup: 1, startup_urls: ['https://example.com'] },
      intl: { accept_languages: 'zh-CN,en' },
    });
  });

  it('Preferences JSON 解析失败时记日志并放弃，绝不覆盖原文件', () => {
    const profileDir = mkTmp();
    const defaultDir = path.join(profileDir, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefPath = path.join(defaultDir, 'Preferences');
    const broken = '{ broken json !!!';
    fs.writeFileSync(prefPath, broken, 'utf8');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const ok = ensureRestoreOnStartup(profileDir);
    expect(ok).toBe(false);
    expect(fs.readFileSync(prefPath, 'utf8')).toBe(broken);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('通过临时文件 + rename 原子写入', () => {
    const profileDir = mkTmp();
    const renameSpy = vi.spyOn(fs, 'renameSync');
    const ok = ensureRestoreOnStartup(profileDir);
    expect(ok).toBe(true);
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const [src, dst] = renameSpy.mock.calls[0]!;
    expect(String(src)).toMatch(/Preferences\.\d+\.\d+\.tmp$/);
    expect(String(dst)).toBe(path.join(profileDir, 'Default', 'Preferences'));
  });
});

describe('evaluateKeepLoginPage', () => {
  it('Google 入口跳往个人主页时需要确认身份，其他站点仍限制目标域名', () => {
    const page = { finalUrl: 'https://myaccount.google.com/', title: 'Google Account', text: 'Security & sign-in',
      complete: true, signedIn: true, account: 'Google Account: Test (a@example.org)', status: 200 };
    const target = { expectHost: 'accounts.google.com', account: 'A@example.org' };
    expect(evaluateKeepLoginPage(page, target).result).toBe('ok');
    expect(evaluateKeepLoginPage(page, { expectHost: target.expectHost }).result).toBe('unconfirmed');
    expect(evaluateKeepLoginPage({ ...page, signedIn: false }, target).result).toBe('unconfirmed');
    expect(evaluateKeepLoginPage({ ...page, account: 'b@example.org' }, target).result).toBe('unconfirmed');
    expect(evaluateKeepLoginPage({ ...page, finalUrl: 'https://accounts.google.com/signin' }, target).result).toBe('logged_out');
    expect(evaluateKeepLoginPage(page, { expectHost: 'example.org' }).result).toBe('logged_out');
  });

  it('停留在预期域名且无登录墙时返回 ok', () => {
    const res = evaluateKeepLoginPage(
      {
        finalUrl: 'https://mail.google.com/mail/u/0/#inbox',
        title: '收件箱 (3) - alice@gmail.com - Gmail',
        text: '收件箱 已加星标 已发送 邮件正文列表...',
        status: 200,
      },
      { expectHost: 'mail.google.com' },
    );
    expect(res.result).toBe('ok');
  });

  it('支持 expectHost 子域匹配', () => {
    const res = evaluateKeepLoginPage(
      {
        finalUrl: 'https://us-east.app.example.com/dashboard',
        title: 'Dashboard',
        text: 'Welcome back, Alice',
        status: 200,
      },
      { expectHost: 'example.com' },
    );
    expect(res.result).toBe('ok');
  });

  it('跳转到 accounts.google.com（含 challenge 路径）判 logged_out 而非 risk', () => {
    const res = evaluateKeepLoginPage(
      {
        finalUrl: 'https://accounts.google.com/v3/signin/challenge/pwd?continue=https://mail.google.com',
        title: 'Sign in - Google Accounts',
        text: 'Enter your password',
        status: 200,
      },
      { expectHost: 'mail.google.com' },
    );
    expect(res.result).toBe('logged_out');
  });

  it('跳转到 login.live.com 判 logged_out', () => {
    const res = evaluateKeepLoginPage(
      {
        finalUrl: 'https://login.live.com/login.srf?wa=wsignin1.0',
        title: 'Sign in to your Microsoft account',
        text: 'Sign in',
        status: 200,
      },
      { expectHost: 'outlook.live.com' },
    );
    expect(res.result).toBe('logged_out');
  });

  it('跳转到 login.microsoftonline.com 判 logged_out', () => {
    const res = evaluateKeepLoginPage(
      {
        finalUrl: 'https://login.microsoftonline.com/common/oauth2/authorize',
        title: 'Sign in',
        text: 'Pick an account',
        status: 200,
      },
      { expectHost: 'outlook.office.com' },
    );
    expect(res.result).toBe('logged_out');
  });

  it('跳转到自定义 logoutHosts 判 logged_out', () => {
    const res = evaluateKeepLoginPage(
      {
        finalUrl: 'https://sso.corp.example.com/auth',
        title: 'Corp SSO',
        text: 'Enter credentials',
        status: 200,
      },
      { expectHost: 'example.com', logoutHosts: ['sso.corp.example.com'] },
    );
    expect(res.result).toBe('logged_out');
  });

  it('跳转到非预期域名判 logged_out', () => {
    const res = evaluateKeepLoginPage(
      {
        finalUrl: 'https://other-site.com/landing',
        title: 'Welcome',
        text: 'Hello',
        status: 200,
      },
      { expectHost: 'mail.google.com' },
    );
    expect(res.result).toBe('logged_out');
  });

  it('URL 正常但标题或正文含登录墙文案时判 logged_out', () => {
    const byTitle = evaluateKeepLoginPage(
      {
        finalUrl: 'https://app.example.com/home',
        title: '账号登录 - Example',
        text: 'x'.repeat(1200),
        status: 200,
      },
      { expectHost: 'app.example.com' },
    );
    expect(byTitle.result).toBe('logged_out');

    const byStrongBody = evaluateKeepLoginPage(
      {
        finalUrl: 'https://app.example.com/home',
        title: 'Example App',
        text: 'Your session has expired. Please sign in to continue. ' + 'x'.repeat(1200),
        status: 200,
      },
      { expectHost: 'app.example.com' },
    );
    expect(byStrongBody.result).toBe('logged_out');

    const byChineseBody = evaluateKeepLoginPage(
      {
        finalUrl: 'https://app.example.com/home',
        title: 'Example App',
        text: '登录状态已失效，请重新登录以继续操作',
        status: 200,
      },
      { expectHost: 'app.example.com' },
    );
    expect(byChineseBody.result).toBe('logged_out');
  });

  it('HTTP 429 / 403 或 detectRisk 命中（验证码页）判 risk', () => {
    expect(
      evaluateKeepLoginPage(
        { finalUrl: 'https://app.example.com/', title: 'Too Many Requests', text: '', status: 429 },
        { expectHost: 'app.example.com' },
      ).result,
    ).toBe('risk');

    expect(
      evaluateKeepLoginPage(
        { finalUrl: 'https://app.example.com/', title: 'Forbidden', text: '', status: 403 },
        { expectHost: 'app.example.com' },
      ).result,
    ).toBe('risk');

    expect(
      evaluateKeepLoginPage(
        {
          finalUrl: 'https://app.example.com/verify/captcha',
          title: '安全验证',
          text: '请完成安全验证',
          status: 200,
        },
        { expectHost: 'app.example.com' },
      ).result,
    ).toBe('risk');
  });
});

describe('KeepLoginService', () => {
  function fakeScheduler() {
    const jobs = new Map<string, InternalJob>();
    const paused = new Set<string>();
    return {
      jobs, paused,
      upsertKeyed(job: InternalJob, key: string) {
        const id = job.id + ':' + key;
        jobs.set(id, job);
        return id;
      },
      unregister: (id: string) => jobs.delete(id),
      pause(id: string) { paused.add(id); jobs.get(id)?.onPauseChange?.(true); },
      resume(id: string) { paused.delete(id); jobs.get(id)?.onPauseChange?.(false); },
      reschedule: vi.fn(),
      snapshot: () => [],
      async fire() {
        const skip = vi.fn();
        await [...jobs.values()][0].run({ now: Date.now, signal: new AbortController().signal,
          attempt: 0, setNextAt: vi.fn(), skip });
        return skip.mock.calls.length ? 0 : 1;
      },
    };
  }

  function makeSession(overrides: Partial<KeepLoginSessionLike> = {}): KeepLoginSessionLike {
    return {
      isUserControl: () => false,
      displayState: () => 'hidden' as BrowserDisplay,
      cdpUrl: async () => 'ws://127.0.0.1:9222/devtools/browser/test',
      cookies: async () => [] as BrowserCookie[],
      ...overrides,
    };
  }

  it('临时验证只复读当前页，明确拒绝和限流不等待', async () => {
    vi.useFakeTimers();
    try {
      const wait = { title: 'Just a moment...', text: '', status: 403, complete: true };
      const ok = { title: 'Home', text: 'welcome', status: 200, complete: true };
      const evaluate = vi.fn().mockResolvedValueOnce(wait).mockResolvedValueOnce(ok)
        .mockResolvedValueOnce(wait).mockResolvedValueOnce(wait)
        .mockResolvedValueOnce({ ...wait, status: 429 }).mockResolvedValueOnce({ ...wait, title: 'Forbidden' });
      const tab = { evaluate } as unknown as BackgroundTab;
      for (const expected of [ok, wait]) {
        const result = settledPage(tab);
        await vi.advanceTimersByTimeAsync(5000);
        expect(await result).toMatchObject(expected);
      }
      expect((await settledPage(tab)).status).toBe(429);
      expect((await settledPage(tab)).status).toBe(403);
      expect(evaluate).toHaveBeenCalledTimes(6);
      expect(wasWaiting('HTTP 403 访问被拒绝', wait.title)).toBe(true);
      expect(wasWaiting('HTTP 403 访问被拒绝', 'Forbidden')).toBe(false);
      expect(wasWaiting('HTTP 429 请求过于频繁', wait.title)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('Google 账号主页加载后只更新同身份且邮箱一致的旧记录', async () => {
    vi.useFakeTimers();
    const url = 'https://myaccount.google.com/';
    const page = { finalUrl: url, title: 'Google Account', status: 200, text: 'Home', startedAt: Date.now() + 1,
      complete: true, signedIn: true, account: 'Google Account: Other (other@example.org)' };
    const session = makeSession({ loadedLoginPage: async () => page, cookies: async () => [{
      name: 'test', domain: 'accounts.google.com', value: 'sample', path: '/', expires: -1, secure: true, httpOnly: true,
    }] });
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), scheduler: fakeScheduler(),
      getSession: () => session, socialSites: false, random: () => 0,
      visitTab: async () => ({ finalUrl: 'https://accounts.google.com/signin', title: 'Sign in', status: 200, text: '' }) });
    try {
      const { id } = svc.upsert({ url: 'https://accounts.google.com/', account: 'a@example.org', loginCookie: 'test' });
      await svc.checkNow(id);
      svc.start();
      const observe = async (profile: string) => {
        svc.observeTabs(profile, [{ targetId: 'tab', url }]);
        await vi.advanceTimersByTimeAsync(2000);
      };
      await observe('default');
      expect(svc.get(id).lastResult).toBe('logged_out');
      page.account = 'Google Account: A (a@example.org)';
      await observe('other');
      expect(svc.get(id).lastResult).toBe('logged_out');
      await observe('default');
      expect(svc.get(id).lastResult).toBe('ok');
    } finally { svc.stop(); vi.useRealTimers(); }
  });

  it.each([
    ['social_linuxdo', 'https://linux.do/', '_t'],
    ['social_bilibili', 'https://www.bilibili.com/', 'SESSDATA'],
    ['', 'https://custom.example.org/', 'session'],
  ])('恢复同身份已登录页并持久化排期 %s %s', async (socialId, url, name) => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const page = { finalUrl: url, title: 'Home', status: 200, text: '退出登录',
        startedAt: start + 1, complete: true, signedIn: false, account: '' };
      const read = vi.fn(async () => page);
      const session = makeSession({ loadedLoginPage: read, cookies: async () => [{
        name, domain: new URL(url).hostname.replace(/^www\./, ''), value: 'test', path: '/',
        expires: -1, secure: true, httpOnly: true,
      }] });
      const opts = { file: path.join(mkTmp(), 'kl.json'), scheduler: fakeScheduler(),
        getSession: () => session, socialSites: !!socialId, random: () => 0,
        visitTab: async () => ({ finalUrl: url, title: 'Just a moment...', status: 403, text: '' }) };
      const initial = new KeepLoginService(opts);
      const id = socialId || initial.upsert({ url, loginCookie: name }).id;
      await initial.checkNow(id);
      expect(initial.get(id).lastResult).toBe('risk');
      const svc = new KeepLoginService(opts);
      svc.start();
      const tabs = [{ targetId: 'tab', url }];
      svc.observeTabs('other', tabs);
      await vi.advanceTimersByTimeAsync(2000);
      expect(read).not.toHaveBeenCalled();
      const observe = async () => {
        svc.observeTabs('default', tabs);
        svc.observeTabs('default', tabs);
        await vi.advanceTimersByTimeAsync(2000);
      };
      await observe();
      expect(svc.get(id).lastResult).toBe('risk');
      page.signedIn = true;
      page.startedAt = start - 100;
      await observe();
      expect(svc.get(id).lastResult).toBe('risk');
      page.startedAt = Date.now();
      page.complete = false;
      await observe();
      expect(svc.get(id).lastResult).toBe('risk');
      page.complete = true;
      await vi.advanceTimersByTimeAsync(4500);
      expect(read).toHaveBeenCalledTimes(4);
      const saved = new KeepLoginService(opts).get(id);
      expect(saved.lastResult).toBe('ok');
      expect(saved.lastRefreshAt).toBe(start);
      expect(saved.backoffUntil).toBeUndefined();
      expect(saved.riskStreak).toBeUndefined();
      expect(saved.nextDueAt).toBeGreaterThan(start + 6 * 3600000);
      svc.stop();
    } finally { vi.useRealTimers(); }
  });

  it('超时/导航失败记为 error，不覆盖之前的 ok / logged_out 判断', async () => {
    const dir = mkTmp();
    let now = 1_700_000_000_000;
    let shouldFail = false;

    const svc = new KeepLoginService({
      file: path.join(dir, 'keep-login.json'),
      getSession: () => makeSession(),
      now: () => now,
      random: () => 0.5,
      platform: 'win32',
      visitTab: async () => {
        if (shouldFail) throw new Error('后台标签操作超时（45000ms）');
        return {
          finalUrl: 'https://mail.google.com/mail/u/0/',
          title: 'Gmail',
          text: '收件箱',
          status: 200,
        };
      },
    });

    const added = svc.upsert({ url: 'https://mail.google.com/mail/u/0/', name: 'Gmail' });
    const okRes = await svc.checkNow(added.id);
    expect(okRes.lastResult).toBe('ok');
    expect(okRes.error).toBeUndefined();

    // 下次超时：保留 lastResult === 'ok'，只写 error
    now += 60_000;
    shouldFail = true;
    const errRes = await svc.checkNow(added.id);
    expect(errRes.lastResult).toBe('ok');
    expect(errRes.error).toContain('超时');
    expect(errRes.lastCheckAt).toBe(now);

    // 首次直接超时的新条目：lastResult 记为 error
    const added2 = svc.upsert({ url: 'https://outlook.live.com/mail/', name: 'Outlook' });
    const firstErr = await svc.checkNow(added2.id);
    expect(firstErr.lastResult).toBe('error');
    expect(firstErr.error).toContain('超时');
  });

  it('调度跳过条件：userControl、display===front、非 Windows 且非无界面主机均跳过且不写 lastCheckAt', async () => {
    const dir = mkTmp();
    const visit = vi.fn<() => Promise<PageCheckSnapshot>>();

    // 1. userControl === true
    let clock = Date.now();
    const svcUserEngine = fakeScheduler();
    const svcUser = new KeepLoginService({
      scheduler: svcUserEngine, now: () => clock,
      file: path.join(dir, 'kl-user.json'),
      getSession: () => makeSession({ isUserControl: () => true }),
      platform: 'win32',
      visitTab: visit,
    });
    const item1 = svcUser.upsert({ url: 'https://mail.google.com/' });
    svcUser.start();
    clock += 300_000;
    expect(await svcUserEngine.fire()).toBe(0);
    expect(svcUser.list()[0]!.lastCheckAt).toBeUndefined();
    expect(visit).not.toHaveBeenCalled();

    // 2. display === 'front'
    const svcFrontEngine = fakeScheduler();
    const svcFront = new KeepLoginService({
      scheduler: svcFrontEngine, now: () => clock,
      file: path.join(dir, 'kl-front.json'),
      getSession: () => makeSession({ displayState: () => 'front' }),
      platform: 'win32',
      visitTab: visit,
    });
    svcFront.upsert({ url: 'https://mail.google.com/' });
    svcFront.start();
    clock += 300_000;
    expect(await svcFrontEngine.fire()).toBe(0);
    expect(svcFront.list()[0]!.lastCheckAt).toBeUndefined();
    expect(visit).not.toHaveBeenCalled();

    // 3. macOS（非 Windows 且非无界面主机）
    const svcMacEngine = fakeScheduler();
    const svcMac = new KeepLoginService({
      scheduler: svcMacEngine, now: () => clock,
      file: path.join(dir, 'kl-mac.json'),
      getSession: () => makeSession(),
      platform: 'darwin',
      isHeadlessHost: () => false,
      visitTab: visit,
    });
    svcMac.upsert({ url: 'https://mail.google.com/' });
    svcMac.start();
    clock += 300_000;
    expect(await svcMacEngine.fire()).toBe(0);
    expect(svcMac.list()[0]!.lastCheckAt).toBeUndefined();
    expect(visit).not.toHaveBeenCalled();

    // 4. 无界面 Linux（headless === true）允许跑
    visit.mockResolvedValue({
      finalUrl: 'https://mail.google.com/',
      title: 'Gmail',
      text: 'Inbox',
      status: 200,
    });
    const svcHeadlessEngine = fakeScheduler();
    const svcHeadless = new KeepLoginService({
      scheduler: svcHeadlessEngine, now: () => clock,
      file: path.join(dir, 'kl-linux.json'),
      getSession: () => makeSession({ displayState: () => 'headless' }),
      platform: 'linux',
      isHeadlessHost: () => true,
      visitTab: visit,
    });
    svcHeadless.upsert({ url: 'https://mail.google.com/' });
    svcHeadless.start();
    clock += 300_000;
    expect(await svcHeadlessEngine.fire()).toBe(1);
    expect(svcHeadless.list()[0]!.lastResult).toBe('ok');
    expect(item1.id).toBeTruthy();
  });

  it('抖动（intervalHours + 0~2h）与风控退避（6h / 24h / 72h 递增，ok 后清零）', async () => {
    const dir = mkTmp();
    let now = 1_700_000_000_000;
    const H = 3_600_000;

    expect(computeNextRefreshAt({}, now, () => 0)).toBe(now + 24 * H);
    expect(computeNextRefreshAt({}, now, () => 0.5)).toBe(now + 25 * H);
    expect(computeNextRefreshAt({}, now, () => 1)).toBe(now + 26 * H);
    expect(riskBackoffHours(1)).toBe(6);
    expect(riskBackoffHours(2)).toBe(24);
    expect(riskBackoffHours(3)).toBe(72);
    expect(riskBackoffHours(5)).toBe(72);

    let mode: 'risk' | 'ok' = 'risk';
    const svcEngine = fakeScheduler();
    const svc = new KeepLoginService({
      scheduler: svcEngine,
      file: path.join(dir, 'kl-backoff.json'),
      getSession: () => makeSession(),
      now: () => now,
      random: () => 0.25, // +0.5h 抖动
      platform: 'win32',
      visitTab: async () =>
        mode === 'risk'
          ? { finalUrl: 'https://app.example.com/', title: '429', text: '', status: 429 }
          : { finalUrl: 'https://app.example.com/', title: 'Home', text: 'Welcome', status: 200 },
    });

    const item = svc.upsert({ url: 'https://app.example.com/', intervalHours: 24 });

    // 第 1 次风控：退避 6h
    svc.start();
    now += 300_000;
    expect(await svcEngine.fire()).toBe(1);
    let cur = svc.list()[0]!;
    expect(cur.lastResult).toBe('risk');
    expect(cur.backoffUntil).toBe(now + 6 * H);

    // 退避期未到：不跑
    await expect(svc.checkNow(item.id)).rejects.toMatchObject({ status: 409, code: 'risk_backoff' });
    now += 5 * H;
    expect(await svcEngine.fire()).toBe(0);

    // 到达 6h：第 2 次风控 → 退避 24h
    now += 1 * H;
    expect(await svcEngine.fire()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.backoffUntil).toBe(now + 24 * H);

    // 到达 24h：第 3 次风控 → 退避 72h
    now += 24 * H;
    expect(await svcEngine.fire()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.backoffUntil).toBe(now + 72 * H);

    // 到达 72h：恢复 ok → 清零退避与 riskStreak，按 24h + 0.5h 抖动排下次
    now += 72 * H;
    mode = 'ok';
    expect(await svcEngine.fire()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.lastResult).toBe('ok');
    expect(cur.backoffUntil).toBeUndefined();
    expect(cur.nextDueAt).toBe(now + 24.5 * H);

    // 再次风控从 6h 重新开始
    now += 25 * H;
    mode = 'risk';
    expect(await svcEngine.fire()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.backoffUntil).toBe(now + 6 * H);
    expect(item.id).toBeTruthy();
  });

  it('手动关联未绑定身份的凭据，只有完整快照确认凭据删除才清理', () => {
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), getSession: () => makeSession() });
    const item = svc.upsert({ url: 'https://example.com/', vaultItemId: 'v' });
    svc.syncFromVaultLogins([]);
    svc.syncFromVaultLogins([{ id: 'v', url: item.url }], new Set(['v']));
    expect(svc.list()).toEqual([item]);
    svc.syncFromVaultLogins([], new Set());
    expect(svc.list()).toEqual([]);
  });

  it('社交别名可清空，邮箱和保险箱同步及重载保留别名', () => {
    const opts = { file: path.join(mkTmp(), 'kl.json'), getSession: () => makeSession(), socialSites: true };
    const svc = new KeepLoginService(opts);
    const social = svc.list()[0]!;
    expect(svc.upsert({ ...social, alias: ' B站 ' }).alias).toBe('B站');
    const mail = { id: 'm', email: 'a@example.com', keepLogin: true, webLoginUrl: 'https://mail.example.com/' };
    const vault = { id: 'v', url: 'https://example.com/', profile: 'work' };
    svc.syncFromMail([mail]);
    svc.syncFromVaultLogins([vault]);
    for (const i of svc.list().filter(i => i.source !== 'social')) svc.upsert({ ...i, alias: i.id });
    svc.syncFromMail([{ ...mail, profile: 'work' }]);
    svc.syncFromVaultLogins([{ ...vault, username: 'me' }]);
    const again = new KeepLoginService(opts);
    for (const service of [svc, again]) {
      for (const id of ['mail_m', 'vault_v']) expect(service.list().find(i => i.id === id)?.alias).toBe(id);
    }
    expect(again.list()[0]?.alias).toBe('B站');
    expect(again.upsert({ ...social, alias: ' ' }).alias).toBeUndefined();
    expect(new KeepLoginService(opts).list()[0]?.alias).toBeUndefined();
  });

  it('未配置时使用社交组，保存清洗后的分组并区分空配置', () => {
    const opts = { file: path.join(mkTmp(), 'kl.json'), getSession: () => makeSession(), onChanged: vi.fn() };
    const svc = new KeepLoginService(opts);
    expect(svc.groups()).toEqual([{ id: 'social', name: '社交站点',
      sites: ['bilibili', 'douyin', 'xiaohongshu', 'youtube', 'tiktok', 'x', 'linuxdo'].map(p => 'social:' + p) }]);
    for (const bad of [null, [{}], [{ name: ' ' }], [{ name: 'a'.repeat(21) }], Array(31).fill({})]) {
      expect(() => svc.setGroups(bad)).toThrowError(expect.objectContaining({ status: 400 }));
    }
    expect(() => svc.setGroups([{ name: 'A' }, { name: ' A ' }]))
      .toThrowError(expect.objectContaining({ status: 400, message: '分组名重复' }));
    const sites = Array.from({ length: 201 }, (_, i) => 'host:' + i);
    const saved = svc.setGroups([
      { id: 'a', name: ' A ', sites: [1, 'bad', 'host:', 'host:x', 'host:x', 'social:x'] },
      { id: 'a', name: 'B', sites: ['host:x', ...sites] }, { name: 'C' },
    ]);
    expect(opts.onChanged).toHaveBeenCalledTimes(1);
    expect(saved[0]).toEqual({ id: 'a', name: 'A', sites: ['host:x', 'social:x'] });
    expect(saved[1]?.sites).toEqual(sites.slice(0, 200));
    expect(saved[2]?.id).toMatch(/^g_[a-f0-9]+$/);
    expect(new Set(saved.map(g => g.id)).size).toBe(3);
    expect(new KeepLoginService(opts).groups()).toEqual(saved);
    svc.setGroups([]);
    expect(new KeepLoginService(opts).groups()).toEqual([]);
  });

  it('按站点与身份独立保存备注，支持 trim、清空、80 字上限、失败回滚、清理与旧数据兼容', async () => {
    const file = path.join(mkTmp(), 'kl.json');
    const profiles = ['default', 'work'];
    const onChanged = vi.fn();
    const opts = { file, getSession: () => makeSession(), socialSites: true, listProfiles: () => profiles, onChanged };
    const svc = new KeepLoginService(opts);
    const a = svc.upsert({ url: 'https://mail.example.com/', profile: 'work', account: 'a@example.com' });
    const b = svc.upsert({ url: 'https://mail.example.com/', profile: 'work', account: 'b@example.com' });
    const otherSite = svc.upsert({ url: 'https://other.example.com/', profile: 'work', account: 'a@example.com' });
    const defSite = svc.upsert({ url: 'https://mail.example.com/', profile: 'default', account: 'a@example.com' });
    onChanged.mockClear();

    expect(() => svc.setProfileNote('', 'x')).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => svc.setProfileNote('missing', 'x')).toThrowError(expect.objectContaining({ status: 404 }));
    for (const bad of [null, undefined, 123, {}, 'a'.repeat(81)]) {
      expect(() => svc.setProfileNote(a.id, bad)).toThrowError(expect.objectContaining({ status: 400 }));
    }
    expect(onChanged).not.toHaveBeenCalled();

    const maxNote = 'a'.repeat(80);
    expect(svc.setProfileNote(a.id, `  ${maxNote}  `)).toBe(maxNote);
    expect(svc.setProfileNote(a.id, '  工作邮箱身份  ')).toBe('工作邮箱身份');
    expect(svc.setProfileNote('social_work_bilibili', ' B站小号 ')).toBe('B站小号');
    expect(onChanged).toHaveBeenCalledTimes(3);

    const view = await svc.listView();
    expect(view.find(i => i.id === a.id)?.profileNote).toBe('工作邮箱身份');
    expect(view.find(i => i.id === b.id)?.profileNote).toBe('工作邮箱身份');
    expect(view.find(i => i.id === otherSite.id)?.profileNote).toBeUndefined();
    expect(view.find(i => i.id === defSite.id)?.profileNote).toBeUndefined();
    expect(view.find(i => i.id === 'social_work_bilibili')?.profileNote).toBe('B站小号');
    expect(view.find(i => i.id === 'social_bilibili')?.profileNote).toBeUndefined();
    expect(view.find(i => i.id === 'social_work_douyin')?.profileNote).toBeUndefined();

    const reloaded = new KeepLoginService(opts);
    expect(reloaded.list().find(i => i.id === a.id)?.profileNote).toBe('工作邮箱身份');
    expect(reloaded.list().find(i => i.id === 'social_work_bilibili')?.profileNote).toBe('B站小号');

    // 保存失败时回滚内存状态且不广播
    onChanged.mockClear();
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => svc.setProfileNote(a.id, '新备注')).toThrow('disk full');
    writeSpy.mockRestore();
    expect(onChanged).not.toHaveBeenCalled();
    expect(svc.list().find(i => i.id === a.id)?.profileNote).toBe('工作邮箱身份');

    // 空白串清除备注并持久化
    expect(svc.setProfileNote('social_work_bilibili', '   ')).toBeUndefined();
    expect(svc.list().find(i => i.id === 'social_work_bilibili')?.profileNote).toBeUndefined();
    expect(new KeepLoginService(opts).list().find(i => i.id === 'social_work_bilibili')?.profileNote).toBeUndefined();

    // 删除同站点同身份的其中一个账号时保留备注，删掉最后一个后清理备注
    svc.remove(a.id);
    expect(svc.list().find(i => i.id === b.id)?.profileNote).toBe('工作邮箱身份');
    svc.remove(b.id);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).profileNotes).toBeUndefined();

    // 删除身份时清理该身份的所有备注，保留其他身份备注
    svc.setProfileNote(otherSite.id, '工作站');
    svc.setProfileNote(defSite.id, '默认站');
    profiles.pop();
    svc.removeProfile('work');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).profileNotes).toEqual({
      'host:mail.example.com': { default: '默认站' },
    });

    // 兼容旧数据（无 profileNotes）以及忽略异常 profileNotes 项
    const legacyFile = path.join(mkTmp(), 'legacy.json');
    fs.writeFileSync(legacyFile, JSON.stringify({ items: [{ id: 'k1', url: 'https://example.com/' }] }));
    expect(new KeepLoginService({ file: legacyFile, getSession: () => makeSession() }).list()[0]?.profileNote).toBeUndefined();

    const dirtyFile = path.join(mkTmp(), 'dirty.json');
    fs.writeFileSync(dirtyFile, JSON.stringify({
      items: [{ id: 'k1', url: 'https://example.com/' }],
      profileNotes: {
        bad: { default: 'ignored' },
        'host:example.com': { default: ' 保留 ', empty: '  ', long: 'x'.repeat(81), num: 123 },
      },
    }));
    expect(new KeepLoginService({ file: dirtyFile, getSession: () => makeSession() }).list()[0]?.profileNote).toBe('保留');
  });

  it('HTTP /api/browser/keep-login/profile-note 受保险箱解锁和 session 路由保护', async () => {
    const dir = mkTmp();
    const store = new StateStore(path.join(dir, 'state.json'));
    const gh = new FakeVaultGitHub();
    const vault = new VaultService({
      dir: () => path.join(dir, 'vault'),
      keystore: new MemoryVaultKeystore(),
      fetch: gh.fetch,
      getToken: async () => 'fake-token',
      autoDiscover: false,
      debounceMs: 60_000,
      intervalMs: 60 * 60 * 1000,
      snapshotIntervalMs: 60 * 60 * 1000,
    });
    await vault.setupBegin();
    await vault.setupConfirm(true);
    const keepLogin = new KeepLoginService({ file: path.join(dir, 'kl.json'), getSession: () => makeSession() });
    const item = keepLogin.upsert({ url: 'https://example.com/', profile: 'default' });
    let port = 0;
    const sessionToken = 'session-tok-kl';
    const agentToken = 'agent-tok-kl';
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces: new Workspaces(store),
      store,
      sessions: {} as HttpDeps['sessions'],
      manager: { runningCount: () => 0 } as unknown as HttpDeps['manager'],
      account: { get: async () => null },
      usage: { get: async () => null },
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
      authToken: sessionToken,
      agentToken,
      browser: { allTabs: () => [] } as unknown as HttpDeps['browser'],
      keepLogin,
      vault,
    } as HttpDeps);
    const server = http.createServer(handler);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const call = async (method: string, reqPath: string, opts: { body?: unknown; headers?: Record<string, string>; agent?: boolean } = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
        method,
        headers: {
          'x-cosyee-token': opts.agent ? agentToken : sessionToken,
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...opts.headers,
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    try {
      expect((await call('PUT', '/api/browser/keep-login/profile-note', { body: { id: item.id, note: '代理' }, agent: true })).status).toBe(403);
      expect((await call('PUT', '/api/browser/keep-login/profile-note', { body: { id: item.id, note: ' 主号 ' } }))).toEqual({
        status: 200,
        json: { ok: true, profileNote: '主号' },
      });
      expect((await call('GET', '/api/browser/keep-login')).json.items[0].profileNote).toBe('主号');

      await vault.setMaster('secret', { current: null });
      expect((await call('PUT', '/api/browser/keep-login/profile-note', { body: { id: item.id, note: '锁定期间' } })).status).toBe(403);
      const { token } = await vault.unlock('secret');
      const headers = { 'x-cosyee-vault-unlock': token };
      expect((await call('PUT', '/api/browser/keep-login/profile-note', { body: { id: item.id, note: '' }, headers }))).toEqual({
        status: 200,
        json: { ok: true },
      });
      expect((await call('GET', '/api/browser/keep-login', { headers })).json.items[0].profileNote).toBeUndefined();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      vault.dispose();
    }
  });

  it('Vault 自动同步保留暂停和 OTP，重复快照不写入，解绑取消调度', () => {
    const scheduler = fakeScheduler();
    const onChanged = vi.fn();
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), scheduler, onChanged, getSession: () => makeSession() });
    svc.start();
    const acc = { id: 'a', url: 'https://example.com', profile: 'work', username: 'me' };
    svc.syncFromVaultLogins([acc, { ...acc, id: 'bad', url: 'file:///tmp' }, { ...acc, id: 'old', profile: ' ' }]);
    expect(svc.list()).toMatchObject([{ id: 'vault_a', vaultItemId: 'a', account: 'me', enabled: true }]);
    svc.upsert({ id: 'vault_a', url: acc.url, enabled: false, otpItemId: 'otp' });
    onChanged.mockClear();
    svc.syncFromVaultLogins([acc]);
    expect(onChanged).not.toHaveBeenCalled();
    svc.syncFromVaultLogins([{ ...acc, username: '', profile: 'home', url: 'https://other.com' }]);
    expect(svc.list()).toMatchObject([{ id: 'vault_a', enabled: false, otpItemId: 'otp', profile: 'home', expectHost: 'other.com' }]);
    expect(svc.list()[0]?.account).toBeUndefined();
    svc.syncFromVaultLogins([], new Set(['a']));
    expect(svc.list()).toEqual([]);
    expect(scheduler.jobs.size).toBe(0);
  });

  it('按身份、域名和忽略大小写的账号关联已有手动记录', () => {
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), getSession: () => makeSession() });
    const item = svc.upsert({ url: 'https://example.com/', profile: 'work', account: 'ME', enabled: false });
    svc.syncFromVaultLogins([{ id: 'v', url: item.url, profile: 'work', username: 'me' }]);
    expect(svc.list()).toMatchObject([{ id: item.id, vaultItemId: 'v', enabled: false }]);
  });

  it('新增身份独立读取社交状态，邮箱换身份后原地更新，删除身份清理全部调度与持久化条目', async () => {
    const file = path.join(mkTmp(), 'kl.json');
    const profiles = ['default'];
    const scheduler = fakeScheduler();
    const states = vi.fn(async (p: string) => ({ states: { bilibili: p === 'work' } }));
    const svc = new KeepLoginService({ file, scheduler, getSession: () => makeSession(), socialSites: true,
      listProfiles: () => profiles, social: { states, cooldownUntil: () => null, markBlocked: vi.fn() } });
    svc.start();
    expect(await svc.listView('unknown')).toEqual([]);
    profiles.push('work');
    const items = await svc.listView();
    expect(items).toHaveLength(14);
    expect(items.find(i => i.id === 'social_bilibili')?.socialLoggedIn).toBe(false);
    expect(items.find(i => i.id === 'social_work_bilibili')?.socialLoggedIn).toBe(true);
    expect(states).toHaveBeenCalledTimes(2);
    const mail = { id: 'm', email: 'a@example.com', keepLogin: true, webLoginUrl: 'https://mail.example.com/' };
    svc.syncFromMail([mail]);
    svc.syncFromMail([{ ...mail, profile: ' work ' }]);
    expect(svc.list().filter(i => i.source === 'mail')).toMatchObject([{ id: 'mail_m', profile: 'work' }]);
    svc.upsert({ url: 'https://example.com', profile: 'work' });
    expect(scheduler.jobs.size).toBe(16);
    profiles.pop();
    svc.removeProfile('work');
    svc.removeProfile('default');
    expect(svc.list('work')).toEqual([]);
    expect(scheduler.jobs.size).toBe(7);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).items).toHaveLength(7);
  });

  it('syncFromMail 增改删同步且不影响 manual 条目', () => {
    const dir = mkTmp();
    const onChanged = vi.fn();
    const svc = new KeepLoginService({
      file: path.join(dir, 'kl-mail.json'),
      getSession: () => makeSession(),
      onChanged,
    });

    const manual = svc.upsert({ url: 'https://github.com/', name: 'GitHub' });
    onChanged.mockClear();

    // 登记两个邮箱（一个开启 keepLogin 且有 URL，一个未开启）
    svc.syncFromMail([
      { id: 'acc1', email: 'a@gmail.com', webLoginUrl: 'https://mail.google.com/', keepLogin: true },
      { id: 'acc2', email: 'b@outlook.com', webLoginUrl: 'https://outlook.live.com/mail/', keepLogin: false },
      { id: 'acc3', email: 'c@qq.com', keepLogin: true },
    ]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(svc.list().map((i) => ({ id: i.id, source: i.source, url: i.url }))).toEqual([
      { id: manual.id, source: 'manual', url: 'https://github.com/' },
      { id: 'mail_acc1', source: 'mail', url: 'https://mail.google.com/' },
    ]);

    // 幂等调用不重复触发 onChanged
    onChanged.mockClear();
    svc.syncFromMail([
      { id: 'acc1', email: 'a@gmail.com', webLoginUrl: 'https://mail.google.com/', keepLogin: true },
    ]);
    expect(onChanged).not.toHaveBeenCalled();

    // 更新 URL 与新增第二个邮箱
    svc.syncFromMail([
      { id: 'acc1', email: 'a@gmail.com', webLoginUrl: 'https://mail.google.com/mail/u/0/', keepLogin: true },
      { id: 'acc2', email: 'b@outlook.com', webLoginUrl: 'https://outlook.live.com/mail/', keepLogin: true },
    ]);
    expect(svc.list().filter((i) => i.source === 'mail')).toHaveLength(2);

    // 关掉 acc1、删除 acc2 → 仅剩 manual
    svc.syncFromMail([{ id: 'acc1', email: 'a@gmail.com', webLoginUrl: 'https://mail.google.com/', keepLogin: false }]);
    expect(svc.list().map((i) => i.id)).toEqual([manual.id]);
  });

  it('掉线广播去重：非 logged_out → logged_out 只广播一次，恢复 ok 后再次掉线重新广播', async () => {
    const dir = mkTmp();
    let now = 1_700_000_000_000;
    const loggedOutEvents: KeepLoginItem[] = [];
    const onChanged = vi.fn();

    let loggedIn = true;
    const svc = new KeepLoginService({
      file: path.join(dir, 'kl-notify.json'),
      getSession: () =>
        makeSession({
          cookies: async () => [
            {
              name: 'SID',
              value: 'secret-cookie-value-must-never-be-stored',
              domain: '.google.com',
              path: '/',
              expires: Math.floor((now + 86_400_000) / 1000),
              httpOnly: true,
              secure: true,
            },
          ],
        }),
      onLoggedOut: (item) => loggedOutEvents.push(item),
      onChanged,
      now: () => now,
      platform: 'win32',
      visitTab: async () =>
        loggedIn
          ? { finalUrl: 'https://mail.google.com/mail/u/0/', title: 'Gmail', text: '收件箱', status: 200 }
          : {
              finalUrl: 'https://accounts.google.com/ServiceLogin',
              title: 'Sign in - Google Accounts',
              text: 'Sign in',
              status: 200,
            },
    });

    const item = svc.upsert({ url: 'https://mail.google.com/mail/u/0/', name: 'Gmail' });

    // 1. 首次 ok
    await svc.checkNow(item.id);
    expect(loggedOutEvents).toHaveLength(0);
    expect(svc.list()[0]!.cookieExpiresAt).toBe(Math.floor((now + 86_400_000) / 1000) * 1000);

    // 持久化文件绝不含 cookie 值与页面正文
    const rawFile = fs.readFileSync(path.join(dir, 'kl-notify.json'), 'utf8');
    expect(rawFile).not.toContain('secret-cookie-value-must-never-be-stored');

    // 2. 变为 logged_out → 广播一次
    now += 10_000;
    loggedIn = false;
    await svc.checkNow(item.id);
    expect(loggedOutEvents).toHaveLength(1);
    expect(loggedOutEvents[0]!.notifiedAt).toBe(now);

    // 3. 仍然 logged_out → 不重复广播
    now += 10_000;
    await svc.checkNow(item.id);
    expect(loggedOutEvents).toHaveLength(1);

    // 4. 恢复 ok → 清空 notifiedAt
    now += 10_000;
    loggedIn = true;
    await svc.checkNow(item.id);
    expect(svc.list()[0]!.notifiedAt).toBeUndefined();

    // 5. 再次掉线 → 重新广播一次
    now += 10_000;
    loggedIn = false;
    await svc.checkNow(item.id);
    expect(loggedOutEvents).toHaveLength(2);
  });

  it('按身份、主机、账号合并并双向同步暂停，删除时注销', () => {
    const scheduler = fakeScheduler();
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), scheduler, getSession: () => makeSession() });
    svc.start();
    const url = 'https://mail.google.com/';
    const item = svc.upsert({ url, account: 'A@example.com', vaultItemId: 'v' });
    const key = 'browser.keepLogin.refresh:' + item.id;
    expect(scheduler.jobs.has(key)).toBe(true);
    svc.syncFromMail([{ id: 'm', email: 'a@example.com', keepLogin: true, webLoginUrl: url }]);
    expect(svc.list()).toMatchObject([{ id: item.id, vaultItemId: 'v', mailAccountId: 'm' }]);
    svc.upsert({ url, id: item.id, enabled: false });
    expect(scheduler.paused.has(key)).toBe(true);
    scheduler.resume(key);
    expect(svc.list()[0].enabled).toBe(true);
    scheduler.pause(key);
    expect(svc.list()[0].enabled).toBe(false);
    svc.upsert({ url, id: item.id, enabled: true, vaultItemId: '' });
    expect(scheduler.paused.has(key)).toBe(false);
    expect(svc.list()[0].vaultItemId).toBeUndefined();
    svc.remove(item.id);
    expect(scheduler.jobs.size).toBe(0);
  });

  it('兼容旧文件，重写 cookie 只保留四个字段', () => {
    const file = path.join(mkTmp(), 'kl-old.json');
    const url = 'https://example.com/';
    fs.writeFileSync(file, JSON.stringify({ items: [{ id: 'old', url, lastCheckAt: 100, cookies: [
      { name: 'auth', domain: 'example.com', expiresAt: null, httpOnly: true, value: 'secret' },
    ] }] }));
    const svc = new KeepLoginService({ file, getSession: () => makeSession() });
    expect(svc.list()[0]).toMatchObject({ lastRefreshAt: 100, enabled: true, profile: 'default' });
    svc.upsert({ id: 'old', url, account: '' });
    expect(fs.readFileSync(file, 'utf8')).not.toContain('secret');
  });

  it('同域优先当前身份，否则仅回退未绑定账号，拒绝跨身份关联', async () => {
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), getSession: () => makeSession() });
    const item = svc.upsert({ url: 'https://example.com', vaultItemId: 'other' });
    const entries = ['other', 'default', ''].map(id => ({ id: id || 'free', title: id, params: {
      'login.url': item.url, 'login.profile': id, 'login.password': { has: true },
    } } as unknown as VaultItemView));
    const vault = { listItems: (filter?: { type?: string }) => filter?.type === 'login' ? entries : [], revealParam: vi.fn() };
    expect(credentialCandidates(item, vault).map(c => c.id)).toEqual(['default']);
    expect(credentialCandidates({ ...item, profile: 'new' }, vault).map(c => c.id)).toEqual(['free']);
    expect(await resolveLoginPlan(item, vault)).toBeNull();
    expect(vault.revealParam).not.toHaveBeenCalled();
  });

  it('按域名筛选登录候选，拒绝不匹配的关联 id，优先使用内置 OTP', async () => {
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), getSession: () => makeSession() });
    const item = svc.upsert({ url: 'https://example.com', account: 'user', vaultItemId: 'wrong' });
    const entries = ['wrong', 'second', 'user'].map(id => ({ id, title: id, params: {
      'login.url': [id === 'wrong' ? 'https://other.example' : item.url], 'login.username': id,
      'login.password': { has: true }, 'otp.seed': { has: id === 'user' },
    } } as unknown as VaultItemView));
    const vault = { listItems: (filter?: { type?: string }) => filter?.type === 'login' ? entries : [],
      revealParam: vi.fn(() => 'secret') };
    expect(credentialCandidates(item, vault).map(c => c.id)).toEqual(['user', 'second']);
    expect(await resolveLoginPlan(item, vault)).toBeNull();
    expect(vault.revealParam).not.toHaveBeenCalled();
    const twoFa = { getCode: vi.fn(() => ({ code: '123456', remaining: 10, period: 30 })) };
    const plan = await resolveLoginPlan({ ...item, vaultItemId: 'user' }, vault, undefined, twoFa);
    plan?.getCode?.();
    expect(twoFa.getCode).toHaveBeenCalledWith('user');
  });

  it('邮箱条目用网页登录用户名（没填用邮箱地址）和邮箱里的网页密码', async () => {
    const item = { id: 'k', url: 'https://www.icloud.com/mail/', expectHost: 'www.icloud.com', logoutHosts: [], source: 'mail',
      mailAccountId: 'm2', account: 'packet.bit6q@icloud.com' } as unknown as KeepLoginItem;
    const vault = { listItems: () => [], revealParam: vi.fn((): string | null => null) };
    const acc = { id: 'm2', email: 'packet.bit6q@icloud.com', webLoginUrl: 'https://www.icloud.com/mail/', hasWebPassword: true } as
      { id: string; email: string; webLoginUrl: string; hasWebPassword: boolean; webUsername?: string };
    const mail = { getAccount: () => acc, revealAccountField: vi.fn(async () => 'web-pass') } as unknown as
      Parameters<typeof resolveLoginPlan>[2];
    expect(credentialCandidates(item, vault, mail)[0]).toMatchObject({ kind: 'mail', username: acc.email, hasPassword: true });
    expect(await resolveLoginPlan(item, vault, mail)).toMatchObject({ username: acc.email, password: 'web-pass' });
    acc.webUsername = 'apple-id@example.com';
    expect(await resolveLoginPlan(item, vault, mail)).toMatchObject({ username: 'apple-id@example.com' });
  });

  it('登录互斥，成功后立即检查，即使可见标签在前台', async () => {
    const url = 'https://example.com/';
    const visitTab = vi.fn(async () => ({ finalUrl: url, status: 200, title: 'Inbox', text: 'Welcome' }));
    const session = makeSession({ displayState: () => 'front',
      runLoginFlow: async () => ({ ok: true, step: 'done', message: '完成' }) });
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), getSession: () => session, visitTab });
    const { id } = svc.upsert({ url });
    const resolve = async () => ({ expectHost: 'example.com', logoutHosts: [], username: 'u', password: 'p' });
    const login = svc.login(id, resolve);
    await expect(svc.login(id, resolve)).rejects.toMatchObject({ status: 409, code: 'login_busy' });
    expect((await login).ok).toBe(true);
    expect(visitTab).toHaveBeenCalledOnce();
    await expect(svc.checkNow(id)).rejects.toMatchObject({ status: 409, code: 'browser_busy' });
  });

  it('到期续期无效只通知一次，手动成功后清除', async () => {
    const scheduler = fakeScheduler();
    let now = 1700000000000;
    const expiry = now + 3600000;
    const onLoggedOut = vi.fn();
    const url = 'https://github.com/';
    const svc = new KeepLoginService({ file: path.join(mkTmp(), 'kl.json'), scheduler, platform: 'win32',
      now: () => now, random: () => 0, onLoggedOut,
      getSession: () => makeSession({ cookies: async () => [{ name: 'user_session', domain: 'github.com',
        expires: expiry / 1000, value: 'private', httpOnly: true, secure: true, path: '/' }] }),
      visitTab: async () => ({ finalUrl: url, title: 'Home', text: 'Welcome', status: 200 }) });
    svc.start();
    const item = svc.upsert({ url });
    await svc.checkNow(item.id);
    now = expiry - 600000;
    await scheduler.fire();
    expect(svc.list()[0]).toMatchObject({ renewState: 'unchanged', nextDueAt: now + 86400000 });
    expect(onLoggedOut).toHaveBeenCalledTimes(1);
    await svc.checkNow(item.id);
    expect(svc.list()[0].renewState).toBeUndefined();
    expect(onLoggedOut).toHaveBeenCalledTimes(1);
  });

  describe('社交站点固定条目', () => {
    const H = 3600000;
    const sess = (value: string) => ({ name: 'SESSDATA', domain: '.bilibili.com', expires: 1800000000, value,
      httpOnly: true, secure: true, path: '/' } as BrowserCookie);
    function setup(opts: { loggedIn?: boolean | null; cooldown?: number | null; page?: Partial<PageCheckSnapshot>; cookie?: string } = {}) {
      const scheduler = fakeScheduler();
      const clock = { now: 1700000000000 };
      const now = clock.now;
      const file = path.join(mkTmp(), 'kl.json');
      const visitTab = vi.fn(async () => ({ finalUrl: 'https://www.bilibili.com/', title: '哔哩哔哩', text: '推荐视频', status: 200, ...opts.page }));
      const markBlocked = vi.fn();
      const onLoggedOut = vi.fn();
      const social = { states: vi.fn(async () => ({ states: { bilibili: opts.loggedIn ?? true, douyin: false } })),
        cooldownUntil: vi.fn(() => opts.cooldown ?? null), markBlocked };
      const svc = new KeepLoginService({ file, scheduler, platform: 'win32', now: () => clock.now, random: () => 0, socialSites: true,
        social, visitTab, onLoggedOut, getSession: () => makeSession({ cookies: async () => opts.cookie === undefined ? [sess('v')] : opts.cookie ? [sess(opts.cookie)] : [] }) });
      svc.start();
      const run = async (id: string, manual = true) => {
        const skip = vi.fn();
        await scheduler.jobs.get('browser.keepLogin.refresh:' + id)!.run({ now: () => clock.now, signal: new AbortController().signal,
          attempt: 0, setNextAt: vi.fn(), skip, manual } as never);
        return skip;
      };
      return { svc, scheduler, visitTab, markBlocked, social, file, now, clock, run, onLoggedOut };
    }

    it('补齐 7 个要登录的站点，公众号不列，已存在只修正站点信息', () => {
      const { svc, scheduler, file } = setup();
      const social = svc.list().filter(i => i.source === 'social');
      expect(social.map(i => i.platform)).toEqual(['bilibili', 'douyin', 'xiaohongshu', 'youtube', 'tiktok', 'x', 'linuxdo']);
      expect(social[0]).toMatchObject({ id: 'social_bilibili', url: 'https://www.bilibili.com/', expectHost: 'bilibili.com',
        name: 'B站', enabled: true, intervalHours: 24, profile: 'default' });
      expect(scheduler.jobs.has('browser.keepLogin.refresh:social_bilibili')).toBe(true);
      svc.upsert({ id: 'social_bilibili', url: 'https://evil.example/', name: 'x', enabled: false });
      const again = new KeepLoginService({ file, getSession: () => makeSession(), socialSites: true });
      expect(again.list().filter(i => i.source === 'social')).toHaveLength(7);
      expect(again.get('social_bilibili')).toMatchObject({ url: 'https://www.bilibili.com/', name: 'B站', enabled: false });
    });

    it('不可删除，不能新建或重复添加同站点', () => {
      const { svc } = setup();
      expect(() => svc.remove('social_douyin')).toThrow(expect.objectContaining({ status: 409, code: 'social_fixed' }));
      expect(() => svc.upsert({ url: 'https://www.bilibili.com/', expectHost: 'bilibili.com' }))
        .toThrow(expect.objectContaining({ status: 409, code: 'social_fixed' }));
      expect(() => svc.upsert({ url: 'https://a.example/', source: 'social' })).toThrow(expect.objectContaining({ status: 400 }));
    });

    it('未登录跳过且不访问页面、不发掉线提醒', async () => {
      const { svc, run, visitTab, onLoggedOut } = setup({ loggedIn: false });
      const skip = await run('social_bilibili');
      expect(skip).toHaveBeenCalledWith('未登录，跳过');
      expect(visitTab).not.toHaveBeenCalled();
      expect(onLoggedOut).not.toHaveBeenCalled();
      expect(svc.get('social_bilibili')).toMatchObject({ lastResult: 'logged_out', error: '未登录' });
      await svc.checkNow('social_bilibili');
      expect(visitTab).not.toHaveBeenCalled();
    });

    it('冷却中跳过并排到冷却结束；手动立即刷新返回 409', async () => {
      const { svc, run, visitTab, now, clock } = setup({ cooldown: 1700000000000 + H });
      clock.now = now + 10 * 60000;
      const skip = await run('social_bilibili', false);
      expect(skip).toHaveBeenCalledWith('站点冷却中');
      expect(visitTab).not.toHaveBeenCalled();
      expect(svc.get('social_bilibili').nextDueAt).toBe(now + H);
      await expect(svc.checkNow('social_bilibili')).rejects.toMatchObject({ status: 409, code: 'site_cooldown' });
    });

    it('已登录正常续期，以登录 Cookie 为准；风控时站点同步冷却', async () => {
      const { svc, run, visitTab, markBlocked } = setup({ page: { text: '扫码登录 推荐' } });
      await run('social_bilibili');
      expect(visitTab).toHaveBeenCalledOnce();
      expect(svc.get('social_bilibili').lastResult).toBe('ok');
      const risky = setup({ page: { status: 412 } });
      await risky.run('social_bilibili');
      expect(risky.svc.get('social_bilibili')).toMatchObject({ lastResult: 'risk', riskStreak: 1 });
      expect(risky.markBlocked).toHaveBeenCalledWith('bilibili', expect.any(String));
      expect(markBlocked).not.toHaveBeenCalled();
    });

    it('列表附带登录态与冷却', async () => {
      const { svc } = setup({ cooldown: 1700000000000 + H });
      const view = await svc.listView();
      expect(view.find(i => i.id === 'social_bilibili')).toMatchObject({ socialLoggedIn: true, cooldownUntil: 1700000000000 + H });
      expect(view.find(i => i.id === 'social_douyin')).toMatchObject({ socialLoggedIn: false });
      expect(view.find(i => i.id === 'social_x')?.socialLoggedIn).toBeNull();
    });
  });
});

describe('登录 cookie 与排期', () => {
  const H = 3600000;
  const cookie = (name: string, expiresAt: number | null, httpOnly = true, domain = 'example.com') =>
    ({ name, expiresAt, httpOnly, domain });
  it('优先指定、规则、启发式，排除统计和短期 cookie', () => {
    const google = [cookie('NID', H, true, '.google.com'), cookie('SID', 2 * H, false, '.google.com')];
    expect(pickLoginCookie(google, 'mail.google.com', undefined, 0).name).toBe('SID');
    expect(pickLoginCookie(google, 'mail.google.com', 'NID', 0).name).toBe('NID');
    expect(pickLoginCookie(google, 'mail.google.com', 'missing', 0).name).toBeUndefined();
    expect(pickLoginCookie([cookie('_ga_x', H), cookie('short', H - 1), cookie('plain', H, false),
      cookie('auth', 2 * H)], 'example.com', undefined, 0).name).toBe('auth');
    expect(pickLoginCookie([cookie('session', null)], 'example.com').kind).toBe('session');
    expect(extractAccountFromTitle('收件箱 - x@gmail.com - Gmail')).toBe('x@gmail.com');
  });

  it('提前十分钟，受下限、退避、例行时间和上次结果约束', () => {
    const item = { expiryKind: 'cookie' as const, cookieExpiresAt: H, lastCheckAt: 0 };
    const next = (extra: Partial<KeepLoginItem>) => computeNextRefreshAt({ ...item, ...extra }, 0, () => 0);
    expect(next({})).toBe(H - 600000);
    expect(next({ lastRefreshAt: H })).toBe(1.5 * H);
    expect(next({ backoffUntil: 2 * H })).toBe(2 * H);
    expect(next({ renewState: 'unchanged' })).toBe(24 * H);
    expect(next({ cookieExpiresAt: 30 * H })).toBe(24 * H);
    expect(renewalResult(H, H + 60000)).toBe('extended');
    expect(renewalResult(H, H + 59999)).toBe('unchanged');
  });
});

describe('可见标签登录', () => {
  const plan = { expectHost: 'example.com', logoutHosts: [], username: 'private-user', password: 'private-pass' };
  function fake(finalUrl: string, captcha = false, iframe = false) {
    return vi.fn(async (method: string, _params: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Input.insertText') throw new Error(plan.password);
      return { result: { value: { finalUrl, text: '', title: '', status: 200, ready: true, focused: true,
        choices: [], fields: { password: [{}] }, captcha, iframe } } };
    });
  }
  it.each([
    ['https://example.com.evil.test/', false, false, 'host'],
    ['https://accounts.google.com/', true, false, 'risk'],
    ['https://example.com/', false, true, 'iframe'],
  ] as const)('停止于 %s %s %s', async (url, captcha, iframe, step) => {
    const send = fake(url, captcha, iframe);
    expect(await runLoginSteps(send, plan, new AbortController().signal, async () => {})).toMatchObject({ ok: false, step });
    expect(send.mock.calls.some(([method]) => method.startsWith('Input.'))).toBe(false);
  });
  it('凭据仅在 insertText 中发送，CDP 错误也不回传或记录凭据', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const send = fake('https://example.com/');
    const result = await runLoginSteps(send, plan, new AbortController().signal, async () => {});
    expect(send).toHaveBeenCalledWith('Input.insertText', { text: plan.password });
    expect(JSON.stringify([result, log.mock.calls, send.mock.calls.filter(([m]) => m !== 'Input.insertText')]))
      .not.toMatch(/private-user|private-pass/);
  });

  // 主帧是 iCloud 落地页（只有 iframe），子帧是跨站 OOPIF 的 Apple 登录表单
  function framed(childUrl: string) {
    const top = { finalUrl: 'https://www.icloud.com/mail/', text: '', title: 'iCloud', status: 200, ready: true, focused: true,
      choices: [], fields: {}, captcha: false, iframe: true };
    const form = { ...top, finalUrl: childUrl, title: '', iframe: false, fields: { password: [{ x: 10, y: 20 }] } };
    const send = vi.fn(async (method: string, params: Record<string, unknown>, session?: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' }, childFrames: [{ frame: { id: 'f1', url: childUrl } }] } };
      if (method === 'Page.createIsolatedWorld') {
        if (params.frameId === 'f1' && !session) throw new Error('OOPIF');
        return { executionContextId: session ? 2 : 1 };
      }
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 7 };
      if (method === 'DOM.getBoxModel') return { model: { content: [100, 200, 0, 0, 0, 0, 0, 0] } };
      if (method === 'Runtime.evaluate') return { result: { value: params.contextId === 2 ? form : top } };
      return {};
    });
    const frames = { attach: vi.fn(async () => 's1'), detach: vi.fn(async () => {}) };
    return { send, frames };
  }
  const apple = { ...plan, expectHost: 'www.icloud.com' };
  it('白名单主机的跨站 iframe 里填写，点击坐标加上 iframe 偏移，结束后断开子帧会话', async () => {
    const { send, frames } = framed('https://idmsa.apple.com/appleauth/auth/signin');
    await runLoginSteps(send, apple, new AbortController().signal, async () => {}, frames);
    expect(frames.attach).toHaveBeenCalledWith('f1');
    expect(send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ contextId: 2 }), 's1');
    expect(send).toHaveBeenCalledWith('Input.dispatchMouseEvent', expect.objectContaining({ x: 110, y: 220 }));
    expect(send).toHaveBeenCalledWith('Input.insertText', { text: apple.password });
    expect(frames.detach).toHaveBeenCalledWith('s1');
  });
  it.each(['https://evil.test/login', 'http://idmsa.apple.com/'])('非白名单或非 HTTPS 的 iframe 仍然停下：%s', async (url) => {
    const { send, frames } = framed(url);
    expect(await runLoginSteps(send, apple, new AbortController().signal, async () => {}, frames)).toMatchObject({ ok: false, step: 'iframe' });
    expect(frames.attach).not.toHaveBeenCalled();
    expect(send.mock.calls.some(([method]) => method.startsWith('Input.'))).toBe(false);
  });
});
