import { claudeIdentityHash } from '../account.js';
import { normalizeApiKey, normalizeBaseUrl } from './api-config.js';
import { findLoginUrl, stripAnsi } from './index.js';
import type { GuestEngine, GuestMethod } from './guestEngines.js';

// Runs as the sandbox user, not account_store's root process. Never emit file contents,
// remote error text, headers, or the login process environment.
const claudeProbe = String.raw`
const fs = require('node:fs'), crypto = require('node:crypto');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const read = name => JSON.parse(fs.readFileSync('/home/self/.claude/' + name, 'utf8'));
async function probe(op, kind) {
  const api = kind === 'api';
  const cfg = api ? read('cosyee-api.json') : read('.credentials.json').claudeAiOauth;
  const key = api ? cfg.apiKey : cfg.accessToken;
  if (typeof key !== 'string' || !key) throw Error();
  if (op === 'identity') {
    if (api) return { loggedIn: true };
    const a = read('.claude.json').oauthAccount;
    const uuid = a.accountUuid?.trim().toLowerCase();
    const email = (a.emailAddress ?? a.email)?.trim().toLowerCase();
    if (!uuid && !email) throw Error();
    return { loggedIn: true, identityHash: hash(uuid ? 'uuid:' + uuid : email) };
  }
  const base = api && cfg.baseUrl || 'https://api.anthropic.com';
  const headers = { 'anthropic-version':'2023-06-01', ...(api && cfg.authType !== 'authToken'
    ? { 'x-api-key': key } : { authorization: 'Bearer ' + key, 'anthropic-beta':'oauth-2025-04-20' }) };
  const quota = op === 'quota' && !api;
  const res = await fetch(base + (quota ? '/api/oauth/usage' : '/v1/models'),
    { headers, signal: AbortSignal.timeout(15000), redirect:'error' });
  if (!res.ok) throw Error();
  const body = await res.json();
  if (quota) {
    const out = {};
    for (const name of ['five_hour','seven_day','seven_day_opus','seven_day_sonnet']) {
      const w = body[name], reset = Date.parse(w?.resets_at);
      if (Number.isFinite(w?.utilization) && Number.isFinite(reset))
        out[name] = { utilization: w.utilization, resets_at: new Date(reset).toISOString() };
    }
    return out;
  }
  const models = body.data.map(m => m.id).filter(id => typeof id === 'string' && /^[\w.:/-]{1,160}$/.test(id) && !id.includes(key)).slice(0,500);
  return op === 'test' ? { ok: true } : { models };
}
probe(...process.argv.slice(1)).then(result => process.stdout.write(JSON.stringify(result)), () => process.exitCode = 1);`;

const home = '/home/self/.claude';
// Keep the probe/secure-storage path stable. Runtime state belongs to the sandbox, not the account.
export const claudeSessionHome = '/home/self/.claude-session';
export const guestClaudeSite: GuestEngine['site'] = (guestAccount, api) => ({ home, guestAccount, mounts: [],
  env: { CLAUDE_CONFIG_DIR: 'txId' in guestAccount ? home : claudeSessionHome, CLAUDE_SECURESTORAGE_CONFIG_DIR: home,
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1', ...(api && { COSYEE_GUEST_API: '1' }) },
  unset: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] });
const put: GuestMethod = {
  login: 'put',
  async write(tx, input, old) {
    const apiKey = normalizeApiKey(input.apiKey);
    if (!apiKey) {
      if (input.apiKey?.trim() || !old?.guest || old.api?.kind !== 'api') throw new Error('请填写有效的 API Key');
      if (input.baseUrl !== undefined && normalizeBaseUrl(input.baseUrl) !== (old.api.origin ?? '')) throw new Error('修改接口地址时请重新填写 API Key');
      return old.api;
    }
    const baseUrl = normalizeBaseUrl(input.baseUrl ?? old?.api?.origin);
    if (baseUrl === null || baseUrl && (new URL(baseUrl).username || new URL(baseUrl).password)) throw new Error('接口地址无效');
    const authType = (input.extra?.authType ?? old?.api?.authType) === 'authToken' ? 'authToken' : 'apiKey';
    const bytes = Buffer.from(JSON.stringify({ apiKey, baseUrl, authType }));
    try { await tx.put('cosyee-api.json', bytes); } finally { bytes.fill(0); }
    return { ...old?.api, kind: 'api', origin: baseUrl, authType };
  },
};
const claude: GuestEngine = {
  engine: 'claude', home, sessions: [], site: guestClaudeSite, probe: claudeProbe,
  hostIdentity: row => row.id === 'default' || row.dir ? claudeIdentityHash(row.dir) : null,
  method: () => ({ login: 'browser', url: output => findLoginUrl(stripAnsi(output)) ?? findLoginUrl(output) }),
};
export const claudeGuests = { claude, api: { ...claude, method: () => put } };
