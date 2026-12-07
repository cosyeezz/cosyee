import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { BrowserManager, filterStreamTabsMessage, type BrowserExecDeps, type TabConflictInfo } from './manager.js';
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

describe('BrowserSession.releaseCaller：委派结束时关掉子会话的标签页再关会话', () => {
  let dir: string;
  let cdp: http.Server;
  let wss: WebSocketServer;
  let closedViaHttp: string[];
  let cdpUrl: string;
  let cmds: string[][];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-children-'));
    fs.mkdirSync(path.join(dir, 'callers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ua.txt'), 'Mozilla/5.0 Chrome/158.0.0.0\n');
    closedViaHttp = [];
    cmds = [];
    cdp = http.createServer((req, res) => {
      const m = /^\/json\/close\/([0-9A-F]+)$/.exec(req.url ?? '');
      if (m) closedViaHttp.push(m[1]!);
      res.end('Target is closing');
    });
    wss = new WebSocketServer({ server: cdp });
    wss.on('connection', (ws) => {
      ws.on('message', (d) => {
        const q = JSON.parse(String(d)) as { id: number; method: string };
        const targetInfos = [
          { targetId: MAIN, type: 'page', url: 'main', title: 'm' },
          { targetId: CHILD, type: 'page', url: 'c', title: 'c' },
          { targetId: POP, type: 'page', url: 'p', title: 'p', openerId: CHILD },
          { targetId: OTHER_CHILD, type: 'page', url: 'o', title: 'o' },
        ];
        ws.send(JSON.stringify({ id: q.id, result: q.method === 'Target.getTargets' ? { targetInfos } : {} }));
      });
    });
    await new Promise<void>((r) => cdp.listen(0, '127.0.0.1', r));
    cdpUrl = `ws://127.0.0.1:${(cdp.address() as AddressInfo).port}/devtools/browser/x`;
  });
  afterEach(async () => {
    wss.close();
    await new Promise((r) => cdp.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const out = (data: unknown) => JSON.stringify({ success: true, data });
  function makeSession(alive = true) {
    const execFile: NonNullable<BrowserExecDeps['execFile']> = (_f, args, _o, cb) => {
      const a = [...args];
      cmds.push(a);
      const i = a.indexOf('--session');
      const session = a[i + 1];
      const rest = a.slice(a.indexOf('--json') + 1).filter((x, k, arr) => !(['--namespace', '--session', '--cdp'].includes(arr[k - 1] ?? '') || ['--namespace', '--session', '--cdp', '--pin-tab', '--profile', '--idle-timeout', '--args'].includes(x)));
      if (rest.join(' ').includes('get cdp-url')) return cb(null, out({ cdpUrl }));
      if (rest.includes('tab') && rest.includes('list')) {
        const main = [{ type: 'page', targetId: MAIN, active: true, url: 'main', title: 'm' }, { type: 'page', targetId: POP, active: false, url: 'p', title: '' }];
        // 子会话的 tab list 是整个浏览器的页面，自己绑定的是活动页
        const child = [{ type: 'page', targetId: MAIN, active: false }, { type: 'page', targetId: CHILD, active: true }, { type: 'page', targetId: POP, active: false }, { type: 'page', targetId: OTHER_CHILD, active: false }];
        return cb(null, out({ tabs: session === 'cosyee' ? main : child }));
      }
      return cb(null, out({}));
    };
    const m = new BrowserManager({
      install: { binPath: () => '/fake/agent-browser' } as unknown as BrowserInstall,
      dataDir: () => dir,
      agentHome: dir,
      execDeps: { execFile, readDaemonPid: () => (alive ? process.pid : null), sleep: async () => {} },
    });
    return m;
  }

  it('关掉子会话绑定的标签页和它弹出的页（不碰主会话和别的子会话的），再 close 子会话、删登记', async () => {
    const m = makeSession();
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job1'), '');
    await m.releaseCaller('job1');
    expect(closedViaHttp.sort()).toEqual([CHILD, POP].sort());
    const closeCmd = cmds.find((c) => c.includes('close'));
    expect(closeCmd).toBeTruthy();
    expect(closeCmd![closeCmd!.indexOf('--session') + 1]).toBe('cosyee-c-job1');
    expect(closeCmd).toContain('--pin-tab');
    expect(fs.existsSync(path.join(dir, 'callers', 'cosyee-c-job1'))).toBe(false);
  });

  it('没登记过的调用方（没用过浏览器）什么命令都不跑；非法 id 忽略', async () => {
    const m = makeSession();
    await m.releaseCaller('nobody');
    await m.releaseCaller('../x');
    expect(cmds).toEqual([]);
    expect(closedViaHttp).toEqual([]);
  });

  it('子会话的后台进程已经不在：只删登记，不发任何命令（免得把它重新拉起来）', async () => {
    const m = makeSession(false);
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job2'), '');
    await m.releaseCaller('job2');
    expect(cmds).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'callers', 'cosyee-c-job2'))).toBe(false);
  });

  it('只清理这个调用方：别的调用方的登记和会话原样保留', async () => {
    const m = makeSession();
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job1'), '');
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job9'), '');
    await m.releaseCaller('job1');
    expect(fs.existsSync(path.join(dir, 'callers', 'cosyee-c-job9'))).toBe(true);
    expect(cmds.every((c) => !c.includes('cosyee-c-job9'))).toBe(true);
  });
});

