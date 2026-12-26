import { lstat, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished, describe, expect, it } from 'vitest';
import type { McpServerSpec, SessionKind, ToolPolicy } from '@cosyee/shared';
import type { DriverStart, ResolvedResources } from '../../contract.js';
import { testSessionSpec } from '../../testing/specFixture.js';
import {
  AGY_DELEGATE_TOOLS, AGY_INTERACTIVE_TOOLS, AGY_MCP_META_TOOLS, agyAgentFile, agyAgentForSpec,
  agyAgentForTools, agyAgentTools, agyMcpServers, agySummaryAgent, ensureAgentFile,
} from './agents.js';

const INTERACTIVE = ['ask_question', 'edit_file', 'manage_task', 'read_file', 'run_command', 'schedule',
  'search_web', 'update_steps', 'write_file'];
const DELEGATE = ['edit_file', 'read_file', 'run_command', 'search_web', 'write_file'];

function resources(tools: ToolPolicy = {}, mcp: McpServerSpec[] = []): ResolvedResources {
  return { revision: '1', tools, skills: [], mcp, cosyeeTools: [] };
}

function spec(over: { kind?: SessionKind; resources?: ResolvedResources; unattended?: boolean; ephemeral?: boolean } = {}): Pick<DriverStart, 'spec' | 'resources'> {
  const res = over.resources ?? resources();
  return {
    spec: testSessionSpec('agy', over.kind ?? 'chat', {
      unattended: over.unattended ?? false,
      ephemeral: over.ephemeral ?? false,
      toolPolicy: res.tools,
      tuning: res.tuning,
    }),
    resources: res,
  };
}

async function tempHome() {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-agents-'));
  onTestFinished(() => rm(root, { recursive: true, maxRetries: 3 }));
  return { root, home: path.join(root, 'account') };
}

