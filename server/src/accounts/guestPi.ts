import { PI_CUSTOM_PROVIDER, PI_PROVIDERS } from '@cosyee/shared';
import { parseHelperLine, piGuestLoginArgs } from '../delegate/piLoginHelper.js';
import { PI_OAUTH_MODULES, normalizeBaseUrl, parseModelIds, piIdentity, readPiCredential } from './pi-status.js';
import type { GuestEngine } from './guestEngines.js';

const home = '/home/self/.pi/agent';
// The login patch exists only in the transaction. Merge in the sandbox, never export the seeded files.
const probe = String.raw`
const fs = require('node:fs'), crypto = require('node:crypto');
const dir = '/home/self/.pi/agent/';
function read(name, fallback) {
  try {
    const s = fs.lstatSync(dir + name);
    if (!s.isFile() || s.nlink !== 1 || s.size > 4194304) throw Error();
    return JSON.parse(fs.readFileSync(dir + name, 'utf8'));
  } catch (e) { if (e.code === 'ENOENT' && fallback !== undefined) return fallback; throw e; }
}
function write(name, data) {
  const tmp = dir + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, dir + name);
}
async function run() {
  const patch = read('pi-login.json', null), auth = read('auth.json', {});
  const provider = patch?.provider || read('pi-provider.json');
  const cred = auth[provider];
  if (patch?.key) auth[provider] = { type: 'api_key', key: patch.key };
  const key = auth[provider]?.key;
  if (patch) {
    if (!key) throw Error();
    write('auth.json', auth); write('pi-provider.json', provider);
    fs.unlinkSync(dir + 'pi-login.json');
  }
  if (cred?.type === 'oauth' && !patch) {
    let jwt = {};
    try { jwt = JSON.parse(Buffer.from(cred.access.split('.')[1], 'base64url')); } catch {}
    const prefix = 'https://api.openai.com/';
    const email = [cred.email, jwt[prefix+'profile.email'], jwt[prefix+'profile']?.email, jwt.email].find(x => typeof x === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
    const id = cred.accountId || jwt[prefix+'auth.chatgpt_account_id'] || jwt[prefix+'auth']?.chatgpt_account_id || email || jwt.sub;
    if (!id || !cred.access) throw Error();
    return { loggedIn:true, identityHash:crypto.createHash('sha256').update('oauth:'+provider+':'+id).digest('hex') };
  }
  if (!key) throw Error();
  if (provider !== 'cosyee-custom' || (!patch && process.argv[1] !== 'models')) return { loggedIn:true };
  const root = read('models.json', {providers:{}}), old = root.providers[provider] || {};
  const base = patch?.baseUrl || old.baseUrl;
  if (!base || (patch && !patch.key && base !== old.baseUrl)) throw Error();
  const req = patch || JSON.parse(process.argv[3]), previous = read('pi-capabilities.json', {});
  const valid = id => typeof id === 'string' && /^[\w.:/-]{1,160}$/.test(id) && !id.includes(key);
  let ids = (old.models || []).map(m => m.id).filter(valid).slice(0,500);
  let range = previous.range || 'auto', catalog = [];
  if (patch || req.action === 'refresh' || req.action === 'preview' || req.action === 'save' && req.range === 'auto') {
    const r = await fetch(base+'/models', {redirect:'error',headers:{authorization:'Bearer '+key},signal:AbortSignal.timeout(15000)});
    if (!r.ok) throw Error();
    let size = 0; const chunks = [];
    for await (const chunk of r.body) { if ((size += chunk.length)>4194304) throw Error(); chunks.push(chunk); }
    const data = JSON.parse(Buffer.concat(chunks));
    catalog = (data.data || data.models || data).filter(m => valid(m.id)).slice(0,500);
    if (req.action === 'preview') return { range:'auto', models:catalog.map(m => m.id) };
  }
  if (patch || req.action === 'save' || req.action === 'refresh') {
    if (patch) range = patch.models.length ? 'specified' : previous.range || 'auto';
    else if (req.action === 'save') range = req.range;
    ids = range === 'auto' ? catalog.map(m => m.id) : req.models?.length ? req.models : ids;
    if (!ids.length || ids.length > 500 || !ids.every(valid)) throw Error();
    const models = ids.map(id => {
      const item = catalog.find(m => m.id === id), model = { ...old.models?.find(m => m.id === id), id };
      for (const k of ['contextWindow','maxTokens']) if (Number.isSafeInteger(item?.[k]) && item[k]>0) model[k]=item[k];
      if (typeof item?.reasoning === 'boolean') model.reasoning=item.reasoning;
      return model;
    });
    root.providers[provider] = { ...old, baseUrl:base, api:old.api || 'openai-completions', models };
    write('models.json',root);
    write('pi-capabilities.json',{version:1,baseUrl:base,range,checkedAt:Date.now(),models:Object.fromEntries(models.map(m=>[m.id,{reasoning:m.reasoning===true}]))});
  }
  return patch ? { loggedIn:true } : {range:range==='specified'?'specified':'auto',models:ids};
}
run().then(data=>process.stdout.write(JSON.stringify(data)),()=>process.exitCode=1);`;

