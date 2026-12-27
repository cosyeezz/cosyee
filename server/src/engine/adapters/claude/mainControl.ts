import { fault, type DriverSession } from '../../contract.js';
import { ClaudeSession } from './session.js';

type Json = Record<string, unknown>;

type ControlSession = { live?: DriverSession; start(): Promise<DriverSession> };

/** 直接返回原始 Promise，宿主在响应兑现时读取快照；未运行时同步回落。 */
export function claudeMainControl(session: ControlSession | undefined,
  subtype: string, extra: Json): Promise<Json | null> | null {
  switch (subtype) {
    case 'get_context_usage':
      return session?.live instanceof ClaudeSession ? session.live.rawContext() : null;
    case 'get_settings':
      return session?.live instanceof ClaudeSession ? session.live.rawSettings(extra.background === true) : null;
    case 'mcp_status':
      return session?.live instanceof ClaudeSession ? session.live.mcpStatus() : Promise.resolve({});
    case 'mcp_toggle': {
      if (typeof extra.serverName !== 'string' || !extra.serverName || typeof extra.enabled !== 'boolean') {
        throw fault('INVALID_ARGUMENT', 'MCP 开关参数不合法');
      }
      return toggleMcp(session, extra.serverName, extra.enabled);
    }
    case 'apply_flag_settings': {
      const settings = extra.settings;
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw fault('INVALID_ARGUMENT', '设置参数不合法');
      }
      if (!(session?.live instanceof ClaudeSession)) throw fault('SESSION_CLOSED', 'Claude 会话未运行');
      return session.live.applyFlagSettings(settings as Json);
    }
    case 'rename_session':
      // 命令行不认时抛错，由上层改为直接写进会话记录。
      if (session?.live instanceof ClaudeSession && typeof extra.title === 'string') return session.live.rename(extra.title).then(() => ({}));
      return null;
    default: return null;
  }
}

async function toggleMcp(session: ControlSession | undefined, serverName: string, enabled: boolean) {
  const live = session?.live ?? await session?.start();
  if (!(live instanceof ClaudeSession)) throw fault('UNSUPPORTED', '未提供此控制能力');
  return live.toggleMcp(serverName, enabled);
}
