import { topologyMemberKey, type FeatureId, type FeatureSettings, type TopologyBinding } from '@cosyee/shared';
import { TopologyStore } from './egress/store.js';
import { cosyeeHome } from './paths.js';
import type { StartOptions } from './server.js';
import { HttpError, type StateStore } from './workspaces.js';

export interface FeatureApiOptions {
  /** 数据目录（默认 cosyeeHome()，用于构造 TopologyStore） */
  home?: string;
  /** 读取最新虚拟机与网络配置（优先于 home） */
  topologyStore?: Pick<TopologyStore, 'read'>;
  /** 解析页面上已有的账号/浏览器显示名；查不到或调用失败时回退为类型加编号 */
  resolveMemberLabels?: () => Promise<ReadonlyMap<string, string>>;
}

function formatBoundGroup(labels: string[], limit = 5): string {
  if (labels.length <= limit) return labels.join('、');
  return `${labels.slice(0, limit).join('、')} 等共 ${labels.length} 个`;
}

function formatBindingsError(bindings: readonly TopologyBinding[], labels: ReadonlyMap<string, string>): string {
  const accounts: string[] = [];
  const browsers: string[] = [];
  for (const b of bindings) {
    const k = topologyMemberKey(b);
    const display = labels.get(k);
    if (b.kind === 'account') accounts.push(display || `${b.type}:${b.accountId}`);
    else browsers.push(display || `browser:${b.profileId}`);
  }
  const parts: string[] = [];
  if (accounts.length) parts.push(`账号（${formatBoundGroup(accounts)}）`);
  if (browsers.length) parts.push(`浏览器（${formatBoundGroup(browsers)}）`);
  return `还有${parts.join('和')}绑定了网络出口，请先到“虚拟机与网络”解除绑定`;
}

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

export function featureApi(store: StateStore, features: FeatureSettings['features'], opts: FeatureApiOptions = {}) {
  let writing = false;
  const topologyStore = opts.topologyStore ?? new TopologyStore(opts.home ?? cosyeeHome());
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
        if (id === 'engineV2') {
          const nextPlacement = placement ?? features.engineV2.placement.saved;
          if (!(enabled && nextPlacement === 'wsl2')) {
            let config;
            try {
              config = await topologyStore.read();
            } catch {
              throw new HttpError(409, '虚拟机与网络配置无法读取，已拒绝保存，请先恢复或处理 network-topology.json 后重试');
            }
            if (config.bindings.length > 0) {
              const labels = opts.resolveMemberLabels
                ? await opts.resolveMemberLabels().catch(() => new Map<string, string>())
                : new Map<string, string>();
              throw new HttpError(409, formatBindingsError(config.bindings, labels));
            }
          }
        }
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
