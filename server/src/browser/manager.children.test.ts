import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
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
  let cmds: string[][];
  const managers: BrowserManager[] = [];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-children-'));
    fs.mkdirSync(path.join(dir, 'callers'), { recursive: true });
    closedTargets = [];
    cmds = [];
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', r));
    wss.on('connection', (ws) => {
      ws.on('message', (d) => {
        const q = JSON.parse(String(d)) as { id: number; method: string; params?: { targetId?: string } };
        if (q.method === 'Target.closeTarget' && q.params?.targetId) {
          closedTargets.push(q.params.targetId);
          ws.send(JSON.stringify({ id: q.id, result: { success: true } }));
          return;
        }
        if (q.method === 'Target.getTargets') {
          ws.send(JSON.stringify({
            id: q.id,
            result: {
              targetInfos: [
                { targetId: MAIN, type: 'page', url: 'https://main.test', title: 'm' },
                { targetId: CHILD, type: 'page', url: 'https://child.test', title: 'c' },
                { targetId: POP, type: 'page', url: 'https://pop.test', title: 'p', openerId: CHILD },
                { targetId: OTHER_CHILD, type: 'page', url: 'https://other.test', title: 'o' },
              ],
            },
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
});
