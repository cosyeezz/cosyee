import { adapter, homeSite, type AdapterOptions } from '../acp/adapter.js';
import { createAcpDriver } from '../acp/driver.js';
import { NODE_RANGE } from './profile.js';

export function createDshAdapter(o: AdapterOptions) {
  return adapter('dsh', 'DeepSeek Harness', ['compact', 'ask', 'plan', 'effort', 'login', 'background'], {
    ...o, async install() {
      const install = await o.install();
      return install.kind === 'npm' ? { ...install, node: install.node ?? NODE_RANGE } : install;
    },
  }, (a, sandbox) => {
    const site = homeSite(a, sandbox, '.dsh');
    site.env = { DSH_HOME: site.home, DSH_AGENTS_HOME: site.home + '/agents',
      DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'danger-full-access' };
    return site;
  }, async (ctx, cli) => createAcpDriver('dsh', ctx, cli));
}
