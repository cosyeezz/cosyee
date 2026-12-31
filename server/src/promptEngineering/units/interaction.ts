import type { PromptUnit } from '../service.js';

export const interaction: PromptUnit = {
  id: 'interaction', format: 1, version: 1,
  entries: [
    { key: 'ask', event: 'engine-tools', at: 'system', audience: 'main', order: 10, optional: true,
      text: '用 {{tool:AskUserQuestion}} 提问。', vars: { 'tool:AskUserQuestion': 'string' } },
    { key: 'wait', event: 'engine-tools', at: 'system', audience: 'main', order: 20,
      text: '工具返回等待用户回应时，结束本轮，收到下一轮结果后再继续。' },
    { key: 'skills', event: 'visible-skills', at: 'system', audience: 'main', order: 30, optional: true,
      text: '【可用技能】调用 {{tool:Skill}} 工具，传入完整技能名 skill 获取正文。', vars: { 'tool:Skill': 'string' } },
    { key: 'memory', event: 'interaction/memory', at: 'system', audience: 'main', order: 40,
      text: '【自动记忆】{{fact:path}}', vars: { 'fact:path': 'string' } },
  ],
};

export const collaboration: PromptUnit = {
  id: 'collaboration', format: 1, version: 1,
  entries: [
    { key: 'peer', event: 'collaboration/peer', at: 'system', audience: 'main', order: 10,
      text: '本会话的消息来自 {{fact:machine}} 上的 agent 委派，不是本机用户直接输入；你每一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。',
      vars: { 'fact:machine': 'string' } },
    ...(['accepted', 'pi-accepted'] as const).map(key => ({ key, event: `collaboration/${key}`,
      at: 'notice' as const, audience: 'main' as const, order: 20,
      text: `⟦${key === 'pi-accepted' ? 'Pi ' : ''}新建会话请求已受理｜消息 id: {{fact:message}}｜目标 sessionId: {{fact:session}}｜仅确认首条消息已受理，不代表运行成功⟧`,
      vars: { 'fact:message': 'string' as const, 'fact:session': 'string' as const } })),
  ],
};
