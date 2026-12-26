// HTTP 路由：REST + 静态托管。鉴权 / Origin / Host 校验在这里统一做。
import { parsePatch, type ToolResults } from './toolResults/index.js';
import { VmPolicyReadError } from './egress/store.js';
import { validAction, validHistory, type ObservabilityHost } from './observability/host.js';
import { isIsolatedDir } from './accounts/isolated.js';
import { proxyPending, waitProxyReady } from './proxy/runtime.js';
import type { EngineId } from './engine/types.js';
import type { ProxyService } from './proxy/service.js';
import { isMainEngineId, TOPOLOGY_ROUTES } from '@cosyee/shared';
import { handleProxyFetch } from './proxy/fetchProxy.js';
import { defaultMainEffort, handoffPrefKey } from '@cosyee/shared';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { EXEC_CODE_LIMIT, ISSUE_LAYERS, SKILL_MODES, isAccountFamily, isDelegateAccountGroup, snippetShell, type Account, type AccountUsage, type AuxiliaryModelsState, type AuxiliaryTranslateRuntime, type CollabInfo, type CollabPeersResponse, type CollabSettings, type DelegateAccountGroup, type KiroTailnetAccess, type ExecStreamMsg, type Bootstrap, type BrowserPickResult, DELEGATE_BACKEND_IDS, isDelegateBackendId, type DelegateBackendId, type SubagentState, type LedgerBackend, type LedgerSummaryRange, type LedgerWindowKind, type SessionSummary, type SkillMode, type SkillOptSessionRef, type SpeechSettingsPatch, type SpeechTestOptions, type ToolProfilePatch, type ToolStats, type RecentCalls, type CompactStats, type PreviewInfo, type PriceTable, type CodeBuddyAccountEntry, type Effort, type HandoffChoice, type UsageInfo, type CliModelList, type DelegateModelList, type VideoErrorCode, type VideoSettings, type EvolveApplyInput, type EvolveReportInput, type IssueLayer, type IssueStatus } from '@cosyee/shared';
import type { AgyAccounts } from './accounts/agy.js';
import type { CodeBuddyAccounts } from './accounts/codebuddy.js';
import type { CheckinService } from './checkin/index.js';
import { mailAttachmentDisposition, type MailRouting, type MailService } from './mail/index.js';
import type { AddressService } from './address/index.js';
import { AddressError } from './address/index.js';
import type { DshAccounts } from './accounts/dsh.js';
import type { CodexAccounts } from './accounts/codex.js';
import type { PiAccounts } from './accounts/pi.js';
import type { Accounts } from './accounts/index.js';
import { codebuddyUsage, dropExpiredWindows, kiroUsage } from './accounts/quotaWindows.js';
import { OBSERVATION_TTL_MS } from './accounts/account-observation.js';
import type { KiroBalance } from '@cosyee/shared';
import { KiroService } from './kiro/index.js';
import { KIRO_ENGINE_MISSING, KIRO_SERVICE_STOPPED } from './kiro/sanitize.js';
import { forwardToKiro, kiroUpstreamPath, KIRO_TAILNET_PREFIX } from './kiro/forward.js';
import { GATEWAY_PREFIX as CODEBUDDY_GATEWAY_PREFIX, type CodeBuddyGateway } from './codebuddy/gateway.js';
import { DEFAULT_CODEBUDDY_MODEL_MAP } from './codebuddy/anthropic.js';
import { newGatewayKey, type GatewayKeyStore } from './codebuddy/keys.js';
import { buildAccountUsageSegments } from './ledger/service.js';
import type { UsageBooks } from './autoUsageBooks.js';
import { browseDir, statFolder, statPicked } from './browse.js';
import type { SessionStore } from './session/store.js';
import { isCompactTarget } from './stops.js';
import { validateEngineConfig } from './engine/validate.js';
import type { Manager } from './claude/manager.js';
import { runSnippet } from './exec.js';
import { openDownload, openRaw, previewFile, resolveForAction } from './files.js';
import { gitBranch } from './git.js';
import { baseClaudeHome, isSafeId, normalizeDir, pathKey } from './paths.js';
import { readSkillContent } from './skillsDisk.js';
import { checkSketch, sketchToSvg } from '@cosyee/shared/sketch';
import { IDLE_COMPACT_MIN_TOKENS_MAX, IDLE_COMPACT_MIN_TOKENS_MIN, sanitizeIdleCompactTokens, type KeepLoginInput, type PromptCountdownSettings } from '@cosyee/shared';
import { readBuiltinSkillContent, SkillConflictError } from './skillDetail.js';
import { listAllAgentsAsync } from './delegate/agents.js';
import { setDelegateTuning } from './delegate/tuning.js';
import { delegateTuningView } from './delegate/tuningView.js';
import { parsePerfLogConfig, logSlowHttp } from './perfLog.js';
import { PASTE_LIMIT, PasteTypeError, pasteTarget, savePaste } from './pastes.js';
import { saveUpload, uploadTarget } from './uploads.js';
import { type PickMode, pick, supportsMixed } from './picker/index.js';
import type { Pins } from './pins.js';
import type { Previews } from './preview.js';
import { type AssocProbe, type Spawner, defaultAssocProbe, defaultSpawner, openPath, openTerminal, revealFolder, revealPath } from './reveal.js';
import { androidRoutes } from './android/routes.js';
import type { AndroidService } from './android/service.js';
import { TAILSCALE_MODE, cookieName, hostAllowedFor, isLoopbackAddr, originAllowed, requestAuthorized, tailscaleAddrs, tokenOk } from './security.js';
import { SessionActivityService } from './activity.js';
import type { Sessions } from './sessions.js';
import { delegateSystemPromptView } from './systemPrompt/delegate.js';
import { mainSystemPromptView } from './systemPrompt/main.js';
import { PromptPreviewError, delegatePromptPreview, globalPreview, mainPromptPreview } from './systemPrompt/preview.js';
import type { Speech } from './speech/index.js';
import { TranslateInputError, type TranslateService } from './translate/service.js';
import { MAX_STT_SECONDS, SpeechNotReady } from './speech/index.js';
import type { Trash } from './trash.js';
import { TWOFA_IMPORT_BODY_LIMIT, TwoFaConflictError, type TwoFaService } from './twofa/index.js';
import { TABS_EXT_PREFIX, TABS_EXT_TOKEN_HEADER } from '@cosyee/shared';
import { handleTabsRoute } from './tabs/routes.js';
import type { TabsService } from './tabs/service.js';
import { extStatus, installExt, openFolder, type TabsExtLocation } from './tabs/extInstall.js';
import { handleVaultAiRoute } from './vault/aiRoutes.js';
import { resolveSecretRequest } from './vault/mcp.js';
import { assertVaultSessionOnly, assertVaultUnlocked, VaultLockedError, handleVaultRoute, type AuthedRequest, type VaultService } from './vault/index.js';
import { capabilityRoute } from './capabilities/http.js';
import { VideoFailure, type FrameMode, type InspectOptions, type VideoApi, type ZoomRequest } from './video/api.js';
import type { PlatformGate } from './video/gate.js';
import { ACCOUNT_ID_RE, ROUTE_ACCOUNT_RE, sanitizeAuxiliaryConfig, type StateStore, type Workspaces } from './workspaces.js';
import { type ComponentUpdater, componentRoutes } from './components/updater.js';
import { KeepLoginConflict, type KeepLoginService } from './browser/keepLogin.js';
import { setAccountMaxRuns } from './accountMaxRunsRoute.js';
import {
  familyForGroup, isAccountDeltaChain, isAccountDeltaEnvelope,
  type AccountFamily, type AccountKey, type AccountLogin, type AccountMutationResult,
} from '@cosyee/shared';
import { accountUseCount } from './accounts/account-purge.js';
import { accountKey, mutateAccount, requireAccount, snapshotRead, type AccountSnapshots } from './accountSnapshotRoute.js';
import {
  agyListOutput, agyTestOutput, claudeListOutput, codexListOutput, kiroLoginError, kiroLoginOutput,
  kiroLoginStatusOutput, kiroStatusOutput, probeOutput, testOutput,
} from './accountProbeOutput.js';
import { setQuotaPanelAccount } from './quotaPanelRoute.js';
import { packAgentRoutes } from './pack/api.js';
import type { PackManager } from './pack/manager.js';
import { UPLOAD_MAX_BYTES, type BrowserManager } from './browser/manager.js';
import { listTransferTargets, resolveTransferTarget, USER_BROWSER_CALLER } from './browser/caller.js';
import type { BrowserHandoffResult, BrowserHandoffResponse } from '@cosyee/shared';
import { elementTarget, elementText, toElement } from './browser/elements.js';
import { normalizeSiteId } from './vault/loginSites.js';
import { SOCIAL_SITES, isSocialPlatform } from './browser/sites.js';
import { EvolveValidationError } from './evolve/apply.js';
import { isSkillStageKey } from './evolve/skillOpt.js';
import { IssueValidationError } from './evolve/issues.js';
import { normalizeCliEvent } from './evolve/cliEvents.js';
import { normalizeHelloEvent } from './evolve/helloEvents.js';
import { renderTrace } from './evolve/trace.js';
import { HELLO_INDEX_LIMIT } from './evolve/roots.js';
import type { EvolveService } from './evolve/service.js';
import type { NetworkService } from './tailnet/watch.js';
import { relayGrantText, TailnetApiError, type TailnetApi } from './tailnet/api.js';
import { ManageCallError, type TailnetNodes } from './tailnet/nodes.js';
import type { TransferService } from './tailnet/transfer.js';
import { RemoteDesktop, RemoteError } from './tailnet/remote.js';
import { RdpStatsSampler } from './tailnet/rdpStats.js';
import { RdpOutgoingMonitor, resolveHostSessions } from './tailnet/rdpOutgoing.js';
import { shortMachineName, type CollabPeers } from './collab/peers.js';
import { parseMailEnvelope, verifyMailSource, type Mailbox } from './collab/mailbox.js';
import { COMPACT_WINDOW_MAX, COMPACT_WINDOW_MIN, HttpError, SKILL_NAME_RE, TOOL_NAME_RE, AGENT_NAME_RE, parseSubagents, sanitizeCompactWindow } from './workspaces.js';
import { DesignApplyError, designApply, designCheck, designDelete, designInit, designOverview, designPut } from './uiDesign/designApi.js';
import { boardCodegen, boardDelete, boardGet, boardList, boardPut } from './uiDesign/boardApi.js';
import { scheduleRoutes, TOOLKIT_SCHEDULE_PREFIX, UI_SCHEDULE_PREFIX } from './scheduler/routes.js';
import type { ScheduleService } from './scheduler/tasks.js';
import { parseScheduleEnvelope, receiveScheduleEnvelope } from './scheduler/remote.js';

export const BODY_LIMIT = 1024 * 1024;

export interface KiroBalanceSource extends Pick<KiroService, 'balance' | 'cachedBalance'> {
  currentBalance?(id: string): { value: KiroBalance; fetchedAt: number } | null;
}

const publicBalanceErrors = new Set([
  '账号不存在', '默认账号不是 Kiro 账号', '该账号不是 Kiro 账号', '不是 Kiro 账号', '账号状态已变化',
  '这是旧版的 Kiro 账号，请重新登录', '服务里没有该账号对应的凭据，请重新登录', '登录已失效，请重新登录',
  KIRO_ENGINE_MISSING, KIRO_SERVICE_STOPPED,
]);

// 只包住登录来源与投影，不改鉴权、请求校验和增量回执的错误。
function kiroLoginCall<T>(operation: () => T, fixedError?: string): T {
  try {
    return operation();
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    throw new HttpError(status, fixedError ?? kiroLoginError(err instanceof Error ? err.message : null));
  }
}

