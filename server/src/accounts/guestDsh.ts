import { createHash } from 'node:crypto';
import { normalizeBaseUrl, renderApiKeyCredentials } from './dsh-status.js';
import type { GuestEngine } from './guestEngines.js';

const home = '/home/self/.dsh';
// The only supported VM login is API Key. Never use an unrecognized config as the official endpoint.
const probe = String.raw`
const fs = require('node:fs');
function read(name) {
  const file = '/home/self/.dsh/' + name, s = fs.lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.size > 65536) throw Error();
  return fs.readFileSync(file,'utf8');
}
async function run() {
  const cfg = JSON.parse(read('cosyee-account.json'));
  if (cfg.method !== 'apiKey' || !(cfg.baseUrl === null || typeof cfg.baseUrl === 'string' && cfg.baseUrl)) throw Error();
  const key = JSON.parse(read('.credentials.yaml').match(/^  DEEPSEEK_API_KEY: (.+)$/m)[1]);
  if (typeof key !== 'string' || !key || /\s/.test(key)) throw Error();
  if (cfg.baseUrl) return { loggedIn:true };
  const r = await fetch('https://api.deepseek.com/user/balance',{headers:{authorization:'Bearer '+key,accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(15000)});
  if (r.status === 401 || r.status === 403) return { loggedIn:false };
  if (!r.ok) throw Error();
  const chunks = []; let n = 0;
  for await (const c of r.body) { if ((n += c.length)>65536) throw Error(); chunks.push(c); }
  const data = JSON.parse(Buffer.concat(chunks));
  const money = x => typeof x === 'string' && /^-?\d{1,12}(\.\d{1,12})?$/.test(x) && !x.includes(key) ? x : null;
  const balance_infos = data.balance_infos.slice(0,16).filter(x=>/^[A-Z]{3}$/.test(x.currency) && x.currency !== key && money(x.total_balance)).map(x=>({
    currency:x.currency,total_balance:money(x.total_balance),granted_balance:money(x.granted_balance),topped_up_balance:money(x.topped_up_balance)}));
  if (!balance_infos.length) throw Error();
  return { loggedIn:true, balance:{is_available:data.is_available === true,balance_infos} };
}
run().then(data=>process.stdout.write(JSON.stringify(data)),()=>process.exitCode=1);`;

export const dshGuest: GuestEngine = {
  engine: 'dsh', home, sessions: ['sessions'], probe,
  project: {
    identity: ({ loggedIn }) => typeof loggedIn === 'boolean' ? { loggedIn } : undefined,
    quota({ loggedIn, balance }) {
      if (typeof loggedIn !== 'boolean') return;
      if (!loggedIn || balance === undefined) return { loggedIn };
      const { is_available, balance_infos } = (balance ?? {}) as { is_available?: unknown; balance_infos?: unknown };
      if (typeof is_available !== 'boolean' || !Array.isArray(balance_infos) || !balance_infos.length || balance_infos.length > 16) return;
      const money = (v: unknown) => typeof v === 'string' && /^-?\d{1,12}(\.\d{1,12})?$/.test(v) ? v : null;
      const infos = balance_infos.map(x => ({ currency: x?.currency, total_balance: money(x?.total_balance),
        granted_balance: money(x?.granted_balance), topped_up_balance: money(x?.topped_up_balance) }));
      if (!infos.every(x => typeof x.currency === 'string' && /^[A-Z]{3}$/.test(x.currency) && x.total_balance)) return;
      return { loggedIn, balance: { is_available, balance_infos: infos } };
    },
  },
  site: guestAccount => ({ home, guestAccount, mounts: [], env: { DSH_HOME: home, DSH_AGENTS_HOME: home + '/agents',
    DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'danger-full-access' }, unset: ['DEEPSEEK_API_KEY','DEEPSEEK_BASE_URL','DSH_PROFILE'] }),
  hostIdentity: row => row.identityHash,
  method(input) {
    if (input.method !== 'apiKey') throw new Error('虚拟机不支持 DeepSeek 本机浏览器回调，请选择 API Key');
    return { login: 'put', verify: true, async write(tx, input, old) {
      const key = input.apiKey?.trim();
      const baseUrl = normalizeBaseUrl(input.baseUrl ?? '');
      if (baseUrl === undefined) throw new Error('接口地址无效');
      const reuse = old?.guest && input.baseUrl === undefined;
      const endpointHash = reuse ? old.identityHash : createHash('sha256').update(baseUrl ?? '').digest('hex');
      if (!key) {
        if (!old?.guest || !old.api || old.identityHash !== endpointHash) throw new Error('请重新填写 API Key');
        return { ...old.api, endpointHash };
      }
      if (key.length > 512 || /[\s\x00-\x1f\x7f]/.test(key)) throw new Error('API Key 格式不对');
      const put = async (name: string, data: string) => {
        const body = Buffer.from(data);
        try { await tx.put(name, body); } finally { body.fill(0); }
      };
      await put('.credentials.yaml', renderApiKeyCredentials(key));
      if (!reuse) await put('cosyee-account.json', JSON.stringify({ method: 'apiKey', baseUrl }));
      return { kind: 'api', authType: 'apiKey', origin: reuse ? old.api?.origin : baseUrl ? new URL(baseUrl).origin : undefined, endpointHash };
    } };
  },
};
