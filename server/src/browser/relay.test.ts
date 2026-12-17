import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  let inputHooks: string[];
  let upstreamSockets: WebSocket[];
  let ownedBy: Map<string, string>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-relay-'));
    token = loadRelayTokenSync(dir);
    upstreamSeen = [];
    childCreated = [];
    inherited = [];
    commandTargets = [];
    inputHooks = [];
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
        if (m.method.startsWith('Input.')) inputHooks.push('upstream');
        if (m.method === 'Runtime.evaluate' && m.params?.expression === 'hold') return;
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
        isPaused: (targetId) => userControl && targetId === 'MAIN_T1',
        canSeeTarget: (callerId, targetId) => (ownedBy.get(targetId) ?? 'main') === callerId,
        onChildTargetCreated: (callerId, targetId, url) => {
          ownedBy.set(targetId, callerId);
          childCreated.push({ callerId, targetId, url });
        },
        onTargetSeen: (targetId, openerId, url) => {
          if (openerId) {
            const owner = ownedBy.get(openerId);
            if (owner) ownedBy.set(targetId, owner);
            inherited.push({ targetId, openerId, url });
          }
        },
        onCommandTarget: (callerId, targetId) => {
          commandTargets.push({ callerId, targetId });
        },
        beforeAiInput: async (callerId, targetId, method) => {
          inputHooks.push(`before:${callerId}:${targetId}:${method}`);
        },
        afterAiInput: (callerId, targetId, method) => {
          inputHooks.push(`after:${callerId}:${targetId}:${method}`);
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

  function sendRpc(ws: WebSocket, id: number, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const m = JSON.parse(String(d)) as Record<string, unknown>;
        if (m.id === id) {
          ws.off('message', onMsg);
          resolve(m);
        }
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify({ id, method, params, sessionId }));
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
    await sendRpc(ws, 10, 'Target.attachToTarget', { targetId: 'MAIN_T1', flatten: true });
    userControl = true;
    const r6 = await sendRpc(ws, 6, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 5 }, 'SESS_1');
    expect(r6.error).toBeTruthy();
    const r7 = await sendRpc(ws, 7, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: 5, y: 5 }, 'SESS_1');
    expect(r7.result).toEqual({ ok: true });
    for (const [i, method] of ['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'Target.closeTarget'].entries()) {
      expect((await sendRpc(ws, 20 + i, method, { targetId: 'MAIN_T1' }, 'SESS_1')).error).toBeTruthy();
      expect((await sendRpc(ws, 30 + i, method, { targetId: 'OTHER' })).result).toEqual({ ok: true });
    }

    ws.close();
  });

  it('AI 向页签发输入指令前等待放行遮罩，回包后通知恢复；非输入指令不触发', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/main`);
    await new Promise<void>((r) => ws.once('open', r));
    await sendRpc(ws, 1, 'Target.attachToTarget', { targetId: 'MAIN_T1', flatten: true });
    inputHooks = [];
    await sendRpc(ws, 2, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 2 }, 'SESS_1');
    expect(inputHooks).toEqual([
      'before:main:MAIN_T1:Input.dispatchMouseEvent',
      'upstream',
      'after:main:MAIN_T1:Input.dispatchMouseEvent',
    ]);
    inputHooks = [];
    await sendRpc(ws, 3, 'Runtime.evaluate', { expression: '1' }, 'SESS_1');
    expect(inputHooks).toEqual([]);
    ws.close();
  });

  it('封锁等待该页签的 Chrome 回包，超时先明确拒绝再 detach，并丢弃迟到回包', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/main`);
    const to = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/sub-b`);
    await Promise.all([ws, to].map((socket) => new Promise<void>((r) => socket.once('open', r))));
    await sendRpc(ws, 1, 'Target.attachToTarget', { targetId: 'MAIN_T1', flatten: true });
    const messages: Array<Record<string, unknown>> = [];
    ws.on('message', (d) => messages.push(JSON.parse(String(d))));
    const first = sendRpc(ws, 2, 'Runtime.evaluate', { expression: 'hold' }, 'SESS_1');
    await vi.waitFor(() => expect(upstreamSeen.at(-1)?.method).toBe('Runtime.evaluate'));
    const seal = relay.sealTarget('default', 'MAIN_T1', 500);
    let drained = false;
    void seal.then(() => { drained = true; });
    expect((await sendRpc(ws, 3, 'Page.reload', {}, 'SESS_1')).error).toMatchObject({ message: 'Target is being transferred' });
    expect(drained).toBe(false);
    upstreamSockets[0]!.send(JSON.stringify({ id: 2, result: { ok: true } }));
    expect((await first).result).toEqual({ ok: true });
    (await seal)();

    const second = sendRpc(ws, 4, 'Runtime.evaluate', { expression: 'hold' }, 'SESS_1');
    void sendRpc(ws, 5, 'Runtime.evaluate', { expression: 'hold', targetId: 'OTHER' });
    await vi.waitFor(() => expect(upstreamSeen.filter((m) => m.method === 'Runtime.evaluate')).toHaveLength(3));
    const release = await relay.sealTarget('default', 'MAIN_T1', 25);
    expect((await second).error).toMatchObject({ message: 'Target was transferred' });
    ownedBy.set('MAIN_T1', 'sub-b');
    const created = new Promise<void>((r) => to.on('message', (d) => {
      if (JSON.parse(String(d)).method === 'Target.targetCreated') r();
    }));
    await relay.notifyTransfer('default', { targetId: 'MAIN_T1', type: 'page' }, 'main', 'sub-b');
    await created;
    upstreamSockets[0]!.send(JSON.stringify({ id: 4, result: { late: true } }));
    expect((await sendRpc(ws, 6, 'Target.getTargets')).result).toBeTruthy();
    expect(messages.filter((m) => m.id === 4)).toHaveLength(1);
    expect(messages.map((m) => m.method ?? m.id).slice(-4)).toEqual([4, 'Target.detachedFromTarget', 'Target.targetDestroyed', 6]);
    expect(upstreamSeen).toContainEqual({ method: 'Target.detachFromTarget', params: { sessionId: 'SESS_1' } });
    release();
    ws.close();
    to.close();
  });

  it('用户入口保留显式开窗参数，不登记任务归属', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/main`);
    await new Promise<void>((r) => ws.once('open', r));
    const params = { url: 'about:blank', newWindow: true, background: false, width: 900 };
    await sendRpc(ws, 1, 'Target.createTarget', params);
    expect(upstreamSeen.at(-1)?.params).toEqual(params);
    expect(childCreated).toEqual([]);
    ws.close();
  });

  it('代理强制使用后台标签，丢弃窗口参数并按回包认领', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/browser/cdp/${token}/default/sub-a`);
    await new Promise<void>((r) => ws.once('open', r));

    const r = await sendRpc(ws, 1, 'Target.createTarget', {
      url: 'https://example.com', browserContextId: 'ctx', newWindow: true, background: false,
      left: 10, top: 20, width: 800, height: 600, windowState: 'normal',
    });
    expect((r.result as { targetId: string }).targetId).toBe('CHILD_T1');
    expect(upstreamSeen.at(-1)?.params).toEqual({
      url: 'https://example.com', browserContextId: 'ctx', newWindow: false, background: true,
    });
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
