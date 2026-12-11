import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHROME_DISABLE_FEATURES, CHROME_HEADED_DISABLE_FEATURES } from './skill.js';
import { buildHeadlessUa, chromeLaunchArgs, findChrome, freePort, isHeadlessHost, restorableUrl } from './chrome.js';

describe('Chrome 进程工具函数', () => {
  it('按平台找 Chrome：先系统目录，再用户目录；都没有返回 null', () => {
    const has = (want: string) => (p: string) => p === want;
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    expect(findChrome('darwin', { HOME: '/Users/a' }, has(mac))).toBe(mac);
    expect(findChrome('darwin', { HOME: '/Users/a' }, has('/Users/a/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))).toBe('/Users/a/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    const win = path.win32.join('C:\\Users\\a\\AppData\\Local', 'Google', 'Chrome', 'Application', 'chrome.exe');
    expect(findChrome('win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, has(win))).toBe(win);
    expect(findChrome('linux', {}, has('/usr/bin/chromium'))).toBe('/usr/bin/chromium');
    expect(findChrome('darwin', {}, () => false)).toBeNull();
  });

  it('有界面启动参数：同 profile、非 0 调试端口、不带 headless 与 enable-automation、Windows 屏幕外启动', () => {
    const a = chromeLaunchArgs({
      profileDir: '/d/profile',
      port: 9555,
      headless: false,
      platform: 'win32',
    });
    expect(a).toContain('--user-data-dir=/d/profile');
    expect(a).toContain('--remote-debugging-port=9555');
    expect(a).toContain('--use-mock-keychain');
    expect(a).toContain('--password-store=basic');
    expect(a).toContain(CHROME_HEADED_DISABLE_FEATURES);
    expect(a).toContain('--window-position=-4400,100');
    expect(a.some((x) => /headless|enable-automation/.test(x))).toBe(false);
  });

  it('无界面启动参数：带 --headless=new、UA 与 CHROME_DISABLE_FEATURES', () => {
    const a = chromeLaunchArgs({
      profileDir: '/d/profile',
      port: 9556,
      headless: true,
      platform: 'linux',
      headlessUa: 'Mozilla/5.0 Chrome/131.0.0.0',
    });
    expect(a).toContain('--headless=new');
    expect(a).toContain('--user-agent=Mozilla/5.0 Chrome/131.0.0.0');
    expect(a).toContain(CHROME_DISABLE_FEATURES);
  });

  it('isHeadlessHost：Windows/macOS 有桌面，Linux 看 DISPLAY/WAYLAND_DISPLAY，环境变量可强制无界面', () => {
    expect(isHeadlessHost('win32', {})).toBe(false);
    expect(isHeadlessHost('darwin', {})).toBe(false);
    expect(isHeadlessHost('linux', {})).toBe(true);
    expect(isHeadlessHost('linux', { DISPLAY: ':0' })).toBe(false);
    expect(isHeadlessHost('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
    expect(isHeadlessHost('win32', { COSYEE_BROWSER_HEADLESS: '1' })).toBe(true);
  });

  it('buildHeadlessUa：按版本号与平台生成非 HeadlessChrome 的 UA', () => {
    const ua = buildHeadlessUa('135.0.7049.84', 'linux');
    expect(ua).toContain('Chrome/135.0.7049.84');
    expect(ua).not.toContain('HeadlessChrome');
  });

  it('恢复标签页时跳过「登录 Chrome」同步页和拒绝页，普通页面照常', () => {
    expect(restorableUrl('https://mail.google.com/mail/u/0/#inbox')).toBe(true);
    expect(restorableUrl('https://accounts.google.com/v3/signin/identifier?continue=https://myaccount.google.com/&flowName=GlifWebSignIn')).toBe(true);
    expect(restorableUrl('https://accounts.google.com/v3/signin/identifier?continue=https://accounts.google.com/signin/chrome/sync/finish?est%3DX&flow=history_opt_in&flowName=GlifDesktopChromeSync')).toBe(false);
    expect(restorableUrl('https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Faccounts.google.com%2Fsignin%2Fchrome%2Fsync%2Ffinish')).toBe(false);
    expect(restorableUrl('https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fmyaccount.google.com%2F')).toBe(false);
    expect(restorableUrl('chrome://newtab/')).toBe(false);
    expect(restorableUrl('about:blank')).toBe(false);
  });

  it('freePort 给出一个可用的非 0 端口', async () => {
    const p = await freePort();
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(65536);
  });
});