export interface HttpDeps {
  vmPolicy?: Pick<import('./vm/lifecycle.js').VmLifecycle, 'policy' | 'refreshPolicy' | 'setPolicy' | 'activeUses'>;
  features?: ReturnType<typeof import('./features.js').featureApi>;
  engineApi?: Parameters<typeof import('./engine/consumers/routes.js').engineRoute>[0];
  observability?: ObservabilityHost;
  scheduler?: ScheduleService;
  /** 实际监听端口（listen 之后才知道，所以用函数） */
  port: () => number;
  version: string;
  webDist: string | null;
  workspaces: Workspaces;
  sessions: Sessions;
  sessionStore?: SessionStore;
  /** 会话级活动汇总服务（不传则自动用 sessions + manager 兜底构建） */
  sessionActivity?: SessionActivityService;
  /** 委派首轮存档的系统提示事件（过程记录）；不传则委派的系统提示接口返回 none */
  browserCards?: import('./browser/cards.js').BrowserCardStore;
  /** 不传时接口回 404，界面不显示 */
  toolResults?: ToolResults;
  delegatePromptOf?: (sessionId: string, toolUseId: string) => Promise<Record<string, any> | null>;
  manager: Manager;
  /** 当前账号（并行模式下 = 新会话用的账号）的信息 */
  account: { get(): Promise<Account | null> };
  /** 多账号；不传则账号相关接口返回 404（旧测试） */
  accounts?: Accounts;
  accountSnapshots?: AccountSnapshots;
  /** Antigravity（agy）多账号；不传则 agy 账号相关接口返回 404（旧测试） */
  agyAccounts?: AgyAccounts;
  /** Codex 多账号；不传则 codex 账号相关接口返回 404（旧测试） */
  codexAccounts?: CodexAccounts;
  /** CodeBuddy Code 多账号；不传则 codebuddy 账号相关接口返回 404（旧测试） */
  codebuddyAccounts?: CodeBuddyAccounts;
  /** WorkBuddy 每日签到服务；不传则 /api/checkin 接口返回 404（旧测试） */
  checkin?: CheckinService;
  /** DeepSeek Harness 多账号；不传则 dsh 账号相关接口返回 404（旧测试） */
  dshAccounts?: DshAccounts;
  /** Pi 多账号；不传则 pi 账号相关接口返回 404（旧测试） */
  piAccounts?: PiAccounts;
  /** 本机组件版本与自动更新；不传则 /api/components 返回 404（旧测试） */
  components?: ComponentUpdater;
  /** 内置浏览器（agent-browser）；不传则 /api/browser 接口返回 404（旧测试） */
  browser?: BrowserManager;
  vmBrowser?: import('./browser/vm/entry.js').VmBrowserEntry;
  /** 内置浏览器登录态保持与自动续期；不传则 /api/browser/keep-login 接口返回 404 */
  keepLogin?: KeepLoginService;
  /** Kiro 账号与 kiro.rs 引擎 / 代理；不传则 /api/kiro 接口返回 404（旧测试） */
  kiro?: KiroService;
  /** CodeBuddy 网关（/codebuddy/v1/*）；不传则 /codebuddy 与 /api/codebuddy/gateway 返回 404（旧测试） */
  codebuddyGateway?: () => CodeBuddyGateway | null;
  /** CodeBuddy 网关的共享 key 与内网开关 */
  codebuddyKeys?: GatewayKeyStore;
  /** 额度：传 session 时取该会话所用账号的额度，否则取当前账号的；传 engine 时优先按指定引擎解析（用于未落盘草稿） */
  usage: { get(mode: boolean | 'normal' | 'refresh' | 'cached' | 'turn', session?: string | null, account?: string | null, engine?: EngineId | null): Promise<UsageInfo | null> };
  /** CLI 报告的可用模型（模型菜单用）；账号解析同 usage。不传 = 返回 null（旧测试） */
  cliModels?: { get(refresh: boolean, session?: string | null, account?: string | null): Promise<CliModelList | null> };
  /** 委派后端的可用模型；不传则 GET /api/delegate/models 返回 404（旧测试） */
  delegateModels?: (cwd: string, refresh: boolean, backend: DelegateBackendId, account: string | null) => Promise<DelegateModelList>;
  /** 默认委派账号变化时的广播钩子（同时广播 subagents.changed 与对应类型的账号列表变化事件） */
  onDelegateDefaultChanged?: (group: DelegateAccountGroup) => void;
  /** 各委派后端现在装的 CLI 版本（未安装 / 读不到为 null）：对比上次探测启动成本时的版本 */
  delegateVersions?: () => Promise<Partial<Record<DelegateBackendId, string | null>>>;
  store: StateStore;
  previews: Previews;
  pins: Pins;
  trash: Trash;
  /** 价格表（GET /api/pricing、子代理花费用） */
  pricing: { table(): PriceTable };
  /** null 表示新账本打不开 */
  usageService?: UsageBooks['api'];
  /** 订阅用量账本；不传则 /api/ledger/windows 返回空列表且 enabled: false */
  ledger?: UsageBooks['reader'];
  /** 在文件管理器里打开文件夹用的 spawn（测试可替换，默认 explorer.exe / open / xdg-open） */
  spawner?: Spawner;
  /** 「用默认应用打开」前查扩展名有没有默认程序（测试可替换，默认读注册表） */
  assocProbe?: AssocProbe;
  /** 桌面版访问令牌（见 security.ts）；不设置则不校验 */
  authToken?: string;
  /** Agent 专用访问令牌（仅允许访问 AGENT_ROUTE_PREFIXES 里的路由，含 /api/offices/agent/* 与 /api/toolkit/agent/*，通过 x-cosyee-agent-token 请求头传递） */
  agentToken?: string;
  /** 监听地址（决定 Host / Origin 白名单），默认 127.0.0.1 */
  host?: string;
  /** 跨会话的工具累计调用次数；不传则 GET /api/tools/stats 与 GET /api/usage/recent 返回 404 */
  toolStats?: { get(): Promise<ToolStats>; recent(kind: 'tool' | 'skill', name: string, limit?: number): Promise<RecentCalls> };
  /** 跨会话的压缩效果统计；不传则 GET /api/compact/stats 返回 404 */
  compactStats?: { get(): Promise<CompactStats> };
  /** POST /api/shutdown（只接受本机回环连接）时调用；不传则该接口 404。客户端用它停止后台运行的本地服务。 */
  onShutdown?: () => void;
  /** 朗读 / 语音输入（见 speech/）；不传则语音接口 404 */
  speech?: Speech;
  /** 选中翻译（见 translate/）；不传则 /api/translate 与译文删除接口 404 */
  translate?: Pick<TranslateService, 'state' | 'applyConfig' | 'handle' | 'removeEntry'>;
  /** 2FA 保管库与 GitHub 同步（见 twofa/）；不传则 /api/2fa 接口 404 */
  twoFa?: TwoFaService;
  tabs?: TabsService;
  /** 工具箱「Chrome 扩展」的随包扩展与安装目录；open 可注入（测试用），默认在本机文件管理器里打开 */
  tabsExt?: TabsExtLocation & { open?: (dir: string) => void };
  /** 通用加密存储 vault（见 vault/）；不传则 /api/vault 接口 404 */
  vault?: VaultService;
  vaultSnapshots?: { request(input: unknown): Promise<unknown> };
  vaultAi?: import('./vault/ai.js').VaultAi;
  /** 邮件聚合只读服务（见 mail/）；不传则 /api/mail 接口 404 */
  mail?: MailService;
  /** 自定义域名邮箱转发管理（见 mail/routing.ts）；不传则 /api/mail/routing/* 返回 404 */
  mailRouting?: MailRouting;
  /** 工具箱测试地址服务（见 address/）；不传则 /api/address 接口 404 */
  address?: AddressService;
  /** 视频理解服务（见 video/）；不传则 /api/video/* 返回 503 */
  video?: VideoApi;
  /** 管理包（见 pack/），键是包 id；不传则 /api/offices/agent/*、/api/toolkit/agent/* 返回 503 */
  packs?: Map<string, PackManager>;
  /** 社交平台风控冷却闸门（与视频模块共用）；不传则 sites 冷却为空，/api/browser/agent/sites/block 返回 503 */
  siteGate?: Pick<PlatformGate, 'status' | 'markBlocked'>;
  /** 运行监控与自我优化服务（见 evolve/）；不传则 /api/evolve/* 与 /api/monitor/* 返回 404 */
  evolve?: EvolveService;
  /** 自我优化「网络」页（见 tailnet/watch.ts）；不传则 /api/evolve/network* 返回 404 */
  network?: NetworkService;
  /** 内置代理（本地网关，见 proxy/service.ts）；不传则 /api/proxy/* 返回 404 */
  proxy?: ProxyService;
  topology?: Pick<import('./egress/topology.js').TopologyService, 'handle'>;
  /** 工具箱「Tailscale」节点管理（见 tailnet/nodes.ts）；不传则 /api/tailnet/* 返回 404 */
  tailnetNodes?: TailnetNodes;
  /** Tailscale 官方 API v2（OAuth 凭据与设备管理，见 tailnet/api.ts）；不传则 /api/tailnet/cred、devices*、auth-keys 返回 404 */
  tailnetApi?: TailnetApi;
  /** 工具箱「文件传输」（Taildrop，见 tailnet/transfer.ts）；不传则 /api/transfer/* 返回 404 */
  transfer?: TransferService;
  /** Tailscale 设备「远程连接」（见 tailnet/remote.ts）；不传时有 tailnetNodes 就按默认创建，都没有则 /api/remote/* 返回 404 */
  remoteDesktop?: RemoteDesktop;
  /** Windows 被控端 RDP 实时指标采样器（见 tailnet/rdpStats.ts）；不传时按需创建 */
  rdpStats?: RdpStatsSampler;
  /** 本机发起的 RDP 会话实时指标监控（见 tailnet/rdpOutgoing.ts）；不传时按默认创建 */
  rdpOutgoing?: RdpOutgoingMonitor;
  /** 跨机协同机器发现（见 collab/peers.ts）；不传则 /api/collab/peers 返回 404 */
  collabPeers?: CollabPeers;
  /** 跨机协作信箱（见 collab/mailbox.ts）；不传则 /api/collab/mail 返回 404 */
  collabMailbox?: Mailbox;
  /** Tailscale HTTPS 入口（https://<机器名>.<tailnet>.ts.net），没有时 null */
  httpsUrl?: () => string | null;
  /** 本机在 tailnet 里的 MagicDNS 全名（my-mac.tail1234.ts.net），没有时 null */
  tailnetDns?: () => string | null;
  /** 工具箱「安卓模拟器」 */
  android?: AndroidService;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** 虚拟机登录下发的是本服务自己的地址，界面只接受完整网址 */
function loginView(req: IncomingMessage, login: AccountLogin): AccountLogin {
  if (!login.url?.startsWith('/')) return login;
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return { ...login, url: `${proto}://${req.headers.host}${login.url}` };
}

function loginOpenedPage(name: string): string {
  const text = name.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>登录页已打开</title>
<body style="font:16px/1.7 system-ui;max-width:32em;margin:15vh auto;padding:0 1em">
<h1 style="font-size:1.3em">登录页已在虚拟机浏览器里打开</h1>
<p>请回到 Cosyee 的内置浏览器面板，把浏览器身份切换为「${text}」，在那里完成登录，再把授权码粘贴到登录框。</p>`;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  writeJson(res, status, JSON.stringify(body ?? null));
}

function writeJson(res: ServerResponse, status: number, s: string): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(s);
}

const gzip = promisify(zlib.gzip);
const brotliCompress = promisify(zlib.brotliCompress);
/** 超过这个大小、且客户端不在本机时才压缩（本机回环压缩只会更慢） */
const GZIP_MIN = 64 * 1024;
/** 静态文本资源支持按 Accept-Encoding 压缩的扩展名 */
const STATIC_COMPRESS_EXTS = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.txt', '.xml', '.map', '.webmanifest']);
const STATIC_COMPRESS_MAX_BYTES = 16 * 1024 * 1024;
const STATIC_CACHE_MAX_ENTRIES = 128;

/** 解析 Accept-Encoding，优先 br，其次 gzip；显式 q=0 的编码跳过 */
export function pickStaticEncoding(header: string | string[] | undefined): 'br' | 'gzip' | null {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return null;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(',')) {
    const segs = part.trim().toLowerCase().split(';');
    const name = segs[0]?.trim();
    if (name !== 'br' && name !== 'gzip') continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(segs[i]!.trim());
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) q = n;
      }
    }
    if (name === 'br') brQ = Math.max(brQ, q);
    else gzipQ = Math.max(gzipQ, q);
  }
  if (brQ > 0) return 'br';
  if (gzipQ > 0) return 'gzip';
  return null;
}

/** 按 RFC 9110 §13.1.2 弱比较判断 If-None-Match 是否命中 */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed === '*') return true;
  const norm = (t: string) => (t.startsWith('W/') || t.startsWith('w/') ? t.slice(2) : t);
  const want = norm(etag);
  for (const part of trimmed.split(',')) {
    const t = part.trim();
    if (t && norm(t) === want) return true;
  }
  return false;
}

/** 大响应（会话历史等）对远程客户端 gzip：几十 MB 的 JSON 走 Tailscale / 局域网时差别很大 */
export async function sendJsonMaybeGzip(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): Promise<void> {
  const s = JSON.stringify(body ?? null);
  const accepts = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  if (s.length < GZIP_MIN || !accepts || fromLocal(req)) return writeJson(res, status, s);
  const z = await gzip(s, { level: 4 });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-encoding': 'gzip',
    'content-length': z.length,
    vary: 'accept-encoding',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(z);
}

/** Host 头必须是允许的主机名 + 本端口，防 DNS rebinding（监听非本机地址时见 security.allowedHostnames）。 */
export function hostAllowed(host: string | undefined, port: number, bindHost: string = '127.0.0.1'): boolean {
  return hostAllowedFor(host, port, bindHost);
}

async function readJson(req: IncomingMessage, limit: number = BODY_LIMIT, strictObject = false): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > limit) throw new HttpError(413, `请求体超过 ${Math.round(limit / (1024 * 1024))}MB`);
    chunks.push(b);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (strictObject && (!v || typeof v !== 'object' || Array.isArray(v))) throw Error();
    return v && typeof v === 'object' ? (v as Json) : {};
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

/** 读原始请求体（二进制），超过 limit 返回 413。先看 Content-Length，免得白读一大堆。 */
async function readRaw(req: IncomingMessage, limit: number, tooBig = '图片超过 20MB'): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, tooBig);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > limit) throw new HttpError(413, tooBig);
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/** 账本读不出时报 503。回空列表会被当成没有用量。 */
async function ledgerRead<T>(read: Promise<T> | undefined): Promise<T | undefined> {
  try { return await read; }
  catch { throw new HttpError(503, '用量账本不可用'); }
}

function needCwd(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, '缺少 cwd');
  return normalizeDir(v);
}

/** 批量操作的会话 id 列表：非空字符串数组，每个都要合法，去重；上限防止误传超大数组 */
function needIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0) throw new HttpError(400, '缺少 ids');
  if (v.length > 10000) throw new HttpError(400, 'ids 太多');
  for (const id of v) if (typeof id !== 'string' || !isSafe(id)) throw new HttpError(400, '会话 id 不合法');
  return [...new Set(v as string[])];
}

function needPath(body: Json): string {
  if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺少 path');
  return body.path;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

/** 选择窗口同一时间只允许一个。 */
class PickLock {
  busy = false;
}

/**
 * 构造下载响应的 Content-Disposition：
 * - filename="..."：ASCII 兜底（非可打印 ASCII、引号、反斜杠、% 统一换为 _，杜绝换行注入）；
 * - filename*=UTF-8''...：按 RFC 5987 编码（先修正孤立代理项防 encodeURIComponent 抛错，再额外转义 ' ( ) *）。
 */
export function attachmentDisposition(name: string): string {
  const raw = name || 'download';
  const fallback = raw.replace(/[^\x20-\x7e]|["\\%]/g, '_') || 'download';
  const wellFormed = raw.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  const encoded = encodeURIComponent(wellFormed).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * 请求是否来自服务端本机。tailscale serve 反代过来的请求 TCP 层也是 127.0.0.1，但带着它加的
 * Tailscale-User-Login / X-Forwarded-For 头——那其实是 tailnet 里的别的设备，按远程处理
 * （不能关服务、不能在服务器桌面上开窗口）。本机程序伪造这些头只会把自己降成远程，没有风险。
 */
export function fromLocal(req: IncomingMessage): boolean {
  if (!isLoopbackAddr(req.socket.remoteAddress)) return false;
  const h = req.headers;
  if (h['tailscale-user-login']) return false;
  const xff = String(h['x-forwarded-for'] ?? '').split(',')[0]?.trim();
  return !xff || isLoopbackAddr(xff);
}

/** 交接设置里的一组（账号 / 模型 / 思考程度）：不合法抛 400 */
function parseHandoffChoice(v: unknown, name: 'organize' | 'target', engine: import('./engine/types.js').EngineId): HandoffChoice {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  if (!o) throw new HttpError(400, `${name} 不合法`);
  if (o.engine !== undefined && (!isMainEngineId(o.engine) || (name === 'organize' && o.engine !== engine))) {
    throw new HttpError(400, `${name}.engine 不合法`);
  }
  if (typeof o.account !== 'string' || !o.account) throw new HttpError(400, `${name}.account 不合法`);
  if (typeof o.model !== 'string' || !o.model) throw new HttpError(400, `${name}.model 不合法`);
  if (o.effort !== undefined && typeof o.effort !== 'string') throw new HttpError(400, `${name}.effort 不合法`);
  try {
    // agy 模型按账号变化，这里只校验形状；实际交接时按目标账号的动态列表再校验。
    validateEngineConfig(o.engine ?? engine, { model: o.model, effort: (o.effort ?? defaultMainEffort(o.engine ?? engine)) as Effort });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
  return { account: o.account, model: o.model, ...(o.engine ? { engine: o.engine } : {}), ...(typeof o.effort === 'string' ? { effort: o.effort as Effort } : {}) };
}

async function validateHandoffModels(manager: HttpDeps['manager'], engine: import('./engine/types.js').EngineId, organize: HandoffChoice, target: HandoffChoice) {
  if (!target.engine || target.engine === engine) return manager.validateEngineModels(engine, [organize, target]);
  await manager.validateEngineModels(engine, [organize]);
  await manager.validateEngineModels(target.engine, [target]);
}

function browserHandoffResponse(result: BrowserHandoffResult): BrowserHandoffResponse {
  const hint = result.changed && !result.bound
    ? `接收方可执行 cosyee-browser tab ${result.targetId} 切换到该页签`
    : undefined;
  return { ok: true as const, ...result, ...(hint ? { hint } : {}) };
}

export function createHandler(deps: HttpDeps) {
  const sessionActivity =
    deps.sessionActivity ??
    new SessionActivityService({
      sessions: deps.sessions,
      liveDelegateIndex: (id) => deps.manager.liveDelegateIndex?.(id) ?? [],
    });
  const lock = new PickLock();
  /** 串行化会推送 permissions.deny 的写接口（/api/subagents、/api/tools、/api/agents），避免并发切换导致下发或缓存乱序 */
  let denyChain: Promise<void> = Promise.resolve();
  const serializeDeny = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = denyChain.then(fn, fn);
    denyChain = run.then(
      () => {},
      () => {},
    );
    return run;
  };

  /** 子代理状态带上「CLI 版本自上次探测后变了」的后端；读版本失败不影响主体 */
  const withProbeStale = async (state: SubagentState): Promise<SubagentState> => {
    if (!deps.delegateVersions) return state;
    try {
      const stale = deps.store.delegateProbeStale(await deps.delegateVersions());
      return stale.length ? { ...state, probeStale: stale } : state;
    } catch {
      return state;
    }
  };

  function completeDeltas({ revision, delta, deltas }: AccountMutationResult, since: number): AccountMutationResult {
    // 单帧可跨版本，历史链必须从 since 起逐版连续，不能混用两种回执。
    if (delta === null && isAccountDeltaChain(deltas, revision, since)) return { revision, delta, deltas };
    if (deltas === undefined && isAccountDeltaEnvelope(delta) &&
        delta.baseRevision === since && delta.revision === revision) return { revision, delta };
    return { revision, delta: null };
  }

  // 业务成功后才生成回执。投影服务此时可能已停止，不能让客户端重试已提交的写入。
  function beginAccountMutation(service: AccountSnapshots) {
    const since = snapshotRead(() => service.revision());
    if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(503, '账号快照暂不可用');
    function receipt(): AccountMutationResult {
      let committed: number | undefined;
      try {
        const { revision, delta, deltas } = service.result(since);
        if (Number.isSafeInteger(revision) && revision >= since) {
          committed = revision;
          // 停机时服务仍可能确认提交版本，只有投影仍可用时才发送增量。
          if (service.revision() === revision) return completeDeltas({ revision, delta, deltas }, since);
          committed = undefined;
        }
      } catch { /* 下方从已提交的库读取版本 */ }
      try {
        return { revision: deps.store.accountDb.revision, delta: null };
      } catch {
        // 关停也可能已经关闭 SQLite，此时只可使用服务确认过的版本。
        if (committed !== undefined) return { revision: committed, delta: null };
        throw new HttpError(503, '账号快照暂不可用');
      }
    }
    return (res: ServerResponse, extra: { value: unknown } | { refreshed?: false }) => {
      const result = receipt();
      let body: string;
      try {
        body = JSON.stringify({ ...extra, ...result });
      } catch {
        // 帧外层合法也可能含无法序列化的嵌套值。写响应头前整批丢弃，保留业务结果。
        body = JSON.stringify({ ...extra, revision: result.revision, delta: null });
      }
      writeJson(res, 200, body);
    };
  }

  // 旧客户端保留原响应；整表回执在增量模式只确认成功。
  function accountReply(res: ServerResponse, method: string, q: URLSearchParams) {
    if (method !== 'POST' || q.get('accountDelta') !== '1') {
      return <T>(value: T, listOutput?: (list: T) => T) => sendJson(res, 200, listOutput ? listOutput(value) : value);
    }
    const req = res.req as AuthedRequest;
    if (req.authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
      throw new HttpError(403, '仅允许界面会话访问账号增量');
    }
    const service = deps.accountSnapshots;
    if (!service) throw new HttpError(503, '账号快照暂不可用');
    const finish = beginAccountMutation(service);
    return <T>(value: T, listOutput?: (list: T) => T) => {
      // listReceipt 的 getter 会生成整表，增量回执不能读取它。
      finish(res, { value: listOutput ? { ok: true } : value });
    };
  }

  async function readKiroBalance(kiro: KiroBalanceSource, id: string, mode: 'cached' | 'prefer-cache' | 'refresh') {
    if (kiro.currentBalance === undefined) {
      // 生产实例缺少当前余额能力时拒绝读取历史。只有旧兼容依赖走以下分支。
      if (kiro instanceof KiroService) return null;
      // 旧依赖没有采集时间。历史值用 0 表示未知，不给它续期。
      const cached = mode === 'refresh' ? null : kiro.cachedBalance(id);
      if (cached || mode === 'cached') return cached ? { value: cached, fetchedAt: 0 } : null;
      return { value: await kiro.balance(id), fetchedAt: Date.now() };
    }
    const current = () => {
      const sample = kiro.currentBalance?.(id);
      if (!sample) return null;
      const now = Date.now();
      const { fetchedAt, value: { resetsAt } } = sample;
      if (!Number.isSafeInteger(fetchedAt) || fetchedAt <= 0 || fetchedAt > now || now - fetchedAt >= OBSERVATION_TTL_MS) return null;
      return resetsAt === null || (Number.isSafeInteger(resetsAt) && resetsAt > now) ? sample : null;
    };
    if (mode !== 'refresh') {
      const sample = current();
      if (sample || mode === 'cached') return sample;
    }
    await kiro.balance(id);
    // 查询期间账号代次或代理轮次可能已变。只认服务再次确认的当前记录及其原时间。
    return current();
  }

  function removeId(body: Json) {
    if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
    if (body.force !== undefined && body.force !== false) throw new HttpError(400, '不支持强制移除账号');
    return body.id;
  }

  // 生效默认值包括未显式指定时的回落。只查投影索引，不能用登录探测或账号列表推算。
  function accountUsageView(key: AccountKey) {
    const service = deps.accountSnapshots;
    if (!service?.accountUsage) throw new HttpError(503, '账号快照暂不可用');
    return service.accountUsage(key);
  }

  // 仅「继续登录」使用。登录链接、设备码、交互提示均不进入账号快照或变更帧。
  function currentAccountLogin(family: AccountFamily): AccountLogin | null {
    const source = family === 'claude' ? deps.accounts : deps[`${family}Accounts`];
    if (!source) throw new HttpError(404, '账号不存在');
    if (!('currentLogin' in source)) throw new HttpError(404, '未找到');
    try {
      const login = source.currentLogin();
      if (!login || (login.status !== 'starting' && login.status !== 'waiting')) return null;
      const { loginId, status, url, accountId } = login;
      const result: AccountLogin = { loginId, status, url, accountId, error: null };
      if (family === 'codex' || family === 'dsh') result.method = login.method;
      if (family === 'codex' || family === 'pi') result.userCode = login.userCode;
      if (family === 'pi') {
        const { prompt } = login;
        result.provider = login.provider;
        result.progress = login.progress;
        result.prompt = prompt && {
          id: prompt.id, kind: prompt.kind, message: prompt.message, placeholder: prompt.placeholder,
          options: prompt.options && prompt.options.map(({ id, label, description }) => ({ id, label, description })),
        };
      }
      return result;
    } catch {
      throw new HttpError(503, '暂时无法读取登录进度');
    }
  }

  function apiAccountInput(body: Json) {
    const { id, baseUrl, apiKey, authType } = body;
    if (id != null && (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id) || id === 'default')) {
      throw new HttpError(400, 'id 不合法');
    }
    // 编辑省略时由管理器复用完整原地址。显式空字符串仍表示官方地址。
    if (typeof baseUrl !== 'string' && !(id != null && baseUrl === undefined)) {
      throw new HttpError(400, '请提供 Base URL');
    }
    return { id, apiKey, authType, ...(baseUrl !== undefined ? { baseUrl } : {}) };
  }

  async function accountRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const accounts = deps.accounts;
    if (!accounts) throw new HttpError(404, '未找到');
    let m: RegExpExecArray | null;
    if (method === 'GET' && p === '/api/accounts') {
      return sendJson(res, 200, claudeListOutput(accounts.listAsync ? await accounts.listAsync() : accounts.list()));
    }
    if (method === 'GET' && p === '/api/accounts/quota') {
      // 各账号额度：订阅 = 订阅额度；Kiro = 「本月」；CodeBuddy 主代理账号 = 积分 + 观测额度；普通 API / 未登录 = null；已过重置时间的窗口不返回
      const refresh = q.get('refresh') === '1';
      const now = Date.now();
      const list = accounts.listAsync ? await accounts.listAsync() : accounts.list();
      let cbById: Map<string, CodeBuddyAccountEntry> | null = null;
      const cbEntry = (id: string): CodeBuddyAccountEntry | null => {
        if (!cbById) {
          cbById = new Map();
          try {
            for (const e of deps.codebuddyAccounts?.list({ refresh }).list ?? []) cbById.set(e.id, e);
          } catch { /* 读不到就没有 CodeBuddy 额度 */ }
        }
        return cbById.get(id) ?? null;
      };
      const entries = await Promise.all(
        list.list.map(async (a): Promise<[string, UsageInfo | null]> => {
          if (!a.loggedIn) return [a.id, null];
          try {
            if (a.kiro) {
              const kiro = deps.kiro;
              // 虚拟机里登录的账号不查余额
              if (!kiro || a.kiro.vm) return [a.id, null];
              const sample = await readKiroBalance(kiro, a.id, refresh ? 'refresh' : 'prefer-cache');
              return [a.id, sample ? dropExpiredWindows(kiroUsage(sample.value, sample.fetchedAt), Date.now()) : null];
            }
            if (a.codebuddy) {
              const e = cbEntry(a.codebuddy.accountId);
              return [a.id, dropExpiredWindows(codebuddyUsage(e, now), now)];
            }
            if (a.api || accounts.isApi(a.id)) return [a.id, null];
            return [a.id, dropExpiredWindows(await deps.usage.get(refresh, null, a.id), now)];
          } catch {
            return [a.id, null];
          }
        }),
      );
      return sendJson(res, 200, Object.fromEntries(entries));
    }
    // 通用的模型映射编辑：账号有「模型来源」（Kiro、CodeBuddy 主会话账号……）就能用
    if (method === 'GET' && p === '/api/accounts/model-map') {
      const id = q.get('account');
      if (!id) throw new HttpError(400, '缺少 account');
      return sendJson(res, 200, await accounts.modelMapOptions(id));
    }
    if (method === 'POST' && p === '/api/accounts/api/models') {
      const body = await readJson(req);
      const r = await accounts.modelList({ ...apiAccountInput(body), place: body.place });
      return sendJson(res, 200, r);
    }
    const reply = accountReply(res, method, q);
    if (method === 'POST' && p === '/api/accounts/model-map') {
      const body = await readJson(req);
      if (typeof body.account !== 'string') throw new HttpError(400, '缺少 account');
      if (body.models === undefined) throw new HttpError(400, '缺少 models');
      await accounts.saveModelMap(body.account, body.models);
      return reply({ ok: true });
    }
    // 同类型（相同 tag）API 账号的共享模型映射；POST models = null 清除
    if (method === 'GET' && p === '/api/accounts/group-model-map') {
      return sendJson(res, 200, await accounts.apiGroupModelMap(q.get('tag')));
    }
    if (method === 'POST' && p === '/api/accounts/group-model-map') {
      const body = await readJson(req);
      if (body.models === undefined) throw new HttpError(400, '缺少 models');
      await accounts.saveApiGroupModelMap(body.tag, body.models);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/accounts/login') {
      const body = await readJson(req);
      if (proxyPending()) await waitProxyReady();
      return reply(loginView(req, accounts.startLogin({ place: body.place, label: body.label, accountId: body.accountId })));
    }
    if (method === 'GET' && (m = /^\/api\/accounts\/login\/([a-z0-9]{1,32})$/.exec(p))) return sendJson(res, 200, loginView(req, accounts.getLogin(m[1]!)));
    if (method === 'GET' && deps.vmBrowser && (m = /^\/api\/accounts\/login\/([a-z0-9]{1,32})\/open$/.exec(p))) {
      const { name } = await deps.vmBrowser.openLogin(m[1]!);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(loginOpenedPage(name));
      return;
    }
    if (method === 'POST' && (m = /^\/api\/accounts\/login\/([a-z0-9]{1,32})\/code$/.exec(p))) {
      const body = await readJson(req);
      accounts.submitCode(m[1]!, body.code);
      return reply({ ok: true });
    }
    if (method === 'POST' && (m = /^\/api\/accounts\/login\/([a-z0-9]{1,32})\/cancel$/.exec(p))) {
      accounts.cancelLogin(m[1]!);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/accounts/remove') {
      const body = await readJson(req);
      await accounts.remove(removeId(body));
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/accounts/dedupe') {
      return reply(await accounts.dedupe());
    }
    // 旧客户端只传 id，按已登记账号类型选组；显式选组走 /api/delegate-default-account。
    if (method === 'POST' && p === '/api/accounts/subagent') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      if (Object.hasOwn(body, 'group') || q.has('group')) throw new HttpError(400, '此接口不接受 group');
      return reply(accounts.setSubagentClaude(body.id, 'legacy-http'), claudeListOutput);
    }
    if (method === 'POST' && p === '/api/accounts/label') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      accounts.setLabel(body.id, body.label);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/accounts/api') {
      const body = await readJson(req);
      const id = await accounts.saveApi({
        place: body.place,
        ...apiAccountInput(body), label: body.label, models: body.models, tag: body.tag,
      });
      return reply({ ok: true, id });
    }
    if (method === 'POST' && p === '/api/accounts/api-tag') {
      const body = await readJson(req);
      if (typeof body.account !== 'string') throw new HttpError(400, '缺少 account');
      accounts.setApiTag(body.account, body.tag);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/accounts/test') {
      const body = await readJson(req);
      const id = typeof body.id === 'string' ? body.id : typeof body.account === 'string' ? body.account : null;
      if (!id) throw new HttpError(400, '缺少 id');
      return reply(testOutput(await accounts.testAccount(id)));
    }
    if (method === 'POST' && p === '/api/accounts/reset-probe') {
      const body = await readJson(req);
      const id = typeof body.id === 'string' ? body.id : typeof body.account === 'string' ? body.account : null;
      if (!id) throw new HttpError(400, '缺少 id');
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
      return reply(accounts.setResetProbe(id, body.enabled), claudeListOutput);
    }
    if (method === 'POST' && p === '/api/accounts/reset-probe/run') {
      const body = await readJson(req);
      const id = typeof body.id === 'string' ? body.id : typeof body.account === 'string' ? body.account : null;
      if (!id) throw new HttpError(400, '缺少 id');
      return reply(probeOutput(accounts.runResetProbe(id)));
    }
    throw new HttpError(404, '未找到');
  }

  async function agyAccountRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const agy = deps.agyAccounts;
    if (!agy) throw new HttpError(404, '未找到');
    let m: RegExpExecArray | null;
    if (method === 'GET' && p === '/api/agy-accounts') {
      const refresh = new URL(req.url ?? '/', 'http://x').searchParams.get('refresh') === '1';
      return sendJson(res, 200, agyListOutput(agy.list({ refresh })));
    }
    const reply = accountReply(res, method, q);
    if (method === 'POST' && p === '/api/agy-accounts/switch') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      await agy.switchTo(body.id);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/agy-accounts/login') {
      const body = await readJson(req);
      if (proxyPending()) await waitProxyReady();
      return reply(loginView(req, agy.startLogin({ place: body.place, label: body.label, accountId: body.accountId })));
    }
    if (method === 'GET' && (m = /^\/api\/agy-accounts\/login\/([a-z0-9]{1,32})$/.exec(p))) return sendJson(res, 200, loginView(req, agy.getLogin(m[1]!)));
    if (method === 'POST' && (m = /^\/api\/agy-accounts\/login\/([a-z0-9]{1,32})\/code$/.exec(p))) {
      const body = await readJson(req);
      agy.submitCode(m[1]!, body.code);
      return reply({ ok: true });
    }
    if (method === 'POST' && (m = /^\/api\/agy-accounts\/login\/([a-z0-9]{1,32})\/cancel$/.exec(p))) {
      agy.cancelLogin(m[1]!);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/agy-accounts/remove') {
      const body = await readJson(req);
      await agy.remove(removeId(body));
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/agy-accounts/dedupe') {
      return reply(await agy.dedupe());
    }
    if (method === 'POST' && p === '/api/agy-accounts/label') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      agy.setLabel(body.id, body.label);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/agy-accounts/test') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      return reply(agyTestOutput(await agy.testAccount(body.id)));
    }
    if (method === 'POST' && p === '/api/agy-accounts/reset-probe') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
      return reply(agy.setResetProbe(body.id, body.enabled), agyListOutput);
    }
    if (method === 'POST' && p === '/api/agy-accounts/reset-probe/run') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      return reply(probeOutput(agy.runResetProbe(body.id)));
    }
    throw new HttpError(404, '未找到');
  }

  async function codebuddyAccountRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const cb = deps.codebuddyAccounts;
    if (!cb) throw new HttpError(404, '未找到');
    let m: RegExpExecArray | null;
    if (method === 'GET' && p === '/api/codebuddy-accounts') {
      const refresh = new URL(req.url ?? '/', 'http://x').searchParams.get('refresh') === '1';
      return sendJson(res, 200, cb.list({ refresh }));
    }
    const reply = accountReply(res, method, q);
    if (method === 'POST' && p === '/api/codebuddy-accounts/switch') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      await cb.switchTo(body.id);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/codebuddy-accounts/login') {
      const body = await readJson(req);
      return reply(await cb.startLogin({ method: body.method, label: body.label, accountId: body.accountId }));
    }
    if (method === 'GET' && (m = /^\/api\/codebuddy-accounts\/login\/([a-z0-9]{1,32})$/.exec(p))) return sendJson(res, 200, cb.getLogin(m[1]!));
    if (method === 'POST' && (m = /^\/api\/codebuddy-accounts\/login\/([a-z0-9]{1,32})\/cancel$/.exec(p))) {
      cb.cancelLogin(m[1]!);
      return reply({ ok: true });
    }
    // 用这个 CodeBuddy 账号生成主代理账号（走本机 /codebuddy 网关），返回主代理账号 id
    if (method === 'POST' && (m = /^\/api\/codebuddy-accounts\/([a-z0-9]{1,32})\/main$/.exec(p))) {
      const accounts = deps.accounts;
      if (!accounts || !deps.codebuddyGateway?.()) throw new HttpError(404, '未找到');
      const id = m[1]!;
      if (!cb.listRaw().some((a) => a.id === id)) throw new HttpError(404, 'CodeBuddy 账号不存在');
      if (cb.loggedIn(id) === false) throw new HttpError(400, '这个 CodeBuddy 账号还没登录');
      const accountId = await accounts.addCodeBuddyMain(id, '', newGatewayKey(), DEFAULT_CODEBUDDY_MODEL_MAP);
      return reply({ id: accountId });
    }
    if (method === 'POST' && p === '/api/codebuddy-accounts/remove') {
      const body = await readJson(req);
      await cb.remove(removeId(body));
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/codebuddy-accounts/dedupe') {
      return reply(await cb.dedupe());
    }
    if (method === 'POST' && p === '/api/codebuddy-accounts/label') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      cb.setLabel(body.id, body.label);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/codebuddy-accounts/test') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      return reply(await cb.testAccount(body.id));
    }
    throw new HttpError(404, '未找到');
  }

  async function checkinRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const svc = deps.checkin;
    if (!svc) throw new HttpError(404, '未找到');
    if (method === 'GET' && p === '/api/checkin') {
      const refresh = q.get('refresh') === '1';
      return sendJson(res, 200, await svc.overview({ refresh }));
    }
    if (method === 'POST' && p === '/api/checkin/claim') {
      const body = await readJson(req);
      if (typeof body.id !== 'string' || !body.id.trim()) throw new HttpError(400, '缺少 id');
      return sendJson(res, 200, await svc.claim(body.id));
    }
    if (method === 'POST' && p === '/api/checkin/auto') {
      const body = await readJson(req);
      if (typeof body.id !== 'string' || !body.id.trim()) throw new HttpError(400, '缺少 id');
      if (typeof body.auto !== 'boolean') throw new HttpError(400, 'auto 必须是布尔值');
      svc.setAuto(body.id, body.auto);
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(404, '未找到');
  }

  async function mailRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const svc = deps.mail;
    let m: RegExpExecArray | null;
    if (p === '/api/mail/routing' || p.startsWith('/api/mail/routing/')) {
      const routing = deps.mailRouting;
      if (!routing) throw new HttpError(404, '未找到');
      assertVaultUnlocked(req, deps.vault);
      if (method === 'GET' && p === '/api/mail/routing') {
        return sendJson(res, 200, await routing.overview());
      }
      if (method === 'PUT' && p === '/api/mail/routing/token') {
        const body = await readJson(req);
        if (typeof body.apiToken !== 'string' || !body.apiToken.trim()) throw new HttpError(400, '缺少 Cloudflare API Token');
        await routing.saveToken(body.apiToken.trim());
        return sendJson(res, 200, await routing.overview());
      }
      if (method === 'DELETE' && p === '/api/mail/routing/token') {
        await routing.clearToken();
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'PUT' && (m = /^\/api\/mail\/routing\/domains\/([^/]+)\/default$/.exec(p))) {
        const zoneId = decodeURIComponent(m[1]!);
        const body = await readJson(req);
        if (typeof body.email !== 'string' || !body.email.trim()) throw new HttpError(400, '缺少转发邮箱');
        await routing.setDomainDefault(zoneId, body.email.trim());
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && (m = /^\/api\/mail\/routing\/domains\/([^/]+)\/aliases$/.exec(p))) {
        const zoneId = decodeURIComponent(m[1]!);
        const body = await readJson(req);
        return sendJson(res, 200, await routing.createAlias(zoneId, body as never));
      }
      if (method === 'PATCH' && (m = /^\/api\/mail\/routing\/domains\/([^/]+)\/aliases\/([^/]+)$/.exec(p))) {
        const zoneId = decodeURIComponent(m[1]!);
        const ruleId = decodeURIComponent(m[2]!);
        const body = await readJson(req);
        return sendJson(res, 200, await routing.updateAlias(zoneId, ruleId, body as never));
      }
      if (method === 'DELETE' && (m = /^\/api\/mail\/routing\/domains\/([^/]+)\/aliases\/([^/]+)$/.exec(p))) {
        const zoneId = decodeURIComponent(m[1]!);
        const ruleId = decodeURIComponent(m[2]!);
        await routing.deleteAlias(zoneId, ruleId);
        return sendJson(res, 200, { ok: true });
      }
      throw new HttpError(404, '未找到');
    }
    if (!svc) throw new HttpError(404, '未找到');
    const sessionAgentRead = p.startsWith('/api/mail/agent/') && (req as AuthedRequest).authKind !== 'agent';
    if ((method === 'GET' && (sessionAgentRead || /^\/api\/mail\/(accounts|messages|archived|notices|digests)(?:\/|$)/.test(p))) ||
        (method === 'POST' && p === '/api/mail/digests/run') ||
        (method === 'PUT' && /^\/api\/mail\/accounts\/[^/]+$/.test(p))) {
      assertVaultUnlocked(req, deps.vault);
    }
    const VALID_MAIL_CATS = new Set(['all', 'important', 'code', 'bill', 'subscription', 'filtered']);
    const parseListQuery = () => {
      const rawCat = q.get('category') || undefined;
      const category = rawCat && VALID_MAIL_CATS.has(rawCat) ? (rawCat as import('@cosyee/shared').MailCategoryFilter) : undefined;
      return {
        account: q.get('account') || undefined,
        category,
        q: q.get('q') || undefined,
        offset: q.has('offset') ? Number(q.get('offset')) : undefined,
        limit: q.has('limit') ? Number(q.get('limit')) : undefined,
        before: q.has('before') ? Number(q.get('before')) : undefined,
        refresh: q.get('refresh') === '1',
        more: q.get('more') === '1',
      };
    };

    if (method === 'GET' && p === '/api/mail/presets') {
      return sendJson(res, 200, svc.listPresets());
    }
    if (method === 'GET' && p === '/api/mail/accounts') {
      return sendJson(res, 200, svc.listAccounts());
    }
    if (method === 'POST' && p === '/api/mail/accounts/test') {
      const body = await readJson(req);
      return sendJson(res, 200, await svc.testAccount(body as never));
    }
    if (method === 'POST' && p === '/api/mail/accounts') {
      const body = await readJson(req);
      return sendJson(res, 200, await svc.createAccount(body as never));
    }
    if (method === 'POST' && (m = /^\/api\/mail\/accounts\/([^/]+)\/reveal$/.exec(p))) {
      assertVaultSessionOnly(req as AuthedRequest, deps.vault);
      const id = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      const field = body.field;
      if (field !== 'webPassword' && field !== 'recoveryCodes') {
        throw new HttpError(400, 'field 仅支持 webPassword 或 recoveryCodes');
      }
      const value = await svc.revealAccountField(id, field);
      if (value === null) throw new HttpError(404, '未保存该凭据');
      return sendJson(res, 200, { value });
    }
    if (method === 'POST' && (m = /^\/api\/mail\/accounts\/([^/]+)\/fill$/.exec(p))) {
      assertVaultSessionOnly(req as AuthedRequest, deps.vault);
      const id = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      const field = body.field;
      if (field !== 'webPassword' && field !== 'otp') {
        throw new HttpError(400, 'field 仅支持 webPassword 或 otp');
      }
      const profile = typeof body.profile === 'string' && body.profile.trim() ? body.profile.trim() : undefined;
      if (!deps.browser) throw new HttpError(409, '先打开内置浏览器并点中输入框');
      let text: string;
      if (field === 'webPassword') {
        const value = await svc.revealAccountField(id, 'webPassword');
        if (value === null) throw new HttpError(404, '未保存网页密码');
        text = value;
      } else {
        const acc = svc.getAccount(id);
        if (!acc) throw new HttpError(404, '未找到该邮箱账号');
        if (!acc.otpItemId) throw new HttpError(404, '该邮箱未关联 2FA 条目');
        if (!deps.twoFa) throw new HttpError(404, '2FA 服务未启用');
        text = deps.twoFa.getCode(acc.otpItemId).code;
      }
      const { host } = await deps.browser.insertTextAtFocus(text, profile);
      return sendJson(res, 200, { ok: true, host });
    }
    if ((m = /^\/api\/mail\/accounts\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (method === 'PUT') {
        const body = await readJson(req);
        return sendJson(res, 200, await svc.updateAccount(id, body as never));
      }
      if (method === 'DELETE') {
        await svc.deleteAccount(id);
        return sendJson(res, 200, { ok: true });
      }
    }
    if (method === 'POST' && p === '/api/mail/oauth/start') {
      const body = await readJson(req);
      return sendJson(res, 200, await svc.startMsOAuth(body as never));
    }
    if (method === 'GET' && (m = /^\/api\/mail\/oauth\/([^/]+)$/.exec(p))) {
      const jobId = decodeURIComponent(m[1]!);
      return sendJson(res, 200, svc.getMsOAuthJob(jobId));
    }
    if (method === 'GET' && (m = /^\/api\/mail\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const idxRaw = m[2]!;
      if (!/^\d+$/.test(idxRaw)) throw new HttpError(400, '附件序号无效');
      const att = await svc.getAttachment(id, Number(idxRaw));
      const forceDownload = q.get('download') === '1';
      res.writeHead(200, {
        'Content-Type': att.contentType || 'application/octet-stream',
        'Content-Length': String(att.content.length),
        'Content-Disposition': mailAttachmentDisposition(att.filename, att.contentType, { forceDownload }),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      });
      res.end(att.content);
      return;
    }
    if (method === 'GET' && p === '/api/mail/notices') {
      return sendJson(res, 200, svc.listNotices());
    }
    if (method === 'POST' && p === '/api/mail/notices/read') {
      const body = await readJson(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown): x is string => typeof x === 'string') : undefined;
      svc.markNoticesRead(ids);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/mail/sync') {
      const body = await readJson(req);
      const rawAccount = typeof body.account === 'string' ? body.account : (typeof body.accountId === 'string' ? body.accountId : '');
      const accountId = rawAccount.trim() || undefined;
      if (body.wait === true) {
        const results = await svc.syncWithResults(accountId);
        return sendJson(res, 200, { ok: true, results });
      }
      void svc.syncNow(accountId).catch(() => {});
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET' && p === '/api/mail/settings') {
      return sendJson(res, 200, svc.getSettings());
    }
    if (method === 'POST' && p === '/api/mail/settings') {
      const body = await readJson(req);
      return sendJson(res, 200, svc.updateSettings(body as never));
    }
    if (method === 'GET' && p === '/api/mail/messages') {
      return sendJson(res, 200, await svc.listMessages(parseListQuery()));
    }
    if (method === 'POST' && p === '/api/mail/messages/batch') {
      const body = await readJson(req);
      return sendJson(res, 200, await svc.batchMessages(body as never));
    }
    if (method === 'GET' && p === '/api/mail/archived') {
      return sendJson(
        res,
        200,
        svc.listArchived({
          account: q.get('account') || undefined,
          limit: q.has('limit') ? Number(q.get('limit')) : undefined,
          offset: q.has('offset') ? Number(q.get('offset')) : undefined,
        }),
      );
    }
    if (method === 'GET' && p === '/api/mail/digests') {
      const limit = q.has('limit') ? Number(q.get('limit')) : undefined;
      const offset = q.has('offset') ? Number(q.get('offset')) : undefined;
      return sendJson(res, 200, svc.listDigests(limit, offset));
    }
    if (method === 'POST' && p === '/api/mail/digests/run') {
      const body = await readJson(req);
      const kind = body.kind === 'weekly' ? 'weekly' : 'daily';
      return sendJson(res, 200, await svc.runDigestNow(kind));
    }
    if (method === 'GET' && (m = /^\/api\/mail\/digests\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      return sendJson(res, 200, svc.getDigest(id));
    }
    if (method === 'POST' && (m = /^\/api\/mail\/messages\/([^/]+)\/retriage$/.exec(p))) {
      svc.retriage(decodeURIComponent(m[1]!));
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && (m = /^\/api\/mail\/messages\/([^/]+)\/seen$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      if (typeof body.seen !== 'boolean') throw new HttpError(400, 'seen 必须是布尔值');
      await svc.setSeen(id, body.seen);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET' && (m = /^\/api\/mail\/messages\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      return sendJson(res, 200, await svc.readMessage(id));
    }
    if (method === 'GET' && p === '/api/mail/agent/accounts') {
      return sendJson(res, 200, svc.listAccounts());
    }
    if (method === 'GET' && p === '/api/mail/agent/list') {
      return sendJson(res, 200, await svc.listMessages(parseListQuery()));
    }
    if (method === 'GET' && p === '/api/mail/agent/read') {
      const id = q.get('id')?.trim() || '';
      if (!id) throw new HttpError(400, '缺少 id');
      return sendJson(res, 200, await svc.readMessage(id));
    }
    throw new HttpError(404, '未找到');
  }

  /** 工具箱「测试地址」：调内置 toolkit 的 address.py（失败时 error 已可直接展示，hint 作为补充） */
  async function addressRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const svc = deps.address;
    if (!svc) throw new HttpError(404, '未找到');
    try {
      if (method === 'GET' && p === '/api/address/countries') {
        return sendJson(res, 200, await svc.countries());
      }
      if (method === 'GET' && p === '/api/address/places') {
        const str = (v: string | null, max: number): string | undefined =>
          v && v.trim() ? v.trim().slice(0, max) : undefined;
        return sendJson(
          res,
          200,
          await svc.places({
            iso2: str(q.get('iso2'), 80),
            region: str(q.get('region'), 80),
          }),
        );
      }
      if (method === 'POST' && p === '/api/address/generate') {
        const body = await readJson(req);
        const input = body as {
          country?: unknown; region?: unknown; city?: unknown; count?: unknown;
          phone?: unknown; email?: unknown; gender?: unknown; name?: unknown;
        };
        if (typeof input.country !== 'string' || !input.country.trim()) throw new HttpError(400, 'country 必须是非空字符串');
        const str = (v: unknown, max: number): string | undefined =>
          typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
        const gender = input.gender === 'male' || input.gender === 'female' ? input.gender : undefined;
        const items = await svc.generate({
          country: input.country.trim().slice(0, 80),
          region: str(input.region, 80),
          city: str(input.city, 80),
          count: typeof input.count === 'number' ? input.count : undefined,
          phone: input.phone === false ? false : undefined,
          email: input.email === false ? false : undefined,
          gender,
          name: str(input.name, 60),
        });
        return sendJson(res, 200, { ok: true, items });
      }
      throw new HttpError(404, '未找到');
    } catch (e) {
      if (e instanceof AddressError) {
        return sendJson(res, e.status, { error: e.message, ...(e.hint ? { hint: e.hint } : {}) });
      }
      throw e;
    }
  }

  async function dshAccountRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const cb = deps.dshAccounts;
    if (!cb) throw new HttpError(404, '未找到');
    let m: RegExpExecArray | null;
    if (method === 'GET' && p === '/api/dsh-accounts') {
      const refresh = new URL(req.url ?? '/', 'http://x').searchParams.get('refresh') === '1';
      return sendJson(res, 200, cb.list({ refresh }));
    }
    const reply = accountReply(res, method, q);
    if (method === 'POST' && p === '/api/dsh-accounts/switch') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      await cb.switchTo(body.id);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/dsh-accounts/login') {
      const body = await readJson(req);
      return reply(await cb.startLogin({ method: body.method, label: body.label, accountId: body.accountId, apiKey: body.apiKey, baseUrl: body.baseUrl }));
    }
    if (method === 'GET' && (m = /^\/api\/dsh-accounts\/login\/([a-z0-9]{1,32})$/.exec(p))) return sendJson(res, 200, cb.getLogin(m[1]!));
    if (method === 'POST' && (m = /^\/api\/dsh-accounts\/login\/([a-z0-9]{1,32})\/cancel$/.exec(p))) {
      cb.cancelLogin(m[1]!);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/dsh-accounts/remove') {
      const body = await readJson(req);
      await cb.remove(removeId(body));
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/dsh-accounts/dedupe') {
      return reply(await cb.dedupe());
    }
    if (method === 'POST' && p === '/api/dsh-accounts/label') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      cb.setLabel(body.id, body.label);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/dsh-accounts/test') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      return reply(await cb.testAccount(body.id));
    }
    throw new HttpError(404, '未找到');
  }

  async function codexAccountRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const codex = deps.codexAccounts;
    if (!codex) throw new HttpError(404, '未找到');
    let m: RegExpExecArray | null;
    if (method === 'GET' && p === '/api/codex-accounts') {
      return sendJson(res, 200, codexListOutput(codex.list({ refresh: q.get('refresh') === '1' })));
    }
    const reply = accountReply(res, method, q);
    if (method === 'POST' && p === '/api/codex-accounts/switch') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      await codex.switchTo(body.id);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/codex-accounts/login') {
      const body = await readJson(req);
      if (proxyPending()) await waitProxyReady();
      return reply(codex.startLogin({ method: body.method, label: body.label, accountId: body.accountId, apiKey: body.apiKey }));
    }
    if (method === 'GET' && (m = /^\/api\/codex-accounts\/login\/([a-z0-9]{1,32})$/.exec(p))) {
      return sendJson(res, 200, codex.getLogin(m[1]!));
    }
    if (method === 'POST' && (m = /^\/api\/codex-accounts\/login\/([a-z0-9]{1,32})\/cancel$/.exec(p))) {
      codex.cancelLogin(m[1]!);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/codex-accounts/remove') {
      const body = await readJson(req);
      await codex.remove(removeId(body));
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/codex-accounts/dedupe') {
      return reply(await codex.dedupe());
    }
    if (method === 'POST' && p === '/api/codex-accounts/label') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      codex.setLabel(body.id, body.label);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/codex-accounts/test') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      return reply(testOutput(await codex.testAccount(body.id)));
    }
    if (method === 'POST' && p === '/api/codex-accounts/reset-probe') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
      return reply(codex.setResetProbe(body.id, body.enabled), codexListOutput);
    }
    if (method === 'POST' && p === '/api/codex-accounts/reset-probe/run') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      return reply(probeOutput(codex.runResetProbe(body.id)));
    }
    throw new HttpError(404, '未找到');
  }

  // 强刷自动范围也会写入账号目录，与显式保存使用同一个门禁。
  function requirePiModelSession(req: IncomingMessage): void {
    if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
      throw new HttpError(403, '仅允许界面会话管理 Pi 模型');
    }
  }

  async function piAccountRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const pi = deps.piAccounts;
    if (!pi) throw new HttpError(404, '未找到');
    let m: RegExpExecArray | null;
    if (method === 'GET' && p === '/api/pi-accounts') {
      return sendJson(res, 200, pi.list());
    }
    const reply = accountReply(res, method, q);
    if (method === 'POST' && p === '/api/pi-accounts/switch') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      await pi.switchTo(body.id);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/pi-accounts/models') {
      requirePiModelSession(req);
      const { id, action, range, models } = await readJson(req);
      if (typeof id !== 'string' || !id) throw new HttpError(400, '缺少 id');
      if (action !== 'read' && action !== 'preview' && action !== 'save') throw new HttpError(400, '模型操作不合法');
      if (action === 'save') {
        if (range !== 'auto' && range !== 'specified') throw new HttpError(400, '请选择模型范围');
        if (range === 'specified' && (!Array.isArray(models) || !models.length || models.some(m => typeof m !== 'string' || !m.trim()))) {
          throw new HttpError(400, '请指定有效的模型 ID');
        }
      }
      if (action !== 'read' && proxyPending()) await waitProxyReady();
      const result = await pi.manageModels(id, action === 'save'
        ? { action, range, ...(range === 'specified' ? { models } : {}) }
        : { action });
      return sendJson(res, 200, result);
    }
    if (method === 'POST' && p === '/api/pi-accounts/login') {
      const body = await readJson(req);
      if (proxyPending()) await waitProxyReady();
      return reply(pi.startLogin({
        method: body.method,
        provider: body.provider,
        label: body.label,
        accountId: body.accountId,
        apiKey: body.apiKey,
        baseUrl: body.baseUrl,
        models: body.models,
      }));
    }
    if (method === 'GET' && (m = /^\/api\/pi-accounts\/login\/([a-z0-9]{1,32})$/.exec(p))) {
      return sendJson(res, 200, pi.getLogin(m[1]!));
    }
    if (method === 'POST' && (m = /^\/api\/pi-accounts\/login\/([a-z0-9]{1,32})\/answer$/.exec(p))) {
      const body = await readJson(req);
      pi.answer(m[1]!, body.promptId, body.value);
      return reply({ ok: true });
    }
    if (method === 'POST' && (m = /^\/api\/pi-accounts\/login\/([a-z0-9]{1,32})\/cancel$/.exec(p))) {
      pi.cancelLogin(m[1]!);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/pi-accounts/remove') {
      const body = await readJson(req);
      await pi.remove(removeId(body));
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/pi-accounts/dedupe') {
      return reply(await pi.dedupe());
    }
    if (method === 'POST' && p === '/api/pi-accounts/label') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      pi.setLabel(body.id, body.label);
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/pi-accounts/test') {
      const body = await readJson(req);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      return reply(await pi.testAccount(body.id));
    }
    throw new HttpError(404, '未找到');
  }

  /** 其它 tailnet 设备访问本机用的地址：优先 tailscale serve 的 HTTPS，其次 MagicDNS 全名，最后 Tailscale IPv4 */
  function tailnetOrigin(): string | null {
    const https = deps.httpsUrl?.();
    if (https) return https.replace(/\/+$/, '');
    const port = deps.port();
    const dns = deps.tailnetDns?.();
    if (dns) return `http://${dns}:${port}`;
    const ip = tailscaleAddrs().find((a) => !a.includes(':'));
    return ip ? `http://${ip}:${port}` : null;
  }

