import type { AccountKind } from '@cosyee/shared';
import type { DriverProcess } from '../engine/contract.js';
import { accountAuth, type AccountEngine } from '../vm/accountProtocol.js';

export interface GuestEngine {
  engine: AccountEngine;
  login: 'browser' | 'put';
  home: string;
  auth: { files: readonly string[]; put: readonly string[] };
  probe: string;
}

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

const claude = { engine: 'claude', home: '/home/self/.claude', auth: accountAuth.claude, probe: claudeProbe } as const;
export const guestEngines: Partial<Record<AccountKind, GuestEngine>> = {
  claude: { ...claude, login: 'browser' }, api: { ...claude, login: 'put' },
};

type ProbeOp = 'identity' | 'quota' | 'models' | 'test';
function projectProbe(kind: AccountKind, op: ProbeOp, value: unknown): Record<string, unknown> {
  const invalid = () => { throw new Error('虚拟机账号探测失败'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const row = value as Record<string, unknown>;
  if (op === 'identity') {
    if (row.loggedIn !== true) return invalid();
    if (kind === 'api') return { loggedIn: true };
    const { identityHash } = row;
    if (typeof identityHash !== 'string' || !/^[a-f0-9]{64}$/.test(identityHash)) return invalid();
    return { loggedIn: true, identityHash };
  }
  if (op === 'test') return row.ok === true ? { ok: true } : invalid();
  if (op === 'models') {
    const { models } = row;
    if (!Array.isArray(models) || models.length > 500 || !models.every(id => typeof id === 'string' && /^[\w.:/-]{1,160}$/.test(id))) return invalid();
    return { models };
  }
  const quota: Record<string, unknown> = {};
  for (const name of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet']) {
    if (!Object.hasOwn(row, name)) continue;
    const window = row[name];
    if (!window || typeof window !== 'object' || Array.isArray(window)) return invalid();
    const { utilization, resets_at } = window as Record<string, unknown>;
    if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0 || utilization > 100
      || typeof resets_at !== 'string' || resets_at.length !== 24 || new Date(resets_at).toISOString() !== resets_at) return invalid();
    quota[name] = { utilization, resets_at };
  }
  return quota;
}

export async function guestProbe(kind: AccountKind, operation: ProbeOp,
  spawn: (command: string, args: string[]) => Promise<DriverProcess>): Promise<Record<string, unknown>> {
  const declaration = guestEngines[kind];
  if (!declaration) throw new Error('引擎尚未接入虚拟机仓库');
  const proc = await spawn('/usr/local/bin/node', ['-e', declaration.probe, operation, kind]);
  proc.child.stderr?.resume();
  let text = '';
  const limit = 128 * 1024;
  let bytes = 0;
  proc.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes <= limit) text += chunk;
  });
  try {
    const { code } = await proc.exited;
    if (code === 0 && bytes <= limit) return projectProbe(kind, operation, JSON.parse(text));
  } catch { /* Never propagate probe output. */ }
  throw new Error('虚拟机账号探测失败');
}
