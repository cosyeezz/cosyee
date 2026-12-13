// 服务端内置代理（本地网关）的设置与状态类型，前后端共用。

/** off：不代理（网关若已启动则全部直连）；kernel：内置内核（mihomo / Xray）；system：系统代理；custom：自定义上游 */
export type ProxyMode = 'off' | 'kernel' | 'system' | 'custom';

export interface ProxyKernelSubscription {
  id: string;
  name: string;
  kind: 'mihomo' | 'xray' | 'auto';
  updatedAt: number;
}

export interface ProxySettings {
  mode: ProxyMode;
  /** 最近一次开启时用的方式：总开关关掉（mode=off）后再打开，恢复到这里 */
  lastMode?: Exclude<ProxyMode, 'off'>;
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

export type ProxyKernelKind = 'mihomo' | 'xray';

/** 订阅（给前端看；订阅 URL 与节点明细属敏感数据，不下发） */
export interface ProxySubscriptionView {
  id: string;
  name: string;
  /** 用户设定：auto 按格式自动选 */
  kind: 'mihomo' | 'xray' | 'auto';
  /** 按格式识别出的内核；未拉取过为 null */
  detected: ProxyKernelKind | null;
  /** 实际使用的内核 */
  effective: ProxyKernelKind | null;
  /** url：订阅链接；inline：直接粘贴的内容 */
  source: 'url' | 'inline';
  /** 订阅链接的主机名（脱敏展示） */
  host: string | null;
  updatedAt: number;
  nodeCount: number;
  /** 逐条解析错误（最多 20 条） */
  errors: string[];
  /** 最近一次拉取失败原因 */
  lastError?: string;
  /** 最近一次拉取经由：节点 / 系统代理 / 直连 */
  fetchedVia?: string;
}

export interface ProxyNodeView {
  id: string;
  subId: string;
  name: string;
  type: string;
  server: string;
  port: number;
  /** 承载该节点的内核；该订阅所选内核不支持此节点为 null */
  kernel: ProxyKernelKind | null;
  /** 本地入站端口（内核运行时） */
  localPort: number | null;
  delayMs: number | null;
  delayError?: string;
  testedAt?: number;
}

export interface ProxyKernelState {
  kind: ProxyKernelKind;
  installed: boolean;
  version: string | null;
  /** 正在下载安装 */
  installing: boolean;
  running: boolean;
  pid: number | null;
  error?: string;
}

/** GET /api/proxy/kernel */
export interface ProxyKernelView {
  subscriptions: ProxySubscriptionView[];
  nodes: ProxyNodeView[];
  selected: string | null;
  kernels: ProxyKernelState[];
  /** 订阅存放处：vault 或本地文件 */
  storage: 'vault' | 'file';
  /** vault 已启用但锁着：订阅读不出来，内核无法启动 */
  vaultLocked: boolean;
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
  gatewayError?: string;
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
/** 直连列表的预置条目：国内视频平台及其 CDN（可在直连列表里删除） */
export const VIDEO_DIRECT_DOMAINS: readonly string[] = [
  'douyin.com', 'douyinvod.com', 'douyinpic.com', 'iesdouyin.com',
  'bilibili.com', 'b23.tv', 'bilivideo.com', 'bilivideo.cn', 'hdslb.com',
  'xiaohongshu.com', 'xhslink.com', 'xhscdn.com',
];

export interface ProxyLeakEvent {
  id: string;
  pid: number;
  name: string;
  chain: string[];
  remote: string;
  remotePort: number;
  state: string;
  firstAt: number;
  lastAt: number;
  count: number;
}
export interface ProxyMonitorView {
  enabled: boolean;
  running: boolean;
  method: 'poll' | 'etw';
  platform: string;
  intervalMs: number;
  lastScanAt: number | null;
  scanMs: number | null;
  trackedPids: number;
  error?: string;
  events: ProxyLeakEvent[];
  recentCount: number;
}
export type ProxyCheckStatus = 'pass' | 'fail' | 'warn' | 'skip';
export interface ProxySelfCheckItem { id: string; label: string; status: ProxyCheckStatus; detail: string }
export interface ProxySelfCheckResult { at: number; durationMs: number; ok: boolean; items: ProxySelfCheckItem[] }
