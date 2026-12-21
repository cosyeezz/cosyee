import type { ToolLoadClass } from '../protocol.ts';
import type { EngineToolInfo } from './contract.ts';

/** 期望如何提供定义。已加载的工具被禁用后，旧上下文仍可能看得到它。 */
export type EngineToolMode = Exclude<ToolLoadClass, 'unknown'> | 'disabled';
export type EngineToolPermission = 'read' | 'write' | 'control';

export interface ToolDriverCapabilities {
  registration: 'sdk-mcp' | 'native';
  /** driver 表示 CLI 自主决定。不能把已登记误报为已延迟加载。 */
  discovery: 'native' | 'driver' | 'none';
  update: 'active-set' | 'next-start';
  visibility: 'reported' | 'unknown';
  callId: 'required' | 'optional';
}

export interface EngineToolStatus extends EngineToolInfo {
  mode: EngineToolMode;
  permission: EngineToolPermission;
  /** 由驱动盘点回执提供，与策略 enabled、模型可见 visible 分开。 */
  registered: boolean | null;
  /** 工具仍然配置为开启，当前计划禁止写入。 */
  blockedByPlan?: true;
  /** 最新授权已经拒绝，但驱动仍报告先前的登记或可见性。 */
  inactive?: true;
}

/** 沿用原工具调用编号。仅作展示关联，不用来签发权限或追加聊天消息。 */
export interface EngineToolActivity {
  callId: string;
  toolUseId?: string;
  toolId?: string;
  name?: string;
  source?: EngineToolInfo['source'];
  server?: string;
  /** 预先取消或拒绝时没有 running，不应补造工具执行卡。 */
  started: boolean;
  phase: 'running' | 'success' | 'denied' | 'error' | 'cancelled';
}

/** 服务内的盘点。投影到上下文面板时只传状态和运行中工具名。 */
export interface EngineToolSnapshot {
  tools: EngineToolStatus[];
  running: EngineToolActivity[];
  driver: ToolDriverCapabilities;
  withheld?: string[];
}
