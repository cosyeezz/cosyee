// 会话级活动汇总：由服务端基于全量活跃分支计算，供前端在不依赖已加载轮次的前提下展示
// 子代理列表、技能加载、MCP 调用与工具/技能累计次数。
import type { DelegateRunRoute } from './protocol.ts';

export interface ActivitySubagent {
  toolUseId: string;
  title: string;
  subagentType?: string;
  delegate?: boolean;
  background?: boolean;
  /** 委派以索引/内存任务表状态为准（running/resuming/paused 均映射为 running，另附 delegateState） */
  status: 'running' | 'done' | 'error';
  delegateState?: 'resuming' | 'paused';
  model?: string;
  effort?: string;
  route?: DelegateRunRoute;
  startedAt?: number;
  endedAt?: number;
  /** 所在轮次在全量活跃分支里的 0-based 绝对序号（与 history 分页 range.startTurn / 前端 turnOffset 一致） */
  turn: number;
  /** 原生子代理 agent id */
  taskId?: string;
}

export interface ActivitySkill {
  name: string;
  source: 'model' | 'user';
  status: 'loaded' | 'error';
  turn: number;
  at?: number;
}

export interface ActivityMcpCall {
  server: string;
  tool: string;
  calls: number;
}

export interface SessionActivity {
  version: string;
  subagents: ActivitySubagent[];
  /** 主会话的 skill 加载，按时间顺序 */
  skills: ActivitySkill[];
  mcp: ActivityMcpCall[];
  toolCalls: Record<string, { main: number; sub: number }>;
  skillCalls: Record<string, { model: number; user: number; sub: number }>;
}
