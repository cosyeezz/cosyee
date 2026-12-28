export type EngineSource = 'agy' | 'pi' | 'codex';
export type EditDiff = { type?: 'diff'; path: string; oldText?: string | null; newText: string };

export type EngineEvent =
  /** agy 发 session/prompt 前合成（无 start update），pi agent_start。 */
  | { type: 'turnStart'; model?: string; tools?: string[]; skills?: string[] }
  /** agy agent_message_chunk，pi message_update.text_delta。 */
  | { type: 'textDelta'; text: string }
  /** agy agent_thought_chunk，pi message_update.thinking_delta。 */
  | { type: 'thinkingDelta'; text: string; estimatedTokens?: number }
  /** agy tool_call，pi message_update.toolcall_start 或 tool_execution_start。 */
  | { type: 'toolStart'; id: string; name: string; input: Record<string, unknown>; bridge?: boolean }
  /** 仅 pi message_update.toolcall_delta，agy 无参数增量。 */
  | { type: 'toolInputDelta'; id: string; delta: string }
  /** agy tool_call_update 的 completed/failed（content 中的 diff），pi tool_execution_end。 */
  | { type: 'toolEnd'; id: string; output: string | unknown[]; isError: boolean; diff?: EditDiff | EditDiff[] }
  /** agy usage_update + session/prompt.usage，pi message_end.message.usage + get_session_stats。每次模型调用的用量。 */
  | { type: 'usage'; input: number; output: number; cacheRead: number; cacheWrite: number; contextUsed: number; contextWindow: number; costUSD?: number }
  /** agy 宿主发 /compact 前合成，pi compaction_start。 */
  | { type: 'compactStart'; trigger?: 'manual' | 'auto' }
  /** agy /compact 返回或同轮已恢复业务工具，pi compaction_end。 */
  | { type: 'compactEnd'; summary?: string; resumedInTurn?: { after: number } }
  /** agy 最后一个 session/prompt 返回，pi agent_end + message_end.stopReason。 */
  | { type: 'turnEnd'; stopReason: string; error?: string }
  /** agy agent_message_chunk、pi message_end.errorMessage 文本识别，无专用事件。 */
  | { type: 'rateLimit'; resetsAt?: number; text: string }
  /** agy current_mode_update，pi 仅扩展桥工具合成。 */
  | { type: 'mode'; mode: 'plan' | 'auto' }
  /** 两者均由委派桥提供。agy 原生 update 无法区分子代理，pi 无原生子代理事件。 */
  | { type: 'subagent'; parentToolId: string; event: EngineEvent };
