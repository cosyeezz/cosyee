import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { registerBrowserCaller, sessionCallerOf, unregisterBrowserCaller } from './caller.js';
import { CdpConn } from './cdpConn.js';
import { BrowserManager, filterStreamTabsMessage, type BrowserExecDeps } from './manager.js';
import type { BrowserInstall } from './install.js';
import type { CdpRelay } from './relay.js';
import { WindowHelper, type WindowHelperLike } from './winHelper.js';
import { ChromeProcess, type RevealedClosedInfo } from './chrome.js';
import { BrowserCardStore } from './cards.js';
import { TabOwnership } from './ownership.js';
import type { BrowserTabsMsg } from '@cosyee/shared';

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
          liveTargets.push({ targetId: tid, type: 'page', url: String(q.params?.url), title: '' });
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
    cards?.flush();
    cdpConn?.close();
    cdpConn = null;
    await new Promise<void>((r) => wss.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const interruptSession = vi.fn(() => true);
  let cards: BrowserCardStore;

  function makeManager(
    assignSession = true,
    failCommand?: (args: readonly string[]) => boolean | string,
    winHelper: WindowHelperLike | null = null,
  ) {
    const execFile: NonNullable<BrowserExecDeps['execFile']> = (_f, args, _o, cb) => {
      cmds.push([...args]);
      const fail = failCommand?.(args);
      if (fail) {
        const detail = typeof fail === 'string' ? fail : 'bind failed';
        cb(new Error(detail), '', detail);
      }
      else cb(null, JSON.stringify({ success: true, data: {} }));
    };
    cards = new BrowserCardStore(dir);
    const m = new BrowserManager({
      install: { binPath: () => '/fake/agent-browser' } as unknown as BrowserInstall,
      dataDir: () => dir,
      agentHome: dir,
      headless: false,
      winHelper,
      serverPort: () => 7890,
      interruptSession,
      cards,
      execDeps: { execFile },
    });
    managers.push(m);
    const relay = (m as unknown as { relay: CdpRelay }).relay;
    const s = m.session(assignSession ? 'default' : m.createProfile('other').id);
    vi.spyOn(s.chrome, 'cdp').mockReturnValue(cdpConn);
    vi.spyOn(s.chrome, 'running').mockReturnValue(true);
    return { m, s, relay };
  }

  it.each([undefined, 'test-session'])('主会话交给用户时只暂停，用户主动接管时打断，委派不能触发（sessionId=%s）', async sessionId => {
    const { s } = makeManager();
    interruptSession.mockClear();
    const caller = sessionCallerOf('test-session');
    registerBrowserCaller({ caller, kind: 'session', label: '主', sessionId: 'test-session' });
    registerBrowserCaller({ caller: 'job', kind: 'delegate', label: '子', parentCaller: caller, sessionId });
    try {
      const view = s.relayView();
      view.onChildTargetCreated?.(caller, CHILD, 'https://a.test');
      view.onChildTargetCreated?.('job', OTHER_CHILD, 'https://b.test');
      s.onRelayCommand({ profileId: 'default', callerId: caller, targetId: CHILD, method: 'Page.navigate', at: Date.now() });
      s.onRelayCommand({ profileId: 'default', callerId: 'job', targetId: OTHER_CHILD, method: 'Page.navigate', at: Date.now() });
      expect(cards.list('test-session')).toHaveLength(1);
      await s.handoffToUser(caller, ['验证']);
      expect(cards.list('test-session')[0]).toMatchObject({ state: 'user', by: 'ai', steps: ['验证'] });
      expect(s.isTabPaused(CHILD)).toBe(true);
      await s.setOwner('ai', CHILD);
      await expect(s.takeOver(OTHER_CHILD)).rejects.toThrow();
      expect(interruptSession).not.toHaveBeenCalled();
      await s.takeOver(CHILD);
      expect(s.isTabPaused(CHILD)).toBe(true);
      expect(cards.list('test-session')[0]).toMatchObject({ state: 'user', by: 'user' });
      expect(interruptSession).toHaveBeenCalledWith('test-session');
    } finally {
      unregisterBrowserCaller(caller);
      unregisterBrowserCaller('job');
    }
  });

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

  it('按页签暂停期间 refreshChildren 照常刷新（不阻塞页签列表同步）', async () => {
    const { s } = makeManager();
    await s.setOwner('user', MAIN);
    const sendSpy = vi.spyOn(cdpConn!, 'send');
    await (s as unknown as { refreshChildren(): Promise<void> }).refreshChildren();
    expect(sendSpy).toHaveBeenCalledWith('Target.getTargets');
  });

  it('两个主会话 caller 互相看不到对方页签，且都看不到用户页签；用户也看不到主会话页签', () => {
    const { s } = makeManager();
    const sA = sessionCallerOf('session-alpha');
    const sB = sessionCallerOf('session-beta');
    const view = s.relayView();
    view.onChildTargetCreated?.(sA, CHILD, 'https://a.test');
    view.onChildTargetCreated?.(sB, OTHER_CHILD, 'https://b.test');
    view.onTargetSeen?.(POP, CHILD, 'https://pop.test');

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

  it('cosyee_tabs 内容没变不重复广播，有变化才推', async () => {
    const { s } = makeManager();
    const sA = sessionCallerOf('session-dedupe');
    const broadcasts: BrowserTabsMsg[] = [];
    vi.spyOn(s.cast, 'broadcast').mockImplementation((msg) => {
      if ((msg as BrowserTabsMsg)?.type === 'cosyee_tabs') broadcasts.push(msg as BrowserTabsMsg);
    });
    const refresh = () => (s as unknown as { refreshChildren(): Promise<void> }).refreshChildren();
    s.ownership.claim(CHILD, sA, 'https://child.test');
    await refresh();
    const n = broadcasts.length;
    expect(n).toBeGreaterThan(0);
    await refresh();
    await refresh();
    expect(broadcasts).toHaveLength(n);
    s.ownership.claim(OTHER_CHILD, sA, 'https://other.test');
    await refresh();
    expect(broadcasts).toHaveLength(n + 1);
  });

  it('接管浮层在 AI 指令后即创建并保持，不依赖窗口当前是否看得到；接管后移除', async () => {
    const { s } = makeManager();
    const caller = sessionCallerOf('overlay-session');
    registerBrowserCaller({ caller, kind: 'session', label: '主', sessionId: 'overlay-session' });
    const overlays = (s as unknown as { overlays: Map<string, { stop(): void }> }).overlays;
    try {
      s.relayView().onChildTargetCreated?.(caller, CHILD, 'https://a.test');
      vi.spyOn(s.chrome, 'display').mockReturnValue('hidden');
      vi.spyOn(s.cast, 'visibleFullViewerCount').mockReturnValue(0);
      s.onRelayCommand({ profileId: 'default', callerId: caller, targetId: CHILD, method: 'Page.navigate', at: Date.now() });
      expect(cards.list('overlay-session')).toHaveLength(1);
      expect(overlays.has(CHILD)).toBe(true);
      await s.setOwner('user', CHILD);
      expect(overlays.has(CHILD)).toBe(false);
    } finally {
      for (const o of overlays.values()) o.stop();
      overlays.clear();
      unregisterBrowserCaller(caller);
    }
  });

  it('同一调用方有多个页签时，refreshChildren 面板消息列出全部页签', async () => {
    const { s } = makeManager();
    const sA = sessionCallerOf('session-multi');
    const broadcasts: BrowserTabsMsg[] = [];
    vi.spyOn(s.cast, 'broadcast').mockImplementation((msg) => {
      if ((msg as BrowserTabsMsg)?.type === 'cosyee_tabs') broadcasts.push(msg as BrowserTabsMsg);
    });
    s.ownership.claim(CHILD, sA, 'https://child.test');
    s.ownership.inherit(POP, CHILD, 'https://pop.test');

    await (s as unknown as { refreshChildren(): Promise<void> }).refreshChildren();
    const last = broadcasts.at(-1)!;
    expect(last.tabs.filter((t) => t.owner.caller === sA).map((t) => t.targetId).sort()).toEqual([CHILD, POP].sort());
  });

  it.each([
    { warm: false, multi: false }, { warm: false, multi: true },
    { warm: true, multi: false }, { warm: true, multi: true },
  ])('移交 warm=$warm multi=$multi：原主人松手，接收方按需绑定', async ({ warm, multi }) => {
    const { s, relay } = makeManager();
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const from = sessionCallerOf('s-from');
    const to = sessionCallerOf('s-to');
    // 使用无 opener 的测试页，分别构造单页与多页。
    const keep = liveTargets.find((t) => t.targetId === POP)!;
    delete keep.openerId;
    if (multi) s.ownership.claim(POP, from);
    s.ownership.claim(CHILD, from);
    if (warm) s.ownership.claim(OTHER_CHILD, to);
    const transitions: string[] = [];
    vi.spyOn(relay, 'hasCaller').mockImplementation((_p, c) => c === from || (warm && c === to));
    vi.spyOn(relay, 'sealTarget').mockImplementation(async () => {
      transitions.push('seal');
      let sealed = true;
      return () => { if (sealed) transitions.push('unseal'); sealed = false; };
    });
    vi.spyOn(relay, 'notifyTransfer').mockImplementation(async () => {
      transitions.push('notify');
      expect(s.ownership.ownerOf(CHILD)).toBe(to);
      expect(cmds[0]!.slice(-2)).toEqual(multi ? ['tab', POP] : [`cosyee-c-${from}`, 'close']);
    });
    expect(await s.handoff(CHILD, to, from)).toEqual({ targetId: CHILD, from, to, changed: true, bound: !warm });
    expect(transitions).toEqual(['seal', 'notify', 'unseal']);
    if (!warm) {
      expect(cmds[1]).toEqual(expect.arrayContaining(['--no-pin-tab', 'tab', CHILD]));
      expect(cmds[2]!.slice(-3)).toEqual(['--pin-tab', 'tab', 'list']);
    } else expect(cmds).toHaveLength(1);
    expect(s.ownership.currentOf(to)).toBe(warm ? OTHER_CHILD : CHILD);
  });

  it('有活连接的接收方主动 take 时切走自己的当前页', async () => {
    const { s, relay } = makeManager();
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const to = sessionCallerOf('receiver');
    s.ownership.claim(CHILD, to);
    vi.spyOn(relay, 'hasCaller').mockImplementation((_p, caller) => caller === to);
    expect(await s.handoff(MAIN, to, to, { action: 'take', viaAgent: true }))
      .toMatchObject({ to, bound: true });
    expect(cmds).toEqual([['--namespace', 'cosyee', '--session', `cosyee-c-${to}`, 'tab', MAIN]]);
    expect(s.ownership.currentOf(to)).toBe(MAIN);
  });

  it('封锁期间开始暂停时重新校验代理移交权限，并解除封锁', async () => {
    const { s, relay } = makeManager();
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const to = sessionCallerOf('receiver');
    const unseal = vi.fn();
    vi.spyOn(relay, 'sealTarget').mockImplementationOnce(async () => {
      await s.setOwner('user', MAIN);
      return unseal;
    });
    await expect(s.handoff(MAIN, to, 'main', { viaAgent: true })).rejects.toMatchObject({ status: 403 });
    expect(s.ownership.ownerOf(MAIN)).toBe('main');
    expect(unseal).toHaveBeenCalled();
    expect(cmds).toEqual([]);
  });

  it('第二个 full 连接保留当前画面；显式会话切换受当前页暂停保护', async () => {
    const { s } = makeManager();
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const target = vi.spyOn(s.cast, 'setTarget').mockResolvedValue();
    s.ownership.claim(CHILD, sessionCallerOf('session-a'));
    s.ownership.claim(OTHER_CHILD, sessionCallerOf('session-b'));
    const client = () => Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN, send: vi.fn(), close: vi.fn(),
    });
    const first = client();
    const second = client();
    await s.attach(first as unknown as WebSocket, 'full', 'session-a');
    expect(s.viewingTargetId()).toBe(CHILD);
    await s.attach(second as unknown as WebSocket, 'full', 'session-b');
    expect(s.viewingTargetId()).toBe(CHILD);
    await s.setOwner('user', CHILD);
    second.emit('message', JSON.stringify({ type: 'session_context', sessionId: 'session-b' }), false);
    // 让第三个 attach 排在 session_context 的串行任务之后。
    const reader = client();
    vi.spyOn(s.cast, 'bind').mockResolvedValue();
    await s.attach(reader as unknown as WebSocket, 'state');
    expect(target).toHaveBeenCalledTimes(1);
    expect(s.stateMessage()).toMatchObject({ viewing: CHILD, paused: true, tabOwner: { caller: sessionCallerOf('session-a') } });
    await s.setOwner('ai', CHILD);
    second.emit('message', JSON.stringify({ type: 'session_context', sessionId: 'session-b' }), false);
    await vi.waitFor(() => expect(s.viewingTargetId()).toBe(OTHER_CHILD));
    for (const socket of [first, second, reader]) socket.emit('close');
  });

  it('原主人中转断开但登记残留时，先尽力 close 再移交', async () => {
    const { s } = makeManager(true, (args) => args.includes('close'));
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const from = sessionCallerOf('stale-owner');
    s.ownership.claim(CHILD, from);
    fs.writeFileSync(path.join(dir, 'callers', `cosyee-c-${from}`), '');
    expect(await s.handoff(CHILD, 'main', 'main')).toMatchObject({ from, to: 'main', bound: false });
    expect(cmds).toEqual([['--namespace', 'cosyee', '--session', `cosyee-c-${from}`, 'close']]);
  });

  it.each([true, false])('原主人松手命令未回包时仍更新归属和中转（有保留页 %s）', async (multi) => {
    const { s, relay } = makeManager(true, () => '✗ Invalid response: EOF while parsing a value at line 1 column 0 (the command reached the daemon but no response came back)');
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const from = sessionCallerOf('release-eof');
    const target = liveTargets.find((t) => t.targetId === POP)!;
    delete target.openerId;
    if (multi) s.ownership.claim(CHILD, from);
    s.ownership.claim(POP, from);
    vi.spyOn(relay, 'hasCaller').mockImplementation((_p, c) => c === from);
    const notify = vi.spyOn(relay, 'notifyTransfer').mockResolvedValue();
    await expect(s.handoff(POP, 'main', 'main')).resolves.toMatchObject({ from, to: 'main', changed: true });
    expect(cmds[0]?.slice(multi ? -2 : -1)).toEqual(multi ? ['tab', CHILD] : ['close']);
    expect(s.ownership.ownerOf(POP)).toBe('main');
    expect(notify).toHaveBeenCalledWith('default', expect.objectContaining({ targetId: POP }), from, 'main');
  });

  it('原主人守护进程明确拒绝松手时归属不变，返回 409 和原因', async () => {
    const { s, relay } = makeManager(true, (args) => args.includes('close') && '✗ tab_locked: tab is pinned');
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const from = sessionCallerOf('release-hard');
    const target = liveTargets.find((t) => t.targetId === POP)!;
    delete target.openerId;
    s.ownership.claim(POP, from);
    vi.spyOn(relay, 'hasCaller').mockImplementation((_p, c) => c === from);
    const notify = vi.spyOn(relay, 'notifyTransfer').mockResolvedValue();
    const err = await s.handoff(POP, 'main', 'main').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409 });
    expect(String((err as Error).message)).toMatch(/没有松开.*tab_locked/);
    expect(s.ownership.ownerOf(POP)).toBe(from);
    expect(notify).not.toHaveBeenCalled();
  });

  it('读取运行实例地址不会启动 Chrome', () => {
    const { s } = makeManager();
    const ensure = vi.spyOn(s.chrome, 'ensure');
    const endpoint = vi.spyOn(s.chrome, 'wsEndpoint').mockReturnValue(null);
    expect(s.runningCdpUrl()).toBeUndefined();
    endpoint.mockReturnValue('ws://127.0.0.1:9222/devtools/browser/test');
    expect(s.runningCdpUrl()).toBe('ws://127.0.0.1:9222/devtools/browser/test');
    expect(ensure).not.toHaveBeenCalled();
  });

  it('Windows 只剩保活窗时并发建页只恢复一个主窗，不激活窗口', async () => {
    const { s } = makeManager(true, undefined, new WindowHelper());
    vi.spyOn(s.chrome, 'display').mockReturnValue('closed');
    vi.spyOn(s.chrome, 'keepaliveTargetId').mockReturnValue(MAIN);
    const ensure = vi.spyOn(s.chrome, 'ensureMainWindow').mockResolvedValue(CHILD);
    const send = vi.spyOn(cdpConn!, 'send');
    const view = s.relayView();
    await view.beforeChildCreate();
    expect(ensure).not.toHaveBeenCalled();
    liveTargets = liveTargets.filter((t) => t.targetId === MAIN);
    await Promise.all([view.beforeChildCreate(), view.beforeChildCreate()]);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure).toHaveBeenCalledWith('about:blank');
    expect(send.mock.calls.some(([method]) => method === 'Target.activateTarget')).toBe(false);
  });

  it('display 按指定页签或面板查看页调出窗口，已显露时切换窗口', async () => {
    const { s } = makeManager(true, undefined, new WindowHelper());
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    vi.spyOn(s.chrome, 'display').mockReturnValue('front');
    const front = vi.spyOn(s.chrome, 'front').mockResolvedValue();
    s.ownership.claim(CHILD, sessionCallerOf('window-a'));
    s.ownership.claim(OTHER_CHILD, sessionCallerOf('window-b'));
    const send = vi.spyOn(cdpConn!, 'send');
    await s.display('front', CHILD);
    expect(send).toHaveBeenCalledWith('Target.activateTarget', { targetId: CHILD });
    await s.switchTab(OTHER_CHILD);
    await s.display('front');
    expect(front.mock.calls).toEqual([[CHILD], [OTHER_CHILD], [OTHER_CHILD]]);
  });

  it('显露的代理窗口关闭后清除已销毁页签归属和暂停，保留存活页签', async () => {
    const hook = vi.spyOn(ChromeProcess.prototype, 'onRevealedClosed');
    const { s } = makeManager();
    const onClosed = hook.mock.calls[0]![0];
    hook.mockRestore();
    const from = sessionCallerOf('window-closed');
    s.ownership.claim(CHILD, from);
    s.ownership.claim(OTHER_CHILD, from);
    await s.setOwner('user', CHILD);
    liveTargets = liveTargets.filter((t) => t.targetId !== CHILD && t.targetId !== POP);
    const info: RevealedClosedInfo = { hwnd: 234, windowId: 23, targetId: CHILD };
    onClosed(info);
    await vi.waitFor(() => expect(s.ownership.ownerOf(CHILD)).toBe('main'));
    expect(s.ownership.ownerOf(OTHER_CHILD)).toBe(from);
    expect(s.isTabPaused(CHILD)).toBe(false);
    expect(s.chrome.running()).toBe(true);
  });

  it('接收方绑定失败时恢复双方当前页和 origin，并反向通知中转', async () => {
    const receiver = sessionCallerOf('takeover');
    const { s, relay } = makeManager(true, (args) => args.includes(`cosyee-c-${receiver}`) && args.includes('tab'));
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const from = 'borrower';
    registerBrowserCaller({ caller: from, kind: 'delegate', parentCaller: receiver, label: '借用方' });
    s.ownership.claim(CHILD, 'lender');
    s.ownership.transfer(CHILD, from, { recordOrigin: true });
    s.ownership.inherit(POP, CHILD);
    s.ownership.claim(OTHER_CHILD, receiver);
    const unseal = vi.fn();
    vi.spyOn(relay, 'sealTarget').mockResolvedValue(unseal);
    vi.spyOn(relay, 'hasCaller').mockReturnValue(true);
    const notified = vi.spyOn(relay, 'notifyTransfer').mockResolvedValue();
    try {
      await expect(s.handoff(CHILD, receiver, receiver, { action: 'take' })).rejects.toThrow('bind failed');
    } finally {
      unregisterBrowserCaller(from);
    }
    expect(s.ownership.recordOf(CHILD)).toMatchObject({ owner: from, origin: 'lender' });
    expect(s.ownership.currentOf(from)).toBe(CHILD);
    expect(s.ownership.currentOf(receiver)).toBe(OTHER_CHILD);
    expect(notified.mock.calls.map(([, , a, b]) => [a, b])).toEqual([[from, receiver], [receiver, from]]);
    expect(unseal).toHaveBeenCalled();
  });

  it('释放时借来的归还，原主人消失时归用户，已交给用户的弹窗保留，自己开的关闭', async () => {
    const { m, s, relay } = makeManager();
    const from = 'borrower';
    const parent = sessionCallerOf('living-parent');
    registerBrowserCaller({ caller: parent, kind: 'session', label: '父会话', sessionId: 'living-parent' });
    vi.spyOn(relay, 'hasCaller').mockReturnValue(false);
    const notified = vi.spyOn(relay, 'notifyTransfer').mockResolvedValue();
    try {
      s.ownership.claim(CHILD, from);
      s.ownership.inherit(POP, CHILD);
      s.ownership.transfer(POP, 'main');
      s.ownership.claim(MAIN, parent);
      s.ownership.transfer(MAIN, from, { recordOrigin: true });
      s.ownership.claim(OTHER_CHILD, 'gone');
      s.ownership.transfer(OTHER_CHILD, from, { recordOrigin: true });
      await m.releaseCaller(from);
      expect(closedTargets).toEqual([CHILD]);
      expect(s.ownership.ownerOf(POP)).toBe('main');
      expect(s.ownership.ownerOf(OTHER_CHILD)).toBe('main');
      expect(s.ownership.recordOf(MAIN)).toMatchObject({ owner: parent });
      expect(s.ownership.recordOf(MAIN)?.origin).toBeUndefined();
      expect(notified.mock.calls.map(([, , , to]) => to)).toEqual([parent, 'main']);
      expect(cmds).toEqual([]);
      vi.spyOn(s, 'ensureStarted').mockResolvedValue();
      await Promise.all([s.agentCdpUrl(parent), s.agentCdpUrl(parent)]);
      expect(cmds).toHaveLength(2);
      expect(cmds[0]).toEqual(expect.arrayContaining(['--no-pin-tab', 'tab', MAIN]));
      expect(cmds[1]!.slice(-3)).toEqual(['--pin-tab', 'tab', 'list']);
    } finally {
      unregisterBrowserCaller(parent);
    }
  });

  it('没有实例化默认身份且 Chrome 未启动时，永久删除会话也清除磁盘恢复网址', async () => {
    const { m } = makeManager(false);
    const filePath = path.join(dir, 'owners', 'default.json');
    const deleted = sessionCallerOf('deleted');
    const kept = sessionCallerOf('kept');
    const store = new TabOwnership({ filePath });
    store.claim(MAIN, deleted, 'https://deleted.test');
    store.claim(CHILD, kept, 'https://kept.test');
    store.snapshotSessionUrls();
    store.forget(MAIN);
    store.forget(CHILD);
    store.saveSync();
    const card = cards.touch('deleted', { profile: 'default', targetId: MAIN, url: 'https://deleted.test', title: '', at: 1 });
    cards.markUser(card, 'user');
    await m.releaseCaller(deleted);
    expect(cards.list('deleted')[0].state).toBe('done');
    store.load();
    expect(store.pendingRestoreUrls(deleted)).toEqual([]);
    expect(store.pendingRestoreUrls(kept)).toEqual(['https://kept.test']);
  });

  it.each(['poll', 'list'])('%s 旧 CDP 快照保留同时登记的新页、暂停与 AI 状态', async (kind) => {
    const { s } = makeManager();
    vi.spyOn(s, 'ensureStarted').mockResolvedValue();
    const send = cdpConn!.send.bind(cdpConn);
    const newPage = id(99);
    vi.spyOn(cdpConn!, 'send').mockImplementation((method, params, session) => {
      if (method !== 'Target.getTargets') return send(method, params, session);
      s.ownership.claim(newPage, 'new-caller');
      void s.setOwner('user', newPage);
      s.onRelayCommand({ profileId: 'default', callerId: 'new-caller', targetId: newPage, method: 'Input.insertText', at: Date.now() });
      return send(method, params, session);
    });
    if (kind === 'list') await s.agentListTabs('main');
    else await (s as unknown as { refreshChildren(): Promise<void> }).refreshChildren();
    expect(s.ownership.ownerOf(newPage)).toBe('new-caller');
    expect(s.isTabPaused(newPage)).toBe(true);
    expect(s.isCallerAllPaused('new-caller')).toBe(true);
  });

  function restart(endpoint: string) {
    const { s } = makeManager();
    vi.spyOn(s.chrome, 'ensure').mockResolvedValue({ wsUrl: endpoint, pid: 123, reused: true } as never);
    vi.spyOn(s.chrome, 'wsEndpoint').mockReturnValue(endpoint);
    vi.spyOn(s.cast, 'bind').mockResolvedValue();
    return s;
  }

  it('手动暂停落盘失败仍阻断 AI，重试补写后同实例重启仍需显式继续', async () => {
    const { s } = makeManager();
    const file = path.join(dir, 'owners', 'default.json');
    s.ownership.bindChromeInstance('same');
    s.ownership.claim(OTHER_CHILD, sessionCallerOf('retry'), 'https://other.test');
    async function connectPanel(session: typeof s) {
      vi.spyOn(session, 'ensureStarted').mockResolvedValue();
      vi.spyOn(session.cast, 'setTarget').mockResolvedValue();
      const client = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN, send: vi.fn(), close: vi.fn(),
      });
      await (session as unknown as { refreshChildren(): Promise<void> }).refreshChildren();
      await session.attach(client as unknown as WebSocket, 'full', 'retry');
      expect(session.viewingTargetId()).toBe(OTHER_CHILD);
      client.send.mockClear();
      return client;
    }
    const panel = await connectPanel(s);
    s.ownership.saveSync();
    const paused = () => JSON.parse(fs.readFileSync(file, 'utf8')).paused;
    expect(paused()).toEqual([]);

    const rename = fs.renameSync;
    let attempts = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === file && ++attempts === 1) {
        throw Object.assign(new Error('EPERM ' + file), { code: 'EPERM' });
      }
      rename(from, to);
    });
    try {
      const request = s.setOwner('user', OTHER_CHILD);
      expect(attempts).toBe(1);
      await expect(request).rejects.toMatchObject({ status: 500, message: '当前已暂停，但未能保存暂停状态，请重试' });
      expect(s.relayView().isPaused(OTHER_CHILD)).toBe(true);
      expect(paused()).toEqual([]);
      const messages = panel.send.mock.calls.map(([data]) => JSON.parse(data));
      expect(messages).toContainEqual(expect.objectContaining({
        type: 'cosyee_state', viewing: OTHER_CHILD, paused: true,
      }));
      expect(messages).toContainEqual(expect.objectContaining({ type: 'cosyee_tabs' }));
      panel.send.mockClear();
      await s.setOwner('user', OTHER_CHILD);
      expect(paused()).toEqual([OTHER_CHILD]);
      await s.setOwner('user', OTHER_CHILD);
      expect(attempts).toBe(2);
      expect(s.stateMessage().paused).toBe(true);
      expect(panel.send).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      panel.emit('close');
    }
    const next = restart('same');
    await next.ensureStarted();
    expect(next.relayView().isPaused(OTHER_CHILD)).toBe(true);
    const reconnected = await connectPanel(next);
    await next.setOwner('ai', OTHER_CHILD);
    expect(reconnected.send.mock.calls.map(([data]) => JSON.parse(data))).toContainEqual(
      expect.objectContaining({ type: 'cosyee_state', viewing: OTHER_CHILD, paused: false }));
    reconnected.emit('close');
    expect(next.relayView().isPaused(OTHER_CHILD)).toBe(false);
    expect(paused()).toEqual([]);
  });

  it.each(['user', 'ai', 'manual'])('同实例冷启动保留 %s 暂停，显式继续唤醒等待并持久化', async kind => {
    const { s } = makeManager();
    const caller = sessionCallerOf('persist');
    registerBrowserCaller({ caller, kind: 'session', sessionId: 'persist', label: '主' });
    try {
      s.ownership.bindChromeInstance('same');
      s.ownership.claim(OTHER_CHILD, caller, 'https://other.test');
      s.onRelayCommand({ profileId: 'default', callerId: caller, targetId: OTHER_CHILD, method: 'Page.navigate', at: Date.now() });
      if (kind === 'manual') await s.setOwner('user', OTHER_CHILD);
      else if (kind === 'user') await s.takeOver(OTHER_CHILD);
      else await s.handoffToUser(caller, ['确认']);
      cards.flush();
    } finally {
      unregisterBrowserCaller(caller);
    }
    const next = restart('same');
    await next.ensureStarted();
    expect(next.relayView().isPaused(OTHER_CHILD)).toBe(true);
    if (kind !== 'manual') expect(cards.list('persist')[0]).toMatchObject({ state: 'user', by: kind });
    const waiting = next.waitForAiControl(500, caller);
    await expect(next.setOwner('ai', MAIN)).rejects.toMatchObject({ status: 409 });
    expect(next.isCallerAllPaused(caller)).toBe(true);
    await next.setOwner('ai', OTHER_CHILD);
    expect(await waiting).toBe(true);
    expect(cards.list('persist')[0].state).toBe('done');
    await expect(next.setOwner('ai', OTHER_CHILD)).rejects.toMatchObject({ status: 409 });
    expect(restart('same').isTabPaused(OTHER_CHILD)).toBe(false);
  });

  it('冷启动用旧 target 继续：创建失败保留暂停快照，重试重绑卡片后须确认新 target', async () => {
    const { s } = makeManager();
    const caller = sessionCallerOf('retry');
    s.ownership.bindChromeInstance('old');
    s.ownership.claim(OTHER_CHILD, caller, 'https://retry.test');
    // 老数据只有接管卡片，归属文件没有暂停记录。
    s.ownership.saveSync();
    cards.markUser(cards.touch('retry', {
      profile: 'default', targetId: OTHER_CHILD, url: 'https://retry.test', title: '', at: 1,
    }), 'ai', ['验证']);
    const next = restart('new');
    vi.mocked(next.chrome.running).mockReturnValueOnce(false);
    vi.spyOn(cdpConn!, 'send').mockRejectedValueOnce(new Error('failed'));
    await expect(next.setOwner('ai', OTHER_CHILD)).rejects.toThrow('重建失败');
    expect(next.ownership.pendingRestoreUrls(caller)).toEqual(['https://retry.test']);
    await expect(next.setOwner('ai', OTHER_CHILD)).rejects.toMatchObject({ status: 409 });
    expect(next.isTabPaused(id(101))).toBe(true);
    expect(cards.list('retry')[0]).toMatchObject({ targetId: id(101), state: 'user', steps: ['验证'] });
    await next.setOwner('ai', id(101));
    expect(cards.list('retry')[0].state).toBe('done');
  });

  it('换实例按原 target 区分同网址，旧卡片不能放行，未暂停页照常绑定', async () => {
    const { s } = makeManager();
    const caller = sessionCallerOf('duplicate');
    registerBrowserCaller({ caller, kind: 'session', sessionId: 'duplicate', label: '主' });
    try {
      s.ownership.bindChromeInstance('old');
      s.ownership.claim(CHILD, caller, 'https://same.test');
      s.ownership.claim(OTHER_CHILD, caller, 'https://same.test');
      await s.handoffToUser(caller, ['验证']);
      vi.spyOn(s.chrome, 'close').mockResolvedValue();
      liveTargets = liveTargets.filter(t => t.targetId !== POP).map(t => ({ ...t, url: 'https://same.test' }));
      await s.close();
      expect(cards.list('duplicate')[0].state).toBe('user');
    } finally {
      unregisterBrowserCaller(caller);
    }
    const next = restart('new');
    await next.agentCdpUrl(caller);
    expect(createdTargets.map(t => t.url)).toEqual(['https://same.test', 'https://same.test']);
    expect(cmds[0]).toContain(id(102));
    expect(cards.list('duplicate')[0]).toMatchObject({ targetId: id(101), state: 'user', steps: ['验证'] });
    await expect(next.setOwner('ai', OTHER_CHILD)).rejects.toMatchObject({ status: 409 });
    expect(next.isTabPaused(id(101))).toBe(true);
    expect(next.isTabPaused(id(102))).toBe(false);
    await next.setOwner('ai', id(101));
    expect(cards.list('duplicate')[0].state).toBe('done');
  });

  it('旧网址快照与待接管卡片无法对应时暂停新页，必须在新页显式继续', async () => {
    const caller = sessionCallerOf('legacy');
    const store = new BrowserCardStore(dir);
    const card = store.touch('legacy', { profile: 'default', targetId: CHILD, url: 'https://same.test', title: '', at: 1 });
    store.markUser(card, 'user');
    fs.mkdirSync(path.join(dir, 'owners'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'owners', 'default.json'), JSON.stringify({
      chromeInstance: 'old', sessionUrls: { [caller]: ['https://same.test'] },
    }));
    const next = restart('new');
    vi.mocked(next.chrome.running).mockReturnValueOnce(false);
    await expect(next.setOwner('ai', CHILD)).rejects.toMatchObject({ status: 409 });
    expect(next.isTabPaused(id(101))).toBe(true);
    const waiter = vi.spyOn(next, 'waitForAiControl');
    const waiting = next.agentCdpUrl(caller);
    await vi.waitFor(() => expect(waiter).toHaveBeenCalled());
    expect(cmds).toEqual([]);
    expect(cards.list('legacy')[0].targetId).toBe(CHILD);
    await expect(next.setOwner('ai', CHILD)).rejects.toMatchObject({ status: 409 });
    await next.setOwner('ai', id(101));
    await expect(waiting).resolves.toContain(caller);
    expect(cards.list('legacy')[0]).toMatchObject({ targetId: CHILD, state: 'done' });
  });

  it('旧清单部分重建失败后，同实例重启保留剩余页，确认第一页不结束遗留卡片', async () => {
    const caller = sessionCallerOf('partial');
    const store = new BrowserCardStore(dir);
    store.markUser(store.touch('partial', {
      profile: 'default', targetId: CHILD, url: 'https://second.test', title: '', at: 1,
    }), 'user');
    fs.mkdirSync(path.join(dir, 'owners'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'owners', 'default.json'), JSON.stringify({
      chromeInstance: 'old', sessionUrls: { [caller]: ['https://first.test', 'https://second.test'] },
    }));
    const first = restart('new');
    const send = cdpConn!.send.bind(cdpConn!);
    let attempts = 0;
    vi.spyOn(cdpConn!, 'send').mockImplementation((method, params, session) => {
      if (method === 'Target.createTarget' && ++attempts === 2) return Promise.reject(new Error('failed'));
      return send(method, params, session);
    });
    await expect(first.agentCdpUrl(caller)).rejects.toThrow('重建失败');
    expect(first.isTabPaused(id(101))).toBe(true);
    const next = restart('new');
    await next.ensureStarted();
    expect(next.ownership.pendingRestoreUrls(caller)).toEqual(['https://second.test']);
    await next.setOwner('ai', id(101));
    expect(cards.list('partial')[0].state).toBe('user');
    await expect(next.setOwner('ai', CHILD)).rejects.toMatchObject({ status: 409 });
    expect(createdTargets.map(t => t.url)).toEqual(['https://first.test', 'https://second.test']);
    expect(next.isTabPaused(id(102))).toBe(true);
    expect(next.isTabPaused(id(101))).toBe(false);
    await next.setOwner('ai', id(102));
    expect(cards.list('partial')[0].state).toBe('done');
  });

  it.each(['about:blank', 'file:///private', 'javascript:alert(1)', ''])('暂停页 %s 换实例使用空白占位，确认前阻断 CDP', async url => {
    const { s } = makeManager();
    const caller = sessionCallerOf('blank');
    s.ownership.bindChromeInstance('old');
    s.ownership.claim(CHILD, caller, url);
    await s.setOwner('user', CHILD);
    cards.markUser(cards.touch('blank', {
      profile: 'default', targetId: CHILD, url, title: '', at: 1,
    }), 'ai', ['确认']);
    await restart('new').ensureStarted();
    // 新实例已绑定，重建开始前服务再次重启。
    const next = restart('new');
    const waiter = vi.spyOn(next, 'waitForAiControl');
    const waiting = next.agentCdpUrl(caller);
    await vi.waitFor(() => expect(waiter).toHaveBeenCalled());
    expect(createdTargets.map(t => t.url)).toEqual(['about:blank']);
    expect(cmds).toEqual([]);
    expect(next.relayView().isPaused(id(101))).toBe(true);
    expect(cards.list('blank')[0]).toMatchObject({ targetId: id(101), state: 'user', steps: ['确认'] });
    await expect(next.setOwner('ai', CHILD)).rejects.toMatchObject({ status: 409 });
    await next.setOwner('ai', id(101));
    await expect(waiting).resolves.toContain(caller);
    expect(cards.list('blank')[0].state).toBe('done');
  });

  it('离线释放委派清除暂停，重启不会复活', async () => {
    const { s } = makeManager();
    s.ownership.bindChromeInstance('same');
    s.ownership.claim(CHILD, 'delegate');
    await s.setOwner('user', CHILD);
    vi.mocked(s.chrome.cdp).mockReturnValue(null);
    await s.releaseCaller('delegate');
    expect(s.isTabPaused(CHILD)).toBe(false);
    expect(restart('same').isTabPaused(CHILD)).toBe(false);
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
    expect(createdTargets[0]).toEqual({ url: 'https://p2.example.com', newWindow: false, background: true });
    expect(createdTargets.every((t) => t.newWindow === false && t.background && t.url?.startsWith('https://'))).toBe(true);
    expect(s.ownership.tabsOf(sA)).toHaveLength(5);

    // 使用 --no-pin-tab tab <targetId> 绑定当前页，只调用一次
    const bindCmds = cmds.filter((c) => c.includes('--no-pin-tab') && c.includes('tab'));
    expect(bindCmds).toHaveLength(1);
    expect(bindCmds[0]).toContain(s.ownership.currentOf(sA)!);
  });
});
