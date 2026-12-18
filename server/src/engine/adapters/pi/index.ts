import { adapter, homeSite, type AdapterOptions } from '../acp/adapter.js';
import { importPiFile } from '../acp/migrate.js';
import { createPiDriver } from './driver.js';

export function createPiAdapter(o: AdapterOptions & { legacySessions?: string }) {
  const pi = adapter('pi', 'Pi', ['compact', 'images', 'steer', 'rewind', 'fork', 'ask', 'plan', 'effort', 'login'],
    { ...o, quota: undefined }, (a, sandbox) => {
      const site = homeSite(a, sandbox, '.pi/agent');
      site.env = { PI_CODING_AGENT_DIR: site.home, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
        ...(a.provider && { COSYEE_PI_PROVIDER: a.provider }) };
      return site;
    }, async (ctx, cli) => createPiDriver(ctx, cli));
  const adopt = pi.adopt!;
  pi.adopt = async id => {
    const old = await adopt(id);
    if (old && old.native.kind === 'file' && o.legacySessions) {
      const site = await pi.site(old.accountId, 'host');
      return { ...old, native: await importPiFile(o.legacySessions, site.home, old.native.id) };
    }
    return old;
  };
  return pi;
}
