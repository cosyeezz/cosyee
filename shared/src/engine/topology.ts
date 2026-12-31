/**
 * 网络拓扑契约：账号 / 浏览器身份 → Namespace → 节点。服务端由 I 组实现，页面由 J 组使用。
 *
 * - 虚拟机账号有三种联网状态：没配置，不能联网；选了节点，只走节点；
 *   选了直连，只走本机网络。三者互不转换，节点故障一律阻断，不会改成直连。
 * - 节点密钥、订阅地址永远不出现在返回给页面的数据里。
 * - 所有修改都是：先预览影响，用户确认，再带着预览令牌应用。
 */
import type { EgressInfo, EngineError, EngineType, SessionKind } from './contract.ts';

export type TopologyMember =
  | { kind: 'account'; type: EngineType; accountId: string }
  | { kind: 'browser'; profileId: string };

/** 落盘形状；一个成员同时只属于一个 Namespace */
export type TopologyBinding = TopologyMember & { namespaceId: string };

export function topologyMemberKey(m: TopologyMember): string {
  return m.kind === 'account' ? `account:${m.type}:${m.accountId}` : `browser:${m.profileId}`;
}

export interface TopologyExit {
  ip: string;
  country?: string;
  city?: string;
  org?: string;
  checkedAt: number;
}

/** 内置的直连分组：第一次有成员选直连时建立，搬空后删除；不能改名、删除或挂节点。 */
export const DIRECT_NAMESPACE_ID = 'direct';

export interface TopologyNamespace {
  id: string;
  name: string;
  /** 没有值按 'node'；'direct' 只用于内置直连分组 */
  kind?: 'node' | 'direct';
  nodeId: string | null;
  state: EgressInfo['state'];
  reason?: string;
  /** 最近一次核验到的实际出口 */
  exit?: TopologyExit;
}

export interface TopologyNode {
  id: string;
  name: string;
  /** 展示用：ss、vmess、trojan、hysteria2、socks5 等 */
  protocol: string;
  /** 主机名和端口，不含凭据 */
  address?: string;
  source: 'manual' | 'subscription' | 'imported';
  subscriptionId?: string;
  region?: string;
  state: 'unknown' | 'testing' | 'ok' | 'failed';
  latencyMs?: number | null;
  exit?: TopologyExit;
  checkedAt?: number;
  error?: string;
}

export interface TopologySubscription {
  id: string;
  name: string;
  nodeCount: number;
  updatedAt?: number;
  expiresAt?: number;
  usedBytes?: number;
  totalBytes?: number;
  error?: string;
}

export interface TopologyMemberInfo {
  member: TopologyMember;
  label: string;
  /** 引擎或浏览器的显示名和图标资源名 */
  groupLabel: string;
  icon?: string;
  namespaceId: string | null;
  /** 共用一份登录态、会跟着一起移动的成员 */
  linked?: TopologyMember[];
  /** 不能放进 Namespace 的原因；有值时页面禁止拖入并显示原因 */
  locked?: string;
  /** 只读配置或残留绑定：只能解除绑定，不能绑入 Namespace */
  unbindOnly?: boolean;
  /** 账号或浏览器配置已删除、仅剩绑定记录 */
  missing?: boolean;
  /** 这种账号还不能在虚拟机里运行的原因 */
  unsupported?: string;
  /** 只能选直连、不能选节点的原因；这种账号在本机运行 */
  directOnly?: string;
  /** 正在运行的会话或页签数 */
  active: number;
}

/** 运行代理账号的 Linux 虚拟机；kind='none' 时 state 应为 'unsupported' 并给出 reason */
export interface EngineVmStatus {
  kind: 'wsl2' | 'macos' | 'none';
  state: 'unsupported' | 'missing' | 'installing' | 'stopped' | 'starting' | 'running' | 'fault';
  /** 不支持或故障原因，直接给用户看 */
  reason?: string;
  /** 装完整后才有；stopped 且没有 version 表示上次安装没有完成 */
  version?: string;
  diskBytes?: number;
  memoryBytes?: number;
  /** 0 到 1 */
  progress?: number;
  /** 只在 missing 时出现：wsl 要先装 Windows 的 WSL 组件；restart 组件已装，重启电脑后才能继续 */
  needs?: 'wsl' | 'restart';
}

export interface VmPolicy {
  /** 空闲多久自动关闭，默认 10 */
  idleMinutes: number;
  /** 启动后不自动关闭，不等于开机自启 */
  resident: boolean;
}

export interface VmPolicyView extends VmPolicy {
  activeUses: number;
}

export interface VmDirectory { host: string; guest: string; readOnly: boolean }
export interface VmInstance { id: string; name: string; distro: string; directories: VmDirectory[] }
export interface VmInstanceView extends VmInstance {
  status: EngineVmStatus;
  manuallyStopped: boolean;
  uses: { kind: string; id: string }[];
  accounts: { type: string; accountId: string; name?: string }[];
}
export const VM_INSTANCES_ROUTE = '/api/engine/instances';

