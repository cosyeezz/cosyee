import { canonicalCosyeeToolName } from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runner.js';
import { gateReason } from '../../claude/notices.js';
import { SESSION_SEND_TOOL, sessionSendOkText } from '../../collab/sessionMsg.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import { RECORD_DECISION_TOOL, REQUEST_COMPACTION_TOOL } from '../../delegate/mcp.js';
import type { Json } from '../../transcript.js';
import { delegateContext } from '../kit/delegateContext.js';
import { registerEngineMcp, engineRpc } from '../kit/mcpBridge.js';
import { planReason } from '../kit/plan.js';
import { ccTool } from '../kit/toolNames.js';
import type { CodexEngine } from './index.js';
import { decisionText } from '../kit/tools.js';

export function gate(engine: CodexEngine, init: RunnerInit, name: string, input: Json) {
  const tool = ccTool('codex', name, input);
  const deny = engine.currentDeny();
  const canon = canonicalCosyeeToolName(name);
  const canonTool = canonicalCosyeeToolName(tool.name);
  const denySet = new Set([...deny, ...deny.map(canonicalCosyeeToolName)]);
  if (denySet.has(name) || denySet.has(tool.name) || denySet.has(canon) || denySet.has(canonTool)) return 'Tool disabled.';
  return engine.stopForDrain() ?? planReason(engine.config.permissionMode, tool) ?? gateReason(tool.name, tool.input, {
    mode: 'delegate', deny, disabledAgents: [...(init.disabledAgents?.('delegate') ?? [])],
    delegatePromptSent: true,
  }) ?? undefined;
}

function result(text: string, isError = false) {
  return { content: [{ type: 'text', text }], isError };
}

export function registerBridge(
  engine: CodexEngine,
  init: RunnerInit,
  apiUrl: string,
  bootDisabled: readonly string[] = engine.effectiveDisabledTools(),
) {
  const api = new URL(apiUrl);
  if (api.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname)) throw Error('MCP 桥必须使用本机 HTTP 地址');
  const jobs = init.delegateJobs ?? new DelegateJobs({ onEvents: events => events.forEach(e => engine.pushExternal(e)) });
  const bootProfile = {
    disabledTools: [...bootDisabled],
    disabledAgents: { native: [], delegate: [...(init.disabledAgents?.('delegate') ?? [])] },
  };
  const mcp = registerEngineMcp(init.sessionId, {
    vaultDeps: init.vaultDeps,
    naming: 'bare', jobs, ctx: () => delegateContext(init, engine), host: engine, immediate: false, intentTools: true,
    gate: (name, args) => gate(engine, init, 'mcp__cosyee__' + name, args),
    skills: () => engine.skills(),
    bootProfile,
    profile: () => ({
      disabledTools: engine.effectiveDisabledTools(),
      disabledAgents: { native: [], delegate: [...(init.disabledAgents?.('delegate') ?? [])] },
    }),
    extra: [
      { def: SESSION_SEND_TOOL, call: async args => {
        const res = await init.sessionSend?.(init.sessionId, args);
        return res?.ok ? result(sessionSendOkText(res)) : result(res?.error ?? '会话间消息暂不可用', true);
      } },
      { def: RECORD_DECISION_TOOL, call: async args => {
        const text = args.all ?? args.text;
        if (typeof text !== 'string') return result('Missing decision', true);
        const res = engine.recordDecision(text, args.all !== undefined);
        return res.ok ? result(decisionText(res.count, args.all !== undefined)) : result(res.error, true);
      } },
      { def: REQUEST_COMPACTION_TOOL, call: async args => {
        const focus = typeof args?.focus === 'string' ? args.focus : '';
        engine.requestCompaction();
        if (init.compression) return result(init.compression.request(focus));
        init.advisor?.request(focus);
        return result('Compaction requested.');
      } },
    ],
  });
  return {
    ...mcp,
    // 桥工具在宿主 tools/call 统一审批，避免 Codex 先发工具审批 elicitation。
    config: { url: api.origin + '/mcp/engine/' + mcp.token, tool_timeout_sec: 1800, default_tools_approval_mode: 'approve' },
    async tools() {
      const reply = await engineRpc(mcp.token, async () => ({ method: 'tools/list', id: 1 }));
      return ((reply.body as Json).result.tools as Json[]).map(t => ccTool('codex', t.name, {}, true).name);
    },
    dispose() {
      mcp.dispose();
      if (!init.delegateJobs) jobs.abortAll();
    },
  };
}
