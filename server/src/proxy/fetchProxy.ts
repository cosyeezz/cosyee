import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

const hosts = new Set([
  'github.com', 'api.github.com', 'objects.githubusercontent.com',
  'raw.githubusercontent.com', 'codeload.github.com', 'release-assets.githubusercontent.com',
]);

function allowed(target: URL, raw = target.href): boolean {
  // WHATWG URL 会把 https://host:443 的默认端口归一成空串，这里再看原始串里是否写了端口。
  const implicit = !target.port && !/:[0-9]+(?:[/?#]|$)/.test(raw.slice(raw.indexOf('//') + 2));
  return target.protocol === 'https:' && implicit && !target.username && !target.password && hosts.has(target.hostname);
}

async function rewriteManifest(response: Response, origin: string): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body!) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error('更新清单过大');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.stringify(JSON.parse(Buffer.concat(chunks).toString(), (key, value) => {
    if (key !== 'url' || typeof value !== 'string') return value;
    if (!allowed(new URL(value))) throw new Error('更新地址不允许');
    return origin + '/api/proxy/fetch?url=' + encodeURIComponent(value);
  }));
}

export async function handleProxyFetch(
  req: IncomingMessage, res: ServerResponse, url: URL, request: typeof fetch = fetch,
): Promise<void> {
  function fail(status: number, error: string) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error }));
  }
  const rewrite = url.searchParams.get('rewrite') === 'manifest';
  const headers: Record<string, string> = { 'accept-encoding': 'identity' };
  if (!rewrite && req.headers.range) headers.range = req.headers.range;
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const raw = url.searchParams.get('url') ?? '';
    if (!URL.canParse(raw)) return fail(400, '下载地址无效');
    let target = new URL(raw);
    for (let hops = 0; ; hops++) {
      if (!allowed(target, hops ? target.href : raw)) return fail(403, '下载地址不允许');
      const upstream = await request(target, { headers, redirect: 'manual', signal: controller.signal });
      if ([301, 302, 303, 307, 308].includes(upstream.status)) {
        await upstream.body?.cancel();
        const location = upstream.headers.get('location');
        if (!location || hops >= 5) return fail(502, '上游重定向异常');
        target = new URL(location, target);
        continue;
      }
      // GitHub 可托管用户提供的 HTML 等内容，禁止在服务端同源执行。
      const out: Record<string, string> = {
        'content-security-policy': "sandbox; default-src 'none'",
        'x-content-type-options': 'nosniff',
        'content-disposition': 'attachment',
        'cache-control': 'private, no-store',
      };
      if (rewrite && upstream.ok && upstream.body) {
        const scheme = 'encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http';
        const origin = new URL(scheme + '://' + req.headers.host).origin;
        const body = await rewriteManifest(upstream, origin);
        res.writeHead(upstream.status, { ...out, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      for (const key of ['content-type', 'content-length', 'etag', 'last-modified', 'content-range', 'accept-ranges']) {
        const value = upstream.headers.get(key);
        if (value !== null) out[key] = value;
      }
      if (upstream.headers.has('content-encoding')) delete out['content-length'];
      res.writeHead(upstream.status, out);
      if (upstream.body) await pipeline(upstream.body, res);
      else res.end();
      return;
    }
  } catch {
    controller.abort();
    if (res.headersSent || res.destroyed) res.destroy();
    else fail(502, '上游下载失败');
  }
}
