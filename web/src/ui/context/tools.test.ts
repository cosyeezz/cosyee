import { describe, expect, it } from 'vitest';
import type { Step, Turn } from '@cosyee/shared';
import { callsOf, groupToolRows, sessionSkillCallCounts, sessionToolCallCounts, skillCallCounts, skillCallsOf, toolCallCounts, toolLabel, toolRows, totalCallsOf, totalSkillCallsOf } from './tools';

describe('toolRows', () => {
  it('只读工具不合并停用名单，也不标记同名工具为停用', () => {
    expect(toolRows(['Read'], ['Read', 'Bash'], false)).toEqual([{ name: 'Read', enabled: true }]);
  });

  it('Cosyee 自带的 mcp__cosyee__* 工具与命名空间展开的外部 MCP 工具都归到工具列表，并支持连字符工具名', () => {
    expect(
      toolRows(
        ['Bash', 'AgentStart', 'mcp__ext__alpha', 'my-tool'],
        ['mcp__cosyee__other', 'mcp__ext-srv__run-cmd'],
      ),
    ).toEqual([
      { name: 'Bash', enabled: true },
      { name: 'mcp__cosyee__AgentStart', enabled: true },
      { name: 'mcp__ext__alpha', enabled: true },
      { name: 'my-tool', enabled: true },
      { name: 'mcp__cosyee__other', enabled: false },
      { name: 'mcp__ext-srv__run-cmd', enabled: false },
    ]);
  });

  it('五个工具独立列出，仅停用 AgentResult', () => {
    expect(
      toolRows(
        [
          'Bash',
          'mcp__cosyee__AgentStart',
          'mcp__cosyee__AgentAppend',
          'mcp__cosyee__AgentCancel',
          'mcp__cosyee__AgentResult',
          'mcp__cosyee__AgentList',
        ],
        ['AgentResult'],
      ),
    ).toEqual([
      { name: 'Bash', enabled: true },
      { name: 'mcp__cosyee__AgentStart', enabled: true },
      { name: 'mcp__cosyee__AgentAppend', enabled: true },
      { name: 'mcp__cosyee__AgentCancel', enabled: true },
      { name: 'mcp__cosyee__AgentResult', enabled: false },
      { name: 'mcp__cosyee__AgentList', enabled: true },
    ]);
  });

  it('init 工具在前、仅停用的在后；去重；保留合法外部 MCP 名并排除非法名字', () => {
    expect(
      toolRows(['Bash', 'mcp__a__b', 'Read', 'Bash', 'bad name', 'mcp__bad'], ['Read', 'Notebook', 'mcp__x__y', 'Notebook', '']),
    ).toEqual([
      { name: 'Bash', enabled: true },
      { name: 'mcp__a__b', enabled: true },
      { name: 'Read', enabled: false },
      { name: 'Notebook', enabled: false },
      { name: 'mcp__x__y', enabled: false },
    ]);
  });
  it('入参缺省时返回空', () => {
    expect(toolRows(undefined, undefined)).toEqual([]);
  });
});

describe('groupToolRows', () => {
  it('按 常驻 → 懒加载 → 未确定 分组，隐藏空组，组内保持顺序且保留已停用工具', () => {
    const rows = [
      { name: 'WebFetch', enabled: true },
      { name: 'Bash', enabled: true },
      { name: 'Mystery', enabled: true },
      { name: 'Read', enabled: false },
      { name: 'WebSearch', enabled: false },
    ];
    const groups = groupToolRows(rows, {
      Bash: { load: 'resident', source: 'session' },
      Read: { load: 'resident', source: 'static' },
      WebFetch: { load: 'deferred', loaded: true, source: 'session' },
      WebSearch: { load: 'deferred', source: 'cache' },
      Mystery: { load: 'unknown' },
    });
    expect(groups).toEqual([
      { load: 'resident', rows: [{ name: 'Bash', enabled: true }, { name: 'Read', enabled: false }] },
      { load: 'deferred', rows: [{ name: 'WebFetch', enabled: true }, { name: 'WebSearch', enabled: false }] },
      { load: 'unknown', rows: [{ name: 'Mystery', enabled: true }] },
    ]);
    // 没有 unknown 工具时隐藏「未确定」组
    const onlyTwo = groupToolRows(rows.filter((r) => r.name !== 'Mystery'), {
      Bash: { load: 'resident' },
      Read: { load: 'resident' },
      WebFetch: { load: 'deferred' },
      WebSearch: { load: 'deferred' },
    });
    expect(onlyTwo.map((g) => g.load)).toEqual(['resident', 'deferred']);
  });
});

