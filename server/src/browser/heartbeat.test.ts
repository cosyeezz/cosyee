import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startServer } from '../server.js';

it('B09 清理不回 pong 的浏览器连接，保留静态在线连接', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-heartbeat-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  try {
    const server = await startServer({
      port: 0, webDist: null, stateFile: path.join(tmp, 'state.json'), heartbeatMs: 100,
    });
    const host = '127.0.0.1:' + server.port;
    const route = '/api/browser/stream?view=state';
    const live = new WebSocket('ws://' + host + route);
    const raw = net.connect(server.port, '127.0.0.1');
    try {
      let response = '';
      raw.on('data', (chunk) => { response += chunk.toString('latin1'); });
      raw.write([
        'GET ' + route + ' HTTP/1.1', 'Host: ' + host, 'Upgrade: websocket', 'Connection: Upgrade',
        'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
      ].join('\r\n'));
      await once(live, 'open');
      await vi.waitFor(() => expect(response).toContain('101 Switching Protocols'));
      await vi.waitFor(() => expect(raw.destroyed).toBe(true), { timeout: 1500 });
      expect(live.readyState).toBe(WebSocket.OPEN);
    } finally {
      raw.destroy();
      live.terminate();
      await server.stop();
    }
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 15000);