describe('Agy 自定义 Agent 白名单', () => {
  it('生成主会话 F 九项、委派 E 五项与无人值守移除 ask_question', () => {
    expect([...agyAgentTools(spec())].sort()).toEqual(INTERACTIVE);
    expect([...agyAgentTools(spec({ kind: 'delegate' }))].sort()).toEqual(DELEGATE);
    expect([...agyAgentTools(spec({ unattended: true }))].sort())
      .toEqual(INTERACTIVE.filter(id => id !== 'ask_question'));
    expect([...agyAgentTools(spec({ kind: 'delegate', unattended: true }))].sort()).toEqual(DELEGATE);
    expect([...agyAgentTools(spec({ resources: resources({ unattended: true }) }))].sort())
      .toEqual(INTERACTIVE.filter(id => id !== 'ask_question'));
  });

  it('Agent 文件显式写 tools 与 excludeDefaultComponents: false，不含 MCP meta 工具', () => {
    const agent = agyAgentForSpec(spec());
    expect(agent.name).toMatch(/^policy-[0-9a-f]{16}$/);
    expect(agent.content).toContain('name: ' + agent.name);
    expect(agent.content).toContain('tools: [ask_question, edit_file, manage_task, read_file, run_command, schedule, search_web, update_steps, write_file]');
    expect(agent.content).toContain('excludeDefaultComponents: false');
    expect(agent.content).not.toContain('excludeDefaultComponents: true');
    for (const { content } of [agent, agySummaryAgent()]) expect(content).not.toMatch(/cosyee/i);
    for (const meta of AGY_MCP_META_TOOLS) expect(agent.tools).not.toContain(meta);
    for (const blocked of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'swarm', 'run_workflow']) {
      expect(agent.tools).not.toContain(blocked);
    }
  });

  it('ToolPolicy 顺序 only → unattended → locked → disable/disableCategories 映射进白名单', () => {
    expect([...agyAgentTools(spec({
      kind: 'chat', unattended: false, resources: resources({ only: ['read_file', 'search_web', 'ask_question'] }),
    }))].sort()).toEqual(['ask_question', 'read_file', 'search_web']);
    expect(agyAgentTools(spec({
      kind: 'chat', unattended: false,
      resources: resources({ only: ['read_file', 'search_web', 'ask_question'], unattended: true }),
    }))).toEqual(['read_file', 'search_web']);
    expect(agyAgentTools(spec({
      kind: 'chat', unattended: false,
      resources: resources({ only: ['mcp__cosyee__Read'] }),
    }))).toEqual([]);
    // F/E 原生工具都是锁定或固定内置：disable 与 disableCategories 不移除锁定工具。
    expect([...agyAgentTools(spec({
      kind: 'chat', unattended: false,
      resources: resources({ disable: ['read_file', 'ask_question'], disableCategories: ['edit', 'ask'] }),
    }))].sort()).toEqual(INTERACTIVE);
    expect([...agyAgentTools(spec({
      kind: 'chat', unattended: false,
      resources: resources({ only: ['read_file'], disable: ['read_file'] }),
    }))]).toEqual(['read_file']);
    expect([...agyAgentTools(spec({ kind: 'delegate', unattended: false, resources: resources() }))].sort()).toEqual(DELEGATE);
    expect(agySummaryAgent().tools).toEqual([]);
  });

  it('Agent 名由策略哈希决定，文件存在且内容一致时复用、只增不删', async () => {
    const { root, home } = await tempHome();
    const readOnly = agyAgentForSpec(spec({ resources: resources({ only: ['read_file'] }) }));
    const full = agyAgentForSpec(spec());
    expect(readOnly.name).not.toBe(full.name);
    expect(agyAgentForSpec(spec({ resources: resources({ only: ['read_file'] }) })).name).toBe(readOnly.name);
    expect(agyAgentForTools(['write_file', 'read_file']).name).toBe(agyAgentForTools(['read_file', 'write_file']).name);

    const first = await ensureAgentFile(home, readOnly);
    expect(first).toBe(agyAgentFile(home, readOnly.name));
    expect(await readFile(first, 'utf8')).toBe(readOnly.content);
    const before = await stat(first);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await ensureAgentFile(home, readOnly)).toBe(first);
    const after = await stat(first);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    const second = await ensureAgentFile(home, full);
    expect(second).not.toBe(first);
    expect(await readFile(first, 'utf8')).toBe(readOnly.content);
    expect((await readdir(path.join(root, 'config', 'agents'))).sort())
      .toEqual([full.name + '.md', readOnly.name + '.md'].sort());

    // 同名文件被篡改时按内容重写，不删其他策略文件。
    await writeFile(first, 'tampered', 'utf8');
    await ensureAgentFile(home, readOnly);
    expect(await readFile(first, 'utf8')).toBe(readOnly.content);
    expect(await readFile(second, 'utf8')).toBe(full.content);
  });

  it('未知、宿主封禁或 MCP meta 工具名在写文件前被拒绝', async () => {
    const { root, home } = await tempHome();
    for (const bad of ['no_such_tool', 'send_message', 'call_mcp_tool', 'list_resources']) {
      const agent = agyAgentForTools(['read_file', bad]);
      await expect(ensureAgentFile(home, agent)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT', message: expect.stringContaining(bad),
      });
    }
    await expect(lstat(path.join(root, 'config'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('外部 MCP 支持整服移除，按工具名 only 裁剪或无法验证时返回 UNSUPPORTED', async () => {
    const demo: McpServerSpec = { name: 'demo', transport: 'http', url: 'http://example.invalid/mcp' };
    const ctx = { fetch: async () => { throw Error('unexpected fetch'); } };
    await expect(agyMcpServers(ctx, resources({}, [demo]))).resolves.toEqual([demo]);
    await expect(agyMcpServers(ctx, resources({ only: ['read_file'] }, [demo]))).resolves.toEqual([]);
    await expect(agyMcpServers(ctx, resources({ disableCategories: ['other'] }, [demo]))).resolves.toEqual([]);
    await expect(agyMcpServers(ctx, resources({ only: ['read_file', 'mcp__demo__tool_a'] }, [demo])))
      .rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('仅支持按服务移除') });
    await expect(agyMcpServers(ctx, resources({ only: ['mcp__demo__tool_a'] }, [{ ...demo, transport: 'stdio', command: 'x' }])))
      .rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const calls: string[] = [];
    const fetch = async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      calls.push(body.method);
      if (body.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'tool_a' }] } });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } });
    };
    await expect(agyMcpServers({ fetch }, resources({ only: ['mcp__demo__tool_a'] }, [demo])))
      .resolves.toEqual([demo]);
    expect(calls).toContain('tools/list');
  });

  it('HTTP MCP 枚举出多个工具但 only 只覆盖其中一个时返回 UNSUPPORTED', async () => {
    const demo: McpServerSpec = { name: 'demo', transport: 'http', url: 'http://example.invalid/mcp' };
    const fetch = async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method: string };
      if (body.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0', id: body.id,
          result: { tools: [{ name: 'tool_a' }, { name: 'tool_b' }] },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } });
    };
    await expect(agyMcpServers({ fetch }, resources({ only: ['mcp__demo__tool_a'] }, [demo])))
      .rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('仅支持按服务移除') });
  });

  it('delegateTuning 影响 Agy 委派工具白名单，主会话/纯文本不受影响，安全底线不可放开', () => {
    const tuned = agyAgentTools(spec({
      kind: 'delegate',
      unattended: true,
      ephemeral: false,
      resources: {
        ...resources({ unattended: true }),
        tuning: {
          deny: ['search_web', 'run_command'],
          allow: [
            'schedule',
            'invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm', 'run_workflow', 'send_message',
            'ask_question', 'enter_plan_mode', 'exit_plan_mode', 'unknown_tool',
          ],
        },
      },
    }));
    expect(tuned).toContain('schedule');
    // 锁定工具不能被 tuning.deny 移除
    expect(tuned).toContain('search_web');
    expect(tuned).toContain('run_command');
    // 安全底线：原生子代理、宿主封禁、无人值守 ask/plan、未知工具绝不进入白名单
    for (const bad of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm', 'run_workflow', 'send_message', 'ask_question', 'enter_plan_mode', 'exit_plan_mode', 'unknown_tool']) {
      expect(tuned, `agy 底线 ${bad}`).not.toContain(bad);
    }

    // 主会话（chat）不受 tuning 影响
    const chat = agyAgentTools(spec({
      kind: 'chat',
      unattended: false,
      ephemeral: false,
      resources: { ...resources(), tuning: { deny: ['search_web'], allow: ['schedule'] } },
    }));
    expect(chat).toContain('search_web');

    // 纯文本（ephemeral / only: []）不受 tuning 影响
    const eph = agyAgentTools(spec({
      kind: 'delegate',
      unattended: true,
      ephemeral: true,
      resources: { ...resources({ only: [], unattended: true }), tuning: { allow: ['read_file', 'schedule'] } },
    }));
    expect(eph).toEqual([]);

    // 只读/受限白名单（only: ['read_file']）不能被 tuning.allow 突破
    const onlyRead = agyAgentTools(spec({
      kind: 'delegate',
      unattended: true,
      ephemeral: false,
      resources: { ...resources({ only: ['read_file'], unattended: true }), tuning: { allow: ['write_file', 'schedule'] } },
    }));
    expect(onlyRead).toEqual(['read_file']);
  });
});