describe('toolCallCounts / callsOf', () => {
  const tool = (name: string) => ({ kind: 'tool' as const, id: name + Math.random(), name, input: {}, summary: name });
  const turn = (steps: Step[], subagents: Turn['subagents'] = []): Turn => ({
    id: 't', userText: '', attachments: [], status: 'done', statusText: '', steps, answer: '', subagents, startedAt: 0,
  });
  it('只统计主线程和 V2 委派，不补算无委派标记的旧记录', () => {
    const sub = turn([tool('Read'), tool('Grep')]);
    const turns = [
      turn([tool('Read'), { kind: 'text', text: 'x' }, tool('Bash')]),
      turn([tool('Read')], [{ toolUseId: 'a', title: 'd', status: 'done', turn: sub }]),
    ];
    const c = toolCallCounts(turns);
    expect(callsOf(c, 'Read')).toEqual({ main: 2, sub: 0 });
    expect(c.size).toBe(2);
    expect(callsOf(c, 'Write')).toEqual({ main: 0, sub: 0 });
  });
  it('委派子代理记作 mcp__cosyee__AgentStart，不算进 Agent，也不把其内部步骤计入 Claude 工具', () => {
    const sub = turn([tool('Read'), tool('Bash')]);
    const c = toolCallCounts([turn([], [{ toolUseId: 'd', title: 'd', delegate: true, subagentType: 'Explore', status: 'done', turn: sub }])]);
    expect(c.get('mcp__cosyee__AgentStart')).toEqual({ main: 1, sub: 0 });
    expect(c.get('Agent')).toBeUndefined();
    expect(c.get('Read')).toBeUndefined();
    expect(c.get('Bash')).toBeUndefined();
  });
  it('toolLabel 去掉 mcp__cosyee__ 前缀，其余原样', () => {
    expect(toolLabel('mcp__cosyee__AgentStart')).toBe('AgentStart');
    expect(toolLabel('mcp__github__search')).toBe('mcp__github__search');
    expect(toolLabel('Bash')).toBe('Bash');
  });
  it('带 rawTool 的 ToolStep 按真实原生工具名独立统计，不混入显示别名 Read', () => {
    const rawStep = (name: string, rawTool: string): Step => ({
      kind: 'tool',
      id: `${rawTool}-${Math.random()}`,
      name,
      rawTool,
      input: {},
      summary: rawTool,
    });
    const c = toolCallCounts([
      turn([rawStep('Read', 'read_file'), rawStep('Read', 'view_image'), rawStep('Read', 'read_file')]),
    ]);
    expect(c.get('read_file')).toEqual({ main: 2, sub: 0 });
    expect(c.get('view_image')).toEqual({ main: 1, sub: 0 });
    expect(c.get('Read')).toBeUndefined();
  });

  it('没有会话流时为空', () => {
    expect(toolCallCounts(undefined).size).toBe(0);
  });
});

describe('totalCallsOf', () => {
  it('按名字取所有会话的累计次数；不同工具不合并；没有数据为 0', () => {
    const counts = { Bash: 5, Task: 3, Agent: 2 };
    expect(totalCallsOf(counts, 'Bash')).toBe(5);
    expect(totalCallsOf(counts, 'Read')).toBe(0);
    expect(totalCallsOf(counts, 'Agent')).toBe(2);
    expect(totalCallsOf(counts, 'Task')).toBe(3);
    expect(totalCallsOf(undefined, 'Bash')).toBe(0);
  });
});

