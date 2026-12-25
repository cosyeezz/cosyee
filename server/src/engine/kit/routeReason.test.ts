import { expect, it } from 'vitest';
import type { SubagentConfig, SubagentRoute } from '@cosyee/shared';
import type { DelegateBackend } from '../../delegate/backend.js';
import type { RouteDeps } from '../../delegate/routes.js';
import { routeUnavailableReason, unavailableDelegateBackend } from './routeReason.js';

const route = (backend: 'claude' | 'agy') => ({ backend, group: backend, model: null, effort: null }) as SubagentRoute;
const down = (reason: string) => ({ available: () => false, availability: () => ({ ok: false, reason }) }) as unknown as DelegateBackend;
const deps: RouteDeps = {
  backendFor: id => id === 'claude' ? down('Claude 没登录') : id === 'agy' ? down('Agy 没装好') : null,
  accountsForGroup: () => ['one'],
  quota: () => null,
};
const reason = (own: SubagentRoute | null, def: SubagentRoute | null) => routeUnavailableReason(
  { delegate: { default: def, agents: own ? { verify: own } : {} } } as unknown as SubagentConfig, deps, 'verify');

it('没有可用路线时分别说明单独路线和默认路线的原因', () => {
  expect(reason(null, null)).toBe('未配置该角色的单独路线，默认路线不可用：还没有选择默认委派账号');
  expect(reason(null, route('claude'))).toBe('未配置该角色的单独路线，默认路线不可用：Claude 没登录');
  expect(reason(route('agy'), null)).toBe('该角色的单独路线不可用：Agy 没装好；且还没有选择默认委派账号');
  expect(reason(route('agy'), route('claude'))).toBe('该角色的单独路线不可用：Agy 没装好；默认路线也不可用：Claude 没登录');
});

it('占位后端只说明原因，不会真的派发', async () => {
  const backend = unavailableDelegateBackend('Claude 没登录');
  expect(backend.availability?.()).toEqual({ ok: false, reason: 'Claude 没登录' });
  await expect(backend.run({} as never)).rejects.toThrow('No delegate backend is available: Claude 没登录');
});
