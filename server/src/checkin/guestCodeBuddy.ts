import type { DriverProcess } from '../engine/contract.js';
import { codeBuddyFile } from '../accounts/guestCodeBuddy.js';
import { codeBuddyHeaders, codeBuddyOrigin } from '../codebuddy/native/codebuddy/identity.js';
import { WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL, WORKBUDDY_BALANCE_URL, WORKBUDDY_PAID_PACKAGES_URL,
  WORKBUDDY_FREE_PACKAGES_URL, buildWorkbuddyHeaders } from './client.js';

const urls = [WORKBUDDY_STATUS_URL, WORKBUDDY_CLAIM_URL, WORKBUDDY_BALANCE_URL, WORKBUDDY_PAID_PACKAGES_URL, WORKBUDDY_FREE_PACKAGES_URL];
// The script and its arguments contain only public protocol constants, identity digest and pagination.
// Do not forward upstream envelopes, arbitrary headers, errors or stderr across the guest boundary.
export const guestCheckinScript = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const file = '${codeBuddyFile}', dir = path.dirname(file), lock = path.join(dir,'.'+path.basename(file)+'.workbuddy.lock');
const [op, expected, body] = process.argv.slice(1), url = ${JSON.stringify(urls)}[op];
const secrets = new Set();
const token = t => typeof t === 'string' && t.trim() && t.length <= 32768 && !/[\r\n\0]/.test(t);
function read() {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 262144 || fs.realpathSync(file) !== file ||
      ['.logged-out','.logout-origin.json'].some(s => fs.lstatSync(file+s,{throwIfNoEntry:false}))) throw Error();
  const text = fs.readFileSync(file,'utf8'), raw = JSON.parse(text), {auth, account} = raw;
  const uid = account.uid.trim(), domain = auth.domain?.trim() || 'www.codebuddy.cn';
  if (!uid || crypto.createHash('sha256').update('codebuddy:'+uid).digest('hex') !== expected ||
      !['www.codebuddy.cn','codebuddy.cn','copilot.tencent.com'].includes(domain) || !token(auth.accessToken)) throw Error();
  secrets.add(auth.accessToken); if (auth.refreshToken) secrets.add(auth.refreshToken);
  return {raw, auth, text, uid, domain};
}
async function post(target, headers, payload, timeout) {
  const r = await fetch(target,{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeout),body:payload,
    headers:{Accept:'application/json','Content-Type':'application/json',...headers}});
  if (r.status === 401) return {code:401};
  if (!r.ok) throw Error();
  const chunks = []; let size = 0;
  for await (const chunk of r.body) { size += chunk.length; if (size > 262144) throw Error(); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function fresh() {
  let c = read();
  const expired = a => a.refreshExpiresAt > 0 && a.refreshExpiresAt <= Date.now();
  const due = a => a.expiresAt > 0 && a.expiresAt < Date.now()+300000;
  if (expired(c.auth)) return null;
  if (!due(c.auth) || !token(c.auth.refreshToken)) return c.auth.expiresAt > 0 && c.auth.expiresAt <= Date.now() ? null : c;
  // Same directory lock as the CLI. Never wait on or remove a live owner's lock.
  try { fs.mkdirSync(lock,{mode:0o700}); }
  catch (e) {
    // A killed probe cannot run finally. Respect the CLI's 10s stale window; no polling.
    if (e.code !== 'EEXIST') throw e;
    const st = fs.lstatSync(lock);
    if (!st.isDirectory() || Date.now()-st.mtimeMs <= 10000) throw e;
    fs.rmdirSync(lock);
    fs.mkdirSync(lock,{mode:0o700});
  }
  const owner = fs.lstatSync(lock).ino;
  try {
    c = read(); const a = c.auth;
    if (expired(a)) return null;
    if (!due(a)) return c;
    if (!token(a.refreshToken)) throw Error();
    const r = await post('${codeBuddyOrigin}/v2/plugin/auth/token/refresh',{
      'User-Agent':'${codeBuddyHeaders['User-Agent']}','X-Requested-With':'XMLHttpRequest','X-Product':'SaaS','X-Domain':'copilot.tencent.com',
      Authorization:'Bearer '+a.accessToken,'X-Refresh-Token':a.refreshToken,'X-Auth-Refresh-Source':'plugin'},'{}',7000);
    if (r.code === 401) return null;
    const d = r.data;
    if (r.code !== 0 || !token(d.accessToken)) throw Error();
    a.accessToken = d.accessToken;
    if (token(d.refreshToken)) a.refreshToken = d.refreshToken;
    for (const k of ['expiresIn','refreshExpiresIn','refreshExpiresAt']) if (Number.isFinite(d[k]) && d[k]>0) a[k]=d[k];
    for (const k of ['tokenType','sessionState']) if (typeof d[k] === 'string') a[k]=d[k];
    a.lastRefreshTime = Date.now();
    a.expiresAt = d.expiresAt > 0 ? d.expiresAt : Date.now() + (d.expiresIn > 0 ? d.expiresIn : 3600)*1000;
    if (!(d.refreshExpiresAt > 0) && d.refreshExpiresIn > 0) a.refreshExpiresAt = Date.now()+d.refreshExpiresIn*1000;
    const tmp = file+'.'+crypto.randomUUID();
    try {
      fs.writeFileSync(tmp,JSON.stringify(c.raw),{flag:'wx',mode:0o600,flush:true});
      if (fs.lstatSync(lock).ino !== owner || read().text !== c.text) throw Error();
      fs.renameSync(tmp,file);
    } finally { try { fs.unlinkSync(tmp); } catch {} }
    return read();
  } finally { if (fs.lstatSync(lock).ino === owner) fs.rmdirSync(lock); }
}
function pick(o, numbers, strings='') {
  const out = {};
  for (const k of numbers.split(' ')) {
    const n = o?.[k];
    if (Number.isFinite(n) || (typeof n === 'string' && /^-?\d+(\.\d+)?$/.test(n))) out[k] = Number(n);
  }
  for (const k of strings.split(' ')) if (k && typeof o?.[k] === 'string' && /^[\p{L}\p{N} ._:+/()-]{1,64}$/u.test(o[k])) out[k]=o[k];
  return out;
}
function project(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw Error();
  if (op==='0') return {...pick(d,'streak_days daily_credit today_credit total_credits season','theme_name start_time end_time'),
    active:!!d.active,today_checked_in:!!d.today_checked_in,week_progress:Array.isArray(d.week_progress)?d.week_progress.slice(0,7).map(Boolean):[]};
  if (op==='1') return {...pick(d,'credit streak_days'),is_streak_day:!!d.is_streak_day};
  if (op==='2') return {...pick(d,'TotalCredits','SubscriptionPackageName'),CreditGroups:(d.CreditGroups||[]).slice(0,20).map(g=>
    pick(g,'CycleTotalCapacity CycleUsedCapacity CycleRemainCapacity','Kind Name'))};
  return {...pick(d,'TotalCount'),Accounts:(d.Accounts||[]).slice(0,200).map(p=>({
    ...pick(p,'Status CapacityType CycleCapacitySizePrecise CycleCapacityRemainPrecise CycleCapacityUsedPrecise DeductionEndTime',
      'PackageCode PackageName CycleStartTime CycleEndTime'),
    SlicePeriodUsageDetails:[pick(p.SlicePeriodUsageDetails?.[0],'SlicePeriodCapacitySizePrecise SlicePeriodCapacityRemainPrecise')]}))};
}
(async()=>{
  const c = await fresh();
  if (!c) return {code:401};
  const headers = ${JSON.stringify(buildWorkbuddyHeaders({ accessToken: '', uid: '', domain: '' }))};
  headers.Authorization = 'Bearer '+c.auth.accessToken; headers['X-User-Id']=c.uid; headers['X-Domain']=c.domain;
  if (+op >= 3) headers['Accept-Language']='zh';
  const r = await post(url,headers,body,12000);
  if (!Number.isSafeInteger(r.code)) throw Error();
  return r.code===0 ? {code:0,data:project(r.data)} : {code:r.code};
})().then(result=>{
  const text = JSON.stringify(result);
  if (text.length>131072 || [...secrets].some(t=>text.includes(t))) throw Error();
  process.stdout.write(text);
}).catch(()=>{process.exitCode=1});`;

export async function guestCheckin(url: string, init: RequestInit | undefined, hash: string,
  spawn: (command: string, args: string[], signal?: AbortSignal) => Promise<DriverProcess>) {
  const op = urls.indexOf(url);
  if (op < 0 || !/^[a-f0-9]{64}$/.test(hash) || typeof init?.body !== 'string' || init.body.length > 8192) throw Error('签到参数无效');
  const proc = await spawn('/usr/local/bin/node', ['-e', guestCheckinScript, String(op), hash, init.body], init.signal ?? undefined);
  proc.child.stderr?.resume();
  let text = '';
  proc.child.stdout?.setEncoding('utf8').on('data', (s: string) => { if (text.length <= 131072) text += s; });
  if ((await proc.exited).code !== 0 || text.length > 131072) throw Error('虚拟机签到请求失败');
  // Even a malformed guest response must not feed free-form error text into the scheduler/logs.
  try {
    const { code, data } = JSON.parse(text);
    if (Number.isSafeInteger(code)) return Response.json(code === 0 ? { code, data } : { code });
  } catch { /* Never expose raw output. */ }
  throw Error('虚拟机签到结果无效');
}