  async function kiroTailnet(kiro: KiroService, rotate: boolean): Promise<KiroTailnetAccess> {
    const enabled = kiro.tailnetKey.enabled();
    if (!enabled) return { enabled, available: false, reason: '内网访问已关闭，只有本机能用' };
    if ((deps.host ?? '127.0.0.1') !== TAILSCALE_MODE) {
      return { enabled, available: false, reason: '本机服务没有以 Tailscale 模式运行，其它设备连不进来' };
    }
    const origin = tailnetOrigin();
    if (!origin) return { enabled, available: false, reason: '还没检测到 Tailscale（没启动或没登录）' };
    const apiKey = rotate ? await kiro.tailnetKey.rotate() : await kiro.tailnetKey.get();
    const base = origin + KIRO_TAILNET_PREFIX;
    return { enabled, available: true, apiKey, anthropicBaseUrl: base, openaiBaseUrl: base + '/v1' };
  }

  /** CodeBuddy 网关的复制信息：本机地址恒有；内网地址要 Tailscale 模式 + 开关打开 + 检测到 tailnet */
  function codebuddyGatewayInfo(keys: GatewayKeyStore, rotate: boolean) {
    const apiKey = rotate ? keys.rotate() : keys.get();
    const enabled = keys.enabled();
    const localBaseUrl = `http://127.0.0.1:${deps.port()}${CODEBUDDY_GATEWAY_PREFIX}`;
    let tailnet: { available: boolean; reason?: string; anthropicBaseUrl?: string };
    if (!enabled) tailnet = { available: false, reason: '内网访问已关闭，只有本机能用' };
    else if ((deps.host ?? '127.0.0.1') !== TAILSCALE_MODE) tailnet = { available: false, reason: '本机服务没有以 Tailscale 模式运行，其它设备连不进来' };
    else {
      const origin = tailnetOrigin();
      tailnet = origin
        ? { available: true, anthropicBaseUrl: origin + CODEBUDDY_GATEWAY_PREFIX }
        : { available: false, reason: '还没检测到 Tailscale（没启动或没登录）' };
    }
    return { enabled, localBaseUrl, tailnet, apiKey };
  }

