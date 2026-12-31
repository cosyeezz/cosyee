import { describe, expect, it } from 'vitest';
import {
  classifyTool,
  isReadOnlyShell,
  SearchStreak,
  STREAK_CALLS,
  STREAK_ROUNDS,
} from './searchStreak.js';

describe('classifyTool', () => {
  it('把内置只读查找工具归为 search', () => {
    for (const name of ['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch']) {
      expect(classifyTool(name, {})).toBe('search');
    }
  });

  it('把只读 shell 命令归为 search，非只读或空命令归为 neutral', () => {
    expect(classifyTool('Bash', { command: 'rg foo src' })).toBe('search');
    expect(classifyTool('PowerShell', { command: 'Get-Content F:/a.txt' })).toBe('search');
    expect(classifyTool('Bash', { command: 'npm test' })).toBe('neutral');
    expect(classifyTool('Bash', { command: 'echo x > f' })).toBe('neutral');
    expect(classifyTool('Bash', {})).toBe('neutral');
    expect(classifyTool('Bash', null)).toBe('neutral');
  });

  it('把写工具和委派工具归为 reset', () => {
    for (const name of [
      'Edit',
      'Write',
      'MultiEdit',
      'NotebookEdit',
      'mcp__cosyee__AgentStart',
      'mcp__cosyee__AgentAppend',
      'mcp__cosyee__AgentResult',
    ]) {
      expect(classifyTool(name, {})).toBe('reset');
    }
  });

  it('把其他工具归为 neutral', () => {
    for (const name of ['ToolSearch', 'Skill', 'TodoWrite', 'AskUserQuestion', 'mcp__cosyee__AgentCancel', 'mcp__cosyee__AgentList']) {
      expect(classifyTool(name, {})).toBe('neutral');
    }
  });
});

describe('isReadOnlyShell', () => {
  it('放行计划列出的只读命令与组合', () => {
    const cases = [
      'grep "a|b" x',
      'sed -n 1,5p f',
      'cat a | head',
      'cd F:/x && git log -5',
      'ls 2>/dev/null',
      'ls 2>&1',
      'dir >NUL',
      'Get-ChildItem F:/Cosyee 2>$null',
      'Get-Content F:/a.txt | Select-Object -First 10',
      'FOO=1 rg pattern src',
      '/usr/bin/grep.exe -n foo bar',
      'find . -name "*.ts"',
      'sort -u a.txt',
      'git -C F:/Cosyee status',
      'git branch --list',
      'git branch -a',
      'git remote -v',
      'git config --get user.name',
      'git stash list',
    ];
    for (const cmd of cases) {
      expect(isReadOnlyShell(cmd), cmd).toBe(true);
    }
  });

  it('拒绝写操作、命令替换、heredoc、未知命令等', () => {
    const cases = [
      '',
      '   ',
      'echo x > f',
      'echo x >> f',
      'sed -i "s/a/b/" f',
      'sed --in-place "s/a/b/" f',
      'rm -rf foo',
      'git commit -m "x"',
      'git branch new-branch',
      'git branch -D old',
      'git config user.name foo',
      'git stash pop',
      'npm test',
      'cat $(ls)',
      'cat `ls`',
      'find . -delete',
      'find . -exec rm {} ;',
      'sort -o out.txt in.txt',
      'tee out.txt',
      'cat a | tee b',
      'cat <<EOF\nhello\nEOF',
      'ls &',
      'grep "unclosed',
    ];
    for (const cmd of cases) {
      expect(isReadOnlyShell(cmd), cmd).toBe(false);
    }
  });
});

describe('SearchStreak', () => {
  const read = { name: 'Read', input: { file_path: 'a.ts' } };
  const neutral = { name: 'ToolSearch', input: {} };
  const delegate = { name: 'mcp__cosyee__AgentStart', input: {} };
  const edit = { name: 'Edit', input: {} };

  it('连续 3 轮查找触发并清零，再次触发需重新满额', () => {
    const s = new SearchStreak();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toEqual({ rounds: STREAK_ROUNDS, calls: 3 });

    // 触发后已清零，再记 2 轮不触发，第 3 轮再触发
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toEqual({ rounds: STREAK_ROUNDS, calls: 3 });
  });

  it('单批 8 次查找立即触发', () => {
    const s = new SearchStreak();
    const batch = Array.from({ length: STREAK_CALLS }, () => read);
    expect(s.record(batch)).toEqual({ rounds: 1, calls: STREAK_CALLS });
  });

  it('多批累计达 8 次查找触发（未满 3 轮）', () => {
    const s = new SearchStreak();
    expect(s.record([read, read, read, read])).toBeNull();
    expect(s.record([read, read, read, read])).toEqual({ rounds: 2, calls: STREAK_CALLS });
  });

  it('批次内含任一 reset 工具则清零且不计入', () => {
    const s = new SearchStreak();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toBeNull();
    expect(s.record([read, delegate])).toBeNull();

    // 已清零：再来 2 轮不触发
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toEqual({ rounds: 3, calls: 3 });

    // 写工具同样清零
    expect(s.record([read, read])).toBeNull();
    expect(s.record([edit])).toBeNull();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toEqual({ rounds: 3, calls: 3 });
  });

  it('纯 neutral 批次不增加也不清零；混合批次只计 search 次数', () => {
    const s = new SearchStreak();
    expect(s.record([read])).toBeNull();
    expect(s.record([neutral, { name: 'Bash', input: { command: 'npm test' } }])).toBeNull();
    expect(s.record([read, neutral])).toBeNull();
    expect(s.record([read, neutral])).toEqual({ rounds: 3, calls: 3 });
  });

  it('reset() 清零计数', () => {
    const s = new SearchStreak();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toBeNull();
    s.reset();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toBeNull();
    expect(s.record([read])).toEqual({ rounds: 3, calls: 3 });
  });
});
