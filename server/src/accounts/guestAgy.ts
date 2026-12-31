import { findAgyLoginUrl, hashEmail, readTokenEmail } from './agy.js';
import { stripAnsi } from './index.js';
import { isIsolatedDir } from './isolated.js';
import type { GuestEngine } from './guestEngines.js';

const home = '/home/self/.gemini/antigravity';
// Only the identity digest leaves the sandbox. ACP state may be created lazily by agy.
const probe = String.raw`
try {
  const fs = require('node:fs'), crypto = require('node:crypto');
  const file = '${home}/antigravity-oauth-token';
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const out = { loggedIn: false };
  if (stat) {
    if (!stat.isFile() || stat.size > 65536) throw Error();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.logged_out !== true && data.logged_in !== false) {
      const token = data.token ?? data;
      if (![token.refresh_token, token.access_token].some(v => typeof v === 'string' && v.trim())) throw Error();
      const email = data.id_token_email.trim();
      if (email.length > 320 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw Error();
      out.loggedIn = true;
      out.identityHash = crypto.createHash('sha256').update(email.replace(/[.,;:!?]+$/, '').toLowerCase()).digest('hex');
    }
  }
  process.stdout.write(JSON.stringify(out));
} catch { process.exitCode = 1; }`;

export const agyGuest: GuestEngine = {
  engine: 'agy', home, sessions: ['conversations', 'brain', 'annotations'], probe,
  site: guestAccount => ({ home, guestAccount, mounts: [],
    env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...('txId' in guestAccount && { SSH_CONNECTION: '127.0.0.1 54321 127.0.0.1 22' }) },
    unset: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'] }),
  hostIdentity: row => row.place === 'host' && row.dir && !isIsolatedDir(row.dir, 'agy')
    ? hashEmail(readTokenEmail(row.dir)) ?? row.identityHash : null,
  method(input) {
    if (input.method !== 'oauth') throw new Error('不支持该登录方式');
    return { login: 'browser', url: output => findAgyLoginUrl(stripAnsi(output)) };
  },
};