export const piGuest: GuestEngine = {
  engine: 'pi', home, sessions: ['sessions'], probe,
  project: {
    // API Key 没有账号身份；OAuth 缺摘要时由调用方按身份不符处理。
    identity({ loggedIn, identityHash }) {
      if (loggedIn !== true || identityHash !== undefined && !(typeof identityHash === 'string' && /^[a-f0-9]{64}$/.test(identityHash))) return;
      return { loggedIn, ...(identityHash && { identityHash }) };
    },
    models({ range, models }) {
      if (range !== 'auto' && range !== 'specified' || !Array.isArray(models) || models.length > 500
        || !models.every(id => typeof id === 'string' && /^[\w.:/-]{1,160}$/.test(id))) return;
      return { range, models };
    },
  },
  site: guestAccount => ({ home, guestAccount, mounts: [], env: { PI_CODING_AGENT_DIR: home, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' } }),
  hostIdentity: row => row.dir && row.provider ? piIdentity(row.provider, readPiCredential(row.dir, row.provider)).identity : null,
  method(input, old) {
    const provider = old?.provider ?? (input.method === 'custom' ? PI_CUSTOM_PROVIDER : input.provider);
    const meta = PI_PROVIDERS.find(p => p.id === provider);
    if (!provider || (input.method === 'custom' ? provider !== PI_CUSTOM_PROVIDER : !meta)) throw new Error('请选择正确的模型提供方');
    if (input.method === 'oauth' && meta?.oauth && PI_OAUTH_MODULES[provider]) {
      let respond: ((id: string, value: string) => void) | undefined;
      return { login: 'interactive', piProvider: provider, args: piGuestLoginArgs(provider, PI_OAUTH_MODULES[provider]),
        answer(id, value) { if (!respond) throw new Error('问题已过期'); respond(id, value); },
        async authorize({ proc, show }) {
          let buf = '', url = '', done = false;
          proc.child.stderr?.resume();
          proc.child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
            buf += chunk;
            if (buf.length > 65536) { buf = ''; return; }
            const lines = buf.split('\n'); buf = lines.pop()!;
            for (const line of lines) {
              const m = parseHelperLine(line);
              if (m?.t === 'done') done = true;
              if ((m?.t === 'device' || m?.t === 'url') && /^https?:\/\//.test(m.url)) {
                url = m.url; show(url, { method: 'oauth', authCode: 'none', userCode: m.t === 'device' ? m.userCode.slice(0,64) : null });
              }
              if (m?.t === 'prompt') {
                respond = (id, value) => {
                  if (id && m.id !== id || typeof value !== 'string' || value.length > 8192) throw new Error('回答无效');
                  proc.child.stdin?.write(JSON.stringify({ t: 'answer', id: m.id, value }) + '\n'); respond = undefined;
                };
                show(url, { method: 'oauth', authCode: 'none', prompt: { ...m, kind: m.kind === 'select' ? 'select' : 'text' } });
              }
            }
          });
          if ((await proc.exited).code !== 0 || !done) throw new Error();
        } };
    }
    if (input.method !== 'custom' && !(input.method === 'apiKey' && meta?.apiKey)) throw new Error('不支持该登录方式');
    return { login: 'put', piProvider: provider, verify: true, async write(tx) {
      const key = input.apiKey?.trim();
      if ((!key && !old?.guest) || key && (key.length > 8192 || /[\s\x00-\x1f]/.test(key))) throw new Error('请填写有效的 API Key');
      const baseUrl = input.method === 'custom' && input.baseUrl ? normalizeBaseUrl(input.baseUrl) : undefined;
      if (input.method === 'custom' && !baseUrl && (!old?.guest || input.baseUrl)) throw new Error('接口地址无效');
      if (baseUrl && (new URL(baseUrl).username || new URL(baseUrl).password)) throw new Error('接口地址无效');
      const raw = input.extra?.models, models = parseModelIds(typeof raw === 'string' || Array.isArray(raw) ? raw : '');
      const body = Buffer.from(JSON.stringify({ provider, key, baseUrl, models }));
      try { await tx.put('pi-login.json', body); } finally { body.fill(0); }
      return { kind: 'api', authType: 'apiKey', origin: baseUrl ? new URL(baseUrl).origin : old?.api?.origin };
    } };
  },
};