export interface TopologyView {
  machine: string;
  /** 运行 Cosyee 的电脑名，用于说明管理员确认窗口弹在哪台电脑 */
  hostName?: string;
  /** 配置版本；状态、延迟、进度变化不改它 */
  version: number;
  /** 不能把成员放进 Namespace；有 blocked 时禁止所有写操作 */
  readOnly?: boolean;
  /** 这次不能运行的原因（虚拟机打不开、被另一个 Cosyee 占用）；有值时 readOnly 也为真，只能查看，虚拟机账号不能联网 */
  blocked?: string;
  vm: EngineVmStatus;
  /** 虚拟机中持有驱动租约的主会话及委派数，不含本机和浏览器。旧对端缺此字段表示未知，停机仍需确认。 */
  vmSessions?: number;
  manuallyStopped?: boolean;
  vmUses?: { kind: string; id: string }[];
  namespaces: TopologyNamespace[];
  nodes: TopologyNode[];
  subscriptions: TopologySubscription[];
  members: TopologyMemberInfo[];
  /** 旧内置代理里还没导入的节点和订阅数；0 时不显示导入入口 */
  importable: { nodes: number; subscriptions: number };
}

export type TopologyChange =
  /** id 由页面生成，便于同一批里接着引用 */
  | { op: 'namespace.create'; id: string; name: string; nodeId?: string | null }
  | { op: 'namespace.rename'; id: string; name: string }
  /** 其中的成员全部移出，变为没有网络配置 */
  | { op: 'namespace.remove'; id: string }
  | { op: 'namespace.node'; id: string; nodeId: string | null }
  /** namespaceId 为 null 表示移出，变为没有网络配置 */
  | { op: 'bind'; member: TopologyMember; namespaceId: string | null }
  /**
   * 给成员选节点，由服务端决定放进哪个 Namespace：已有用这个节点的就放进去，没有就新建自动分组。
   * 不改任何 Namespace 的节点，所以不影响别的成员；搬空的自动分组会删掉。null 表示取消网络配置，不是直连。
   */
  | { op: 'assign'; member: TopologyMember; nodeId: string | null; direct?: undefined }
  /** 给成员选直连 */
  | { op: 'assign'; member: TopologyMember; direct: true; nodeId?: undefined }
  /** uri 为分享链接或一段 Clash 节点 YAML；只写不读 */
  | { op: 'node.add'; id: string; uri: string; name?: string }
  | { op: 'node.rename'; id: string; name: string }
  | { op: 'node.remove'; id: string; force?: boolean }
  | { op: 'subscription.add'; id: string; url: string; name?: string }
  | { op: 'subscription.refresh'; id: string }
  | { op: 'subscription.remove'; id: string; force?: boolean }
  /** 只读导入旧内置代理的节点和订阅，不改原文件 */
  | { op: 'legacy.import' };

export interface LineUse { vmId: string; vmName: string; member: TopologyMember; label: string }
export interface LineNode extends TopologyNode { expiresAt?: number; stale?: boolean; usedBy: LineUse[] }
export interface LineSubscription extends TopologySubscription { usedBy: LineUse[] }
export interface LinesView {
  version: number; nodes: LineNode[]; subscriptions: LineSubscription[]; readOnly?: boolean; blocked?: string;
}
export type LineChange = Extract<TopologyChange, { op: `node.${string}` | `subscription.${string}` | 'legacy.import' }>;
export interface LinesRequest extends TopologyRequest { changes: LineChange[] }
export interface LinesApply extends LinesRequest { token: string }
export interface LineTest { nodeId: string; vmId?: string }
export interface LinesConflict { error: EngineError; usedBy?: LineUse[]; view?: LinesView }
export const LINES_ROUTES = {
  view: '/api/engine/lines', preview: '/api/engine/lines/preview',
  apply: '/api/engine/lines/apply', test: '/api/engine/lines/test',
} as const;

export interface TopologyRequest {
  /** 页面看到的版本；已过期返回 CONFLICT 和最新的 TopologyView */
  version: number;
  changes: TopologyChange[];
}

export interface TopologyImpact {
  /** 应用时原样带回；期间受影响范围变了会返回 CONFLICT 和新的预览 */
  token: string;
  /** stop：先停止，下次运行走新出口；reconnect：会话不停，网络短暂阻断后自动恢复 */
  sessions: {
    effect: 'stop' | 'reconnect';
    sessionId: string;
    title?: string;
    kind: SessionKind;
    type: EngineType;
    accountId: string;
    running: boolean;
  }[];
  browsers: { effect: 'stop' | 'reconnect'; profileId: string; label: string; tabs: number }[];
  /** 会移动的成员，含因共用登录态被带上的 */
  moves: { member: TopologyMember; label: string; from: string | null; to: string | null; linked?: boolean }[];
  /** 没有出口、会立即断网的 Namespace 等提醒 */
  warnings: string[];
  /** 有值时不能应用 */
  blocked?: string;
}

export interface TopologyApply extends TopologyRequest {
  token: string;
}

/**
 * HTTP 接口。失败统一返回 { error: EngineError } 加下面可能附带的最新数据。
 * 接线时 WebSocket 推送 { t: 'engine.topology', view: TopologyView }，配置、状态、进度变化都推整份。
 */
export const TOPOLOGY_ROUTES = {
  /** GET → TopologyView */
  view: '/api/engine/topology',
  /** POST TopologyRequest → TopologyImpact */
  preview: '/api/engine/topology/preview',
  /** POST TopologyApply → TopologyView；409 → TopologyConflict */
  apply: '/api/engine/topology/apply',
  /** POST { nodeId } → TopologyNode；只测连通和出口，不改配置 */
  test: '/api/engine/topology/test',
  /**
   * POST { action: 'install' | 'start' | 'sleep' | 'stop', force?: boolean } → EngineVmStatus；进度看推送。
   * 虚拟机生命周期操作不经拓扑预览与令牌；停止可能中断会话，调用方需先确认。
   */
  vm: '/api/engine/vm',
} as const;

export interface TopologyConflict {
  error: EngineError;
  view: TopologyView;
  impact?: TopologyImpact;
}
