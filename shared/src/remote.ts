// 工具箱「Tailscale」设备行「远程连接」的接口类型（服务端 server/src/tailnet/remote.ts）。
//
// 路由（server/src/http.ts → remoteRoutes）：
//   GET    /api/remote/:nodeId/check        选连接方式、查本机客户端 / 目标端口 / 已存凭据，给出缺失项
//   POST   /api/remote/:nodeId/credential   {username, password?} 保存账号（密码只进系统凭据库）；仅本机
//   DELETE /api/remote/:nodeId/credential   忘记账号与已存密码；仅本机
//   POST   /api/remote/:nodeId/connect      拉起系统 / 官方客户端；仅本机
//   POST   /api/remote/:nodeId/action       {action} 安装 / 更新客户端、配置 SSH 密钥（后台任务）；open-accessibility 同步打开 Mac 的辅助功能设置；仅本机
//   GET    /api/remote/:nodeId/rdp          下载 .rdp（目标是 Windows 时，远程打开页面也可用）

/** rdp=远程桌面协议（mstsc / Windows App）；rustdesk=RustDesk 直连；vnc=macOS 屏幕共享；ssh=终端 */
export type RemoteMethod = 'rdp' | 'rustdesk' | 'vnc' | 'ssh';

/** 可在面板上点的操作 */
/** open-accessibility：打开 macOS 系统设置 → 辅助功能（同步执行，不是后台任务） */
export type RemoteAction = 'install-client' | 'update-client' | 'setup-ssh-key' | 'install-host' | 'open-accessibility';

export interface RemoteIssue {
  /** 机读代码：client-missing / client-outdated / port-closed / offline / credential-missing / ssh-key / not-local / unsupported / host-* */
  code: string;
  text: string;
  /** 可一键处理时给出操作 */
  action?: RemoteAction;
  /** 只能在对方机器上执行的命令（给用户复制） */
  command?: string;
}

export interface RemoteClientInfo {
  /** 展示名：远程桌面连接 / Windows App / RustDesk / 屏幕共享 / OpenSSH */
  name: string;
  installed: boolean;
  version: string | null;
  /** 上游最新版本；查不到为 null */
  latest: string | null;
  /** 安装来源：system=系统自带；appstore=App Store（只检测不更新）；其余为 Cosyee 可管理 */
  source: 'system' | 'appstore' | 'pkg' | 'dmg' | 'msi' | 'other' | null;
}

export interface RemoteJob {
  action: RemoteAction;
  state: 'running' | 'done' | 'failed';
  message: string;
  at: number;
}

/** 本机作为被控端的状态（目标是本机时返回） */
export interface RemoteHostStatus {
  /** windows：远程桌面是否开启；mac：屏幕共享是否开启 */
  native: { name: string; enabled: boolean; port: number };
  /** mac：RustDesk 直连（Windows 连 Mac 需要） */
  rustdesk: { installed: boolean; version: string | null; directPort: boolean } | null;
}

export interface RemoteCheck {
  nodeId: string;
  name: string;
  /** 连接用的地址（Tailscale IPv4，没有则 MagicDNS 名） */
  host: string;
  dnsName: string;
  targetOs: string;
  online: boolean;
  /** 页面是否在 Cosyee 所在机器本机打开：只有本机能拉起客户端、保存凭据 */
  local: boolean;
  /** 本机看过去的连接方式；不支持为 null */
  method: RemoteMethod | null;
  port: number | null;
  /** 端口是否可达；未探测为 null */
  portOpen: boolean | null;
  client: RemoteClientInfo | null;
  credential: {
    /** 这种方式是否由 Cosyee 录入账号 / 密码 */
    needed: boolean;
    /** 表单是否需要密码框（ssh / vnc 不要） */
    password: boolean;
    /** 是否需要账号 */
    username: boolean;
    saved: boolean;
    savedUser: string | null;
  };
  /** 现在点「连接」就能直接拉起 */
  ready: boolean;
  issues: RemoteIssue[];
  /** 风险与说明（如本机进程参数可短暂看到密码） */
  notes: string[];
  /** 目标是 Windows 时可下载 .rdp */
  rdpDownload: boolean;
  /** 目标是本机时：作为被控端的状态 */
  hostStatus: RemoteHostStatus | null;
  job: RemoteJob | null;
}

export interface RemoteCredentialInput {
  username: string;
  password?: string;
}

export interface RemoteResult {
  ok: true;
  message: string;
  /** accessibility：Mac 本机没有给 Cosyee 辅助功能权限，Windows App 里的书签没能自动按下，前端应展示授权引导 */
  guide?: 'accessibility';
}
