// 会话流里技能 / MCP 面板用到的会话级信息，经 context 传入，避免给 TurnView 加一堆 props、破坏 memo。
// 工作目录取自 FilesContext.cwd；这里只放 MCP 服务器名与技能正文加载函数。没有 Provider 时用默认值。
import { createContext, useContext } from 'react';
import type { DelegateJobInfo, PriceTable, SkillContent, SubagentConfig } from '@cosyee/shared';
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
}

const EMPTY: readonly string[] = [];
export const FlowMetaContext = createContext<FlowMeta>({ mcpServers: EMPTY, loadSkill: defaultSkillLoader });
export const useFlowMeta = (): FlowMeta => useContext(FlowMetaContext);
