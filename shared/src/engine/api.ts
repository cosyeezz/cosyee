/**
 * 页面用的 Engine HTTP 接口：服务端由 F 组实现，页面由 G 组使用。
 *
 * - 会话的发送、排队、中断、答复、事件推送沿用现有 WebSocket 消息，这里不重复。
 * - 查询参数都可省略；machine 不传指本机。失败返回 { error: EngineError }。
 * - 跨机请求由本机服务端转发，页面只连自己的服务端。
 */
import type {
  CapabilityDecl,
  ConfigureResult,
  ConfigureSession,
  EngineAccountInfo,
  EngineContextUsage,
  EngineDescriptor,
  EngineMcpInfo,
  EngineModel,
  EngineSessionInfo,
  EngineSkillInfo,
  EngineToolInfo,
  EngineType,
  QuotaInfo,
  ResourcePolicy,
} from './contract.ts';

/** tools、skills、mcp 的查询范围；有 sessionId 时以该会话为准 */
export interface EngineScopeQuery {
  machine?: string;
  accountId?: string;
  cwd?: string;
  sessionId?: string;
}

export interface EngineAccountQuery {
  machine?: string;
  accountId?: string;
  fresh?: boolean;
}

/** 会话头部、面板按 capabilities 决定显示哪些入口 */
export interface EngineSessionView {
  info: EngineSessionInfo;
  capabilities: CapabilityDecl[];
}

export interface EngineInvokeBody {
  cap: string;
  op: string;
  payload: unknown;
}

const seg = encodeURIComponent;

export const ENGINE_ROUTES = {
  /** GET ?machine → EngineDescriptor[] */
  engines: '/api/engines',
  /** GET ?machine → EngineAccountInfo[] */
  accounts: (type: EngineType) => `/api/engines/${seg(type)}/accounts`,
  /** GET EngineAccountQuery → EngineModel[] */
  models: (type: EngineType) => `/api/engines/${seg(type)}/models`,
  /** GET EngineAccountQuery → QuotaInfo | null */
  quota: (type: EngineType) => `/api/engines/${seg(type)}/quota`,
  /** GET EngineScopeQuery → EngineToolInfo[] */
  tools: (type: EngineType) => `/api/engines/${seg(type)}/tools`,
  /** GET EngineScopeQuery → EngineSkillInfo[] */
  skills: (type: EngineType) => `/api/engines/${seg(type)}/skills`,
  /** GET EngineScopeQuery → EngineMcpInfo[] */
  mcp: (type: EngineType) => `/api/engines/${seg(type)}/mcp`,
  /** GET ?machine → ResourcePolicy；PUT ResourcePolicy → ResourcePolicy */
  policy: (type: EngineType) => `/api/engines/${seg(type)}/policy`,
  /** GET ?machine → EngineSessionView；PATCH ConfigureSession → ConfigureResult */
  session: (id: string) => `/api/engine/sessions/${seg(id)}`,
  /** GET ?machine → EngineContextUsage | null */
  context: (id: string) => `/api/engine/sessions/${seg(id)}/context`,
  /** POST EngineInvokeBody → 该操作的返回值 */
  invoke: (id: string) => `/api/engine/sessions/${seg(id)}/invoke`,
} as const;

/** 各接口的返回类型，两端共用 */
export interface EngineApiResponses {
  engines: EngineDescriptor[];
  accounts: EngineAccountInfo[];
  models: EngineModel[];
  quota: QuotaInfo | null;
  tools: EngineToolInfo[];
  skills: EngineSkillInfo[];
  mcp: EngineMcpInfo[];
  policy: ResourcePolicy;
  session: EngineSessionView;
  configure: ConfigureResult;
  context: EngineContextUsage | null;
}

export interface EngineApiBodies {
  policy: ResourcePolicy;
  configure: ConfigureSession;
  invoke: EngineInvokeBody;
}
