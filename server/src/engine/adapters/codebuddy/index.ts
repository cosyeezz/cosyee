import path from 'node:path';
import { fault } from '../../contract.js';
import { adapter, type AdapterOptions, type Account } from '../acp/adapter.js';
import { createAcpDriver } from '../acp/driver.js';

export function codeBuddySite(a: Account, sandbox: boolean): import('../../contract.js').AccountSite {
  // Guest accounts bypass makeSite in the ACP adapter. Never mount a legacy auth directory.
  if (sandbox) throw fault('ACCOUNT_UNAVAILABLE', '请在管理界面重新登录虚拟机账号');
  const home = a.home;
  return {
    home, env: { [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home, CODEBUDDY_CONFIG_DIR: path.join(home, '.codebuddy') },
    mounts: [],
  };
}

export function createCodeBuddyAdapter(o: AdapterOptions) {
  return adapter('codebuddy', o, codeBuddySite, async (ctx, cli) => createAcpDriver('codebuddy', ctx, cli));
}
