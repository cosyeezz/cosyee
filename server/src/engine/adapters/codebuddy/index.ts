import path from 'node:path';
import { adapter, type AdapterOptions, type Account } from '../acp/adapter.js';
import { createAcpDriver } from '../acp/driver.js';

export function authDirectory(home: string, platform = process.platform) {
  const base = platform === 'win32' ? 'AppData/Local' : platform === 'darwin' ? 'Library/Application Support' : '.local/share';
  return path.join(home, base, 'CodeBuddyExtension/Data/Public/auth');
}

export function codeBuddySite(a: Account, sandbox: boolean): import('../../contract.js').AccountSite {
  const home = sandbox ? '/home/engine' : a.home;
  const config = sandbox ? home + '/.codebuddy' : path.join(home, '.codebuddy');
  return {
    ...(sandbox && { isolatedRoot: a.home }),
    home, env: { [!sandbox && process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home, CODEBUDDY_CONFIG_DIR: config },
    // CLI 与网关共用目录中的 .<文件名>.workbuddy.lock 和原子 rename，绝不单挂凭据文件。
    mounts: sandbox ? [
      { host: authDirectory(a.home), guest: home + '/.local/share/CodeBuddyExtension/Data/Public/auth', mode: 'rw' },
      { host: path.join(a.home, '.codebuddy'), guest: config, mode: 'rw', create: true },
    ] : [],
  };
}

export function createCodeBuddyAdapter(o: AdapterOptions) {
  return adapter('codebuddy', o, codeBuddySite, async (ctx, cli) => createAcpDriver('codebuddy', ctx, cli));
}
