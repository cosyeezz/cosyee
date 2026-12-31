import { createHash } from 'node:crypto';
import { codexDefaultAccountHome } from '../paths.js';
import { normalizeApiKey, normalizeBaseUrl } from './api-config.js';
import { computeCodexIdentityHash, readAuthJsonMeta } from './codex-status.js';
import type { GuestAuthorization, GuestEngine, GuestMethod } from './guestEngines.js';

const home = '/home/self/.codex';
// Only the digest leaves the guest. Match readAuthJsonMeta/computeCodexIdentityHash.
const probe = String.raw`
try {
  const fs = require('node:fs'), crypto = require('node:crypto');
  const file = '/home/self/.codex/auth.json', stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error();
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const str = value => typeof value === 'string' && value.trim().toLowerCase() || '';
  const payload = token => {
    try { const parts = token.split('.'); if (parts.length === 3) return JSON.parse(Buffer.from(parts[1], 'base64url')) || {}; } catch {}
    return {};
  };
  if (str(data.OPENAI_API_KEY)) process.stdout.write(JSON.stringify({ loggedIn: true, authMode: 'apiKey' }));
  else {
    const t = data.tokens;
    if (!str(t.access_token)) throw Error();
    const a = payload(t.id_token), b = payload(t.access_token), claim = 'https://api.openai.com/auth';
    const account = str((a[claim] || b[claim])?.chatgpt_account_id) || str(t.account_id);
    const raw = str(a.email) || str(b.email);
    const email = raw.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(raw) ? raw : '';
    if (!email && !account) throw Error();
    const key = email ? (email + (account ? ':' + account : '')).replace(/[.,;:!?]+$/, '') : 'chatgpt:' + account;
    const identityHash = crypto.createHash('sha256').update(key).digest('hex');
    process.stdout.write(JSON.stringify({ loggedIn: true, authMode: 'chatgpt', identityHash }));
  }
} catch { process.exitCode = 1; }`;

async function device({ proc, signal, show }: GuestAuthorization) {
  const { findCodexDeviceAuth } = await import('./codex.js');
  let text = '', shown = false;
  const read = (chunk: Buffer) => {
    if (shown || signal.aborted || text.length >= 16384) return;
    text += chunk.toString().slice(0, 16384 - text.length);
    const { url, userCode } = findCodexDeviceAuth(text);
    if (url && userCode) {
      shown = true;
      show(url, { authCode: 'none', method: 'deviceAuth', userCode });
    }
  };
  proc.child.stdout?.on('data', read);
  proc.child.stderr?.on('data', read);
  if ((await proc.exited).code !== 0 || !shown) throw new Error();
}

const put: GuestMethod = {
  login: 'put',
  async write(tx, input, old) {
    const key = normalizeApiKey(input.apiKey);
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    if (baseUrl === null || baseUrl && (new URL(baseUrl).username || new URL(baseUrl).password)) throw new Error('接口地址无效');
    const endpoint = createHash('sha256').update(baseUrl).digest('hex');
    if (!key) {
      if (input.apiKey?.trim() || !old?.guest || !old.api) throw new Error('请填写有效的 API Key');
      if (input.baseUrl !== undefined && endpoint !== old.identityHash) throw new Error('修改接口地址时请重新填写 API Key');
      return { ...old.api, endpointHash: old.identityHash };
    }
    for (const [name, value] of [['auth.json', { OPENAI_API_KEY: key }], ['cosyee-api.json', { baseUrl }]] as const) {
      if (name === 'cosyee-api.json' && old?.guest && input.baseUrl === undefined) continue;
      const body = Buffer.from(JSON.stringify(value));
      try { await tx.put(name, body); } finally { body.fill(0); }
    }
    const reuse = old?.guest && input.baseUrl === undefined;
    return { kind: 'api', authType: 'apiKey', origin: reuse ? old.api?.origin : baseUrl, endpointHash: reuse ? old.identityHash : endpoint };
  },
};
export const codexGuest: GuestEngine = {
  engine: 'codex', home, sessions: ['sessions', 'archived_sessions'], probe,
  site: (guestAccount, api) => ({ home, guestAccount, mounts: [], env: { CODEX_HOME: home, ...(api && { COSYEE_GUEST_API: '1' }) },
    unset: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'] }),
  hostIdentity(row) {
    const dir = row.id === 'default' ? codexDefaultAccountHome() : row.dir;
    const meta = dir && readAuthJsonMeta(dir);
    return meta ? computeCodexIdentityHash(meta) : null;
  },
  method(input) {
    if (input.method === 'apiKey') return put;
    if (input.method === 'deviceAuth') return { login: 'interactive', authorize: device };
    throw new Error('不支持该登录方式');
  },
};
