// 会话流里技能 / MCP 面板用到的会话级信息，经 context 传入，避免给 TurnView 加一堆 props、破坏 memo。
// 工作目录取自 FilesContext.cwd；这里只放 MCP 服务器名与技能正文加载函数。没有 Provider 时用默认值。
import { createContext, useContext } from 'react';
import type { DelegateJobInfo, PeerOrigin, PendingPrompt, PlanBrief, PriceTable, SessionSummary, SkillContent, SubagentConfig } from '@cosyee/shared';
import { api } from '../../core/api';

export type SkillLoader = (name: string, cwd?: string) => Promise<SkillContent>;

/** 默认：core/api 的 getSkillContent（读磁盘 SKILL.md） */
export const defaultSkillLoader: SkillLoader = (name, cwd) => api.getSkillContent(name, cwd);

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
  /** 当前会话转到新会话执行的计划列表（ExitPlanMode tool_use id → 执行会话 id） */
  planHandoffs?: readonly { toolUseId: string; to: string }[];
  /** 当前会话最近一次计划摘要（用于判断超时自动批准） */
  planBrief?: PlanBrief;
  /** 待处理的 intent / plan 请求（按 toolUseId 建索引，挂在对应工具步骤处） */
  pendingPrompts?: ReadonlyMap<string, PendingPrompt>;
  /** 当前会话是执行别的会话的计划而新建的：来源会话与计划块 tool_use id */
  planFrom?: { sessionId: string; toolUseId?: string };
  /** 按会话 id 查摘要（用于计划互链展示标题与状态点） */
  findSession?: (id: string) => SessionSummary | undefined;
  /** 跳转到目标会话，可选定位并高亮某个 tool_use */
  onJumpSession?: (sessionId: string, toolUseId?: string) => void;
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
