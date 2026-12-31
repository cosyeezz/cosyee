import { describe, expect, it } from 'vitest';
import { toolIconName } from './toolIcon';

describe('toolIconName', () => {
  it.each([
    ['Bash', 'tool-bash'],
    ['Cmd', 'tool-bash'],
    ['PowerShell', 'tool-bash'],
    ['Read', 'tool-read'],
    ['NotebookRead', 'tool-read'],
    ['Edit', 'tool-edit'],
    ['Write', 'tool-edit'],
    ['MultiEdit', 'tool-edit'],
    ['NotebookEdit', 'tool-edit'],
    ['Grep', 'tool-search'],
    ['Glob', 'tool-search'],
    ['ToolSearch', 'tool-search'],
    ['WebFetch', 'tool-web'],
    ['WebSearch', 'tool-web'],
    ['TaskStop', 'tool-agent'],
    ['TaskOutput', 'tool-agent'],
    ['mcp__github__create_issue', 'tool-mcp'],
    ['mcp__x', 'tool-mcp'],
    ['mcp__cosyee__AgentStart', 'tool-agent'],
    ['mcp__cosyee__AgentAppend', 'tool-agent'],
    ['mcp__cosyee__AgentCancel', 'tool-agent'],
    ['mcp__cosyee__AgentResult', 'tool-agent'],
    ['mcp__cosyee__AgentList', 'tool-agent'],
    ['mcp__cosyee__other', 'tool-agent'],
    ['TodoWrite', 'tool-todo'],
    ['TaskCreate', 'tool-todo'],
    ['TaskUpdate', 'tool-todo'],
    ['TaskList', 'tool-todo'],
    ['TaskGet', 'tool-todo'],
    ['Skill', 'tool-skill'],
    ['AskUserQuestion', 'question'],
    ['Monitor', 'pulse'],
    ['KillShell', 'shell-kill'],
    ['LSP', 'code'],
    ['CronCreate', 'schedule'],
    ['ListPlugins', 'plug'],
    ['SendUserFile', 'file-send'],
  ])('%s -> %s', (name, icon) => {
    expect(toolIconName(name)).toBe(icon);
  });

  it('不为原生派发工具分配委派图标', () => {
    expect(toolIconName('Task')).toBe('tool-generic');
    expect(toolIconName('TaskCreate')).toBe('tool-todo');
  });

  it('其他工具走兜底图标，包括原型链上的名字', () => {
    for (const n of ['CustomProbe', 'toString', 'constructor', '', 'mcp_single']) {
      expect(toolIconName(n)).toBe('tool-generic');
    }
  });

  it('出错时换成 tool-fail（优先于所有映射）', () => {
    for (const n of ['Bash', 'Read', 'mcp__a__b', 'Whatever']) expect(toolIconName(n, true)).toBe('tool-fail');
    expect(toolIconName('Bash', false)).toBe('tool-bash');
  });
});
