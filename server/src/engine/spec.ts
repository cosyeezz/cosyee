import type { AccountRef, DelegateTuningPolicy, ToolPolicy } from '@cosyee/shared';
import type { ToolDefinition } from './tools/session.js';

/**
 * 会话属性。运行层和适配器只看这些属性，不看会话是主会话还是子代理。
 * 存储记录里的 kind 只用来读已有数据。
 */
export interface SessionSpec {
  sessionId?: string;
  cwd: string;
  account: AccountRef;
  model?: string;
  effort?: string;
  /** ephemeral：用完即弃，不留可续接的原生会话 */
  persistence: 'durable' | 'ephemeral';
  policy: ToolPolicy & {
    /** 宿主只拦自己提供的写入工具，引擎自带的写文件和执行命令靠提示词约束 */
    readOnly?: boolean;
    /** 能否使用引擎自带的子代理 */
    nativeAgents: boolean;
    /** 由调用方注入的工具，和内置工具走同一套权限与执行 */
    extraTools?: ToolDefinition[];
  };
  launch: {
    settingSources?: string[];
    skipPermissions?: boolean;
    tuning?: DelegateTuningPolicy;
    /** 进程池隔离：不同用途不共用常驻进程 */
    pool: 'main' | 'task' | 'text';
  };
  origin: {
    source: 'user' | 'host' | 'peer';
    /** 发起会话 */
    parent?: string;
    task?: string;
    role?: string;
    /** 谁记账。delegate 只由任务管理记一次，用量账本看到它直接跳过 */
    accounting: 'main' | 'delegate' | 'skip';
  };
  visibility: 'sidebar' | 'hidden';
}
