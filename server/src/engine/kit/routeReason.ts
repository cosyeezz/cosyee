// 没有可用委派路线时的原因与占位后端。
import { type SubagentConfig } from '@cosyee/shared';
import type { DelegateBackend } from '../../delegate/backend.js';
import { ownRouteAvailability, routeAvailability, type RouteDeps } from '../../delegate/routes.js';

/** 新建派发无可用路线时给主代理的具体原因（与 Claude 主会话文案保持一致）。 */
export function routeUnavailableReason(cfg: SubagentConfig, deps: RouteDeps, agentName: string): string {
  const own = cfg.delegate.agents?.[agentName];
  const def = cfg.delegate.default;
  const defReason = def
    ? routeAvailability(def, deps).reason ?? '默认路线不可用'
    : '还没有选择默认委派账号';
  if (!own) return `未配置该角色的单独路线，默认路线不可用：${defReason}`;
  const ownReason = ownRouteAvailability(own, deps).reason ?? '路线不可用';
  return `该角色的单独路线不可用：${ownReason}${def ? `；默认路线也不可用：${defReason}` : `；且${defReason}`}`;
}

/** 无可用路线时的占位后端：只让只读管理与已有任务照常走 ctx，不会被当作实际派发后端。 */
export function unavailableDelegateBackend(reason: string): DelegateBackend {
  const fail = () => {
    throw new Error(`No delegate backend is available: ${reason}`);
  };
  return {
    id: 'unavailable' as DelegateBackend['id'],
    label: '委派',
    available: () => false,
    availability: () => ({ ok: false, reason }),
    models: async () => fail(),
    cachedModels: () => null,
    run: async () => fail(),
  };
}
