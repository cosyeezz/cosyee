import { loginArgs, parseDevicePrompt } from '../kiro/vmLogin.js';
import { hashEmail } from './fs.js';
import type { GuestAuthorization, GuestEngine } from './guestEngines.js';

const home = '/home/self/.kiro';
// vmProbe does not inherit the interactive login environment. Run whoami in the
// same guest home and never forward CLI output (including diagnostic text).
const probe = String.raw`
try {
  const home = '/home/self/.kiro', file = home + '/data.sqlite3';
  if (!require('node:fs').lstatSync(file).isFile()) throw Error();
  const text = require('node:child_process').execFileSync('/cli/bin/kiro-cli', ['whoami','--format','json'], {
    env: { ...process.env, KIRO_HOME: home, KIRO_TEST_DB_PATH: file, KIRO_RUNTIME_DIR: '/cli/runtime' },
    encoding: 'utf8', timeout: 15000, maxBuffer: 65536, stdio: ['ignore','pipe','ignore']
  }).replace(/\x1b\[[0-9;]*m/g, '');
  const data = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  if ('account' in data && !data.account) { process.stdout.write('{"loggedIn":false}'); }
  else {
    const raw = [data.email, data.account?.email, data.account].find(x => typeof x === 'string' && x.includes('@'));
    const email = raw.trim().replace(/[.,;:!?]+$/, '').toLowerCase();
    if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) throw Error();
    const identityHash = require('node:crypto').createHash('sha256').update(email).digest('hex');
    process.stdout.write(JSON.stringify({ loggedIn:true, identityHash }));
  }
} catch { process.exitCode = 1; }`;

async function authorize({ proc, signal, show }: GuestAuthorization) {
  let output = '', page = '', code: string | null = null;
  const read = (chunk: Buffer) => {
    if (signal.aborted || output.length >= 65536 || page && code) return;
    output += chunk.toString().slice(0, 65536 - output.length);
    const found = parseDevicePrompt(output);
    if (!found.url || page && !found.code) return;
    page = found.url;
    code = found.code;
    show(page, { authCode: 'none', userCode: code });
  };
  proc.child.stdout?.on('data', read);
  proc.child.stderr?.on('data', read);
  if ((await proc.exited).code !== 0 || !page) throw new Error();
}

export const kiroGuest: GuestEngine = {
  engine: 'kiro', home, sessions: ['sessions', 'session-index', 'cosyee-session-prompts'], probe,
  site: guestAccount => ({ home, guestAccount, mounts: [], auth: 'cli', unset: ['KIRO_API_KEY'],
    env: { KIRO_HOME: home, KIRO_TEST_DB_PATH: home + '/data.sqlite3', KIRO_RUNTIME_DIR: '/cli/runtime', KIRO_DISABLE_SESSION_TITLE_LLM: '1' } }),
  hostIdentity: row => row.identityHash ?? hashEmail(row.api?.kiroEmail),
  method(input) {
    const { method, args } = loginArgs({ method: input.method, region: input.extra?.region, startUrl: input.extra?.startUrl });
    return { login: 'interactive', authorize, args, metadata: { kind: 'kiro', kiroMethod: method } };
  },
};
