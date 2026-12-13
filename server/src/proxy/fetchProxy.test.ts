import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { handleProxyFetch } from './fetchProxy.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('listen');
  return 'http://127.0.0.1:' + addr.port;
}

const asset = 'https://release-assets.githubusercontent.com/file?a=1&b=2';
const upstream = createServer((req, res) => {
  if (req.url === '/slow') {
    res.write('chunk');
    res.on('close', () => upstream.emit('aborted-download'));
    return;
  }
  if (req.url === '/bad') res.writeHead(302, { location: 'https://github.com.invalid/' });
  else if (req.url === '/loop') res.writeHead(301, { location: '/loop' });
  else if (req.url === '/fail') return req.socket.destroy();
  else if (req.url === '/manifest') return res.end(JSON.stringify({ platforms: { windows: { url: asset, signature: 'signed' } } }));
  else if (req.headers.range === 'bytes=2-') {
    res.writeHead(206, { 'content-range': 'bytes 2-4/5', 'content-length': 3, etag: '"a"' });
    return res.end('345');
  }
  res.end('ok');
});
let base: string;
let fake: string;
const proxy = createServer((req, res) => {
  void handleProxyFetch(req, res, new URL(req.url!, base), (input, init) =>
    fetch(fake + new URL(String(input)).pathname, init));
});
beforeAll(async () => {
  fake = await listen(upstream);
  base = await listen(proxy);
});
afterAll(() => {
  proxy.close();
  upstream.close();
});
function get(url: string, opts = '', headers = {}) {
  return fetch(base + '/api/proxy/fetch?url=' + encodeURIComponent(url) + opts, { headers });
}
it.each(['http://github.com/', 'https://github.com.invalid/', 'https://github.com@evil.com/', 'https://github.com:8443/', 'https://github.com:443/', 'https://github.com:443/bad'])('拒绝 %s', async url => {
  expect((await get(url)).status).toBe(403);
});
it('允许 GitHub，透传 Range 和响应头', async () => {
  const r = await get(asset, '', { range: 'bytes=2-' });
  expect(r.status).toBe(206);
  expect(r.headers.get('content-range')).toBe('bytes 2-4/5');
  expect(r.headers.get('etag')).toBe('"a"');
  expect(await r.text()).toBe('345');
});
it('改写下载地址并保留签名', async () => {
  const r = await get('https://github.com/manifest', '&rewrite=manifest');
  expect(await r.json()).toEqual({ platforms: { windows: {
    url: base + '/api/proxy/fetch?url=' + encodeURIComponent(asset), signature: 'signed',
  } } });
});
it.each(['loop', 'fail'])('上游异常 %s', async path => {
  const r = await get('https://github.com/' + path);
  expect(r.status).toBe(502);
  expect(await r.json()).toHaveProperty('error');
});

it('客户端断开后终止上游流', async () => {
  const closed = once(upstream, 'aborted-download');
  const r = await get('https://github.com/slow');
  await r.body!.cancel();
  await closed;
});