describe('BrowserSession 子代理守护：不依赖面板', () => {
  let dir: string;
  let cdp: http.Server;
  let wss: WebSocketServer;
  let cdpUrl: string;
  let cmds: string[][];
  let closedViaHttp: string[];
  let mainActive: string;
  let sockets: import('ws').WebSocket[];
  let discover: number;
  const managers: BrowserManager[] = [];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-guard-'));
    fs.mkdirSync(path.join(dir, 'callers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ua.txt'), 'Mozilla/5.0 Chrome/158.0.0.0\n');
    cmds = [];
    closedViaHttp = [];
    sockets = [];
    discover = 0;
    mainActive = MAIN;
    cdp = http.createServer((req, res) => {
      const m = /^\/json\/close\/([0-9A-F]+)$/.exec(req.url ?? '');
      if (m) closedViaHttp.push(m[1]!);
      res.end('ok');
    });
    wss = new WebSocketServer({ server: cdp });
    wss.on('connection', (ws) => {
      sockets.push(ws);
      ws.on('message', (d) => {
        const q = JSON.parse(String(d)) as { id: number; method: string };
        if (q.method === 'Target.setDiscoverTargets') discover++;
        const targetInfos = [
          { targetId: MAIN, type: 'page', url: 'main', title: 'm' },
          { targetId: CHILD, type: 'page', url: 'c', title: 'c' },
        ];
        ws.send(JSON.stringify({ id: q.id, result: q.method === 'Target.getTargets' ? { targetInfos } : {} }));
      });
    });
    await new Promise<void>((r) => cdp.listen(0, '127.0.0.1', r));
    cdpUrl = `ws://127.0.0.1:${(cdp.address() as AddressInfo).port}/devtools/browser/x`;
  });
  afterEach(async () => {
    for (const m of managers.splice(0)) m.dispose();
    wss.close();
    await new Promise((r) => cdp.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const out = (data: unknown) => JSON.stringify({ success: true, data });
  let noSwitch = false;
  let mainOnlyOwned = false;
  function make(onTabConflict?: (info: TabConflictInfo) => void) {
    const execFile: NonNullable<BrowserExecDeps['execFile']> = (_f, args, _o, cb) => {
      const a = [...args];
      cmds.push(a);
      const session = a[a.indexOf('--session') + 1];
      const ti = a.indexOf('tab');
      const rest = ti >= 0 ? a.slice(ti) : a.includes('get') ? ['get', 'cdp-url'] : a.slice(-1);
      if (rest.join(' ').includes('get cdp-url')) return cb(null, out({ cdpUrl }));
      if (rest[0] === 'tab' && rest[1] === 'list') {
        // 主会话被接管：活动页是子代理 pin 的 CHILD；两个会话都能看到 CHILD
        // mainOnlyOwned：主会话只剩 CHILD 一页（子代理页），用于「切不回去」的冲突场景
        const tabs = session === 'cosyee'
          ? mainOnlyOwned
            ? [{ type: 'page', targetId: CHILD, active: true }]
            : [{ type: 'page', targetId: MAIN, active: mainActive === MAIN }, { type: 'page', targetId: CHILD, active: mainActive === CHILD }]
          : [{ type: 'page', targetId: MAIN, active: false }, { type: 'page', targetId: CHILD, active: true }];
        return cb(null, out({ tabs }));
      }
      if (rest[0] === 'tab' && rest[1] && rest[1] !== 'list' && session === 'cosyee' && !noSwitch) mainActive = rest[1];
      return cb(null, out({}));
    };
    const m = new BrowserManager({
      install: { binPath: () => '/fake/agent-browser' } as unknown as BrowserInstall,
      dataDir: () => dir,
      agentHome: dir,
      execDeps: { execFile, readDaemonPid: () => process.pid, sleep: async () => {} },
      ...(onTabConflict ? { onTabConflict } : {}),
    });
    managers.push(m);
    return m;
  }
  async function sess(m: BrowserManager) {
    return m.session() as unknown as { refreshChildren(): Promise<void> };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('没有子会话：不发任何命令，也不连 CDP', async () => {
    const m = make();
    const s = await sess(m);
    await s.refreshChildren();
    expect(cmds).toEqual([]);
    expect(discover).toBe(0);
  });

  it('面板没连：主会话活动页被子代理页占据时切回 lastMain；订阅 targetCreated，事件触发刷新', async () => {
    const m = make();
    const s = await sess(m);
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job1'), '');
    await s.refreshChildren(); // 正常：lastMain = MAIN，同时连上 CDP 订阅
    expect(discover).toBe(1);
    expect(mainActive).toBe(MAIN);
    mainActive = CHILD; // 被劫持
    const before = cmds.length;
    for (const ws of sockets) ws.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: CHILD, type: 'page' } } }));
    await wait(700);
    expect(cmds.length).toBeGreaterThan(before);
    expect(mainActive).toBe(MAIN);
    expect(cmds.some((c) => c.includes('tab') && c.includes(MAIN) && c[c.indexOf('--session') + 1] === 'cosyee')).toBe(true);
    // 非 page 的事件不触发
    const n = cmds.length;
    for (const ws of sockets) ws.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'W', type: 'service_worker' } } }));
    await wait(500);
    expect(cmds.length).toBe(n);
  });

  it('标签页冲突回调：能自动切回时不上报；切不回去才通知一次（边沿），恢复后再发生才再通知', async () => {
    const got: TabConflictInfo[] = [];
    const m = make((info) => got.push(info));
    const s = await sess(m);
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job1'), '');
    await s.refreshChildren();
    expect(got).toEqual([]);
    // 还能自动切回：属于正常流程，不上报
    mainActive = CHILD;
    await s.refreshChildren();
    expect(got).toEqual([]);
    expect(mainActive).toBe(MAIN);
    // 切不回去（主会话只剩子代理的页）：冲突持续只通知一次
    noSwitch = true;
    mainOnlyOwned = true;
    mainActive = CHILD;
    await s.refreshChildren();
    await s.refreshChildren();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ session: 'cosyee', owner: 'cosyee-c-job1', caller: 'job1', targetId: CHILD });
    mainOnlyOwned = false;
    mainActive = MAIN; // 恢复
    noSwitch = false;
    await s.refreshChildren();
    expect(got).toHaveLength(1);
    mainActive = CHILD; // 再次被占用（仍能切回，不通知）
    await s.refreshChildren();
    expect(got).toHaveLength(1);
    mainOnlyOwned = true;
    await s.refreshChildren();
    expect(got).toHaveLength(2);
    mainOnlyOwned = false;
    noSwitch = false;
  });

  it('releaseCaller 能关掉被主会话接管的子代理页', async () => {
    const m = make();
    fs.writeFileSync(path.join(dir, 'callers', 'cosyee-c-job1'), '');
    mainActive = CHILD;
    await m.releaseCaller('job1');
    expect(closedViaHttp).toEqual([CHILD]);
  });
});
