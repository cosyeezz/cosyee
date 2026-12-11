import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDisplay, KeepLoginItem } from '@cosyee/shared';
import { ensureRestoreOnStartup } from './chrome.js';
import {
  KeepLoginService,
  computeNextDueAt,
  earliestCookieExpiryMs,
  evaluateKeepLoginPage,
  riskBackoffHours,
  type KeepLoginSessionLike,
  type PageCheckSnapshot,
} from './keepLogin.js';
import type { BrowserCookie } from './manager.js';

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
  function makeSession(overrides: Partial<KeepLoginSessionLike> = {}): KeepLoginSessionLike {
    return {
      isUserControl: () => false,
      displayState: () => 'hidden' as BrowserDisplay,
      cdpUrl: async () => 'ws://127.0.0.1:9222/devtools/browser/test',
      cookies: async () => [] as BrowserCookie[],
      ...overrides,
    };
  }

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
    const svcUser = new KeepLoginService({
      file: path.join(dir, 'kl-user.json'),
      getSession: () => makeSession({ isUserControl: () => true }),
      platform: 'win32',
      visitTab: visit,
    });
    const item1 = svcUser.upsert({ url: 'https://mail.google.com/' });
    expect(await svcUser.runDueOnce()).toBe(0);
    expect(svcUser.list()[0]!.lastCheckAt).toBeUndefined();
    expect(visit).not.toHaveBeenCalled();

    // 2. display === 'front'
    const svcFront = new KeepLoginService({
      file: path.join(dir, 'kl-front.json'),
      getSession: () => makeSession({ displayState: () => 'front' }),
      platform: 'win32',
      visitTab: visit,
    });
    svcFront.upsert({ url: 'https://mail.google.com/' });
    expect(await svcFront.runDueOnce()).toBe(0);
    expect(svcFront.list()[0]!.lastCheckAt).toBeUndefined();
    expect(visit).not.toHaveBeenCalled();

    // 3. macOS（非 Windows 且非无界面主机）
    const svcMac = new KeepLoginService({
      file: path.join(dir, 'kl-mac.json'),
      getSession: () => makeSession(),
      platform: 'darwin',
      isHeadlessHost: () => false,
      visitTab: visit,
    });
    svcMac.upsert({ url: 'https://mail.google.com/' });
    expect(await svcMac.runDueOnce()).toBe(0);
    expect(svcMac.list()[0]!.lastCheckAt).toBeUndefined();
    expect(visit).not.toHaveBeenCalled();

    // 4. 无界面 Linux（headless === true）允许跑
    visit.mockResolvedValue({
      finalUrl: 'https://mail.google.com/',
      title: 'Gmail',
      text: 'Inbox',
      status: 200,
    });
    const svcHeadless = new KeepLoginService({
      file: path.join(dir, 'kl-linux.json'),
      getSession: () => makeSession({ displayState: () => 'headless' }),
      platform: 'linux',
      isHeadlessHost: () => true,
      visitTab: visit,
    });
    svcHeadless.upsert({ url: 'https://mail.google.com/' });
    expect(await svcHeadless.runDueOnce()).toBe(1);
    expect(svcHeadless.list()[0]!.lastResult).toBe('ok');
    expect(item1.id).toBeTruthy();
  });

  it('抖动（intervalHours + 0~2h）与风控退避（6h / 24h / 72h 递增，ok 后清零）', async () => {
    const dir = mkTmp();
    let now = 1_700_000_000_000;
    const H = 3_600_000;

    expect(computeNextDueAt(now, 24, () => 0)).toBe(now + 24 * H);
    expect(computeNextDueAt(now, 24, () => 0.5)).toBe(now + 25 * H);
    expect(computeNextDueAt(now, 24, () => 1)).toBe(now + 26 * H);
    expect(riskBackoffHours(1)).toBe(6);
    expect(riskBackoffHours(2)).toBe(24);
    expect(riskBackoffHours(3)).toBe(72);
    expect(riskBackoffHours(5)).toBe(72);

    let mode: 'risk' | 'ok' = 'risk';
    const svc = new KeepLoginService({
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
    expect(await svc.runDueOnce()).toBe(1);
    let cur = svc.list()[0]!;
    expect(cur.lastResult).toBe('risk');
    expect(cur.backoffUntil).toBe(now + 6 * H);

    // 退避期未到：不跑
    now += 5 * H;
    expect(await svc.runDueOnce()).toBe(0);

    // 到达 6h：第 2 次风控 → 退避 24h
    now += 1 * H;
    expect(await svc.runDueOnce()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.backoffUntil).toBe(now + 24 * H);

    // 到达 24h：第 3 次风控 → 退避 72h
    now += 24 * H;
    expect(await svc.runDueOnce()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.backoffUntil).toBe(now + 72 * H);

    // 到达 72h：恢复 ok → 清零退避与 riskStreak，按 24h + 0.5h 抖动排下次
    now += 72 * H;
    mode = 'ok';
    expect(await svc.runDueOnce()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.lastResult).toBe('ok');
    expect(cur.backoffUntil).toBeUndefined();
    expect(cur.nextDueAt).toBe(now + 24.5 * H);

    // 再次风控从 6h 重新开始
    now += 25 * H;
    mode = 'risk';
    expect(await svc.runDueOnce()).toBe(1);
    cur = svc.list()[0]!;
    expect(cur.backoffUntil).toBe(now + 6 * H);
    expect(item.id).toBeTruthy();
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

  it('earliestCookieExpiryMs 只取匹配域名且未过期的最早持久 cookie 过期时间', () => {
    const nowMs = 1_700_000_000_000;
    const nowSec = nowMs / 1000;
    const exp = earliestCookieExpiryMs(
      [
        { domain: '.other.com', expires: nowSec + 100 },
        { domain: '.google.com', expires: -1 }, // 会话 cookie 忽略
        { domain: '.google.com', expires: nowSec - 10 }, // 已过期忽略
        { domain: '.google.com', expires: nowSec + 7200 },
        { domain: 'mail.google.com', expires: nowSec + 3600 },
      ],
      'mail.google.com',
      nowMs,
    );
    expect(exp).toBe(Math.round((nowSec + 3600) * 1000));
  });
});
