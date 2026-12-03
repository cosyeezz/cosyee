// 会话配置的解析：服务端记下的配置 > 会话记录里最后一条 assistant 消息的模型 + 全局默认的其余字段 > 全局默认。
import { canonicalModel, type PermissionMode, type SessionConfig, type SessionSummary } from '@cosyee/shared';

/**
 * 打开一个会话时输入框应该显示的配置。
 * - 有服务端记录（上次发送 / 切换时记下的）：原样使用；
 * - 没有（旧会话）：模型取会话记录里最后一条 assistant 消息的模型（归一成菜单 id），思考强度等沿用全局默认；
 * - 都没有：全局默认。
 */
export function resolveSessionConfig(s: Pick<SessionSummary, 'config' | 'lastModel'> | null | undefined, defaults: SessionConfig): SessionConfig {
  if (s?.config) return { ...s.config };
  const model = canonicalModel(s?.lastModel);
  return model ? { ...defaults, model } : { ...defaults };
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
