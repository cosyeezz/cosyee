import type { EnginePlacement, FeatureId, FeatureSettings } from '@cosyee/shared';
import type { StartOptions } from './server.js';
import { HttpError, type StateStore } from './workspaces.js';

/** 以前关着新引擎的实例按本机运行；没有记录也按本机。 */
function savedPlacement({ features }: StateStore['state']): EnginePlacement {
  if (features?.engineV2 !== undefined && !features.engineV2) return 'direct';
  return features?.placement ?? 'direct';
}

export function bootFeatures(store: StateStore, opts: StartOptions, env = process.env): FeatureSettings {
  const flag = (id: FeatureId, raw: string | undefined, forced?: boolean) => {
    const saved = store.state.features?.[id] === true;
    const active = forced ?? (raw === undefined ? saved : /^(1|true|on)$/i.test(raw.trim()));
    return { saved, active, locked: forced !== undefined || raw !== undefined };
  };
  if (env.COSYEE_USAGE_V2 !== undefined) console.warn('[usage-v2] 环境变量 COSYEE_USAGE_V2 已不再使用，用量始终记入新账本');
  if (env.COSYEE_ENGINE_V2 !== undefined) console.warn('[engine] 环境变量 COSYEE_ENGINE_V2 已不再使用，请在“全局设置 → 运行设置”里选择');
  const saved = savedPlacement(store.state);
  return {
    features: {
      observability: flag('observability', env.COSYEE_OBSERVABILITY, opts.observability),
    },
    placement: { saved, active: opts.enginePlacement ? (opts.enginePlacement.routing?.sandbox ? 'wsl2' : 'direct') : saved },
  };
}

function parseUpdate(body: Record<string, unknown>) {
  const { id, enabled, placement, ...rest } = body;
  if (!Object.keys(rest).length) {
    if (id === undefined && enabled === undefined && (placement === 'direct' || placement === 'wsl2')) return { placement } as const;
    if (placement === undefined && id === 'observability' && typeof enabled === 'boolean') return { id, enabled } as const;
  }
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
      if (update.id) store.state.features = { ...before, [update.id]: update.enabled };
      else {
        const { engineV2: _, ...kept } = before ?? {};
        store.state.features = { ...kept, placement: update.placement };
      }
      store.save();
      await store.idle();
      if (update.id) settings.features[update.id].saved = update.enabled;
      else settings.placement.saved = update.placement;
    } catch (error) {
      store.state.features = before;
      throw error;
    } finally { writing = false; }
    return settings;
  };
}
