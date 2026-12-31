import { authorizeCodeBuddy, readAccountCred } from './codebuddy.js';
import type { GuestEngine } from './guestEngines.js';
import { accountAuth } from '../vm/accountProtocol.js';

const home = '/home/self';
export const codeBuddyFile = `${home}/${accountAuth.codebuddy.files[0]}`;
const probe = String.raw`
try {
  const fs = require('node:fs'), crypto = require('node:crypto'), file = '${codeBuddyFile}';
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!stat || ['.logged-out','.logout-origin.json'].some(s => fs.lstatSync(file+s,{throwIfNoEntry:false}))) {
    process.stdout.write('{"loggedIn":false}');
  } else {
    if (!stat.isFile() || stat.size > 1048576 || fs.realpathSync(file) !== file) throw Error();
    const {auth,account} = JSON.parse(fs.readFileSync(file,'utf8'));
    const uid = account.uid.trim();
    if (!uid || typeof auth.accessToken !== 'string' || !auth.accessToken) throw Error();
    const loggedIn = !(auth.refreshExpiresAt > 0 && auth.refreshExpiresAt <= Date.now());
    const identityHash = crypto.createHash('sha256').update('codebuddy:'+uid).digest('hex');
    const safe = s => typeof s === 'string' && /^[\p{L}\p{N} ._-]{1,40}$/u.test(s) &&
      ![auth.accessToken, auth.refreshToken].some(t => t && s.includes(t)) ? s : undefined;
    const type = safe(account.type);
    process.stdout.write(JSON.stringify({loggedIn, ...(loggedIn && {identityHash,nickname:safe(account.nickname),
      type:type && /^[\w.-]{1,30}$/.test(type) ? type : undefined})}));
  }
} catch { process.exitCode=1; }`;

export const codeBuddyGuest: GuestEngine = {
  engine: 'codebuddy', home, sessions: ['.codebuddy/projects'], probe,
  project: {
    identity({ loggedIn, identityHash, nickname, type }) {
      if (loggedIn === false) return { loggedIn };
      if (loggedIn !== true || typeof identityHash !== 'string' || !/^[a-f0-9]{64}$/.test(identityHash)) return;
      if (nickname !== undefined && (typeof nickname !== 'string' || !/^[\p{L}\p{N} ._-]{1,40}$/u.test(nickname))) return;
      if (type !== undefined && (typeof type !== 'string' || !/^[\w.-]{1,30}$/.test(type))) return;
      return { loggedIn, identityHash, ...(nickname && { nickname }), ...(type && { type }) };
    },
  },
  site: guestAccount => ({ home, guestAccount, mounts: [], env: { HOME: home, CODEBUDDY_CONFIG_DIR: home + '/.codebuddy' } }),
  hostIdentity: row => row.place === 'host' && row.dir ? readAccountCred(row.dir).uidHash : null,
  method(input) {
    if (input.method !== 'browser') throw new Error('虚拟机账号不能导入本机登录');
    return { login: 'interactive', authorize: authorizeCodeBuddy };
  },
};
