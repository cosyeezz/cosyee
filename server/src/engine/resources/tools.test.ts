import { describe, expect, it } from 'vitest';
import { testSessionSpec } from '../testing/specFixture.js';
import { hostToolPolicy, toolAllowed, toolCategory } from './tools.js';

describe('toolAllowed', () => {
  it('残余原生与宿主计划工具即使被锁定、列入白名单也拒绝', () => {
    for (const id of ['ExitPlanMode', 'enter_plan_mode', 'mcp__cosyee__ExitPlanMode', 'cosyee.EnterPlanMode', 'submit_plan', 'update_plan']) {
      expect(toolAllowed({ only: [id] }, id, 'other', true)).toBe(false);
    }
    expect(toolAllowed({}, 'mcp__other__update_plan')).toBe(true);
  });

  it('无人值守优先级高于锁定：锁定项属于 ask 类别时仍被拒绝', () => {
    expect(toolAllowed({ unattended: true }, 'AskUserQuestion', 'ask', true)).toBe(false);
    // 非 ask 的锁定项不受 unattended 拦截
    expect(toolAllowed({ unattended: true }, 'Skill')).toBe(true);
  });

  it('only 白名单优先级高于锁定', () => {
    expect(toolAllowed({ only: ['Read'] }, 'Skill', 'other', true)).toBe(false);
    expect(toolAllowed({ only: ['Skill'] }, 'Skill', 'other', true)).toBe(true);
  });

  it('按名停用和类别停用不能关掉锁定项', () => {
    // 默认锁定工具（Skill / Write / delegate_send）
    expect(toolAllowed({ disable: ['Skill'] }, 'Skill')).toBe(true);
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

  it('桥接工具按裸名停用同样生效，锁定项除外', () => {
    expect(toolAllowed({ disable: ['custom_tool'] }, 'mcp__cosyee__custom_tool', 'agent', false, 'custom_tool')).toBe(false);
    expect(toolAllowed({ disable: ['custom_tool'] }, 'mcp__cosyee__custom_tool', 'agent', true, 'custom_tool')).toBe(true);
    expect(toolAllowed({ disable: ['custom_tool'] }, 'mcp__cosyee__other_tool', 'agent', false, 'other_tool')).toBe(true);
  });
});

it('Kiro 原生提问归提问类，外部服务的同名工具仍归其他', () => {
  expect(toolCategory('ask_user_question')).toBe('ask');
  expect(toolCategory('mcp__ext__ask_user_question')).toBe('other');
  expect(toolAllowed({ unattended: true }, 'mcp__ext__ask_user_question')).toBe(true);
  expect(toolAllowed({ disableCategories: ['other'] }, 'mcp__ext__ask_user_question')).toBe(false);
});

it('宿主工具策略：临时会话一律清空限定名单，持久会话保留调用方的限定', () => {
  const only = (ephemeral: boolean) =>
    hostToolPolicy(testSessionSpec('codex', 'chat', { ephemeral }), { only: ['Read'] }, [], []).only;
  expect(only(true)).toEqual([]);
  expect(only(false)).toEqual(['Read']);
});
