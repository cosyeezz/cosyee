import crypto from 'node:crypto';
import type { DriverProcess } from '../engine/contract.js';

export const DSH_CALLBACK_PORT = 1455;
export interface DshVmLogin {
  start(id: string, signal: AbortSignal): Promise<DriverProcess>;
}

// node -e 在登录沙箱内执行；参数只含固定源码。私有管道传入本次请求，最终帧收到确认后才退出，
// 避免 vm.exit 先于 stdout 到达。禁止把异常、平台响应或凭据写入 stderr。
export const DSH_LOGIN_SCRIPT = String.raw`
const http = require('node:http'), os = require('node:os');
let server, request, authorizeId, taken = false, ended = false;
const send = data => process.stdout.write(JSON.stringify(data) + '\n');
async function json(url, init) {
  const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(request.timeout) });
  if (!res.ok) { await res.body?.cancel(); throw Error(); }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > 65536) throw Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
async function call(path, body, token) {
  const headers = { ...request.headers };
  if (token) headers['x-dsh-auth-token'] = token;
  if (body) headers['content-type'] = 'application/json';
  const raw = await json(request.platform + '/auth-api/v0/' + path,
    { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) });
  if (raw.code !== 0 || !raw.data || (raw.data.biz_code ?? 0) !== 0) throw Error();
  return raw.data.biz_data;
}
async function fail() {
  if (ended) return;
  ended = true;
  server?.close();
  if (authorizeId) await call('dsh/auth_cancel', { authorize_id: authorizeId, code_verifier: request.verifier }).catch(() => {});
  process.exit(1);
}
process.on('SIGTERM', fail);
process.stdin.on('error', fail);
process.stdout.on('error', fail);
async function begin() {
  if (request.method === 'apiKey') {
    const balance = request.custom ? null : await json(request.api + '/user/balance',
      { method: 'GET', headers: { authorization: 'Bearer ' + request.key, accept: 'application/json' } });
    send({ balance }); return;
  }
  const redirect_uri = 'http://127.0.0.1:${DSH_CALLBACK_PORT}/oauth/callback';
  server = http.createServer((req, res) => {
    const deny = () => res.writeHead(400, { 'cache-control': 'no-store' }).end();
    let url;
    try { url = new URL(req.url, redirect_uri); } catch { return deny(); }
    const q = url.searchParams, code = q.get('code');
    if (req.method !== 'GET' || url.pathname !== '/oauth/callback' || !authorizeId || taken || ended ||
        !code || q.getAll('code').length !== 1 || q.getAll('state').length !== 1 || q.get('state') !== request.state) return deny();
    taken = true;
    (async () => {
      const result = await call('dsh/auth_exchange', { code, redirect_uri, code_verifier: request.verifier,
        device_id: request.deviceId, device_model: os.platform() + '-' + os.arch(), os_version: os.platform() + ' ' + os.release() });
      const token = result?.token;
      if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw Error();
      authorizeId = null;
      const profile = await call('users/current', undefined, token).catch(() => null);
      if (ended) return;
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('授权完成，请返回应用。');
      server.close();
      if (typeof profile?.id !== 'string' || !/^[\w-]{1,128}$/.test(profile.id) || profile.id.includes(token)) throw Error();
      send({ profile: { id: profile.id } });
    })().catch(fail);
  });
  server.on('error', fail);
  await new Promise(resolve => server.listen({ host: '127.0.0.1', port: ${DSH_CALLBACK_PORT} }, resolve));
  const init = await call('dsh/auth_init', { code_challenge: request.challenge, code_challenge_method: 'S256',
    state: request.state, redirect_uri, locale: 'zh_CN', login_source: 'web' });
  authorizeId = init.authorize_id;
  if (typeof authorizeId !== 'string' || !authorizeId || !init.authorize_url) throw Error();
  send({ url: init.authorize_url });
}
let data = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  data += chunk;
  if (!data.endsWith('\n')) return;
  if (request) {
    ended = true;
    return process.exit(data === 'ok\n' ? 0 : 1);
  }
  try { request = JSON.parse(data); data = ''; begin().catch(fail); } catch { fail(); }
});`;

export async function guestLogin(vm: DshVmLogin, id: string, signal: AbortSignal,
  input: { timeout: number } & ({ method: 'apiKey'; api: string; custom: boolean; key?: string }
    | { method: 'account'; platform: string; headers: Record<string, string> }), waiting?: (url: unknown) => void) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const deviceId = crypto.randomUUID();
  const pkce = input.method === 'account' ? { verifier, deviceId, state: crypto.randomBytes(24).toString('base64url'),
    challenge: crypto.createHash('sha256').update(verifier).digest('base64url') } : {};
  signal.throwIfAborted();
  const proc = await vm.start(id, signal);
  const { stdin, stdout, stderr } = proc.child;
  let result: { balance?: unknown; profile?: { id: string } } | undefined;
  let buffer = '', shown = false, failed = false;
  const stop = () => {
    if (failed) return;
    failed = true;
    void proc.stop().catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    stdin?.on('error', stop);
    stderr?.on('error', stop).resume();
    stdout?.on('error', stop).setEncoding('utf8').on('data', (chunk: string) => {
      if (failed || signal.aborted) return;
      buffer += chunk;
      if (result || buffer.length > 160 * 1024) return stop();
      if (!buffer.endsWith('\n')) return;
      try {
        const msg = JSON.parse(buffer);
        buffer = '';
        if (input.method === 'account' && !shown) {
          shown = true;
          waiting!(msg.url);
          return;
        }
        if (input.method === 'account' ? typeof msg.profile?.id !== 'string' : !('balance' in msg)) return stop();
        result = input.method === 'account' ? { profile: { id: msg.profile.id } } : { balance: msg.balance };
        stdin!.write('ok\n');
      } catch { stop(); }
    });
    if (!stdin || !stdout || signal.aborted) stop();
    else stdin.write(JSON.stringify({ ...input, ...pkce }) + '\n');
    const exit = await proc.exited;
    if (failed || exit.code !== 0 || !result) throw new Error();
    return { ...result, deviceId };
  } catch {
    stop();
    await proc.exited.catch(() => {});
    throw new Error(input.method === 'account' ? '虚拟机网页登录失败' : '虚拟机验证 API Key 失败，请检查密钥和网络');
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
