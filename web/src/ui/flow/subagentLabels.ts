// 子代理委派后端的显示名：独立小模块，避免 SubagentList 引用 SubagentStatsDock 时把 UsageBoard / ContextPanel.css 带进主包。
import { DELEGATE_LABELS, type DelegateBackendId } from '@cosyee/shared';

export const BACKEND_LABEL: Record<DelegateBackendId | 'remote', string> = {
  ...DELEGATE_LABELS,
  remote: '远端',
};
