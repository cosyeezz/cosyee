import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DecisionStore } from '../../claude/decisionStore.js';
import type { DelegateCtx } from '../../delegate/jobs.js';
import { createClaudeDriver } from '../adapters/claude/driver.js';
import { FakeClaude } from '../adapters/claude/fake.js';
import { Bridge } from '../adapters/codex/common/resources.js';
import type {
  CosyeeToolSpec, DriverContext, DriverEvent, DriverMessage, DriverStart, HostServices,
} from '../contract.js';
import { createDecisionHost } from '../host/decisions.js';
import { createHostToolHandlers, type ConfirmIntentOutcome } from '../host/toolHandlers.js';
import { createToolRouter } from '../host/tools.js';
import { createCosyeeMcp } from './mcp.js';

const emptyResources: DriverStart['resources'] = {
  revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [],
};

describe('非 Claude MCP 转发层不透传伪造的 subagent 标记', () => {
  it('createCosyeeMcp 忽略参数、顶层与 _meta 里伪造的 subagent', async () => {
    const specs: CosyeeToolSpec[] = ['confirm_intent', 'record_decision', 'request_compaction'].map(name => ({
      name, description: name, category: 'other' as const, inputSchema: { type: 'object' },
    }));
    const callTool = vi.fn<HostServices['callTool']>().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const mcp = createCosyeeMcp({ callTool }, 'session', specs);
    onTestFinished(() => mcp.close());

    for (const [index, spec] of specs.entries()) {
      const name = spec.name;
      const response = await mcp.handle({
        jsonrpc: '2.0', id: index + 1, method: 'tools/call',
        params: {
          name,
          arguments: { skill: 'x', subagent: true },
          subagent: true,
          _meta: { subagent: true, 'cosyee/subagent': true, toolUseId: 'forged' },
        },
      }, { turnId: 'turn-1', toolUseId: 'ctx-tu' });
      expect(response).toMatchObject({ result: { content: [{ type: 'text', text: 'ok' }] } });
    }
    expect(callTool).toHaveBeenCalledTimes(specs.length);
    for (const [name, index] of specs.map((spec, i) => [spec.name, i] as const)) {
      const [call] = callTool.mock.calls[index];
      expect(call).toEqual({
        sessionId: 'session', name, args: { skill: 'x', subagent: true },
        turnId: 'turn-1', toolUseId: 'ctx-tu',
      });
      expect(call.subagent).toBeUndefined();
      expect('subagent' in call).toBe(false);
    }
  });

  it.each(['codex', 'agy'] as const)('%s Bridge 忽略参数、顶层与 _meta 里伪造的 subagent', async (type) => {
    const callTool = vi.fn<HostServices['callTool']>().mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    const ctx = { host: { callTool } } as unknown as DriverContext;
    const spec: DriverStart = {
      sessionId: 'bridge-session',
      account: { accountId: 'a1', home: '/tmp', env: {} },
      cwd: '/tmp',
      kind: 'chat',
      unattended: false,
      ephemeral: false,
      systemPrompt: '',
      resources: {
        ...emptyResources,
        cosyeeTools: [{
          name: 'confirm_intent', category: 'other', description: '确认意图', inputSchema: { type: 'object' },
        }],
      },
    };
    const bridge = new Bridge(type, ctx, spec, () => {});
    bridge.turnId = 'turn-1';
    await bridge.listen();
    onTestFinished(() => bridge.close());

    const response = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: {
          name: 'confirm_intent',
          arguments: { understanding: '需求', subagent: true },
          subagent: true,
          _meta: { subagent: true, 'cosyee/subagent': true, toolUseId: 'tu-forged' },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { content: [{ type: 'text', text: 'ok' }] } });
    expect(callTool).toHaveBeenCalledTimes(1);
    const [call] = callTool.mock.calls[0];
    expect(call).toEqual({
      name: 'confirm_intent', args: { understanding: '需求', subagent: true },
      sessionId: 'bridge-session', turnId: 'turn-1', toolUseId: 'tu-forged',
    });
    expect(call.subagent).toBeUndefined();
    expect('subagent' in call).toBe(false);
  });
});