  async function codebuddyGatewayRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const keys = deps.codebuddyKeys;
    if (!keys || !deps.codebuddyGateway?.() || method !== 'POST') throw new HttpError(404, '未找到');
    if (p !== '/api/codebuddy/gateway' && p !== '/api/codebuddy/gateway/rotate' && p !== '/api/codebuddy/gateway/enabled') throw new HttpError(404, '未找到');
    // key 明文只给本机原生客户端：浏览器请求必带 Origin 或 Sec-Fetch-Site / Sec-Fetch-Mode，一律拒绝
    if (!fromLocal(req)) throw new HttpError(403, '只能从本机获取 CodeBuddy 网关信息');
    const h = req.headers;
    if (h.origin || h['sec-fetch-site'] || h['sec-fetch-mode']) throw new HttpError(403, '浏览器网页不能读取 CodeBuddy 网关 key');
    if (p.endsWith('/enabled')) {
      const flag = q.get('enabled');
      if (flag !== '0' && flag !== '1') throw new HttpError(400, 'enabled 只能是 0 或 1');
      keys.setEnabled(flag === '1');
    }
    return sendJson(res, 200, codebuddyGatewayInfo(keys, p.endsWith('/rotate')));
  }

  async function kiroRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const kiro = deps.kiro;
    if (!kiro) throw new HttpError(404, '未找到');
    let m: RegExpExecArray | null;
    if (method === 'GET' && p === '/api/kiro') {
      if (q.has('loginOnly')) {
        if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
          throw new HttpError(403, '仅允许界面会话继续登录');
        }
        if (q.size !== 1 || q.get('loginOnly') !== '1') throw new HttpError(400, 'loginOnly 不合法');
        return sendJson(res, 200, kiroLoginCall(() => {
          if (typeof kiro.loginStatus !== 'function') throw new HttpError(503, '无法读取 Kiro 登录状态');
          const status = kiro.loginStatus(q.get('place') === 'vm' ? 'vm' : 'host');
          // 续接任务不需要安装信息，连内存中的组件任务也不查。
          const job = status.login === null ? deps.components?.peekJobState('kiro') ?? status.job : null;
          const output = kiroLoginStatusOutput(status, job);
          return output.login ? { login: loginView(req, output.login) } : output;
        }, '无法读取 Kiro 登录状态'));
      }
      return sendJson(res, 200, kiroLoginCall(() => kiroStatusOutput(kiro.status())));
    }
    // service/admin 不读请求体（客户端用 Content-Length: 0 的 HTTP/1.0 请求调用）；启停走 /api/components/kiro/*
    if (method === 'POST' && p === '/api/kiro/service/admin') {
      if (!fromLocal(req)) throw new HttpError(403, '只能从本机获取 kiro.rs 管理页面信息');
      // 管理密钥只允许本机原生客户端读取：浏览器请求必带 Origin 或 Sec-Fetch-Site / Sec-Fetch-Mode，一律拒绝
      const h = req.headers;
      if (h.origin || h['sec-fetch-site'] || h['sec-fetch-mode']) {
        throw new HttpError(403, '浏览器网页不能读取 kiro.rs 管理密钥');
      }
      return sendJson(res, 200, await kiro.adminAccess());
    }
    // tailnet 访问用的 Key 与地址：同样只给本机原生客户端（Key 明文）
    // /enabled?enabled=0|1 切换内网访问开关，返回切换后的信息（不读请求体）
    if (method === 'POST' && (p === '/api/kiro/tailnet' || p === '/api/kiro/tailnet/rotate' || p === '/api/kiro/tailnet/enabled')) {
      if (!fromLocal(req)) throw new HttpError(403, '只能从本机获取 kiro.rs 内网访问信息');
      const h = req.headers;
      if (h.origin || h['sec-fetch-site'] || h['sec-fetch-mode']) {
        throw new HttpError(403, '浏览器网页不能读取 kiro.rs 内网访问 Key');
      }
      if (p.endsWith('/enabled')) {
        const flag = q.get('enabled');
        if (flag !== '0' && flag !== '1') throw new HttpError(400, 'enabled 只能是 0 或 1');
        kiro.tailnetKey.setEnabled(flag === '1');
      }
      return sendJson(res, 200, await kiroTailnet(kiro, p.endsWith('/rotate')));
    }
    if (method === 'POST' && p === '/api/kiro/login') {
      const body = await readJson(req);
      const reply = accountReply(res, method, q);
      const { method: loginMethod, label, accountId, startUrl, region, apiKey } = body;
      return reply(kiroLoginCall(() => {
        const login = kiro.startLogin({ place: body.place, method: loginMethod, label, accountId, startUrl, region, apiKey });
        return loginView(req, kiroLoginOutput(login));
      }));
    }
    if (method === 'GET' && (m = /^\/api\/kiro\/login\/([a-z0-9]{1,32})$/.exec(p))) {
      const id = m[1]!;
      return sendJson(res, 200, kiroLoginCall(() => loginView(req, kiroLoginOutput(kiro.getLogin(id)))));
    }
    if (method === 'POST' && (m = /^\/api\/kiro\/login\/([a-z0-9]{1,32})\/callback$/.exec(p))) {
      const id = m[1]!;
      const { url } = await readJson(req);
      const reply = accountReply(res, method, q);
      kiroLoginCall(() => kiro.submitLoginCallback(id, url));
      return reply({ ok: true });
    }
    if (method === 'POST' && (m = /^\/api\/kiro\/login\/([a-z0-9]{1,32})\/cancel$/.exec(p))) {
      const reply = accountReply(res, method, q);
      const id = m[1]!;
      kiroLoginCall(() => kiro.cancelLogin(id));
      return reply({ ok: true });
    }
    if (method === 'GET' && p === '/api/kiro/balance') {
      const id = q.get('account');
      if (!id) throw new HttpError(400, '缺少 account');
      if (deps.accounts?.isVmKiroAccount(id)) return sendJson(res, 200, null);
      const cached = q.get('cached') === '1';
      let sample;
      try {
        sample = await readKiroBalance(kiro, id, cached ? 'cached' : 'refresh');
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof HttpError && publicBalanceErrors.has(err.message)
          ? err.message : 'Kiro 额度查询失败';
        throw new HttpError(status, message);
      }
      if (!sample) {
        if (cached) return sendJson(res, 200, null);
        throw new HttpError(503, 'Kiro 当前额度暂不可用');
      }
      const { subscription, used, limit, resetsAt } = sample.value;
      return sendJson(res, 200, { subscription, used, limit, resetsAt });
    }
    throw new HttpError(404, '未找到');
  }

  function auxiliaryState(): AuxiliaryModelsState {
    const config = deps.store.getAuxiliaryConfig();
    const trState = deps.translate?.state();
    const translateRuntime: AuxiliaryTranslateRuntime = trState
      ? {
          status: trState.status,
          ...(trState.error ? { error: trState.error } : {}),
          ...(trState.modelLabel ? { modelLabel: trState.modelLabel } : {}),
        }
      : { status: 'off' };
    return { config, translate: translateRuntime };
  }

  async function translateRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string): Promise<void> {
    const tr = deps.translate;
    if (!tr) throw new HttpError(404, '未找到');
    try {
      if (method === 'POST' && p === '/api/translate') return await tr.handle(await readJson(req), req, res);
      let m: RegExpExecArray | null;
      if (method === 'DELETE' && (m = /^\/api\/sessions\/([^/]+)\/translations\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(m[1]!);
        const entryId = decodeURIComponent(m[2]!);
        if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
        tr.removeEntry(id, entryId);
        return sendJson(res, 200, { ok: true });
      }
    } catch (e) {
      if (e instanceof TranslateInputError) throw new HttpError(400, e.message);
      throw e;
    }
    throw new HttpError(404, '未找到');
  }

  async function speechRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const speech = deps.speech;
    if (!speech) throw new HttpError(404, '未找到');
    try {
      if (method === 'GET' && p === '/api/speech/status') return sendJson(res, 200, speech.status());
      if (method === 'GET' && p === '/api/speech/settings') return sendJson(res, 200, speech.getSettings());
      if (method === 'POST' && p === '/api/speech/settings') {
        const body = await readJson(req);
        return sendJson(res, 200, speech.updateSettings(body as SpeechSettingsPatch));
      }
      if (method === 'POST' && p === '/api/speech/test') {
        const body = await readJson(req);
        return sendJson(res, 200, await speech.test(body as SpeechTestOptions));
      }
      if (method === 'GET' && p === '/api/speech/usage') {
        return sendJson(res, 200, speech.getUsage());
      }
      if (method === 'POST' && p === '/api/speech/usage/calibrate') {
        const body = await readJson(req);
        const kind = body.kind;
        const remaining = body.remaining;
        if (kind !== 'tts3' && kind !== 'tts2' && kind !== 'asr') {
          throw new HttpError(400, 'kind 只能是 tts3、tts2 或 asr');
        }
        if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0) {
          throw new HttpError(400, 'remaining 必须是非负数字');
        }
        return sendJson(res, 200, speech.calibrateUsage(kind, remaining));
      }
      if (method === 'POST' && p === '/api/speech/prepare') {
        const kind = (await readJson(req)).kind;
        if (kind !== 'tts' && kind !== 'stt') throw new HttpError(400, 'kind 只能是 tts 或 stt');
        return sendJson(res, 200, speech.prepare(kind));
      }
      if (method === 'POST' && p === '/api/tts') {
        const text = (await readJson(req)).text;
        if (typeof text !== 'string') throw new HttpError(400, '缺少 text');
        return sendJson(res, 200, speech.ttsPrepare(text));
      }
      const m = /^\/api\/tts\/([0-9a-f]{16})\/(\d+)$/.exec(p);
      if (method === 'GET' && m) {
        const id = m[1]!;
        const i = Number(m[2]);
        const job = speech.ttsAudio(id, i);
        if (!job) throw new HttpError(404, '朗读内容已过期，请重新点击朗读');
        const audio = await job;
        res.writeHead(200, {
          'content-type': ttsAudioContentType(audio),
          'content-length': audio.length,
          'cache-control': speech.ttsCacheable(id, i) ? 'private, max-age=3600' : 'no-store',
        });
        res.end(audio);
        return;
      }
      if (method === 'POST' && p === '/api/stt') {
        const rate = Number(q.get('rate') ?? 16000);
        if (!Number.isInteger(rate) || rate < 8000 || rate > 48000) throw new HttpError(400, 'rate 不合法');
        const pcm = await readRaw(req, rate * 2 * MAX_STT_SECONDS + 4096, `录音超过 ${MAX_STT_SECONDS / 60} 分钟`);
        return sendJson(res, 200, { text: await speech.transcribe(pcm, rate) });
      }
    } catch (e) {
      if (e instanceof SpeechNotReady) throw new HttpError(409, e.message);
      throw e;
    }
    throw new HttpError(404, '未找到');
  }

  async function designRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    if (method === 'GET' && p === '/api/design') {
      const root = await sessionCwd(q.get('session'), q.get('cwd'));
      return sendJson(res, 200, designOverview(root));
    }
    if (method === 'POST' && p === '/api/design/apply') {
      const body = await readJson(req);
      const root = await sessionCwd(body.session, body.cwd);
      if (typeof body.id !== 'string') throw new HttpError(400, '缺少 id');
      try {
        return sendJson(res, 200, await designApply(root, body.id));
      } catch (e) {
        if (e instanceof DesignApplyError) return sendJson(res, e.status, { error: e.message, errors: e.errors });
        throw e;
      }
    }
    if (method === 'POST' && p === '/api/design/check') {
      const body = await readJson(req);
      const root = await sessionCwd(body.session, body.cwd);
      return sendJson(res, 200, await designCheck(root));
    }
    if (method === 'POST' && p === '/api/design/init') {
      const body = await readJson(req);
      const root = await sessionCwd(body.session, body.cwd);
      return sendJson(res, 200, await designInit(root, body.preset));
    }
    if (method === 'GET' && p === '/api/design/boards') {
      const root = await sessionCwd(q.get('session'), q.get('cwd'));
      return sendJson(res, 200, boardList(root));
    }
    const bm = /^\/api\/design\/boards\/([^/]+)$/.exec(p);
    if (bm) {
      let id: string;
      try {
        id = decodeURIComponent(bm[1]!);
      } catch {
        throw new HttpError(400, '画板 id 不合法');
      }
      if (method === 'GET') {
        const root = await sessionCwd(q.get('session'), q.get('cwd'));
        return sendJson(res, 200, boardGet(root, id));
      }
      if (method === 'PUT') {
        const body = await readJson(req);
        const root = await sessionCwd(body.session, body.cwd);
        return sendJson(res, 200, await boardPut(root, id, { name: body.name, data: body.data }));
      }
      if (method === 'DELETE') {
        const root = await sessionCwd(q.get('session'), q.get('cwd'));
        return sendJson(res, 200, boardDelete(root, id));
      }
    }
    if (method === 'POST' && p === '/api/design/codegen') {
      const body = await readJson(req);
      const root = await sessionCwd(body.session, body.cwd);
      return sendJson(res, 200, await boardCodegen(root, { id: body.id, data: body.data, name: body.name }));
    }
    const m = /^\/api\/design\/([^/]+)$/.exec(p);
    if (m) {
      let id: string;
      try {
        id = decodeURIComponent(m[1]!);
      } catch {
        throw new HttpError(400, '设计 id 不合法');
      }
      if (method === 'PUT') {
        const body = await readJson(req);
        const root = await sessionCwd(body.session, body.cwd);
        return sendJson(res, 200, await designPut(root, id, body.design));
      }
      if (method === 'DELETE') {
        const root = await sessionCwd(q.get('session'), q.get('cwd'));
        return sendJson(res, 200, designDelete(root, id));
      }
    }
    throw new HttpError(404, '未找到');
  }

  // 内置浏览器：画面走 WebSocket /api/browser/stream（server.ts），这里是导航 / 视口 / 抓取
  async function browserRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, browser: BrowserManager): Promise<void> {
    const point = (b: Json): { x: number; y: number } => {
      const x = Number(b.x);
      const y = Number(b.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 10000 || y > 10000) throw new HttpError(400, '坐标不合法');
      return { x, y };
    };
    // 身份名称、创建和移交目标沿用原目录，其余操作必须经虚拟机入口（包括不支持的功能）。
    if (deps.vmBrowser && !(method === 'POST' && (p === '/api/browser/profiles' || /^\/api\/browser\/profiles\/[^/]+\/rename$/.test(p))) &&
        !(method === 'GET' && p === '/api/browser/targets')) {
      if (p === '/api/browser/profile-tabs') assertVaultUnlocked(req, deps.vault);
      const agent = (req as IncomingMessage & { authKind?: string }).authKind === 'agent';
      const body = method === 'POST' && p !== '/api/browser/file' ? await readJson(req, BODY_LIMIT, true) : {};
      return sendJson(res, 200, await deps.vmBrowser.request(method, p, body, agent));
    }
    if (method === 'GET' && p === '/api/browser') return sendJson(res, 200, browser.status());
    if (method === 'GET' && p === '/api/browser/profile-tabs') {
      assertVaultUnlocked(req, deps.vault);
      return sendJson(res, 200, { profiles: browser.allTabs() });
    }
    if (method === 'GET' && p === '/api/browser/history') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      return sendJson(res, 200, { items: browser.history(q.get('q') ?? '', q.get('profile') || undefined) });
    }
    // 身份管理：新建 / 改名 / 删除（连登录状态一起删）/ 停止（关掉它的浏览器，登录状态保留）
    if (method === 'POST' && p === '/api/browser/profiles') return sendJson(res, 200, browser.createProfile((await readJson(req)).name));
    let pm: RegExpExecArray | null;
    if (method === 'POST' && (pm = /^\/api\/browser\/profiles\/([^/]+)\/(rename|delete|stop)$/.exec(p))) {
      const id = decodeURIComponent(pm[1]!);
      if (pm[2] === 'rename') return sendJson(res, 200, browser.renameProfile(id, (await readJson(req)).name));
      if (pm[2] === 'delete') await browser.deleteProfile(id);
      else await browser.stopProfile(id);
      return sendJson(res, 200, { ok: true });
    }
    // 下面的操作都针对一个身份：body.profile，不传用默认身份
    const profileOf = (b: Json) => (b.profile === undefined || b.profile === null ? undefined : String(b.profile));
    const session = (b: Json) => browser.session(profileOf(b));
    if (method === 'POST' && p === '/api/browser/open') {
      const b = await readJson(req);
      if (typeof b.url !== 'string') throw new HttpError(400, '缺少 url');
      return sendJson(res, 200, await session(b).open(b.url));
    }
    // 窗口前后台切换：把真实 Chrome 窗口调到前台或隐藏到透明后台（仅本机可用）
    if (method === 'POST' && p === '/api/browser/display') {
      onlyLocal(req);
      const b = await readJson(req);
      if (b.action !== 'front' && b.action !== 'hide') throw new HttpError(400, 'action 不合法');
      if (b.targetId !== undefined && typeof b.targetId !== 'string') throw new HttpError(400, 'targetId 不合法');
      await session(b).display(b.action, b.targetId);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/browser/takeover') {
      const b = await readJson(req);
      if (typeof b.targetId !== 'string' || !b.targetId.trim()) throw new HttpError(400, '缺少 targetId');
      await session(b).takeOver(b.targetId.trim());
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/browser/handoff') {
      const b = await readJson(req);
      if (typeof b.caller !== 'string' || !b.caller) throw new HttpError(400, '缺少 caller');
      if (b.targetId !== undefined && (typeof b.targetId !== 'string' || !b.targetId.trim())) throw new HttpError(400, 'targetId 不合法');
      if (!Array.isArray(b.steps) || !b.steps.length || !b.steps.every(s => typeof s === 'string' && s.trim())) {
        throw new HttpError(400, '请提供具体步骤');
      }
      await session(b).handoffToUser(b.caller, b.steps, b.targetId);
      return sendJson(res, 200, { ok: true });
    }
    // 操作权切换：user（我来操作，按页签暂停 AI 输入）/ ai（交还给 AI）；targetId 缺省为面板当前查看的页签
    if (method === 'POST' && p === '/api/browser/control') {
      const b = await readJson(req);
      if (b.owner !== 'user' && b.owner !== 'ai') throw new HttpError(400, 'owner 不合法');
      if (b.targetId !== undefined && typeof b.targetId !== 'string') throw new HttpError(400, 'targetId 不合法');
      await session(b).setOwner(b.owner, typeof b.targetId === 'string' ? b.targetId : undefined);
      return sendJson(res, 200, { ok: true });
    }
    // 本机抓取元素开关：调 Chrome 到前台并注入高亮点选层，点中后经推流回传 cosyee_picked
    if (method === 'POST' && p === '/api/browser/pick-mode') {
      onlyLocal(req);
      const b = await readJson(req);
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'on 不合法');
      const pid = profileOf(b);
      await session(b).setPickMode(b.on, browser.profile(pid));
      return sendJson(res, 200, { ok: true });
    }
    // 远程选文件上传：原始正文，上限 200 MB，暂存 <dataDir>/uploads/<id>/<basename>，1 小时后自动清理
    if (method === 'POST' && p === '/api/browser/file') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const profile = q.get('profile') || undefined;
      const id = q.get('id') ?? '';
      const name = q.get('name') ?? '';
      const buf = await readRaw(req, UPLOAD_MAX_BYTES, '文件超过 200 MB 上限');
      browser.session(profile).saveUploadFile(id, name, buf);
      return sendJson(res, 200, { ok: true });
    }
    // 标签页：新建（可带地址）/ 切换 / 关闭 / 移交；标签页列表本身走画面推流
    if (method === 'POST' && p === '/api/browser/tab') {
      const b = await readJson(req);
      const s = session(b);
      if (b.action === 'new') {
        if (b.url !== undefined && typeof b.url !== 'string') throw new HttpError(400, 'url 不合法');
        return sendJson(res, 200, { targetId: await s.newTab(b.url || undefined) });
      }
      if (typeof b.targetId !== 'string') throw new HttpError(400, '缺少 targetId');
      if (b.action === 'switch') {
        await s.switchTab(b.targetId);
        return sendJson(res, 200, { ok: true });
      }
      if (b.action === 'close') {
        await s.closeTab(b.targetId);
        return sendJson(res, 200, { ok: true });
      }
      if (b.action === 'give') {
        if ((req as IncomingMessage & { authKind?: string }).authKind === 'agent') {
          throw new HttpError(403, '请在浏览器面板中移交');
        }
        if (typeof b.to !== 'string' || !b.to.trim()) throw new HttpError(400, '缺少移交目标 to');
        const toCaller = resolveTransferTarget(b.to, USER_BROWSER_CALLER);
        if (!toCaller) throw new HttpError(400, `无效的移交目标：${b.to}`);
        const result = await s.handoff(b.targetId, toCaller, USER_BROWSER_CALLER, { action: 'give' });
        return sendJson(res, 200, browserHandoffResponse(result));
      }
      throw new HttpError(400, 'action 不合法');
    }
    // 可移交目标列表：用户 + 正在运行的主会话及其子代理
    if (method === 'GET' && p === '/api/browser/targets') {
      return sendJson(res, 200, { targets: listTransferTargets() });
    }
    // 收藏夹和固定的标签页（每个身份一份）；改动都返回改完的整份
    if (method === 'GET' && p === '/api/browser/marks') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      return sendJson(res, 200, browser.marks(q.get('profile') || undefined));
    }
    if (method === 'POST' && p === '/api/browser/bookmarks') {
      const b = await readJson(req);
      return sendJson(res, 200, browser.addBookmark(profileOf(b), b.url, b.title));
    }
    if (method === 'POST' && p === '/api/browser/bookmarks/delete') {
      const b = await readJson(req);
      return sendJson(res, 200, browser.removeBookmark(profileOf(b), b.id));
    }
    if (method === 'POST' && p === '/api/browser/pins') {
      const b = await readJson(req);
      return sendJson(res, 200, browser.addPin(profileOf(b), b.targetId, b.url, b.title));
    }
    if (method === 'POST' && p === '/api/browser/pins/delete') {
      const b = await readJson(req);
      return sendJson(res, 200, browser.removePin(profileOf(b), b.id));
    }
    if (method === 'POST' && p === '/api/browser/pins/open') {
      const b = await readJson(req);
      return sendJson(res, 200, await browser.openPin(profileOf(b), b.id));
    }
    // 登录态统一判定与站点规则（普通 session 路由，不暴露给 agent）
    if (
      p === '/api/browser/keep-login'
      || p === '/api/browser/keep-login/check'
      || p === '/api/browser/keep-login/groups'
      || p === '/api/browser/keep-login/action'
      || p === '/api/browser/keep-login/migration'
    ) {
      assertVaultUnlocked(req, deps.vault);
    }
    if (method === 'GET' && p === '/api/browser/keep-login/migration') {
      if (!deps.keepLogin) throw new HttpError(404, '未找到');
      return sendJson(res, 200, { report: deps.keepLogin.migrationReport() });
    }
    if ((method === 'GET' || method === 'PUT') && p === '/api/browser/keep-login/groups') {
      if (!deps.keepLogin) throw new HttpError(404, '未找到');
      const groups = method === 'GET' ? deps.keepLogin.groups() : deps.keepLogin.setGroups((await readJson(req)).groups);
      return sendJson(res, 200, { groups });
    }
    if (method === 'GET' && p === '/api/browser/keep-login') {
      if (!deps.keepLogin) throw new HttpError(404, '未找到');
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      return sendJson(res, 200, { items: await deps.keepLogin.listView(q.get('profile') || undefined) });
    }
    if (method === 'POST' && p === '/api/browser/keep-login') {
      if (!deps.keepLogin) throw new HttpError(404, '未找到');
      const b = await readJson(req);
      return sendJson(res, 200, deps.keepLogin.upsert(b as unknown as KeepLoginInput));
    }
    if (method === 'POST' && p === '/api/browser/keep-login/check') {
      if (!deps.keepLogin) throw new HttpError(404, '未找到');
      const b = await readJson(req);
      return sendJson(res, 200, await deps.keepLogin.checkNow(typeof b.id === 'string' ? b.id : ''));
    }
    if (method === 'POST' && p === '/api/browser/keep-login/action') {
      if (!deps.keepLogin) throw new HttpError(404, '未找到');
      const b = await readJson(req);
      return sendJson(res, 200, await deps.keepLogin.action(
        typeof b.id === 'string' ? b.id : '',
        typeof b.action === 'string' ? b.action : '',
        b.input,
      ));
    }
    if (method === 'POST' && p === '/api/browser/nav') {
      const b = await readJson(req);
      const action = b.action;
      if (action !== 'back' && action !== 'forward' && action !== 'reload') throw new HttpError(400, 'action 不合法');
      await session(b).nav(action);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/browser/hover') {
      const b = await readJson(req);
      const { x, y } = point(b);
      return sendJson(res, 200, await session(b).hover(x, y));
    }
    if (method === 'POST' && p === '/api/browser/pick') {
      const b = await readJson(req);
      const { x, y } = point(b);
      const raw = await session(b).pick(x, y);
      const out: BrowserPickResult = { text: elementText(raw, browser.profile(profileOf(b))), element: toElement(raw) };
      return sendJson(res, 200, out);
    }
    // 按文件名读抓取的元素（会话流里历史标签没有预览令牌）：只认生成的文件名
    let m: RegExpExecArray | null;
    if (method === 'GET' && (m = /^\/api\/browser\/elements\/([^/]+)\/(info|raw)$/.exec(p))) {
      const t = await elementTarget(decodeURIComponent(m[1]!));
      if (m[2] === 'info') {
        const info: PreviewInfo = { path: t.file, kind: 'file', size: t.size, mtime: t.mtime, isImage: t.type === 'image/png', childCount: null };
        return sendJson(res, 200, info);
      }
      res.writeHead(200, {
        'content-type': t.type,
        'content-length': t.size,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      });
      const stream = fs.createReadStream(t.file);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    }
    if (method === 'GET' && p === '/api/browser/agent/cdp') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const profile = q.get('profile') || 'default';
      const caller = q.get('caller') || 'main';
      try {
        const wsUrl = await browser.session(profile).agentCdpUrl(caller);
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(wsUrl);
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) {
          res.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(e.message);
          return;
        }
        throw e;
      }
      return;
    }
    if (method === 'GET' && p === '/api/browser/agent/tabs') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const profile = q.get('profile') || 'default';
      const caller = q.get('caller') || USER_BROWSER_CALLER;
      const format = q.get('format') || 'json';
      const tabs = await browser.session(profile).agentListTabs(caller);
      if (format === 'text') {
        const lines = tabs.length === 0
          ? ['(无可见标签页)']
          : tabs.map((t) => {
              const flags: string[] = [t.owner.label];
              if (t.mine) flags.push('我的');
              if (t.paused) flags.push('暂停');
              const title = (t.title || '(无标题)').replace(/\s+/g, ' ').trim();
              return `${t.targetId} [${flags.join('·')}] ${title} — ${t.url}`;
            });
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(lines.join('\n') + '\n');
        return;
      }
      return sendJson(res, 200, { profile, caller, tabs });
    }
    if (method === 'POST' && p === '/api/browser/agent/tabs/give') {
      const b = await readJson(req);
      const caller = typeof b.caller === 'string' && b.caller.trim() ? b.caller.trim() : USER_BROWSER_CALLER;
      if (typeof b.targetId !== 'string' || !b.targetId.trim()) throw new HttpError(400, '缺少 targetId');
      if (typeof b.to !== 'string' || !b.to.trim()) throw new HttpError(400, '缺少移交目标 to');
      const toCaller = resolveTransferTarget(b.to, caller);
      if (!toCaller) throw new HttpError(400, `找不到移交目标：${b.to}`);
      const result = await session(b).handoff(b.targetId.trim(), toCaller, caller, { action: 'give', viaAgent: true });
      return sendJson(res, 200, browserHandoffResponse(result));
    }
    if (method === 'POST' && p === '/api/browser/agent/tabs/take') {
      const b = await readJson(req);
      const caller = typeof b.caller === 'string' && b.caller.trim() ? b.caller.trim() : USER_BROWSER_CALLER;
      if (typeof b.targetId !== 'string' || !b.targetId.trim()) throw new HttpError(400, '缺少 targetId');
      const result = await session(b).handoff(b.targetId.trim(), caller, caller, { action: 'take', viaAgent: true });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (method === 'POST' && p === '/api/browser/agent/tabs/view') {
      const b = await readJson(req);
      const caller = typeof b.caller === 'string' && b.caller.trim() ? b.caller.trim() : USER_BROWSER_CALLER;
      if (typeof b.targetId !== 'string' || !b.targetId.trim()) throw new HttpError(400, '缺少 targetId');
      const rawMode = b.mode === undefined ? 'text' : b.mode;
      if (rawMode !== 'text' && rawMode !== 'snapshot' && rawMode !== 'screenshot') {
        throw new HttpError(400, 'mode 必须是 text、snapshot 或 screenshot');
      }
      if (b.path !== undefined && typeof b.path !== 'string') throw new HttpError(400, 'path 不合法');
      const out = await session(b).agentViewTab(
        caller,
        b.targetId.trim(),
        rawMode,
        typeof b.path === 'string' && b.path.trim() ? b.path.trim() : undefined,
      );
      return sendJson(res, 200, { ok: true, ...out });
    }
    if (method === 'GET' && p === '/api/browser/agent/profiles/resolve') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const url = q.get('url') ?? '';
      const format = q.get('format') ?? 'json';
      if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new HttpError(400, '需要 HTTP(S) 网址');
      if (format !== 'json' && format !== 'text') throw new HttpError(400, 'format 必须是 text 或 json');
      const { resolveProfilesForUrl, formatProfileMatch } = await import('./browser/profileMatch.js');
      const { keepLogin, vault } = deps;
      const result = await resolveProfilesForUrl(url, { profiles: browser.status().profiles, keepLogin },
        q.get('account') || undefined);
      if (format === 'json') return sendJson(res, 200, result);
      const text = formatProfileMatch(result, !vault?.isEnabled() || vault.isLocked(), q.get('hint') === '1');
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(text);
      return;
    }
    if (method === 'POST' && p === '/api/browser/agent/login-rules/propose') {
      if (!deps.keepLogin) throw new HttpError(404, '未找到');
      assertVaultUnlocked(req, deps.vault);
      const b = await readJson(req);
      const out = await deps.keepLogin.proposeRuleForAgent({
        siteId: typeof b.siteId === 'string' ? b.siteId : '',
        expected: b.expected as 'in' | 'out' | 'unknown' | 'mismatch',
        marker: typeof b.marker === 'string' ? b.marker : '',
        ...(typeof b.parent === 'string' ? { parent: b.parent } : {}),
      });
      return sendJson(res, 200, out);
    }
    if (method === 'GET' && p === '/api/browser/agent/sites') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const profile = q.get('profile') || 'default';
      browser.session(profile);
      const rows = await deps.keepLogin?.listView(profile) ?? [];
      const gateStatus = deps.siteGate?.status();
      const sites = SOCIAL_SITES.map((site) => {
        const g = gateStatus?.[site.platform];
        const siteId = normalizeSiteId(site.home);
        const matches = rows.filter(r => r.profile === profile && r.siteId === siteId);
        const item = site.login !== 'none' && matches.length === 1 && !matches[0]?.conflict ? matches[0] : undefined;
        return {
          platform: site.platform,
          name: site.name,
          home: site.home,
          category: site.category,
          login: site.login,
          loggedIn: item?.status === 'in' ? true : item?.status === 'out' || item?.status === 'mismatch' ? false : null,
          checkedAt: item?.attemptAt ?? null,
          source: item ? 'keepLogin' : 'none',
          cooldownUntil: g?.cooldownUntil ?? null,
          ...(g?.cooldownReason ? { cooldownReason: g.cooldownReason } : {}),
        };
      });
      const checkedAt = sites.reduce((last, s) => Math.max(last, s.checkedAt ?? 0), 0) || null;
      return sendJson(res, 200, { profile, checkedAt, source: sites.some(s => s.source === 'keepLogin') ? 'keepLogin' : 'none', sites });
    }
    if (method === 'POST' && p === '/api/browser/agent/sites/block') {
      if (!deps.siteGate) throw new HttpError(503, '平台冷却服务未启用');
      const b = await readJson(req);
      if (!isSocialPlatform(b.platform)) throw new HttpError(400, `不支持的平台：${String(b.platform ?? '')}`);
      const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 200) : '浏览器触发风控';
      deps.siteGate.markBlocked(b.platform, reason);
      const st = deps.siteGate.status()[b.platform];
      return sendJson(res, 200, {
        ok: true,
        platform: b.platform,
        cooldownUntil: st.cooldownUntil,
        ...(st.cooldownReason ? { cooldownReason: st.cooldownReason } : {}),
      });
    }
    throw new HttpError(404, '未找到');
  }

  // 2FA 本地 SQLite CRUD、导入、GitHub 双向同步与 Agent 接口
  async function twoFaRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const twoFa = deps.twoFa;
    if (!twoFa) throw new HttpError(404, '未找到');
    try {
      let m: RegExpExecArray | null;
      if (((p === '/api/2fa/agent/list' || p === '/api/2fa/agent/code') && (req as AuthedRequest).authKind !== 'agent') ||
          p === '/api/2fa/data' || p.startsWith('/api/2fa/import') ||
          p === '/api/2fa/entries' || /^\/api\/2fa\/entries\/[^/]+$/.test(p)) {
        assertVaultUnlocked(req, deps.vault);
      }
      if (method === 'GET' && p === '/api/2fa/data') return sendJson(res, 200, twoFa.getData());
      if (method === 'GET' && p === '/api/2fa/status') return sendJson(res, 200, { sync: twoFa.getSyncStatus() });
      if (method === 'POST' && p === '/api/2fa/sync') return sendJson(res, 200, { sync: await twoFa.syncNow() });
      if (method === 'POST' && p === '/api/2fa/import/preview') {
        const body = await readJson(req, TWOFA_IMPORT_BODY_LIMIT);
        return sendJson(res, 200, twoFa.previewImport(body));
      }
      if (method === 'POST' && p === '/api/2fa/import') {
        const body = await readJson(req, TWOFA_IMPORT_BODY_LIMIT);
        return sendJson(res, 200, twoFa.importText(body));
      }

      if (method === 'POST' && p === '/api/2fa/entries') {
        return sendJson(res, 200, { entry: twoFa.createEntry(await readJson(req)) });
      }
      if (method === 'GET' && (m = /^\/api\/2fa\/entries\/([^/]+)\/code$/.exec(p))) {
        assertVaultSessionOnly(req as AuthedRequest, deps.vault);
        const id = decodeURIComponent(m[1]!);
        return sendJson(res, 200, twoFa.getCode(id));
      }
      if ((m = /^\/api\/2fa\/entries\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(m[1]!);
        if (method === 'PATCH') return sendJson(res, 200, { entry: twoFa.updateEntry(id, await readJson(req)) });
        if (method === 'DELETE') {
          twoFa.deleteEntry(id, q.get('version'));
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'POST' && p === '/api/2fa/groups') {
        return sendJson(res, 200, { group: twoFa.createGroup(await readJson(req)) });
      }
      if ((m = /^\/api\/2fa\/groups\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(m[1]!);
        if (method === 'PATCH') return sendJson(res, 200, { group: twoFa.updateGroup(id, await readJson(req)) });
        if (method === 'DELETE') {
          twoFa.deleteGroup(id, q.get('mode'), q.get('version'));
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'POST' && p === '/api/2fa/tags') {
        return sendJson(res, 200, { tag: twoFa.createTag(await readJson(req)) });
      }
      if ((m = /^\/api\/2fa\/tags\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(m[1]!);
        if (method === 'PATCH') return sendJson(res, 200, { tag: twoFa.updateTag(id, await readJson(req)) });
        if (method === 'DELETE') {
          twoFa.deleteTag(id, q.get('version'));
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'POST' && (m = /^\/api\/2fa\/usage\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(m[1]!);
        return sendJson(res, 200, { usage: twoFa.bumpUsage(id) });
      }

      // Agent 专用路由（由 cosyee-2fa CLI 调用）
      if (method === 'GET' && p === '/api/2fa/agent/code') {
        return sendJson(res, 200, twoFa.agentCode({ q: q.get('q'), id: q.get('id') }));
      }
      if (method === 'GET' && p === '/api/2fa/agent/list') {
        return sendJson(res, 200, twoFa.agentList());
      }
      if (method === 'GET' && p === '/api/2fa/agent/status') {
        return sendJson(res, 200, { sync: twoFa.getSyncStatus() });
      }
      if (method === 'POST' && p === '/api/2fa/agent/sync') {
        return sendJson(res, 200, { sync: await twoFa.syncNow() });
      }
      if (method === 'POST' && p === '/api/2fa/agent/setup') {
        return sendJson(res, 200, await twoFa.agentSetup());
      }
    } catch (e) {
      if (e instanceof TwoFaConflictError) {
        assertVaultUnlocked(req, deps.vault);
        return sendJson(res, 409, { error: 'conflict', current: e.current });
      }
      throw e;
    }
    throw new HttpError(404, '未找到');
  }

  async function videoRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const isAgent = p.startsWith('/api/video/agent/');
    const video = deps.video;
    if (!video) {
      if (isAgent) return sendJson(res, 503, { ok: false, error: { code: 'INTERNAL', message: '视频理解服务未启用' } });
      throw new HttpError(503, '视频理解服务未启用');
    }
    try {
      if (isAgent) {
        if (method === 'POST' && p === '/api/video/agent/inspect') {
          const body = await readJson(req);
          const input = typeof body.input === 'string' ? body.input.trim() : '';
          if (!input) throw new VideoFailure('UNSUPPORTED_URL', '缺少视频路径或链接');
          const opts: InspectOptions = {};
          if (body.mode !== undefined) {
            if (body.mode !== 'screen' && body.mode !== 'general') throw new VideoFailure('UNSUPPORTED_URL', 'mode 只支持 screen 或 general');
            opts.mode = body.mode as FrameMode;
          }
          if (typeof body.transcript === 'boolean') opts.transcript = body.transcript;
          if (typeof body.sessionId === 'string' && body.sessionId.trim()) opts.sessionId = body.sessionId.trim();
          if (typeof body.profile === 'string' && body.profile.trim()) opts.profile = body.profile.trim();
          const job = video.inspect(input, opts);
          const result = job.stage === 'done' ? video.result(job.id) : null;
          return sendJson(res, 200, { ok: true, data: result ? { job, result } : { job } });
        }
        if (method === 'GET' && p === '/api/video/agent/job') {
          const id = q.get('id')?.trim();
          if (!id) throw new VideoFailure('EMPTY_RESULT', '缺少任务 id');
          const rawWait = q.get('wait');
          const waitMs = rawWait !== null && rawWait !== '' ? Math.max(0, Math.min(30_000, Math.floor(Number(rawWait) || 0))) : 0;
          const job = waitMs > 0 ? await video.wait(id, waitMs) : video.job(id);
          if (!job) throw new VideoFailure('EMPTY_RESULT', '任务不存在');
          const result = job.stage === 'done' ? video.result(job.id) : null;
          return sendJson(res, 200, { ok: true, data: result ? { job, result } : { job } });
        }
        if (method === 'POST' && p === '/api/video/agent/frames') {
          const body = await readJson(req);
          const key = typeof body.key === 'string' ? body.key.trim() : '';
          if (!key) throw new VideoFailure('EMPTY_RESULT', '缺少视频 key');
          const from = parseVideoTime(body.from);
          const to = parseVideoTime(body.to);
          if (from === null || to === null || to < from) throw new VideoFailure('UNSUPPORTED_URL', '时间范围不合法');
          const reqObj: ZoomRequest = { key, from, to };
          if (typeof body.fps === 'number' && Number.isFinite(body.fps) && body.fps > 0) reqObj.fps = body.fps;
          if (typeof body.count === 'number' && Number.isFinite(body.count) && body.count > 0) reqObj.count = Math.floor(body.count);
          if (typeof body.maxEdge === 'number' && Number.isFinite(body.maxEdge) && body.maxEdge > 0) reqObj.maxEdge = Math.floor(body.maxEdge);
          const data = await video.frames(reqObj);
          return sendJson(res, 200, { ok: true, data });
        }
        if (method === 'GET' && p === '/api/video/agent/status') {
          return sendJson(res, 200, { ok: true, data: await video.status() });
        }
        if (method === 'POST' && p === '/api/video/agent/cancel') {
          const body = await readJson(req);
          const id = typeof body.id === 'string' ? body.id.trim() : '';
          if (!id) throw new VideoFailure('EMPTY_RESULT', '缺少任务 id');
          return sendJson(res, 200, { ok: true, data: { cancelled: video.cancel(id) } });
        }
        return sendJson(res, 404, { ok: false, error: { code: 'EMPTY_RESULT', message: '未找到' } });
      }

      if (method === 'GET' && p === '/api/video/status') {
        return sendJson(res, 200, await video.status());
      }
      if (method === 'POST' && p === '/api/video/settings') {
        const body = await readJson(req);
        return sendJson(res, 200, video.setSettings(body as Partial<VideoSettings>));
      }
      if (method === 'POST' && p === '/api/video/cancel') {
        const body = await readJson(req);
        const id = typeof body.id === 'string' ? body.id.trim() : '';
        if (!id) throw new HttpError(400, '缺少任务 id');
        video.cancel(id);
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && p === '/api/video/cache/clear') {
        await video.clearCache();
        return sendJson(res, 200, { ok: true });
      }
    } catch (e) {
      if (e instanceof VideoFailure) {
        return sendJson(res, videoFailureStatus(e.code), { ok: false, error: e.toView() });
      }
      if (isAgent && e instanceof HttpError) {
        return sendJson(res, e.status, { ok: false, error: { code: 'INTERNAL', message: e.message } });
      }
      throw e;
    }
    throw new HttpError(404, '未找到');
  }

  const packRoutes = packAgentRoutes(deps.packs ?? new Map());

  const EVOLVE_STATUSES: ReadonlySet<string> = new Set<IssueStatus>(['open', 'verifying', 'resolved', 'ignored', 'watching', 'archived']);
  const EVOLVE_LAYERS: ReadonlySet<string> = new Set<string>(ISSUE_LAYERS);

  async function tailnetRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const nodes = deps.tailnetNodes;
    const api = deps.tailnetApi;
    if (!nodes && !api) throw new HttpError(404, '未找到');
    const asHttp = (e: unknown): HttpError => {
      if (e instanceof HttpError) return e;
      if (e instanceof TailnetApiError) return new HttpError(e.status, e.message);
      const msg = e instanceof Error ? e.message : String(e);
      return new HttpError(e instanceof ManageCallError && e.unreachable ? 502 : 400, msg);
    };
    const target = (body: Json): string => {
      if (typeof body.target !== 'string' || !body.target || body.target.length > 64) throw new HttpError(400, 'target 不合法');
      return body.target;
    };
    const deviceId = (raw: string): string => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        throw new HttpError(400, 'id 不合法');
      }
      if (!/^[\w.:-]{1,128}$/.test(decoded)) throw new HttpError(400, 'id 不合法');
      return decoded;
    };
    try {
      if (nodes) {
        if (method === 'GET' && p === '/api/tailnet/status') return sendJson(res, 200, await nodes.overview(q.get('force') === '1'));
        if (method === 'POST' && p === '/api/tailnet/rename') {
          const body = await readJson(req);
          if (typeof body.name !== 'string') throw new HttpError(400, 'name 必须是字符串');
          await nodes.rename(target(body), body.name.trim());
          return sendJson(res, 200, { ok: true });
        }
        if (method === 'POST' && p === '/api/tailnet/restart') {
          await nodes.restart(target(await readJson(req)));
          return sendJson(res, 200, { ok: true });
        }
        if (method === 'POST' && p === '/api/tailnet/relay') {
          const body = await readJson(req);
          const { enabled } = body;
          if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
          const r = await nodes.relay(target(body), enabled, async (ip) => {
            if (!api) return { grant: 'no_credential', grantText: relayGrantText(ip) };
            try {
              return await api.setRelayGrant(ip, enabled);
            } catch (error) {
              const http = asHttp(error);
              throw new HttpError(http.status, `节点中继端口已${enabled ? '开启' : '关闭'}，访问策略更新失败：${http.message}`);
            }
          });
          return sendJson(res, 200, { ok: true, relayPort: r.relayPort, ...r.policy });
        }
        if (method === 'POST' && p === '/api/tailnet/bypass-tun') {
          const body = await readJson(req);
          const { enabled } = body;
          if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
          const id = target(body);
          const apply = () => nodes.bypassTun(id, enabled);
          const result = id === 'self' && deps.network ? await deps.network.setLocalBypassTun(enabled, apply) : await apply();
          return sendJson(res, 200, { ok: true, bypassTun: result.bypassTun });
        }
      }
      if (api) {
        if (p === '/api/tailnet/cred') {
          if (method === 'GET') return sendJson(res, 200, api.getCredInfo());
          if (method === 'PUT') {
            const body = await readJson(req);
            if (typeof body.clientId !== 'string' || typeof body.clientSecret !== 'string') {
              throw new HttpError(400, 'clientId 和 clientSecret 必须是字符串');
            }
            const info = await api.saveCred({
              clientId: body.clientId,
              clientSecret: body.clientSecret,
              tags: body.tags as string[] | undefined,
            });
            return sendJson(res, 200, info);
          }
          if (method === 'DELETE') {
            api.clearCred();
            return sendJson(res, 200, { ok: true });
          }
        }
        if (p === '/api/toolkit/agent/tailnet-cred') {
          if (method === 'GET') return sendJson(res, 200, api.getCredInfo());
          if (method === 'POST') {
            const body = await readJson(req);
            if (typeof body.clientId !== 'string' || typeof body.clientSecret !== 'string') {
              throw new HttpError(400, 'clientId 和 clientSecret 必须是字符串');
            }
            const result = await api.saveAndVerifyCred(
              {
                clientId: body.clientId,
                clientSecret: body.clientSecret,
                tags: body.tags as string[] | undefined,
              },
              nodes,
            );
            return sendJson(res, 200, result);
          }
        }
        if (method === 'GET' && p === '/api/tailnet/devices') {
          return sendJson(res, 200, await api.mergedDevices(nodes, q.get('force') === '1'));
        }
        if (method === 'POST' && p === '/api/tailnet/devices/prune') {
          const daysRaw = q.get('days');
          const days = daysRaw !== null && daysRaw !== '' ? Number(daysRaw) : NaN;
          if (!Number.isFinite(days)) throw new HttpError(400, 'days 必须是数字');
          const selfNodeId = nodes ? (await nodes.overview(false)).self?.id ?? null : null;
          return sendJson(res, 200, await api.pruneOfflineDevices(days, selfNodeId));
        }
        if (p.startsWith('/api/tailnet/devices/')) {
          const rest = p.slice('/api/tailnet/devices/'.length);
          const parts = rest.split('/');
          if (method === 'DELETE' && parts.length === 1 && parts[0]) {
            await api.deleteDevice(deviceId(parts[0]));
            return sendJson(res, 200, { ok: true });
          }
          if (method === 'POST' && parts.length === 2 && parts[0] && parts[1] === 'name') {
            const id = deviceId(parts[0]);
            const body = await readJson(req);
            if (typeof body.name !== 'string') throw new HttpError(400, 'name 必须是字符串');
            const trimmed = body.name.trim();
            // 本机改名继续走本地方式，不需要 OAuth 凭据
            if (nodes) {
              const isSelf = id === 'self' || (await nodes.overview(false)).self?.id === id;
              if (isSelf) {
                await nodes.rename('self', trimmed);
                return sendJson(res, 200, { ok: true });
              }
            }
            await api.renameDevice(id, trimmed);
            return sendJson(res, 200, { ok: true });
          }
          if (method === 'POST' && parts.length === 2 && parts[0] && parts[1] === 'key-expiry') {
            const id = deviceId(parts[0]);
            const body = await readJson(req);
            if (typeof body.disabled !== 'boolean') throw new HttpError(400, 'disabled 必须是布尔值');
            await api.setKeyExpiry(id, body.disabled);
            return sendJson(res, 200, { ok: true });
          }
        }
        if (method === 'POST' && p === '/api/tailnet/auth-keys') {
          const body = await readJson(req);
          if (body.reusable !== undefined && typeof body.reusable !== 'boolean') throw new HttpError(400, 'reusable 必须是布尔值');
          if (body.ephemeral !== undefined && typeof body.ephemeral !== 'boolean') throw new HttpError(400, 'ephemeral 必须是布尔值');
          if (body.preauthorized !== undefined && typeof body.preauthorized !== 'boolean') throw new HttpError(400, 'preauthorized 必须是布尔值');
          if (body.expirySeconds !== undefined && typeof body.expirySeconds !== 'number') throw new HttpError(400, 'expirySeconds 必须是数字');
          if (body.description !== undefined && typeof body.description !== 'string') throw new HttpError(400, 'description 必须是字符串');
          const key = await api.createAuthKey({
            reusable: body.reusable as boolean | undefined,
            ephemeral: body.ephemeral as boolean | undefined,
            preauthorized: body.preauthorized as boolean | undefined,
            expirySeconds: body.expirySeconds as number | undefined,
            tags: body.tags as string[] | undefined,
            description: body.description as string | undefined,
          });
          return sendJson(res, 200, key);
        }
      }
    } catch (e) {
      throw asHttp(e);
    }
    throw new HttpError(404, '未找到');
  }

  const remoteDesktop = deps.remoteDesktop ?? (deps.tailnetNodes ? new RemoteDesktop({ nodes: deps.tailnetNodes }) : null);
  let rdpStatsSampler = deps.rdpStats ?? null;
  const getRdpStats = () => (rdpStatsSampler ??= new RdpStatsSampler());
  const rdpOutgoing = deps.rdpOutgoing ?? new RdpOutgoingMonitor({ tailnetNodes: deps.tailnetNodes, collabPeers: deps.collabPeers });

  /** 设备行「远程连接」：检测与 .rdp 下载任何已登录页面都能用；保存凭据、拉起客户端、安装只允许本机页面 */
  async function remoteRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string): Promise<void> {
    if (method === 'GET' && p === '/api/remote/host/sessions') {
      const r = await resolveHostSessions({
        local: fromLocal(req),
        bindHost: deps.host ?? '127.0.0.1',
        remoteAddress: req.socket.remoteAddress,
        peers: deps.collabPeers,
        sampler: getRdpStats(),
      });
      if (!r.ok) throw new HttpError(r.status, r.error);
      return sendJson(res, 200, r.data);
    }
    if (method === 'GET' && p === '/api/remote/outgoing') {
      if (!fromLocal(req)) throw new HttpError(403, '只能在 Cosyee 所在的电脑上操作');
      return sendJson(res, 200, await rdpOutgoing.list());
    }
    const rd = remoteDesktop;
    if (!rd) throw new HttpError(404, '未找到');
    const m = /^\/api\/remote\/([^/]+)\/(check|credential|connect|action|rdp)$/.exec(p);
    if (!m) throw new HttpError(404, '未找到');
    let nodeId: string;
    try {
      nodeId = decodeURIComponent(m[1]!);
    } catch {
      throw new HttpError(400, 'nodeId 不合法');
    }
    if (!/^[\w.:-]{1,128}$/.test(nodeId)) throw new HttpError(400, 'nodeId 不合法');
    const op = m[2]!;
    const local = fromLocal(req);
    const localOnly = () => {
      if (!local) throw new HttpError(403, '只能在 Cosyee 所在的电脑上操作');
    };
    try {
      if (method === 'GET' && op === 'check') return sendJson(res, 200, await rd.check(nodeId, local));
      if (method === 'GET' && op === 'rdp') {
        const f = await rd.rdpFile(nodeId);
        res.writeHead(200, {
          'Content-Type': 'application/x-rdp; charset=utf-8',
          'Content-Disposition': attachmentDisposition(f.name),
          'Cache-Control': 'no-store',
        });
        res.end(f.content);
        return;
      }
      if (op === 'credential' && method === 'POST') {
        localOnly();
        const body = await readJson(req);
        return sendJson(res, 200, await rd.saveCredential(nodeId, { username: body.username, password: body.password }));
      }
      if (op === 'credential' && method === 'DELETE') {
        localOnly();
        return sendJson(res, 200, await rd.forgetCredential(nodeId));
      }
      if (op === 'connect' && method === 'POST') {
        localOnly();
        return sendJson(res, 200, await rd.connect(nodeId));
      }
      if (op === 'action' && method === 'POST') {
        localOnly();
        const body = await readJson(req);
        const action = body.action;
        if (action !== 'install-client' && action !== 'update-client' && action !== 'setup-ssh-key' && action !== 'install-host' && action !== 'open-accessibility' && action !== 'tune-host') {
          throw new HttpError(400, 'action 不合法');
        }
        if (action === 'open-accessibility') return sendJson(res, 200, await rd.openAccessibility());
        return sendJson(res, 200, rd.startAction(nodeId, action));
      }
    } catch (e) {
      if (e instanceof RemoteError) throw new HttpError(e.status, e.message);
      throw e;
    }
    throw new HttpError(405, '不支持的方法');
  }

  async function transferRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const tr = deps.transfer;
    if (!tr) throw new HttpError(404, '未找到');
    const fail = (e: unknown): HttpError => (e instanceof HttpError ? e : new HttpError(400, e instanceof Error ? e.message : String(e)));
    if (method === 'GET' && p === '/api/transfer/state') return sendJson(res, 200, tr.state(fromLocal(req)));
    if (method === 'GET' && p === '/api/transfer/targets') {
      try {
        return sendJson(res, 200, await tr.targets());
      } catch (e) {
        throw new HttpError(502, e instanceof Error ? e.message : String(e));
      }
    }
    if (method === 'POST' && p === '/api/transfer/send-path') {
      const { path: selected, target } = await readJson(req);
      if (typeof selected !== 'string' || !path.isAbsolute(selected) || selected.split(/[\\/]/).includes('..') ||
          (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(selected))) throw new HttpError(400, '需要本机文件的绝对路径');
      const peer = (await tr.targets()).find((t) => t.ip === target);
      if (!peer) throw new HttpError(400, '接收设备无效');
      const file = path.resolve(selected);
      const real = await fs.promises.realpath(file).catch(() => '');
      if (!real || path.relative(file, real) !== '') throw new HttpError(400, '路径不存在或包含链接');
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile()) throw new HttpError(400, '请选择普通文件');
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
            path.relative(file, await fs.promises.realpath(file)) !== '') throw new HttpError(400, '文件路径已改变');
        const input = handle.createReadStream({ autoClose: false });
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        const report = (data: unknown) => res.write(JSON.stringify(data) + '\n');
        let last = 0;
        const cancel = () => input.destroy();
        res.once('close', cancel);
        try {
          report({ size: opened.size, sent: 0 });
          const record = await tr.send(input, path.basename(file), peer.ip, peer.name, (sent) => {
            if (Date.now() - last < 200) return;
            last = Date.now();
            report({ size: opened.size, sent });
          });
          report({ record });
        } catch (e) {
          report({ error: fail(e).message });
        } finally {
          res.off('close', cancel);
          input.destroy();
          res.end();
        }
      } finally {
        await handle.close();
      }
      return;
    }
    // 请求体就是文件内容，流式转给 tailscale file cp（只用浏览器时文件先传到这台机器再发出）
    if (method === 'POST' && p === '/api/transfer/send') {
      const ip = q.get('target') ?? '';
      if (!/^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]{2,39})$/.test(ip)) throw new HttpError(400, 'target 必须是 Tailscale IP');
      const name = q.get('name') ?? '';
      const peer = (q.get('peer') ?? '').slice(0, 128) || null;
      try {
        return sendJson(res, 200, await tr.send(req, name, ip, peer));
      } catch (e) {
        if (res.headersSent || res.destroyed) return;
        throw new HttpError(502, e instanceof Error ? e.message : String(e));
      }
    }
    if (method === 'POST' && p === '/api/transfer/settings') {
      if (!fromLocal(req)) throw new HttpError(403, '只能在这台机器上修改接收设置');
      const body = await readJson(req);
      if (body.receiveDir !== undefined && typeof body.receiveDir !== 'string') throw new HttpError(400, 'receiveDir 必须是字符串');
      if (body.autoReceive !== undefined && typeof body.autoReceive !== 'boolean') throw new HttpError(400, 'autoReceive 必须是布尔值');
      try {
        await tr.update({ receiveDir: body.receiveDir as string | undefined, autoReceive: body.autoReceive as boolean | undefined });
      } catch (e) {
        throw fail(e);
      }
      return sendJson(res, 200, tr.state(true));
    }
    if (method === 'POST' && p === '/api/transfer/open') {
      onlyLocal(req);
      const body = await readJson(req);
      const spawner = deps.spawner ?? defaultSpawner;
      if (typeof body.id === 'string') {
        const rec = tr.record(body.id);
        if (!rec?.path || !revealPath(rec.path, spawner)) throw new HttpError(404, '文件已不在原处');
      } else {
        await fs.promises.mkdir(tr.receiveDir, { recursive: true });
        if (!revealFolder(tr.receiveDir, spawner)) throw new HttpError(404, '接收目录不存在');
      }
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/transfer/clear') {
      tr.clearHistory();
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(404, '未找到');
  }

  async function evolveRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    const evolve = deps.evolve;
    if (!evolve) throw new HttpError(404, '未找到');

    if (p === '/api/evolve/network' || p.startsWith('/api/evolve/network/')) {
      const net = deps.network;
      if (!net) throw new HttpError(404, '未找到');
      const peerOf = (body: Json): string | undefined => {
        if (body.peer === undefined || body.peer === null || body.peer === '') return undefined;
        if (typeof body.peer !== 'string' || body.peer.length > 200) throw new HttpError(400, 'peer 不合法');
        return body.peer;
      };
      const asHttp = (e: unknown) => new HttpError(400, e instanceof Error ? e.message : String(e));
      if (method === 'GET' && p === '/api/evolve/network') {
        const st = await net.status(deps.tailnetNodes);
        return sendJson(res, 200, deps.proxy ? { ...st, proxy: deps.proxy.brief() } : st);
      }
      if (method === 'POST' && p === '/api/evolve/network/optimize') {
        const peer = peerOf(await readJson(req));
        try {
          return sendJson(res, 200, await net.optimize(peer, deps.tailnetNodes));
        } catch (e) {
          throw asHttp(e);
        }
      }
      if (method === 'POST' && p === '/api/evolve/network/fix') {
        const peer = peerOf(await readJson(req));
        try {
          return sendJson(res, 200, await net.fixPrompt(peer));
        } catch (e) {
          throw asHttp(e);
        }
      }
      if (method === 'POST' && p === '/api/evolve/network/settings') {
        const body = await readJson(req);
        try {
          if (body.proxyExits !== undefined) net.setProxyExits(body.proxyExits);
          if (body.keepAlive !== undefined) net.setKeepAlive(body.keepAlive);
        } catch (e) {
          throw asHttp(e);
        }
        return sendJson(res, 200, { ok: true, proxyExits: net.proxyExits, keepAlive: net.keepAliveSetting });
      }
      throw new HttpError(404, '未找到');
    }

    if (p === '/api/evolve/settings') {
      if (method === 'GET') {
        return sendJson(res, 200, { enabled: evolve.enabled });
      }
      if (method === 'POST') {
        const body = await readJson(req);
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
        const enabled = evolve.setEnabled(body.enabled);
        return sendJson(res, 200, { ok: true, enabled });
      }
    }

    // 纳入成长名单（面板「纳入成长」开关用，不对 agent 开放）：纳入的 skill 才按上报点声明渲染「上报」页脚
    if (p === '/api/evolve/growth') {
      if (method === 'GET') {
        return sendJson(res, 200, { included: evolve.growthIncluded() });
      }
      if (method === 'POST') {
        const body = await readJson(req);
        if (typeof body.target !== 'string' || !body.target) throw new HttpError(400, 'target 必须是非空字符串');
        if (typeof body.included !== 'boolean') throw new HttpError(400, 'included 必须是布尔值');
        if (body.included && !evolve.isGrowthCandidate(body.target)) throw new HttpError(400, `不能纳入成长的对象: ${body.target}`);
        const included = evolve.setGrowthIncluded(body.target, body.included);
        return sendJson(res, 200, { ok: true, included });
      }
    }

    // 面板专用（不对 agent 开放）：Skill 页清单与「自成长」页汇总
    if (method === 'GET' && p === '/api/evolve/skills') {
      return sendJson(res, 200, { skills: evolve.listSkillRows() });
    }
    if (method === 'GET' && p === '/api/evolve/upstream') {
      return sendJson(res, 200, evolve.upstreamInfo());
    }
    if (method === 'POST' && p === '/api/evolve/upstream/check') {
      return sendJson(res, 200, await evolve.checkUpstream());
    }
    if (method === 'GET' && p === '/api/evolve/skill-opt') {
      const target = (q.get('target') ?? '').trim();
      if (!target) return sendJson(res, 400, { error: '缺少 target' });
      try {
        return sendJson(res, 200, evolve.skillOpt.getView(target));
      } catch (e) {
        if (e instanceof EvolveValidationError) return sendJson(res, 400, { error: e.message });
        throw e;
      }
    }
    if (method === 'GET' && p === '/api/evolve/skill-opt/session') {
      const sessionId = q.get('session') ?? '';
      const mark = sessionId ? deps.store.getSkillOptSession(sessionId) : undefined;
      if (!mark) return sendJson(res, 404, { error: '不是阶段会话' });
      let cwd: string | null = null;
      try { cwd = evolve.skillOpt.workDirOf(mark.target); } catch { /* 对象已不可评估时按会话记录找 */ }
      cwd = cwd ?? (await deps.sessions.findCwd(sessionId));
      if (!cwd) return sendJson(res, 404, { error: '找不到阶段会话的工作目录' });
      const summary = await deps.sessions.get(sessionId, cwd);
      return sendJson(res, 200, { sessionId, cwd, summary } satisfies SkillOptSessionRef);
    }
    if (method === 'GET' && p === '/api/evolve/skill-opt/sessions') {
      // 全部阶段会话摘要（侧栏「自我优化」组按 skill 分组展示）；记录文件已不在或已删除的跳过
      const marks = deps.store.listSkillOptSessions();
      const rows = await Promise.all(marks.map(async (m) => {
        let cwd: string | null = null;
        try { cwd = evolve.skillOpt.workDirOf(m.target); } catch { /* 对象已不可评估时按会话记录找 */ }
        const s = cwd ? await deps.sessions.get(m.id, cwd) : null;
        if (s) return s;
        const found = await deps.sessions.findCwd(m.id);
        return found && found !== cwd ? deps.sessions.get(m.id, found) : null;
      }));
      const sessions = rows.filter((r): r is SessionSummary => r !== null).sort((a, b) => b.lastActiveAt - a.lastActiveAt);
      return sendJson(res, 200, { sessions });
    }
    const startSkillOptStage = async (input: {
      target: string;
      stage: import('@cosyee/shared').SkillStageKey;
      note?: string;
      blind?: boolean;
    }) => {
      const lock = evolve.skillOpt.checkCanStart(input.target, input.stage);
      if (lock) throw new EvolveValidationError(lock);
      const sessionId = randomUUID();
      const workDir = evolve.skillOpt.workDirOf(input.target);
      deps.store.setSkillOptSession(sessionId, { target: input.target, stage: input.stage });
      let text = `/cosyee:evolve skill:${input.target} stage:${input.stage}`;
      if (input.blind === true) text += ' blind:true';
      if (typeof input.note === 'string' && input.note.trim()) text += `\n${input.note.trim()}`;
      let delivered: Awaited<ReturnType<typeof deps.manager.deliverSessionMessage>>;
      try {
        delivered = await deps.manager.deliverSessionMessage({
          toId: sessionId,
          text,
          msgId: randomUUID(),
          mode: 'next',
          source: 'system',
          createCwd: workDir,
        });
      } catch (e) {
        deps.store.deleteSkillOptSession(sessionId);
        throw e;
      }
      if (delivered !== 'ok') {
        deps.store.deleteSkillOptSession(sessionId);
        throw new EvolveValidationError(`启动阶段会话失败: ${delivered}`, undefined, 500);
      }
      const view = evolve.skillOpt.markStarted(input.target, input.stage, sessionId, workDir);
      return { ok: true as const, view, sessionId, sessionCwd: workDir };
    };
    if (method === 'POST' && p === '/api/evolve/skill-opt/start') {
      const body = await readJson(req);
      const target = typeof body.target === 'string' ? body.target.trim() : '';
      if (!target) return sendJson(res, 400, { error: '缺少 target' });
      if (!isSkillStageKey(body.stage)) return sendJson(res, 400, { error: `未知阶段: ${String(body.stage ?? '')}` });
      try {
        const result = await startSkillOptStage({
          target,
          stage: body.stage,
          blind: body.blind === true,
          note: typeof body.note === 'string' ? body.note : undefined,
        });
        return sendJson(res, 200, result);
      } catch (e) {
        if (e instanceof EvolveValidationError) return sendJson(res, e.status ?? 400, { error: e.message });
        throw e;
      }
    }
    if (method === 'POST' && p === '/api/evolve/skill-opt/stage') {
      const body = await readJson(req);
      if (typeof body.target !== 'string' || !body.target.trim()) return sendJson(res, 400, { error: '缺少 target' });
      if (!isSkillStageKey(body.stage)) return sendJson(res, 400, { error: `未知阶段: ${String(body.stage ?? '')}` });
      if (body.action !== 'skip' && body.action !== 'reset' && body.action !== 'apply' && body.action !== 'discard' && body.action !== 'revert') {
        return sendJson(res, 400, { error: `未知 action: ${String(body.action ?? '')}` });
      }
      try {
        const view = evolve.skillOpt.stageAction({ target: body.target.trim(), stage: body.stage, action: body.action });
        return sendJson(res, 200, { ok: true, view });
      } catch (e) {
        if (e instanceof EvolveValidationError) {
          return sendJson(res, e.status ?? 400, { error: e.message, ...(e.details?.length ? { details: e.details } : {}) });
        }
        throw e;
      }
    }
    if (method === 'POST' && p === '/api/evolve/stage-result') {
      const body = await readJson(req);
      try {
        const input = body as unknown as import('@cosyee/shared').SkillStageResultInput;
        const view = evolve.skillOpt.recordResult(input);
        const started = await evolve.skillOpt.maybeAutoRecheckStruct(
          input.target,
          input.stage,
          view,
          (req) => startSkillOptStage(req),
        );
        return sendJson(res, 200, { ok: true, view: started ? evolve.skillOpt.getView(input.target) : view });
      } catch (e) {
        if (e instanceof EvolveValidationError) return sendJson(res, 400, { error: e.message });
        throw e;
      }
    }
    if (method === 'POST' && p === '/api/evolve/trigger-conflicts/start') return sendJson(res, 200, evolve.triggerConflicts.start());
    if (method === 'GET' && p === '/api/evolve/trigger-conflicts') return sendJson(res, 200, evolve.triggerConflicts.status());
    if (method === 'POST' && p === '/api/evolve/trigger-eval') {
      const body = await readJson(req);
      const ac = new AbortController();
      req.once('close', () => ac.abort());
      try {
        const result = await evolve.triggerEval(body as unknown as import('@cosyee/shared').SkillTriggerEvalInput, ac.signal);
        return sendJson(res, 200, result);
      } catch (e) {
        if (e instanceof EvolveValidationError) return sendJson(res, 400, { error: e.message });
        return sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (method === 'GET' && p === '/api/evolve/growth/overview') {
      return sendJson(res, 200, evolve.growthOverview());
    }

    if (method === 'GET' && p === '/api/evolve/issues') {
      const rawStatus = q.get('status');
      let status: IssueStatus | undefined;
      if (rawStatus !== null && rawStatus !== '') {
        if (!EVOLVE_STATUSES.has(rawStatus)) throw new HttpError(400, 'status 不合法');
        status = rawStatus as IssueStatus;
      }
      return sendJson(res, 200, { issues: evolve.issues.list(status), summary: evolve.issues.summary() });
    }

    const issueMatch = /^\/api\/evolve\/issues\/([^/]+)$/.exec(p);
    if (method === 'POST' && issueMatch) {
      const id = issueMatch[1]!;
      if (!isSafe(id)) throw new HttpError(400, '问题 id 不合法');
      const body = await readJson(req);
      const hasStatus = body.status !== undefined;
      const hasLayer = body.layer !== undefined;
      if (!hasStatus && !hasLayer) throw new HttpError(400, '缺少 status 或 layer');
      if (hasStatus && (typeof body.status !== 'string' || !EVOLVE_STATUSES.has(body.status))) {
        throw new HttpError(400, 'status 不合法');
      }
      if (hasLayer && (typeof body.layer !== 'string' || !EVOLVE_LAYERS.has(body.layer))) {
        throw new HttpError(400, 'layer 不合法');
      }
      if (!evolve.issues.get(id)) throw new HttpError(404, '问题不存在');
      let updated = evolve.issues.get(id)!;
      if (hasStatus) updated = evolve.issues.setStatus(id, body.status as IssueStatus) ?? updated;
      if (hasLayer) updated = evolve.issues.setLayer(id, body.layer as IssueLayer) ?? updated;
      return sendJson(res, 200, updated);
    }

    if (method === 'GET' && p === '/api/evolve/points') {
      return sendJson(res, 200, {
        points: evolve.points
          .list()
          .filter((x) => !x.sys)
          .map((x) => ({ id: x.id, trigger: x.trigger, fields: x.fields.map((f) => ({ name: f.name, required: f.required, validator: f.validator })) })),
      });
    }

    if (method === 'POST' && p === '/api/evolve/report') {
      const body = await readJson(req);
      if ('kind' in body) {
        const options = evolve.points.reportable().join(', ');
        return sendJson(res, 400, { error: `上报点已改为声明制：用 point 和 fields，不再接受 kind。可选: ${options}` });
      }
      if (typeof body.point !== 'string' || !body.point) {
        return sendJson(res, 400, { error: `缺少 point。可选: ${evolve.points.reportable().join(', ')}` });
      }
      if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) {
        return sendJson(res, 400, { error: 'fields 必须是对象' });
      }
      for (const k of ['sessionId', 'taskId', 'cwd', 'jobId'] as const) {
        if (body[k] !== undefined && typeof body[k] !== 'string') return sendJson(res, 400, { error: `${k} 必须是字符串` });
      }
      const input: EvolveReportInput = {
        point: body.point,
        fields: body.fields as Record<string, string>,
        ...(body.sessionId !== undefined ? { sessionId: body.sessionId as string } : {}),
        ...(body.taskId !== undefined ? { taskId: body.taskId as string } : {}),
        ...(body.cwd !== undefined ? { cwd: body.cwd as string } : {}),
        ...(body.jobId !== undefined ? { jobId: body.jobId as string } : {}),
      };
      try {
        const issue = evolve.reportIssue(input);
        if (!issue) return sendJson(res, 200, { ok: true, ignored: true });
        return sendJson(res, 200, { ok: true, issue });
      } catch (e) {
        return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (method === 'GET' && p.startsWith('/api/evolve/trace/')) {
      const id = decodeURIComponent(p.slice('/api/evolve/trace/'.length));
      const t = evolve.traceIssue(id);
      if (!t) throw new HttpError(404, '问题不存在');
      return sendJson(res, 200, { ...t, text: renderTrace(t) });
    }

    if (method === 'GET' && p === '/api/evolve/list') {
      const rawTarget = q.get('target');
      const target = rawTarget && rawTarget.trim() ? rawTarget.trim() : undefined;
      try {
        const rawPoint = q.get('point');
        return sendJson(res, 200, evolve.listForCli(target, rawPoint && rawPoint.trim() ? rawPoint.trim() : undefined));
      } catch (e) {
        if (e instanceof EvolveValidationError) return sendJson(res, 400, { error: e.message });
        throw e;
      }
    }

    if (method === 'POST' && p === '/api/evolve/apply') {
      const body = await readJson(req);
      try {
        const change = evolve.applyChanges(body as EvolveApplyInput);
        // skill 的字数 / 规则 / token 是软上限：已写入，超限项作为 warnings 返回
        const warnings = change.overLimits?.map((o) => `${o.item} 超出软上限：${o.actual} > ${o.limit}`);
        return sendJson(res, 200, { ok: true, change, ...(warnings?.length ? { warnings } : {}) });
      } catch (e) {
        if (e instanceof EvolveValidationError) {
          return sendJson(res, 400, { error: e.message, ...(e.details?.length ? { details: e.details } : {}) });
        }
        throw e;
      }
    }

    if (method === 'POST' && p === '/api/evolve/replay-result') {
      const body = await readJson(req);
      if (typeof body.changeId !== 'string' || !body.changeId.trim()) {
        return sendJson(res, 400, { error: '缺少 changeId' });
      }
      try {
        return sendJson(res, 200, { change: evolve.recordReplay(body.changeId.trim(), body.replay) });
      } catch (e) {
        if (e instanceof EvolveValidationError) return sendJson(res, 400, { error: e.message });
        throw e;
      }
    }

    if (method === 'POST' && p === '/api/evolve/revert') {
      const body = await readJson(req);
      if (typeof body.changeId !== 'string' || !body.changeId.trim()) {
        return sendJson(res, 400, { error: '缺少 changeId' });
      }
      try {
        evolve.revertChange(body.changeId.trim());
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        if (e instanceof EvolveValidationError) {
          return sendJson(res, 400, { error: e.message, ...(e.details?.length ? { details: e.details } : {}) });
        }
        throw e;
      }
    }

    if (method === 'POST' && p === '/api/evolve/resolve') {
      const body = await readJson(req);
      if (!Array.isArray(body.ids) || !body.ids.length || !body.ids.every((id: unknown) => typeof id === 'string' && id.trim().length > 0)) {
        return sendJson(res, 400, { error: '缺少有效的问题 id 列表（ids）' });
      }
      if (typeof body.commit !== 'string' || !body.commit.trim()) {
        return sendJson(res, 400, { error: '缺少 commit' });
      }
      try {
        const ids = (body.ids as string[]).map((id) => id.trim());
        const issues = evolve.resolveWithCommit(ids, body.commit.trim());
        return sendJson(res, 200, { ok: true, issues });
      } catch (e) {
        return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (method === 'POST' && p === '/api/evolve/triage') {
      const body = await readJson(req);
      const parseIds = (raw: unknown): string[] | null => {
        if (raw === undefined) return [];
        if (!Array.isArray(raw) || !raw.every((id: unknown) => typeof id === 'string' && id.trim().length > 0)) {
          return null;
        }
        return (raw as string[]).map((id) => id.trim());
      };
      const codeIds = parseIds(body.codeIds);
      if (codeIds === null) return sendJson(res, 400, { error: 'codeIds 必须是非空字符串数组' });
      const watchIds = parseIds(body.watchIds);
      if (watchIds === null) return sendJson(res, 400, { error: 'watchIds 必须是非空字符串数组' });
      if (!codeIds.length && !watchIds.length) {
        return sendJson(res, 400, { error: 'codeIds 和 watchIds 至少需要提供一项非空数组' });
      }
      try {
        const issues = evolve.triage({
          ...(codeIds.length ? { codeIds } : {}),
          ...(watchIds.length ? { watchIds } : {}),
        });
        return sendJson(res, 200, { ok: true, issues });
      } catch (e) {
        return sendJson(res, 400, {
          error: e instanceof Error ? e.message : String(e),
          ...(e instanceof IssueValidationError && e.details.length ? { details: e.details } : {}),
        });
      }
    }

    if (method === 'POST' && p === '/api/evolve/merge') {
      const body = await readJson(req);
      if (typeof body.file !== 'string' || !body.file.trim()) return sendJson(res, 400, { error: '缺少 file' });
      if (typeof body.content !== 'string') return sendJson(res, 400, { error: '缺少 content' });
      try {
        evolve.mergeUpstream(body.file.trim(), body.content);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, {
          error: e instanceof Error ? e.message : String(e),
          ...(e instanceof EvolveValidationError && e.details?.length ? { details: e.details } : {}),
        });
      }
    }

    if (method === 'POST' && p === '/api/evolve/promote') {
      const body = await readJson(req);
      if (body.growth !== undefined) {
        // { growth: '<对象目录>/<文件名>' }：用户层 growth 声明回写为出厂版本
        if (typeof body.growth !== 'string' || !body.growth.trim()) return sendJson(res, 400, { error: 'growth 必须是非空字符串' });
        try {
          evolve.promoteGrowth(body.growth.trim());
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (typeof body.file !== 'string' || !body.file.trim()) return sendJson(res, 400, { error: '缺少 file' });
      try {
        evolve.promote(body.file.trim());
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (method === 'GET' && p === '/api/evolve/changes') {
      return sendJson(res, 200, { changes: evolve.listChanges() });
    }

    if (method === 'GET' && p === '/api/evolve/memory') {
      return sendJson(res, 200, evolve.memoryView());
    }

    if (method === 'POST' && p === '/api/evolve/hello-event') {
      const input = normalizeHelloEvent(await readJson(req));
      if (typeof input === 'string') return sendJson(res, 400, { error: input });
      // check：索引超字数由服务端内部记 sys.index_overflow，不算查询事件
      if (input.cmd === 'check') evolve.reportIndexOverflow(input.wsKey, input.over ?? [], HELLO_INDEX_LIMIT, input.sessionId);
      else evolve.recordHelloEvent(input);
      return sendJson(res, 200, { ok: true });
    }

    // CLI 执行事件（agent 令牌可访问）：服务端判定 sys.*，CLI 不能直接上报
    if (method === 'POST' && p === '/api/evolve/cli-event') {
      const input = normalizeCliEvent(await readJson(req));
      if (typeof input === 'string') return sendJson(res, 400, { error: input });
      return sendJson(res, 200, { ok: true, recorded: evolve.recordCliEvent(input) });
    }

    if (method === 'GET' && p === '/api/evolve/metrics') {
      return sendJson(res, 200, await evolve.metrics(q.get('force') === '1'));
    }

    if (method === 'GET' && p === '/api/evolve/prompt-preview') {
      const view = (q.get('view') ?? '').trim();
      if (view === 'main') {
        const rawSid = q.get('sessionId');
        if (rawSid !== null && rawSid !== '' && !isSafe(rawSid)) {
          throw new HttpError(400, 'sessionId 不合法');
        }
        return sendJson(
          res,
          200,
          mainPromptPreview({ appPromptParts: (sid) => deps.manager.appPromptParts(sid) }, rawSid || null),
        );
      }
      if (view === 'sub') {
        const backend = (q.get('backend') ?? '').trim() || 'claude';
        if (!isDelegateBackendId(backend)) {
          throw new HttpError(400, `未知委派后端: ${backend}`);
        }
        const agent = (q.get('agent') ?? '').trim() || 'research';
        const configDir = deps.accounts?.activeDir?.() ?? baseClaudeHome();
        const agents = await listAllAgentsAsync({ configDir, cwd: '' });
        try {
          return sendJson(
            res,
            200,
            delegatePromptPreview(
              { listAgents: () => agents, evolveEnabled: () => evolve.enabled },
              backend,
              agent,
            ),
          );
        } catch (e) {
          if (e instanceof PromptPreviewError) throw new HttpError(400, e.message);
          throw e;
        }
      }
      if (view === 'pref') {
        return sendJson(res, 200, globalPreview());
      }
      throw new HttpError(400, 'view 必须是 main、sub 或 pref');
    }

    if (method === 'GET' && p === '/api/monitor/stats') {
      const rawSince = q.get('sinceMs');
      let sinceMs: number | undefined;
      if (rawSince !== null && rawSince !== '') {
        const n = Number(rawSince);
        if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'sinceMs 不合法');
        sinceMs = n;
      }
      return sendJson(res, 200, evolve.monitor.stats(sinceMs));
    }

    if (method === 'POST' && p === '/api/monitor/kill') {
      const body = await readJson(req);
      if (!Array.isArray(body.pids) || !body.pids.every((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0)) {
        throw new HttpError(400, 'pids 必须是正整数数组');
      }
      const killed = evolve.killOrphans(body.pids as number[]);
      return sendJson(res, 200, { ok: true, killed });
    }

    throw new HttpError(404, '未找到');
  }

  function collabPlatformOs(): string {
    if (process.platform === 'win32') return 'windows';
    if (process.platform === 'darwin') return 'macOS';
    if (process.platform === 'linux') return 'linux';
    return process.platform;
  }

  async function collabRoutes(req: IncomingMessage, res: ServerResponse, method: string, p: string, q: URLSearchParams): Promise<void> {
    if (method === 'GET' && p === '/api/collab/info') {
      const info: CollabInfo = {
        version: deps.version,
        machine: deps.collabPeers?.selfName() ?? (shortMachineName(os.hostname()) || 'local'),
        workspace: deps.store.collabWorkspace(),
        defaults: deps.store.state.defaults ?? { model: 'sonnet', effort: 'medium' },
        os: collabPlatformOs(),
        mailbox: 1,
        vault: 2,
      };
      return sendJson(res, 200, info);
    }
    if (method === 'POST' && p === '/api/collab/mail') {
      if (!deps.collabMailbox) throw new HttpError(404, '未找到');
      const raw = await readJson(req, 8 * 1024 * 1024);
      const env = parseMailEnvelope(raw);
      const scheduleEnv = !env && deps.scheduler ? parseScheduleEnvelope(raw) : null;
      const from = env?.from ?? scheduleEnv?.from;
      if (!from) throw new HttpError(400, '邮件格式无效');
      const allowed = await verifyMailSource(req.socket.remoteAddress, from, deps.collabPeers);
      if (!allowed) throw new HttpError(403, '来源机器 IP 校验未通过');
      if (env?.type.startsWith('vault.')) {
        if (!deps.vault) throw new HttpError(403, '未启用 vault 来源核对');
        const whoisOk = await deps.vault.verifyMailWhois(req.socket.remoteAddress);
        if (!whoisOk) throw new HttpError(403, 'vault 邮件来源 whois 核对未通过');
      }
      const out = scheduleEnv
        ? receiveScheduleEnvelope(deps.collabMailbox, scheduleEnv)
        : deps.collabMailbox.receive(env!);
      return sendJson(res, 200, out.dup ? { ok: true, dup: true } : { ok: true });
    }
    if (method === 'GET' && p === '/api/collab/peers') {
      const cp = deps.collabPeers;
      if (!cp) throw new HttpError(404, '未找到');
      if (q.get('refresh') === '1') await cp.refresh(true);
      const body: CollabPeersResponse = { self: cp.selfName(), peers: cp.list() };
      return sendJson(res, 200, body);
    }
    if (p === '/api/collab/settings') {
      if (method === 'GET') {
        return sendJson(res, 200, deps.store.getCollabSettings());
      }
      if (method === 'POST') {
        const body = await readJson(req);
        if (body.workspace === undefined || body.workspace === null || (typeof body.workspace === 'string' && body.workspace.trim() === '')) {
          return sendJson(res, 200, deps.store.setCollabSettings({}));
        }
        if (typeof body.workspace !== 'string') throw new HttpError(400, 'workspace 必须是字符串');
        const norm = normalizeDir(body.workspace.trim());
        let isDir = false;
        try {
          isDir = fs.statSync(norm).isDirectory();
        } catch { /* 不存在 */ }
        if (!isDir) throw new HttpError(400, `工作空间目录不存在: ${body.workspace}`);
        const saved: CollabSettings = deps.store.setCollabSettings({ workspace: norm });
        return sendJson(res, 200, saved);
      }
    }
    throw new HttpError(404, '未找到');
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET';
    const p = url.pathname;
    const q = url.searchParams;
    let m: RegExpExecArray | null;

    if (p === '/api/vm-policy') {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) throw new HttpError(403, '虚拟机策略仅限界面会话');
      const vm = deps.vmPolicy;
      if (!vm) throw new HttpError(503, '虚拟机策略不可用');
      if (method === 'PUT') {
        const { idleMinutes, resident, ...rest } = await readJson(req, 4096, true);
        if (Object.keys(rest).length || typeof resident !== 'boolean' || typeof idleMinutes !== 'number' || !Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 1440) {
          throw new HttpError(400, '请指定常驻策略和 1 至 1440 的整数分钟数');
        }
        await vm.setPolicy({ idleMinutes, resident });
      } else if (method === 'GET') await vm.refreshPolicy?.();
      else throw new HttpError(405, '请求方法不支持');
      return sendJson(res, 200, { ...vm.policy(), activeUses: vm.activeUses() } satisfies import('@cosyee/shared').VmPolicyView);
    }
    if (p === '/api/features') {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '功能开关仅限界面会话');
      }
      if (!deps.features) throw new HttpError(404, '未找到');
      if (method !== 'GET' && method !== 'PUT') throw new HttpError(405, '请求方法不支持');
      return sendJson(res, 200, await deps.features(method === 'PUT' ? await readJson(req, 4096, true) : undefined));
    }
    if ((p === '/api/engines' && q.get('v') === '2') || p.startsWith('/api/engines/') || p.startsWith('/api/engine/sessions/')) {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '引擎管理仅限界面会话');
      }
      if (!deps.engineApi) throw new HttpError(404, '未找到');
      const { engineRoute } = await import('./engine/consumers/routes.js');
      const reply = await engineRoute(deps.engineApi, method, url, () => readJson(req, BODY_LIMIT, true));
      if (!reply) throw new HttpError(404, '未找到');
      return sendJson(res, reply.status, reply.body);
    }
    if (Object.values(TOPOLOGY_ROUTES).some(path => path === p)) {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '虚拟机与网络仅限界面会话');
      }
      if (!deps.topology) throw new HttpError(503, '虚拟机与网络不可用');
      const result = await deps.topology.handle(method, p, method === 'POST' ? await readJson(req, BODY_LIMIT, true) : undefined);
      return sendJson(res, result.status, result.body);
    }
    if (p === '/api/tool-results/settings' || p === '/api/tool-results/stats') {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '仅允许界面会话访问大结果设置');
      }
      const { toolResults } = deps;
      if (!toolResults) throw new HttpError(404, '大结果截短未启用');
      if (p.endsWith('/stats')) {
        if (method !== 'GET') throw new HttpError(405, '不支持的方法');
        const days = Number(q.get('days') ?? 30);
        if (!Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(400, 'days 须为 1 到 365 的整数');
        return sendJson(res, 200, toolResults.stats(days));
      }
      if (method === 'GET') return sendJson(res, 200, toolResults.settings());
      if (method !== 'PUT') throw new HttpError(405, '不支持的方法');
      const patch = parsePatch(await readJson(req));
      if (!patch) throw new HttpError(400, '设置不合法');
      return sendJson(res, 200, toolResults.setSettings(patch));
    }
    if (p.startsWith('/api/observability/')) {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '观测仅限界面会话');
      }
      const host = deps.observability;
      if (method === 'GET' && p === '/api/observability/status') return sendJson(res, 200, { enabled: !!host });
      const overview = p === '/api/observability/overview';
      const history = p === '/api/observability/history';
      const readOverview = overview && method === 'GET';
      if (!host || (!readOverview && method !== 'POST') || (!overview && !history && p !== '/api/observability/action')) throw new HttpError(404, '未找到');
      if (readOverview && (q.size > 1 || (q.size && !/^\d+$/.test(q.get('cursor') ?? '')))) throw new HttpError(400, '观测参数无效');
      const body = readOverview ? { cursor: Number(q.get('cursor') ?? 0) } : await readJson(req, 16384, true);
      if (overview ? Object.keys(body).some(k => k !== 'cursor') ||
        (body.cursor !== undefined && (!Number.isSafeInteger(body.cursor) || body.cursor < 0)) :
        history ? !validHistory(body) : Object.keys(body).length !== 1 || !validAction(body.action)) throw new HttpError(400, '观测参数无效');
      try {
        return sendJson(res, 200, await (overview ? host.overview(body.cursor) :
          validHistory(body) ? host.history(body) : host.action(body.action)));
      } catch (error) {
        if (error instanceof Error && error.message === 'denied') throw new HttpError(403, '无权访问');
        if (error instanceof Error && error.message === 'invalid request') throw new HttpError(400, '观测参数无效');
        throw new HttpError(503, '观测暂不可用');
      }
    }
    if (p.startsWith('/api/capabilities/') || p === '/api/decision-engine' || p.startsWith('/api/decision-engine/')) {
      const value = await capabilityRoute(req, res, {
        resource:p, method, manager:deps.manager, vault:deps.vault, local:fromLocal(req),
        workspace:sessionCwd, body:()=>readJson(req,1024*1024),
      });
      return sendJson(res,200,value);
    }
    if ((p === '/api/skills' || p.startsWith('/api/skills/')) && req.headers['x-cosyee-agent-token'] !== undefined) {
      throw new HttpError(403,'技能管理仅限界面会话');
    }

    if (deps.tabsExt && (p === '/api/tabs/extension' || p.startsWith('/api/tabs/extension/'))) {
      // 不受保险箱是否启用影响；安装与打开文件夹都落在服务器桌面上，只允许本机
      const loc = deps.tabsExt;
      const local = fromLocal(req);
      if (method === 'GET' && p === '/api/tabs/extension') return sendJson(res, 200, extStatus(loc, local));
      const op = method === 'POST' ? p.slice('/api/tabs/extension/'.length) : '';
      if (op !== 'install' && op !== 'open') throw new HttpError(404, '未找到');
      if (!local) throw new HttpError(403, '只能在 Cosyee 所在的电脑上操作');
      try {
        if (op === 'install' || !extStatus(loc, local).installed) installExt(loc);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      if (op === 'open') (loc.open ?? openFolder)(loc.dir);
      return sendJson(res, 200, extStatus(loc, local));
    }

    if (deps.tabs && p.startsWith('/api/tabs/')) {
      return handleTabsRoute(deps.tabs, req, res, url, readJson, sendJson);
    }

    if (method === 'GET' && p === '/api/bootstrap') {
      const b: Bootstrap = {
        version: deps.version,
        platform: process.platform,
        homeDir: os.homedir(),
        supportsMixedPick: supportsMixed,
        defaults: deps.store.state.defaults ?? { model: 'sonnet', effort: 'medium' },
        accountConfigs: deps.store.state.accountConfigs ?? {},
        engineConfigs: deps.store.state.engineConfigs ?? {},
        lastDraftEngine: deps.store.state.lastDraftEngine ?? 'claude',
        lastDraftAccount: deps.store.state.lastDraftAccount ?? null,
        lastDraftAccounts: deps.store.state.lastDraftAccounts ?? {},
        remote: !fromLocal(req),
        httpsUrl: deps.httpsUrl?.() ?? null,
        promptCountdown: deps.store.getPromptCountdown(),
      };
      if (b.remote) b.supportsMixedPick = true; // 远程用网页版选择窗口，文件和文件夹可以一起选
      return sendJson(res, 200, b);
    }

    // 桌面版退出前询问：有几个会话正在执行
    if (method === 'GET' && p === '/api/running') return sendJson(res, 200, { count: deps.manager.runningCount() });

    if (method === 'GET' && p === '/api/prompt-countdown') {
      return sendJson(res, 200, deps.store.getPromptCountdown());
    }
    if (method === 'POST' && p === '/api/prompt-countdown') {
      const body = await readJson(req);
      const next = deps.store.setPromptCountdown(body as Partial<PromptCountdownSettings>);
      deps.manager.notifyPromptCountdown(next);
      return sendJson(res, 200, next);
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/notes\/([1-9]\d{0,8})$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafeId(id)) throw new HttpError(400, 'sessionId 不合法');
      return sendJson(res, 200, { text: deps.manager.noteDetail(id, m[2]!) });
    }
    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/decisions$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafeId(id)) throw new HttpError(400, 'sessionId 不合法');
      return sendJson(res, 200, { items: deps.manager.decisionsOf(id) });
    }
    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/decisions\/archive$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafeId(id)) throw new HttpError(400, 'sessionId 不合法');
      return sendJson(res, 200, deps.manager.decisionArchiveOf(id));
    }

    if (method === 'GET' && p === '/api/auxiliary/config') {
      return sendJson(res, 200, auxiliaryState());
    }
    if (method === 'POST' && p === '/api/auxiliary/config') {
      const body = await readJson(req);
      const clean = sanitizeAuxiliaryConfig(body);
      if (!clean) throw new HttpError(400, '辅助模型设置不合法');
      const saved = deps.store.setAuxiliaryConfig(clean);
      deps.translate?.applyConfig(saved.translate);
      return sendJson(res, 200, auxiliaryState());
    }

    if (p === '/api/translate' || /^\/api\/sessions\/[^/]+\/translations\/[^/]+$/.test(p)) {
      return translateRoutes(req, res, method, p);
    }

    if (p.startsWith('/api/speech/') || p === '/api/tts' || p.startsWith('/api/tts/') || p === '/api/stt') {
      return speechRoutes(req, res, method, p, q);
    }

    if (p.startsWith('/api/video/')) {
      return videoRoutes(req, res, method, p, q);
    }

    if (method === 'POST' && (p === '/api/sketch/check' || p === '/api/sketch/svg')) {
      const body = await readJson(req);
      if (typeof body.src !== 'string') return sendJson(res, 400, { error: '缺少 src' });
      if (body.src.length > 64_000) return sendJson(res, 413, { error: '草图源码过长' });
      return sendJson(res, 200, p === '/api/sketch/check' ? checkSketch(body.src) : sketchToSvg(body.src));
    }

    if (p.startsWith('/api/evolve/') || p.startsWith('/api/monitor/')) {
      return evolveRoutes(req, res, method, p, q);
    }

    if (p.startsWith('/api/proxy/')) {
      const px = deps.proxy;
      if (!px) throw new HttpError(404, '未找到');
      // 客户端更新 / 下载经服务端代下载（GitHub 白名单主机，流式转发）
      if (method === 'GET' && p === '/api/proxy/fetch') return handleProxyFetch(req, res, url);
      if (method === 'GET' && p === '/api/proxy/status') return sendJson(res, 200, px.status());
      if (method === 'GET' && p === '/api/proxy/monitor') return sendJson(res, 200, px.monitor.view());
      if (method === 'POST' && p === '/api/proxy/monitor/handle') {
        const { id, action } = await readJson(req);
        if (typeof id !== 'string' || !id.trim() || (action !== 'ignore' && action !== 'direct')) {
          throw new HttpError(400, '需要事件 id 和有效的处理方式');
        }
        return sendJson(res, 200, px.monitor.handle(id, action));
      }
      if (method === 'POST' && p === '/api/proxy/monitor/clear') return sendJson(res, 200, px.monitor.clear());
      if (method === 'GET' && p === '/api/proxy/selfcheck') return sendJson(res, 200, px.lastCheck);
      if (method === 'POST' && p === '/api/proxy/selfcheck') {
        const profile = deps.browser?.status().profiles.find(profile => profile.running);
        const ws = profile && deps.browser?.session(profile.id).chrome.wsEndpoint();
        return sendJson(res, 200, await px.check(ws ?? undefined));
      }
      if (method === 'GET' && p === '/api/proxy/settings') return sendJson(res, 200, px.getSettings());
      if (method === 'POST' && p === '/api/proxy/settings') {
        const body = await readJson(req);
        try {
          return sendJson(res, 200, await px.updateWithStatus(body));
        } catch (e) {
          throw new HttpError(400, e instanceof Error ? e.message : String(e));
        }
      }
      if (method === 'GET' && p === '/api/proxy/rules') return sendJson(res, 200, px.rules.view());
      if (method === 'POST' && p === '/api/proxy/rules/update') {
        try {
          await px.rules.update({ manual: true });
          return sendJson(res, 200, px.rules.view());
        } catch (e) {
          throw new HttpError(400, e instanceof Error ? e.message : String(e));
        }
      }
      if (method === 'POST' && p === '/api/proxy/exit/refresh') {
        await px.refreshExit();
        return sendJson(res, 200, px.status());
      }
      // 内置内核：订阅、节点、测延迟、内核下载；业务错误一律 400，返回最新视图
      const kernelOp = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (e) {
          throw new HttpError(400, e instanceof Error ? e.message : String(e));
        }
        return sendJson(res, 200, px.kernelView());
      };
      if (method === 'GET' && p === '/api/proxy/kernel') return sendJson(res, 200, px.kernelView());
      if (method === 'POST' && p === '/api/proxy/subscriptions') {
        const body = await readJson(req);
        return kernelOp(() =>
          px.kernel.addSubscription({
            allowDirect: body.allowDirect === true,
            name: typeof body.name === 'string' ? body.name : undefined,
            url: typeof body.url === 'string' ? body.url : undefined,
            content: typeof body.content === 'string' ? body.content : undefined,
            kind: body.kind === 'mihomo' || body.kind === 'xray' ? body.kind : 'auto',
          }),
        );
      }
      const subM = /^\/api\/proxy\/subscriptions\/([\w-]+)(\/update)?$/.exec(p);
      if (subM) {
        const id = subM[1]!;
        if (method === 'POST' && subM[2]) {
          const allowDirect = (await readJson(req)).allowDirect === true;
          return kernelOp(() => px.kernel.updateSubscription(id, false, allowDirect));
        }
        if (method === 'PATCH' && !subM[2]) {
          const body = await readJson(req);
          return kernelOp(() => px.kernel.patchSubscription(id, { name: body.name, kind: body.kind }));
        }
        if (method === 'DELETE' && !subM[2]) return kernelOp(() => px.kernel.removeSubscription(id));
      }
      if (method === 'POST' && p === '/api/proxy/nodes/select') {
        const body = await readJson(req);
        if (typeof body.id !== 'string') throw new HttpError(400, '缺少节点 id');
        return kernelOp(() => px.kernel.select(body.id as string));
      }
      if (method === 'POST' && p === '/api/proxy/nodes/test') {
        const body = await readJson(req);
        const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown): x is string => typeof x === 'string') : undefined;
        return kernelOp(() => px.kernel.testDelays(ids));
      }
      const instM = /^\/api\/proxy\/kernels\/(mihomo|xray)\/install$/.exec(p);
      if (method === 'POST' && instM) {
        const allowDirect = (await readJson(req)).allowDirect === true;
        const kind = instM[1] as 'mihomo' | 'xray';
        return kernelOp(async () => {
          await px.kernel.installs[kind].install(() => px.kernel.procs[kind].stop(), allowDirect);
          await px.kernel.apply();
        });
      }
      throw new HttpError(404, '未找到');
    }

    if (p.startsWith('/api/tailnet/') || p === '/api/toolkit/agent/tailnet-cred') return tailnetRoutes(req, res, method, p, q);
    const schedulePrefix = [UI_SCHEDULE_PREFIX, TOOLKIT_SCHEDULE_PREFIX].find((prefix) => p.startsWith(prefix + '/'));
    if (schedulePrefix) {
      const result = await scheduleRoutes({
        service: deps.scheduler, method, path: p.slice(schedulePrefix.length), query: q,
        body: () => readJson(req), toolkit: schedulePrefix === TOOLKIT_SCHEDULE_PREFIX,
      });
      // toolkit CLI 的 callApi 只认 {ok, data} / {ok:false, error} 信封；面板直接用业务对象
      if (schedulePrefix === TOOLKIT_SCHEDULE_PREFIX) {
        const ok = result.status >= 200 && result.status < 300;
        return sendJson(res, result.status, ok ? { ok: true, data: result.body } : { ok: false, ...(result.body as object) });
      }
      return sendJson(res, result.status, result.body);
    }
    if (p.startsWith('/api/android/')) {
      return androidRoutes({ req, res, method, p, q, android: deps.android, bindHost: deps.host ?? '127.0.0.1', local: fromLocal(req), readJson, sendJson });
    }
    if (p.startsWith('/api/transfer/')) return transferRoutes(req, res, method, p, q);
    if (p.startsWith('/api/remote/')) return remoteRoutes(req, res, method, p);
    if (p.startsWith('/api/collab/')) return collabRoutes(req, res, method, p, q);
    if (p === '/api/design' || p.startsWith('/api/design/')) return designRoutes(req, res, method, p, q);

    if (PACK_AGENT_PREFIXES.some((prefix) => p.startsWith(prefix))) {
      const r = await packRoutes({ method, pathname: p, query: q, body: () => readJson(req) });
      if (r) return sendJson(res, r.status, r.body);
    }

    // 客户端「停止本地服务」：只认本机回环来的请求（Tailscale 模式下 tailnet 设备不能关掉服务）
    if (method === 'POST' && p === '/api/shutdown' && deps.onShutdown) {
      if (!fromLocal(req)) return sendJson(res, 403, { error: '只能从本机停止服务' });
      sendJson(res, 200, { ok: true });
      setImmediate(deps.onShutdown);
      return;
    }

    if (method === 'GET' && p === '/api/workspaces') return sendJson(res, 200, deps.workspaces.list());

    if (method === 'POST' && p === '/api/workspaces/pick') {
      onlyLocal(req);
      const items = await runPick(res, lock, { mode: 'folders', title: '选择工作空间文件夹' });
      const first = items.find((i) => i.kind === 'folder');
      if (!first) return sendJson(res, 200, { workspace: null });
      const ws = deps.workspaces.add(first.path);
      deps.workspaces.setCurrent(ws.path);
      return sendJson(res, 200, { workspace: ws });
    }

    // 网页版选择窗口选出的工作空间文件夹（远程连接）
    if (method === 'POST' && p === '/api/workspaces/open') {
      const dir = await statFolder((await readJson(req)).path);
      const ws = deps.workspaces.add(dir);
      deps.workspaces.setCurrent(ws.path);
      return sendJson(res, 200, { workspace: ws });
    }

    if (method === 'POST' && p === '/api/workspaces/current') {
      const body = await readJson(req);
      if (typeof body.path !== 'string' || !body.path) throw new HttpError(400, '缺少 path');
      deps.workspaces.setCurrent(body.path);
      return sendJson(res, 200, { ok: true });
    }

    // 以下三个只接受已在工作空间列表里的路径；整个操作只改 Cosyee 自己的列表，不会动磁盘上的文件
    if (method === 'POST' && p === '/api/workspaces/top') {
      deps.workspaces.moveToTop(needPath(await readJson(req)));
      return sendJson(res, 200, deps.workspaces.list());
    }

    if (method === 'POST' && p === '/api/workspaces/remove') {
      deps.workspaces.remove(needPath(await readJson(req)));
      return sendJson(res, 200, deps.workspaces.list());
    }

    if (method === 'POST' && p === '/api/workspaces/reveal') {
      onlyLocal(req);
      const ws = deps.workspaces.find(needPath(await readJson(req)));
      if (!ws) throw new HttpError(404, '工作空间不在列表里');
      if (!revealFolder(ws.path, deps.spawner ?? defaultSpawner)) throw new HttpError(404, '文件夹不存在');
      return sendJson(res, 200, { ok: true });
    }

    // 置顶：所有工作空间的置顶会话（手动在前，自动在后）；文件已不存在 / 没有消息的置顶项不返回。
    // 例外：正在执行的会话即使记录文件还没写出来（新会话的第一轮）也返回占位行，否则自动置顶后要等这一轮结束才出现
    if (method === 'GET' && p === '/api/pins') {
      const rows = await Promise.all(deps.pins.list().map(async (e) =>
        (await deps.sessions.get(e.id, e.cwd)) ?? (deps.pins.isRunning(e.id) ? deps.sessions.placeholder(e.id, e.cwd) : null)));
      return sendJson(res, 200, rows.filter((r): r is SessionSummary => r !== null));
    }

    if (method === 'GET' && p === '/api/deleted') return sendJson(res, 200, deps.trash.list());

    // 批量删除只从这个工作空间中的指定会话出发，来源允许跨工作空间。
    const findTrashOrigin = async (id: string, fromCwd: string) => {
      const cwd = await deps.manager.cwdOfSession(id) ?? fromCwd;
      return deps.sessions.get(id, cwd);
    };
    const isGhostSession = async (id: string, cwd?: string): Promise<boolean> => {
      if (deps.trash.isDeleted(id)) return false;
      if (deps.manager.hasLiveRunner?.(id)) return false;
      if (deps.manager.isDraft?.(id)) return false;
      if (!deps.store.hasSessionState(id) && !deps.sessionStore?.has(id)) return false;
      return !(await deps.sessions.locate(id, cwd));
    };
    const clearGhostSession = (id: string, notify: boolean): void => {
      if (deps.manager.forgetSession) {
        deps.manager.forgetSession(id, { notify, ghost: true });
      } else {
        deps.sessionStore?.remove(id);
        deps.store.clearSessionState(id);
        deps.pins.clear(id);
        if (notify) deps.manager.notifySidebar();
      }
    };
    if (method === 'POST' && (p === '/api/sessions/delete-many' || p === '/api/sessions/delete-preview')) {
      const body = await readJson(req);
      const cwd = needCwd(body.cwd);
      const ids = needIds(body.ids);
      const selected = new Set(ids);
      const rows = p === '/api/sessions/delete-preview' && body.single === true && ids.length === 1
        ? [await deps.sessions.get(ids[0]!, cwd)].filter((r): r is SessionSummary => r !== null)
        : (await deps.sessions.list(cwd)).filter((r) => selected.has(r.id));
      // 自我优化阶段会话是隐藏会话，list() 不返回；侧栏「自我优化」组头批量删除时按 id 单独取
      const found = new Set(rows.map((r) => r.id));
      for (const id of ids) {
        if (found.has(id) || !deps.store.getSkillOptSession(id)) continue;
        const row = await deps.sessions.get(id, cwd);
        if (row) rows.push(row);
      }
      const exclude = new Set(body.excludeOrigins === undefined ? [] : needIds(body.excludeOrigins));
      const origins = await deps.trash.loadOrigins(rows, findTrashOrigin, exclude);
      if (p === '/api/sessions/delete-preview') {
        return sendJson(res, 200, { related: deps.trash.relatedDeleteCount(rows, origins, exclude) });
      }
      const r = deps.trash.softDeleteMany(rows, origins, exclude);
      const deletedIds = [...r.deleted];
      const handled = new Set([...rows.map((row) => row.id), ...deletedIds, ...r.skipped]);
      for (const id of ids) {
        if (handled.has(id)) continue;
        if (await isGhostSession(id, cwd)) {
          clearGhostSession(id, false);
          deletedIds.push(id);
          handled.add(id);
        }
      }
      if (deletedIds.length) deps.manager.notifySidebar();
      return sendJson(res, 200, { deleted: deletedIds.length, skipped: r.skipped.length, deletedIds });
    }

    if (method === 'POST' && p === '/api/deleted/restore') {
      const restored = deps.trash.restoreMany(needIds((await readJson(req)).ids));
      if (restored.length) deps.manager.notifySidebar();
      return sendJson(res, 200, { restored: restored.length });
    }

    if (method === 'POST' && p === '/api/deleted/purge') {
      const r = await deps.trash.purgeMany(
        needIds((await readJson(req)).ids),
        (sid, cwd) => deps.sessions.locate(sid, cwd),
        (sid) => deps.manager.forgetSession?.(sid, { notify: false }),
      );
      if (r.purged.length) deps.manager.notifySidebar();
      return sendJson(res, 200, { purged: r.purged.length, failed: r.failed.length, error: r.failed[0]?.error ?? null });
    }

    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/(pin|unpin|delete|restore|purge)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const action = m[2]!;
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const body = await readJson(req);
      if (action === 'unpin') {
        deps.pins.unpin(id);
      } else if (action === 'restore') {
        deps.trash.restore(id);
      } else if (action === 'purge') {
        let changed = false;
        try {
          await deps.trash.purge(id, (sid, cwd) => deps.sessions.locate(sid, cwd), (sid) => {
            changed = true;
            deps.manager.forgetSession?.(sid, { notify: false });
          });
        } finally {
          if (changed) deps.manager.notifySidebar();
        }
        return sendJson(res, 200, { ok: true });
      } else {
        const cwd = needCwd(body.cwd);
        const row = await deps.sessions.get(id, cwd);
        if (!row) {
          if (action === 'delete' && await isGhostSession(id, cwd)) {
            clearGhostSession(id, true);
            return sendJson(res, 200, { ok: true, deletedIds: [id] });
          }
          throw new HttpError(404, '会话不存在');
        }
        if (action === 'pin') deps.pins.pin(id, cwd);
        else {
          const origins = await deps.trash.loadOrigins([row], findTrashOrigin);
          const deletedIds = deps.trash.softDelete(id, cwd, row.title, origins);
          deps.manager.notifySidebar();
          return sendJson(res, 200, { ok: true, deletedIds });
        }
      }
      deps.manager.notifySidebar();
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && p === '/api/engines') {
      const account = q.get('account') ?? undefined;
      const refresh = q.get('refresh') === '1';
      const engines = q.getAll('engine');
      if (refresh && (!engines.length || engines.includes('pi'))) requirePiModelSession(req);
      if (!engines.length) return sendJson(res, 200, await deps.manager.engineList(account, refresh));
      if (engines.length !== 1 || !isMainEngineId(engines[0])) throw new HttpError(400, 'engine 不合法');
      return sendJson(res, 200, await deps.manager.engineList(account, refresh, engines[0]));
    }
    if (method === 'POST' && p === '/api/sessions') {
      const body = await readJson(req);
      const cwd = needCwd(body.cwd);
      const sessionId = randomUUID();
      const engine = body.engine ?? body.config?.engine ?? 'claude';
      const defaults = deps.store.state.engineConfigs?.[engine + ':' + (body.account ?? '')] ?? deps.store.state.engineConfigs?.[engine + ':'];
      const config = { ...(engine === 'claude' ? deps.store.state.defaults : defaults), ...(body.config ?? {}), engine };
      try {
        if (config.engine === 'codex' || config.engine === 'codebuddy' || config.engine === 'dsh' || config.engine === 'kirocli') {
          await deps.manager.validateEngineModels(config.engine, [{ account: body.account, model: config.model }]);
        }
        if (config.engine === 'pi') await deps.manager.engineList(body.account, false, 'pi');
        deps.manager.createDraft(sessionId, cwd, config, body.account);
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      return sendJson(res, 200, { sessionId, cwd, config });
    }
    if (method === 'GET' && p === '/api/sessions') return sendJson(res, 200, await deps.sessions.list(needCwd(q.get('cwd'))));

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/history$/.exec(p))) {
      const parsePosInt = (v: string | null): number | undefined => {
        if (!v) return undefined;
        const n = Number(v);
        return Number.isInteger(n) && n > 0 ? n : undefined;
      };
      const turnsRaw = q.get('turns');
      const turns: number | 'all' | undefined = turnsRaw === 'all' ? 'all' : parsePosInt(turnsRaw);
      const limit = parsePosInt(q.get('limit'));
      const before = parsePosInt(q.get('before'));
      const locate = q.get('locate') || undefined;
      const pageOpts = turns !== undefined || limit !== undefined || before !== undefined || locate ? { turns, limit, before, locate } : undefined;
      const id = decodeURIComponent(m[1]!);
      try {
        return sendJsonMaybeGzip(req, res, 200, await deps.sessions.historyVersioned(id, needCwd(q.get('cwd')), q.get('since'), pageOpts));
      } catch (e) {
        // 刚新建的会话（如 Skill 阶段会话直接接进右栏）进程已起但会话文件还没写出来：按空历史返回，内容随实时事件到达
        if (e instanceof HttpError && e.status === 404 && deps.manager.hasLiveRunner?.(id)) return sendJson(res, 200, { entries: [] });
        throw e;
      }
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/detail$/.exec(p))) {
      return sendJson(res, 200, await deps.sessions.detail(decodeURIComponent(m[1]!), needCwd(q.get('cwd')), { full: q.get('full') === '1' }));
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/system-prompt$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const loc = await deps.sessions.locate(id, needCwd(q.get('cwd')));
      return sendJson(res, 200, await mainSystemPromptView(loc?.file ?? null, deps.manager.appPromptParts(id)));
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/browser-cards$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafeId(id)) throw new HttpError(400, 'sessionId 不合法');
      return sendJson(res, 200, { cards: deps.browserCards?.list(id) ?? [] });
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/subagent\/([^/]+)\/system-prompt$/.exec(p))) {
      const ev = await deps.delegatePromptOf?.(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!));
      return sendJson(res, 200, delegateSystemPromptView(ev ? [ev] : null));
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/subagent\/([^/]+)$/.exec(p))) {
      const entries = await deps.sessions.subagent(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!), needCwd(q.get('cwd')));
      return sendJsonMaybeGzip(req, res, 200, { entries });
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/subagent-costs$/.exec(p))) {
      const items = await deps.sessions.subagentCosts(decodeURIComponent(m[1]!), needCwd(q.get('cwd')), deps.pricing.table());
      return sendJsonMaybeGzip(req, res, 200, { items });
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/activity$/.exec(p))) {
      return sendJsonMaybeGzip(req, res, 200, await sessionActivity.get(decodeURIComponent(m[1]!), needCwd(q.get('cwd'))));
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/usage\/by-account$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const requests = await ledgerRead(deps.ledger?.sessionRequests(id)) ?? [];
      const switches = deps.manager.accountSwitchLog(id);
      const segments = buildAccountUsageSegments(requests, switches, deps.pricing.table());
      return sendJson(res, 200, { segments });
    }

    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/usage$/.exec(p))) {
      const usage = await deps.sessions.usage(decodeURIComponent(m[1]!), needCwd(q.get('cwd')));
      return sendJsonMaybeGzip(req, res, 200, usage);
    }

    // 新会话草稿选执行账号：立即固定并用该账号重新预热，返回新进程的上下文
    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/draft-account$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const body = await readJson(req);
      if (typeof body.cwd !== 'string' || !body.cwd) throw new HttpError(400, '缺少 cwd');
      const account = body.account === null ? null : typeof body.account === 'string' && body.account ? body.account : undefined;
      if (account === undefined) throw new HttpError(400, 'account 不合法');
      const ctx = await deps.manager.setDraftAccount(id, body.cwd, account);
      // 记住上次新会话选的账号（清掉选择 = 下次回落新会话默认账号）
      if ((deps.manager.engineIdOf?.(id) ?? 'claude') === 'claude') deps.store.setLastDraftAccount(account);
      return sendJson(res, 200, ctx);
    }

    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/account$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      if (!deps.accounts) throw new HttpError(404, '未找到');
      const body = await readJson(req);
      if (typeof body.account !== 'string' || !body.account) throw new HttpError(400, '缺少 account');
      const force = body.force === true;
      if (body.run !== undefined && typeof body.run !== 'boolean') throw new HttpError(400, 'run 不合法');
      if (body.model !== undefined && (typeof body.model !== 'string' || !body.model)) throw new HttpError(400, 'model 不合法');
      if (body.effort !== undefined && typeof body.effort !== 'string') throw new HttpError(400, 'effort 不合法');
      if (body.model !== undefined || body.effort !== undefined) {
        // 只给 effort 不给 model 时按会话当前模型校验强度（不允许空强度字符串）
        try {
          // 按会话绑定的引擎校验（无绑定 = claude，行为同原 validateConfig）
          const engine = deps.manager.engineIdOf(id);
          const current = deps.manager.sessionConfigOf(id);
          const model = body.model ?? current?.model ?? 'sonnet';
          const effort = body.effort ?? current?.effort ?? defaultMainEffort(engine);
          if (engine !== 'claude') {
            await deps.manager.validateEngineModels(engine, [{
              account: body.account,
              model,
              ...(typeof body.effort === 'string' ? { effort: body.effort as Effort } : {}),
            }]);
          }
          validateEngineConfig(engine, { model, effort: effort as Effort });
        } catch (e) {
          throw new HttpError(400, e instanceof Error ? e.message : String(e));
        }
      }
      const switchOpts = {
        force,
        ...(body.run === true ? { run: true } : {}),
        ...(typeof body.model === 'string' ? { model: body.model } : {}),
        ...(typeof body.effort === 'string' ? { effort: body.effort as Effort } : {}),
      };

      if (deps.manager.isQuotaCompactActive(id)) throw new HttpError(409, '会话正在压缩并切回原账号');
      const pending = deps.manager.pendingAccountSwitch(id);
      if (pending) {
        if (pending.to !== body.account) return sendJson(res, 409, { error: '该会话正在切换账号' });
        if (force) deps.manager.forceSessionSwitch(id);
        return sendJson(res, 202, { ok: true, pending: true });
      }

      const hasSession =
        deps.manager.listActiveSessions().some((s) => s.id === id) || (await deps.sessions.findCwd(id)) !== null;
      if (!hasSession) return sendJson(res, 404, { error: '会话不存在' });

      // 同步校验（目标账号可用 / 模型在目标账号可用 / run 只在有停止记录且没在执行时允许），失败时不进入异步分支
      const valid = deps.manager.validateAccountSwitch(id, body.account, switchOpts);
      if (!valid.ok) return sendJson(res, valid.code, { error: valid.error });

      const curAccount = deps.manager.runnerAccount(id) ?? deps.accounts.resolve(id).id;
      // 同账号（只改绑定 / 配置）或 wait: true（计划卡「换账号执行」要在切完后再批准）：等完成再返回
      if (curAccount === body.account || body.wait === true) {
        const r = await deps.manager.switchSessionAccount(id, body.account, switchOpts);
        if (!r.ok) return sendJson(res, r.code, { error: r.error });
        deps.manager.notifySidebar();
        return sendJson(res, 200, { ok: true });
      }

      void deps.manager.switchSessionAccount(id, body.account, switchOpts).catch(() => {});
      return sendJson(res, 202, { ok: true, pending: true });
    }

    if (method === 'DELETE' && (m = /^\/api\/sessions\/([^/]+)\/account$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const cancelled = deps.manager.cancelSessionSwitch(id);
      return sendJson(res, 200, { ok: true, cancelled });
    }

    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/account\/force$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const forced = deps.manager.forceSessionSwitch(id);
      return sendJson(res, 200, { ok: true, forced });
    }

    // 「交给新会话」的设置记忆：key = 原会话交接前的账号 id，前端按当前账号取用
    if (method === 'GET' && p === '/api/handoff-prefs') return sendJson(res, 200, deps.store.state.handoffPrefs ?? {});
    // 保存某原账号的交接设置（停止提示条「设置」：只保存，到点交接时使用，不立即执行）
    if (method === 'PUT' && (m = /^\/api\/handoff-prefs\/([^/]+)$/.exec(p))) {
      const account = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      const engine = body.engine ?? 'claude';
      if (!isMainEngineId(engine)) throw new HttpError(400, 'engine 不合法');
      const organize = parseHandoffChoice(body.organize, 'organize', engine);
      const target = parseHandoffChoice(body.target, 'target', engine);
      const known = (aid: string, e: typeof engine) => {
        // Kiro 账号记在 Claude 账号表里
        const accounts = e === 'claude' || e === 'kirocli' ? deps.store.state.accounts : deps.store.state[`${e}Accounts` as const];
        return aid === 'default' || accounts.list.some(a => a.id === aid);
      };
      if (!known(account, engine) || !known(organize.account, engine) || !known(target.account, target.engine ?? engine)) {
        throw new HttpError(400, '账号不存在');
      }
      await validateHandoffModels(deps.manager, engine, organize, target);
      deps.store.setHandoffPref(handoffPrefKey(engine, account), { organize, target });
      return sendJson(res, 200, { ok: true });
    }

    // 整理后交给新会话：校验通过后原会话切到整理账号 / 模型并注入交接指令，原会话用 session_send 新建会话（带上新会话设置）
    if ((method === 'POST' || method === 'DELETE') && (m = /^\/api\/sessions\/([^/]+)\/handoff$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      if (!deps.accounts) throw new HttpError(404, '未找到');
      if (method === 'DELETE') return sendJson(res, 200, { ok: true, cancelled: deps.manager.cancelHandoff(id) });
      const body = await readJson(req);
      const engine = deps.manager.engineIdOf(id);
      const organize = parseHandoffChoice(body.organize, 'organize', engine);
      const target = parseHandoffChoice(body.target, 'target', engine);
      // Manager 先冻结委派，再加载并校验对应账号的模型表。
      const r = await deps.manager.startHandoff(id, { organize, target });
      if (!r.ok) return sendJson(res, r.code, { error: r.error });
      deps.manager.notifySidebar();
      return sendJson(res, 202, r);
    }

    // 额度重置到点后的动作，只在 rate_limit 且 waiting 时允许
    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/retry-action$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const body = await readJson(req);
      if (body.action !== 'retry' && body.action !== 'handoff' && body.action !== 'switch' && body.action !== 'compact') throw new HttpError(400, 'action 不合法');
      if (body.action === 'compact') {
        if (!isCompactTarget(body.compact)) throw new HttpError(400, '请选择压缩账号和模型');
        const engine = deps.manager.engineIdOf(id);
        if (engine !== 'claude') await deps.manager.validateEngineModels(engine, [body.compact]);
      }
      const r = deps.manager.setStopOnReset(id, body.action, body.compact);
      if (!r.ok) return sendJson(res, r.code, { error: r.error });
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && p === '/api/pricing') return sendJson(res, 200, deps.pricing.table());

    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/rename$/.exec(p))) {
      const body = await readJson(req);
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      await deps.manager.rename(id, needCwd(body.cwd), body.title as string);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/rewind$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      const body = await readJson(req);
      if (!isSafe(id) || typeof body.targetId !== 'string' || !isSafe(body.targetId)) throw new HttpError(400, '会话或消息 id 不合法');
      const result = await deps.manager.rewindSession(id, needCwd(body.cwd), body.targetId, body.config);
      return sendJson(res, 200, result);
    }
    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/fork$/.exec(p))) {
      const body = await readJson(req);
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      if (body.targetId !== undefined && typeof body.targetId !== 'string') throw new HttpError(400, 'targetId 不合法');
      return sendJson(res, 200, await deps.manager.fork(id, needCwd(body.cwd), body.targetId));
    }

    // 计划审批卡片「新会话执行」：中断原会话，新建 auto 会话按计划执行，返回新会话 id
    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/plan-handoff$/.exec(p))) {
      const body = await readJson(req);
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      if (typeof body.promptId !== 'string' || !body.promptId) throw new HttpError(400, 'promptId 不合法');
      if (body.account !== undefined && (typeof body.account !== 'string' || !body.account)) {
        throw new HttpError(400, 'account 不合法');
      }
      const handoffOpts = typeof body.account === 'string' ? { account: body.account } : {};
      return sendJson(res, 200, await deps.manager.planHandoff(id, body.promptId, handoffOpts));
    }

    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/viewed$/.exec(p))) {
      const body = await readJson(req);
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      deps.manager.viewed(id, needCwd(body.cwd));
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && p === '/api/git') return sendJson(res, 200, { branch: await gitBranch(needCwd(q.get('cwd'))) });

    if (method === 'GET' && p === '/api/account') return sendJson(res, 200, await deps.account.get());

    if (method === 'GET' && p === '/api/accounts/current-login') {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '仅允许界面会话继续登录');
      }
      const family = q.get('family');
      if (q.size !== 1 || !isAccountFamily(family)) throw new HttpError(400, 'family 不合法');
      const login = currentAccountLogin(family);
      return sendJson(res, 200, login && loginView(req, login));
    }

    if ((method === 'GET' && p === '/api/accounts/snapshot') ||
        (method === 'POST' && (p === '/api/accounts/refresh' || p === '/api/accounts/display-group' || p === '/api/accounts/purge'))) {
      const service = deps.accountSnapshots;
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '仅允许界面会话访问账号');
      }
      if (!service) {
        if (method === 'POST') throw new HttpError(503, '账号快照暂不可用');
        throw new HttpError(404, '未找到');
      }
      if (q.size) throw new HttpError(400, '账号请求不支持查询参数');
      if (method === 'GET') return sendJsonMaybeGzip(req, res, 200, snapshotRead(() => service.snapshot()));
      const raw = await readRaw(req, 4096, '账号请求体超过 4KB');
      const finish = beginAccountMutation(service);
      const refreshed = await mutateAccount(deps, service, p, raw);
      return finish(res, refreshed === false ? { refreshed } : {});
    }
    if (p === '/api/accounts' || p.startsWith('/api/accounts/')) return accountRoutes(req, res, method, p, q);
    if (p === '/api/agy-accounts' || p.startsWith('/api/agy-accounts/')) return agyAccountRoutes(req, res, method, p, q);
    if (p === '/api/codebuddy-accounts' || p.startsWith('/api/codebuddy-accounts/')) return codebuddyAccountRoutes(req, res, method, p, q);
    if (p === '/api/checkin' || p.startsWith('/api/checkin/')) return checkinRoutes(req, res, method, p, q);
    if (p === '/api/dsh-accounts' || p.startsWith('/api/dsh-accounts/')) return dshAccountRoutes(req, res, method, p, q);
    if (p === '/api/codex-accounts' || p.startsWith('/api/codex-accounts/')) return codexAccountRoutes(req, res, method, p, q);
    if (p === '/api/pi-accounts' || p.startsWith('/api/pi-accounts/')) return piAccountRoutes(req, res, method, p, q);
    if (deps.components && (p === '/api/components' || p.startsWith('/api/components/'))) {
      const body = method === 'POST' && p.endsWith('/settings') ? await readJson(req) : undefined;
      const r = await componentRoutes(deps.components, { method, pathname: p, query: q, fromLocal: fromLocal(req), body });
      if (!r) throw new HttpError(404, '未找到');
      return sendJson(res, r.status, r.body);
    }
    if (p === '/api/kiro' || p.startsWith('/api/kiro/')) return kiroRoutes(req, res, method, p, q);
    if (p === '/api/codebuddy/gateway' || p.startsWith('/api/codebuddy/gateway/')) return codebuddyGatewayRoutes(req, res, method, p, q);
    if (deps.browser && (p === '/api/browser' || p.startsWith('/api/browser/'))) return browserRoutes(req, res, method, p, deps.browser);
    if (p === '/api/2fa' || p.startsWith('/api/2fa/')) return twoFaRoutes(req, res, method, p, q);
    if (p === '/api/vault' || p.startsWith('/api/vault/')) {
      if (method === 'POST' && p === '/api/vault/snapshots') {
        assertVaultSessionOnly(req as AuthedRequest, deps.vault);
        if (!deps.vaultSnapshots) throw new HttpError(404, '未找到');
        return sendJson(res, 200, await deps.vaultSnapshots.request(await readJson(req)));
      }
      if (deps.vaultAi && await handleVaultAiRoute(req, res, url, {
        vaultAi: deps.vaultAi,
        assertSession: req => assertVaultSessionOnly(req as AuthedRequest, deps.vault),
      })) return;
      const reply = /^\/api\/vault\/secret-requests\/([^/]+)\/reply$/.exec(p);
      if (method === 'POST' && reply) {
        if (!deps.vault) throw new HttpError(404, '未找到');
        assertVaultSessionOnly(req as AuthedRequest, deps.vault);
        const sessionId = q.get('sessionId');
        if (!sessionId) throw new HttpError(400, '缺少 sessionId');
        const cardId = reply[1]!;
        if (!deps.manager.vaultCards?.list(sessionId).some(card =>
          card.id === cardId && card.kind === 'secret' && card.state === 'pending')) {
          throw new HttpError(404, '未找到待填卡片');
        }
        const { values } = await readJson(req);
        if (values !== null && (typeof values !== 'object' || Array.isArray(values) ||
            Object.values(values).some(value => typeof value !== 'string'))) {
          throw new HttpError(400, '无效的填写内容');
        }
        const result = await resolveSecretRequest(cardId, values as Record<string, string> | null);
        if (!result.ok) throw new HttpError(409, '未能保存，请检查待填字段或刷新卡片');
        return sendJson(res, 200, result);
      }
      return handleVaultRoute(req, res, method, p, q, deps.vault, { readJson, sendJson });
    }
    if (p === '/api/mail' || p.startsWith('/api/mail/')) return mailRoutes(req, res, method, p, q);
    if (p === '/api/address' || p.startsWith('/api/address/')) return addressRoutes(req, res, method, p, q);

    if (method === 'GET' && p === '/api/usage') {
      const mode = q.get('cached') === '1' ? 'cached' : q.get('turn') === '1' ? 'turn' : q.get('refresh') === '1' ? 'refresh' : 'normal';
      const rawEngine = q.get('engine');
      const engine: EngineId | undefined = isMainEngineId(rawEngine) ? rawEngine : undefined;
      return sendJson(res, 200, await deps.usage.get(mode, q.get('session'), q.get('account'), engine));
    }
    if (method === 'GET' && p === '/api/models') {
      return sendJson(res, 200, (await deps.cliModels?.get(q.get('refresh') === '1', q.get('session'), q.get('account'))) ?? null);
    }

    if ((method === 'GET' && p === '/api/usage-v2/status') ||
        (method === 'POST' && /^\/api\/usage-v2\/(query|detail|export|migrate)$/.test(p))) {
      if ((req as AuthedRequest).authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
        throw new HttpError(403, '仅允许界面会话访问用量');
      }
      const host = deps.usageService;
      if (method === 'GET') {
        return sendJson(res, 200, host?.status() ?? {
          enabled: true, machine: 'local', failure: '初始化失败', copy: { copied: 0, failed: 0, lastAt: null },
        });
      }
      if (!host) throw new HttpError(503, '用量账本不可用');
      if (p === '/api/usage-v2/migrate') {
        if (!host.retry()) throw new HttpError(409, '旧用量正在导入或已经导完');
        return sendJson(res, 202, host.status());
      }
      const body = await readJson(req);
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once('close', abort);
      try {
        const op = p.slice('/api/usage-v2/'.length);
        const result = await host.request(op, body.query, body.id, controller.signal);
        if (result.code !== 200) throw new HttpError(result.code, result.code === 503 ? '用量账本不可用' : '用量查询无效或无权访问');
        if (op === 'export') {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Content-Disposition', 'attachment; filename="usage-v2.json"');
          res.end(result.data);
          return;
        }
        return sendJson(res, 200, result.data);
      } finally { res.off('close', abort); }
    }
    if (method === 'GET' && p === '/api/ledger/summary') {
      const rawRange = q.get('range');
      let range: LedgerSummaryRange = '7d';
      if (rawRange) {
        if (rawRange !== '1d' && rawRange !== '7d' && rawRange !== '30d') {
          throw new HttpError(400, 'range 不合法');
        }
        range = rawRange;
      }
      if (!deps.ledger) {
        return sendJson(res, 200, {
          enabled: false,
          range,
          sinceAt: 0,
          untilAt: 0,
          totals: {
            requests: 0,
            tokens: { input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 },
            costUsd: 0,
            unpricedRequests: 0,
          },
          daily: [],
          tree: [],
        });
      }
      return sendJson(res, 200, await ledgerRead(deps.ledger.summary(range)));
    }
    if (method === 'GET' && p === '/api/ledger/windows') {
      if (!deps.ledger) return sendJson(res, 200, { windows: [], enabled: false });
      const rawBackend = q.get('backend');
      let backend: LedgerBackend | undefined;
      if (rawBackend) {
        if (!(DELEGATE_BACKEND_IDS as readonly string[]).includes(rawBackend)) {
          throw new HttpError(400, 'backend 不合法');
        }
        backend = rawBackend as LedgerBackend;
      }
      const rawKind = q.get('kind');
      let kind: LedgerWindowKind | undefined;
      if (rawKind) {
        if (rawKind !== 'session' && rawKind !== 'weekly' && rawKind !== 'scoped' && rawKind !== 'monthly') {
          throw new HttpError(400, 'kind 不合法');
        }
        kind = rawKind;
      }
      const account = q.get('account') || undefined;
      return sendJson(res, 200, await ledgerRead(deps.ledger.list({ backend, account, kind })));
    }
    if (method === 'GET' && (m = /^\/api\/ledger\/windows\/(.+)$/.exec(p))) {
      if (!deps.ledger) throw new HttpError(404, '未找到');
      let id: string;
      try {
        id = decodeURIComponent(m[1]!);
      } catch {
        throw new HttpError(400, '窗口 id 不合法');
      }
      const detail = await ledgerRead(deps.ledger.detail(id));
      if (!detail) throw new HttpError(404, '未找到');
      return sendJson(res, 200, detail);
    }

    if (method === 'POST' && p === '/api/draft-prefs') {
      const body = await readJson(req);
      const hasEngine = body.lastDraftEngine !== undefined;
      const hasAccount = body.account !== undefined;
      if (!hasEngine && !hasAccount) throw new HttpError(400, '缺少参数');
      if (hasEngine && !isMainEngineId(body.lastDraftEngine)) throw new HttpError(400, 'lastDraftEngine 不合法');
      let acctPatch: { engine: EngineId; id: string | null } | null = null;
      if (hasAccount) {
        const a = body.account as Record<string, unknown> | null;
        if (!a || typeof a !== 'object' || Array.isArray(a) || !isMainEngineId(a.engine)) {
          throw new HttpError(400, 'account 不合法');
        }
        const id = a.id === null ? null : typeof a.id === 'string' && (a.id === 'default' || ACCOUNT_ID_RE.test(a.id)) ? a.id : undefined;
        if (id === undefined) throw new HttpError(400, 'account 不合法');
        acctPatch = { engine: a.engine, id };
      }
      if (hasEngine) deps.store.setLastDraftEngine(body.lastDraftEngine);
      if (acctPatch) deps.store.setLastDraftAccount(acctPatch.id, acctPatch.engine);
      return sendJson(res, 200, {
        ok: true,
        lastDraftEngine: deps.store.state.lastDraftEngine ?? 'claude',
        lastDraftAccounts: deps.store.state.lastDraftAccounts ?? {},
      });
    }

    if (method === 'POST' && p === '/api/defaults') {
      const body = await readJson(req);
      const c = { model: body.model, effort: body.effort };
      const engine = body.engine ?? 'claude';
      try {
        if (!isMainEngineId(engine)) throw new Error('engine 不合法');
        validateEngineConfig(engine, c);
        if (engine !== 'claude') await deps.manager.validateEngineModels(engine, [{ account: body.account, model: c.model, effort: c.effort as Effort }]);
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      // 带 account 时同时记为该账号的最后一次模型配置（新会话切到该账号时选回）
      const account = body.account;
      if (account !== undefined && account !== null && (typeof account !== 'string' || !(account === 'default' || ACCOUNT_ID_RE.test(account)))) {
        throw new HttpError(400, 'account 不合法');
      }
      if (engine === 'claude') deps.store.rememberModelChoice(c, account || undefined);
      else deps.store.rememberEngineChoice(engine, c, account || undefined);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && p === '/api/skills') {
      const body = await readJson(req);
      const selection = body.selection;
      if (selection !== undefined) {
        onlyLocal(req);
        assertVaultSessionOnly(req as AuthedRequest);
        if (!selection || typeof selection.session !== 'string' || !isSafeId(selection.session)
          || !selection.targets || typeof selection.targets !== 'object' || Array.isArray(selection.targets)) {
          throw new HttpError(400, '共享技能选择不合法');
        }
        res.setHeader('cache-control','no-store');
      }
      // 批量：{ modes: { 名字: mode } }；单个：{ name, mode }
      if (body.modes !== undefined) {
        const m = body.modes;
        if (!m || typeof m !== 'object' || Array.isArray(m)) throw new HttpError(400, 'modes 不合法');
        const out: Record<string, SkillMode> = {};
        const entries = Object.entries(m as Record<string, unknown>);
        if (entries.length > 500) throw new HttpError(400, 'modes 太多');
        for (const [k, v] of entries) {
          if (!SKILL_NAME_RE.test(k)) throw new HttpError(400, 'skill 名不合法');
          if (!SKILL_MODES.includes(v as SkillMode)) throw new HttpError(400, 'mode 不合法');
          out[k] = v as SkillMode;
        }
        await deps.manager.setSkillModes(out, selection);
        return sendJson(res, 200, { ok: true });
      }
      if (typeof body.name !== 'string' || !SKILL_NAME_RE.test(body.name)) throw new HttpError(400, 'skill 名不合法');
      if (!SKILL_MODES.includes(body.mode as SkillMode)) throw new HttpError(400, 'mode 不合法');
      await deps.manager.setSkillMode(body.name, body.mode as SkillMode, selection);
      return sendJson(res, 200, { ok: true });
    }

    // 启用 / 停用一个内置工具（全局保存；运行中的会话立即拦截，新启动的会话直接看不到）
    if (method === 'POST' && p === '/api/tools') {
      const body = await readJson(req);
      if (typeof body.name !== 'string' || !TOOL_NAME_RE.test(body.name)) throw new HttpError(400, '工具名不合法');
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 不合法');
      const disabledTools = await serializeDeny(() => deps.manager.setToolEnabled(body.name, body.enabled));
      return sendJson(res, 200, { ok: true, disabledTools });
    }

    // 开启 / 关闭一个委派角色（单份名单，过滤委派可见列表）；兼容旧客户端的 mode 字段
    if (method === 'POST' && p === '/api/agents') {
      const body = await readJson(req);
      if (typeof body.name !== 'string' || !AGENT_NAME_RE.test(body.name)) throw new HttpError(400, '智能体名不合法');
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 不合法');
      if (body.mode !== undefined && body.mode !== 'delegate' && body.mode !== 'native') {
        throw new HttpError(400, '参数不合法');
      }
      // 旧 native 写请求不得被当作 Cosyee 角色修改：直接返回当前状态，不改任何配置
      if (body.mode === 'native') {
        const disabledAgents = await serializeDeny(async () => deps.manager.currentDisabledAgents());
        return sendJson(res, 200, { ok: true, disabledAgents });
      }
      const disabledAgents = await serializeDeny(() =>
        deps.manager.setAgentEnabled(body.name, body.enabled),
      );
      return sendJson(res, 200, { ok: true, disabledAgents });
    }

    // 自动压缩窗口（全局；null = 不覆盖）。运行中的会话立即生效，新启动的会话经 --settings 带上
    if (method === 'POST' && p === '/api/compact-window') {
      const body = await readJson(req);
      const w = body.window === null ? null : sanitizeCompactWindow(body.window);
      if (body.window !== null && w === null) throw new HttpError(400, `窗口需在 ${COMPACT_WINDOW_MIN}–${COMPACT_WINDOW_MAX} token 之间`);
      const window = await deps.manager.setCompactWindow(w);
      return sendJson(res, 200, { ok: true, window });
    }

    // 闲置预压缩设置（全局）：会话停下约 50 分钟、缓存即将过期时，上下文超过阈值就请模型判断是否预先压缩
    if (method === 'POST' && p === '/api/idle-compact') {
      const body = await readJson(req);
      const patch: { enabled?: boolean; minTokens?: number } = {};
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 需为布尔值');
        patch.enabled = body.enabled;
      }
      if (body.minTokens !== undefined) {
        const n = sanitizeIdleCompactTokens(body.minTokens);
        if (n === null) throw new HttpError(400, `阈值需在 ${IDLE_COMPACT_MIN_TOKENS_MIN}–${IDLE_COMPACT_MIN_TOKENS_MAX} token 之间`);
        patch.minTokens = n;
      }
      const settings = deps.manager.setIdleCompact(patch);
      return sendJson(res, 200, { ok: true, settings });
    }

    // 探测完某个后端的启动成本后记下它现在的 CLI 版本（版本变了时面板提醒重新探测）
    if (method === 'POST' && p === '/api/delegate/agent/probe') {
      const body = await readJson(req);
      if (!isDelegateBackendId(body.backend)) throw new HttpError(400, 'backend 不合法');
      const version = (await deps.delegateVersions?.())?.[body.backend] ?? null;
      if (!version) throw new HttpError(409, '读不到该后端的 CLI 版本（未安装？）');
      const rec = deps.store.recordDelegateProbe(body.backend, version);
      deps.manager.notifySubagents();
      return sendJson(res, 200, { ok: true, data: { backend: body.backend, ...rec } });
    }

    // 委派禁用名单覆盖：GET 看默认 / 覆盖 / 生效；POST 整体替换覆盖（新起的委派进程生效）
    if (p === '/api/delegate/agent/tuning') {
      if (method === 'GET') return sendJson(res, 200, { ok: true, data: delegateTuningView(deps.store.getDelegateTuning()) });
      if (method === 'POST') {
        const next = deps.store.setDelegateTuning(await readJson(req));
        setDelegateTuning(next);
        return sendJson(res, 200, { ok: true, data: delegateTuningView(next) });
      }
    }

    // 查询账号当前占用情况（执行中任务 / 绑定会话 / 是否新会话默认 / 委派默认），供移除确认提示
    if (method === 'GET' && p === '/api/account-usage') {
      const family = url.searchParams.get('family');
      const id = url.searchParams.get('id');
      if (!isAccountFamily(family)) throw new HttpError(400, 'family 不合法');
      if (typeof id !== 'string' || !(id === 'default' || ACCOUNT_ID_RE.test(id))) throw new HttpError(400, 'id 不合法');
      const key = { family, id };
      const usage = snapshotRead((): AccountUsage => {
        const db = deps.store.accountDb;
        const row = db.get(key);
        const visible = row && row.removedAt === null && row.hiddenIdentity === undefined;
        const view = visible ? accountUsageView(key) : undefined;
        const boundSessions = family === 'claude' ? deps.store.boundSessionCount(id) : 0;
        const source = family === 'claude' ? deps.accounts : family === 'pi' ? undefined : deps[`${family}Accounts`];
        const running = family === 'pi' ? deps.piAccounts?.running(id) : source?.runningCount(id);
        // 同一任务可同时持有租约、计入运行池；普通后台采集不属于运行任务。
        return {
          running: Math.max(view?.running ?? 0, running ?? 0, accountUseCount(db, key, 'operation')),
          boundSessions,
          isDefault: view?.isDefault ?? false,
          ...(view?.isDefault ? { nextDefault: view.nextDefault ?? null } : {}),
          delegateDefault: view?.delegateDefault ?? [],
        };
      });
      return sendJson(res, 200, usage);
    }

    // 停用 / 启用账号：停用的账号保持登录与刷新，但不出现在可选列表、不能切换、不参与委派
    if (method === 'POST' && p === '/api/account-place') {
      const body = await readJson(req);
      const key = accountKey(body);
      const db = deps.store.accountDb;
      const row = requireAccount(db, key);
      if (row.place) throw new HttpError(409, '账号已选择运行位置');
      const isolated = isIsolatedDir(row.dir, row.api?.kind === 'kiro' ? 'kirocli' : key.family);
      if (body.place !== (isolated ? 'vm' : 'host')) throw new HttpError(400, '账号目录与运行位置不符');
      const reply = accountReply(res, method, q);
      db.setPlace(key, isolated ? 'vm' : 'host');
      return reply({ ok: true });
    }
    if (method === 'POST' && p === '/api/account-disabled') {
      const body = await readJson(req);
      const key = accountKey(body);
      if (typeof body.disabled !== 'boolean') throw new HttpError(400, 'disabled 需为布尔值');
      const db = deps.store.accountDb;
      const row = requireAccount(db, key);
      const { family } = key;
      if (body.disabled && !row.disabled) {
        // activeId() 在未显式指定时可能读取凭据。停用保护只取同一投影的生效值。
        const view = snapshotRead(() => accountUsageView(key));
        if (!view) throw new HttpError(409, '无法确认当前账号，请刷新后重试');
        if (view.isDefault) throw new HttpError(409, '这是当前账号，先切换到其他账号再停用');
      }
      const reply = accountReply(res, method, q);
      // 停用与清除该账号的所有委派默认值在同一事务完成。
      db.write([{ op: 'patch', key, patch: { disabled: body.disabled } }]);
      try {
        if (deps.onDelegateDefaultChanged) deps.onDelegateDefaultChanged(family);
        else deps.manager.notifySubagents();
      } catch { /* 停用状态已提交 */ }
      return reply({ ok: true });
    }

    if (method === 'POST' && p === '/api/quota-panel-account') {
      const body = await readJson(req);
      const reply = accountReply(res, method, q);
      setQuotaPanelAccount(deps, body);
      return reply({ ok: true });
    }

    if (method === 'POST' && p === '/api/account-max-runs') {
      const body = await readJson(req);
      const reply = accountReply(res, method, q);
      setAccountMaxRuns(deps, body);
      return reply({ ok: true });
    }

    // 设置某账号类型的默认委派账号（落盘并广播 subagents.changed 与对应账号列表变化事件）
    if (method === 'POST' && p === '/api/delegate-default-account') {
      const body = await readJson(req);
      if (!isDelegateAccountGroup(body.group)) throw new HttpError(400, 'group 不合法');
      const group = body.group;
      let accountId: string | null;
      if (body.accountId === null || body.accountId === '') {
        accountId = null;
      } else if (typeof body.accountId === 'string' && ROUTE_ACCOUNT_RE.test(body.accountId)) {
        accountId = body.accountId;
      } else {
        throw new HttpError(400, 'accountId 不合法');
      }
      const db = deps.store.accountDb;
      if (accountId !== null) {
        const family = familyForGroup(group);
        if (!ACCOUNT_ID_RE.test(accountId)) throw new HttpError(404, '账号不存在或不属于该类型');
        const row = requireAccount(db, { family, id: accountId });
        const expected = row.api?.kind === 'kiro' ? 'kiro' : row.api ? 'api' : family;
        if (expected !== group && !(expected === 'kiro' && group === 'kirocli')) {
          throw new HttpError(404, '账号不存在或不属于该类型');
        }
        if (row.disabled) throw new HttpError(400, '账号已停用');
      }
      const reply = accountReply(res, method, q);
      db.write([{ op: 'delegate', group, id: accountId }]);
      const defaultAccounts = deps.store.getDelegateDefaultAccounts();
      try {
        if (deps.onDelegateDefaultChanged) deps.onDelegateDefaultChanged(group);
        else deps.manager.notifySubagents();
      } catch { /* 委派默认已提交 */ }
      return reply({ ok: true, group, accountId, defaultAccounts });
    }

    // 读取代理定义正文（内置与项目/用户/插件自定义代理；无正文的代理返回 404）
    if (method === 'GET' && p === '/api/subagents/agent-prompt') {
      const name = (q.get('name') ?? '').trim();
      if (!name) throw new HttpError(400, '缺少代理名');
      const cwd = q.get('cwd');
      const info = await deps.manager.subagentAgentPrompt?.(name, cwd);
      if (!info) throw new HttpError(404, '没有可查看的定义正文');
      return sendJson(res, 200, info);
    }

    // 子代理配置与状态（全局：委派路线与隐藏名单）；提交后对运行中的会话立即推送 deny
    if (p === '/api/subagents') {
      const cwd = q.get('cwd');
      if (method === 'GET') {
        const rawSid = q.get('sessionId');
        if (rawSid !== null && rawSid !== '' && !isSafe(rawSid)) throw new HttpError(400, 'sessionId 不合法');
        const state = deps.manager.subagentStateAsync
          ? await deps.manager.subagentStateAsync(cwd, rawSid || undefined)
          : deps.manager.subagentState(cwd, rawSid || undefined);
        return sendJson(res, 200, await withProbeStale(state));
      }
      if (method === 'POST') {
        const config = parseSubagents(await readJson(req));
        if (!config) throw new HttpError(400, '子代理配置不合法');
        const state = await serializeDeny(() => deps.manager.setSubagents(config, cwd));
        return sendJson(res, 200, { ok: true, state: await withProbeStale(state) });
      }
    }

    // 工具 / 子代理设置统一提交接口：按 apply（new / live / session）生效
    if (method === 'POST' && p === '/api/tool-profile') {
      const body = await readJson(req);
      const apply = body.apply;
      if (apply !== 'new' && apply !== 'live' && apply !== 'session') {
        throw new HttpError(400, 'apply 只能是 new、live 或 session');
      }
      if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
        throw new HttpError(400, 'patch 不合法');
      }
      let sessionId: string | undefined;
      if (body.sessionId !== undefined && body.sessionId !== null) {
        if (typeof body.sessionId !== 'string' || !isSafe(body.sessionId)) {
          throw new HttpError(400, 'sessionId 不合法');
        }
        sessionId = body.sessionId;
      }
      if (apply === 'session' && !sessionId) {
        throw new HttpError(400, 'apply 为 session 时必须提供 sessionId');
      }
      const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd : undefined;
      const result = await serializeDeny(() =>
        deps.manager.applyToolProfile(body.patch as ToolProfilePatch, apply, sessionId, cwd),
      );
      return sendJson(res, 200, { ok: true, ...result, state: await withProbeStale(result.state) });
    }
    if (method === 'GET' && p === '/api/delegate/models' && deps.delegateModels) {
      const raw = q.get('cwd');
      const cwd = raw && raw.trim() ? needCwd(raw) : os.homedir();
      const rawB = q.get('backend') ?? 'agy';
      if (!(DELEGATE_BACKEND_IDS as readonly string[]).includes(rawB)) throw new HttpError(400, `backend 只能是 ${DELEGATE_BACKEND_IDS.join('、')}`);
      const backend = rawB as DelegateBackendId;
      if (backend === 'pi' && q.get('refresh') === '1') requirePiModelSession(req);
      const account = q.get('account');
      if (account !== null && !/^[A-Za-z0-9._-]{1,80}$/.test(account)) throw new HttpError(400, 'account 不合法');
      try {
        return sendJson(res, 200, await deps.delegateModels(cwd, q.get('refresh') === '1', backend, account));
      } catch (e) {
        throw new HttpError(503, e instanceof Error ? e.message : String(e));
      }
    }

    // 跨会话的压缩效果统计（扫描主会话记录，文件没变的走缓存）
    if (method === 'GET' && p === '/api/compact/stats' && deps.compactStats) {
      return sendJson(res, 200, await deps.compactStats.get());
    }

    // 所有会话的工具累计调用次数（增量扫描会话记录）
    if (method === 'GET' && p === '/api/tools/stats' && deps.toolStats) {
      return sendJson(res, 200, await deps.toolStats.get());
    }

    // 单个工具 / skill 的跨会话近期调用记录
    if (method === 'GET' && p === '/api/usage/recent' && deps.toolStats) {
      const kind = q.get('kind');
      if (kind !== 'tool' && kind !== 'skill') throw new HttpError(400, 'kind 只能是 tool 或 skill');
      const name = (q.get('name') ?? '').trim();
      if (!name || name.length > 200) throw new HttpError(400, 'name 不合法');
      let limit: number | undefined;
      const rawLimit = q.get('limit');
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) throw new HttpError(400, 'limit 必须为正整数');
        const n = Number(rawLimit);
        if (!Number.isSafeInteger(n) || n < 1 || n > 100) throw new HttpError(400, 'limit 必须在 1 到 100 之间');
        limit = n;
      }
      return sendJson(res, 200, await deps.toolStats.recent(kind, name, limit));
    }

    // 面板优先读指定会话的历史正文，缺失时只从已注册或扫描到的技能补读。
    if (method === 'GET' && p === '/api/skills/content') {
      const name = q.get('name') ?? '';
      if (!SKILL_NAME_RE.test(name)) throw new HttpError(400, 'skill 名不合法');
      const rawCwd = q.get('cwd');
      const session = q.get('session');
      const cwd = await skillProject(session,rawCwd);
      const historyId = q.get('historyId');
      if (historyId && cwd && isSafeId(session)) {
        const original = await sessionActivity.skillContent(session, cwd, name, historyId);
        if (original) return sendJsonMaybeGzip(req, res, 200, original);
      }
      const content = readBuiltinSkillContent(name) ?? readSkillContent(name, baseClaudeHome(), cwd);
      if (!content) throw new HttpError(404, '找不到这个 skill');
      return sendJson(res, 200, content);
    }

    // 读 skill 的 SKILL.md 全文与元信息（供查看 / 编辑面板使用）
    if (method === 'GET' && p === '/api/skills/detail') {
      const name = q.get('name') ?? '';
      if (!SKILL_NAME_RE.test(name)) throw new HttpError(400, 'skill 名不合法');
      const rawSession = q.get('session');
      const session = rawSession && isSafeId(rawSession) ? rawSession : null;
      const rawCwd = q.get('cwd');
      const cwd = await skillProject(session,rawCwd);
      return sendJson(res, 200, await deps.manager.readSkillDetail(session, name, cwd));
    }

    // 保存或恢复默认 skill 的 SKILL.md（409 冲突时附带当前磁盘 hash）
    if (method === 'POST' && p === '/api/skills/save') {
      const body = await readJson(req);
      if (typeof body.name !== 'string' || !SKILL_NAME_RE.test(body.name)) throw new HttpError(400, 'skill 名不合法');
      const session = typeof body.session === 'string' && isSafeId(body.session) ? body.session : null;
      const cwd = await skillProject(session,body.cwd);
      const reset = body.reset === true;
      if (!reset) {
        if (typeof body.raw !== 'string') throw new HttpError(400, '缺少 raw');
        if (typeof body.baseHash !== 'string') throw new HttpError(400, '缺少 baseHash');
      }
      try {
        const result = await deps.manager.saveSkill(
          session,
          body.name,
          cwd,
          typeof body.raw === 'string' ? body.raw : '',
          typeof body.baseHash === 'string' ? body.baseHash : '',
          reset ? { reset: true } : undefined,
        );
        return sendJson(res, 200, result);
      } catch (e) {
        if (e instanceof SkillConflictError) return sendJson(res, 409, { error: e.message, hash: e.hash });
        throw e;
      }
    }

    // 显式移出同一范围的共享目录，返回实际备份位置，原生目录保持只读。
    if (method === 'POST' && p === '/api/skills/remove') {
      const body = await readJson(req);
      if (typeof body.name !== 'string' || !SKILL_NAME_RE.test(body.name)) throw new HttpError(400, 'skill 名不合法');
      const session = typeof body.session === 'string' && isSafeId(body.session) ? body.session : null;
      const cwd = await skillProject(session,body.cwd);
      const r = await deps.manager.removeSkill(session, body.name, cwd);
      return sendJson(res, 200, { ok: true, backup: r.backup });
    }

    // 在系统文件管理器中选中该 skill 的 SKILL.md（仅服务端本机；路径只取自磁盘扫描结果，不拼外部输入）
    if (method === 'POST' && p === '/api/skills/reveal') {
      onlyLocal(req);
      const body = await readJson(req);
      if (typeof body.name !== 'string' || !SKILL_NAME_RE.test(body.name)) throw new HttpError(400, 'skill 名不合法');
      const session = typeof body.session === 'string' && isSafeId(body.session) ? body.session : null;
      const cwd = await skillProject(session,body.cwd);
      const dir = deps.manager.skillDir(session, body.name, cwd);
      if (!dir) throw new HttpError(404, '磁盘上找不到这个 skill 的文件');
      if (!revealPath(path.join(dir, 'SKILL.md'), deps.spawner ?? defaultSpawner)) throw new HttpError(404, '文件不存在');
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && p === '/api/pick') {
      onlyLocal(req);
      const body = await readJson(req);
      const mode = parseMode(body.mode);
      const start = deps.workspaces.list().current ?? undefined;
      const items = await runPick(res, lock, { mode, title: '选择文件或文件夹', startDir: start });
      return sendJson(res, 200, { items: deps.previews.register(items), supportsMixed });
    }

    // 网页版选择窗口（远程连接时代替系统对话框）：列目录 / 登记选好的路径
    if (method === 'GET' && p === '/api/browse') {
      return sendJson(res, 200, await browseDir(q.get('path'), deps.workspaces.list().current ?? os.homedir()));
    }
    if (method === 'POST' && p === '/api/pick/paths') {
      const items = await statPicked((await readJson(req)).paths);
      return sendJson(res, 200, { items: deps.previews.register(items), supportsMixed: true });
    }

    // 粘贴图片：请求体就是图片原始字节（Content-Type: image/*），存盘后按「选出的文件」登记，前端当普通图片标签用
    if (method === 'POST' && p === '/api/pastes') {
      const data = await readRaw(req, PASTE_LIMIT);
      let file: string;
      try {
        file = await savePaste(data, req.headers['content-type']);
      } catch (e) {
        if (e instanceof PasteTypeError) throw new HttpError(415, e.message);
        throw e;
      }
      const [item] = deps.previews.register([{ path: file, kind: 'file' }]);
      return sendJson(res, 200, { item });
    }

    // 按文件名读粘贴的图片（会话流里历史消息的图片标签没有预览令牌）：只认 savePaste 生成的文件名
    if (method === 'GET' && (m = /^\/api\/pastes\/([^/]+)\/(info|raw)$/.exec(p))) {
      const t = await pasteTarget(decodeURIComponent(m[1]!));
      if (m[2] === 'info') {
        const info: PreviewInfo = { path: t.file, kind: 'file', size: t.size, mtime: t.mtime, isImage: true, childCount: null };
        return sendJson(res, 200, info);
      }
      res.writeHead(200, {
        'content-type': t.type,
        'content-length': t.size,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      });
      const stream = fs.createReadStream(t.file);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    }

    // 从本设备上传（远程连接的手机等）：请求体是文件原始字节，文件名放在 ?name=；存进 uploads 临时目录，7 天后清理
    if (method === 'POST' && p === '/api/uploads') {
      const name = q.get('name');
      if (!name?.trim()) throw new HttpError(400, '缺少文件名');
      req.setTimeout(0);
      res.setTimeout(0);
      const file = await saveUpload(req, name);
      const [item] = deps.previews.register([{ path: file, kind: 'file' }]);
      return sendJson(res, 200, { item });
    }

    // 按「子目录 / 文件名」读上传的文件（历史消息的标签没有预览令牌）；raw 给图片和视频（支持 Range）
    if (method === 'GET' && (m = /^\/api\/uploads\/([^/]+)\/([^/]+)\/(info|raw)$/.exec(p))) {
      const t = await uploadTarget(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!));
      if (m[3] === 'info') {
        const info: PreviewInfo = { path: t.file, kind: 'file', size: t.size, mtime: t.mtime, isImage: !!t.image, ...(t.video ? { isVideo: true } : {}), childCount: null };
        return sendJson(res, 200, info);
      }
      const mime = t.image?.mime ?? t.video;
      if (!mime) throw new HttpError(404, '不是图片或视频');
      sendPathRange(req, res, t.file, t.size, {
        'content-type': mime,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      });
      return;
    }

    if (method === 'GET' && (m = /^\/api\/preview\/([^/]+)\/info$/.exec(p))) {
      return sendJson(res, 200, await deps.previews.info(decodeURIComponent(m[1]!)));
    }

    if (method === 'GET' && (m = /^\/api\/preview\/([^/]+)\/raw$/.exec(p))) {
      const t = await deps.previews.rawTarget(decodeURIComponent(m[1]!));
      const headers: Record<string, string | number> = {
        'content-type': t.type,
        'cache-control': 'private, max-age=60',
        'x-content-type-options': 'nosniff',
      };
      if (t.svg) headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
      sendPathRange(req, res, t.file, t.size, headers);
      return;
    }

    // 本地文件预览（不限目录）。相对路径按会话 cwd 解析：cwd 由服务端按会话 id 解析（运行中的会话 → 会话记录头部），
    // 客户端传的 cwd 只在它是已打开的工作空间时才当作兜底（新会话还没有记录时）。
    if (method === 'GET' && p === '/api/files/preview') {
      const cwd = await sessionCwd(q.get('session'), q.get('cwd'));
      return sendJson(res, 200, await previewFile(cwd, q.get('path')));
    }

    if (method === 'GET' && p === '/api/files/raw') {
      const cwd = await sessionCwd(q.get('session'), q.get('cwd'));
      const t = await openRaw(cwd, q.get('path'));
      const headers: Record<string, string | number> = {
        'content-type': t.type,
        'cache-control': 'private, no-cache',
        'x-content-type-options': 'nosniff',
      };
      if (t.svg) headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
      sendHandleRange(req, res, t.handle, t.size, headers);
      return;
    }

    if (method === 'GET' && p === '/api/files/download') {
      const cwd = await sessionCwd(q.get('session'), q.get('cwd'));
      const t = await openDownload(cwd, q.get('path'));
      if (res.destroyed) { // 打开文件期间客户端已断开：close 事件不会再来，自己释放句柄
        await t.handle.close();
        return;
      }
      res.setTimeout(0); // 慢速远程链路下载大文件时不受默认超时打断
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': t.size,
        'content-disposition': attachmentDisposition(t.name),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'content-security-policy': "sandbox; default-src 'none'",
      });
      if (t.size === 0) {
        void t.handle.close();
        res.end();
        return;
      }
      // 句柄已按 O_NOFOLLOW + dev/ino 校验过；流结束 / 出错 / 客户端断开时由 autoClose 关闭
      const stream = t.handle.createReadStream({ start: 0, end: t.size - 1, autoClose: true });
      // 下载期间文件被截短：字节数凑不够 content-length，断开让对方看到失败（要在 pipe 之前注册）
      stream.on('end', () => { if (stream.bytesRead < t.size) res.destroy(); });
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }

    if (method === 'POST' && (p === '/api/files/reveal' || p === '/api/files/terminal' || p === '/api/files/open')) {
      onlyLocal(req);
      const body = await readJson(req);
      const cwd = await sessionCwd(body.session, body.cwd);
      const target = await resolveForAction(cwd, body.path);
      const spawner = deps.spawner ?? defaultSpawner;
      if (p === '/api/files/reveal') {
        if (!revealPath(target.abs, spawner)) throw new HttpError(404, '文件不存在');
      } else if (p === '/api/files/open') {
        // 「用默认应用打开」只在这一个入口：把路径和结果记下来，事后能查到是哪个文件触发的
        const r = await openPath(target.abs, target.real, spawner, process.platform, deps.assocProbe ?? defaultAssocProbe);
        console.info(`[files/open] ${r} ${target.abs}`);
        if (r === 'missing') throw new HttpError(404, '文件不存在');
        if (r === 'failed') throw new HttpError(500, '无法打开文件');
        if (r === 'noHandler') return sendJson(res, 200, { ok: true, revealed: false, noHandler: true });
        return sendJson(res, 200, { ok: true, revealed: r === 'revealed' });
      } else if (!(await openTerminal(target.isDir ? target.abs : path.dirname(target.abs), spawner))) {
        throw new HttpError(500, '无法打开终端');
      }
      return sendJson(res, 200, { ok: true });
    }

    // 会话里代码块的「运行」：远程连接也允许（远程本来就能让 Claude 跑 Bash，输出回显在页面上）
    if (method === 'POST' && p === '/api/exec') {
      const body = await readJson(req);
      const cwd = await sessionCwd(body.session, body.cwd);
      const lang = typeof body.lang === 'string' ? body.lang : '';
      const code = typeof body.code === 'string' ? body.code : '';
      if (!code.trim()) throw new HttpError(400, '代码为空');
      if (code.length > EXEC_CODE_LIMIT) throw new HttpError(400, '代码过长');
      const ac = new AbortController();
      const onClose = () => { if (!res.writableEnded) ac.abort(); }; // 客户端点「停止」或断开：杀掉进程
      res.on('close', onClose);
      if (body.stream === true) {
        // 流式：不限时，输出逐块推送（application/x-ndjson），直到进程退出或客户端停止 / 断开
        if (!snippetShell(lang, process.platform)) throw new HttpError(400, `不支持运行 ${lang || '该'} 语言的代码`);
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
        res.setTimeout(0);
        const send = (m: ExecStreamMsg) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(m) + '\n'); };
        try {
          const r = await runSnippet({ lang, code, cwd, signal: ac.signal, timeoutMs: 0, onOutput: (stream, data) => send({ t: 'out', stream, data }) });
          send({ t: 'end', result: { ...r, stdout: '', stderr: '' } });
        } catch (e) {
          send({ t: 'error', message: e instanceof Error ? e.message : String(e) });
        } finally {
          res.off('close', onClose);
          res.end();
        }
        return;
      }
      try {
        return sendJson(res, 200, await runSnippet({ lang, code, cwd, signal: ac.signal }));
      } finally {
        res.off('close', onClose);
      }
    }

    if (method === 'GET' && (m = /^\/api\/context\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      return sendJson(res, 200, deps.manager.getContext(id));
    }

    if (method === 'POST' && (m = /^\/api\/context\/([^/]+)\/refresh$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const body = await readJson(req);
      const cwd = typeof body.cwd === 'string' && body.cwd ? body.cwd : (q.get('cwd') ?? undefined);
      const draft = draftCwd(body.draft, cwd);
      return sendJson(res, 200, await deps.manager.refreshContext(id, cwd || undefined, draft));
    }

    if (method === 'POST' && (m = /^\/api\/context\/([^/]+)\/mcp$/.exec(p))) {
      const id = decodeURIComponent(m[1]!);
      if (!isSafe(id)) throw new HttpError(400, '会话 id 不合法');
      const body = await readJson(req);
      const server = body.server;
      if (typeof server !== 'string' || !server || server.length > 200 || /[\u0000-\u001f\u007f]/.test(server)) {
        throw new HttpError(400, 'MCP 服务器名不合法');
      }
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
      const cwd = typeof body.cwd === 'string' && body.cwd ? body.cwd : undefined;
      const draft = draftCwd(body.draft, cwd);
      return sendJson(res, 200, await deps.manager.toggleMcp(id, server, body.enabled, cwd, draft));
    }

    throw new HttpError(404, '接口不存在');
  }

  /**
   * 文件接口用的会话工作目录：只信服务端知道的（运行中的会话 → 会话记录头部里的 cwd）；
   * 都没有时（新会话还没产生记录）才接受客户端给的 cwd，且它必须是已打开的工作空间。
   */
  async function skillProject(session: unknown, raw: unknown) {
    const supplied = typeof raw === 'string' && raw.trim() ? normalizeDir(raw) : null;
    if (!deps.manager.capabilities) return supplied;
    if (!session) {
      if (supplied) draftCwd(true, supplied);
      return supplied;
    }
    if (!isSafeId(session)) throw new HttpError(400,'会话不存在');
    const known = deps.manager.knownCwd(session) ?? await deps.sessions.findCwd(session);
    if (!known && !supplied) return null;
    const real = known ? normalizeDir(known) : await sessionCwd(session,supplied);
    if (supplied && pathKey(real) !== pathKey(supplied)) throw new HttpError(409,'技能目录与会话不匹配');
    return real;
  }

  async function sessionCwd(session: unknown, hint: unknown): Promise<string> {
    if (typeof session !== 'string' || !isSafe(session)) throw new HttpError(400, '会话 id 不合法');
    const known = deps.manager.knownCwd(session) ?? (await deps.sessions.findCwd(session));
    if (known) return normalizeDir(known);
    if (typeof hint === 'string' && hint.trim()) {
      const key = pathKey(normalizeDir(hint));
      const ws = deps.workspaces.list().list.find((w) => pathKey(normalizeDir(w.path)) === key);
      if (ws) return normalizeDir(ws.path);
    }
    throw new HttpError(404, '找不到该会话的工作目录');
  }

  /** 在服务端桌面上弹窗口的操作只接受本机连接：远程设备看不到这些窗口（前端远程时也不显示这些按钮） */
  function onlyLocal(req: IncomingMessage): void {
    if (!fromLocal(req)) throw new HttpError(403, '远程连接不能在服务器桌面上打开窗口');
  }

  /**
   * 新会话草稿（还没有记录）的探测进程会在 cwd 里新起一个 claude：只允许 Cosyee 已知的工作空间。
   * 返回是否按草稿处理；draft 为真但 cwd 不在工作空间列表里时 400。
   */
  function draftCwd(draft: unknown, cwd: string | undefined): boolean {
    if (draft !== true) return false;
    if (!cwd) throw new HttpError(400, '新会话需要 cwd');
    const key = pathKey(normalizeDir(cwd));
    if (!deps.workspaces.list().list.some((w) => pathKey(normalizeDir(w.path)) === key)) {
      throw new HttpError(400, 'cwd 不是已打开的工作空间');
    }
    return true;
  }

  async function runPick(
    res: ServerResponse,
    l: PickLock,
    o: { mode: PickMode; title: string; startDir?: string },
  ) {
    if (l.busy) throw new HttpError(409, '已有选择窗口打开');
    const ac = new AbortController();
    // 客户端中途断开（刷新页面、关标签）：关掉选择窗口，否则它一直占着锁，之后的选择都 409。
    // 要听 res 的 close：读完请求体后 req 的 close 早就发过了，挂在 req 上永远等不到。
    const onClose = () => { if (!res.writableFinished) ac.abort(); };
    if (res.destroyed) throw new HttpError(499, '请求已取消');
    res.on('close', onClose);
    l.busy = true;
    try {
      return await pick({ ...o, signal: ac.signal });
    } catch (e) {
      if (ac.signal.aborted) throw new HttpError(499, '请求已取消');
      throw new HttpError(500, `无法打开选择窗口: ${e instanceof Error ? e.message : e}`);
    } finally {
      res.off('close', onClose);
      l.busy = false;
    }
  }

  interface StaticCompressedEntry {
    mtimeMs: number;
    size: number;
    br?: Buffer;
    gzip?: Buffer;
  }
  const staticCache = new Map<string, StaticCompressedEntry>();
  const staticCompressing = new Map<string, Promise<Buffer>>();

  async function getCompressedStatic(file: string, st: fs.Stats, enc: 'br' | 'gzip'): Promise<Buffer> {
    const existing = staticCache.get(file);
    if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
      const hit = existing[enc];
      if (hit) {
        // LRU：移到末尾
        staticCache.delete(file);
        staticCache.set(file, existing);
        return hit;
      }
    }
    const inflightKey = `${file}\0${enc}\0${st.mtimeMs}:${st.size}`;
    const inflight = staticCompressing.get(inflightKey);
    if (inflight) return inflight;
    const job = (async (): Promise<Buffer> => {
      const raw = await fs.promises.readFile(file);
      const buf =
        enc === 'br'
          ? await brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
          : await gzip(raw, { level: 6 });
      let entry = staticCache.get(file);
      if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
        entry = { mtimeMs: st.mtimeMs, size: st.size };
      }
      entry[enc] = buf;
      staticCache.delete(file);
      staticCache.set(file, entry);
      if (staticCache.size > STATIC_CACHE_MAX_ENTRIES) {
        const oldest = staticCache.keys().next().value;
        if (oldest !== undefined) staticCache.delete(oldest);
      }
      return buf;
    })().finally(() => {
      if (staticCompressing.get(inflightKey) === job) staticCompressing.delete(inflightKey);
    });
    staticCompressing.set(inflightKey, job);
    return job;
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const root = deps.webDist!;
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: '不支持的方法' });
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: '路径不合法' });
    }
    if (rel.includes('\0')) return sendJson(res, 400, { error: '路径不合法' });
    // 旧版客户端切换服务器时带 #cz-carry=…，部分 WebView 会把 # 之后的内容编码进路径发过来；
    // # 不会出现在真实的静态资源路径里，截掉后按 SPA 回退处理
    const hashAt = rel.indexOf('#');
    if (hashAt >= 0) rel = rel.slice(0, hashAt);
    let file = path.resolve(root, '.' + path.sep + rel.replace(/^[\\/]+/, ''));
    const rootResolved = path.resolve(root);
    // 防路径穿越：解析后必须仍在根目录内
    if (file !== rootResolved && !file.startsWith(rootResolved + path.sep)) return sendJson(res, 403, { error: '禁止访问' });
    let st: fs.Stats | null = null;
    try {
      st = await fs.promises.stat(file);
    } catch { /* 不存在 */ }
    if (st?.isDirectory()) {
      file = path.join(file, 'index.html');
      try {
        st = await fs.promises.stat(file);
      } catch {
        st = null;
      }
    }
    // SPA 回退：没有扩展名（或文件不存在）的路径给 index.html；带扩展名且不存在的资源返回 404
    if (!st || !st.isFile()) {
      if (path.extname(rel)) return sendJson(res, 404, { error: '文件不存在' });
      file = path.join(rootResolved, 'index.html');
      try {
        st = await fs.promises.stat(file);
      } catch {
        return sendJson(res, 404, { error: '文件不存在' });
      }
    }
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] ?? 'application/octet-stream';
    const isIndex = path.basename(file) === 'index.html';
    const compressible = STATIC_COMPRESS_EXTS.has(ext) && st.size > 0 && st.size <= STATIC_COMPRESS_MAX_BYTES;
    const cacheControl = isIndex ? 'no-cache' : 'public, max-age=31536000, immutable';
    const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
    const lastModified = st.mtime.toUTCString();
    const baseHeaders: Record<string, string | number> = {
      etag,
      'last-modified': lastModified,
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
      ...(compressible ? { vary: 'Accept-Encoding' } : {}),
    };

    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    const enc = compressible ? pickStaticEncoding(req.headers['accept-encoding']) : null;
    if (enc) {
      const buf = await getCompressedStatic(file, st, enc);
      res.writeHead(200, {
        ...baseHeaders,
        'content-type': type,
        'content-encoding': enc,
        'content-length': buf.length,
      });
      if (req.method === 'HEAD') return void res.end();
      res.end(buf);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'content-type': type,
      'content-length': st.size,
    });
    if (req.method === 'HEAD') return void res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  const perfCfg = parsePerfLogConfig();

  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const perfStart = perfCfg.enabled ? performance.now() : 0;
    let perfPath = req.url ?? '/';
    try {
      const port = deps.port();
      const bindHost = deps.host ?? '127.0.0.1';
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      perfPath = url.pathname;
      if (req.headers[TABS_EXT_TOKEN_HEADER] !== undefined && !url.pathname.startsWith(TABS_EXT_PREFIX)) {
        return sendJson(res, 403, { code: 'FORBIDDEN', error: '扩展令牌仅限扩展接口' });
      }
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        perfPath = '/.well-known/oauth-protected-resource';
        return sendJson(res, 404, {});
      }
      // 浏览器登录：GET /?token=<t>（或 /auth?token=<t>）校验通过后写 cookie 并 302 到去掉查询参数的地址。
      // Host 校验仍然先做；令牌错误一律 403，不区分原因。
      if (deps.authToken && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/auth') && url.searchParams.has('token')) {
        if (!hostAllowed(req.headers.host, port, bindHost)) throw new HttpError(403, 'Host 不允许');
        if (!tokenOk(url.searchParams.get('token') ?? undefined, deps.authToken)) throw new HttpError(403, '缺少或错误的访问令牌');
        res.writeHead(302, {
          location: '/',
          // 不加 Secure（本机 / 局域网是 http）；HttpOnly 让页面脚本读不到，SameSite=Strict 挡跨站请求
          'set-cookie': `${cookieName(port)}=${deps.authToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
          'cache-control': 'no-store',
          'content-length': 0,
        });
        res.end();
        return;
      }
      // kiro.rs 内网转发（/kiro/v1/*、/kiro/cc/v1/*）：只在 Tailscale 模式下开，鉴权用 kiro.rs 的客户端 Key，不走桌面令牌。
      // 不查 Origin：要带 Key 才能用，网页里的 tailnet 应用（CORS 由 kiro.rs 处理）也要能调。
      if (url.pathname === KIRO_TAILNET_PREFIX || url.pathname.startsWith(KIRO_TAILNET_PREFIX + '/')) {
        const upstream = kiroUpstreamPath(url.pathname);
        if (bindHost !== TAILSCALE_MODE || !deps.kiro || !upstream || !deps.kiro.tailnetKey.enabled()) {
          throw new HttpError(404, '未找到');
        }
        if (!hostAllowed(req.headers.host, port, bindHost)) throw new HttpError(403, 'Host 不允许');
        const running = deps.kiro.proxy.serviceState().proxy === 'ready';
        return forwardToKiro(req, res, running ? deps.kiro.proxy.port() : null, upstream + url.search);
      }
      // CodeBuddy 网关（/codebuddy/v1/*）：鉴权用网关 key（主代理账号的内部 key 或共享 key），不走桌面令牌。
      // 本机请求恒放行；其它设备要 Tailscale 模式且内网开关打开。
      if (url.pathname === CODEBUDDY_GATEWAY_PREFIX || url.pathname.startsWith(CODEBUDDY_GATEWAY_PREFIX + '/')) {
        const gw = deps.codebuddyGateway?.();
        if (!gw) throw new HttpError(404, '未找到');
        if (!fromLocal(req) && (bindHost !== TAILSCALE_MODE || !deps.codebuddyKeys?.enabled())) throw new HttpError(404, '未找到');
        if (!hostAllowed(req.headers.host, port, bindHost)) throw new HttpError(403, 'Host 不允许');
        return gw.handle(req, res, url.pathname.slice(CODEBUDDY_GATEWAY_PREFIX.length));
      }
      if (url.pathname.startsWith(TABS_EXT_PREFIX)) {
        // Chrome 扩展后台发 GET 时不带 Origin：带了就必须是扩展来源；不带时只认令牌（网页跨域带自定义头必经预检，预检带 Origin 会被拒）。
        const origin = req.headers.origin;
        const extensionId = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin ?? '')?.[1];
        const pair = url.pathname === TABS_EXT_PREFIX + 'pair';
        if (!deps.tabs || (origin !== undefined || pair ? !extensionId : false) || !fromLocal(req) || !hostAllowed(req.headers.host, port, bindHost)) {
          return sendJson(res, 403, { code: 'FORBIDDEN', error: '扩展来源不允许' });
        }
        const profileId = pair ? undefined : deps.tabs.pairings.authenticate(extensionId, req.headers[TABS_EXT_TOKEN_HEADER]);
        if (!pair && !profileId) return sendJson(res, 403, { code: 'FORBIDDEN', error: '扩展令牌无效' });
        await handleTabsRoute(deps.tabs, req, res, url, readJson, sendJson, { extensionId, profileId });
        return;
      }
      // 令牌放最前面：没带令牌的请求不暴露任何其它信息（请求头或 cookie 任一匹配即可）。
      // Agent 令牌（x-cosyee-agent-token）只允许访问 /api/2fa/agent/*、/api/mail/agent/*、/api/video/agent/*、/api/browser/agent/*、/api/delegate/agent/*、/api/offices/agent/*、/api/toolkit/agent/* 、草图自检渲染与 evolve 包装脚本路由，不能用于其它路由。
      const isAgentRoute =
        AGENT_ROUTE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
        (req.method === 'POST' && url.pathname === '/api/browser/handoff') ||
        AGENT_EXACT_ROUTES.has(url.pathname);
      const agentHeader = req.headers['x-cosyee-agent-token'];
      const agentOk = Boolean(deps.agentToken && tokenOk(agentHeader, deps.agentToken));
      const authedReq = req as IncomingMessage & { authKind?: 'session' | 'agent' };
      if (isAgentRoute) {
        if (agentHeader !== undefined) {
          if (!agentOk) throw new HttpError(403, '缺少或错误的代理访问令牌');
          authedReq.authKind = 'agent';
        } else if (/^\/api\/browser\/agent\/tabs(?:\/|$)/.test(url.pathname)) {
          throw new HttpError(403, '缺少或错误的代理访问令牌');
        } else if (deps.authToken && !requestAuthorized(req.headers, port, deps.authToken)) {
          throw new HttpError(403, '缺少或错误的访问令牌');
        } else {
          authedReq.authKind = 'session';
        }
      } else {
        if (deps.authToken && !requestAuthorized(req.headers, port, deps.authToken)) throw new HttpError(403, '缺少或错误的访问令牌');
        // 非 agent 路由若带了合法 x-cosyee-agent-token 仍标记为 agent，防止网页模式下绕过敏感操作鉴权
        authedReq.authKind = agentOk ? 'agent' : 'session';
      }
      if (!hostAllowed(req.headers.host, port, bindHost)) throw new HttpError(403, 'Host 不允许');
      const origin = req.headers.origin;
      if (!originAllowed(typeof origin === 'string' ? origin : undefined, port, bindHost)) throw new HttpError(403, 'Origin 不允许');

      if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
        await route(req, res, url);
        return;
      }
      if (url.pathname === '/ws') throw new HttpError(426, '需要 WebSocket 升级');
      if (deps.webDist) return await serveStatic(req, res, url);
      throw new HttpError(404, '未找到');
    } catch (e) {
      if ((perfPath === '/api/vm-policy' || perfPath === '/api/account-place') && (!(e instanceof HttpError) || e.status >= 500 && e.status !== 503)) {
        console.error(`[http] ${perfPath}`, e);
        const readFailure = perfPath === '/api/vm-policy' && e instanceof VmPolicyReadError;
        const error = readFailure ? e.message : perfPath === '/api/vm-policy' ? '虚拟机策略操作失败' : '保存账号运行位置失败';
        if (!res.headersSent) sendJson(res, readFailure ? 503 : 500, { error });
        else res.destroy();
        return;
      }
      const status = e instanceof HttpError ? e.status : 500;
      const accountRoute = /^\/api\/(?:(?:agy-|codex-|codebuddy-|dsh-|pi-)?accounts(?:\/|$)|kiro\/login(?:\/|$)|account-(?:usage|disabled|max-runs)$|quota-panel-account$|delegate-default-account$|engines$)/.test(perfPath);
      const message = accountRoute && !(e instanceof HttpError) ? '账号或引擎操作失败' : e instanceof Error ? e.message : String(e);
      if (!res.headersSent) sendJson(res, status, { error: message, ...(e instanceof VaultLockedError || e instanceof KeepLoginConflict ? { code: e.code } : {}) });
      else res.destroy();
    } finally {
      if (perfCfg.enabled) {
        const dur = performance.now() - perfStart;
        if (dur >= perfCfg.slowMs) {
          logSlowHttp(req.method ?? 'GET', perfPath, res.statusCode || 0, dur);
        }
      }
    }
  };
}

function isSafe(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id);
}

const PACK_AGENT_PREFIXES = ['/api/offices/agent/', '/api/toolkit/agent/'] as const;
const AGENT_ROUTE_PREFIXES = ['/api/2fa/agent/', '/api/mail/agent/', '/api/video/agent/', '/api/browser/agent/', '/api/delegate/agent/', '/api/evolve/trace/', ...PACK_AGENT_PREFIXES] as const;
const AGENT_EXACT_ROUTES: ReadonlySet<string> = new Set([
  '/api/sketch/check',
  '/api/sketch/svg',
  '/api/evolve/report',
  '/api/evolve/points',
  '/api/evolve/hello-event',
  '/api/evolve/cli-event',
  '/api/evolve/list',
  '/api/evolve/apply',
  '/api/evolve/merge',
  '/api/evolve/revert',
  '/api/evolve/replay-result',
  '/api/evolve/resolve',
  '/api/evolve/triage',
  '/api/evolve/skill-opt',
  '/api/evolve/upstream',
  '/api/evolve/stage-result',
  '/api/evolve/trigger-eval',
]);

export type ParsedRange = { start: number; end: number } | 'invalid' | null;

/** 解析 HTTP Range 请求头（支持 bytes=a-b、bytes=a-、bytes=-n）；无 Range 返回 null，非法/越界返回 'invalid' */
export function parseRange(header: string | undefined, size: number): ParsedRange {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || size <= 0) return 'invalid';
  const [, a, b] = m;
  if (!a && !b) return 'invalid';
  if (!a) {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(a);
  if (!Number.isSafeInteger(start) || start >= size) return 'invalid';
  if (!b) return { start, end: size - 1 };
  const rawEnd = Number(b);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return 'invalid';
  return { start, end: Math.min(rawEnd, size - 1) };
}

function sendPathRange(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  size: number,
  baseHeaders: Record<string, string | number>,
): void {
  const r = parseRange(typeof req.headers.range === 'string' ? req.headers.range : undefined, size);
  if (r === 'invalid') {
    res.writeHead(416, { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes', 'content-length': 0 });
    res.end();
    return;
  }
  if (r) {
    res.writeHead(206, {
      ...baseHeaders,
      'accept-ranges': 'bytes',
      'content-range': `bytes ${r.start}-${r.end}/${size}`,
      'content-length': r.end - r.start + 1,
    });
    const stream = fs.createReadStream(file, { start: r.start, end: r.end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'accept-ranges': 'bytes', 'content-length': size });
  if (size === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function sendHandleRange(
  req: IncomingMessage,
  res: ServerResponse,
  handle: fs.promises.FileHandle,
  size: number,
  baseHeaders: Record<string, string | number>,
): void {
  const r = parseRange(typeof req.headers.range === 'string' ? req.headers.range : undefined, size);
  if (r === 'invalid') {
    void handle.close();
    res.writeHead(416, { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes', 'content-length': 0 });
    res.end();
    return;
  }
  if (r) {
    res.writeHead(206, {
      ...baseHeaders,
      'accept-ranges': 'bytes',
      'content-range': `bytes ${r.start}-${r.end}/${size}`,
      'content-length': r.end - r.start + 1,
    });
    const stream = handle.createReadStream({ start: r.start, end: r.end, autoClose: true });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'accept-ranges': 'bytes', 'content-length': size });
  if (size === 0) {
    void handle.close();
    res.end();
    return;
  }
  // 句柄已按 O_NOFOLLOW + dev/ino 校验过；流结束 / 出错 / 客户端断开时由 autoClose 关闭
  const stream = handle.createReadStream({ start: 0, end: size - 1, autoClose: true });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/** 解析视频时间戳：支持秒数（number 或纯数字字符串）以及 MM:SS(.ms) / HH:MM:SS(.ms) */
export function parseVideoTime(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const parts = s.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!parts.every((p) => /^\d+(?:\.\d+)?$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return nums[0]! * 60 + nums[1]!;
  return nums[0]! * 3600 + nums[1]! * 60 + nums[2]!;
}

/** 根据音频魔数判定 MIME：RIFF 开头为 WAV，否则为 MP3（Edge TTS 输出） */
export function ttsAudioContentType(buf: Buffer): 'audio/wav' | 'audio/mpeg' {
  return buf.length >= 4 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    ? 'audio/wav'
    : 'audio/mpeg';
}

function videoFailureStatus(code: VideoErrorCode): number {
  switch (code) {
    case 'UNSUPPORTED_URL':
    case 'TOO_LONG':
      return 400;
    case 'AUTH_REQUIRED':
      return 401;
    case 'SECURITY_BLOCK':
    case 'PAID_CONTENT':
      return 403;
    case 'UNAVAILABLE':
    case 'EMPTY_RESULT':
      return 404;
    case 'BROWSER_BUSY':
    case 'CANCELLED':
      return 409;
    case 'COOLDOWN':
    case 'DAILY_LIMIT':
      return 429;
    case 'NETWORK':
      return 502;
    case 'COMPONENT_MISSING':
      return 503;
    default:
      return 500;
  }
}

function parseMode(v: unknown): PickMode {
  if (v === 'mixed' || v === 'files' || v === 'folders') return v;
  if (v === undefined || v === null) return supportsMixed ? 'mixed' : 'files';
  throw new HttpError(400, 'mode 不合法');
}
