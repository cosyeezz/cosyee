import { describe, expect, it } from 'vitest';
import { applyEvents, initState } from './reducer';

const user = (text: string) => ({ type: 'cosyee_user', text, at: 1 });
const start = (id: string) => ({
  type: 'assistant',
  message: { id: `m-${id}`, role: 'assistant', content: [{
    type: 'tool_use', id, name: 'AgentStart', input: { description: '查入口', prompt: '找代码', type: 'research' },
  }] },
});
const receipt = (id: string) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify({ session_id: `dlg_${id}`, task_id: 'task_1', status: 'accepted' }) }] },
});
const progress = (parent: string) => ({
  type: 'assistant', parent_tool_use_id: parent,
  message: { id: 'progress', role: 'assistant', content: [{ type: 'text', text: '接着查入口' }] },
});

describe('后台委派跨轮继续输出', () => {
  it('只按原始 AgentStart 调用编号找回，不串到同标题任务，不改早先的轮', () => {
    const s = applyEvents(initState(), [user('查入口'), start('A'), receipt('A'), start('B'), receipt('B'), user('继续'), progress('A')], 10);
    expect(s.turns[1].subagents).toHaveLength(1);
    expect(s.turns[1].subagents[0]).toMatchObject({ toolUseId: 'A', title: '查入口', status: 'running' });
    expect(JSON.stringify(s.turns[1].subagents[0].turn)).toContain('接着查入口');
    expect(JSON.stringify(s.turns[0])).not.toContain('接着查入口');
  });

  it('孤立的进度不创建子代理，也不进入主线程正文', () => {
    const s = applyEvents(initState(), [user('继续'), progress('unknown')], 10);
    expect(s.turns[0].subagents).toEqual([]);
    expect(s.turns[0].answer).toBe('');
  });
});
