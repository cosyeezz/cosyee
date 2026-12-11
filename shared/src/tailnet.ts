// 工具箱「Tailscale」（节点管理）的接口类型。
//
// 路由（server/src/http.ts tailnetRoutes）：
//   GET  /api/tailnet/status                 本机 tailscaled 看到的全部节点 + 装了 Cosyee 的节点的远程状态
//   POST /api/tailnet/rename  {target,name}  改主机名（target 为 'self' 或对端 Tailscale IP，对端经其 7879 /manage/v1/tailnet/rename）
//   POST /api/tailnet/restart {target}       重连（tailscale down + up）
//   POST /api/tailnet/relay      {target,enabled} 设为 / 取消对端中继（UDP 41642），并通过官方 API 读写访问策略 grant
//   POST /api/tailnet/bypass-tun {target,enabled} 开关 Windows 绕开代理 TUN（%ProgramData%\Cosyee\tailscale\bypass-tun）
//   GET  /api/tailnet/admin                  网页会话：后台的机器列表（未登录时 loggedIn=false）
//   POST /api/tailnet/admin/delete      {ids}       删除机器（前端先列清单让用户确认）
//   POST /api/tailnet/admin/rename      {id,name}   在后台改机器名
//   POST /api/tailnet/admin/key-expiry  {id,disabled} 关闭 / 恢复 key 过期

/** 对端 7879 /manage/v1/tailnet/status 的返回（client/src-tauri/src/tailnet/system.rs NodeStatus） */
export interface TailnetRemoteStatus {
  /** Cosyee 内置的系统级 tailscaled 版本；官方客户端时为 null */
  builtin: string | null;
  cli: boolean;
  daemon: { backendState: string; name: string; ips: string[]; tailnet: string | null; authURL: string | null } | null;
  relayPort: number | null;
  /** Windows 绕开代理 TUN 开关；非 Windows 或旧版客户端为 null / undefined */
  bypassTun?: boolean | null;
  os: string;
}

export interface TailnetNode {
  /** tailscaled 的节点 ID（status --json 的 ID） */
  id: string;
  /** MagicDNS 短名 */
  name: string;
  dns: string;
  hostName: string;
  ip: string;
  ips: string[];
  os: string;
  self: boolean;
  online: boolean;
  lastSeen: string | null;
  keyExpiry: string | null;
  expired: boolean;
  /** 装了 Cosyee 客户端（7879 可达）时的远程状态；本机为本机 7879 的状态 */
  cosyee: TailnetRemoteStatus | null;
}

export interface TailnetOverview {
  backendState: string;
  version: string;
  /** MagicDNS 后缀（xxx.ts.net） */
  tailnet: string;
  self: TailnetNode | null;
  peers: TailnetNode[];
  /** 读不到本机 tailscaled 时的原因 */
  error?: string;
}

/** 授权节点当对端中继的 ACL grant 规则（可直接粘到 Tailscale 访问策略的 grants 数组里） */
export function relayGrantText(ip: string): string {
  return `{"src": ["autogroup:member"], "dst": [${JSON.stringify(ip)}], "app": {"tailscale.com/cap/relay": []}}`;
}

export type TailnetRelayGrantStatus = 'added' | 'exists' | 'removed' | 'no_permission' | 'no_credential';

export interface TailnetRelayGrantResult {
  grant: TailnetRelayGrantStatus;
  /** 可直接复制到 Tailscale ACL grants 里的规则文本 */
  grantText: string;
  error?: string;
}

export interface TailnetOpResult extends Partial<TailnetRelayGrantResult> {
  ok: true;
  relayPort?: number | null;
  bypassTun?: boolean | null;
}

/** 后台机器列表里的一项（字段从后台网页的内部接口归一化而来） */
export interface TailnetAdminMachine {
  /** 后台用的机器 ID（删除、改名时用） */
  id: string;
  /** tailscaled 的节点 ID，用来和 TailnetNode.id 对上；后台没给时为空 */
  nodeId: string;
  name: string;
  addresses: string[];
  os: string;
  clientVersion: string;
  lastSeen: string | null;
  online: boolean;
  keyExpiryDisabled: boolean;
  expires: string | null;
}

export interface TailnetAdminState {
  loggedIn: boolean;
  machines: TailnetAdminMachine[];
  /** 后台页地址，失败时给用户手动打开 */
  consoleUrl: string;
  error?: string;
}

export interface TailnetAdminBatchResult {
  done: string[];
  /** 第一个失败的 ID 和原因；失败后不再继续 */
  failed?: { id: string; error: string };
}
