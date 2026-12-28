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
  delegateState?: 'resuming' | 'paused' | 'stopped';
  /** 当前会话有正式归属的委派索引（不受任务表淘汰影响）。 */
  owned?: boolean;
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
  /** 有历史正文时用于按需读取，正文不随汇总下发。 */
  historyId?: string;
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

/** 一条会话间消息（session_send）：out = 本会话发给对方，in = 对方发来 */
export interface ActivitySessionMsg {
  dir: 'out' | 'in';
  /** 对方会话 id */
  peer: string;
  /** 对方机器：out 取工具入参 machine（不传为本机，留空）；in 取来源行（发送方机器名） */
  machine?: string;
  /** in：来源行里带的对方会话标题 */
  title?: string;
  text: string;
  /** out：steer / queue */
  mode?: 'steer' | 'queue';
  /** out：发送中 / 已写入信箱 / 失败（校验失败、送达失败通知、所在轮中断没拿到结果） */
  status?: 'sending' | 'sent' | 'failed';
  error?: string;
  /** out：消息 id（成功时） */
  msgId?: string;
  /** out：session_send 的 tool_use id */
  toolUseId?: string;
  at?: number;
  /** 所在轮次在全量活跃分支里的 0-based 绝对序号 */
  turn: number;
}

export interface SessionActivity {
  version: string;
  subagents: ActivitySubagent[];
  /** 主会话的 skill 加载，按时间顺序 */
  skills: ActivitySkill[];
  mcp: ActivityMcpCall[];
  toolCalls: Record<string, { main: number; sub: number }>;
  skillCalls: Record<string, { model: number; user: number; sub: number }>;
  /** 会话间消息收发记录，按时间顺序（旧服务端没有） */
  sessionMsgs?: ActivitySessionMsg[];
}
