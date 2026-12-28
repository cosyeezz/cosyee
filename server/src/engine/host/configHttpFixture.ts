import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHandler, type HttpDeps } from '../../http.js';

/** 内存 HTTP 请求，经过生产鉴权、路由、解析和回执，不监听端口。 */
export async function patchConfig(manager: HttpDeps['manager'], id: string, config: object, query = '') {
  const handler = createHandler({ manager, port: () => 8123 } as HttpDeps);
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(config))]), {
    headers: { host: '127.0.0.1:8123', 'content-type': 'application/json' }, method: 'PATCH',
    url: `/api/sessions/${encodeURIComponent(id)}/config${query}`, socket: { remoteAddress: '127.0.0.1' },
  });
  let status = 0;
  let body: Record<string, any> = {};
  const res = { writeHead(code: number) { status = code; }, end(value: string) { body = JSON.parse(value); } };
  await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  return { status, body };
}