describe('skillCallCounts / skillCallsOf / totalSkillCallsOf', () => {
  const turn = (skills: Turn['skills'], subagents: Turn['subagents'] = []): Turn => ({
    id: 't', userText: '', attachments: [], status: 'done', statusText: '', steps: [], answer: '', subagents, skills, startedAt: 0,
  });
  it('按来源累计主线程与子智能体的加载；失败的不算；带前缀的 skill 也认不带前缀的写法', () => {
    const sub = turn([{ id: 'c', name: 'pdf', source: 'model', status: 'loaded' }]);
    const turns = [
      turn([
        { id: 'a', name: 'anthropic-skills:pdf', source: 'model', status: 'loaded' },
        { id: 'b', name: 'anthropic-skills:pdf', source: 'model', status: 'error' },
        { id: 'user:t', name: 'anthropic-skills:pdf', source: 'user', status: 'loaded' },
      ]),
      turn(undefined, [{ toolUseId: 'x', title: 'd', status: 'done', turn: sub }]),
    ];
    const c = skillCallCounts(turns);
    expect(skillCallsOf(c, 'anthropic-skills:pdf')).toEqual({ model: 1, user: 1, sub: 1 });
    // 不带前缀的 skill 只认完整名
    expect(skillCallsOf(c, 'pdf')).toEqual({ model: 0, user: 0, sub: 1 });
    expect(skillCallsOf(c, 'docx')).toEqual({ model: 0, user: 0, sub: 0 });
  });
  it('累计次数：服务端没有数据为 null', () => {
    expect(totalSkillCallsOf({ 'p:pdf': 2, pdf: 3, other: 1 }, 'p:pdf')).toBe(5);
    expect(totalSkillCallsOf({ 'p:pdf': 2, pdf: 3 }, 'pdf')).toBe(3);
    expect(totalSkillCallsOf({}, 'pdf')).toBe(0);
    expect(totalSkillCallsOf(undefined, 'pdf')).toBeNull();
  });
});

describe('sessionToolCallCounts / sessionSkillCallCounts（以服务端汇总为准）', () => {
  const tool = (id: string, name: string): Step => ({ kind: 'tool', id, name, input: {} }) as unknown as Step;
  const turn = (id: string, status: Turn['status'], steps: Step[]): Turn =>
    ({ id, userText: '', attachments: [], status, statusText: '', steps, answer: '', subagents: [], skills: [], startedAt: 0 }) as Turn;

  it('汇总 + 进行中轮次的本地增量，与本地全量取较大；没有汇总时退回本地', () => {
    const turns = [turn('t8', 'done', [tool('a', 'Read')]), turn('t9', 'running', [tool('b', 'Read'), tool('c', 'Grep')])];
    expect(sessionToolCallCounts(turns, null).get('Read')).toEqual({ main: 2, sub: 0 });
    const merged = sessionToolCallCounts(turns, { toolCalls: { Read: { main: 10, sub: 3 }, Bash: { main: 4, sub: 0 } } });
    expect(merged.get('Read')).toEqual({ main: 11, sub: 3 });
    expect(merged.get('Grep')).toEqual({ main: 1, sub: 0 });
    expect(merged.get('Bash')).toEqual({ main: 4, sub: 0 });
  });

  it('技能次数同理', () => {
    const t = { ...turn('t1', 'done', []), skills: [{ id: 's', name: 'pdf', source: 'model', status: 'loaded' }] } as Turn;
    const merged = sessionSkillCallCounts([t], { skillCalls: { pdf: { model: 5, user: 1, sub: 0 } } });
    expect(merged.get('pdf')).toEqual({ model: 5, user: 1, sub: 0 });
  });
});
