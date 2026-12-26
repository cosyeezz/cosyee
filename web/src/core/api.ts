// 前端访问后端的唯一入口。UI 组件只调用这里的函数；开发阶段可以用 web/src/mock 下的数据代替。
import type {
  CapabilityActivity, CapabilityEdit, CapabilityMatches, CapabilityOverview, CapabilityQuery, CapabilitySettingsInput,
  DecisionEndpoint, DecisionRegistryView, SharedSkillSelection, SkillScanRow, SkillSyncSelection, SkillSyncResult,
  AccountTestResult, AccountUsage, ResetProbeStatus, AgyAccountList, AgyResetProbeStatus, AgyTestResult, HandoffChoice, HandoffPrefs, BrowserCard, BrowserHistoryItem, BrowserMarks, CodeBuddyAccountList, CodeBuddyLoginMethod, DshAccountList, DshLoginMethod, DelegateAccountGroup, AccountFamily, DelegateBackendId, BrowserHover, BrowserPickResult, BrowserProfileStatus, BrowserProfileTabs, BrowserStatus, CodexAccountList, CodexLoginMethod, PiAccountList, PiLoginMethod, DelegateModelList, Account, AccountDedupeResult, AccountList, AccountLogin, ApiAuthType, ApiModelListing, ApiModelMap, Bootstrap, CliModelList, BrowseDir, ComponentId, ComponentList, ComponentStatus, ClientMsg, ContextUsage, DeletedSession, Effort, ExecResult, ExecStreamMsg, FilePreview, KiroBalance, KiroLoginMethod, KiroLoginStatus, KiroStatus, ModelMapOptions, LedgerBackend, LedgerSummary, LedgerSummaryRange, LedgerWindowDetail, LedgerWindowKind, LedgerWindowList, PickedItem, PreviewInfo, PriceTable, ReplyMap, ServerMsg, SessionConfig, SessionDetail, SessionSummary, SessionUsage, SessionActivity as SessionActivitySummary, SkillContent, SkillDetail, SkillMode, SkillSaveResult, SpeechKind, SpeechSettingsPatch, SpeechSettingsView, SpeechStatus, SpeechTestOptions, SpeechTestResult, SpeechUsageKind, SpeechUsageView, SubagentAgentPromptResponse, SubagentConfig, SubagentState, ToolProfileApply, ToolProfilePatch, TtsPrepared, SubagentCost, ToolStats, RecentCalls, UsageInfo, VideoSettings, VideoStatus, Workspace,
  AccountDisplayGroupRequest, AccountMutationResult, AccountPurgeRequest, AccountRefreshRequest, AccountSnapshot,
  EvolveApplyInput, EvolveChange, EvolveGrowthOverview, EvolveIssue, EvolveIssueList, EvolveListResult, EvolveMemoryView, EvolveMetrics, EvolveReportInput, EvolveSkillRow, IssueLayer, IssueStatus, MonitorStats, NetworkFixPrompt, NetworkStatus, ProxyKernelKind, ProxyKernelView, ProxyMonitorView, ProxyRulesView, ProxySelfCheckResult, ProxySettings, ProxyStatus, SessionUsageByAccount,
  SkillOptSessionRef, SkillOptView, SkillStageActionInput, SkillStageStartInput, SkillConflictJob, SkillUpstreamInfo,
  TailnetAuthKey, TailnetAuthKeyInput, TailnetCredInfo, TailnetCredInput, TailnetDeviceList, TailnetOpResult, TailnetOverview, TailnetPruneResult, TransferRecord, TransferState, TransferTarget, AndroidRenameRequest, AndroidMirror, AndroidRemoteAvds, AndroidRemoteList, AndroidState, RemoteAction, RemoteCheck, RemoteCredentialInput, RemoteHostSessions, RemoteOutgoing, RemoteResult,
  CollabInfo, CollabPeersResponse, CollabSettings,
  SystemPromptView,
  MainPromptPreview,
  DelegatePromptPreview,
  GlobalPromptPreview,
  Decision, DecisionArchiveVersion, PromptCountdownSettings, CompactTarget, StopResetAction,
  DesignApplyResult, DesignBoardData, DesignBoardFile, DesignBoardList, DesignBoardPutResult, DesignCheckResult, DesignCodegenResult, DesignData, DesignOverview, DesignPutResult,
} from '@cosyee/shared';
import { localPathHref } from '@cosyee/shared';
import type { VmPolicy, VmPolicyView } from '@cosyee/shared';
import type { BrowserHandoffResponse, BrowserTransferTargetsResponse, VaultSetupBeginResponse, VaultStatus } from '@cosyee/shared';
import type {
  TabsDeletePairingResponse,
  TabsPairCodeResponse,
  TabsExtStatus,
  TabsProfilesResponse,
  TabsUpdateProfileRequest,
  TabsUpdateProfileResponse,
} from '@cosyee/shared';
import type {
  TwoFaCreateEntryInput,
  TwoFaCreateGroupInput,
  TwoFaCreateTagInput,
  TwoFaData,
  TwoFaDeleteGroupMode,
  TwoFaEntry,
  TwoFaGroup,
  TwoFaImportInput,
  TwoFaImportResult,
  TwoFaImportPreviewInput,
  TwoFaImportPreviewResult,
  TwoFaPatchEntryInput,
  TwoFaPatchGroupInput,
  TwoFaPatchTagInput,
  TwoFaSync,
  TwoFaTag,
  TwoFaUsage,
} from './twofa/types';
import type { CheckinAccount, CheckinOverview } from './checkin/types';
import type { MailAccount, MailAccountInput, MailAliasInput, MailAliasPatch, MailArchivedListResponse, MailRoutingAlias, MailRoutingOverview, MailBatchRequest, MailBatchResult, MailCategoryFilter, MailDigestDetail, MailDigestKind, MailDigestSummary, MailFillField, MailListResponse, MailMessage, MailNotice, MailOAuthJob, MailOAuthStart, MailPreset, MailRevealField, MailSettings, MailSettingsPatch, MailSyncResponse, MailTestResult } from '@cosyee/shared';
import type { AddressCountry, AddressGenerateInput, AddressPlaceList, AddressRecord, KeepLoginGroup, KeepLoginInput, KeepLoginItem } from '@cosyee/shared';
import type { ScheduleJobSnapshot, ScheduleRunRecord, ScheduleTask, ScheduleTaskRun, ScheduleTaskSpec } from '@cosyee/shared';
import { clearVaultUnlock, vaultUnlockToken } from './vault/unlockToken';
import { HISTORY_PAGE_TURNS } from './historyCache';

export { HISTORY_PAGE_TURNS };

/** 设计规范初始化用的预设：cosyee = Cosyee 主题包，starter = 通用起步模板 */
export type DesignInitPreset = 'cosyee' | 'starter';

/** 文件预览请求的目标：session + cwd 用于服务端确定授权范围，path 是会话里出现的路径（相对 / 绝对均可） */
export interface FileTarget {
  session: string;
  cwd?: string;
  path: string;
  line?: number;
}

/** path 按「文件系统路径」转义成 href（% # ? 不被当成 URL 语法），#L12 行号作为 fragment 附在后面 */
function fileQuery(t: FileTarget): string {
  const q = new URLSearchParams({ session: t.session, path: localPathHref(t.path) + (t.line ? `#L${t.line}` : '') });
  if (t.cwd) q.set('cwd', t.cwd);
  return q.toString();
}

/** 带 HTTP 状态和响应体的错误（比如切换账号时的 409 { error, running }，或网关 502/503/504） */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data: Record<string, unknown>) {
    super(message);
  }
}

const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
const TRANSIENT_HTTP_RE = /\bHTTP\s+(502|503|504)\b/i;
const NETWORK_ERR_RE = /\b(?:failed to fetch|networkerror|load failed|fetch failed)\b/i;

/**
 * 判断后台读取失败是否属于断线 / 服务重启期间的瞬时错误：
 * - 当前 WebSocket 已断开或正在重连（wsConnected === false）
 * - HTTP 网关 / 服务不可用（502 / 503 / 504）
 * - fetch 抛出的网络错误（TypeError 或 Failed to fetch / NetworkError 等）
 * 满足其一时后台列表、元数据读取应静默，待重连后统一重读；用户主动写操作不使用此判断。
 */
export function isTransientDisconnectError(err: unknown, wsConnected = true): boolean {
  if (!wsConnected) return true;
  if (err instanceof ApiError) return TRANSIENT_HTTP_STATUSES.has(err.status);
  if (err instanceof TypeError) return true;
  if (err && typeof err === 'object' && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && TRANSIENT_HTTP_STATUSES.has(status)) return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!msg) return false;
  return TRANSIENT_HTTP_RE.test(msg) || NETWORK_ERR_RE.test(msg);
}

export class VaultLockedError extends Error {
  constructor() {
    super('请先解锁隐私');
    this.name = 'VaultLockedError';
  }
}

export function isVaultLockedError(e: unknown): boolean {
  return e instanceof VaultLockedError ||
    (e instanceof ApiError && e.status === 403 && e.data?.code === 'vault_locked');
}

export function checkVaultLock(error: ApiError, sent: string) {
  if (isVaultLockedError(error)) {
    clearVaultUnlock(sent);
    throw new VaultLockedError();
  }
}

// 账号缓存向传输层注册回执处理器，避免 api 反向依赖 React / accounts。换用户后旧请求不能交给新处理器。
type AccountReplyHandler = (result: AccountMutationResult | null) => void;
let accountReply: AccountReplyHandler | undefined;
export function setAccountReplyHandler(handler: AccountReplyHandler) {
  accountReply = handler;
}

// 仅 /api/bootstrap 与 /api/accounts/snapshot 的 403 是授权/来源拒绝。
// 请求出发时的代次与回包时的代次相同才算当前失败；旧请求迟到不能清掉新身份的缓存。
type AuthRejectedHandler = () => void;
let authRejectedHandler: AuthRejectedHandler | undefined;
let authEpoch = 0;
let authBlocked = false;
export function setAuthRejectedHandler(handler: AuthRejectedHandler | undefined) {
  authRejectedHandler = handler;
}
export function advanceAuthEpoch() {
  authEpoch++;
}
const authEndpoint = (url: string) => url === '/api/bootstrap' || url === '/api/accounts/snapshot';
const accountFeatureRequest = (url: string) =>
  /^\/api\/(?:account(?:[/?]|$)|account-usage\?|handoff-prefs(?:[/?]|$)|delegate\/models(?:\?|$)|kiro\/login(?:\/|$)|(?:models|engines)(?:\?|$)|(?:(?:agy|codex|codebuddy|dsh|pi)-)?accounts(?:[/?]|$))/.test(url);

// 编辑可省略地址，由服务端复用原值；显式空串表示官方地址，不能用快照的 origin 补全。
type ApiEndpoint = { place?: 'host' | 'vm'; authType: ApiAuthType; apiKey?: string } & (
  | { id: string | undefined; baseUrl?: string }
  | { id?: string; baseUrl: string }
);

// 只给旧管理写路由加参数；新协议、登录进度 GET、模型发现和会话运行接口保持原样。
const legacyAccountWrite = /^\/api\/(?:accounts\/(?!api\/models$|refresh$|display-group$|purge$).+|(?:agy|codex|codebuddy|dsh)-accounts\/.+|pi-accounts\/(?!models$).+|kiro\/login(?:\/[^/]+\/cancel)?|account-place|account-disabled|quota-panel-account|account-max-runs|delegate-default-account)$/;

