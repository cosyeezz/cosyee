import { describe, expect, it } from 'vitest';
import { DELEGATE_TOOL_NAME, DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { changeNotice, gateReason, PLAN_APPROVED_NOTE, stateNote, type Announced } from './claude/notices.js';

const base = (over: Partial<Announced> = {}): Announced => ({
  mode: 'native',
  deny: [],
  disabledAgents: [],
  delegatePromptSent: false,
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
    expect(changeNotice(s, s, { wireTools: null, delegatePrompt: 'PROMPT' })).toBeNull();
  });

  it('native → delegate 时根据 delegatePromptSent 决定是否附带 delegatePrompt', () => {
    const prev = base({ mode: 'native', delegatePromptSent: false });
    const next = base({ mode: 'delegate', delegatePromptSent: true });
    const withPrompt = changeNotice(prev, next, { wireTools: null, delegatePrompt: 'Use delegate wisely.' });
    expect(withPrompt).toBe(
      'Subagent setup changed: Agent and SendMessage are unavailable. ' +
        'For subagent work use mcp__cosyee__delegate (list agent types with mcp__cosyee__delegate_agents). ' +
        'Use delegate wisely.',
    );

    const alreadySent = changeNotice(
      base({ mode: 'native', delegatePromptSent: true }),
      next,
      { wireTools: null, delegatePrompt: 'Use delegate wisely.' },
    );
    expect(alreadySent).toBe(
      'Subagent setup changed: Agent and SendMessage are unavailable. ' +
        'For subagent work use mcp__cosyee__delegate (list agent types with mcp__cosyee__delegate_agents).',
    );
  });

  it('delegate → native 生成对应说明', () => {
    const msg = changeNotice(
      base({ mode: 'delegate', delegatePromptSent: true }),
      base({ mode: 'native', delegatePromptSent: true }),
      { wireTools: null, delegatePrompt: 'X' },
    );
    expect(msg).toBe('Subagent setup changed: mcp__cosyee__delegate tools are unavailable. Use the Agent tool for subagent work.');
  });

  it('通用工具 diff 排除子代理工具，且重新放开的工具不在 wire 上时不通知', () => {
    const prev = base({ deny: ['WebFetch', 'NotebookEdit', DELEGATE_TOOL_NAME, 'Agent'] });
    const next = base({ deny: ['Bash', 'Read', 'SendMessage'] });

    // wireTools 包含 WebFetch 但不含 NotebookEdit
    const msg = changeNotice(prev, next, {
      wireTools: new Set(['WebFetch', 'Bash', 'Read']),
      delegatePrompt: '',
    });
    expect(msg).toBe(
      'Disabled in this session: Bash, Read. Do not call them.\n' +
        'Available again: WebFetch.',
    );

    // wireTools 为 null 时所有重新放开的非子代理工具都会通知
    const msgAll = changeNotice(prev, next, { wireTools: null, delegatePrompt: '' });
    expect(msgAll).toBe(
      'Disabled in this session: Bash, Read. Do not call them.\n' +
        'Available again: WebFetch, NotebookEdit.',
    );
  });

  it('智能体开关变化按行输出；模式切换时不产生虚假的智能体增删通知', () => {
    const prev = base({ disabledAgents: ['Explore', 'Plan'] });
    const next = base({ disabledAgents: ['Plan', 'reviewer'] });
    const msg = changeNotice(prev, next, { wireTools: null, delegatePrompt: '' });
    expect(msg).toBe(
      'Subagent types disabled: reviewer.\n' +
        'Subagent types available again: Explore.',
    );

    const switched = changeNotice(
      base({ mode: 'native', disabledAgents: ['Explore'] }),
      base({ mode: 'delegate', disabledAgents: ['Plan'] }),
      { wireTools: null, delegatePrompt: '' },
    );
    expect(switched).toBe(
      'Subagent setup changed: Agent and SendMessage are unavailable. ' +
        'For subagent work use mcp__cosyee__delegate (list agent types with mcp__cosyee__delegate_agents).',
    );
  });
});

