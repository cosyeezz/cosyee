import type { ContextWindowSource, MainEngineId, OptionalCap } from '@cosyee/shared';

export const CLAUDE_CONTROL_REQUESTS = [
  'apply_flag_settings', 'get_context_usage', 'get_settings', 'mcp_status', 'mcp_toggle', 'rename_session',
] as const;
const standardControls = ['get_context_usage', 'get_settings', 'rename_session'] as const;
const standardWindows = ['measured', 'catalog'] as const;
const common = ['steer', 'fork', 'compact', 'images', 'ask', 'plan', 'effort', 'quota', 'login'] as const;
const acp = ['compact', 'ask', 'plan', 'effort', 'login', 'background'] as const;

interface Declaration {
  optional: readonly OptionalCap[];
  rewindMode?: 'native' | 'fork';
  compact: 'native' | 'host';
  controls: readonly string[];
  triggerWindowSources: readonly ContextWindowSource[];
}

// 只放静态声明。登录、额度和禁用原因仍由适配器按实际注入的服务决定。
export const ADAPTER_DECLARATIONS: Record<MainEngineId, Declaration> = {
  claude: {
    optional: ['steer', 'rewind', 'fork', 'compact', 'images', 'ask', 'plan', 'effort', 'quota', 'login', 'subagents'],
    rewindMode: 'native', compact: 'native', controls: CLAUDE_CONTROL_REQUESTS, triggerWindowSources: standardWindows,
  },
  agy: {
    optional: common, compact: 'host', controls: standardControls, triggerWindowSources: ['measured', 'catalog', 'inferred'],
  },
  codex: {
    optional: [...common, 'rewind'], rewindMode: 'native', compact: 'host', controls: standardControls, triggerWindowSources: ['measured'],
  },
  pi: {
    optional: ['compact', 'images', 'steer', 'rewind', 'fork', 'ask', 'plan', 'effort', 'login'],
    rewindMode: 'fork', compact: 'native', controls: standardControls, triggerWindowSources: standardWindows,
  },
  codebuddy: { optional: acp, compact: 'native', controls: standardControls, triggerWindowSources: standardWindows },
  dsh: { optional: acp, compact: 'native', controls: standardControls, triggerWindowSources: standardWindows },
  kirocli: {
    optional: ['compact', 'ask', 'plan', 'login', 'background'],
    compact: 'native', controls: standardControls, triggerWindowSources: standardWindows,
  },
};
