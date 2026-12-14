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
  proxyDomains: string[];
  blockDomains: string[];
  rules: { cnDomains: boolean; cnIp: boolean; ads: boolean; autoUpdate: boolean };
  /** 仅委派任务及其子进程绕过代理 */
  directBackends: import('./protocol.js').DelegateBackendId[];
  /** 内置浏览器语言：'auto' 跟随出口地区；否则为 BROWSER_LANGS 里的 BCP47 代码。只在代理开启时下发 */
  browserLang: BrowserLang;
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

export type ProxyReadinessState = 'off' | 'connecting' | 'ready' | 'failed';

export interface ProxyReadiness {
  state: ProxyReadinessState;
  error?: string;
  since: number;
}

export interface ProxyStatus {
  readiness: ProxyReadiness;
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
export interface ProxyRulesView {
  sets: {
    id: 'cnDomains' | 'cnIp' | 'ads';
    enabled: boolean;
    count: number;
    skipped: number;
    version: string | null;
    updatedAt: number | null;
  }[];
  autoUpdate: boolean;
  updating: boolean;
  lastCheckAt: number | null;
  lastError?: string;
  via?: string;
}

/** 内置浏览器可选语言；label 为本族文字，zh 为中文名 */
export const BROWSER_LANGS = [
  { value: 'auto', label: '跟随出口地区', zh: '自动' },
  { value: 'zh-CN', label: '中文（简体）', zh: '简体中文' },
  { value: 'zh-TW', label: '繁體中文（台灣）', zh: '繁体中文（台湾）' },
  { value: 'zh-HK', label: '繁體中文（香港）', zh: '繁体中文（香港）' },
  { value: 'en-US', label: 'English (US)', zh: '英语（美国）' },
  { value: 'en-GB', label: 'English (UK)', zh: '英语（英国）' },
  { value: 'ja-JP', label: '日本語', zh: '日语' },
  { value: 'ko-KR', label: '한국어', zh: '韩语' },
  { value: 'hi-IN', label: 'हिन्दी', zh: '印地语' },
  { value: 'id-ID', label: 'Bahasa Indonesia', zh: '印尼语' },
  { value: 'vi-VN', label: 'Tiếng Việt', zh: '越南语' },
  { value: 'th-TH', label: 'ไทย', zh: '泰语' },
  { value: 'es-ES', label: 'Español', zh: '西班牙语' },
  { value: 'pt-BR', label: 'Português (Brasil)', zh: '葡萄牙语（巴西）' },
  { value: 'fr-FR', label: 'Français', zh: '法语' },
  { value: 'de-DE', label: 'Deutsch', zh: '德语' },
  { value: 'it-IT', label: 'Italiano', zh: '意大利语' },
  { value: 'ru-RU', label: 'Русский', zh: '俄语' },
  { value: 'tr-TR', label: 'Türkçe', zh: '土耳其语' },
  { value: 'nl-NL', label: 'Nederlands', zh: '荷兰语' },
  { value: 'pl-PL', label: 'Polski', zh: '波兰语' },
  { value: 'uk-UA', label: 'Українська', zh: '乌克兰语' },
  { value: 'ar-SA', label: 'العربية', zh: '阿拉伯语' },
] as const;
export type BrowserLang = (typeof BROWSER_LANGS)[number]['value'];
export const DEFAULT_BROWSER_LANG: BrowserLang = 'zh-CN';
export function isBrowserLang(v: unknown): v is BrowserLang {
  return typeof v === 'string' && BROWSER_LANGS.some((l) => l.value === v);
}
/** 指定语言的 Accept-Language 列表：xx-YY,xx,en（英语不重复追加 en）；不带 q 值，Chrome 下发时自行加权 */
export function acceptLanguageOf(lang: Exclude<BrowserLang, 'auto'>): string {
  const base = lang.split('-')[0];
  return base === 'en' ? `${lang},en` : `${lang},${base},en`;
}

/** TUN 类工具的 fake-ip 段：泄露事件远端落在这里时无法确定真实目标，不给一键加入直连 */
export const FAKE_IP_CIDR = '198.18.0.0/15';

export interface ProxyLeakEvent {
  kind?: string;
  backend?: string;
  cmd?: string;
  handled?: 'ignore' | 'direct';
  handledAt?: number;
  id: string;
  pid: number;
  name: string;
  chain: string[];
  remote: string;
  remotePort: number;
  /** 远端 IP 对应的域名（Windows 从系统 DNS 缓存取；取不到为空） */
  host?: string;
  hostSource?: 'dns-cache';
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
