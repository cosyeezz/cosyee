import type { CosyeeToolCall, CosyeeToolResult } from '../contract.js';
import type { ToolHandler } from './tools.js';
import { createSkillHandler, type SkillHandlerDeps } from './skill.js';
import type { DelegateCtx, DelegateJobs } from '../../delegate/jobs.js';
import { sessionSendOkText, type SessionSendResult } from '../../collab/sessionMsg.js';
import { vaultTools } from '../../vault/mcp.js';

export type ConfirmIntentOutcome =
  | { outcome: 'confirmed' | 'timeout' | 'cancelled' }
  | { outcome: 'corrected'; text: string };

export interface ConfirmIntentCards {
  intent(understanding: string, toolUseId?: string): Promise<ConfirmIntentOutcome>;
}

export interface VaultHostDeps {
  vault: Parameters<typeof vaultTools>[0]['vault'];
  cards: Parameters<typeof vaultTools>[0]['cards'];
  currentTurnUserId: (sessionId: string) => string | undefined;
}

export interface HostToolHandlerDeps {
  jobsFor(sessionId: string): DelegateJobs | null | undefined;
  ctxFor(sessionId: string): DelegateCtx;
  sessionMessenger?: { send(fromSessionId: string, args: Record<string, unknown>): Promise<SessionSendResult> };
  /** 与旧 runner 相同：注入时才注册 vault 工具，immediate 固定为 false。 */
  vault?: VaultHostDeps;
  confirmIntentFor?(sessionId: string): ConfirmIntentCards | undefined;
  /** 注入时才注册 Skill，供非 Claude 驱动经宿主读取技能正文。 */
  skill?: SkillHandlerDeps;
  /** 注入时才注册 tool_result_search。 */
  recall?: ToolHandler;
}

const DELEGATE_TOOLS = ['delegate', 'delegate_send', 'delegate_stop', 'delegate_result', 'delegate_agents'] as const;
const VAULT_TOOLS = ['vault_save', 'vault_search', 'vault_get', 'vault_request_secret'] as const;

const text = (value: string, isError = false): CosyeeToolResult => ({
  content: [{ type: 'text', text: value }],
  ...(isError ? { isError: true } : {}),
});

/** 宿主侧 Cosyee 工具处理器表；与 createDecisionHost().handlers 合并后交给 createToolRouter。 */
export function createHostToolHandlers(deps: HostToolHandlerDeps): Record<string, ToolHandler> {
  const handlers: Record<string, ToolHandler> = {};

  for (const name of DELEGATE_TOOLS) {
    handlers[name] = async (call: CosyeeToolCall, o?: { signal?: AbortSignal }): Promise<CosyeeToolResult> => {
      const jobs = deps.jobsFor(call.sessionId);
      if (!jobs) return text('委派服务暂不可用', true);
      const ctx = deps.ctxFor(call.sessionId);
      const signal = o?.signal ?? new AbortController().signal;
      return (await jobs.callTool(name, call.args, ctx, call.toolUseId ?? '', signal)) as CosyeeToolResult;
    };
  }

  handlers.session_send = async (call: CosyeeToolCall): Promise<CosyeeToolResult> => {
    const messenger = deps.sessionMessenger;
    if (!messenger) return text('会话间消息暂不可用', true);
    const res = await messenger.send(call.sessionId, call.args ?? {});
    return res.ok ? text(sessionSendOkText(res)) : text(res.error, true);
  };

  if (deps.vault) {
    const vault = deps.vault;
    for (const name of VAULT_TOOLS) {
      handlers[name] = async (call: CosyeeToolCall): Promise<CosyeeToolResult> => {
        const tools = vaultTools({
          vault: vault.vault,
          cards: vault.cards,
          sessionId: call.sessionId,
          currentTurnUserId: () => vault.currentTurnUserId(call.sessionId),
          immediate: false,
        });
        const tool = tools.find((t) => t.def.name === name);
        if (!tool) return text(`未知工具: ${name}`, true);
        return (await tool.call(call.args, { toolUseId: call.toolUseId })) as CosyeeToolResult;
      };
    }
  }

  handlers.confirm_intent = async (call: CosyeeToolCall): Promise<CosyeeToolResult> => {
    if (call.subagent) {
      return text('confirm_intent 只能在主会话调用，不能在子代理中调用。', true);
    }
    const understanding = typeof call.args?.understanding === 'string' ? call.args.understanding.trim() : '';
    if (!understanding) return text('understanding 不能为空。', true);
    const cards = deps.confirmIntentFor?.(call.sessionId);
    if (!cards) return text('confirm_intent 暂不可用', true);
    const result = await cards.intent(understanding, call.toolUseId || undefined);
    if (result.outcome === 'confirmed') return text('confirmed：用户确认，按以上理解执行。');
    if (result.outcome === 'timeout') return text('timeout：倒计时结束用户未反馈，按以上理解执行。');
    if (result.outcome === 'corrected') return text(`corrected：用户纠正如下，按纠正执行：\n${result.text}`);
    return text('cancelled：本轮已中断。');
  };

  if (deps.recall) handlers.tool_result_search = deps.recall;
  if (deps.skill) handlers.Skill = createSkillHandler(deps.skill);

  return handlers;
}
