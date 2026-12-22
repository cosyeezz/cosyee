import type { FeatureId, FeatureSettings } from '@cosyee/shared';
import type { StartOptions } from './server.js';
import { HttpError, type StateStore } from './workspaces.js';

export function bootFeatures(store: StateStore, opts: StartOptions, env = process.env): FeatureSettings['features'] {
  const flag = (id: FeatureId, raw: string | undefined, forced?: boolean) => {
    const saved = store.state.features?.[id] === true;
    const active = forced ?? (raw === undefined ? saved : /^(1|true|on)$/i.test(raw.trim()));
    return { saved, active, locked: forced !== undefined || raw !== undefined };
  };
  // off 只关闭本次启动，不锁定：保存的设置导致无法启动时，靠它进界面改回来。
  const off = env.COSYEE_ENGINE_V2 === 'off';
  const fixed = opts.enginePlacement ? (opts.enginePlacement.routing?.sandbox ? 'wsl2' : 'direct')
    : env.COSYEE_ENGINE_V2 === undefined || off ? undefined : env.COSYEE_ENGINE_V2.startsWith('wsl2') ? 'wsl2' : 'direct';
  const engine = flag('engineV2', undefined, fixed ? true : undefined);
  if (off) engine.active = false;
  const placement = store.state.features?.placement ?? 'direct';
  return {
    engineV2: { ...engine, placement: { saved: placement, active: engine.active ? fixed ?? placement : null } },
    usageV2: flag('usageV2', env.COSYEE_USAGE_V2, opts.usageV2),
    observability: flag('observability', env.COSYEE_OBSERVABILITY, opts.observability),
  };
}

export function featureApi(store: StateStore, features: FeatureSettings['features']) {
  let writing = false;
  return async (body?: Record<string, unknown>): Promise<FeatureSettings> => {
    if (body) {
      const { id, enabled, placement, ...rest } = body;
      if ((id !== 'engineV2' && id !== 'usageV2' && id !== 'observability') || typeof enabled !== 'boolean'
        || Object.keys(rest).length
        || (placement !== undefined && (id !== 'engineV2' || (placement !== 'direct' && placement !== 'wsl2')))) {
        throw new HttpError(400, '开关参数不合法');
      }
      if (features[id].locked) throw new HttpError(409, '启动配置已固定该开关');
      if (writing) throw new HttpError(409, '正在保存开关设置');
      writing = true;
      const before = store.state.features;
      try {
        store.state.features = { ...before, [id]: enabled, ...(placement && { placement }) };
        store.save();
        await store.idle();
        features[id].saved = enabled;
        if (placement) features.engineV2.placement.saved = placement;
      } catch (error) {
        store.state.features = before;
        throw error;
      } finally { writing = false; }
    }
    return { features };
  };
}
