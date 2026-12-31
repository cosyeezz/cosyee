import { describe, expect, it } from 'vitest';
import { mailboxArgs } from './agentRoute.js';

const task = { description: '核验', prompt: '检查接口' };
const independent = { ...task, mode: 'independent' };
const append = { session_id: 'ordinary', message: '补充' };

describe('Agent 工具的信箱边界', () => {
  it('只有显式独立启动才创建普通会话，保留显式资源绑定', () => {
    const binding = { machine: 'local', engine: 'pi', model: 'exact', account_id: 'one', cwd: '/test' };
    expect(mailboxArgs('AgentStart', { ...independent, ...binding })).toEqual({ message: task.prompt, ...binding });
    expect(mailboxArgs('AgentStart', { ...task, type: 'research' })).toBeUndefined();
    expect(mailboxArgs('AgentAppend', { ...append, mode: 'queue' })).toEqual({ ...append, mode: 'queue' });
    expect(mailboxArgs('AgentAppend', { ...append, session_id: 'dlg_123' })).toBeUndefined();
    expect(mailboxArgs('AgentCancel', append)).toBeUndefined();
  });
  it.each([
    ['AgentAppend', { message: 'missing target' }], ['AgentAppend', { ...append, session_id: ' ' }],
    ['AgentAppend', { ...append, session_id: ' dlg_123' }], ['AgentAppend', { ...append, mode: 'unknown' }],
    ['AgentAppend', { ...append, session_id: 'dlg_123', machine: 'elsewhere' }],
    ['AgentAppend', { ...append, task_id: 'T1' }], ['AgentAppend', { ...append, cwd: '/tmp' }],
    ['AgentStart', { ...independent, session_id: 'ordinary' }], ['AgentStart', { ...independent, type: 'research' }],
    ['AgentStart', { ...independent, run_in_background: false }], ['AgentStart', { ...task, mode: 'sync' }],
    ['AgentStart', { ...independent, machine: ' ' }], ['AgentStart', { ...independent, prompt: '' }],
  ] as const)('拒绝 %s 错误路由和额外参数 %j', (name, args) => {
    expect(() => mailboxArgs(name, args)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});