describe('Claude 适配器的真实子代理标记仍能拒绝主会话专用工具', () => {
  it('子代理发起的 confirm_intent、record_decision、request_compaction 被宿主处理器拒绝', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-subagent-claude-'));
    const store = new DecisionStore(path.join(root, 'decisions'));
    const decisions = createDecisionHost({ store });
    const intent = vi.fn(async (): Promise<ConfirmIntentOutcome> => ({ outcome: 'confirmed' }));
    const callTool = createToolRouter({
      ...createHostToolHandlers({
        jobsFor: () => undefined,
        ctxFor: () => ({}) as DelegateCtx,
        confirmIntentFor: () => ({ intent }),
      }),
      ...decisions.handlers,
    });
    const cli = new FakeClaude(root);
    const ctx: DriverContext = {
      machine: 'local', platform: process.platform, workDir: root,
      cli: { command: 'fake' }, spawn: cli.spawn, log: vi.fn(), fetch: vi.fn(),
      host: { api: vi.fn(), call: vi.fn(), callTool },
    };
    const driver = createClaudeDriver(ctx);
    const spec: DriverStart = {
      cwd: root, sessionId: crypto.randomUUID(), kind: 'chat', ephemeral: false, unattended: false,
      account: { accountId: 'one', home: root, env: {} }, systemPrompt: '规则',
      resources: {
        ...emptyResources,
        cosyeeTools: [
          { name: 'confirm_intent', category: 'other', description: '确认意图', inputSchema: { type: 'object' } },
          { name: 'record_decision', category: 'other', description: '记录决策', inputSchema: { type: 'object' } },
          { name: 'request_compaction', category: 'other', description: '申请压缩', inputSchema: { type: 'object' } },
        ],
      },
    };
    const events: DriverEvent[] = [];
    try {
      cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
      const session = await driver.start(spec, event => events.push(event));
      const userMessage: DriverMessage = {
        messageId: crypto.randomUUID(), content: [{ type: 'text', text: '开始' }], source: 'user',
      };
      await session.prompt({ turnId: crypto.randomUUID(), messages: [userMessage] });
      const proc = cli.processes[0];
      proc.send({
        type: 'assistant', parent_tool_use_id: 'parent-1',
        message: { role: 'assistant', content: [
          { type: 'tool_use', id: 'sub-confirm', name: 'confirm_intent', input: {} },
          { type: 'tool_use', id: 'sub-decision', name: 'record_decision', input: {} },
          { type: 'tool_use', id: 'sub-compact', name: 'request_compaction', input: {} },
        ] },
      });
      const mcp = (id: string, name: string, toolUseId: string, args: Record<string, unknown>) => proc.send({
        type: 'control_request', request_id: id, request: {
          subtype: 'mcp_message', server_name: 'cosyee', tool_use_id: toolUseId,
          message: { id, method: 'tools/call', params: { name, arguments: args } },
        },
      });
      mcp('r-confirm', 'confirm_intent', 'sub-confirm', { understanding: '需求' });
      await cli.wait('r-confirm').entered;
      mcp('r-decision', 'record_decision', 'sub-decision', { text: '采用方案 A' });
      await cli.wait('r-decision').entered;
      mcp('r-compact', 'request_compaction', 'sub-compact', { focus: '继续' });
      await cli.wait('r-compact').entered;

      type Reply = { mcp_response?: { result?: { isError?: boolean; content?: { text?: string }[] } } };
      const reply = (id: string) => proc.stdin.find(frame => frame.type === 'control_response'
        && frame.response?.request_id === id)?.response.response as Reply | undefined;
      expect(reply('r-confirm')?.mcp_response?.result).toEqual({
        content: [{ type: 'text', text: 'confirm_intent 只能在主会话调用，不能在子代理中调用。' }],
        isError: true,
      });
      expect(reply('r-decision')?.mcp_response?.result).toEqual({
        content: [{ type: 'text', text: 'record_decision 只能在主会话调用，不能在子代理中调用。' }],
        isError: true,
      });
      expect(reply('r-compact')?.mcp_response?.result).toEqual({
        content: [{
          type: 'text',
          text: 'request_compaction can only be called from the main conversation, not from a subagent.',
        }],
        isError: true,
      });
      expect(intent).not.toHaveBeenCalled();
      expect(store.list(spec.sessionId)).toEqual([]);
      expect(decisions.takeCompactRequest(spec.sessionId)).toBeNull();
      cli.wait('hold').release();
      await vi.waitFor(() => expect(events.some(event => event.kind === 'turn.end')).toBe(true), { interval: 5 });
      await session.close();
    } finally {
      await driver.dispose();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
