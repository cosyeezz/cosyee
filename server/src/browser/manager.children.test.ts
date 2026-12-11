import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { sessionCallerOf } from './caller.js';
import { CdpConn } from './cdpConn.js';
import { BrowserManager, filterStreamTabsMessage, type BrowserExecDeps } from './manager.js';
import type { BrowserInstall } from './install.js';

const id = (n: number) => n.toString(16).toUpperCase().padStart(32, '0');
const MAIN = id(1);
const CHILD = id(2);
const POP = id(3);
const OTHER_CHILD = id(4);

describe('filterStreamTabsMessage：隐藏子代理的标签页', () => {
  const msg = JSON.stringify({ type: 'tabs', tabs: [{ targetId: MAIN, active: false }, { targetId: POP, active: true }] });
  it('hide 命中的标签页从推流里去掉，没有活动页时把第一个未隐藏的标成活动', () => {
    const m = JSON.parse(filterStreamTabsMessage(msg, (t) => t === POP));
    expect(m.tabs).toEqual([{ targetId: MAIN, active: true }]);
  });
  it('没有命中时原样返回', () => {
    expect(filterStreamTabsMessage(msg, () => false)).toBe(msg);
    expect(filterStreamTabsMessage(msg)).toBe(msg);
  });
});

describe('BrowserSession.releaseCaller：直连 CDP 关掉子代理标签页及派生页', () => {
  let dir: string;
  let wss: WebSocketServer;
  let cdpConn: CdpConn | null = null;
  let closedTargets: string[];
  let createdTargets: Array<{ url?: string; newWindow?: boolean; background?: boolean }>;
  let createSeq: number;
  let cmds: string[][];
  let liveTargets: Array<{ targetId: string; type: string; url: string; title: string; openerId?: string }>;
  const managers: BrowserManager[] = [];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-children-'));
    fs.mkdirSync(path.join(dir, 'callers'), { recursive: true });
    closedTargets = [];
    createdTargets = [];
    createSeq = 100;
    cmds = [];
    liveTargets = [
      { targetId: MAIN, type: 'page', url: 'https://main.test', title: 'm' },
      { targetId: CHILD, type: 'page', url: 'https://child.test', title: 'c' },
      { targetId: POP, type: 'page', url: 'https://pop.test', title: 'p', openerId: CHILD },
      { targetId: OTHER_CHILD, type: 'page', url: 'https://other.test', title: 'o' },
    ];
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', r));
    wss.on('connection', (ws) => {
      ws.on('message', (d) => {
        const q = JSON.parse(String(d)) as { id: number; method: string; params?: Record<string, unknown> };
        if (q.method === 'Target.closeTarget' && typeof q.params?.targetId === 'string') {
          closedTargets.push(q.params.targetId);
          ws.send(JSON.stringify({ id: q.id, result: { success: true } }));
          return;
        }
        if (q.method === 'Target.createTarget') {
          createdTargets.push({
            url: typeof q.params?.url === 'string' ? q.params.url : undefined,
            newWindow: typeof q.params?.newWindow === 'boolean' ? q.params.newWindow : undefined,
            background: typeof q.params?.background === 'boolean' ? q.params.background : undefined,
          });
          const tid = id(++createSeq);
          ws.send(JSON.stringify({ id: q.id, result: { targetId: tid } }));
          return;
        }
        if (q.method === 'Target.getTargets') {
          ws.send(JSON.stringify({
            id: q.id,
            result: { targetInfos: liveTargets },
          }));
          return;
        }
        ws.send(JSON.stringify({ id: q.id, result: {} }));
      });
    });
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/devtools/browser/test`;
    cdpConn = await CdpConn.connect(url);
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) m.dispose();
    cdpConn?.close();
    cdpConn = null;
    await new Promise<void>((r) => wss.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeManager() {
    const execFile: NonNullable<BrowserExecDeps['execFile']> = (_f, args, _o, cb) => {
      cmds.push([...args]);
      cb(null, JSON.stringify({ success: true, data: {} }));
    };
    const m = new BrowserManager({
      install: { binPath: () => '/fake/agent-browser' } as unknown as BrowserInstall,
      dataDir: () => dir,
      agentHome: dir,
      headless: false,
      winHelper: null,
      serverPort: () => 7890,
      execDeps: { execFile },
    });
    managers.push(m);
    const s = m.session();
    vi.spyOn(s.chrome, 'cdp').mockReturnValue(cdpConn);
    vi.spyOn(s.chrome, 'running').mockReturnValue(true);
    return { m, s };
  }

  it('关掉该调用方创建的标签页与它弹出的派生页（不碰主会话和别的调用方），并关闭对应子会话', async () => {
    const { m, s } = makeManager();
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job1'), '');
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job9'), '');
    s.relayView().onChildTargetCreated?.('job1', CHILD);
    s.relayView().onChildTargetCreated?.('job9', OTHER_CHILD);

    await m.releaseCaller('job1');
    expect(closedTargets.sort()).toEqual([CHILD, POP].sort());
    expect(cmds.some((c) => c.includes('cosyee-c-job1') && c.includes('close'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'callers', 'cosyee-c-job1'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'callers', 'cosyee-c-job9'))).toBe(true);
  });

  it('没登记过且无记录目标的调用方不发任何命令；非法 id 忽略', async () => {
    const { m } = makeManager();
    await m.releaseCaller('nobody');
    await m.releaseCaller('../x');
    expect(closedTargets).toEqual([]);
    expect(cmds).toEqual([]);
  });

  it('用户操作期间（isUserControl=true）refreshChildren 直接跳过，不发 Target.getTargets', async () => {
    const { s } = makeManager();
    await s.setOwner('user');
    const sendSpy = vi.spyOn(cdpConn!, 'send');
    await (s as unknown as { refreshChildren(): Promise<void> }).refreshChildren();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('两个主会话 caller 互相看不到对方页签，且都看不到用户页签；用户也看不到主会话页签', () => {
    const { s } = makeManager();
    const sA = sessionCallerOf('session-alpha');
    const sB = sessionCallerOf('session-beta');
    const view = s.relayView();
    view.onChildTargetCreated?.(sA, CHILD, 'https://a.test');
    view.onChildTargetCreated?.(sB, OTHER_CHILD, 'https://b.test');
    view.onTargetInherited?.(POP, CHILD, 'https://pop.test');

    // A 只看到自己的页和弹窗，看不到 B 和用户
    expect(view.canSeeTarget(sA, CHILD)).toBe(true);
    expect(view.canSeeTarget(sA, POP)).toBe(true);
    expect(view.canSeeTarget(sA, OTHER_CHILD)).toBe(false);
    expect(view.canSeeTarget(sA, MAIN)).toBe(false);

    // B 只看到自己的页，看不到 A 和用户
    expect(view.canSeeTarget(sB, OTHER_CHILD)).toBe(true);
    expect(view.canSeeTarget(sB, CHILD)).toBe(false);
    expect(view.canSeeTarget(sB, POP)).toBe(false);
    expect(view.canSeeTarget(sB, MAIN)).toBe(false);

    // 用户只看到 MAIN，看不到 A 和 B
    expect(view.canSeeTarget('main', MAIN)).toBe(true);
    expect(view.canSeeTarget('main', CHILD)).toBe(false);
    expect(view.canSeeTarget('main', OTHER_CHILD)).toBe(false);
  });

  it('同一调用方有多个页签时，refreshChildren 面板消息列出全部页签', async () => {
    const { s } = makeManager();
    const sA = sessionCallerOf('session-multi');
    const broadcasts: string[] = [];
    vi.spyOn(s.cast, 'broadcast').mockImplementation((msg) => {
      if (typeof msg === 'string') broadcasts.push(msg);
    });
    s.ownership.claim(CHILD, sA, 'https://child.test');
    s.ownership.inherit(POP, CHILD, 'https://pop.test');

    await (s as unknown as { refreshChildren(): Promise<void> }).refreshChildren();
    const last = JSON.parse(broadcasts.at(-1)!) as { type: string; tabs: Array<{ targetId: string; caller: string }> };
    expect(last.type).toBe('cosyee_children');
    expect(last.tabs.filter((t) => t.caller === sA).map((t) => t.targetId).sort()).toEqual([CHILD, POP].sort());
  });

  it('Chrome 换新实例后主会话并发调 agentCdpUrl：只重建一次（最多 5 个 http/https，--no-pin-tab 绑定），委派页签不重建', async () => {
    const { s } = makeManager();
    const sA = sessionCallerOf('session-restore');
    let wsEndpoint = 'ws://127.0.0.1:9222/devtools/browser/chrome-old';
    vi.spyOn(s.chrome, 'ensure').mockResolvedValue({ wsUrl: wsEndpoint, pid: 1001, reused: false } as never);
    vi.spyOn(s.chrome, 'wsEndpoint').mockImplementation(() => wsEndpoint);
    vi.spyOn(s.chrome, 'close').mockResolvedValue(undefined);
    vi.spyOn(s.chrome, 'excludeExtraWindows').mockResolvedValue([]);
    vi.spyOn(s.cast, 'bind').mockResolvedValue(undefined);

    // 旧 Chrome 上主会话有 6 个 https + 1 个 about:blank，委派有 1 个 https
    s.ownership.bindChromeInstance(wsEndpoint);
    for (let i = 1; i <= 6; i++) {
      s.ownership.claim(id(20 + i), sA, `https://p${i}.example.com`);
    }
    s.ownership.claim(id(27), sA, 'about:blank');
    s.ownership.touch(sA, id(22)); // 当前页是 p2
    s.ownership.claim(id(28), 'dlg-no-restore', 'https://dlg.example.com');

    // close 前保存清单，并把所有非用户页签作为 extraTargets 传给 chrome.close（避免进 chrome.ts tabSnapshot）
    await s.close();
    const closeArg = vi.mocked(s.chrome.close).mock.calls[0]?.[0] ?? [];
    expect(closeArg).toContain(id(22));
    expect(closeArg).toContain(id(28));

    // Chrome 重启换新实例
    wsEndpoint = 'ws://127.0.0.1:9333/devtools/browser/chrome-new';
    createdTargets = [];
    cmds = [];

    // 委派调用不重建
    await s.agentCdpUrl('dlg-no-restore');
    expect(createdTargets).toHaveLength(0);

    // 主会话并发 3 次调用 agentCdpUrl：只重建一次
    await Promise.all([s.agentCdpUrl(sA), s.agentCdpUrl(sA), s.agentCdpUrl(sA)]);
    expect(createdTargets).toHaveLength(5);
    expect(createdTargets[0]).toEqual({ url: 'https://p2.example.com', newWindow: true, background: true });
    expect(createdTargets.every((t) => t.newWindow && t.background && t.url?.startsWith('https://'))).toBe(true);
    expect(s.ownership.tabsOf(sA)).toHaveLength(5);

    // 使用 --no-pin-tab tab <targetId> 绑定当前页，只调用一次
    const bindCmds = cmds.filter((c) => c.includes('--no-pin-tab') && c.includes('tab'));
    expect(bindCmds).toHaveLength(1);
    expect(bindCmds[0]).toContain(s.ownership.currentOf(sA)!);
  });
});