async function req<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
  signal?: AbortSignal,
  responseType: 'json' | 'blob' = 'json',
): Promise<T> {
  const token = vaultUnlockToken();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (url.startsWith('/api/browser/') && body && typeof body === 'object' && 'profile' in body && typeof body.profile === 'string') {
    headers['x-cosyee-browser-profile'] = body.profile;
  }
  const management = /^\/api\/(?:capabilities|decision-engine)(?:\/|$)/.test(url);
  if (management && (isRemoteHost() || authBlocked)) throw new ApiError('仅限本机已登录的界面',403,{});
  const sensitive = method === 'POST' && (url === '/api/capabilities/preferences'
    || url === '/api/decision-engine/configure' || url === '/api/decision-engine/test');
  if (token && (sensitive || /^\/api\/(?:2fa|vault|mail|browser\/(?:keep-login|profile-tabs))(?:[/?]|$)/.test(url))) {
    headers['x-cosyee-vault-unlock'] = token;
  }
  const wrapped = method === 'POST' && legacyAccountWrite.test(url);
  const accountRequest = wrapped || /^\/api\/(?:(?:(?:agy|codex|codebuddy|dsh|pi)-)?accounts(?:[/?]|$)|account-usage\?|kiro\/login\/|(?:models|engines)(?:\?|$))/.test(url);
  const scoped = accountRequest || url === '/api/handoff-prefs' || /^\/api\/delegate\/models(?:\?|$)/.test(url);
  const reply = accountReply;
  const authEpochAtRequest = authEpoch;
  if (authBlocked && (wrapped || accountFeatureRequest(url))) throw new ApiError('授权已失效，请重新授权', 403, {});
  if (url === '/api/accounts/api' || url === '/api/accounts/api/models') {
    const input = body as ApiEndpoint;
    if (!input.id && typeof input.baseUrl !== 'string') throw new Error('请提供 Base URL');
  }
  if (wrapped && url.endsWith('/remove') && (body as { force?: boolean })?.force) {
    throw new Error('不支持强制移除账号');
  }
  let res: Response;
  try {
    res = await fetch(wrapped ? `${url}?accountDelta=1` : url, {
      method,
      headers,
      ...(url === '/api/vm-policy' && { cache: 'no-store' as const }),
      ...(management && { redirect:'error' as const, cache:'no-store' as const }),
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (scoped && reply !== accountReply) throw new Error('账号缓存已清空');
    if (accountRequest) throw new TypeError('账号请求失败，请稍后重试');
    throw error;
  }
  if (res.ok && responseType === 'blob') return await res.blob() as T;
  const raw = await res.json().catch(() => ({}));
  if (scoped && reply !== accountReply) throw new Error('账号缓存已清空');
  if (!res.ok) {
    if (res.status === 403 && authEndpoint(url)) {
      if (authEpochAtRequest === authEpoch) {
        if (authRejectedHandler) authBlocked = true;
        authEpoch++;
        authRejectedHandler?.();
      }
      throw new ApiError('授权已失效，请重新授权', 403, {});
    }
    const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    if (accountRequest) {
      // 兼容旧服务：错误可能带授权参数、上游响应或本机路径，只保留处理冲突和隐私锁所需字段。
      const safe: Record<string, unknown> = {};
      if (Number.isSafeInteger(data.running)) safe.running = data.running;
      if (data.code === 'vault_locked') safe.code = data.code;
      const failure = new ApiError(`账号请求失败（HTTP ${res.status}）`, res.status, safe);
      checkVaultLock(failure, token);
      throw failure;
    }
    const error = data.error;
    const message = error && typeof error === 'object' && 'message' in error ? error.message : error;
    const failure = new ApiError(typeof message === 'string' ? message : `HTTP ${res.status}`, res.status, data);
    checkVaultLock(failure, token);
    throw failure;
  }
  if (url === '/api/bootstrap' && authEpochAtRequest === authEpoch) {
    authBlocked = false;
    authEpoch++;
  }
  if (wrapped) {
    if (raw && typeof raw === 'object' && 'value' in raw && 'revision' in raw && 'delta' in raw) {
      reply?.({ revision: raw.revision, delta: raw.delta, deltas: raw.deltas });
      if (reply !== accountReply) throw new Error('账号缓存已清空');
      return raw.value as T;
    }
    // 旧服务未提供版本，无法确认本地是否落后。只补已启用的快照，不重新取各族列表。
    reply?.(null);
    if (url.endsWith('/reset-probe')) return { ok: true } as T;
  }
  return raw as T;
}

const reqDetailed = req;

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** 当前页面是否位于远程服务器（非本机回环地址） */
export function isRemoteHost(hostname: string = typeof location !== 'undefined' ? location.hostname : ''): boolean {
  return Boolean(hostname && !LOCAL_HOSTNAMES.has(hostname.toLowerCase()));
}

/** 判断远程连接请求是否应经桌面客户端桥转发给本机 127.0.0.1:7878 */
export function shouldUseLocalRemoteBridge(
  hostname: string = typeof location !== 'undefined' ? location.hostname : '',
  bridge: CosyeeLocalRemoteBridge | undefined = typeof window !== 'undefined' ? window.__cosyeeLocalRemote : undefined,
): bridge is CosyeeLocalRemoteBridge {
  return Boolean(bridge && typeof bridge.request === 'function' && hostname && !LOCAL_HOSTNAMES.has(hostname.toLowerCase()));
}

/** 远程连接请求分流：桌面客户端切换到远程服务器页面时经桥发给本机服务，其余情况走相对路径 req() */
export async function reqRemote<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const bridge = typeof window !== 'undefined' ? window.__cosyeeLocalRemote : undefined;
  const hostname = typeof location !== 'undefined' ? location.hostname : '';
  if (!shouldUseLocalRemoteBridge(hostname, bridge)) {
    return req<T>(method, path, body);
  }
  const reply = await bridge.request(method, path, body === undefined ? undefined : JSON.stringify(body));
  let raw: unknown = {};
  if (reply.body) {
    try {
      raw = JSON.parse(reply.body);
    } catch {
      raw = {};
    }
  }
  if (reply.status < 200 || reply.status >= 300) {
    const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    throw new ApiError(typeof data.error === 'string' ? data.error : `HTTP ${reply.status}`, reply.status, data);
  }
  return raw as T;
}

const q = (o: Record<string, string>) => new URLSearchParams(o).toString();

export interface HistoryRange {
  startLine: number;
  endLine: number;
  startTurn: number;
  endTurn: number;
  totalEntries: number;
  totalTurns: number;
}

export interface HistoryPageMeta {
  cache?: import('@cosyee/shared').CachePoint[];
  compactions?: import('@cosyee/shared').CompactMark[];
}

export interface HistoryResp {
  version?: string;
  entries?: unknown[];
  unchanged?: true;
  replies?: ReplyMap;
  translations?: import('@cosyee/shared').TranslationMap;
  hasMore?: boolean;
  range?: HistoryRange;
  meta?: HistoryPageMeta;
  peerMsgIds?: string[];
}

export interface HistoryOptions {
  locate?: string;
  signal?: AbortSignal;
  since?: string;
  turns?: number | 'all';
  limit?: number;
  before?: number;
}

/** 启动期 / 切换前预拉的 history（按 cwd+id 多槽 LRU、一次性消费 + 15s TTL，让 useSessionStream 直接复用在途请求） */
interface PrefetchedHistory {
  since: string | undefined;
  turns: number | 'all';
  limit: number | undefined;
  promise: Promise<HistoryResp>;
  at: number;
  cancel: () => void;
  disarmTimeout: () => void;
}
const PREFETCH_HISTORY_TTL_MS = 15_000;
const PREFETCH_HISTORY_MAX = 8;
const prefetchedHistory = new Map<string, PrefetchedHistory>();
const historyPrefetchSlotKey = (id: string, cwd: string) =>
  `${cwd.replace(/[\\/]+$/, '').toLowerCase()}\n${id}`;

/** 测试用：清空并中止所有未消费的 history 预取 */
export function clearHistoryPrefetch(): void {
  for (const entry of prefetchedHistory.values()) entry.cancel();
  prefetchedHistory.clear();
}

export type EngineId = NonNullable<SessionConfig['engine']>;

export interface EngineCapsInfo {
  steer: boolean;
  rewind: 'native' | 'fork' | false;
  fork: boolean;
  compact: 'native' | 'host';
  controlRequests: string[];
  images: boolean;
}

/** /api/engines 返回的单个模型；efforts 可带动态档位（Pi 等引擎） */
export interface EngineModelInfo {
  id: string;
  name: string;
  description?: string;
  note?: string;
  efforts?: string[];
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
  unsupportedEfforts?: string[];
  isDefault?: boolean;
}

export interface EngineInfo {
  id: EngineId;
  name: string;
  caps: EngineCapsInfo;
  models: EngineModelInfo[];
}

export function capabilityClient(session: string, workspace: string) {
  const post = <T>(action: string, signal: AbortSignal, data?: object) =>
    req<T>('POST','/api/capabilities/'+action,{...data,session,workspace},signal);
  return {
    view: (signal: AbortSignal) => post<CapabilityOverview>('view',signal),
    events: (signal: AbortSignal) => post<CapabilityActivity[]>('events',signal),
    scan: (signal: AbortSignal) => post<SkillScanRow[]>('scan',signal),
    sync: (selections: SkillSyncSelection[],signal: AbortSignal) => post<SkillSyncResult[]>('sync',signal,{selections}),
    edit: (value: CapabilityEdit,signal: AbortSignal) => post<CapabilityOverview>('update',signal,value),
    settings: (value: CapabilitySettingsInput,signal: AbortSignal) => post<CapabilityOverview>('preferences',signal,value),
    find: (value: CapabilityQuery,signal: AbortSignal) => post<CapabilityMatches>('search',signal,value),
    services: {
      read: (signal: AbortSignal) => req<DecisionRegistryView>('GET','/api/decision-engine',undefined,signal),
      save: (data: {revision:string; endpoints:(DecisionEndpoint & {secret?:string})[];
        defaults:DecisionRegistryView['defaults']}, signal:AbortSignal) =>
        req<DecisionRegistryView>('POST','/api/decision-engine/configure',data,signal),
      test: (data:{id:string;revision:string},signal: AbortSignal) =>
        req<{connected:boolean;registry:DecisionRegistryView}>('POST','/api/decision-engine/test',data,signal),
    },
  };
}
export type CapabilityClient = ReturnType<typeof capabilityClient>;

export const api = {
  vmPolicy: (signal: AbortSignal) => req<VmPolicyView>('GET', '/api/vm-policy', undefined, signal),
  saveVmPolicy: (policy: VmPolicy) => req<VmPolicyView>('PUT', '/api/vm-policy', policy),
  engines: (account?: string, refresh = false, engine?: EngineId) => {
    const params = new URLSearchParams();
    if (account) params.set('account', account);
    // 仅省略 engine 才是旧版全量查询；显式空值也交给服务端拒绝。
    if (engine !== undefined) params.set('engine', engine);
    if (refresh) params.set('refresh', '1');
    return req<EngineInfo[]>('GET', '/api/engines' + (params.size ? '?' + params : ''));
  },
  bootstrap: () => req<Bootstrap>('GET', '/api/bootstrap'),
  /** 语音：模型状态 / 触发下载 / 朗读准备 / 音频地址 / 识别 */
  speechStatus: () => req<SpeechStatus>('GET', '/api/speech/status'),
  speechPrepare: (kind: SpeechKind) => req<SpeechStatus>('POST', '/api/speech/prepare', { kind }),
  /** 语音设置：密钥只回末 4 位；patch.apiKey 留空不改 */
  speechSettings: () => req<SpeechSettingsView>('GET', '/api/speech/settings'),
  setSpeechSettings: (patch: SpeechSettingsPatch) => req<SpeechSettingsView>('POST', '/api/speech/settings', patch),
  speechTest: (opts?: SpeechTestOptions) => req<SpeechTestResult>('POST', '/api/speech/test', opts ?? {}),
  /** 语音用量与免费额度统计 / 按控制台剩余量校准 */
  speechUsage: () => req<SpeechUsageView>('GET', '/api/speech/usage'),
  calibrateSpeechUsage: (kind: SpeechUsageKind, remaining: number) =>
    req<SpeechUsageView>('POST', '/api/speech/usage/calibrate', { kind, remaining }),
  ttsPrepare: (text: string) => req<TtsPrepared>('POST', '/api/tts', { text }),
  ttsAudioUrl: (id: string, i: number) => `/api/tts/${encodeURIComponent(id)}/${i}`,
  /** 请求体是原始 PCM 而不是 JSON，所以不走 req */
  stt: async (pcm: Int16Array, rate: number): Promise<{ text: string }> => {
    const res = await fetch(`/api/stt?rate=${rate}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Blob([pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer]),
    });
    const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return { text: data.text ?? '' };
  },
  workspaces: () => req<{ current: string | null; list: Workspace[] }>('GET', '/api/workspaces'),
  pickWorkspace: () => req<{ workspace: Workspace | null }>('POST', '/api/workspaces/pick'),
  /** 远程连接：网页版选择窗口里选好的工作空间文件夹 */
  openWorkspace: (path: string) => req<{ workspace: Workspace }>('POST', '/api/workspaces/open', { path }),
  setCurrentWorkspace: (path: string) => req<{ ok: true }>('POST', '/api/workspaces/current', { path }),
  /** 置于顶部 / 从列表移除 / 在文件管理器打开：都返回最新的工作空间列表（reveal 只返回 ok） */
  moveWorkspaceTop: (path: string) => req<{ current: string | null; list: Workspace[] }>('POST', '/api/workspaces/top', { path }),
  removeWorkspace: (path: string) => req<{ current: string | null; list: Workspace[] }>('POST', '/api/workspaces/remove', { path }),
  revealWorkspace: (path: string) => req<{ ok: true }>('POST', '/api/workspaces/reveal', { path }),
  /** 全局置顶（跨工作空间）与已删除 */
  pins: () => req<SessionSummary[]>('GET', '/api/pins'),
  deleted: () => req<DeletedSession[]>('GET', '/api/deleted'),
  pinSession: (id: string, cwd: string) => req<{ ok: true }>('POST', `/api/sessions/${id}/pin`, { cwd }),
  unpinSession: (id: string) => req<{ ok: true }>('POST', `/api/sessions/${id}/unpin`, {}),
  deleteSession: (id: string, cwd: string) => req<{ ok: true; deletedIds: string[] }>('POST', `/api/sessions/${id}/delete`, { cwd }),
  restoreSession: (id: string) => req<{ ok: true }>('POST', `/api/sessions/${id}/restore`, {}),
  purgeSession: (id: string) => req<{ ok: true }>('POST', `/api/sessions/${id}/purge`, {}),
  previewDelete: (cwd: string, ids: string[], excludeOrigins?: string[], single?: boolean) =>
    req<{ related: number }>('POST', '/api/sessions/delete-preview', { cwd, ids, excludeOrigins, single })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }),
  /** 批量：都传界面上看到的那些 id */
  deleteSessions: (cwd: string, ids: string[], excludeOrigins?: string[]) =>
    req<{ deleted: number; skipped: number; deletedIds: string[] }>('POST', '/api/sessions/delete-many', { cwd, ids, excludeOrigins }),
  restoreDeleted: (ids: string[]) => req<{ restored: number }>('POST', '/api/deleted/restore', { ids }),
  purgeDeleted: (ids: string[]) =>
    req<{ purged: number; failed: number; error: string | null }>('POST', '/api/deleted/purge', { ids }),
  sessions: (cwd: string) => req<SessionSummary[]>('GET', `/api/sessions?${q({ cwd })}`),
  sessionDetail: (id: string, cwd: string) => req<SessionDetail>('GET', `/api/sessions/${id}/detail?${q({ cwd })}`),
  /** 启动期或点击会话前提前发起 history 第一页请求，useSessionStream 首次读取时自动复用 */
  prefetchHistory: (id: string, cwd: string, since?: string): void => {
    const now = Date.now();
    const turns: number | 'all' = HISTORY_PAGE_TURNS;
    const slot = historyPrefetchSlotKey(id, cwd);
    const existing = prefetchedHistory.get(slot);
    if (existing) {
      if (
        (existing.since || undefined) === (since || undefined)
        && existing.turns === turns
        && existing.limit === undefined
        && now - existing.at < PREFETCH_HISTORY_TTL_MS
      ) {
        prefetchedHistory.delete(slot);
        prefetchedHistory.set(slot, existing);
        return;
      }
      existing.cancel();
      prefetchedHistory.delete(slot);
    }
    const params: Record<string, string> = { cwd };
    if (since) params.since = since;
    params.turns = String(turns);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const disarmTimeout = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const cancel = () => {
      disarmTimeout();
      controller?.abort();
    };

    const promise = req<HistoryResp>('GET', `/api/sessions/${id}/history?${q(params)}`, undefined, controller?.signal);
    const entry: PrefetchedHistory = { since, turns, limit: undefined, promise, at: now, cancel, disarmTimeout };
    if (controller) {
      timer = setTimeout(() => {
        timer = null;
        if (prefetchedHistory.get(slot) === entry) prefetchedHistory.delete(slot);
        controller.abort();
      }, PREFETCH_HISTORY_TTL_MS);
    }
    promise.then(
      () => { disarmTimeout(); },
      () => {
        disarmTimeout();
        if (prefetchedHistory.get(slot) === entry) prefetchedHistory.delete(slot);
      },
    );

    prefetchedHistory.set(slot, entry);
    while (prefetchedHistory.size > PREFETCH_HISTORY_MAX) {
      const oldestKey = prefetchedHistory.keys().next().value!;
      const oldest = prefetchedHistory.get(oldestKey);
      prefetchedHistory.delete(oldestKey);
      oldest?.cancel();
    }
  },
  history: (id: string, cwd: string, opts?: string | HistoryOptions) => {
    const o: HistoryOptions = typeof opts === 'string' ? { since: opts } : (opts ?? {});
    if (!o.locate && o.before === undefined) {
      const slot = historyPrefetchSlotKey(id, cwd);
      const hit = prefetchedHistory.get(slot);
      if (hit) {
        if (Date.now() - hit.at >= PREFETCH_HISTORY_TTL_MS) {
          hit.cancel();
          prefetchedHistory.delete(slot);
        } else if (
          (o.since || undefined) === (hit.since || undefined)
          && o.turns === hit.turns
          && o.limit === hit.limit
        ) {
          prefetchedHistory.delete(slot);
          hit.disarmTimeout();
          const signal = o.signal;
          if (!signal) return hit.promise;
          if (signal.aborted) hit.cancel();
          else signal.addEventListener('abort', hit.cancel, { once: true });
          return hit.promise.finally(() => signal.removeEventListener('abort', hit.cancel));
        }
      }
    }
    const params: Record<string, string> = { cwd };
    if (o.locate) params.locate = o.locate;
    if (o.since) params.since = o.since;
    if (o.turns === 'all' || (typeof o.turns === 'number' && o.turns > 0)) params.turns = String(o.turns);
    if (o.limit !== undefined && o.limit > 0) params.limit = String(o.limit);
    if (o.before !== undefined && o.before > 0) params.before = String(o.before);
    return req<HistoryResp>('GET', `/api/sessions/${id}/history?${q(params)}`, undefined, o.signal);
  },
  subagent: (id: string, toolUseId: string, cwd: string) =>
    req<{ entries: unknown[] }>('GET', `/api/sessions/${id}/subagent/${toolUseId}?${q({ cwd })}`),
  /** 主会话实际发出的系统提示词（按段 + 全文原样） */
  systemPrompt: (id: string, cwd: string) => req<SystemPromptView>('GET', `/api/sessions/${id}/system-prompt?${q({ cwd })}`),
  /** 委派子代理组装时存档的提示词 */
  subagentSystemPrompt: (id: string, toolUseId: string, cwd: string) =>
    req<SystemPromptView>('GET', `/api/sessions/${id}/subagent/${toolUseId}/system-prompt?${q({ cwd })}`),
  /** 会话里各子代理的花费（服务端读子代理记录、按价格表算） */
  subagentCosts: (id: string, cwd: string) => req<{ items: SubagentCost[] }>('GET', `/api/sessions/${id}/subagent-costs?${q({ cwd })}`),
  /** 会话活动汇总：全量活跃分支上的子代理、技能、MCP 与工具 / 技能调用次数（历史懒加载下以它为准） */
  sessionActivity: (id: string, cwd: string) => req<SessionActivitySummary>('GET', `/api/sessions/${id}/activity?${q({ cwd })}`),
  /** 会话 token 用量快照（服务端扫完整记录文件，不受前端 2000 点上限影响） */
  sessionUsage: (id: string, cwd: string) => req<SessionUsage>('GET', `/api/sessions/${id}/usage?${q({ cwd })}`),
  /** 会话按账号分段的用量与成本（含账号切换事件） */
  sessionUsageByAccount: (id: string) => req<SessionUsageByAccount>('GET', `/api/sessions/${encodeURIComponent(id)}/usage/by-account`),
  /**
   * 会话换绑账号（立即返回 202 pending 或同账号 200；冲突 409 / 不存在 404）；wait = 等切换完成再返回 200。
   * model / effort 同时应用（目标账号不支持该模型时 400）；run = 切号后重试（只在会话有停止记录时允许）；
   * 不传 run 时只改绑定：空闲会话不执行，执行中的会话在安全点自己换号
   */
  switchSessionAccount: (id: string, o: { account: string; model?: string; effort?: string; run?: boolean; wait?: boolean; force?: boolean }) =>
    reqDetailed<{ ok: true; pending?: boolean }>('POST', `/api/sessions/${encodeURIComponent(id)}/account`, {
      account: o.account,
      ...(o.model ? { model: o.model } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      ...(o.run ? { run: true } : {}),
      ...(o.wait ? { wait: true } : {}),
      ...(o.force ? { force: true } : {}),
    }),
  /** 交接设置：按原会话交接前的账号 id 记忆的「整理用 / 新会话用」两组选择 */
  handoffPrefs: () => req<HandoffPrefs>('GET', '/api/handoff-prefs'),
  /** 保存某原账号的交接设置（只保存，到点或「立即执行」时使用） */
  saveHandoffPref: (account: string, pref: { organize: HandoffChoice; target: HandoffChoice }, engine?: EngineId) =>
    req<{ ok: true }>('PUT', `/api/handoff-prefs/${encodeURIComponent(account)}`, { ...pref, engine }),
  /** 202 已受理；wrapping 为等待中的子代理数，0 表示只等主会话安全点，后续进度由会话订阅推送 */
  handoffSession: (id: string, o: { organize: HandoffChoice; target: HandoffChoice }) =>
    req<{ ok: true; wrapping?: number }>('POST', `/api/sessions/${encodeURIComponent(id)}/handoff`, o),
  /** 仅取消等待阶段的交接 */
  cancelHandoff: (id: string) =>
    req<{ ok: true; cancelled: boolean }>('DELETE', `/api/sessions/${encodeURIComponent(id)}/handoff`),
  /** 等待额度重置时设置到点动作，只有压缩需要指定其它账号及模型 */
  setRetryAction: (id: string, action: StopResetAction, compact?: CompactTarget) =>
    req<{ ok: true }>('POST', `/api/sessions/${encodeURIComponent(id)}/retry-action`, action === 'compact' ? { action, compact } : { action }),
  /** 取消等待安全点中的单会话账号切换 */
  cancelSessionAccountSwitch: (id: string) =>
    req<{ ok: true; cancelled: boolean }>('DELETE', `/api/sessions/${encodeURIComponent(id)}/account`),
  /** 立即中断当前等待安全点的单会话账号切换 */
  forceSessionAccountSwitch: (id: string) =>
    req<{ ok: true; forced: boolean }>('POST', `/api/sessions/${encodeURIComponent(id)}/account/force`, {}),
  /** 新会话草稿选 / 清执行账号：服务端立即固定并用该账号重新预热，返回新进程的上下文 */
  setDraftAccount: (id: string, cwd: string, account: string | null) =>
    req<ContextUsage | null>('POST', `/api/sessions/${encodeURIComponent(id)}/draft-account`, { cwd, account }),
  /** 保存新会话草稿记忆（上次主代理类型 / 指定主代理类型的上次执行账号） */
  saveDraftPrefs: (patch: { lastDraftEngine?: EngineId; account?: { engine: EngineId; id: string | null } }) =>
    req<{ ok: true; lastDraftEngine: EngineId; lastDraftAccounts: Partial<Record<EngineId, string>> }>('POST', '/api/draft-prefs', patch),
  rename: (id: string, cwd: string, title: string) => req<{ ok: true }>('POST', `/api/sessions/${id}/rename`, { cwd, title }),
  /** 分支：把 targetId 这条用户消息之前（省略 targetId 则整份）的记录复制成一个新会话（源会话不变），返回新会话 id */
  forkSession: (id: string, cwd: string, targetId?: string) =>
    req<{ sessionId: string }>('POST', `/api/sessions/${id}/fork`, targetId !== undefined ? { cwd, targetId } : { cwd }),
  /** 计划审批卡「新会话执行」：中断原会话，在同一工作区新开 auto 会话按计划执行；account = 新会话固定到该账号 */
  planHandoff: (id: string, promptId: string, account?: string) =>
    req<{ sessionId: string; cwd: string }>('POST', `/api/sessions/${id}/plan-handoff`, account ? { promptId, account } : { promptId }),
  viewed: (id: string, cwd: string) => req<{ ok: true }>('POST', `/api/sessions/${id}/viewed`, { cwd }),
  git: (cwd: string) => req<{ branch: string | null }>('GET', `/api/git?${q({ cwd })}`),
  /**
   * 额度：传会话 id 时取该会话所用账号的额度（并行模式下各会话账号可能不同）；传 engine 时优先按指定主代理引擎解析（未落盘的新会话草稿用）。
   * refresh = 强制重新查询；mode 'cached' = 只读服务端已保存的值（可能为 null），'turn' = 一轮结束后的查询（3 分钟内查过就返回已保存的值）
   */
  usage: (refresh = false, session?: string | null, account?: string | null, mode?: 'cached' | 'turn', engine?: EngineId | null) => {
    const p: Record<string, string> = {};
    if (mode === 'cached') p.cached = '1';
    else if (mode === 'turn') p.turn = '1';
    else if (refresh) p.refresh = '1';
    if (session) p.session = session;
    if (account) p.account = account;
    if (engine) p.engine = engine;
    const qs = q(p);
    return req<UsageInfo | null>('GET', `/api/usage${qs ? `?${qs}` : ''}`);
  },
  /** 订阅用量账本：按账号 / 窗口类型查窗口摘要列表（按 end 倒序） */
  ledgerWindows: (o: { backend?: LedgerBackend; account?: string; kind?: LedgerWindowKind } = {}) => {
    const p: Record<string, string> = {};
    if (o.backend) p.backend = o.backend;
    if (o.account) p.account = o.account;
    if (o.kind) p.kind = o.kind;
    const qs = q(p);
    return req<LedgerWindowList>('GET', `/api/ledger/windows${qs ? `?${qs}` : ''}`);
  },
  /** 订阅用量账本：全部后端 / 账号的总用量（按请求聚合，后端 → 账号 → 模型 + 按天） */
  ledgerSummary: (range: LedgerSummaryRange) => req<LedgerSummary>('GET', `/api/ledger/summary?${q({ range })}`),
  /** 订阅用量账本：单个窗口的明细（按 模型 × 层级 × agent 汇总 + 额度快照序列） */
  ledgerWindowDetail: (id: string) => req<LedgerWindowDetail>('GET', `/api/ledger/windows/${encodeURIComponent(id)}`),
  /** 账号实际可用的模型（CLI initialize 报告的）；拉不到为 null。不传 account / session = 当前账号 */
  cliModels: (o: { session?: string | null; account?: string | null; refresh?: boolean } = {}) => {
    const p: Record<string, string> = {};
    if (o.refresh) p.refresh = '1';
    if (o.session) p.session = o.session;
    if (o.account) p.account = o.account;
    const qs = q(p);
    return req<CliModelList | null>('GET', `/api/models${qs ? `?${qs}` : ''}`);
  },
  /** 子代理配置与本机可用状态（全局；传 cwd 时附带该项目级智能体；传 sessionId 时附带该会话是否仍用旧设置） */
  subagents: (cwd?: string | null, sessionId?: string | null) => {
    const p: Record<string, string> = {};
    if (cwd) p.cwd = cwd;
    if (sessionId) p.sessionId = sessionId;
    const qs = q(p);
    return req<SubagentState>('GET', `/api/subagents${qs ? `?${qs}` : ''}`);
  },
  saveSubagents: (c: SubagentConfig, cwd?: string | null) =>
    req<{ ok: true; state: SubagentState }>('POST', `/api/subagents${cwd ? `?${q({ cwd })}` : ''}`, c),
  /** 读取单个代理类型的定义提示词正文（内置与磁盘自定义代理） */
  subagentAgentPrompt: (name: string, cwd?: string | null) => {
    const p: Record<string, string> = { name };
    if (cwd) p.cwd = cwd;
    return req<SubagentAgentPromptResponse>('GET', `/api/subagents/agent-prompt?${q(p)}`);
  },
  /** 提交工具 / 子代理设置补丁（new = 仅新会话生效；live = 所有会话实时生效；session = 仅应用到指定会话） */
  applyToolProfile: (patch: ToolProfilePatch, apply: ToolProfileApply, sessionId?: string | null, cwd?: string | null) =>
    req<{ ok: true; state: SubagentState; disabledTools: string[]; disabledAgents: string[] }>('POST', '/api/tool-profile', {
      patch,
      apply,
      ...(sessionId ? { sessionId } : {}),
      ...(cwd ? { cwd } : {}),
    }),
  /** 委派后端的可用模型；后端未安装 / 未登录时抛错 */
  /** 委派后端的模型列表：backend 缺省为 agy，account 缺省为该后端当前账号 */
  delegateModels: (o: { backend?: DelegateBackendId; account?: string | null; refresh?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (o.backend) q.set('backend', o.backend);
    if (o.account) q.set('account', o.account);
    if (o.refresh) q.set('refresh', '1');
    const qs = q.toString();
    return req<DelegateModelList>('GET', `/api/delegate/models${qs ? '?' + qs : ''}`);
  },
  /** 记录某个委派后端当前 CLI 版本为已探测（也用于「忽略本次」CLI 更新提示，服务端广播 subagents.changed） */
  recordDelegateProbe: (backend: DelegateBackendId) =>
    req<{ ok: true; data: { backend: DelegateBackendId; version: string; at: number } }>('POST', '/api/delegate/agent/probe', { backend }),
  /** 记住模型与思考强度（全局） */
  /** account：同时记为该账号的最后一次模型配置（新会话切到该账号时选回） */
  saveDefaults: (c: SessionConfig, account?: string | null) =>
    req<{ ok: true }>('POST', '/api/defaults', { engine: c.engine, model: c.model, effort: c.effort, ...(account ? { account } : {}) }),
  account: () => req<Account | null>('GET', '/api/account'),
  accountSnapshot: () => req<AccountSnapshot>('GET', '/api/accounts/snapshot'),
  refreshAccount: (key: AccountRefreshRequest) => req<AccountMutationResult>('POST', '/api/accounts/refresh', key),
  changeDisplayGroup: (body: AccountDisplayGroupRequest) => req<AccountMutationResult>('POST', '/api/accounts/display-group', body),
  purgeAccount: (body: AccountPurgeRequest) => req<AccountMutationResult>('POST', '/api/accounts/purge', body),
  /** 多账号：列表、切换（有执行中的会话时抛 ApiError，status 409，data.running = 数量）、添加 / 重新登录、移除 */
  accounts: () => req<AccountList>('GET', '/api/accounts'),
  /** 各账号剩余额度汇总（复用服务端按账号缓存；API 账号为 null）；refresh = 强制刷新 */
  accountsQuota: (o: { refresh?: boolean } = {}) =>
    req<Record<string, UsageInfo | null>>('GET', `/api/accounts/quota${o.refresh ? '?refresh=1' : ''}`),
  /** 仅用户主动继续登录时读取，不缓存授权详情。 */
  currentAccountLogin: (family: AccountFamily) =>
    req<AccountLogin | null>('GET', `/api/accounts/current-login?family=${encodeURIComponent(family)}`),
  startAccountLogin: (o: { place?: 'host' | 'vm'; label?: string; accountId?: string }) => req<AccountLogin>('POST', '/api/accounts/login', o),
  accountLogin: (loginId: string) => req<AccountLogin>('GET', `/api/accounts/login/${encodeURIComponent(loginId)}`),
  submitAccountCode: (loginId: string, code: string) =>
    req<{ ok: true }>('POST', `/api/accounts/login/${encodeURIComponent(loginId)}/code`, { code }),
  cancelAccountLogin: (loginId: string) => req<{ ok: true }>('POST', `/api/accounts/login/${encodeURIComponent(loginId)}/cancel`, {}),
  /** 移除账号：运行中的占用由服务端拒绝，不主动强制中断。 */
  removeAccount: (id: string, force?: boolean) =>
    reqDetailed<{ ok: true }>('POST', '/api/accounts/remove', force ? { id, force: true } : { id }),
  /** 删掉列表里被隐藏的重复账号（同一个账号添加了多次）；默认 / 当前 / 忙碌的条目跳过 */
  dedupeAccounts: () => req<AccountDedupeResult>('POST', '/api/accounts/dedupe', {}),
  /** 设置或清除某个账号类型的默认委派账号 */
  setDelegateDefaultAccount: (group: DelegateAccountGroup, accountId: string | null) =>
    req<{ ok: true; group: DelegateAccountGroup; accountId: string | null; defaultAccounts: Partial<Record<DelegateAccountGroup, string>> }>(
      'POST',
      '/api/delegate-default-account',
      { group, accountId },
    ),
  /** 查询某账号当前占用情况（执行中任务 / 绑定会话 / 新会话默认 / 委派默认），供移除确认提示 */
  accountUsage: (family: AccountFamily, id: string) =>
    req<AccountUsage>('GET', `/api/account-usage?family=${encodeURIComponent(family)}&id=${encodeURIComponent(id)}`),
  /** 停用 / 启用账号：停用后保持登录与刷新，但不出现在可选列表、不能切换、不参与委派 */
  setAccountPlace: (family: AccountFamily, id: string, place: 'host' | 'vm') =>
    req<{ ok: true }>('POST', '/api/account-place', { family, id, place }),
  setAccountDisabled: (family: AccountFamily, id: string, disabled: boolean) =>
    req<{ ok: true }>('POST', '/api/account-disabled', { family, id, disabled }),
  /** 设置账号是否在额度面板显示 */
  setShownInQuota: (family: AccountFamily, id: string, shown: boolean) =>
    req<{ ok: true }>('POST', '/api/quota-panel-account', { family, id, shown }),
  /** 设置账号的委派同时运行上限（null 或 12 = 恢复默认） */
  setAccountMaxRuns: (family: AccountFamily, id: string, maxRuns: number | null) =>
    req<{ ok: true }>('POST', '/api/account-max-runs', { family, id, maxRuns }),
  setAccountLabel: (id: string, label: string) => req<{ ok: true }>('POST', '/api/accounts/label', { id, label }),
  /** 添加必传地址；修改时省略 baseUrl、留空 apiKey 或省略 models 均保留对应原值。 */
  saveApiAccount: (o: ApiEndpoint & { label?: string; models?: ApiModelMap | null; tag?: string }) =>
    req<{ ok: true; id: string }>('POST', '/api/accounts/api', o),
  /** 只改 API 接入账号（含 Kiro / CodeBuddy 主账号）的类型标签；空 = 清空 */
  setApiTag: (account: string, tag: string) => req<{ ok: true }>('POST', '/api/accounts/api-tag', { account, tag }),
  /** 拉取服务商的模型列表（服务端代发）；apiKey 留空 = 用该账号已存的密钥 */
  apiModelList: (o: ApiEndpoint) =>
    req<ApiModelListing>('POST', '/api/accounts/api/models', o),
  /** Kiro 账号（本机 kiro.rs 代理）：引擎状态 / 检查更新 / 编译安装 / 登录 / 额度 */
  kiroStatus: () => req<KiroStatus>('GET', '/api/kiro'),
  kiroLogin: (o: { place?: 'host' | 'vm'; method: KiroLoginMethod; label?: string; accountId?: string; startUrl?: string; region?: string; apiKey?: string }) =>
    reqDetailed<AccountLogin>('POST', '/api/kiro/login', o),
  /** 无参只读弹窗所需状态；已有登录仍按原 id 查询进度。 */
  kiroLoginStatus: async <T extends [] | [loginId: string] | [options: { place: 'vm' }]>(...args: T) => {
    const url = typeof args[0] === 'string' ? `/api/kiro/login/${encodeURIComponent(args[0])}` : `/api/kiro?loginOnly=1${args.length ? '&place=vm' : ''}`;
    const reply = accountReply;
    if (authBlocked) throw new ApiError('授权已失效，请重新授权', 403, {});
    try {
      const result = await reqDetailed<T extends [string] ? AccountLogin : KiroLoginStatus>('GET', url);
      if (reply !== accountReply) throw new Error('账号缓存已清空');
      return result;
    } catch (e) {
      if (args.length) throw e;
      throw new Error('无法读取 Kiro 登录状态');
    }
  },
  /** Google / GitHub 登录没有自动跳回时，提交浏览器地址栏里的回调链接 */
  kiroLoginCallback: (loginId: string, url: string) =>
    req<{ ok: true }>('POST', `/api/kiro/login/${encodeURIComponent(loginId)}/callback`, { url }),
  kiroLoginCancel: (loginId: string) => req<{ ok: true }>('POST', `/api/kiro/login/${encodeURIComponent(loginId)}/cancel`, {}),
  /** Kiro 余额；cached = 只读服务端已保存的值，没有时为 null */
  kiroBalance: (account: string, cached = false) =>
    req<KiroBalance | null>('GET', `/api/kiro/balance?${q(cached ? { account, cached: '1' } : { account })}`),
  /** 账号的模型映射选项：来源信息 + 可选模型（映射表下拉用；账号有 modelMap 才能调） */
  modelMapOptions: (account: string) => req<ModelMapOptions>('GET', `/api/accounts/model-map?${q({ account })}`),
  /** 手动设置账号的模型映射；models = null = 恢复自动 / 默认 */
  saveModelMap: (account: string, models: ApiModelMap | null) => req<{ ok: true }>('POST', '/api/accounts/model-map', { account, models }),
  /** 同类型（tag）分组的共享模型映射：当前值、成员数与可选模型 */
  groupModelMap: (tag: string) => req<{ tag: string; models: ApiModelMap | null; members: number; options: string[] }>('GET', `/api/accounts/group-model-map?${q({ tag })}`),
  /** 设置 / 清除（models = null）分组映射 */
  saveGroupModelMap: (tag: string, models: ApiModelMap | null) => req<{ ok: true }>('POST', '/api/accounts/group-model-map', { tag, models }),
  testAccount: (id: string) => req<AccountTestResult>('POST', '/api/accounts/test', { id }),
  setAccountResetProbe: (id: string, enabled: boolean) => req<{ ok: true }>('POST', '/api/accounts/reset-probe', { id, enabled }),
  runAccountResetProbe: (id: string) => req<ResetProbeStatus>('POST', '/api/accounts/reset-probe/run', { id }),
  /** Antigravity（agy）多账号：列表、切换、登录、授权码、取消、移除、改备注名 */
  agyAccounts: (refresh = false) => req<AgyAccountList>('GET', '/api/agy-accounts' + (refresh ? '?refresh=1' : '')),
  switchAgyAccount: (id: string) => req<{ ok: true }>('POST', '/api/agy-accounts/switch', { id }),
  startAgyLogin: (o: { place?: 'host' | 'vm'; label?: string; accountId?: string }) => reqDetailed<AccountLogin>('POST', '/api/agy-accounts/login', o),
  agyLogin: (loginId: string) => reqDetailed<AccountLogin>('GET', `/api/agy-accounts/login/${encodeURIComponent(loginId)}`),
  submitAgyCode: (loginId: string, code: string) =>
    req<{ ok: true }>('POST', `/api/agy-accounts/login/${encodeURIComponent(loginId)}/code`, { code }),
  cancelAgyLogin: (loginId: string) => req<{ ok: true }>('POST', `/api/agy-accounts/login/${encodeURIComponent(loginId)}/cancel`, {}),
  removeAgyAccount: (id: string, force?: boolean) =>
    reqDetailed<{ ok: true }>('POST', '/api/agy-accounts/remove', force ? { id, force: true } : { id }),
  dedupeAgyAccounts: () => req<AccountDedupeResult>('POST', '/api/agy-accounts/dedupe', {}),
  setAgyLabel: (id: string, label: string) => req<{ ok: true }>('POST', '/api/agy-accounts/label', { id, label }),
  testAgyAccount: (id: string) => req<AgyTestResult>('POST', '/api/agy-accounts/test', { id }),
  setAgyResetProbe: (id: string, enabled: boolean) => req<{ ok: true }>('POST', '/api/agy-accounts/reset-probe', { id, enabled }),
  runAgyResetProbe: (id: string) => req<AgyResetProbeStatus>('POST', '/api/agy-accounts/reset-probe/run', { id }),
  /** CodeBuddy Code 多账号：列表、切换、登录（网页登录 / 复制本机登录）、取消、移除、去重、改备注名 */
  codebuddyAccounts: (refresh = false) =>
    req<CodeBuddyAccountList>('GET', refresh ? '/api/codebuddy-accounts?refresh=1' : '/api/codebuddy-accounts'),
  switchCodeBuddyAccount: (id: string) => req<{ ok: true }>('POST', '/api/codebuddy-accounts/switch', { id }),
  startCodeBuddyLogin: (o: { method: CodeBuddyLoginMethod; label?: string; accountId?: string }) =>
    reqDetailed<AccountLogin>('POST', '/api/codebuddy-accounts/login', o),
  codebuddyLogin: (loginId: string) => reqDetailed<AccountLogin>('GET', `/api/codebuddy-accounts/login/${encodeURIComponent(loginId)}`),
  cancelCodeBuddyLogin: (loginId: string) => req<{ ok: true }>('POST', `/api/codebuddy-accounts/login/${encodeURIComponent(loginId)}/cancel`, {}),
  removeCodeBuddyAccount: (id: string, force?: boolean) =>
    reqDetailed<{ ok: true }>('POST', '/api/codebuddy-accounts/remove', force ? { id, force: true } : { id }),
  dedupeCodeBuddyAccounts: () => req<AccountDedupeResult>('POST', '/api/codebuddy-accounts/dedupe', {}),
  setCodeBuddyLabel: (id: string, label: string) => req<{ ok: true }>('POST', '/api/codebuddy-accounts/label', { id, label }),
  testCodeBuddyAccount: (id: string) => req<AccountTestResult>('POST', '/api/codebuddy-accounts/test', { id }),
  /** 用这个 CodeBuddy 账号生成主代理账号（走本机 CodeBuddy 网关），返回主代理账号 id */
  addCodeBuddyMain: (id: string) => req<{ id: string }>('POST', `/api/codebuddy-accounts/${encodeURIComponent(id)}/main`, {}),
  /** DeepSeek Harness 多账号：列表、切换、登录（DeepSeek 账号网页登录 / API Key）、取消、移除、去重、改备注名 */
  dshAccounts: (refresh = false) =>
    req<DshAccountList>('GET', refresh ? '/api/dsh-accounts?refresh=1' : '/api/dsh-accounts'),
  switchDshAccount: (id: string) => req<{ ok: true }>('POST', '/api/dsh-accounts/switch', { id }),
  startDshLogin: (o: { method: DshLoginMethod; label?: string; accountId?: string; apiKey?: string; baseUrl?: string }) =>
    reqDetailed<AccountLogin>('POST', '/api/dsh-accounts/login', o),
  dshLogin: (loginId: string) => reqDetailed<AccountLogin>('GET', `/api/dsh-accounts/login/${encodeURIComponent(loginId)}`),
  cancelDshLogin: (loginId: string) => req<{ ok: true }>('POST', `/api/dsh-accounts/login/${encodeURIComponent(loginId)}/cancel`, {}),
  removeDshAccount: (id: string, force?: boolean) =>
    reqDetailed<{ ok: true }>('POST', '/api/dsh-accounts/remove', force ? { id, force: true } : { id }),
  dedupeDshAccounts: () => req<AccountDedupeResult>('POST', '/api/dsh-accounts/dedupe', {}),
  setDshLabel: (id: string, label: string) => req<{ ok: true }>('POST', '/api/dsh-accounts/label', { id, label }),
  testDshAccount: (id: string) => req<AccountTestResult>('POST', '/api/dsh-accounts/test', { id }),
  /** OpenAI Codex 多账号：列表、切换、登录（设备码 / 浏览器 / API Key）、取消、移除、去重、改备注名 */
  codexAccounts: (refresh = false) =>
    req<CodexAccountList>('GET', refresh ? '/api/codex-accounts?refresh=1' : '/api/codex-accounts'),
  switchCodexAccount: (id: string) => req<{ ok: true }>('POST', '/api/codex-accounts/switch', { id }),
  startCodexLogin: (o: { method: CodexLoginMethod; label?: string; accountId?: string; apiKey?: string }) =>
    reqDetailed<AccountLogin>('POST', '/api/codex-accounts/login', o),
  codexLogin: (loginId: string) => reqDetailed<AccountLogin>('GET', `/api/codex-accounts/login/${encodeURIComponent(loginId)}`),
  cancelCodexLogin: (loginId: string) => req<{ ok: true }>('POST', `/api/codex-accounts/login/${encodeURIComponent(loginId)}/cancel`, {}),
  removeCodexAccount: (id: string, force?: boolean) =>
    reqDetailed<{ ok: true }>('POST', '/api/codex-accounts/remove', force ? { id, force: true } : { id }),
  dedupeCodexAccounts: () => req<AccountDedupeResult>('POST', '/api/codex-accounts/dedupe', {}),
  setCodexLabel: (id: string, label: string) => req<{ ok: true }>('POST', '/api/codex-accounts/label', { id, label }),
  testCodexAccount: (id: string) => req<AccountTestResult>('POST', '/api/codex-accounts/test', { id }),
  setCodexResetProbe: (id: string, enabled: boolean) => req<{ ok: true }>('POST', '/api/codex-accounts/reset-probe', { id, enabled }),
  runCodexResetProbe: (id: string) => req<ResetProbeStatus>('POST', '/api/codex-accounts/reset-probe/run', { id }),
  /** Pi 多账号：列表、切换、登录（订阅 OAuth / API Key / 自定义 OpenAI 兼容接口）、回答登录提问、取消、移除、去重、改备注名 */
  piAccounts: () => req<PiAccountList>('GET', '/api/pi-accounts'),
  switchPiAccount: (id: string) => req<{ ok: true }>('POST', '/api/pi-accounts/switch', { id }),
  piModels: (o: { id: string; action: 'read' | 'preview' | 'save'; range?: 'auto' | 'specified'; models?: string[] }) =>
    req<{ range: 'auto' | 'specified'; models: string[] }>('POST', '/api/pi-accounts/models', o),
  startPiLogin: (o: { method: PiLoginMethod; provider: string; label?: string; accountId?: string; apiKey?: string; baseUrl?: string; models?: string }) =>
    reqDetailed<AccountLogin>('POST', '/api/pi-accounts/login', o),
  piLogin: (loginId: string) => reqDetailed<AccountLogin>('GET', `/api/pi-accounts/login/${encodeURIComponent(loginId)}`),
  answerPiLogin: (loginId: string, promptId: string, value: string) =>
    req<{ ok: true }>('POST', `/api/pi-accounts/login/${encodeURIComponent(loginId)}/answer`, { promptId, value }),
  cancelPiLogin: (loginId: string) => req<{ ok: true }>('POST', `/api/pi-accounts/login/${encodeURIComponent(loginId)}/cancel`, {}),
  removePiAccount: (id: string, force?: boolean) =>
    reqDetailed<{ ok: true }>('POST', '/api/pi-accounts/remove', force ? { id, force: true } : { id }),
  dedupePiAccounts: () => req<AccountDedupeResult>('POST', '/api/pi-accounts/dedupe', {}),
  setPiLabel: (id: string, label: string) => req<{ ok: true }>('POST', '/api/pi-accounts/label', { id, label }),
  testPiAccount: (id: string) => req<AccountTestResult>('POST', '/api/pi-accounts/test', { id }),
  /** 每日签到：获取概览（缓存或 refresh=1 强刷）、手动签到、切换自动签到 */
  checkinStatus: (refresh = false) =>
    req<CheckinOverview>('GET', refresh ? '/api/checkin?refresh=1' : '/api/checkin'),
  checkinClaim: (id: string) =>
    reqDetailed<CheckinAccount>('POST', '/api/checkin/claim', { id }),
  checkinAuto: (id: string, auto: boolean) =>
    req<{ ok: true }>('POST', '/api/checkin/auto', { id, auto }),
  /** 邮件聚合：账号管理（不回密码）、聚合收件箱、正文、标已读 */
  mailAccounts: () => req<MailAccount[]>('GET', '/api/mail/accounts'),
  mailPresets: () => req<MailPreset[]>('GET', '/api/mail/presets'),
  mailAddAccount: (input: MailAccountInput) => req<MailAccount>('POST', '/api/mail/accounts', input),
  mailUpdateAccount: (id: string, input: Partial<MailAccountInput>) =>
    req<MailAccount>('PUT', `/api/mail/accounts/${encodeURIComponent(id)}`, input),
  mailRemoveAccount: (id: string) => req<{ ok: true }>('DELETE', `/api/mail/accounts/${encodeURIComponent(id)}`),
  mailReveal: (id: string, field: MailRevealField) =>
    req<{ value: string }>('POST', `/api/mail/accounts/${encodeURIComponent(id)}/reveal`, { field }),
  mailFill: (id: string, field: MailFillField, profile?: string) =>
    req<{ ok: true; host: string }>('POST', `/api/mail/accounts/${encodeURIComponent(id)}/fill`, {
      field,
      ...(profile ? { profile } : {}),
    }),
  /** 工具箱「测试地址」：国家下拉（脚本内置表） */
  addressCountries: () => req<AddressCountry[]>('GET', '/api/address/countries'),
  /** 工具箱「测试地址」：离线地名表的地区列表（美国带免税标记）；给 region 时附带该地区城市 */
  addressPlaces: (iso2: string, region?: string) => {
    const p: Record<string, string> = { iso2 };
    if (region) p.region = region;
    return req<AddressPlaceList>('GET', `/api/address/places?${new URLSearchParams(p).toString()}`);
  },
  /** 工具箱「测试地址」：生成 1..3 条真实住宅地址 + 同地域风格姓名 + 可选临时邮箱 */
  addressGenerate: (input: AddressGenerateInput) =>
    req<{ ok: true; items: AddressRecord[] }>('POST', '/api/address/generate', input),
  mailTestAccount: (input: MailAccountInput & { id?: string }) => req<MailTestResult>('POST', '/api/mail/accounts/test', input),
  mailList: (o: { account?: string; category?: MailCategoryFilter; q?: string; offset?: number; limit?: number; refresh?: boolean; more?: boolean } = {}) => {
    const p: Record<string, string> = {};
    if (o.account) p.account = o.account;
    if (o.category && o.category !== 'all') p.category = o.category;
    if (o.q) p.q = o.q;
    if (o.offset) p.offset = String(o.offset);
    if (o.limit) p.limit = String(o.limit);
    if (o.refresh) p.refresh = '1';
    if (o.more) p.more = '1';
    const qs = q(p);
    return req<MailListResponse>('GET', `/api/mail/messages${qs ? `?${qs}` : ''}`);
  },
  mailRetriage: (id: string) => req<{ ok: true }>('POST', `/api/mail/messages/${encodeURIComponent(id)}/retriage`),
  mailMessage: (id: string) => req<MailMessage>('GET', `/api/mail/messages/${encodeURIComponent(id)}`),
  mailSetSeen: (id: string, seen: boolean) =>
    req<{ ok: true }>('POST', `/api/mail/messages/${encodeURIComponent(id)}/seen`, { seen }),
  /** 用解锁请求头读取附件，预览和下载共用 */
  mailAttachment: (id: string, index: number, download = false, signal?: AbortSignal) =>
    req<Blob>('GET', `/api/mail/messages/${encodeURIComponent(id)}/attachments/${index}${download ? '?download=1' : ''}`, undefined, signal, 'blob'),
  /** 重要邮件通知（浮窗）：最近 ≤10 条；标已读（不传 ids = 全部） */
  mailNotices: () => req<MailNotice[]>('GET', '/api/mail/notices'),
  mailNoticesRead: (ids?: string[]) => req<{ ok: true }>('POST', '/api/mail/notices/read', ids ? { ids } : {}),
  /** 等待本轮同步，期间仍接收 mail.synced 增量更新 */
  mailSync: (account?: string, signal?: AbortSignal) =>
    req<MailSyncResponse>('POST', '/api/mail/sync', { account, wait: true }, signal),
  mailSettings: () => req<MailSettings>('GET', '/api/mail/settings'),
  mailSaveSettings: (patch: MailSettingsPatch) => req<MailSettings>('POST', '/api/mail/settings', patch),
  /** 批量操作（归档 / 取消归档 / 标已读 / 标未读，支持 ids 或 filter + dryRun） */
  mailBatch: (input: MailBatchRequest) => req<MailBatchResult>('POST', '/api/mail/messages/batch', input),
  /** 分页列出本地已归档邮件墓碑 */
  mailArchivedList: (o: { account?: string; limit?: number; offset?: number } = {}) => {
    const p: Record<string, string> = {};
    if (o.account) p.account = o.account;
    if (o.limit) p.limit = String(o.limit);
    if (o.offset) p.offset = String(o.offset);
    const qs = q(p);
    return req<MailArchivedListResponse>('GET', `/api/mail/archived${qs ? `?${qs}` : ''}`);
  },
  /** 定期整理列表 / 详情 / 立即整理 */
  mailDigests: (o: { limit?: number; offset?: number } = {}) => {
    const p: Record<string, string> = {};
    if (o.limit) p.limit = String(o.limit);
    if (o.offset) p.offset = String(o.offset);
    const qs = q(p);
    return req<MailDigestSummary[]>('GET', `/api/mail/digests${qs ? `?${qs}` : ''}`);
  },
  mailDigest: (id: string) => req<MailDigestDetail>('GET', `/api/mail/digests/${encodeURIComponent(id)}`),
  mailDigestRun: (kind: MailDigestKind = 'daily') =>
    req<MailDigestDetail>('POST', '/api/mail/digests/run', { kind }),
  /** 微软设备码登录：开始 / 轮询 */
  mailOAuthStart: (input: { email: string; accountId?: string }) => req<MailOAuthStart>('POST', '/api/mail/oauth/start', input),
  mailOAuthJob: (jobId: string) => req<MailOAuthJob>('GET', `/api/mail/oauth/${encodeURIComponent(jobId)}`),
  /** 自定义域名邮箱转发（Cloudflare Email Routing）；Token 只写入不回显 */
  mailRoutingOverview: () => req<MailRoutingOverview>('GET', '/api/mail/routing'),
  mailRoutingSaveToken: (apiToken: string) => req<MailRoutingOverview>('PUT', '/api/mail/routing/token', { apiToken }),
  mailRoutingClearToken: () => req<{ ok: true }>('DELETE', '/api/mail/routing/token'),
  mailRoutingSetDomainDefault: (zoneId: string, email: string) =>
    req<{ ok: true }>('PUT', `/api/mail/routing/domains/${encodeURIComponent(zoneId)}/default`, { email }),
  mailRoutingCreateAlias: (zoneId: string, input: MailAliasInput) =>
    req<MailRoutingAlias>('POST', `/api/mail/routing/domains/${encodeURIComponent(zoneId)}/aliases`, input),
  mailRoutingUpdateAlias: (zoneId: string, ruleId: string, patch: MailAliasPatch) =>
    req<MailRoutingAlias>('PATCH', `/api/mail/routing/domains/${encodeURIComponent(zoneId)}/aliases/${encodeURIComponent(ruleId)}`, patch),
  mailRoutingDeleteAlias: (zoneId: string, ruleId: string) =>
    req<{ ok: true }>('DELETE', `/api/mail/routing/domains/${encodeURIComponent(zoneId)}/aliases/${encodeURIComponent(ruleId)}`),
  /** 定时任务与内部调度作业 */
  scheduleTasks: async (): Promise<ScheduleTask[]> =>
    (await req<{ tasks: ScheduleTask[] }>('GET', '/api/schedule/tasks')).tasks,
  scheduleCreate: async (spec: ScheduleTaskSpec): Promise<ScheduleTask> =>
    (await req<{ task: ScheduleTask }>('POST', '/api/schedule/tasks', { spec })).task,
  scheduleGet: async (id: string): Promise<ScheduleTask> =>
    (await req<{ task: ScheduleTask }>('GET', `/api/schedule/tasks/${encodeURIComponent(id)}`)).task,
  scheduleUpdate: async (id: string, spec: ScheduleTaskSpec): Promise<ScheduleTask> =>
    (await req<{ task: ScheduleTask }>('PUT', `/api/schedule/tasks/${encodeURIComponent(id)}`, { spec })).task,
  scheduleDelete: async (id: string): Promise<void> => {
    await req('DELETE', `/api/schedule/tasks/${encodeURIComponent(id)}`);
  },
  schedulePause: async (id: string): Promise<void> => {
    await req('POST', `/api/schedule/tasks/${encodeURIComponent(id)}/pause`);
  },
  scheduleResume: async (id: string): Promise<void> => {
    await req('POST', `/api/schedule/tasks/${encodeURIComponent(id)}/resume`);
  },
  scheduleRunNow: async (id: string): Promise<void> => {
    await req('POST', `/api/schedule/tasks/${encodeURIComponent(id)}/run`);
  },
  scheduleRuns: async (id: string, limit = 50): Promise<ScheduleTaskRun[]> =>
    (await req<{ runs: ScheduleTaskRun[] }>('GET', `/api/schedule/tasks/${encodeURIComponent(id)}/runs?${q({ limit: String(limit) })}`)).runs,
  scheduleRunDetail: async (runId: string): Promise<ScheduleTaskRun> =>
    (await req<{ run: ScheduleTaskRun }>('GET', `/api/schedule/runs/${encodeURIComponent(runId)}`)).run,
  scheduleCronPreview: async (expr: string, n = 3): Promise<number[]> =>
    (await req<{ times: number[] }>('POST', '/api/schedule/cron/preview', { expr, n })).times,
  scheduleInternal: async (): Promise<ScheduleJobSnapshot[]> =>
    (await req<{ jobs: ScheduleJobSnapshot[] }>('GET', '/api/schedule/internal')).jobs,
  scheduleInternalHistory: async (id: string): Promise<ScheduleRunRecord[]> =>
    (await req<{ history: ScheduleRunRecord[] }>('GET', `/api/schedule/internal/${encodeURIComponent(id)}/history`)).history,
  scheduleInternalAction: async (id: string, action: 'pause' | 'resume' | 'run'): Promise<void> => {
    await req('POST', `/api/schedule/internal/${encodeURIComponent(id)}/${action}`);
  },
  /** 本机组件：列表 / 安装或更新（内置浏览器面板里装 agent-browser 用；POST 仅本机连接，非本机 403） */
  components: () => req<ComponentList>('GET', '/api/components'),
  kiroComponents: async () => {
    const reply = accountReply;
    if (authBlocked) throw new ApiError('授权已失效，请重新授权', 403, {});
    const result = await req<ComponentList>('GET', '/api/components?scope=kiro').catch(() => null);
    if (reply !== accountReply || !Array.isArray(result?.list) || !result.list.length || result.list.length > 2
      || result.list.some(c => (c?.id !== 'kiro' && c?.id !== 'kirocli') || typeof c.installed !== 'boolean')) {
      throw new Error('无法读取 Kiro 组件状态');
    }
    return result;
  },
  updateComponent: (id: ComponentId) => reqDetailed<ComponentStatus>('POST', `/api/components/${id}/update`),
  /** 安装 / 更新管理包的某个部件（后台进行，进度看 componentLog） */
  installComponentPart: (id: ComponentId, part: string) =>
    req<ComponentStatus>('POST', `/api/components/${id}/parts/${encodeURIComponent(part)}/install`),
  componentLog: (id: ComponentId, from = 0) =>
    req<{ lines: string[]; next: number }>('GET', `/api/components/${id}/log?${q({ from: String(from) })}`),
  pick: (mode?: 'mixed' | 'files' | 'folders') => req<{ items: PickedItem[]; supportsMixed: boolean }>('POST', '/api/pick', { mode }),
  /** 远程连接的网页版选择窗口：列出服务端目录（path 为空 = 当前工作空间）/ 登记选好的路径 */
  browse: (path?: string) => req<BrowseDir>('GET', `/api/browse${path ? `?${q({ path })}` : ''}`),
  pickPaths: (paths: string[]) => req<{ items: PickedItem[]; supportsMixed: boolean }>('POST', '/api/pick/paths', { paths }),
  /** 粘贴的图片：原始字节上传，返回与「+」选出的文件同形的项（带预览令牌） */
  paste: async (blob: Blob): Promise<PickedItem> => {
    const res = await fetch('/api/pastes', { method: 'POST', headers: { 'content-type': blob.type || 'application/octet-stream' }, body: blob });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
    return (data as { item: PickedItem }).item;
  },
  /** 按文件名读粘贴的图片（会话流里历史图片标签用，没有预览令牌）；名字见 pasteName */
  pasteInfo: (name: string) => req<PreviewInfo>('GET', `/api/pastes/${encodeURIComponent(name)}/info`),
  pasteRawUrl: (name: string) => `/api/pastes/${encodeURIComponent(name)}/raw`,
  /**
   * 从本设备上传任意文件（远程连接的手机等）：原始字节上传到宿主机的临时目录（7 天后清理），返回与「+」选出的文件同形的项。
   * 用 XHR 是为了拿上传进度。
   */
  upload: (file: Blob, name: string, onProgress?: (ratio: number) => void): Promise<PickedItem> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/uploads?${q({ name })}`);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.responseType = 'json';
      if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        const data = (xhr.response ?? {}) as { item?: PickedItem; error?: string };
        if (xhr.status >= 200 && xhr.status < 300 && data.item) resolve(data.item);
        else reject(new ApiError(data.error ?? `HTTP ${xhr.status}`, xhr.status, data as Record<string, unknown>));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(file);
    }),
  /** 按「子目录 / 文件名」读上传的文件（会话流里历史标签用）；已清理时抛 ApiError(404) */
  uploadInfo: (dir: string, name: string) => reqDetailed<PreviewInfo>('GET', `/api/uploads/${encodeURIComponent(dir)}/${encodeURIComponent(name)}/info`),
  uploadRawUrl: (dir: string, name: string) => `/api/uploads/${encodeURIComponent(dir)}/${encodeURIComponent(name)}/raw`,
  /** 内置浏览器（服务端的真实 Chrome）：状态 / 身份管理 / 打开地址 / 前进后退刷新 / 抓取模式悬停与抓取（profile 是身份 id） */
  browserCards: (sessionId: string) =>
    req<{ cards: BrowserCard[] }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/browser-cards`),
  browserTakeOver: (profile: string, targetId: string) =>
    req<{ ok: true }>('POST', '/api/browser/takeover', { profile, targetId }),
  browserStatus: () => req<BrowserStatus>('GET', '/api/browser'),
  browserProfileTabs: () => req<{ profiles: BrowserProfileTabs[] }>('GET', '/api/browser/profile-tabs'),
  browserCreateProfile: (name: string) => req<BrowserProfileStatus>('POST', '/api/browser/profiles', { name }),
  browserRenameProfile: (id: string, name: string) => req<BrowserProfileStatus>('POST', `/api/browser/profiles/${encodeURIComponent(id)}/rename`, { name }),
  browserDeleteProfile: (id: string) => req<{ ok: true }>('POST', `/api/browser/profiles/${encodeURIComponent(id)}/delete`),
  browserStopProfile: (id: string) => req<{ ok: true }>('POST', `/api/browser/profiles/${encodeURIComponent(id)}/stop`),
  browserOpen: (profile: string, url: string) => req<{ url: string | null; title: string | null }>('POST', '/api/browser/open', { profile, url }),
  browserHistory: (profile: string, q: string) =>
    req<{ items: BrowserHistoryItem[] }>('GET', `/api/browser/history?profile=${encodeURIComponent(profile)}&q=${encodeURIComponent(q)}`),
  browserNav: (profile: string, action: 'back' | 'forward' | 'reload') => req<{ ok: true }>('POST', '/api/browser/nav', { profile, action }),
  /** 本机：把 Chrome 窗口调到前台 / 收到后台（没运行时 front 会启动它） */
  browserDisplay: (profile: string, action: 'front' | 'hide', targetId?: string) =>
    req<{ ok: true }>('POST', '/api/browser/display', { profile, action, targetId }),
  /** 我来操作（user：暂停当前页签 AI 输入）/ 交还（ai）；targetId 缺省为当前查看页签 */
  browserControl: (profile: string, owner: 'user' | 'ai', targetId?: string) =>
    req<{ ok: true }>('POST', '/api/browser/control', { profile, owner, ...(targetId ? { targetId } : {}) }),
  /** 本机抓取元素：开 = Chrome 调到前台进入点选；结果走推流 cosyee_picked */
  browserPickMode: (profile: string, on: boolean) => req<{ ok: true }>('POST', '/api/browser/pick-mode', { profile, on }),
  /** 页面要选文件时上传一个文件（原始正文）；全部传完后在推流上发 answer_file {done:true} */
  browserFile: (profile: string, id: string, file: File, onProgress?: (loaded: number, total: number) => void) =>
    new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/browser/file?profile=${encodeURIComponent(profile)}&id=${encodeURIComponent(id)}&name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      if (onProgress) xhr.upload.onprogress = (e) => onProgress(e.loaded, e.total || file.size);
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) return resolve();
        let msg = `HTTP ${xhr.status}`;
        try {
          msg = (JSON.parse(xhr.responseText) as { error?: string }).error ?? msg;
        } catch { /* 非 JSON */ }
        reject(new ApiError(msg, xhr.status, {}));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => reject(new Error('上传已取消'));
      xhr.send(file);
    }),
  browserHover: (profile: string, x: number, y: number) => req<BrowserHover | null>('POST', '/api/browser/hover', { profile, x, y }),
  browserPick: (profile: string, x: number, y: number) => req<BrowserPickResult>('POST', '/api/browser/pick', { profile, x, y }),
  /** 标签页：新建（可带地址）/ 切换 / 关闭 / 移交 */
  browserTabNew: (profile: string, url?: string) => req<{ targetId: string }>('POST', '/api/browser/tab', { profile, action: 'new', url }),
  browserTab: (profile: string, action: 'switch' | 'close', targetId: string) =>
    req<{ ok: true }>('POST', '/api/browser/tab', { profile, action, targetId }),
  browserTabGive: (profile: string, targetId: string, to: string) =>
    req<BrowserHandoffResponse>('POST', '/api/browser/tab', { profile, action: 'give', targetId, to }),
  /** 可移交目标列表（用户 + 正在运行的主会话及其子代理） */
  browserTargets: () => req<BrowserTransferTargetsResponse>('GET', '/api/browser/targets'),
  /** 收藏夹和固定的标签页（每个身份一份；改动都返回改完的整份） */
  browserMarks: (profile: string) => req<BrowserMarks>('GET', `/api/browser/marks?profile=${encodeURIComponent(profile)}`),
  browserAddBookmark: (profile: string, url: string, title: string) => req<BrowserMarks>('POST', '/api/browser/bookmarks', { profile, url, title }),
  browserRemoveBookmark: (profile: string, id: string) => req<BrowserMarks>('POST', '/api/browser/bookmarks/delete', { profile, id }),
  browserAddPin: (profile: string, targetId: string, url: string, title: string) => req<BrowserMarks>('POST', '/api/browser/pins', { profile, targetId, url, title }),
  browserRemovePin: (profile: string, id: string) => req<BrowserMarks>('POST', '/api/browser/pins/delete', { profile, id }),
  browserOpenPin: (profile: string, id: string) => req<BrowserMarks>('POST', '/api/browser/pins/open', { profile, id }),
  /** 登录态统一判定与操作 */
  keepLoginList: (profile?: string) =>
    req<{ items: KeepLoginItem[] }>(
      'GET',
      profile ? `/api/browser/keep-login?profile=${encodeURIComponent(profile)}` : '/api/browser/keep-login',
    ),
  keepLoginGroups: () => req<{ groups: KeepLoginGroup[] }>('GET', '/api/browser/keep-login/groups'),
  keepLoginSaveGroups: (groups: KeepLoginGroup[]) =>
    req<{ groups: KeepLoginGroup[] }>('PUT', '/api/browser/keep-login/groups', { groups }),
  keepLoginUpsert: (input: KeepLoginInput) => req<KeepLoginItem>('POST', '/api/browser/keep-login', input),
  keepLoginCheck: (id: string) => req<KeepLoginItem>('POST', '/api/browser/keep-login/check', { id }),
  keepLoginAction: (id: string, action: string, input?: unknown) =>
    req<any>('POST', '/api/browser/keep-login/action', { id, action, input }),
  keepLoginMigration: () => req<{ report: Record<string, unknown> | null }>('GET', '/api/browser/keep-login/migration'),
  vaultSnapshots: (input: unknown) => req<any>('POST', '/api/vault/snapshots', input),
  /** view=state 不推画面，只推状态和标签（本机窄栏用）；可带当前会话 id */
  browserStreamUrl: (profile: string, view: 'full' | 'state' = 'full', sessionId?: string | null) =>
    `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/browser/stream?profile=${encodeURIComponent(profile)}&view=${view}${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''}`,
  /** 按文件名读抓取的元素（会话流里历史标签用）；name 是 element-….md / element-….png */
  elementInfo: (name: string) => req<PreviewInfo>('GET', `/api/browser/elements/${encodeURIComponent(name)}/info`),
  elementRawUrl: (name: string) => `/api/browser/elements/${encodeURIComponent(name)}/raw`,
  previewInfo: (t: string) => req<PreviewInfo>('GET', `/api/preview/${t}/info`),
  /** 图片预览地址（<img src>） */
  previewRawUrl: (t: string) => `/api/preview/${t}/raw`,
  /** 本地文件预览（文本 / 图片 / PDF / 目录）；相对路径按会话工作目录解析，不限目录 */
  filePreview: (t: FileTarget) => req<FilePreview>('GET', `/api/files/preview?${fileQuery(t)}`),
  /** 图片 / PDF 的原始内容地址（<img src> / <iframe src>） */
  fileRawUrl: (t: FileTarget) => `/api/files/raw?${fileQuery(t)}`,
  /** 下载文件到本地设备（不带行号，始终作为附件返回） */
  fileDownloadUrl: (t: FileTarget) => `/api/files/download?${fileQuery({ ...t, line: undefined })}`,
  /** 在文件管理器中显示（文件会被选中） / 在该路径所在目录打开终端 / 用系统默认应用打开 */
  revealFile: (t: FileTarget) => req<{ ok: true }>('POST', '/api/files/reveal', { session: t.session, cwd: t.cwd, path: localPathHref(t.path) }),
  openTerminalAt: (t: FileTarget) => req<{ ok: true }>('POST', '/api/files/terminal', { session: t.session, cwd: t.cwd, path: localPathHref(t.path) }),
  openFile: (t: FileTarget) => req<{ ok: true; revealed: boolean; noHandler?: boolean }>('POST', '/api/files/open', { session: t.session, cwd: t.cwd, path: localPathHref(t.path) }),
  /**
   * 在会话工作目录里运行代码块：流式模式，不限时，输出逐块交给 onOutput；
   * 结果里的 stdout / stderr 为空（输出已经随 onOutput 给过）。signal 中止请求后服务端会杀掉进程。
   */
  execSnippet: async (
    t: { session: string; cwd?: string; lang: string; code: string },
    onOutput: (stream: 'stdout' | 'stderr', data: string) => void,
    signal?: AbortSignal,
  ): Promise<ExecResult> => {
    const res = await fetch('/api/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...t, stream: true }), signal });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buf += value;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const m = JSON.parse(line) as ExecStreamMsg;
        if (m.t === 'out') onOutput(m.stream, m.data);
        else if (m.t === 'end') return m.result;
        else throw new Error(m.message);
      }
      if (done) throw new Error('连接中断');
    }
  },
  context: (id: string) => req<ContextUsage | null>('GET', `/api/context/${id}`),
  /**
   * cwd：会话所在目录（可选；后端没有进程时据此定位会话，省去按 id 全局查找）。
   * draft：还没发过消息的新会话（磁盘上没有记录），后端用 --session-id 拉起探测进程；必须带 cwd。
   */
  refreshContext: (id: string, cwd?: string, draft = false) =>
    req<ContextUsage | null>('POST', `/api/context/${id}/refresh`, { ...(cwd ? { cwd } : {}), ...(draft ? { draft: true } : {}) }),
  /** 设置 skill 状态（全局，立即下发给运行中的会话） */
  setSkillMode: (name: string, mode: SkillMode, selection?: SharedSkillSelection) =>
    req<{ ok: true }>('POST', '/api/skills', { name, mode, ...(selection && !isRemoteHost() && { selection }) }),
  removeSkill: (name: string, session: string | null, cwd: string | null) =>
    req<{ ok: true; backup: string }>('POST', '/api/skills/remove', { name, session, cwd }),
  /** 在服务端文件管理器中选中该 skill 的 SKILL.md（仅服务端本机） */
  revealSkill: (name: string, session: string | null, cwd: string | null) =>
    req<{ ok: true }>('POST', '/api/skills/reveal', { name, session, cwd }),
  /** 展开技能时优先读会话中的原文，缺失时读当前 SKILL.md。 */
  getSkillContent: (name: string, cwd?: string, history?: { session: string; historyId: string }) =>
    req<SkillContent>('GET', `/api/skills/content?${q({ name, ...(cwd ? { cwd } : {}), ...history })}`),
  /** 读 skill 的 SKILL.md 全文与元信息（含 frontmatter、可写性、hash 等）；找不到时抛错 */
  getSkillDetail: (name: string, session?: string | null, cwd?: string | null) =>
    req<SkillDetail>(
      'GET',
      `/api/skills/detail?${q({ name, ...(session ? { session } : {}), ...(cwd ? { cwd } : {}) })}`,
    ),
  /** 保存或恢复默认 skill 的 SKILL.md；非 2xx 时抛出带 status（409 时带 hash）的 Error */
  saveSkill: async (input: {
    name: string;
    session?: string | null;
    cwd?: string | null;
    raw?: string;
    baseHash?: string;
    reset?: boolean;
  }): Promise<SkillSaveResult> => {
    try {
      return await reqDetailed<SkillSaveResult>('POST', '/api/skills/save', input);
    } catch (e) {
      if (e instanceof ApiError && typeof e.data.hash === 'string') {
        (e as ApiError & { hash?: string }).hash = e.data.hash;
      }
      throw e;
    }
  },
  setSkillModes: (modes: Record<string, SkillMode>, selection?: SharedSkillSelection) =>
    req<{ ok: true }>('POST', '/api/skills', { modes, ...(selection && !isRemoteHost() && { selection }) }),
  /** 启用 / 停用一个内置工具（全局保存）；返回当前的已停用名单 */
  setTool: (name: string, enabled: boolean) => req<{ ok: true; disabledTools: string[] }>('POST', '/api/tools', { name, enabled }),
  /** 自动压缩窗口（全局，token 数；null = 不覆盖）；运行中的会话立即生效，服务端随后推送新的上下文 */
  setCompactWindow: (window: number | null) => req<{ ok: true; window: number | null }>('POST', '/api/compact-window', { window }),
  /** 闲置预压缩（全局）：缓存即将过期时，上下文超过阈值就请模型判断是否预先压缩 */
  setIdleCompact: (patch: { enabled?: boolean; minTokens?: number }) =>
    req<{ ok: true; settings: { enabled: boolean; minTokens: number } }>('POST', '/api/idle-compact', patch),
  /** 视频理解：设置、各平台冷却 / 今日用量 / 登录状态、组件、缓存与进行中的任务 */
  videoStatus: () => req<VideoStatus>('GET', '/api/video/status'),
  setVideoSettings: (patch: Partial<VideoSettings>) => req<VideoSettings>('POST', '/api/video/settings', patch),
  cancelVideoJob: (id: string) => req<{ ok: true }>('POST', '/api/video/cancel', { id }),
  clearVideoCache: () => req<{ ok: true }>('POST', '/api/video/cache/clear', {}),
  /** 跨机协同：可协同机器列表与本机工作空间设置 */
  collabInfo: () => req<CollabInfo>('GET', '/api/collab/info'),
  collabPeers: (refresh?: boolean) =>
    req<CollabPeersResponse>('GET', refresh ? '/api/collab/peers?refresh=1' : '/api/collab/peers'),
  getCollabSettings: () => req<CollabSettings>('GET', '/api/collab/settings'),
  setCollabSettings: (settings: CollabSettings) => req<CollabSettings>('POST', '/api/collab/settings', settings),
  setAgent: (name: string, enabled: boolean) =>
    req<{ ok: true; disabledAgents: string[] }>('POST', '/api/agents', { name, enabled }),
  /** 所有会话的工具累计调用次数（服务端增量扫描会话记录）；老服务端没有这个接口时抛错 */
  getToolStats: () => req<ToolStats>('GET', '/api/tools/stats'),
  /** 某个工具或 skill 的跨会话近期调用记录 */
  getRecentCalls: (kind: 'tool' | 'skill', name: string, limit?: number) =>
    req<RecentCalls>(
      'GET',
      `/api/usage/recent?${q({ kind, name, ...(limit !== undefined ? { limit: String(limit) } : {}) })}`,
    ),
  /** 模型价格表（服务端定期抓官方页面，失败时是内置表） */
  getPricing: () => req<PriceTable>('GET', '/api/pricing'),
  /** 开关 MCP 服务器（按项目写进 ~/.claude.json）；返回切换后的上下文 */
  toggleMcp: (id: string, server: string, enabled: boolean, cwd?: string, draft = false) =>
    req<ContextUsage | null>('POST', `/api/context/${id}/mcp`, { server, enabled, ...(cwd ? { cwd } : {}), ...(draft ? { draft: true } : {}) }),
  /** 两步验证（2FA）：全量数据、条目/分组/标签 CRUD、使用次数、导入、同步 */
  twoFaData: () => req<TwoFaData>('GET', '/api/2fa/data'),
  twoFaCreateEntry: (input: TwoFaCreateEntryInput) =>
    reqDetailed<{ entry: TwoFaEntry }>('POST', '/api/2fa/entries', input),
  twoFaUpdateEntry: (id: string, input: TwoFaPatchEntryInput) =>
    reqDetailed<{ entry: TwoFaEntry }>('PATCH', `/api/2fa/entries/${encodeURIComponent(id)}`, input),
  twoFaDeleteEntry: (id: string, version: number) =>
    reqDetailed<{ ok: true }>('DELETE', `/api/2fa/entries/${encodeURIComponent(id)}?version=${version}`),
  twoFaCreateGroup: (input: TwoFaCreateGroupInput) =>
    reqDetailed<{ group: TwoFaGroup }>('POST', '/api/2fa/groups', input),
  twoFaUpdateGroup: (id: string, input: TwoFaPatchGroupInput) =>
    reqDetailed<{ group: TwoFaGroup }>('PATCH', `/api/2fa/groups/${encodeURIComponent(id)}`, input),
  twoFaDeleteGroup: (id: string, mode: TwoFaDeleteGroupMode, version: number) =>
    reqDetailed<{ ok: true }>('DELETE', `/api/2fa/groups/${encodeURIComponent(id)}?mode=${mode}&version=${version}`),
  twoFaCreateTag: (input: TwoFaCreateTagInput) =>
    reqDetailed<{ tag: TwoFaTag }>('POST', '/api/2fa/tags', input),
  twoFaUpdateTag: (id: string, input: TwoFaPatchTagInput) =>
    reqDetailed<{ tag: TwoFaTag }>('PATCH', `/api/2fa/tags/${encodeURIComponent(id)}`, input),
  twoFaDeleteTag: (id: string, version: number) =>
    reqDetailed<{ ok: true }>('DELETE', `/api/2fa/tags/${encodeURIComponent(id)}?version=${version}`),
  twoFaRecordUsage: (id: string) =>
    req<{ usage: TwoFaUsage }>('POST', `/api/2fa/usage/${encodeURIComponent(id)}`, {}),
  twoFaImport: (input: TwoFaImportInput) =>
    reqDetailed<TwoFaImportResult>('POST', '/api/2fa/import', input),
  twoFaImportPreview: (input: TwoFaImportPreviewInput) =>
    reqDetailed<TwoFaImportPreviewResult>('POST', '/api/2fa/import/preview', input),
  twoFaSync: () => reqDetailed<{ sync: TwoFaSync }>('POST', '/api/2fa/sync', {}),
  twoFaStatus: () => req<{ sync: TwoFaSync }>('GET', '/api/2fa/status'),
  twoFaCode: (id: string) =>
    req<{ code: string; remaining: number; period: number }>('GET', `/api/2fa/entries/${encodeURIComponent(id)}/code`),
  /** 通用加密存储 vault（契约见 shared/src/vault.ts）；推送走 socket 的 t:'vault.changed' */
  vaultStatus: () => req<VaultStatus>('GET', '/api/vault/status'),
  vaultSetupBegin: () => req<VaultSetupBeginResponse>('POST', '/api/vault/setup/begin', {}),
  vaultSetupConfirm: () => req<VaultStatus>('POST', '/api/vault/setup/confirm', { saved: true }),
  vaultJoinRecovery: (code: string) => req<VaultStatus>('POST', '/api/vault/join/recovery', { code }),
  /** 已启用时立即同步全部文件；其他状态下重新检测 gh 与远端 */
  vaultSync: () => req<VaultStatus>('POST', '/api/vault/sync', {}),
  /** Chrome 扩展（契约见 shared/src/tabs.ts）：配对码、已配对的 Chrome 用户与共享设置 */
  tabsPairCode: () => req<TabsPairCodeResponse>('POST', '/api/tabs/pair-code', {}),
  tabsProfiles: () => req<TabsProfilesResponse>('GET', '/api/tabs/profiles'),
  tabsUpdateProfile: (id: string, patch: TabsUpdateProfileRequest) =>
    req<TabsUpdateProfileResponse>('POST', `/api/tabs/profiles/${encodeURIComponent(id)}`, patch),
  tabsDeletePairing: (id: string) =>
    req<TabsDeletePairingResponse>('DELETE', `/api/tabs/pairings/${encodeURIComponent(id)}`),
  /** 工具箱「Chrome 扩展」：随包扩展装到 ~/.cosyee/chrome-extension、在本机文件管理器打开（后两个只限本机） */
  tabsExtStatus: () => req<TabsExtStatus>('GET', '/api/tabs/extension'),
  tabsExtInstall: () => req<TabsExtStatus>('POST', '/api/tabs/extension/install', {}),
  tabsExtOpen: () => req<TabsExtStatus>('POST', '/api/tabs/extension/open', {}),
  /** 内置能力自我优化（接口见 shared/src/evolve.ts）：开关设置、问题清单、变更记录与回退、出厂版本合并 / 回写。推送走 socket 的 t:'evolve' */
  evolveSettings: () => req<{ enabled: boolean }>('GET', '/api/evolve/settings'),
  setEvolveSettings: (enabled: boolean) => req<{ ok: true; enabled: boolean }>('POST', '/api/evolve/settings', { enabled }),
  evolveIssues: (status: IssueStatus) => req<EvolveIssueList>('GET', `/api/evolve/issues?${q({ status })}`),
  evolveUpdateIssue: (id: string, patch: { status?: IssueStatus; layer?: IssueLayer }) =>
    req<EvolveIssue>('POST', `/api/evolve/issues/${encodeURIComponent(id)}`, patch),
  evolveReport: (input: EvolveReportInput) => req<{ ok: true; issue?: EvolveIssue; ignored?: true }>('POST', '/api/evolve/report', input),
  evolveList: (target?: string) => req<EvolveListResult>('GET', `/api/evolve/list${target ? `?${q({ target })}` : ''}`),
  /** 意图确认卡 / 计划卡倒计时（秒；0 = 不倒计时，否则 10–1800） */
  promptCountdown: () => req<PromptCountdownSettings>('GET', '/api/prompt-countdown'),
  setPromptCountdown: (patch: Partial<PromptCountdownSettings>) => req<PromptCountdownSettings>('POST', '/api/prompt-countdown', patch),
  /** 会话纪要（record_decision 记的） */
  decisions: (sessionId: string) => req<{ items: Decision[] }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/decisions`),
  /** 会话纪要归档（整理前旧版本） */
  noteDetail: (sessionId: string, n: string) => req<{ text: string | null }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/notes/${encodeURIComponent(n)}`),
  decisionArchive: (sessionId: string) => req<{ archivedCount: number; versions: DecisionArchiveVersion[] }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/decisions/archive`),
  evolveApply: (input: EvolveApplyInput) => req<{ ok: true; change: EvolveChange; warnings?: string[] }>('POST', '/api/evolve/apply', input),
  /** Prompt 页预览：与运行时同一组拼装函数产出的最终提示词（主会话 / 子代理 / 用户偏好） */
  evolvePromptMain: (sessionId?: string | null) =>
    req<MainPromptPreview>('GET', `/api/evolve/prompt-preview?${q({ view: 'main', ...(sessionId ? { sessionId } : {}) })}`),
  evolvePromptSub: (backend: string, agent: string) =>
    req<DelegatePromptPreview>('GET', `/api/evolve/prompt-preview?${q({ view: 'sub', backend, agent })}`),
  evolvePromptPref: () => req<GlobalPromptPreview>('GET', `/api/evolve/prompt-preview?${q({ view: 'pref' })}`),
  evolveRevert: (changeId: string) => req<{ ok: true }>('POST', '/api/evolve/revert', { changeId }),
  evolveMerge: (file: string, content: string) => req<{ ok: true }>('POST', '/api/evolve/merge', { file, content }),
  /** 仅源码模式：用户副本回写为仓库里的出厂版本 */
  evolvePromote: (file: string) => req<{ ok: true }>('POST', '/api/evolve/promote', { file }),
  /** 仅源码模式：用户层 growth 声明（<对象目录>/<文件名>，仅 points.json / spec.json）回写为出厂版本 */
  evolvePromoteGrowth: (file: string) => req<{ ok: true }>('POST', '/api/evolve/promote', { growth: file }),
  /** Skill 页：内置 + 自装 skill 清单（纳入状态、结构度量、未处理问题数） */
  evolveSkills: () => req<{ skills: EvolveSkillRow[] }>('GET', '/api/evolve/skills'),
  /** Skill 优化五阶段视图 */
  evolveSkillOpt: (target: string) => req<SkillOptView>('GET', `/api/evolve/skill-opt?${q({ target })}`),
  /** 开始或重做某个阶段（新建隐藏的阶段会话并发出阶段命令，沿用主会话默认配置） */
  evolveStageStart: (input: SkillStageStartInput) =>
    req<{ ok: true; view: SkillOptView; sessionId: string; sessionCwd: string }>('POST', '/api/evolve/skill-opt/start', input),
  /** 阶段操作：跳过 / 重置 / 采用改动 / 放弃改动 */
  evolveStageAction: (input: SkillStageActionInput) =>
    req<{ ok: true; view: SkillOptView }>('POST', '/api/evolve/skill-opt/stage', input),
  /** 阶段隐藏会话的定位信息（点开阶段对话时切到主会话视图） */
  /** 全部 Skill 优化阶段会话摘要（侧栏「自我优化」组按 skill 分组） */
  evolveSkillOptSessions: () => req<{ sessions: SessionSummary[] }>('GET', '/api/evolve/skill-opt/sessions'),
  evolveSkillOptSession: (session: string) => req<SkillOptSessionRef>('GET', `/api/evolve/skill-opt/session?${q({ session })}`),
  /** 官方 skill-creator 收录版本 */
  evolveTriggerConflicts: () => req<SkillConflictJob>('GET', '/api/evolve/trigger-conflicts'),
  evolveTriggerConflictsStart: () => req<SkillConflictJob>('POST', '/api/evolve/trigger-conflicts/start', {}),
  evolveUpstream: () => req<SkillUpstreamInfo>('GET', '/api/evolve/upstream'),
  /** 立即检查官方 skill-creator 更新 */
  evolveUpstreamCheck: () => req<SkillUpstreamInfo>('POST', '/api/evolve/upstream/check', {}),
  /** 纳入成长名单 */
  evolveGrowth: () => req<{ included: string[] }>('GET', '/api/evolve/growth'),
  evolveSetGrowth: (target: string, included: boolean) => req<{ ok: true; included: string[] }>('POST', '/api/evolve/growth', { target, included }),
  /** 「自成长」页：上报点统计、经验库汇总、growth 知识库文件 */
  evolveGrowthOverview: () => req<EvolveGrowthOverview>('GET', '/api/evolve/growth/overview'),
  /** 问题的现场追溯（sections 为服务端 IssueTrace 结构，text 是渲染好的文本） */
  evolveTrace: (id: string) =>
    req<{ id: string; point: string; anchored: boolean; sections: unknown[]; notes: string[]; text: string }>('GET', `/api/evolve/trace/${encodeURIComponent(id)}`),
  evolveChanges: () => req<{ changes: EvolveChange[] }>('GET', '/api/evolve/changes'),
  /** 「记忆」页：各已登记工作空间的记忆文件清单与整理状态（只读） */
  evolveMemory: () => req<EvolveMemoryView>('GET', '/api/evolve/memory'),
  evolveMetrics: (force = false) => req<EvolveMetrics>('GET', `/api/evolve/metrics${force ? '?force=1' : ''}`),
  /** 运行监控：工具调用统计、慢调用与报错、孤儿进程（结束进程只由用户在面板上触发） */
  monitorStats: (sinceMs?: number) =>
    req<MonitorStats>('GET', `/api/monitor/stats${sinceMs === undefined ? '' : `?${q({ sinceMs: String(sinceMs) })}`}`),
  monitorKill: (pids: number[]) => req<{ ok: true; killed: number[] }>('POST', '/api/monitor/kill', { pids }),
  /** 「网络」页：本机 tailscaled 每个节点的路径与诊断、手动打洞、交给模型修复的预填提示、登记代理出口 */
  evolveNetwork: () => req<NetworkStatus>('GET', '/api/evolve/network'),
  evolveNetworkOptimize: (peer?: string) => req<NetworkStatus>('POST', '/api/evolve/network/optimize', peer ? { peer } : {}),
  evolveNetworkFix: (peer?: string) => req<NetworkFixPrompt>('POST', '/api/evolve/network/fix', peer ? { peer } : {}),
  evolveNetworkSettings: (proxyExits: string[]) =>
    req<{ ok: true; proxyExits: string[] }>('POST', '/api/evolve/network/settings', { proxyExits }),
  evolveNetworkKeepAlive: (keepAlive: boolean) =>
    req<{ ok: true; keepAlive: boolean }>('POST', '/api/evolve/network/settings', { keepAlive }),
  /** 服务端内置代理：本地网关状态、设置（部分更新，返回新设置与状态）、重新探测出口 */
  proxyStatus: () => req<ProxyStatus>('GET', '/api/proxy/status'),
  proxySettings: () => req<ProxySettings>('GET', '/api/proxy/settings'),
  saveProxySettings: (patch: Partial<ProxySettings>) =>
    req<{ settings: ProxySettings; status: ProxyStatus; restartRequired: boolean }>('POST', '/api/proxy/settings', patch),
  proxyExitRefresh: () => req<ProxyStatus>('POST', '/api/proxy/exit/refresh'),
  /** 分流规则集：状态与手动更新（更新完成后返回新视图） */
  proxyRules: () => req<ProxyRulesView>('GET', '/api/proxy/rules'),
  proxyRulesUpdate: () => req<ProxyRulesView>('POST', '/api/proxy/rules/update'),
  /** 内置内核：订阅、节点、内核状态；写操作都返回新视图 */
  proxyKernel: () => req<ProxyKernelView>('GET', '/api/proxy/kernel'),
  proxyAddSubscription: (input: { allowDirect?: boolean; name?: string; url?: string; content?: string; kind?: 'auto' | ProxyKernelKind }) =>
    req<ProxyKernelView>('POST', '/api/proxy/subscriptions', input),
  proxyUpdateSubscription: (id: string, allowDirect = false) => req<ProxyKernelView>('POST', `/api/proxy/subscriptions/${encodeURIComponent(id)}/update`, { allowDirect }),
  proxyPatchSubscription: (id: string, patch: { name?: string; kind?: 'auto' | ProxyKernelKind }) =>
    req<ProxyKernelView>('PATCH', `/api/proxy/subscriptions/${encodeURIComponent(id)}`, patch),
  proxyRemoveSubscription: (id: string) => req<ProxyKernelView>('DELETE', `/api/proxy/subscriptions/${encodeURIComponent(id)}`),
  proxySelectNode: (id: string) => req<ProxyKernelView>('POST', '/api/proxy/nodes/select', { id }),
  proxyTestNodes: (ids?: string[]) => req<ProxyKernelView>('POST', '/api/proxy/nodes/test', ids ? { ids } : {}),
  proxyInstallKernel: (kind: ProxyKernelKind, allowDirect = false) => req<ProxyKernelView>('POST', `/api/proxy/kernels/${kind}/install`, { allowDirect }),
  /** 泄露监控与自检 */
  proxyMonitor: () => req<ProxyMonitorView>('GET', '/api/proxy/monitor'),
  proxyMonitorHandle: (id: string, action: 'ignore' | 'direct') => req<ProxyMonitorView>('POST', '/api/proxy/monitor/handle', { id, action }),
  proxyMonitorClear: () => req<ProxyMonitorView>('POST', '/api/proxy/monitor/clear'),
  proxySelfCheck: () => req<ProxySelfCheckResult>('POST', '/api/proxy/selfcheck'),
  proxySelfCheckLast: () => req<ProxySelfCheckResult | null>('GET', '/api/proxy/selfcheck'),

  // 工具箱「Tailscale」：target 为 'self' 或对端 Tailscale IP
  tailnetStatus: (force = false) => req<TailnetOverview>('GET', `/api/tailnet/status${force ? '?force=1' : ''}`),
  tailnetRename: (target: string, name: string) => req<TailnetOpResult>('POST', '/api/tailnet/rename', { target, name }),
  tailnetRestart: (target: string) => req<TailnetOpResult>('POST', '/api/tailnet/restart', { target }),
  tailnetRelay: (target: string, enabled: boolean) => req<TailnetOpResult>('POST', '/api/tailnet/relay', { target, enabled }),
  tailnetBypassTun: (target: string, enabled: boolean) => req<TailnetOpResult>('POST', '/api/tailnet/bypass-tun', { target, enabled }),
  // Tailscale 官方 API v2（OAuth 客户端凭据）
  tailnetCred: () => req<TailnetCredInfo>('GET', '/api/tailnet/cred'),
  tailnetSaveCred: (input: TailnetCredInput) => req<TailnetCredInfo>('PUT', '/api/tailnet/cred', input),
  tailnetClearCred: () => req<{ ok: true }>('DELETE', '/api/tailnet/cred'),
  tailnetDevices: (force = false) => req<TailnetDeviceList>('GET', `/api/tailnet/devices${force ? '?force=1' : ''}`),
  tailnetDeleteDevice: (id: string) => req<{ ok: true }>('DELETE', `/api/tailnet/devices/${encodeURIComponent(id)}`),
  tailnetRenameDevice: (id: string, name: string) => req<{ ok: true }>('POST', `/api/tailnet/devices/${encodeURIComponent(id)}/name`, { name }),
  tailnetSetKeyExpiry: (id: string, disabled: boolean) => req<{ ok: true }>('POST', `/api/tailnet/devices/${encodeURIComponent(id)}/key-expiry`, { disabled }),
  tailnetPruneDevices: (days: number) => req<TailnetPruneResult>('POST', `/api/tailnet/devices/prune?${q({ days: String(days) })}`),
  tailnetCreateAuthKey: (input: TailnetAuthKeyInput = {}) => req<TailnetAuthKey>('POST', '/api/tailnet/auth-keys', input),
  remoteCheck: (nodeId: string) => reqRemote<RemoteCheck>('GET', `/api/remote/${encodeURIComponent(nodeId)}/check`),
  remoteSaveCredential: (nodeId: string, input: RemoteCredentialInput) =>
    reqRemote<RemoteResult>('POST', `/api/remote/${encodeURIComponent(nodeId)}/credential`, input),
  remoteForgetCredential: (nodeId: string) => reqRemote<RemoteResult>('DELETE', `/api/remote/${encodeURIComponent(nodeId)}/credential`),
  remoteConnect: (nodeId: string) => reqRemote<RemoteResult>('POST', `/api/remote/${encodeURIComponent(nodeId)}/connect`),
  remoteAction: (nodeId: string, action: RemoteAction) =>
    reqRemote<RemoteResult>('POST', `/api/remote/${encodeURIComponent(nodeId)}/action`, { action }),
  remoteRdpUrl: (nodeId: string) => `/api/remote/${encodeURIComponent(nodeId)}/rdp`,
  remoteOutgoing: () => reqRemote<RemoteOutgoing>('GET', '/api/remote/outgoing'),
  remoteHostSessions: () => reqRemote<RemoteHostSessions>('GET', '/api/remote/host/sessions'),
  /** 工具箱「文件传输」（Taildrop）：状态与记录 / 可发送的设备 / 发送（XHR 拿上传进度）/ 设置 / 打开接收目录或某个收到的文件 / 清空记录 */
  transferState: () => req<TransferState>('GET', '/api/transfer/state'),
  transferTargets: () => req<TransferTarget[]>('GET', '/api/transfer/targets'),
  async transferSendPath(path: string, target: string, progress: (sent: number, size: number) => void, signal: AbortSignal) {
    const res = await fetch('/api/transfer/send-path', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, target }), signal,
    });
    if (!res.ok) throw new Error((await res.json()).error || `HTTP ${res.status}`);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error('发送连接中断');
        const lines = (buffer + value).split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.error) throw new Error(event.error);
          if (event.record) return;
          progress(event.sent, event.size);
        }
      }
    } finally {
      reader.releaseLock();
    }
  },
  transferSend: (file: Blob, name: string, target: TransferTarget, onProgress?: (ratio: number) => void, signal?: AbortSignal): Promise<TransferRecord> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/transfer/send?${q({ target: target.ip, name, peer: target.name })}`);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.responseType = 'json';
      if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        const data = (xhr.response ?? {}) as TransferRecord & { error?: string };
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new ApiError(data.error ?? `HTTP ${xhr.status}`, xhr.status, data as unknown as Record<string, unknown>));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.onabort = () => reject(new Error('已取消'));
      signal?.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.send(file);
    }),
  transferSettings: (patch: { receiveDir?: string; autoReceive?: boolean }) => req<TransferState>('POST', '/api/transfer/settings', patch),
  transferOpen: (id?: string) => req<{ ok: true }>('POST', '/api/transfer/open', id ? { id } : {}),
  transferClear: () => req<{ ok: true }>('POST', '/api/transfer/clear'),
  /** 工具箱「安卓模拟器」：接口清单见 shared/src/android.ts 顶部注释 */
  androidState: () => req<AndroidState>('GET', '/api/android/state'),
  androidCreate: (name: string, preset: string) => req<{ ok: true }>('POST', '/api/android/avd', { name, preset }),
  androidStart: (name: string, opts: { cold?: boolean; wipe?: boolean } = {}) =>
    req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/start`, opts),
  androidStop: (name: string) => req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/stop`, {}),
  androidRename: (name: string, target: string) =>
    req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/rename`, { target } satisfies AndroidRenameRequest),
  androidClone: (name: string, target: string) =>
    req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/clone`, { target }),
  androidBackup: (name: string) => req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/backup`, {}),
  androidRestore: (name: string, file: string) =>
    req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/restore`, { file }),
  androidSetPhone: (name: string, number: string | null) =>
    req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/phone`, { number }),
  androidSetCarrier: (name: string, mccmnc: string | null) =>
    req<{ ok: true }>('POST', `/api/android/avd/${encodeURIComponent(name)}/carrier`, { mccmnc }),
  androidDelete: (name: string) => req<{ ok: true }>('DELETE', `/api/android/avd/${encodeURIComponent(name)}`),
  androidSms: (serial: string, from: string, text: string) =>
    req<{ ok: true }>('POST', `/api/android/device/${encodeURIComponent(serial)}/sms`, { from, text }),
  androidOpen: (serial: string, kind: 'settings' | 'play') =>
    req<{ ok: true }>('POST', `/api/android/device/${encodeURIComponent(serial)}/open`, { kind }),
  androidScreenshotUrl: (serial: string) => `/api/android/device/${encodeURIComponent(serial)}/screenshot?t=${Date.now()}`,
  /** 装 APK：文件内容直接作请求体（XHR 拿上传进度） */
  androidInstallApk: (serial: string, file: Blob, name: string, onProgress?: (ratio: number) => void): Promise<{ ok: true }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/android/device/${encodeURIComponent(serial)}/install?${q({ name })}`);
      xhr.setRequestHeader('content-type', 'application/vnd.android.package-archive');
      xhr.responseType = 'json';
      if (onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        const data = (xhr.response ?? {}) as { ok: true; error?: string };
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new ApiError(data.error ?? `HTTP ${xhr.status}`, xhr.status, data as unknown as Record<string, unknown>));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.send(file);
    }),
  androidSetShare: (enabled: boolean) => req<{ ok: true }>('POST', '/api/android/share', { enabled }),
  androidShareGrant: () => req<{ ok: true }>('POST', '/api/android/share/grant', {}),
  localNetwork: () => reqRemote<NetworkStatus>('GET', '/api/evolve/network'),
  /** 对一台 Tailscale 节点做一次 disco ping（经桥到本机服务），返回新的网络状态，用来补服务器下拉的延迟 */
  localNetworkProbe: (peer: string) => reqRemote<NetworkStatus>('POST', '/api/evolve/network/optimize', { peer }),
  androidRemoteAvds: (machine: string) => reqRemote<AndroidRemoteAvds>('GET', '/api/android/remote/avds?machine=' + encodeURIComponent(machine)),
  androidRemoteStart: (machine: string, avd: string) => reqRemote<{ok: true}>('POST', '/api/android/remote/start', {machine, avd}),
  localAndroidStart: (name: string) => reqRemote<{ok: true}>('POST', '/api/android/avd/' + encodeURIComponent(name) + '/start'),
  androidLocalState: () => reqRemote<AndroidState>('GET', '/api/android/state'),
  androidInstallLocalScrcpy: () => reqRemote<ComponentStatus>('POST', '/api/components/android/parts/scrcpy/install'),
  androidLocalLog: (from = 0) => reqRemote<{ lines: string[]; next: number }>('GET', `/api/components/android/log?from=${Math.max(0, Math.floor(from))}`),
  androidRemotes: () => reqRemote<AndroidRemoteList>('GET', '/api/android/remote'),
  androidMirrors: () => reqRemote<AndroidMirror[]>('GET', '/api/android/remote/mirror'),
  androidMirror: (machine: string, serial: string) => reqRemote<AndroidMirror>('POST', '/api/android/remote/mirror', { machine, serial }),
  androidStopMirror: (id: string) => reqRemote<{ ok: true }>('DELETE', `/api/android/remote/mirror/${encodeURIComponent(id)}`),
  /** 设计规范（design/）：读取总览 / 写入设计 / 删除设计 / 应用切换 / 校验巡检 / 初始化 */
  designOverview: (session: string, cwd?: string) =>
    req<DesignOverview>('GET', `/api/design?${q({ session, ...(cwd ? { cwd } : {}) })}`),
  designPut: (session: string, id: string, design: DesignData, cwd?: string) =>
    req<DesignPutResult>('PUT', `/api/design/${encodeURIComponent(id)}`, { session, ...(cwd ? { cwd } : {}), design }),
  designDelete: (session: string, id: string, cwd?: string) =>
    req<{ ok: true }>('DELETE', `/api/design/${encodeURIComponent(id)}?${q({ session, ...(cwd ? { cwd } : {}) })}`),
  designApply: (session: string, id: string, cwd?: string) =>
    req<DesignApplyResult>('POST', '/api/design/apply', { session, ...(cwd ? { cwd } : {}), id }),
  designCheck: (session: string, cwd?: string) =>
    req<DesignCheckResult>('POST', '/api/design/check', { session, ...(cwd ? { cwd } : {}) }),
  /** preset：cosyee = Cosyee 主题包（默认），starter = 通用起步模板 */
  designInit: (session: string, cwd?: string, preset?: DesignInitPreset) =>
    req<DesignOverview>('POST', '/api/design/init', { session, ...(cwd ? { cwd } : {}), ...(preset ? { preset } : {}) }),
  designBoards: (session: string, cwd?: string) =>
    req<DesignBoardList>('GET', `/api/design/boards?${q({ session, ...(cwd ? { cwd } : {}) })}`),
  designBoardGet: (session: string, id: string, cwd?: string) =>
    req<DesignBoardFile>('GET', `/api/design/boards/${encodeURIComponent(id)}?${q({ session, ...(cwd ? { cwd } : {}) })}`),
  designBoardPut: (session: string, id: string, body: { name?: string; data: DesignBoardData }, cwd?: string) =>
    req<DesignBoardPutResult>('PUT', `/api/design/boards/${encodeURIComponent(id)}`, { session, ...(cwd ? { cwd } : {}), ...body }),
  designBoardDelete: (session: string, id: string, cwd?: string) =>
    req<{ ok: true }>('DELETE', `/api/design/boards/${encodeURIComponent(id)}?${q({ session, ...(cwd ? { cwd } : {}) })}`),
  designCodegen: (session: string, body: { id?: string; data?: DesignBoardData; name?: string }, cwd?: string) =>
    req<DesignCodegenResult>('POST', '/api/design/codegen', { session, ...(cwd ? { cwd } : {}), ...body }),
};

// ───────────── WebSocket ─────────────

type Listener = (m: ServerMsg) => void;

export class Socket {
  private ws: WebSocket | null = null;
  private queue: ClientMsg[] = [];
  private listeners = new Set<Listener>();
  private subs = new Set<string>();
  private retry = 0;
  private openListeners = new Set<() => void>();
  private opened = false;
  private connListeners = new Set<(connected: boolean) => void>();

  private timer?: ReturnType<typeof setTimeout>;
  private roots = 0;
  private shared = false;

  // 独立窗口沿用 connect 的整页生命周期；主界面仅释放自己的连接租约。
  connect() {
    this.shared = true;
    this.open();
  }

  acquire() {
    this.roots++;
    this.open();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.roots || this.shared) return;
      this.close();
    };
  }

  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const ws = this.ws;
    this.ws = null;
    this.opened = false;
    this.retry = 0;
    this.queue.length = 0;
    ws?.close();
  }

  private open() {
    if (this.ws) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.retry = 0;
      for (const s of this.subs) ws.send(JSON.stringify({ t: 'subscribe', sessionId: s } satisfies ClientMsg));
      for (const m of this.queue.splice(0)) ws.send(JSON.stringify(m));
      // 断线期间的广播（sessions.changed / sidebar.changed）都丢了：重连后通知上层重新拉取
      if (this.opened) for (const l of this.openListeners) l();
      this.opened = true;
      for (const l of this.connListeners) l(true);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let m: ServerMsg;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      for (const l of this.listeners) {
        if (this.ws !== ws) return;
        l(m);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.timer !== undefined) return;
      const delay = Math.min(5000, 300 * 2 ** this.retry++);
      this.timer = setTimeout(() => this.open(), delay);
      for (const l of this.connListeners) l(false);
    };
  }

  send(m: ClientMsg) {
    if (m.t === 'subscribe') this.subs.add(m.sessionId);
    if (m.t === 'unsubscribe') this.subs.delete(m.sessionId);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
    // 订阅关系由 subs 在重连时统一补发，不进队列，避免重复订阅
    else if (m.t !== 'subscribe' && m.t !== 'unsubscribe') this.queue.push(m);
  }

  on(l: Listener) {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  }

  /** 断线重连成功后调用（首次连接不调用） */
  onReconnect(l: () => void) {
    this.openListeners.add(l);
    return () => { this.openListeners.delete(l); };
  }

  /** 连接状态变化回调（connected = true / false） */
  onConnChange(l: (connected: boolean) => void) {
    this.connListeners.add(l);
    return () => { this.connListeners.delete(l); };
  }
}

export const socket = new Socket();
