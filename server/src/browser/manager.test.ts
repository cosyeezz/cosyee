import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { BrowserManager, DEFAULT_PROFILE, agentProfilePath, normalizeProfileName } from './manager.js';
import type { BrowserInstall } from './install.js';

describe('内置浏览器身份', () => {
  let dir: string;
  const make = () => new BrowserManager({ install: { binPath: () => null } as unknown as BrowserInstall, dataDir: () => dir });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-browser-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('没有身份文件时只有默认身份', () => {
    const s = make().status();
    expect(s.installed).toBe(false);
    expect(s.profiles).toEqual([{ id: DEFAULT_PROFILE, name: '默认', running: false, window: false, url: null, title: null, viewers: 0 }]);
  });

  it('启动时清掉上次没收尾的登录窗口标记', () => {
    const m0 = make();
    const p = m0.createProfile('小号');
    for (const d of [path.join(dir, 'profile'), path.join(dir, 'profiles', p.id)]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'CosyeeWindow'), '1\n');
    }
    make();
    expect(fs.existsSync(path.join(dir, 'profile', 'CosyeeWindow'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'profiles', p.id, 'CosyeeWindow'))).toBe(false);
  });

  it('新建 / 改名会存盘，重新加载后还在', () => {
    const m = make();
    const p = m.createProfile('  淘宝-小号 ');
    expect(p.name).toBe('淘宝-小号');
    expect(p.id).toMatch(/^[0-9a-f]{8}$/);
    m.renameProfile(p.id, '淘宝-大号');
    m.renameProfile(DEFAULT_PROFILE, '主号');
    expect(make().status().profiles.map((x) => [x.id, x.name])).toEqual([[DEFAULT_PROFILE, '主号'], [p.id, '淘宝-大号']]);
  });

  it('名称校验：空、过长、控制字符、重名', () => {
    const m = make();
    expect(() => normalizeProfileName('  ')).toThrow('不能为空');
    expect(() => normalizeProfileName('x'.repeat(33))).toThrow('32');
    expect(() => normalizeProfileName('a\nb')).toThrow('不可见');
    expect(() => normalizeProfileName(1)).toThrow('缺少名称');
    m.createProfile('A');
    expect(() => m.createProfile('a')).toThrow('同名');
    expect(() => m.renameProfile(DEFAULT_PROFILE, 'A')).toThrow('同名');
    m.renameProfile(DEFAULT_PROFILE, '默认'); // 改成自己现在的名字不算重名
  });

  it('删除身份连 profile 目录一起删；默认身份不能删', async () => {
    const m = make();
    const p = m.createProfile('临时');
    const pdir = path.join(dir, 'profiles', p.id);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'Cookies'), 'x');
    await m.deleteProfile(p.id);
    expect(fs.existsSync(pdir)).toBe(false);
    expect(m.status().profiles.map((x) => x.id)).toEqual([DEFAULT_PROFILE]);
    await expect(m.deleteProfile(DEFAULT_PROFILE)).rejects.toThrow('默认身份不能删除');
    await expect(m.deleteProfile('deadbeef')).rejects.toThrow('没有这个浏览器身份');
  });

  it('不认识的身份 id：取会话时报 404；文件里不合法的条目被忽略', () => {
    fs.writeFileSync(path.join(dir, 'profiles.json'), JSON.stringify({ profiles: [{ id: '../x', name: 'bad' }, { id: 'abcdef01', name: 'ok' }] }));
    const m = make();
    expect(m.status().profiles.map((x) => x.id)).toEqual([DEFAULT_PROFILE, 'abcdef01']);
    expect(() => m.session('../x')).toThrow('没有这个浏览器身份');
    expect(m.session('abcdef01')).toBe(m.session('abcdef01'));
  });

  it('历史联想：不认识的身份报 404，还没用过的身份返回空', () => {
    const m = make();
    expect(() => m.history('git', '../x')).toThrow('没有这个浏览器身份');
    expect(m.history('git')).toEqual([]);
    expect(m.history('git', m.createProfile('小号').id)).toEqual([]);
  });
});

