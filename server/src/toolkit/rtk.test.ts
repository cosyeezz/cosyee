import { describe, expect, it } from 'vitest';
import { parseRtkOutput, rtkRewrite } from './rtk.js';

const orig = { command: 'git status', description: 'd', timeout: 5000 };

describe('parseRtkOutput', () => {
  it('取 updatedInput.command，其它参数沿用原始输入，丢掉 permissionDecision', () => {
    const out = JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'RTK auto-rewrite', updatedInput: { command: 'rtk git status', timeout: 1 } },
    });
    expect(parseRtkOutput(out, orig)).toEqual({ command: 'rtk git status', description: 'd', timeout: 5000 });
  });

  it('空输出、坏 JSON、没改写、命令不变都返回 null', () => {
    expect(parseRtkOutput('', orig)).toBeNull();
    expect(parseRtkOutput('{oops', orig)).toBeNull();
    expect(parseRtkOutput('{"hookSpecificOutput":{}}', orig)).toBeNull();
    expect(parseRtkOutput(JSON.stringify({ hookSpecificOutput: { updatedInput: { command: 'git status' } } }), orig)).toBeNull();
    expect(parseRtkOutput(JSON.stringify({ hookSpecificOutput: { updatedInput: { command: '  ' } } }), orig)).toBeNull();
  });
});

describe('rtkRewrite', () => {
  it('非 Bash 或没有命令不启动进程', async () => {
    expect(await rtkRewrite('no-such-rtk', { tool_name: 'Read', tool_input: { file_path: 'x' } })).toBeNull();
    expect(await rtkRewrite('no-such-rtk', { tool_name: 'Bash', tool_input: {} })).toBeNull();
  });

  it('可执行文件不存在返回 null', async () => {
    expect(await rtkRewrite('F:/definitely/missing/rtk.exe', { tool_name: 'Bash', tool_input: orig })).toBeNull();
  });
});
