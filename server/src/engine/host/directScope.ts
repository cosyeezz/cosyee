import { AsyncLocalStorage } from 'node:async_hooks';
import type { DelegateBackendId } from '@cosyee/shared';
import { isBackendDirect } from '../../proxy/env.js';

export type DirectOrigin = 'delegate' | 'automation' | 'text' | 'chat';

export interface DirectScope {
  origin: Exclude<DirectOrigin, 'chat'>;
  backend?: DelegateBackendId;
}

/** 文本服务允许直连的后端：与旧路径一致，Claude 与 Pi 的文本链路始终走代理。 */
const TEXT_DIRECT_BACKENDS: ReadonlySet<DelegateBackendId> = new Set([
  'codex',
  'agy',
  'codebuddy',
  'dsh',
  'kirocli',
]);

const storage = new AsyncLocalStorage<DirectScope | undefined>();

export function currentDirectScope(): DirectScope | undefined {
  return storage.getStore();
}

export function withDirectScope<T>(scope: DirectScope, fn: () => T): T {
  return storage.run(scope, fn);
}

export function withoutDirectScope<T>(fn: () => T): T {
  return storage.run(undefined, fn);
}

export function shouldSpawnDirect(backend: DelegateBackendId, origin: DirectOrigin): boolean {
  if (origin === 'chat') return false;
  if (origin === 'text' && !TEXT_DIRECT_BACKENDS.has(backend)) return false;
  return isBackendDirect(backend);
}

/** 按当前直连上下文与后端统一求来源和直连判定，供 localSpawn 与 CodexPool 分组键共用。 */
export function resolveSpawnDirect(
  backend: DelegateBackendId,
  opts?: { forceChat?: boolean; fallbackOrigin?: DirectOrigin },
): { origin: DirectOrigin; direct: boolean } {
  if (opts?.forceChat) return { origin: 'chat', direct: false };
  const scope = storage.getStore();
  const origin: DirectOrigin = scope && (!scope.backend || scope.backend === backend)
    ? scope.origin
    : opts?.fallbackOrigin ?? 'chat';
  return { origin, direct: shouldSpawnDirect(backend, origin) };
}
