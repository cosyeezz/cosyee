// Pi 订阅登录（OAuth）的辅助脚本：用 `node --input-type=module -e <源码>` 跑，直接调用 Pi 自带的 pi-ai 提供方登录流程，
// 不打开本机浏览器、不走 Pi 的 TUI。和 Cosyee 之间用 JSON 行通信：
// stdout：{t:'prompt',id,kind,message,placeholder,options} / {t:'prompt_done',id} / {t:'url',url,instructions} /
//         {t:'device',userCode,url} / {t:'info',message,links} / {t:'progress',message} / {t:'done'} / {t:'error',message}
// stdin ：{t:'answer',id,value} / {t:'cancel'}；stdin 关闭视为取消
// 退出码：0 成功（凭据已原子写入 auth.json，0600）；2 取消；1 失败
// 环境变量：COSYEE_PI_LOGIN_MODULE（提供方模块绝对路径）、COSYEE_PI_LOGIN_EXPORT（工厂函数名）、
//           COSYEE_PI_LOGIN_PROVIDER（auth.json 里的键）、COSYEE_PI_LOGIN_AUTH（auth.json 路径）
// 令牌只写进 auth.json，不经 stdout。

export const PI_LOGIN_HELPER_SOURCE = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const env = process.env;
// 不在 fetch / 本地回调服务器刚关闭时直接 process.exit：Windows 上会触发 libuv 断言崩溃（0xC0000409）。
// 设退出码后让事件循环自然结束，3 秒兜底强退。
const finish = (code) => {
  process.exitCode = code;
  try { process.stdin.destroy(); } catch {}
  setTimeout(() => process.exit(code), 3000).unref();
};
const ac = new AbortController();
const pending = new Map();
let seq = 0;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m && m.t === 'cancel') { ac.abort(new Error('Login cancelled')); continue; }
    if (m && m.t === 'answer' && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      p.resolve(typeof m.value === 'string' ? m.value : '');
    }
  }
});
process.stdin.on('end', () => ac.abort(new Error('Login cancelled')));
const interaction = {
  signal: ac.signal,
  prompt(p) {
    const id = String(++seq);
    out({ t: 'prompt', id, kind: p.type, message: String(p.message ?? ''), placeholder: p.placeholder ?? null,
      options: p.type === 'select' ? (p.options ?? []).map((o) => ({ id: String(o.id), label: String(o.label ?? o.id), description: o.description ?? null })) : null });
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      const sigs = [ac.signal, p.signal].filter(Boolean);
      for (const s of sigs) {
        const onAbort = () => { if (pending.delete(id)) { out({ t: 'prompt_done', id }); reject(s.reason ?? new Error('aborted')); } };
        if (s.aborted) onAbort(); else s.addEventListener('abort', onAbort, { once: true });
      }
    });
  },
  notify(e) {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'auth_url') out({ t: 'url', url: String(e.url), instructions: e.instructions ?? null });
    else if (e.type === 'device_code') out({ t: 'device', userCode: String(e.userCode), url: String(e.verificationUri) });
    else if (e.type === 'info') out({ t: 'info', message: String(e.message ?? ''), links: (e.links ?? []).map((l) => String(l.url)) });
    else if (e.type === 'progress') out({ t: 'progress', message: String(e.message ?? '') });
  },
};
try {
  const mod = await import(pathToFileURL(env.COSYEE_PI_LOGIN_MODULE).href);
  const factory = mod[env.COSYEE_PI_LOGIN_EXPORT];
  if (typeof factory !== 'function') throw new Error('provider module not found');
  const provider = factory();
  const oauth = provider?.auth?.oauth;
  if (!oauth || typeof oauth.login !== 'function') throw new Error('provider does not support OAuth login');
  const deviceId = crypto.randomUUID();
  const cred = await oauth.login(interaction, { getDeviceId: () => deviceId, agentName: 'Cosyee' });
  if (!cred || typeof cred !== 'object') throw new Error('login returned no credential');
  const file = env.COSYEE_PI_LOGIN_AUTH;
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
  cur[env.COSYEE_PI_LOGIN_PROVIDER] = { ...cred, type: 'oauth' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  if (env.COSYEE_PI_GUEST_LOGIN === '1') fs.writeFileSync(path.join(path.dirname(file), 'pi-provider.json'), JSON.stringify(env.COSYEE_PI_LOGIN_PROVIDER), { mode: 0o600 });
  out({ t: 'done' });
  finish(0);
} catch (e) {
  out({ t: 'error', message: ac.signal.aborted ? 'cancelled' : env.COSYEE_PI_GUEST_LOGIN === '1' ? 'login failed' : String(e && e.message ? e.message : e).slice(0, 300) });
  finish(ac.signal.aborted ? 2 : 1);
}
`;

/** 客体只从只读的全局安装目录加载依赖，不搜索账号目录或本机安装。 */
export function piGuestLoginArgs(provider: string, oauth?: { file: string; exportName: string }): string[] {
  const source = oauth ? `
const root = '/cli/lib/node_modules/@earendil-works/';
const moduleFile = 'pi-ai/dist/providers/' + ${JSON.stringify(oauth.file)};
const nested = root + 'pi-coding-agent/node_modules/@earendil-works/' + moduleFile;
process.env.COSYEE_PI_LOGIN_MODULE = fs.existsSync(nested) ? nested : root + moduleFile;
process.env.COSYEE_PI_LOGIN_EXPORT = ${JSON.stringify(oauth.exportName)};
process.env.COSYEE_PI_LOGIN_PROVIDER = ${JSON.stringify(provider)};
process.env.COSYEE_PI_LOGIN_AUTH = path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json');
process.env.COSYEE_PI_GUEST_LOGIN = '1';
${PI_LOGIN_HELPER_SOURCE}` : `
import fs from 'node:fs';
import path from 'node:path';
try {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  const { provider, apiKey } = JSON.parse(data);
  if (!provider || typeof apiKey !== 'string' || !apiKey) throw new Error();
  const file = path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json');
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ [provider]: { type: 'api_key', key: apiKey } }, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
} catch { process.exitCode = 1; }
`;
  return ['--input-type=module', '-e', source];
}

type PiHelperMessage =
  | { t: 'prompt'; id: string; kind: string; message: string; placeholder: string | null; options: { id: string; label: string; description: string | null }[] | null }
  | { t: 'prompt_done'; id: string }
  | { t: 'url'; url: string; instructions: string | null }
  | { t: 'device'; userCode: string; url: string }
  | { t: 'info'; message: string; links: string[] }
  | { t: 'progress'; message: string }
  | { t: 'done' }
  | { t: 'error'; message: string };

/** 解析辅助脚本的一行输出；不认识的返回 null */
export function parseHelperLine(line: string): PiHelperMessage | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const s = (x: unknown): string => (typeof x === 'string' ? x : '');
  switch (o.t) {
    case 'prompt':
      return {
        t: 'prompt',
        id: s(o.id),
        kind: s(o.kind),
        message: s(o.message),
        placeholder: typeof o.placeholder === 'string' ? o.placeholder : null,
        options: Array.isArray(o.options)
          ? o.options.filter((x) => x && typeof x === 'object').map((x) => {
              const r = x as Record<string, unknown>;
              return { id: s(r.id), label: s(r.label) || s(r.id), description: typeof r.description === 'string' ? r.description : null };
            })
          : null,
      };
    case 'prompt_done':
      return { t: 'prompt_done', id: s(o.id) };
    case 'url':
      return s(o.url) ? { t: 'url', url: s(o.url), instructions: typeof o.instructions === 'string' ? o.instructions : null } : null;
    case 'device':
      return s(o.userCode) ? { t: 'device', userCode: s(o.userCode), url: s(o.url) } : null;
    case 'info':
      return { t: 'info', message: s(o.message), links: Array.isArray(o.links) ? o.links.filter((l): l is string => typeof l === 'string') : [] };
    case 'progress':
      return { t: 'progress', message: s(o.message) };
    case 'done':
      return { t: 'done' };
    case 'error':
      return { t: 'error', message: s(o.message) || 'login failed' };
    default:
      return null;
  }
}
