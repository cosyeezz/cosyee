import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createRelay, loadRelayTokenSync, type CdpRelay } from './relay.js';

describe('CDP 中转 relay', () => {
  let dir: string;
  let upstreamWss: WebSocketServer;
  let upstreamUrl: string;
  let httpSrv: http.Server;
  let relay: CdpRelay;
  let port: number;
  let token: string;
  let userControl = false;
  let headless = false;
  let upstreamSeen: Array<{ method: string; params?: Record<string, unknown> }>;
  let childCreated: Array<{ callerId: string; targetId: string; url?: string }>;
  let inherited: Array<{ targetId: string; openerId: string; url?: string }>;
  let commandTargets: Array<{ callerId: string; targetId: string }>;
  let upstreamSockets: WebSocket[];
  let ownedBy: Map<string, string>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-relay-'));
    token = loadRelayTokenSync(dir);
    upstreamSeen = [];
    childCreated = [];
    inherited = [];
    commandTargets = [];
    upstreamSockets = [];
    ownedBy = new Map();
    userControl = false;
    headless = false;

    upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => upstreamWss.once('listening', r));
    upstreamUrl = `ws://127.0.0.1:${(upstreamWss.address() as AddressInfo).port}/devtools/browser/up`;
    upstreamWss.on('connection', (ws) => {
      upstreamSockets.push(ws);
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        upstreamSeen.push({ method: m.method, params: m.params });
        if (m.method === 'Target.createTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { targetId: 'CHILD_T1' } }));
        } else if (m.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { sessionId: 'SESS_1' } }));
        } else if (m.method === 'Target.getTargets') {
          ws.send(JSON.stringify({
            id: m.id,
            result: {
              targetInfos: [
                { targetId: 'MAIN_T1', type: 'page', url: 'https://main.test' },
                { targetId: 'KEEPALIVE', type: 'page', url: 'about:blank' },
              ],
            },
          }));
        } else {
          ws.send(JSON.stringify({ id: m.id, result: { ok: true } }));
        }
      });
    });

    relay = createRelay({
      token,
      fromLocal: () => true,
      getProfile: (id) => (id === 'default' ? {
        wsUrl: upstreamUrl,
        headless,
        keepaliveTargetId: 'KEEPALIVE',
        userControl,
        canSeeTarget: (callerId, targetId) => (ownedBy.get(targetId) ?? 'main') === callerId,
        onChildTargetCreated: (callerId, targetId, url) => {
          ownedBy.set(targetId, callerId);
          childCreated.push({ callerId, targetId, url });
        },
        onTargetInherited: (targetId, openerId, url) => {
          const owner = ownedBy.get(openerId);
          if (owner) ownedBy.set(targetId, owner);
          inherited.push({ targetId, openerId, url });
        },
        onCommandTarget: (callerId, targetId) => {
          commandTargets.push({ callerId, targetId });
        },
      } : null),
    });

    httpSrv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    httpSrv.on('upgrade', (req, socket, head) => {
      if (!relay.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r));
    port = (httpSrv.address() as AddressInfo).port;
  });

  afterEach(async () => {
    relay.close();
    await new Promise<void>((r) => httpSrv.close(() => r()));
    await new Promise<void>((r) => upstreamWss.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function sendRpc(ws: WebSocket, id: number, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const m = JSON.parse(String(d)) as Record<string, unknown>;
        if (m.id === id) {
          ws.off('message', onMsg);
          resolve(m);
        }
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  it('校验令牌：错误令牌或未知身份被拒', async () => {
    const bad = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${'0'.repeat(64)}/default/main`);
    await expect(new Promise((_, rej) => bad.on('error', rej))).rejects.toBeTruthy();

    const missing = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/unknown/main`);
    await expect(new Promise((_, rej) => missing.on('error', rej))).rejects.toBeTruthy();
  });

  it('按压力度补 0.5、短路有界面视口/UA 覆盖、拦 Browser.close 与保活目标、用户操作拦 Input.* 但放行 mouseReleased', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/main`);
    await new Promise<void>((r) => ws.once('open', r));

    // 1. mousePressed 补 force=0.5
    await sendRpc(ws, 1, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20, button: 'left' });
    expect(upstreamSeen.at(-1)?.params?.force).toBe(0.5);

    // 2. 有界面模式下短路视口与 UA 覆盖
    const before = upstreamSeen.length;
    const r2 = await sendRpc(ws, 2, 'Emulation.setDeviceMetricsOverride', { width: 800, height: 600 });
    expect(r2.result).toEqual({});
    expect(upstreamSeen.length).toBe(before);

    // 3. 拦截 Browser.close 和保活目标
    const r3 = await sendRpc(ws, 3, 'Browser.close');
    expect(r3.error).toBeTruthy();
    const r4 = await sendRpc(ws, 4, 'Target.closeTarget', { targetId: 'KEEPALIVE' });
    expect(r4.error).toBeTruthy();

    // 4. Target.getTargets 隐藏保活目标
    const r5 = await sendRpc(ws, 5, 'Target.getTargets');
    expect((r5.result as { targetInfos: Array<{ targetId: string }> }).targetInfos.map((t) => t.targetId)).toEqual(['MAIN_T1']);

    // 5. 用户操作期间拦截 Input.*，但放行 mouseReleased
    userControl = true;
    const r6 = await sendRpc(ws, 6, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 5 });
    expect(r6.error).toBeTruthy();
    const r7 = await sendRpc(ws, 7, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: 5, y: 5 });
    expect(r7.result).toEqual({ ok: true });

    ws.close();
  });

  it('子代理 Target.createTarget 强制 newWindow:true, background:true 并通知 onChildTargetCreated', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/sub-a`);
    await new Promise<void>((r) => ws.once('open', r));

    const r = await sendRpc(ws, 1, 'Target.createTarget', { url: 'https://example.com' });
    expect((r.result as { targetId: string }).targetId).toBe('CHILD_T1');
    expect(upstreamSeen.at(-1)?.params).toMatchObject({ newWindow: true, background: true });
    expect(childCreated).toEqual([{ callerId: 'sub-a', targetId: 'CHILD_T1', url: 'https://example.com' }]);
    ws.close();
  });

  it('上游收到 Target.targetCreated 带 openerId 时同步继承归属，打开者立即可见、其他调用方不可见；带 targetId 的命令触发 onCommandTarget', async () => {
    const wsA = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/sub-a`);
    const wsB = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/sub-b`);
    await Promise.all([
      new Promise<void>((r) => wsA.once('open', r)),
      new Promise<void>((r) => wsB.once('open', r)),
    ]);

    // sub-a 创建 CHILD_T1 并附着
    await sendRpc(wsA, 1, 'Target.createTarget', { url: 'https://a.test' });
    await sendRpc(wsA, 2, 'Target.attachToTarget', { targetId: 'CHILD_T1', flatten: true });
    // 带 sessionId 的命令也能识别出 targetId 并通知 onCommandTarget
    await new Promise<void>((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const m = JSON.parse(String(d)) as Record<string, unknown>;
        if (m.id === 3) {
          wsA.off('message', onMsg);
          resolve();
        }
      };
      wsA.on('message', onMsg);
      wsA.send(JSON.stringify({ id: 3, sessionId: 'SESS_1', method: 'Runtime.evaluate', params: { expression: '1+1' } }));
    });
    expect(commandTargets).toContainEqual({ callerId: 'sub-a', targetId: 'CHILD_T1' });

    // 监听下游事件：上游推送 Target.targetCreated（openerId = CHILD_T1）
    const seenByA: Array<Record<string, unknown>> = [];
    const seenByB: Array<Record<string, unknown>> = [];
    wsA.on('message', (d) => seenByA.push(JSON.parse(String(d)) as Record<string, unknown>));
    wsB.on('message', (d) => seenByB.push(JSON.parse(String(d)) as Record<string, unknown>));

    const popupEvent = JSON.stringify({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'POP_T1', type: 'page', url: 'https://pop.test', openerId: 'CHILD_T1' } },
    });
    for (const up of upstreamSockets) up.send(popupEvent);

    await new Promise((r) => setTimeout(r, 40));
    expect(inherited.some((x) => x.targetId === 'POP_T1' && x.openerId === 'CHILD_T1')).toBe(true);
    expect(seenByA.some((m) => m.method === 'Target.targetCreated')).toBe(true);
    expect(seenByB.some((m) => m.method === 'Target.targetCreated')).toBe(false);

    wsA.close();
    wsB.close();
  });
});
