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
} from './manager.js';
import type { BrowserInstall } from './install.js';
import type { ProcessInfo } from '../cli/process.js';

describe('内置浏览器身份', () => {
  let dir: string;
  const managers: BrowserManager[] = [];
  const make = (headless = false, onProfileDeleted?: (id: string) => Promise<void>) => {
    const m = new BrowserManager({
      install: { binPath: () => null } as unknown as BrowserInstall,
      dataDir: () => dir,
      headless,
      onProfileDeleted,
      winHelper: null,
    });
    managers.push(m);
    return m;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-browser-'));
  });
  afterEach(() => {
    for (const m of managers.splice(0)) m.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('冷恢复并发创建，乱序成功逐页保存，暂停页失败保留重试项', async () => {
    const session = make().session();
    const caller = 's123456789abcde';
    const owners = session.ownership;
    for (const id of ['a', 'b', 'c']) owners.claim(id, caller, 'https://' + id + '.test/');
    owners.pause('b');
    owners.touch(caller, 'a');
    owners.bindChromeInstance('new');
    const replies: Array<(result: { targetId?: string }) => void> = [];
    const send = vi.fn(() => new Promise<{ targetId?: string }>(resolve => replies.push(resolve)));
    vi.spyOn(session.chrome, 'cdp').mockReturnValue({ isOpen: () => true, send } as never);
    const saved = vi.spyOn(owners, 'saveSync');
    const restoring = session['restoreSessionTabs'](caller);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    replies[1]!({});
    replies[2]!({ targetId: 'third' });
    await Promise.resolve();
    expect(saved).toHaveBeenCalledOnce();
    expect(owners.pendingTabs(caller)).toHaveLength(2);
    replies[0]!({ targetId: 'first' });
    await expect(restoring).rejects.toThrow('重建失败');
    expect(saved).toHaveBeenCalledTimes(2);
    expect(owners.currentOf(caller)).toBe('first');
    expect(owners.pendingRestoreUrls(caller)).toEqual(['https://b.test/']);
  });

  it('allTabs 只读取运行中的会话，不启动或实例化其他身份', () => {
    const m = make();
    const work = m.createProfile('工作');
    const idle = m.createProfile('闲置');
    const sessions = m['sessions'];
    const tabs = [{ targetId: 'page' }];
    sessions.set(work.id, { status: () => ({ running: true }), tabsMessage: () => ({ tabs }) } as never);
    sessions.set(idle.id, { status: () => ({ running: false }) } as never);
    try {
      expect(m.allTabs()).toEqual([
        { id: DEFAULT_PROFILE, name: '默认', running: false, tabs: [] },
        { id: work.id, name: '工作', running: true, tabs },
        { id: idle.id, name: '闲置', running: false, tabs: [] },
      ]);
      expect(sessions.has(DEFAULT_PROFILE)).toBe(false);
    } finally {
      sessions.clear();
    }
  });

  it('没有身份文件时只有默认身份，且返回 headless/display/owner', () => {
    const s = make(false).status();
    expect(s.installed).toBe(false);
    expect(s.headless).toBe(false);
    expect(s.profiles).toEqual([{ id: DEFAULT_PROFILE, name: '默认', running: false, display: 'closed', owner: 'ai', url: null, title: null, viewers: 0 }]);

    const s2 = make(true).status();
    expect(s2.headless).toBe(true);
    expect(s2.profiles[0]?.display).toBe('closed');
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
    m.renameProfile(DEFAULT_PROFILE, '默认');
  });

  it('删除目录后等待身份清理回调完成', async () => {
    const deleted: string[] = [];
    const m = make(false, async id => {
      expect(fs.existsSync(m.profileDir(id))).toBe(false);
      await new Promise(resolve => setImmediate(resolve));
      deleted.push(id);
    });
    const p = m.createProfile('临时');
    fs.mkdirSync(m.profileDir(p.id), { recursive: true });
    await m.deleteProfile(p.id);
    expect(deleted).toEqual([p.id]);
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

describe('BrowserSession 控制权、上传与 CDP 读取', () => {
  let dir: string;
  let wss: WebSocketServer | null = null;
  const managers: BrowserManager[] = [];
  const make = (serverPort = 7890) => {
    const m = new BrowserManager({
      install: { binPath: () => null } as unknown as BrowserInstall,
      dataDir: () => dir,
      headless: false,
      winHelper: null,
      serverPort: () => serverPort,
    });
    managers.push(m);
    return m;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-browser-ext-'));
  });
  afterEach(async () => {
    for (const m of managers.splice(0)) m.dispose();
    if (wss) {
      await new Promise<void>((r) => wss!.close(() => r()));
      wss = null;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('绑了节点的身份在本机打不开并给出原因，其他身份不受影响', async () => {
    const binPath = vi.fn(() => null);
    const m = new BrowserManager({
      install: { binPath } as unknown as BrowserInstall, dataDir: () => dir, headless: true, winHelper: null,
      serverPort: () => 7890, profileBlocked: id => id === 'default' ? undefined : '这个浏览器身份选了节点',
    });
    managers.push(m);
    const { id } = m.createProfile('小号');
    const bound = m.session(id);
    const ensure = vi.spyOn(bound.chrome, 'ensure').mockRejectedValue(new Error('不该启动'));
    await expect(bound.ensureStarted()).rejects.toMatchObject({ status: 409, message: '这个浏览器身份选了节点' });
    expect(ensure).not.toHaveBeenCalled();
    const free = m.session();
    const started = vi.spyOn(free.chrome, 'ensure').mockRejectedValue(new Error('到这里为止'));
    await expect(free.ensureStarted()).rejects.toThrow('到这里为止');
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('isUserControl 默认为 false；setOwner 与 waitForAiControl 配合生效', async () => {
    const s = make().session();
    expect(s.isUserControl()).toBe(false);
    expect(await s.waitForAiControl(50)).toBe(true);

    const targetId = 'A'.repeat(32);
    vi.spyOn(s.cast, 'currentTargetId').mockReturnValue(targetId);
    vi.spyOn(s.cast, 'tabs').mockReturnValue([{ targetId, url: '', title: '', active: true }]);
    await s.setOwner('user');
    expect(s.isUserControl()).toBe(true);
    expect(await s.waitForAiControl(30)).toBe(false);

    const waiting = s.waitForAiControl(500);
    setTimeout(() => void s.setOwner('ai'), 20);
    expect(await waiting).toBe(true);
    expect(s.isUserControl()).toBe(false);
  });

  it('agentCdpUrl：正常返回回环中转地址，用户操作超时返回 409', async () => {
    const s = make(18888).session();
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const url = await s.agentCdpUrl('sub-1');
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:18888\/api\/browser\/cdp\/[a-f0-9]{64}\/default\/sub-1$/);

    await s.setOwner('user');
    vi.spyOn(s, 'waitForAiControl').mockResolvedValue(false);
    await expect(s.agentCdpUrl('main')).rejects.toMatchObject({ status: 409 });
  });

  it('saveUploadFile：只取 basename、写入 uploads/<id>/、cleanupUpload 删除', () => {
    const s = make().session();
    const saved = s.saveUploadFile('fc_1', '../../secret/demo.txt', Buffer.from('hello'));
    expect(path.basename(saved)).toBe('demo.txt');
    expect(fs.readFileSync(saved, 'utf8')).toBe('hello');
    expect(s.consumeUploadFiles('fc_1')).toEqual([saved]);
    s.cleanupUpload('fc_1');
    expect(fs.existsSync(saved)).toBe(false);
    expect(() => s.saveUploadFile('../bad', 'a.txt', Buffer.from('x'))).toThrow('id 不合法');
  });

  it('userAgent 通过 CDP Browser.getVersion 获取并去掉 HeadlessChrome', async () => {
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
    vi.spyOn(session, 'ensureStarted').mockResolvedValue();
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
    vi.spyOn(session, 'ensureStarted').mockResolvedValue();
    vi.spyOn(session, 'cdpUrl').mockResolvedValue(cdp);
    await expect(session.cookies()).resolves.toEqual([
      { name: 'sid', value: 'v1', domain: '.example.com', path: '/', expires: -1, httpOnly: true, secure: true },
      { name: 'pref', value: 'dark', domain: 'example.com', path: '/a', expires: 1800000000, httpOnly: false, secure: false },
    ]);
  });

  it('B07 启动期间只回放最新状态', async () => {
    const session = make().session();
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', r));
    const ready = new Promise<import('ws').WebSocket>((r) => wss.once('connection', r));
    const { WebSocket } = await import('ws');
    const client = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
    const [ws] = await Promise.all([ready, new Promise<void>((r) => client.once('open', r))]);
    try {
      vi.spyOn(session, 'ensureStarted').mockImplementation(async () => {
        for (const m of [
          { type: 'panel_size', width: 400, height: 500 },
          { type: 'input_mouse' },
          { type: 'cast_visible', visible: false },
          { type: 'panel_size', width: 830, height: 500 },
        ]) ws.emit('message', Buffer.from(JSON.stringify(m)), false);
      });
      const handle = vi.spyOn(session.cast, 'handleClientMessage' as never);
      await session.attach(ws);
      expect(session.cast.visibleFullViewerCount()).toBe(0);
      expect(handle.mock.calls.map(([m]) => m)).toEqual([
        { type: 'cast_visible', visible: false },
        { type: 'panel_size', width: 830, height: 500 },
      ]);
    } finally {
      client.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it('stopProfile 后保持推流连接不自动拉起新 Chrome，且后续 view=full 重连也不自动拉起直到显式操作', async () => {
    const bm = make();
    const s = bm.session();
    const ensureSpy = vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    vi.spyOn(s.chrome, 'close').mockResolvedValue();

    // 建立一个模拟 view=full 推流连接
    const clientWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => clientWss.once('listening', r));
    try {
      const msgs: Array<Record<string, unknown>> = [];
      const srvReady = new Promise<import('ws').WebSocket>((r) => clientWss.once('connection', r));
      const { WebSocket: WsClient } = await import('ws');
      const client = new WsClient(`ws://127.0.0.1:${(clientWss.address() as AddressInfo).port}`);
      client.on('message', (d) => msgs.push(JSON.parse(String(d))));
      const [serverWs] = await Promise.all([srvReady, new Promise<void>((r) => client.once('open', r))]);

      await bm.attach(serverWs, 'default', 'full');
      expect(ensureSpy).toHaveBeenCalledTimes(1);

      // 调用 stopProfile：不应断开推流，且应广播 display='closed' 和空 tabs
      await bm.stopProfile('default');
      await new Promise((r) => setTimeout(r, 30));
      expect(client.readyState).toBe(WsClient.OPEN);
      expect(msgs.some((m) => m.type === 'cosyee_state' && m.display === 'closed')).toBe(true);
      expect(msgs.some((m) => m.type === 'tabs' && Array.isArray(m.tabs) && m.tabs.length === 0)).toBe(true);

      // 即使前端随后重新以 view=full 连入，也不应自动拉起 Chrome
      const srvReady2 = new Promise<import('ws').WebSocket>((r) => clientWss.once('connection', r));
      const client2 = new WsClient(`ws://127.0.0.1:${(clientWss.address() as AddressInfo).port}`);
      const [serverWs2] = await Promise.all([srvReady2, new Promise<void>((r) => client2.once('open', r))]);
      await bm.attach(serverWs2, 'default', 'full');
      expect(ensureSpy).toHaveBeenCalledTimes(1);

      client.close();
      client2.close();
    } finally {
      await new Promise<void>((r) => clientWss.close(() => r()));
    }
  });

  it('closed 清除模拟并停止跟随面板', async () => {
    const s = make().session();
    vi.spyOn(s.chrome, 'running').mockReturnValue(true);
    vi.spyOn(s.cast, 'fullViewerCount').mockReturnValue(1);
    const follow = vi.spyOn(s.chrome, 'followViewport').mockResolvedValue(null);
    s.chrome['setDisplay']('front');
    await s.cast.setViewportOverride({ width: 830, height: 2500 });
    s.chrome['setDisplay']('closed');
    expect(s.cast.hasViewportOverride()).toBe(false);
    s['onPanelSize'](830, 1000);
    await s['applyPanelSize']();
    expect(follow).not.toHaveBeenCalled();
  });

  it('窗口被钳制后设置模拟并跳过校准，解除钳制后清除', async () => {
    const s = make().session();
    vi.spyOn(s.chrome, 'running').mockReturnValue(true);
    vi.spyOn(s.chrome, 'display').mockReturnValue('hidden');
    vi.spyOn(s.cast, 'fullViewerCount').mockReturnValue(1);
    const follow = vi.spyOn(s.chrome, 'followViewport')
      .mockResolvedValueOnce({ clamped: true, actual: { width: 846, height: 1326 } })
      .mockResolvedValueOnce({ clamped: false, actual: { width: 830, height: 1200 } });
    const override = vi.spyOn(s.cast, 'setViewportOverride');
    s['panelSize'] = { width: 830, height: 2500 };
    await s['applyPanelSize']();
    expect(override).toHaveBeenCalledWith(s['panelSize']);
    s['onFrameViewport'](830, 1232);
    expect(follow).toHaveBeenCalledTimes(1);
    s['panelSize'] = { width: 830, height: 1200 };
    await s['applyPanelSize']();
    expect(override).toHaveBeenLastCalledWith(null);
    expect(s.cast.hasViewportOverride()).toBe(false);
  });

  it('display=front 时跟随 panel_size；hide 后重新套用；最后一个 full 断开触发 stopFollow', async () => {
    const bm = make();
    const s = bm.session();
    let curDisplay: 'hidden' | 'front' = 'front';
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    vi.spyOn(s.chrome, 'running').mockReturnValue(true);
    vi.spyOn(s.chrome, 'display').mockImplementation(() => curDisplay);
    const viewing = 'A'.repeat(32);
    vi.spyOn(s, 'viewingTargetId').mockReturnValue(viewing);
    const followSpy = vi.spyOn(s.chrome, 'followViewport').mockResolvedValue({ clamped: true, actual: null });
    const stopFollowSpy = vi.spyOn(s.chrome, 'stopFollow').mockResolvedValue();
    vi.spyOn(s.chrome, 'hide').mockImplementation(async () => { curDisplay = 'hidden'; });

    const clientWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => clientWss.once('listening', r));
    try {
      const srvReady = new Promise<import('ws').WebSocket>((r) => clientWss.once('connection', r));
      const { WebSocket: WsClient } = await import('ws');
      const client = new WsClient(`ws://127.0.0.1:${(clientWss.address() as AddressInfo).port}`);
      const [serverWs] = await Promise.all([srvReady, new Promise<void>((r) => client.once('open', r))]);

      await bm.attach(serverWs, 'default', 'full');

      // 前台也跟随
      client.send(JSON.stringify({ type: 'panel_size', width: 420, height: 820 }));
      await new Promise((r) => setTimeout(r, 260));
      expect(followSpy).toHaveBeenCalledWith(420, 820, null, viewing);
      expect(s.cast.hasViewportOverride()).toBe(true);

      // hide 后切回 hidden，应自动重新套用面板尺寸
      await s.display('hide');
      await new Promise((r) => setTimeout(r, 260));
      expect(followSpy).toHaveBeenCalledWith(420, 820, null, viewing);

      // 最后一个 full 客户端断开，触发 stopFollow 恢复 savedBounds
      client.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(stopFollowSpy).toHaveBeenCalledTimes(1);
      expect(s.cast.hasViewportOverride()).toBe(false);
    } finally {
      await new Promise<void>((r) => clientWss.close(() => r()));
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
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await cdpUrlFromDevTools(f)).toBeNull();
    fs.writeFileSync(f, `${port}\n`);
    expect(await cdpUrlFromDevTools(f)).toBeNull();
    fs.writeFileSync(f, 'nope\n/devtools/browser/abc12345\n');
    expect(await cdpUrlFromDevTools(f)).toBeNull();
  });

  it('findForeignProfileKillTargets 正确区分规范守护进程、当前进程、分裂守护进程、孤儿 Chrome 与子进程', () => {
    const profileDir = 'C:\\Users\\Dane\\.cosyee\\browser\\profile';
    const procs: ProcessInfo[] = [
      { pid: 100, ppid: 1, cmd: '"C:\\Users\\Dane\\.cosyee\\agent-browser\\agent-browser.exe" --daemon' },
      { pid: 101, ppid: 100, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:/Users/dane/.cosyee/browser/profile" --headless' },
      { pid: 102, ppid: 500, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=C:\\Users\\Dane\\.cosyee\\browser\\profile --remote-debugging-port=9222' },
      { pid: 200, ppid: 1, cmd: '"C:\\Users\\Dane\\.cosyee\\agent-browser\\agent-browser.exe" --daemon' },
      { pid: 201, ppid: 200, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=c:/users/dane/.cosyee/browser/profile/ --headless' },
      { pid: 202, ppid: 201, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --type=renderer --user-data-dir=c:/users/dane/.cosyee/browser/profile' },
      { pid: 300, ppid: 1, cmd: 'explorer.exe' },
      { pid: 301, ppid: 300, cmd: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\Users\\Dane\\.cosyee\\browser\\profile"' },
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

describe('BrowserManager.insertTextAtFocus', () => {
  let dir: string;
  const managers: BrowserManager[] = [];
  const make = (headless = true) => {
    const m = new BrowserManager({
      install: { binPath: () => null } as unknown as BrowserInstall,
      dataDir: () => dir,
      headless,
      winHelper: null,
    });
    managers.push(m);
    return m;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-browser-fill-'));
  });

  afterEach(() => {
    for (const m of managers.splice(0)) m.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('浏览器未运行时返回 409 且绝不调用启动', async () => {
    const ensureSpy = vi.fn();
    const m = new BrowserManager({
      install: { binPath: () => null } as unknown as BrowserInstall,
      dataDir: () => dir,
      headless: true,
      winHelper: null,
      chromeDeps: {
        spawn: ensureSpy as never,
      },
    });
    managers.push(m);

    // 尚未创建 session 时直接 409，不启动 Chrome
    await expect(m.insertTextAtFocus('super-secret-value')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('先打开内置浏览器'),
    });
    expect(ensureSpy).not.toHaveBeenCalled();

    // 已创建 session 但未运行时同样 409，且错误不含明文
    const sess = m.session(DEFAULT_PROFILE);
    const startSpy = vi.spyOn(sess, 'ensureStarted');
    try {
      await m.insertTextAtFocus('super-secret-value');
      expect.unreachable('should reject');
    } catch (e: any) {
      expect(e.status).toBe(409);
      expect(String(e.message)).not.toContain('super-secret-value');
    }
    expect(startSpy).not.toHaveBeenCalled();
    expect(ensureSpy).not.toHaveBeenCalled();
  });

  it('insertTextAtFocus：无活动标签/iframe/非输入框返回 409，正常输入框调用 Input.insertText 并返回 host', async () => {
    const m = make(true);
    const sess = m.session(DEFAULT_PROFILE) as any;

    let currentTarget: string | null = null;
    let evalResult: unknown = { ok: true, host: 'accounts.google.com' };
    const sent: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
    const fakeCdp = {
      isOpen: () => true,
      send: vi.fn(async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
        sent.push({ method, params, sessionId });
        if (method === 'Target.attachToTarget') return { sessionId: 'sid-1' };
        if (method === 'Runtime.evaluate') return { result: { value: evalResult } };
        if (method === 'Input.insertText') return {};
        if (method === 'Target.detachFromTarget') return {};
        return {};
      }),
    };

    sess.chrome = { running: () => true, display: () => 'back', cdp: () => fakeCdp, dispose: () => {} };
    sess.cast = { currentTargetId: () => currentTarget, clientCount: () => 0, closeAllClients: () => {}, unbind: () => {} };

    // 无活动标签页 -> 409
    await expect(m.insertTextAtFocus('pw-123')).rejects.toMatchObject({ status: 409 });

    // iframe 焦点 -> 409 且不调用 Input.insertText
    currentTarget = 'TARGET1';
    evalResult = { ok: false, reason: 'iframe' };
    await expect(m.insertTextAtFocus('pw-123')).rejects.toMatchObject({ status: 409 });
    expect(sent.some((c) => c.method === 'Input.insertText')).toBe(false);
    expect(sent.some((c) => c.method === 'Target.detachFromTarget')).toBe(true);

    // 非输入框 -> 409
    sent.length = 0;
    evalResult = { ok: false, reason: 'not_input' };
    await expect(m.insertTextAtFocus('pw-123')).rejects.toMatchObject({ status: 409 });
    expect(sent.some((c) => c.method === 'Input.insertText')).toBe(false);

    // 正常输入框 -> Input.insertText + 返回 host
    sent.length = 0;
    evalResult = { ok: true, host: 'accounts.google.com' };
    const r = await m.insertTextAtFocus('pw-123');
    expect(r).toEqual({ host: 'accounts.google.com' });
    expect(sent.find((c) => c.method === 'Input.insertText')).toEqual({
      method: 'Input.insertText',
      params: { text: 'pw-123' },
      sessionId: 'sid-1',
    });
    expect(sent.some((c) => c.method === 'Target.detachFromTarget')).toBe(true);
  });
});
