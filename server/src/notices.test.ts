import { describe, expect, it } from 'vitest';
import { DELEGATE_TOOL_NAME, NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { changeNotice, gateReason, PLAN_APPROVED_NOTE, stateNote, type Announced } from './claude/notices.js';

const base = (over: Partial<Announced> = {}): Announced => ({
  deny: [],
  disabledAgents: [],
  ...over,
});

describe('PLAN_APPROVED_NOTE', () => {
  it('内容准确且不含品牌名', () => {
    expect(PLAN_APPROVED_NOTE).toBe('The plan was approved. Permission mode is now auto: you can edit files and run commands.');
    expect(PLAN_APPROVED_NOTE.toLowerCase()).not.toContain('cosyee');
  });
});

describe('changeNotice', () => {
  it('无可见变化时返回 null', () => {
    const s = base({ deny: ['WebFetch'], disabledAgents: ['Explore'] });
    expect(changeNotice(s, s, { wireTools: null })).toBeNull();
  });

  it('通用工具 diff 排除子代理工具，且重新放开的工具不在 wire 上时不通知', () => {
    const prev = base({ deny: ['WebFetch', 'NotebookEdit', DELEGATE_TOOL_NAME, 'Agent'] });
    const next = base({ deny: ['Bash', 'Read', 'SendMessage'] });

    // wireTools 包含 WebFetch 但不含 NotebookEdit
    const msg = changeNotice(prev, next, { wireTools: new Set(['WebFetch', 'Bash', 'Read']) });
    expect(msg).toBe(
      'Disabled in this session: Bash, Read. Do not call them.\n' +
        'Available again: WebFetch.',
    );

    // wireTools 为 null 时所有重新放开的非子代理工具都会通知
    const msgAll = changeNotice(prev, next, { wireTools: null });
    expect(msgAll).toBe(
      'Disabled in this session: Bash, Read. Do not call them.\n' +
        'Available again: WebFetch, NotebookEdit.',
    );
  });

  it('智能体开关变化按行输出', () => {
    const prev = base({ disabledAgents: ['Explore', 'Plan'] });
    const next = base({ disabledAgents: ['Plan', 'reviewer'] });
    const msg = changeNotice(prev, next, { wireTools: null });
    expect(msg).toBe(
      'Subagent types disabled: reviewer.\n' +
        'Subagent types available again: Explore.',
    );
  });
});

describe('gateReason', () => {
  it('始终拦截原生子代理工具并给出委派替代工具，Task 显示为 Agent', () => {
    const s = base();
    expect(gateReason('Agent', {}, s)).toBe('Agent is disabled in this session. Use mcp__cosyee__delegate instead.');
    expect(gateReason('Task', {}, s)).toBe('Agent is disabled in this session. Use mcp__cosyee__delegate instead.');
    expect(gateReason('SendMessage', {}, s)).toBe('SendMessage is disabled in this session. Use mcp__cosyee__delegate_send instead.');
    for (const t of NATIVE_SUBAGENT_TOOLS) {
      if (t === 'Agent' || t === 'Task' || t === 'SendMessage') continue;
      expect(gateReason(t, {}, s)).toBe(`${t} is disabled in this session.`);
    }
    expect(gateReason('ListPeers', {}, s)).toBe('ListPeers is disabled in this session.');
    expect(gateReason(DELEGATE_TOOL_NAME, {}, s)).toBeNull();
    expect(gateReason(DELEGATE_TOOL_NAME, {}, base({ deny: [DELEGATE_TOOL_NAME] }))).toBe(
      'mcp__cosyee__delegate is disabled in this session.',
    );
  });

  it('deny 名单里的工具被拦截且无替代句', () => {
    const s = base({ deny: ['WebFetch', 'Bash'] });
    expect(gateReason('WebFetch', {}, s)).toBe('WebFetch is disabled in this session.');
    expect(gateReason('Read', {}, s)).toBeNull();
  });
});

describe('stateNote', () => {
  it('无限制且 wire 上没有原生子代理工具时返回 null', () => {
    expect(stateNote(base(), new Set([DELEGATE_TOOL_NAME, 'Bash']))).toBeNull();
    expect(stateNote(base(), new Set(['Agent', 'Bash']))).toBe(
      'Subagents run through mcp__cosyee__delegate; Agent and SendMessage are unavailable.',
    );
  });

  it('按 wireTools 过滤已停用工具，并包含已关闭的委派角色', () => {
    const s = base({
      deny: ['WebFetch', 'NotebookEdit', 'Agent'],
      disabledAgents: ['Explore', 'Plan'],
    });
    expect(stateNote(s, new Set(['Agent', 'WebFetch']))).toBe(
      'Subagents run through mcp__cosyee__delegate; Agent and SendMessage are unavailable.\n' +
        'Disabled in this session: WebFetch.\n' +
        'Subagent types disabled: Explore, Plan.',
    );

    expect(stateNote(base({ deny: ['Bash'] }), null)).toBe(
      'Subagents run through mcp__cosyee__delegate; Agent and SendMessage are unavailable.\n' +
        'Disabled in this session: Bash.',
    );
  });

  it('用户停用 delegate 时说明委派工具不可用', () => {
    expect(stateNote(base({ deny: ['Bash', DELEGATE_TOOL_NAME] }), null)).toBe(
      'mcp__cosyee__delegate tools are disabled in this session.\n' +
        'Disabled in this session: Bash.',
    );
  });
});
