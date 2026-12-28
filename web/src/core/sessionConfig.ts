import type { PermissionMode, SessionConfig, SessionSummary } from '@cosyee/shared';

/** 历史模型和账号默认值由服务端统一解析，网页不再推测。 */
export function resolveSessionConfig(s: Pick<SessionSummary, 'config' | 'lastModel'> | null | undefined, defaults: SessionConfig): SessionConfig {
  return { ...(s?.config ?? defaults) };
}

/**
 * 收到服务端 { t:'mode' } 推送时更新本地配置缓存：
 * - 命中当前会话：更新缓存并返回新的当前配置（不回发 t:'config'，避免多余往返）；已是同一模式时返回 null；
 * - 非当前会话：若缓存里已有该会话的配置则更新其 permissionMode，返回 null。
 */
export function applyServerMode(
  msg: { sessionId: string; permissionMode: PermissionMode },
  currentSessionId: string | null,
  currentConfig: SessionConfig,
  cache: Map<string, SessionConfig>,
): SessionConfig | null {
  if (msg.sessionId === currentSessionId) {
    if (currentConfig.permissionMode === msg.permissionMode) {
      const cached = cache.get(msg.sessionId);
      if (cached && cached.permissionMode !== msg.permissionMode) {
        cache.set(msg.sessionId, { ...cached, permissionMode: msg.permissionMode });
      }
      return null;
    }
    const next: SessionConfig = { ...currentConfig, permissionMode: msg.permissionMode };
    cache.set(msg.sessionId, next);
    return next;
  }
  const prev = cache.get(msg.sessionId);
  if (prev && prev.permissionMode !== msg.permissionMode) {
    cache.set(msg.sessionId, { ...prev, permissionMode: msg.permissionMode });
  }
  return null;
}