describe('gateReason', () => {
  it('delegate 模式下拦截原生子代理工具并给出替代工具，Task 显示为 Agent', () => {
    const s = base({ mode: 'delegate' });
    expect(gateReason('Agent', {}, s)).toBe('Agent is disabled in this session. Use mcp__cosyee__delegate instead.');
    expect(gateReason('Task', {}, s)).toBe('Agent is disabled in this session. Use mcp__cosyee__delegate instead.');
    expect(gateReason('SendMessage', {}, s)).toBe('SendMessage is disabled in this session. Use mcp__cosyee__delegate_send instead.');
    for (const t of NATIVE_SUBAGENT_TOOLS) {
      if (t === 'Agent' || t === 'SendMessage') continue;
      expect(gateReason(t, {}, s)).toBe(`${t} is disabled in this session.`);
    }
    expect(gateReason(DELEGATE_TOOL_NAME, {}, s)).toBeNull();
  });

  it('native 模式下拦截委派系列工具并给出替代工具', () => {
    const s = base({ mode: 'native', deny: [DELEGATE_TOOL_NAME] });
    expect(gateReason(DELEGATE_TOOL_NAME, {}, s)).toBe('mcp__cosyee__delegate is disabled in this session. Use Agent instead.');
    expect(gateReason('mcp__cosyee__delegate_send', {}, s)).toBe('mcp__cosyee__delegate_send is disabled in this session. Use SendMessage instead.');
    for (const t of DELEGATE_TOOL_NAMES) {
      if (t === DELEGATE_TOOL_NAME || t === 'mcp__cosyee__delegate_send') continue;
      expect(gateReason(t, {}, s)).toBe(`${t} is disabled in this session.`);
    }
    expect(gateReason('Agent', {}, s)).toBeNull();
  });

  it('deny 名单里的工具被拦截且无替代句', () => {
    const s = base({ mode: 'native', deny: ['WebFetch', 'Bash'] });
    expect(gateReason('WebFetch', {}, s)).toBe('WebFetch is disabled in this session.');
    expect(gateReason('Read', {}, s)).toBeNull();
  });

  it('native 模式下拦截被关闭的子代理类型（含 trim 与默认 general-purpose）', () => {
    const s = base({ mode: 'native', disabledAgents: ['Explore', 'general-purpose'] });
    expect(gateReason('Agent', { subagent_type: ' Explore ' }, s)).toBe('Agent(Explore) is disabled in this session.');
    expect(gateReason('Task', {}, s)).toBe('Agent(general-purpose) is disabled in this session.');
    expect(gateReason('Agent', { subagent_type: '   ' }, s)).toBe('Agent(general-purpose) is disabled in this session.');
    expect(gateReason('Agent', { subagent_type: 'Plan' }, s)).toBeNull();
  });
});

describe('stateNote', () => {
  it('无限制时返回 null', () => {
    expect(stateNote(base({ mode: 'native' }), new Set(['Agent', 'Bash']))).toBeNull();
    expect(stateNote(base({ mode: 'delegate' }), new Set([DELEGATE_TOOL_NAME, 'Bash']))).toBeNull();
  });

  it('按 wireTools 过滤模式说明与已停用工具，并包含已关闭的智能体', () => {
    const sDelegate = base({
      mode: 'delegate',
      deny: ['WebFetch', 'NotebookEdit', 'Agent'],
      disabledAgents: ['Explore', 'Plan'],
    });
    expect(stateNote(sDelegate, new Set(['Agent', 'WebFetch']))).toBe(
      'Subagents run through mcp__cosyee__delegate; Agent and SendMessage are unavailable.\n' +
        'Disabled in this session: WebFetch.\n' +
        'Subagent types disabled: Explore, Plan.',
    );

    const sNative = base({
      mode: 'native',
      deny: ['Bash', DELEGATE_TOOL_NAME],
      disabledAgents: [],
    });
    expect(stateNote(sNative, null)).toBe(
      'mcp__cosyee__delegate tools are unavailable; use the Agent tool for subagents.\n' +
        'Disabled in this session: Bash.',
    );
  });
});
