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
  let childCreated: Array<{ callerId: string; targetId: string }>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-relay-'));
    token = loadRelayTokenSync(dir);
    upstreamSeen = [];
    childCreated = [];
    userControl = false;
    headless = false;

    upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => upstreamWss.once('listening', r));
    upstreamUrl = `ws://127.0.0.1:${(upstreamWss.address() as AddressInfo).port}/devtools/browser/up`;
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        upstreamSeen.push({ method: m.method, params: m.params });
        if (m.method === 'Target.createTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { targetId: 'CHILD_T1' } }));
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
        onChildTargetCreated: (callerId, targetId) => childCreated.push({ callerId, targetId }),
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
    expect(childCreated).toEqual([{ callerId: 'sub-a', targetId: 'CHILD_T1' }]);
    ws.close();
  });
});
