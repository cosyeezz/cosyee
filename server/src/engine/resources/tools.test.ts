import { describe, expect, it } from 'vitest';
import { toolAllowed } from './tools.js';

describe('toolAllowed', () => {
  it('无人值守优先级高于锁定：锁定项属于 ask/plan 类别时仍被拒绝', () => {
    expect(toolAllowed({ unattended: true }, 'ExitPlanMode')).toBe(false);
    expect(toolAllowed({ unattended: true }, 'AskUserQuestion', 'ask', true)).toBe(false);
    expect(toolAllowed({ unattended: true }, 'EnterPlanMode', 'plan', true)).toBe(false);
    // 非 ask/plan 的锁定项不受 unattended 拦截
    expect(toolAllowed({ unattended: true }, 'Skill')).toBe(true);
  });

  it('only 白名单优先级高于锁定', () => {
    expect(toolAllowed({ only: ['Read'] }, 'Skill', 'other', true)).toBe(false);
    expect(toolAllowed({ only: ['Skill'] }, 'Skill', 'other', true)).toBe(true);
  });

  it('按名停用和类别停用不能关掉锁定项', () => {
    // 默认锁定工具（Skill / ExitPlanMode / Write / delegate_send）
    expect(toolAllowed({ disable: ['Skill', 'ExitPlanMode'] }, 'Skill')).toBe(true);
    expect(toolAllowed({ disable: ['ExitPlanMode'], disableCategories: ['plan'] }, 'ExitPlanMode')).toBe(true);
    expect(toolAllowed({ disable: ['Write'], disableCategories: ['edit'] }, 'Write')).toBe(true);
    expect(toolAllowed({ disable: ['delegate'] }, 'mcp__cosyee__delegate_send')).toBe(true);
    // 显式 locked=true 时，即使在 disable 或 disableCategories 中仍放行
    expect(toolAllowed({ disable: ['NotebookEdit'], disableCategories: ['edit'] }, 'NotebookEdit', 'edit', true)).toBe(true);
  });

  it('编辑类禁用拦住未锁定编辑工具，按名停用支持规范名与未锁定 delegate 联动', () => {
    expect(toolAllowed({ disableCategories: ['edit'] }, 'NotebookEdit')).toBe(false);
    expect(toolAllowed({ disableCategories: ['edit'] }, 'Write', 'edit', false)).toBe(false);
    expect(toolAllowed({ disableCategories: ['edit'] }, 'Read', 'read', false)).toBe(true);

    expect(toolAllowed({ disable: ['vault_save'] }, 'mcp__cosyee__vault_save')).toBe(false);
    expect(toolAllowed({ disable: ['delegate'] }, 'mcp__cosyee__delegate_send', 'agent', false)).toBe(false);
    expect(toolAllowed({ disable: ['delegate'] }, 'mcp__cosyee__delegate_stop', 'agent', false)).toBe(false);
  });
});
