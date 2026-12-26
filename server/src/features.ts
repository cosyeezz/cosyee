import type { FeatureId, FeatureSettings } from '@cosyee/shared';
import type { StartOptions } from './server.js';
import { HttpError, type StateStore } from './workspaces.js';

export function bootFeatures(store: StateStore, opts: StartOptions, env = process.env): FeatureSettings {
  const flag = (id: FeatureId, raw: string | undefined, forced?: boolean) => {
    const saved = store.state.features?.[id] === true;
    const active = forced ?? (raw === undefined ? saved : /^(1|true|on)$/i.test(raw.trim()));
    return { saved, active, locked: forced !== undefined || raw !== undefined };
  };
  if (env.COSYEE_USAGE_V2 !== undefined) console.warn('[usage-v2] 环境变量 COSYEE_USAGE_V2 已不再使用，用量始终记入新账本');
  return {
    features: {
      observability: flag('observability', env.COSYEE_OBSERVABILITY, opts.observability),
    },
  };
}

function parseUpdate(body: Record<string, unknown>) {
  const { id, enabled, ...rest } = body;
  if (!Object.keys(rest).length && id === 'observability' && typeof enabled === 'boolean') return { id, enabled } as const;
  throw new HttpError(400, '设置参数不合法');
}

export function featureApi(store: StateStore, settings: FeatureSettings) {
  let writing = false;
  return async (body?: Record<string, unknown>): Promise<FeatureSettings> => {
    if (!body) return settings;
    const update = parseUpdate(body);
    if (update.id && settings.features[update.id].locked) throw new HttpError(409, '启动配置已固定该开关');
    if (writing) throw new HttpError(409, '正在保存设置');
    writing = true;
    const before = store.state.features;
    try {
      store.state.features = { ...before, [update.id]: update.enabled };
      store.save();
      await store.idle();
      settings.features[update.id].saved = update.enabled;
    } catch (error) {
      store.state.features = before;
      throw error;
    } finally { writing = false; }
    return settings;
  };
}
