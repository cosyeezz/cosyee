import type { SessionConfig, SessionSummary } from '@cosyee/shared';

/** 旧快照可能携带已停用的模式，不能随草稿、默认值或新会话发送。 */
export function withoutPermissionMode(config: SessionConfig): SessionConfig {
  const { permissionMode: _, ...rest } = config;
  return rest;
}

/** 历史模型和账号默认值由服务端统一解析，网页不再推测。 */
export function resolveSessionConfig(s: Pick<SessionSummary, 'config' | 'lastModel'> | null | undefined, defaults: SessionConfig): SessionConfig {
  return withoutPermissionMode(s?.config ?? defaults);
}
