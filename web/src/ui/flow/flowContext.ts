// 会话流里技能 / MCP 面板用到的会话级信息，经 context 传入，避免给 TurnView 加一堆 props、破坏 memo。
// 工作目录取自 FilesContext.cwd；这里只放 MCP 服务器名与技能正文加载函数。没有 Provider 时用默认值。
import { createContext, useContext } from 'react';
import type { DelegateJobInfo, PeerOrigin, PendingPrompt, PriceTable, SessionSummary, SubagentConfig } from '@cosyee/shared';
import { api } from '../../core/api';

export type SkillLoader = typeof api.getSkillContent;

export const defaultSkillLoader: SkillLoader = (...args) => api.getSkillContent(...args);

export interface FlowMeta {
  /** SessionMeta.mcpServers 的服务器名，用来解析 mcp__ 工具名 */
  mcpServers: readonly string[];
  loadSkill: SkillLoader;
  /** 子代理设置（旧记录缺 route 时，列表行用它推断后端和模型） */
  subagentConfig?: SubagentConfig | null;
  /** 价格表：子代理列表行按它折算花费；缺省不显示金额 */
  pricing?: PriceTable;
  /** 委派任务快照：列表行取开始 / 结束时间算耗时 */
  delegates?: readonly DelegateJobInfo[];
  /** 待处理的 intent 请求（按 toolUseId 建索引，挂在对应工具步骤处） */
  pendingPrompts?: ReadonlyMap<string, PendingPrompt>;
  /** 按会话 id 查摘要（用于会话间消息展示标题与状态点） */
  findSession?: (id: string) => SessionSummary | undefined;
  /** 跳转到目标会话 */
  onJumpSession?: (sessionId: string) => void;
  /** 需要展开并定位的 tool_use（seq 递增触发所属轮展开） */
  focusTool?: { id: string; seq: number } | null;
  /** 跨机协同：当前会话的来源机器与会话（本机会话为空） */
  peer?: PeerOrigin;
  /** 当前会话 id（草图画布按会话暂存改动）；草稿 / 没有会话时为空 */
  sessionId?: string;
}

const EMPTY: readonly string[] = [];
export const FlowMetaContext = createContext<FlowMeta>({ mcpServers: EMPTY, loadSkill: defaultSkillLoader });
export const useFlowMeta = (): FlowMeta => useContext(FlowMetaContext);
