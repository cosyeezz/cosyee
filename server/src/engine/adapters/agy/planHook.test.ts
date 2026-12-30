import { describe, expect, it } from 'vitest';
import type { Bridge } from '../codex/common/resources.js';
import { delegateTools, permit } from './hooks.js';

const bridge = { permits: (name: string): boolean => name === 'vault_search' } as Bridge;

describe('Agy 工具权限', () => {
  it('Cosyee 工具直调和 call_mcp_tool 均按桥策略检查', () => {
    for (const name of ['vault_search', 'delegate', 'ExitPlanMode']) {
      expect(permit(bridge, false, 'mcp_cosyee_' + name, {})).toBe(name === 'vault_search');
      expect(permit(bridge, false, 'call_mcp_tool', { ServerName: 'cosyee', ToolName: name })).toBe(name === 'vault_search');
    }
  });

  it('放行写入工具和外部 MCP，但宿主黑名单工具和空名始终拒绝', () => {
    expect(permit(bridge, false, 'write_file', { Path: 'a.ts', Content: 'x' })).toBe(true);
    expect(permit(bridge, false, 'edit_file', { Path: 'a.ts' })).toBe(true);
    expect(permit(bridge, false, 'call_mcp_tool', { ServerName: 'ext', ToolName: 'write_db' })).toBe(true);
    for (const name of ['', 'invoke_subagent', 'EnterPlanMode', 'ExitPlanMode', 'exit_plan_mode', 'enter_plan_mode', 'submit_plan']) {
      expect(permit(bridge, false, name, {})).toBe(false);
    }
  });

  it('委派会话仅放行白名单工具，只读白名单拦截写工具', () => {
    expect(delegateTools).toContain('read_file');
    expect(permit(bridge, true, 'read_file', {}, ['read_file', 'search_web'])).toBe(true);
    expect(permit(bridge, true, 'write_file', {}, ['read_file', 'search_web'])).toBe(false);
  });
});
