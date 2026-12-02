// tailnet 内其它设备经 cosyee 服务端访问本机 kiro.rs：/kiro/v1/* 与 /kiro/cc/v1/* 原样转发到 http://127.0.0.1:<端口>/v1/*、/cc/v1/*。
// 只在 Tailscale 模式下开（连接本身已被 connectionAllowed 限制为本机和 tailnet）；鉴权交给 kiro.rs 的客户端 Key。
// 管理接口（/api/admin、/admin）不转发。请求体、响应体都是流式透传（SSE 不缓冲）。
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';

export const KIRO_TAILNET_PREFIX = '/kiro';

/** /kiro/v1/... → /v1/...，/kiro/cc/v1/... → /cc/v1/...；其它路径返回 null */
export function kiroUpstreamPath(pathname: string): string | null {
  if (!pathname.startsWith(KIRO_TAILNET_PREFIX + '/')) return null;
  const rest = pathname.slice(KIRO_TAILNET_PREFIX.length);
  if (rest.includes('..') || rest.includes('//')) return null;
  return /^\/(cc\/)?v1(\/|$)/.test(rest) ? rest : null;
}

/** 不往上游带的请求头：逐跳头、本服务自己的凭据、tailscale serve 加的身份头、转发链 */
const DROP_REQ = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'upgrade',
  'cookie', 'x-cosyee-token', 'x-cosyee-agent-token', 'forwarded', 'x-real-ip',
]);
const DROP_RES = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade', 'transfer-encoding']);

export function forwardHeaders(h: IncomingHttpHeaders, port: number): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || DROP_REQ.has(k) || k.startsWith('tailscale-') || k.startsWith('x-forwarded-')) continue;
    out[k] = v;
  }
  out.host = `127.0.0.1:${port}`;
  return out;
}

function sendError(res: ServerResponse, status: number, message: string): void {
  // 同时符合 OpenAI（error.message）与 Anthropic（type: error）客户端的解析习惯
  const body = JSON.stringify({ type: 'error', error: { type: status === 503 ? 'overloaded_error' : 'api_error', message } });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/** 转发一个请求到本机 kiro.rs；port 为 null（服务没在跑）时回 503 */
export function forwardToKiro(req: IncomingMessage, res: ServerResponse, port: number | null, upstreamPath: string): Promise<void> {
  if (!port) {
    sendError(res, 503, 'kiro.rs 服务未运行');
    return Promise.resolve();
  }
  // 长时间的流式响应不受默认超时影响
  req.setTimeout(0);
  res.setTimeout(0);
  return new Promise((resolve) => {
    const up = http.request(
      { host: '127.0.0.1', port, method: req.method, path: upstreamPath, headers: forwardHeaders(req.headers, port) },
      (ur) => {
        const headers: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !DROP_RES.has(k)) headers[k] = v;
        res.writeHead(ur.statusCode ?? 502, headers);
        // SSE 逐块写出
        res.flushHeaders();
        ur.pipe(res);
        ur.on('end', () => resolve());
        ur.on('error', () => { res.destroy(); resolve(); });
      },
    );
    up.on('error', () => {
      if (!res.headersSent) sendError(res, 502, '连接 kiro.rs 服务失败');
      else res.destroy();
      resolve();
    });
    // 调用方断开：停掉上游请求（kiro.rs 那边随之结束生成）
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
      resolve();
    });
    req.pipe(up);
  });
}
