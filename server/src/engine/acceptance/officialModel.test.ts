import { expect, it } from 'vitest';
import { formatDelegateNotification } from '@cosyee/shared';
import { modelStep } from './officialModel.js';

const request = { role: 'user', content: 'ACCEPT:dispatch' };
const accepted = { status: 'accepted', session_id: 'dlg_1', task_id: 'task_1' };

it('Pi 使用实际注册的 AgentStart，回执只表示受理', () => {
  const tools = [{ function: { name: 'AgentStart' } }];
  const step = modelStep({ messages: [request], tools }, true);
  expect(step.name).toBe('AgentStart');
  expect(JSON.parse(step.args!)).toEqual({ type: 'implement', description: 'dispatch', prompt: 'ACCEPT:child' });
  const result = { role: 'tool', content: JSON.stringify(accepted) };
  expect(modelStep({ messages: [request, result] }, true)).toMatchObject({ key: 'pi:dispatch:result', accepted });
  expect(() => modelStep({ messages: [request, { ...result, content: 'reply-child' }] }, true)).toThrow('受理回执');
});

it('拒绝不属于当前引擎的名称及重复登记', () => {
  const ns = { name: 'mcp__cosyee', tools: [{ name: 'AgentStart' }] };
  const full = { name: 'mcp__cosyee__AgentStart' };
  const bare = { function: { name: 'AgentStart' } };
  for (const tools of [[ns], [{ function: full }], [bare, bare], []]) {
    expect(() => modelStep({ messages: [request], tools }, true)).toThrow('登记缺失或重复');
  }
  for (const tools of [[{ name: 'AgentStart' }], [{ name: 'mcp_cosyee_AgentStart' }], [{ name: 'cosyee.AgentStart' }], [ns, full], [full, full]]) {
    expect(() => modelStep({ input: [request], tools }, false)).toThrow('登记缺失或重复');
  }
});

it('Codex 保留命名空间或完整注册名', () => {
  const input = [{ role: 'user', content: [{ type: 'input_text', text: 'ACCEPT:busy' }] }];
  const tools = [{ name: 'mcp__cosyee', tools: [{ name: 'AgentStart' }] }];
  const step = modelStep({ input, tools }, false);
  expect(step).toMatchObject({ namespace: 'mcp__cosyee', name: 'AgentStart' });
  expect(JSON.parse(step.args!).prompt).toBe('ACCEPT:hold-child');
  expect(modelStep({ input, tools: [{ name: 'mcp__cosyee__AgentStart' }] }, false).name).toBe('mcp__cosyee__AgentStart');
  const result = { type: 'function_call_output', output: JSON.stringify({ content: [{ text: JSON.stringify(accepted) }] }) };
  expect(modelStep({ input: [...input, result] }, false)).toMatchObject({ key: 'codex:busy:result', accepted });
});

it.each(['done', 'stopped'] as const)('追加通知 %s 不重放旧派单，后续用户轮正常', status => {
  const description = status === 'done' ? 'dispatch' : 'busy';
  const text = formatDelegateNotification({ status, description, conversationId: 'dlg_1', taskId: 'task_1',
    resultId: 'result_1', toolUseId: 'call_1', result: 'reply-child' });
  const input = [request, { role: 'user', content: [{ type: 'input_text', text }] }];
  const step = modelStep({ input }, false);
  expect(step).toMatchObject({ key: `codex:${description}:notice`, notice: { status, taskId: 'task_1' } });
  expect(step.name).toBeUndefined();
  expect(modelStep({ messages: [...input, { role: 'user', content: 'ACCEPT:follow' }] }, true).key).toBe('pi:follow');
});
