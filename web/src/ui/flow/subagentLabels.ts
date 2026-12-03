// 子代理委派后端的显示名：独立小模块，避免 SubagentList 引用 SubagentStatsDock 时把 UsageBoard / ContextPanel.css 带进主包。
import type { DelegateBackendId } from '@cosyee/shared';

export const BACKEND_LABEL: Record<DelegateBackendId | 'remote', string> = {
  claude: 'Claude',
  agy: 'Antigravity',
  codex: 'Codex',
  codebuddy: 'CodeBuddy',
  dsh: 'DeepSeek',
  pi: 'Pi',
  kirocli: 'Kiro CLI',
  remote: '远端',
};
