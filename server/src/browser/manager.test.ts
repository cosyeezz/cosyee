import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  BrowserManager,
  DEFAULT_PROFILE,
  agentBrowserEnv,
  agentProfilePath,
  cdpUrlFromDevTools,
  findForeignProfileKillTargets,
  isProfileInUseError,
  normalizeProfileName,
  readDaemonPid,
  type BrowserExecDeps,
} from './manager.js';
import type { BrowserInstall } from './install.js';
import type { ProcessInfo } from '../claude/bin.js';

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

  it('cdpUrl：CLI 拿不到地址时回退到 profile 的 DevToolsActivePort', async () => {
    const srv = http.createServer((_q, s) => { s.writeHead(200); s.end('{}'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    fs.mkdirSync(path.join(dir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile', 'DevToolsActivePort'), `${port}\n/devtools/browser/0b7946e4-acd8-4567-aa12-fa5c2b0d2782\n`);
    try {
      const session = make().session() as unknown as {
        cdpUrl: () => Promise<string>;
        run: (args: string[]) => Promise<Record<string, unknown>>;
      };
      vi.spyOn(session, 'run').mockImplementation(async (args: string[]) => {
        if (args[0] === 'tab') return { tabs: [] };
        throw new Error('agent-browser 卡住了');
      });
      await expect(session.cdpUrl()).resolves.toBe(`ws://127.0.0.1:${port}/devtools/browser/0b7946e4-acd8-4567-aa12-fa5c2b0d2782`);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('agentProfilePath', () => {
  it('Windows 上转成正斜杠，和包装脚本传的 --profile 逐字一致', () => {
    expect(agentProfilePath('C:\\Users\\a\\.cosyee\\browser\\profile', 'win32')).toBe('C:/Users/a/.cosyee/browser/profile');
    expect(agentProfilePath('/home/a/.cosyee/browser/profile', 'linux')).toBe('/home/a/.cosyee/browser/profile');
  });
});

describe('agentBrowserEnv / 21 错误判定 / readDaemonPid / 外来进程筛选', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-browser-21-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('agentBrowserEnv 固定 HOME 与 USERPROFILE 并清除外部 namespace / session', () => {
    const env = agentBrowserEnv('C:\\Users\\real', {
      PATH: '/usr/bin',
      HOME: '/fake',
      USERPROFILE: 'C:\\fake',
      AGENT_BROWSER_NAMESPACE: 'other',
      AGENT_BROWSER_SESSION: 'other',
    });
    expect(env.HOME).toBe('C:\\Users\\real');
    expect(env.USERPROFILE).toBe('C:\\Users\\real');
    expect(env.AGENT_BROWSER_NAMESPACE).toBeUndefined();
    expect(env.AGENT_BROWSER_SESSION).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
  });

  it('isProfileInUseError 匹配 exit code 21 与 PROFILE_IN_USE', () => {
    expect(isProfileInUseError('浏览器命令失败：Auto-launch failed: Chrome exited early (exit code: 21) without writing DevToolsActivePort')).toBe(true);
    expect(isProfileInUseError('Chrome exited with PROFILE_IN_USE')).toBe(true);
    expect(isProfileInUseError('exit code: 210')).toBe(false);
    expect(isProfileInUseError('浏览器命令失败：timeout')).toBe(false);
  });

  it('readDaemonPid 正常读 pid，缺失或非法返回 null', () => {
    const f = path.join(dir, 'cosyee.pid');
    expect(readDaemonPid(f)).toBeNull();
    fs.writeFileSync(f, '12345\n');
    expect(readDaemonPid(f)).toBe(12345);
    fs.writeFileSync(f, 'not-a-pid');
    expect(readDaemonPid(f)).toBeNull();
    fs.writeFileSync(f, '-5');
    expect(readDaemonPid(f)).toBeNull();
  });

  it('cdpUrlFromDevTools：读 Chrome 写的端口与路径并确认该端口在响应；残留文件不认', async () => {
    const f = path.join(dir, 'DevToolsActivePort');
    expect(await cdpUrlFromDevTools(f)).toBeNull();
    const srv = http.createServer((_q, s) => { s.writeHead(200); s.end('{}'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    fs.writeFileSync(f, `${port}\n/devtools/browser/0b7946e4-acd8-4567-aa12-fa5c2b0d2782\n`);
    expect(await cdpUrlFromDevTools(f)).toBe(`ws://127.0.0.1:${port}/devtools/browser/0b7946e4-acd8-4567-aa12-fa5c2b0d2782`);
    // 端口没人监听（上次运行留下的文件）：不认
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await cdpUrlFromDevTools(f)).toBeNull();
    // 缺第二行 / 端口非法
    fs.writeFileSync(f, `${port}\n`);
    expect(await cdpUrlFromDevTools(f)).toBeNull();
    fs.writeFileSync(f, 'nope\n/devtools/browser/abc12345\n');
    expect(await cdpUrlFromDevTools(f)).toBeNull();
  });

  it('findForeignProfileKillTargets 正确区分规范守护进程、登录窗口、分裂守护进程、孤儿 Chrome 与子进程', () => {
    const profileDir = 'C:\\Users\\Dane\\.cosyee\\browser\\profile';
    const procs: ProcessInfo[] = [
      // 规范守护进程及其 Chrome：跳过
      { pid: 100, ppid: 1, cmd: '"C:\\Users\\Dane\\.cosyee\\agent-browser\\agent-browser.exe" --daemon' },
      { pid: 101, ppid: 100, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:/Users/dane/.cosyee/browser/profile" --headless' },
      // 登录窗口 Chrome（父进程是当前服务进程 500）：跳过
      { pid: 102, ppid: 500, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=C:\\Users\\Dane\\.cosyee\\browser\\profile --remote-debugging-port=9222' },
      // 分裂守护进程（pid 200）及其 Chrome 主进程（pid 201）与 renderer 子进程（pid 202）：应杀父进程 200
      { pid: 200, ppid: 1, cmd: '"C:\\Users\\Dane\\.cosyee\\agent-browser\\agent-browser.exe" --daemon' },
      { pid: 201, ppid: 200, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=c:/users/dane/.cosyee/browser/profile/ --headless' },
      { pid: 202, ppid: 201, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --type=renderer --user-data-dir=c:/users/dane/.cosyee/browser/profile' },
      // 孤儿 Chrome（父进程不是 agent-browser）：应直接杀 Chrome 301
      { pid: 300, ppid: 1, cmd: 'explorer.exe' },
      { pid: 301, ppid: 300, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\Users\\Dane\\.cosyee\\browser\\profile"' },
      // 其它身份的 Chrome（profiles/deadbeef）：不能误匹配 profile
      { pid: 400, ppid: 1, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\Users\\Dane\\.cosyee\\browser\\profiles\\deadbeef"' },
    ];
    const res = findForeignProfileKillTargets(procs, {
      profileDir,
      canonicalDaemonPid: 100,
      currentPid: 500,
    });
    expect(res.killPids).toEqual([200, 301]);
    expect(res.chromePids).toEqual([201, 301]);
  });
});

describe('BrowserSession exec exit code 21 兜底清理与重试', () => {
  let dir: string;
  let agentHome: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-browser-retry-'));
    agentHome = path.join(dir, 'home');
    fs.mkdirSync(agentHome, { recursive: true });
    // 预先写入 ua.txt，避免额外触发 eval navigator.userAgent
    fs.writeFileSync(path.join(dir, 'ua.txt'), 'Mozilla/5.0 Chrome/158.0.0.0\n');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeSession(execDeps: BrowserExecDeps) {
    const m = new BrowserManager({
      install: { binPath: () => '/fake/agent-browser' } as unknown as BrowserInstall,
      dataDir: () => dir,
      agentHome,
      execDeps: {
        sleep: async () => {},
        pollIntervalMs: 1,
        pollTimeoutMs: 50,
        currentPid: 999,
        ...execDeps,
      },
    });
    return m.session();
  }

  function mockExecFile(outcomes: Array<{ stdout: string; err?: Error | null }>) {
    let idx = 0;
    const seenEnvs: NodeJS.ProcessEnv[] = [];
    const fn = vi.fn<NonNullable<BrowserExecDeps['execFile']>>((_file, _args, opts, cb) => {
      seenEnvs.push(opts.env ?? {});
      const out = outcomes[Math.min(idx++, outcomes.length - 1)]!;
      cb(out.err ?? null, out.stdout);
    });
    return { fn, seenEnvs };
  }

  it('遇 exit code 21 时清理分裂 agent-browser 守护进程并重试成功，且 env 固定 HOME/USERPROFILE', async () => {
    const profileDir = path.join(dir, 'profile');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fn: execFileMock, seenEnvs } = mockExecFile([
      { stdout: JSON.stringify({ success: false, error: 'Auto-launch failed: Chrome exited early (exit code: 21) without writing DevToolsActivePort' }) },
      { stdout: JSON.stringify({ success: true, data: { tabs: [{ targetId: 'ABCDEF0123456789ABCDEF0123456789', url: 'https://example.com', title: 'Example', active: true }] } }) },
    ]);
    let listed = 0;
    const listProcessesMock = vi.fn(async (): Promise<ProcessInfo[]> => {
      listed++;
      if (listed === 1) {
        return [
          { pid: 700, ppid: 1, cmd: '/opt/agent-browser --daemon' },
          { pid: 701, ppid: 700, cmd: `chrome --user-data-dir="${profileDir}" --headless` },
        ];
      }
      return [];
    });
    const killTreeMock = vi.fn();
    const readDaemonPidMock = vi.fn(() => 100);

    const session = makeSession({
      execFile: execFileMock,
      listProcesses: listProcessesMock,
      killTree: killTreeMock,
      readDaemonPid: readDaemonPidMock,
    });

    await expect(session.listTabs()).resolves.toMatchObject([{ url: 'https://example.com' }]);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(killTreeMock).toHaveBeenCalledTimes(1);
    expect(killTreeMock).toHaveBeenCalledWith(700);
    expect(readDaemonPidMock).toHaveBeenCalledWith(
      path.join(agentHome, '.agent-browser', 'namespaces', 'cosyee', 'run', 'cosyee.pid'),
    );
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(seenEnvs[0]?.HOME).toBe(agentHome);
    expect(seenEnvs[0]?.USERPROFILE).toBe(agentHome);
  });

  it('重试后仍失败则抛出原有格式的 HttpError(502)', async () => {
    const profileDir = path.join(dir, 'profile');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fn: execFileMock } = mockExecFile([
      { stdout: JSON.stringify({ success: false, error: 'Auto-launch failed: Chrome exited early (exit code: 21) without writing DevToolsActivePort' }) },
      { stdout: JSON.stringify({ success: false, error: 'still failed' }) },
    ]);
    const listProcessesMock = vi.fn()
      .mockResolvedValueOnce([{ pid: 801, ppid: 1, cmd: `chrome --user-data-dir="${profileDir}"` }])
      .mockResolvedValue([]);
    const killTreeMock = vi.fn();

    const session = makeSession({
      execFile: execFileMock,
      listProcesses: listProcessesMock,
      killTree: killTreeMock,
      readDaemonPid: () => null,
    });

    await expect(session.listTabs()).rejects.toMatchObject({ status: 502, message: '浏览器命令失败：still failed' });
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(killTreeMock).toHaveBeenCalledWith(801);
  });

  it('登录窗口打开时不做清理直接抛原错误', async () => {
    const { fn: execFileMock } = mockExecFile([
      { stdout: JSON.stringify({ success: false, error: 'Chrome exited early (exit code: 21)' }) },
    ]);
    const listProcessesMock = vi.fn(async () => []);
    const killTreeMock = vi.fn();

    const session = makeSession({
      execFile: execFileMock,
      listProcesses: listProcessesMock,
      killTree: killTreeMock,
    });
    vi.spyOn(session, 'inWindow').mockReturnValue(true);

    await expect(session.listTabs()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('exit code: 21') });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(listProcessesMock).not.toHaveBeenCalled();
    expect(killTreeMock).not.toHaveBeenCalled();
  });

  it('无外来进程可清理或非 21 错误时不重试', async () => {
    const profileDir = path.join(dir, 'profile');
    const { fn: execFileMock } = mockExecFile([
      { stdout: JSON.stringify({ success: false, error: 'Chrome exited early (exit code: 21)' }) },
    ]);
    const listProcessesMock = vi.fn(async (): Promise<ProcessInfo[]> => [
      // 仅规范守护进程的 Chrome，不应被杀
      { pid: 101, ppid: 100, cmd: `chrome --user-data-dir="${profileDir}"` },
    ]);
    const killTreeMock = vi.fn();

    const session = makeSession({
      execFile: execFileMock,
      listProcesses: listProcessesMock,
      killTree: killTreeMock,
      readDaemonPid: () => 100,
    });

    await expect(session.listTabs()).rejects.toMatchObject({ status: 502 });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(killTreeMock).not.toHaveBeenCalled();

    // 非 21 错误：根本不查进程列表
    const { fn: execOther } = mockExecFile([{ stdout: JSON.stringify({ success: false, error: 'network error' }) }]);
    const listOther = vi.fn(async () => []);
    const session2 = makeSession({ execFile: execOther, listProcesses: listOther });
    await expect(session2.listTabs()).rejects.toMatchObject({ status: 502, message: '浏览器命令失败：network error' });
    expect(listOther).not.toHaveBeenCalled();
  });
});
