// Agy 新引擎用 hook（permit / externalTool）实现的计划模式只读拦截测试。
import { describe, expect, it, vi } from 'vitest';
import { PLAN_MCP_DENIED } from '../../resources/planMcp.js';
import type { Bridge } from '../codex/common/resources.js';
import { delegateTools, externalTool, permit } from './hooks.js';

function makeBridge(opts: { readOnly: boolean; allowedCosyee?: string[] }): Bridge {
  const allowed = new Set(opts.allowedCosyee ?? ['ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion']);
  return {
    readOnly: opts.readOnly,
    permits: vi.fn((bare: string) => allowed.has(bare)),
  } as unknown as Bridge;
}

describe('Agy 新引擎 hook 计划模式只读（permit / externalTool）', () => {
  it('计划模式（readOnly=true）放行只读工具，拦截写入与命令执行工具', () => {
    const bridge = makeBridge({ readOnly: true });
    expect(permit(bridge, false, 'read_file', { Path: 'a.ts' })).toBe(true);
    expect(permit(bridge, false, 'search_web', { query: 'vitest' })).toBe(true);

    // 写入、编辑与命令执行在计划模式下被拦截
    expect(permit(bridge, false, 'write_file', { Path: 'a.ts', Content: 'x' })).toBe(false);
    expect(permit(bridge, false, 'edit_file', { Path: 'a.ts' })).toBe(false);
    expect(permit(bridge, false, 'run_command', { CommandLine: 'rm -rf x' })).toBe(false);
  });

  it('计划模式下外部 MCP 工具返回 PLAN_MCP_DENIED，由上层结合只读声明复核', () => {
    const bridge = makeBridge({ readOnly: true });
    expect(permit(bridge, false, 'call_mcp_tool', { ServerName: 'ext', ToolName: 'write_db' })).toBe(PLAN_MCP_DENIED);
    expect(permit(bridge, false, 'mcp_ext_write_db', {})).toBe(PLAN_MCP_DENIED);

    expect(externalTool('call_mcp_tool', { ServerName: 'ext', ToolName: 'query' })).toEqual({ server: 'ext', tool: 'query' });
    expect(externalTool('mcp_ext_query', {})).toEqual({ direct: 'mcp_ext_query' });
    expect(externalTool('read_file', {})).toBeUndefined();
  });

  it('计划模式下 Cosyee 内置计划工具（直调或 call_mcp_tool）按 bridge.permits 放行/拦截', () => {
    const bridge = makeBridge({ readOnly: true, allowedCosyee: ['ExitPlanMode'] });
    expect(permit(bridge, false, 'mcp_cosyee_ExitPlanMode', {})).toBe(true);
    expect(permit(bridge, false, 'call_mcp_tool', { ServerName: 'cosyee', ToolName: 'ExitPlanMode' })).toBe(true);
    expect(permit(bridge, false, 'mcp_cosyee_delegate', {})).toBe(false);
    expect(permit(bridge, false, 'call_mcp_tool', { ServerName: 'cosyee', ToolName: 'delegate' })).toBe(false);
  });

  it('正常模式（readOnly=false）放行写入工具和外部 MCP，但宿主黑名单工具和空名始终拒绝', () => {
    const bridge = makeBridge({ readOnly: false });
    expect(permit(bridge, false, 'write_file', { Path: 'a.ts', Content: 'x' })).toBe(true);
    expect(permit(bridge, false, 'edit_file', { Path: 'a.ts' })).toBe(true);
    expect(permit(bridge, false, 'call_mcp_tool', { ServerName: 'ext', ToolName: 'write_db' })).toBe(true);
    expect(permit(bridge, false, '', {})).toBe(false);
    // 宿主禁用的原生子代理/计划工具始终被拦截
    expect(permit(bridge, false, 'invoke_subagent', {})).toBe(false);
    expect(permit(bridge, false, 'exit_plan_mode', {})).toBe(false);
    expect(permit(bridge, false, 'enter_plan_mode', {})).toBe(false);
  });

  it('委派会话（delegate=true）仅放行白名单工具，只读白名单拦截写工具', () => {
    const bridge = makeBridge({ readOnly: false });
    expect(delegateTools).toContain('read_file');
    expect(permit(bridge, true, 'read_file', {}, ['read_file', 'search_web'])).toBe(true);
    expect(permit(bridge, true, 'write_file', {}, ['read_file', 'search_web'])).toBe(false);
  });
});
