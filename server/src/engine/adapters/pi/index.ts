import { adapter, homeSite, type AdapterOptions } from '../acp/adapter.js';
import { importPiFile } from '../acp/migrate.js';
import { fault } from '../../contract.js';
import { createPiDriver } from './driver.js';

export function createPiAdapter(o: AdapterOptions & {
  legacySessions?: string;
  takeReminders?(accountId: string, sessionId: string): Promise<string[]> | string[];
  returnReminders?(accountId: string, sessionId: string): Promise<void> | void;
}) {
  const pi = adapter('pi', 'Pi', ['compact', 'images', 'steer', 'rewind', 'fork', 'ask', 'plan', 'effort', 'login'],
    { ...o, quota: undefined }, (a, sandbox) => {
      const site = homeSite(a, sandbox, '.pi/agent');
      site.env = { PI_CODING_AGENT_DIR: site.home, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
        ...(a.provider && { COSYEE_PI_PROVIDER: a.provider }) };
      return site;
    }, async (ctx, cli) => createPiDriver(ctx, cli));
  const hostCall = pi.hostCall;
  pi.hostCall = async (op, payload, ctx) => {
    if (op === 'takeReminders') {
      if (!ctx.sessionId) throw fault('UNSUPPORTED', '不支持该宿主操作');
      return o.takeReminders?.(ctx.accountId, ctx.sessionId) ?? [];
    }
    if (op === 'returnReminders') {
      if (!ctx.sessionId) throw fault('UNSUPPORTED', '不支持该宿主操作');
      await o.returnReminders?.(ctx.accountId, ctx.sessionId);
      return null;
    }
    if (!hostCall) throw fault('UNSUPPORTED', '不支持该宿主操作');
    return hostCall(op, payload, ctx);
  };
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
