import type { PromptUnit } from '../service.js';

const tokens = "this delegate's context has grown past {{LIMIT}} tokens";
const time = 'this delegate has been running for more than {{DURATION}}';
const current = 'current tool: {{SUMMARY}} (running {{RUNNING}})';
const reminder = [
  'Progress reminder: {{REASON}}. It is still running and has not been interrupted, so there is no result yet.',
  'If it needs a change of course, use AgentAppend to redirect it or AgentCancel to request cancellation (use the session_id and task_id above); otherwise do nothing, and you will be notified when it finishes.',
];

export const PROGRESS_DEFAULT = [
  '<!-- section: reason-tokens -->', tokens,
  '<!-- section: reason-time -->', time,
  '<!-- section: current-tool -->', current,
  '<!-- section: reminder -->', ...reminder,
].join('\n');

const progress = (reason: string) => reminder.join(' ').replace('{{REASON}}', reason);

export const delegateEvents: PromptUnit = {
  format: 1, id: 'delegate-events', version: 2,
  entries: [
    { key: 'steer', event: 'delegate-events/steer', at: 'task', audience: 'child', order: 10,
      text: '(Your previous turn was interrupted to deliver this message from the coordinator. Take it into account and continue the task.)' },
    { key: 'restart-error', event: 'delegate-events/restart-error', at: 'result', audience: 'main', order: 10,
      text: 'Interrupted because the service restarted' },
    { key: 'restart-skill-error', event: 'delegate-events/restart-skill-error', at: 'notice', audience: 'main', order: 10,
      text: '重启恢复失败：委派技能不可用或依赖缺失，未启动委派。' },
    { key: 'restart-notify', event: 'delegate-events/restart-notify', at: 'notice', audience: 'main', order: 10,
      text: 'The delegate was interrupted because the service restarted. Check what it already changed, then use AgentAppend if needed.' },
    { key: 'restart-resume', event: 'delegate-events/restart-resume', at: 'resume', audience: 'child', order: 10,
      text: '服务重启打断了执行，请检查当前进度并从中断处继续完成原任务。' },
    { key: 'continuation', event: 'delegate-events/continuation', at: 'resume', audience: 'child', order: 10,
      text: '上次执行因{{fact:reason}}中断，请先检查当前进度，再从中断处继续完成原任务。', vars: { 'fact:reason': 'string' } },
    { key: 'draining', event: 'delegate-events/draining', at: 'result', audience: 'main', order: 10,
      text: '服务即将重启，重启后再试。' },
    { key: 'wrapping', event: 'delegate-events/wrapping', at: 'result', audience: 'main', order: 10,
      text: '主会话正在交接，请勿新建、续跑或追加委派。' },
    { key: 'progress-tokens', event: 'delegate-events/progress-tokens', at: 'notice', audience: 'main', order: 10,
      text: progress(tokens.replace('{{LIMIT}}', '{{fact:limit}}')), vars: { 'fact:limit': 'number' } },
    { key: 'progress-time', event: 'delegate-events/progress-time', at: 'notice', audience: 'main', order: 10,
      text: progress(time.replace('{{DURATION}}', '{{fact:duration}}')), vars: { 'fact:duration': 'string' } },
    { key: 'progress-current', event: 'delegate-events/progress-current', at: 'notice', audience: 'main', order: 10,
      text: current.replace('{{SUMMARY}}', '{{fact:summary}}').replace('{{RUNNING}}', '{{fact:running}}'), vars: { 'fact:summary': 'string', 'fact:running': 'string' } },
    { key: 'slot-released', event: 'delegate-events/slot-released', at: 'notice', audience: 'main', order: 10,
      text: '委派已释放名额，如有可独立推进的工作，可按授权继续并行。' },
  ],
};