describe('BrowserSession 扩展方法', () => {
  let dir: string;
  let wss: WebSocketServer | null = null;
  const make = () => new BrowserManager({ install: { binPath: () => null } as unknown as BrowserInstall, dataDir: () => dir });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-browser-ext-'));
  });
  afterEach(async () => {
    if (wss) {
      await new Promise<void>((r) => wss!.close(() => r()));
      wss = null;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('isWindowMode 默认为 false', () => {
    expect(make().session().isWindowMode()).toBe(false);
  });

  it('userAgent 优先读取 <dataDir>/ua.txt', async () => {
    fs.writeFileSync(path.join(dir, 'ua.txt'), 'Mozilla/5.0 Chrome/150.0.0.0\n');
    await expect(make().session().userAgent()).resolves.toBe('Mozilla/5.0 Chrome/150.0.0.0');
  });

  it('userAgent 缺少 ua.txt 时通过 CDP Browser.getVersion 获取并去掉 HeadlessChrome', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    wss.on('connection', (ws) => {
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as { id: number; method: string };
        if (m.method === 'Browser.getVersion') {
          ws.send(JSON.stringify({ id: m.id, result: { userAgent: 'Mozilla/5.0 HeadlessChrome/151.0.0.0 Safari/537.36' } }));
        }
      });
    });
    const cdp = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/devtools/browser/v`;
    const session = make().session();
    vi.spyOn(session, 'cdpUrl').mockResolvedValue(cdp);
    await expect(session.userAgent()).resolves.toBe('Mozilla/5.0 Chrome/151.0.0.0 Safari/537.36');
  });

  it('cookies 通过 CDP Storage.getCookies 读取完整字段（含 httpOnly 与 expires）', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    wss.on('connection', (ws) => {
      ws.on('message', (d) => {
        const m = JSON.parse(String(d)) as { id: number; method: string };
        if (m.method === 'Storage.getCookies') {
          ws.send(JSON.stringify({
            id: m.id,
            result: {
              cookies: [
                { name: 'sid', value: 'v1', domain: '.example.com', path: '/', expires: -1, session: true, httpOnly: true, secure: true },
                { name: 'pref', value: 'dark', domain: 'example.com', path: '/a', expires: 1800000000, session: false, httpOnly: false, secure: false },
              ],
            },
          }));
        }
      });
    });
    const cdp = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/devtools/browser/c`;
    const session = make().session();
    vi.spyOn(session, 'cdpUrl').mockResolvedValue(cdp);
    await expect(session.cookies()).resolves.toEqual([
      { name: 'sid', value: 'v1', domain: '.example.com', path: '/', expires: -1, httpOnly: true, secure: true },
      { name: 'pref', value: 'dark', domain: 'example.com', path: '/a', expires: 1800000000, httpOnly: false, secure: false },
    ]);
  });

  it('cdpUrl 拒绝非本机的 CDP 地址', async () => {
    const session = make().session() as unknown as {
      cdpUrl: () => Promise<string>;
      run: (args: string[]) => Promise<Record<string, unknown>>;
    };
    vi.spyOn(session, 'run').mockImplementation(async (args: string[]) => {
      if (args[0] === 'tab') return { tabs: [] };
      return { cdpUrl: 'ws://evil.example.com:9222/devtools/browser/x' };
    });
    await expect(session.cdpUrl()).rejects.toThrow('无法获取浏览器 CDP 地址');
  });
});

describe('agentProfilePath', () => {
  it('Windows 上转成正斜杠，和包装脚本传的 --profile 逐字一致', () => {
    expect(agentProfilePath('C:\\Users\\a\\.cosyee\\browser\\profile', 'win32')).toBe('C:/Users/a/.cosyee/browser/profile');
    expect(agentProfilePath('/home/a/.cosyee/browser/profile', 'linux')).toBe('/home/a/.cosyee/browser/profile');
  });
});
