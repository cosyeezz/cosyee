import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isLoopbackAddr } from '../security.js';

// 每个宿主实例一份，重启失效；多个界面同时首次读取不会互相撤销凭据。
export function createLocalHubSession() {
  const secret = randomBytes(32).toString('base64url');
  return (req: IncomingMessage, res: ServerResponse, port: number): boolean => {
    const { headers, socket } = req;
    const host = headers.host;
    if (!isLoopbackAddr(socket.remoteAddress) || (socket.localAddress && !isLoopbackAddr(socket.localAddress)) ||
        (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) ||
        Object.keys(headers).some(key => /^(forwarded$|via$|x-forwarded|x-real-ip$|tailscale-|cf-connecting-ip$)/i.test(key))) return false;

    const site = headers['sec-fetch-site'];
    const origin = `http://${host}`;
    if (site !== undefined && site !== 'same-origin') return false;
    if (headers.origin !== undefined && headers.origin !== origin) return false;

    const name = `cosyee_hub_${port}`;
    const cookie = `${name}=${secret}`;
    const matches = headers.cookie?.split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
    const valid = matches?.length === 1 && matches[0] === cookie;
    if (req.method === 'GET' && req.url?.split('?', 1)[0] === '/api/hub') {
      if (site !== 'same-origin') return false;
      if (!valid) res.setHeader('Set-Cookie', `${cookie}; Path=/api/hub; HttpOnly; SameSite=Strict`);
      return true;
    }
    return valid && headers.origin === origin;
  };
}
