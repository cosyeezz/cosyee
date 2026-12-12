// 服务端内置代理（本地网关）的设置与状态类型，前后端共用。

/** off：不代理（网关若已启动则全部直连）；kernel：内置内核（P2，暂未实现）；system：系统代理；custom：自定义上游 */
export type ProxyMode = 'off' | 'kernel' | 'system' | 'custom';

export interface ProxyKernelSubscription {
  id: string;
  name: string;
  kind: 'mihomo' | 'xray' | 'auto';
  updatedAt: number;
}

export interface ProxySettings {
  mode: ProxyMode;
  /** custom 模式的上游：http://[user:pass@]host:port 或 socks5://[user:pass@]host:port */
  customUrl: string;
  /** 网关监听端口（127.0.0.1），首次启动时分配并持久化；0 = 尚未分配 */
  gatewayPort: number;
  /** 用户追加的直连 CIDR（默认白名单之外） */
  directCidrs: string[];
  /** 用户追加的直连域名后缀（默认白名单之外） */
  directDomains: string[];
  /** true：浏览器保持中文语言，不按出口地区改 locale / Accept-Language */
  keepChinese: boolean;
  monitor: { enabled: boolean; intervalMs: number; etw: boolean };
  kernel: { selected: string | null; subscriptions: ProxyKernelSubscription[] };
}

/** 出口探测结果 */
export interface ProxyExitInfo {
  ip: string;
  /** ISO 3166-1 alpha-2，大写；未知为空串 */
  country: string;
  /** IANA 时区，如 America/Los_Angeles；未知为空串 */
  timezone: string;
  /** 按国家映射出的 Accept-Language，如 en-US,en */
  acceptLanguage: string;
  /** 探测来源（ipinfo.io / ipapi.co / 1.1.1.1） */
  source: string;
  at: number;
}

export interface ProxyUpstreamHealth {
  /** 上游描述（不含密码），如 http://127.0.0.1:7890、socks5://host:1080；无上游为 null */
  upstream: string | null;
  /** 上游是否可达（最近一次检查）；off 模式为 null */
  reachable: boolean | null;
  /** 不可达原因 */
  error?: string;
  /** 最近一次 TCP 检查时间 */
  tcpCheckedAt: number | null;
  /** 最近一次经上游 generate_204 检查时间 / 结果 */
  httpCheckedAt: number | null;
  httpOk: boolean | null;
}

export interface ProxyStatus {
  mode: ProxyMode;
  /** 网关是否在监听 */
  gatewayRunning: boolean;
  gatewayPort: number | null;
  /** 端口被占用改换了新端口时为 true：已运行的会话需要重启 */
  portChanged: boolean;
  health: ProxyUpstreamHealth;
  exit: ProxyExitInfo | null;
  /** 内置浏览器的启动参数与当前代理设置不一致，需要重启浏览器生效 */
  chromeNeedsRestart: boolean;
  /** 当前登记的合法直连连接数 */
  directSockets: number;
}

/** 并入 /api/evolve/network 的简要代理状态 */
export interface ProxyBrief {
  mode: ProxyMode;
  gatewayPort: number | null;
  reachable: boolean | null;
  exitIp: string | null;
  exitCountry: string | null;
  chromeNeedsRestart: boolean;
}

/** 默认直连白名单（CIDR） */
export const DEFAULT_DIRECT_CIDRS: readonly string[] = [
  '127.0.0.0/8',
  '::1/128',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  'fe80::/10',
  '100.64.0.0/10',
];

/** 默认直连白名单（域名后缀；`.x` 与 `x` 均匹配 x 本身及其子域） */
export const DEFAULT_DIRECT_DOMAINS: readonly string[] = ['localhost', '.local', '.ts.net'];
