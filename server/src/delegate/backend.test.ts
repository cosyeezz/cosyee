import { describe, expect, it } from 'vitest';
import { BROWSER_CALLER_ENV } from '../browser/caller.js';
import { stripInheritedIdentity, taskIdentityEnv } from './backend.js';

describe('stripInheritedIdentity / taskIdentityEnv', () => {
  it('剥离继承的 COSYEE_TASK_ID / COSYEE_SESSION_ID / COSYEE_BROWSER_CALLER（大小写不敏感）且不修改原对象', () => {
    const src: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      COSYEE_TASK_ID: 'parent-task',
      COSYEE_SESSION_ID: 'parent-sess',
      [BROWSER_CALLER_ENV]: 'parent-caller',
      cosyee_task_id: 'lower-task',
      OTHER_VAR: 'keep',
    };
    const cleaned = stripInheritedIdentity(src);
    expect(cleaned).toEqual({ PATH: '/usr/bin', OTHER_VAR: 'keep' });
    expect(cleaned).not.toBe(src);
    // 原对象未被改动
    expect(src.COSYEE_TASK_ID).toBe('parent-task');
    expect(src.COSYEE_SESSION_ID).toBe('parent-sess');
    expect(src[BROWSER_CALLER_ENV]).toBe('parent-caller');
  });

  it('taskIdentityEnv 仅在传入对应字段时注入', () => {
    expect(taskIdentityEnv({})).toEqual({});
    expect(taskIdentityEnv({ parentSessionId: 's1' })).toEqual({ COSYEE_SESSION_ID: 's1' });
    expect(taskIdentityEnv({ taskId: 't1' })).toEqual({ COSYEE_TASK_ID: 't1' });
    expect(taskIdentityEnv({ parentSessionId: 's1', taskId: 't1' })).toEqual({
      COSYEE_SESSION_ID: 's1',
      COSYEE_TASK_ID: 't1',
    });
  });
});
