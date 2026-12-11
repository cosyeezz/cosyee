import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { CdpConn } from './cdpConn.js';

describe('CdpConn', () => {
  let wss: WebSocketServer | null = null;
  let conn: CdpConn | null = null;

  afterEach(async () => {
    conn?.close();
    conn = null;
    if (wss) {
      await new Promise<void>((r) => wss!.close(() => r()));
      wss = null;
    }
  });

  async function startServer(onMsg: (msg: { id?: number; method?: string; sessionId?: string; params?: Record<string, unknown> }, send: (x: unknown) => void) => void) {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data));
        onMsg(msg, (x) => ws.send(JSON.stringify(x)));
      });
    });
    return `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/devtools/browser/test`;
  }

  it('send 请求响应、支持 sessionId、转发事件与关闭回调', async () => {
    const received: Array<{ method?: string; sessionId?: string }> = [];
    const url = await startServer((msg, send) => {
      received.push({ method: msg.method, sessionId: msg.sessionId });
      if (msg.method === 'Browser.getVersion') {
        send({ id: msg.id, result: { product: 'Chrome/140' } });
        send({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T1', type: 'page' } } });
      } else if (msg.method === 'Page.navigate') {
        send({ id: msg.id, result: { frameId: 'F1' } });
      } else if (msg.method === 'Fail.cmd') {
        send({ id: msg.id, error: { code: -32000, message: 'boom' } });
      }
    });

    conn = await CdpConn.connect(url);
    expect(conn.isOpen()).toBe(true);

    const events: unknown[] = [];
    const unsub = conn.on('Target.targetCreated', (p) => events.push(p));

    const v = await conn.send<{ product: string }>('Browser.getVersion');
    expect(v.product).toBe('Chrome/140');
    expect(events).toHaveLength(1);
    unsub();

    const nav = await conn.send<{ frameId: string }>('Page.navigate', { url: 'https://example.com' }, 'SID-1');
    expect(nav.frameId).toBe('F1');
    expect(received.at(-1)).toEqual({ method: 'Page.navigate', sessionId: 'SID-1' });

    await expect(conn.send('Fail.cmd')).rejects.toThrow('boom');

    let closed = false;
    conn.onClose(() => { closed = true; });
    conn.close();
    expect(closed).toBe(true);
    expect(conn.isOpen()).toBe(false);
  });

  it('连接断开时挂起的请求立即 reject', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    wss.on('connection', (ws) => {
      ws.on('message', () => ws.close());
    });
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/devtools/browser/drop`;
    conn = await CdpConn.connect(url);
    await expect(conn.send('Slow.cmd')).rejects.toThrow(/CDP 连接已关闭/);
  });
});
