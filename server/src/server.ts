// 组装并启动服务：HTTP + WebSocket。index.ts 与 smoke 脚本都通过 startServer 使用它。
import { getProxyReadiness, waitProxyReady, onProxyRuntimeChange } from './proxy/runtime.js';
import { GenericDelegateBackend } from './engine/host/delegateBackend.js';
import { bindLocalDelegates, holdLocalDelegates } from './engine/host/bindLocalDelegates.js';
import { piPlacement } from './engine/host/piPlacement.js';
import { CliFileWatch, cliFiles } from './engine/host/cliFiles.js';
import type { LocalDualOptions } from './engine/host/localTypes.js';
import type { DelegateBackend } from './delegate/backend.js';
import { DualApplication } from './engine/host/application.js';
import { configuredClaudeAccount, createDefaultInventory } from './engine/host/defaultInventory.js';
import type { UsageLedgerOptions } from './engine/host/usageLedger.js';
import { ledgerAccountKind } from './engine/host/ledgerAccountKind.js';
import type { RegistryOptions } from './engine/runtime/index.js';
import { bootFeatures, featureApi } from './features.js';
import { ApplicationPlugins } from './engine/host/applicationPlugins.js';
import { ProxyService } from './proxy/service.js';
import { createProxyKernelAdapter } from './components/proxyKernel.js';
import crypto from 'node:crypto';
import { spawn, type SpawnOptions } from 'node:child_process';
import type { AccountFamily, AccountKey } from '@cosyee/shared';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeIdleCompact } from '@cosyee/shared';
import { backendForGroup, DELEGATE_BACKEND_IDS, familyForBackend, isDelegateBackendId, KIROCLI_NOT_INSTALLED, type AccountRef, type ClientMsg, type DelegateAccountGroup, type DelegateBackendId, type DelegateModelList, type PriceTable, type ServerMsg, type SubagentAccountOption, type UsageInfo } from '@cosyee/shared';
import { WebSocket, WebSocketServer } from 'ws';
import { AccountProvider } from './account.js';
import { AgyAccounts } from './accounts/agy.js';
import { CodeBuddyAccounts } from './accounts/codebuddy.js';
import { CheckinService } from './checkin/index.js';
import { MailRouting, MailService, attachMailRoutingVault, ensureMailPlugin } from './mail/index.js';
import { AddressService } from './address/index.js';
import { DshAccounts } from './accounts/dsh.js';
import { CodexAccounts } from './accounts/codex.js';
import { PiAccounts } from './accounts/pi.js';
import { Accounts, DEFAULT_ID, type VmLogin } from './accounts/index.js';
import { AGY_TEST_PROMPT, pickAgyTestModel } from './accounts/agy-reset-probe.js';
import { AGY_GUEST_INSTALL, KIRO_GUEST_INSTALL } from './engine/host/virtualPlacement.js';
import { loginProfileId, type LoginProfileType } from './egress/loginProfile.js';
import { isIsolatedDir } from './accounts/isolated.js';
import { claudeCliInstalledForSubagents, filterSubagentAccountsForMode, subagentUnavailableReason } from './accounts/subagent-accounts.js';
import { hasKiroCredential, isLegacyKiro, isVmKiro } from './accounts/api-config.js';
import { AccountService } from './accounts/account-service.js';
import { acquireAccountUse, assertAccountAvailable } from './accounts/account-purge.js';
import { DEFAULT_CODEBUDDY_MODEL_MAP } from './codebuddy/anthropic.js';
import { CodeBuddyGateway } from './codebuddy/gateway.js';
import { GatewayKeyStore, keyEquals } from './codebuddy/keys.js';
import { findClaude, setBeforeClaudeEnv, setClaudeApiResolver } from './claude/bin.js';
import { Manager, RESUME_STAGGER_MS } from './claude/manager.js';
import type { RunnerTimings } from './claude/runnerTypes.js';
import { isEngineId, SessionEngines } from './engine/sessionEngines.js';
import { isAcpEngine, type EngineId } from './engine/types.js';
import { AcpPool, AgyBackend } from './delegate/acp.js';
import { ClaudeBackend } from './delegate/claudeBackend.js';
import { cachedMappedDelegateModels } from './delegate/parse/claude.js';
import { CodeBuddyBackend, codebuddyAcpFlavor, setCodeBuddyQuotaSink } from './delegate/codebuddyAcp.js';
import { CodeBuddyCli } from './delegate/codebuddyCli.js';
import { KiroCliBackend, kirocliAcpFlavor, setKiroCliAuth } from './delegate/kirocliAcp.js';
import { KiroCli } from './delegate/kirocliCli.js';
import { KirocliAccountSource } from './accounts/kirocli-env.js';
import { KiroTokenSource } from './kiro/accessToken.js';
import { DshBackend, dshAcpFlavor } from './delegate/dshAcp.js';
import { dshNodeError } from './delegate/dsh.js';
import { MIN_CODEX_VERSION, versionLess } from './delegate/codexProtocol.js';
import { DshCli } from './delegate/dshCli.js';
import { resolveCodexInfo } from './delegate/codex.js';
import { CodexBackend, CodexPool } from './delegate/codexAppServer.js';
import { type CodexAccountSource } from './delegate/parse/codex.js';
import { CodexCli } from './delegate/codexCli.js';
import { PiBackend } from './delegate/piBackend.js';
import { PiCli } from './delegate/piCli.js';
import { createBrowserGate, createCanRun, createHostGate } from './hostGate.js';
import { accountCandidates, setDefaultRouteDeps, type RouteDeps } from './delegate/routes.js';
import { BrowserInstall } from './browser/install.js';
import { createLoginStates } from './browser/loginState.js';
import { KeepLoginService } from './browser/keepLogin.js';
import { createLoginStore } from './vault/loginStore.js';
import { createSnapshotService } from './vault/snapshotService.js';
import { setBrowserCallerReleaser, setBrowserSessionLookup } from './browser/caller.js';
import { BrowserManager } from './browser/manager.js';
import { loginPagePath, VmBrowserEntry } from './browser/vm/entry.js';
import { ensureBrowserPlugin, shq } from './browser/skill.js';
import { ensureSocialPlugin } from './social/skill.js';
import { createAgyAdapter } from './components/agy.js';
import { createBrowserAdapter } from './components/browser.js';
import { createClaudeAdapter } from './components/claude.js';
import { createCodeBuddyAdapter } from './components/codebuddy.js';
import { createKiroCliAdapter } from './components/kirocli.js';
import { createDshAdapter } from './components/dsh.js';
import { createGhAdapter } from './components/gh.js';
import { GhEngine } from './gh/engine.js';
import { createFfmpegAdapter } from './components/ffmpeg.js';
import { createAndroidAdapter } from './components/android.js';
import { createYtdlpAdapter } from './components/ytdlp.js';
import { FfmpegEngine } from './video/ffmpegEngine.js';
import { YtdlpEngine } from './video/ytdlpEngine.js';
import { VideoService } from './video/service.js';
import { ensureVideoPlugin } from './video/skill.js';
import { ensureDelegateProbePlugin } from './delegateProbe/skill.js';
import { ensureBuiltinSkillCreatorPlugin } from './builtinSkillCreator/skill.js';
import { ensureEngineOnboardingPlugin } from './engineOnboarding/skill.js';
import { ensureUiDesignPlugin } from './uiDesign/skill.js';
import { ensureSketchPlugin } from './sketchSkill/skill.js';
import { createCodexAdapter } from './components/codex.js';
import { createPiAdapter } from './components/pi.js';
import { createKiroAdapter } from './components/kiro.js';
import { createServerAdapter } from './components/server.js';
import { ComponentUpdater } from './components/updater.js';
import { createPackAdapter } from './pack/adapter.js';
import { registerPackRebuild } from './pack/api.js';
import { PackManager } from './pack/manager.js';
import { DrainController } from './drain.js';
import { RebuildOrchestrator } from './rebuild/index.js';
import { cleanupPreviousChildren, initChildRegistry, removeOwnJournal } from './childRegistry.js';
import { Journal } from './proxy/monitor/tracker.js';
import { officesPack } from './offices/pack.js';
import { ensureOfficesPlugin } from './offices/skill.js';
import { createCtx7PartLogin } from './toolkit/ctx7Part.js';
import { toolkitPack } from './toolkit/pack.js';
import { ensureToolkitPlugin } from './toolkit/skill.js';
import { SessionActivityService } from './activity.js';
import { beginSpan, openObservability, type ObservabilityHost } from './observability/host.js';
import { createHandler, fromLocal, hostAllowed } from './http.js';
import { CapabilityService } from './capabilities/service.js';
import { KeywordRoutes } from './capabilities/generator.js';
import { KiroService } from './kiro/index.js';
import { openUsageBooks } from './usageBooks.js';
import { ToolResults } from './toolResults/index.js';
import { scheduler } from './scheduler/index.js';
import { MemorySchedulerPersist } from './scheduler/engine.js';
import { SqliteSchedulerPersist } from './scheduler/db.js';
import { scheduleMailbox } from './scheduler/remote.js';
import { ScheduleService } from './scheduler/tasks.js';
import { setLedgerSink } from './ledger/sink.js';
import { KiroBalanceCollector, recordClaudeUsageSnapshot, recordCodeBuddyQuotaSnapshot, recordKiroBalanceSnapshot, setClaudeRateLimitListener } from './ledger/collect/index.js';
import { Pins } from './pins.js';
import { PricingService } from './pricing.js';
import { Replies } from './replies.js';
import { startUploadSweeper } from './uploads.js';
import { Previews } from './preview.js';
import type { AssocProbe, Spawner } from './reveal.js';
import { defaultCollabWorkspace, codexDefaultAccountHome, cosyeeHome, baseClaudeHome, subagentAccountDir, isSafeId, normalizeDir, pathKey } from './paths.js';
import { listLocalAgentNames, setRemoteAgentsProvider } from './delegate/agents.js';
import { RemoteBackend } from './delegate/remote.js';
import { CollabDb } from './collab/db.js';
import { CollabExecutor } from './collab/executor.js';
import { Mailbox } from './collab/mailbox.js';
import { CollabPeers } from './collab/peers.js';
import { SessionMessenger } from './collab/sessionMsg.js';
import { resolveAgy } from './delegate/agy.js';
import type { AvailableModel } from './delegate/models.js';
import { AgyCli } from './delegate/agyCli.js';
import { DelegateRecorder } from './delegate/record.js';
import { delegateQuota } from './delegate/quota.js';
import { setDelegatePluginDir } from './delegate/jobs.js';
import { TAILSCALE_MODE, connectionAllowed, isLoopbackAddr, listenAddress, originAllowed, requestAuthorized } from './security.js';
import { Sessions } from './sessions.js';
import { AcpTranslatePools, translateFlavor, type AcpTranslateDeps } from './translate/acpRunner.js';
import { runAuxiliaryText } from './translate/auxiliaryText.js';
import { cleanSessionTitle, TITLE_SYSTEM_PROMPT } from './claude/autotitle.js';
import { createClaudeRunner } from './translate/claudeRunner.js';
import { createCodexRunner } from './translate/codexRunner.js';
import { StaleTranslateAccountError, TranslateEngine } from './translate/engine.js';
import { createPiRunner } from './translate/piRunner.js';
import { fallbackKind, routeFactory, TranslateService, type TranslateServiceOptions } from './translate/service.js';
import { TranslationStore } from './translate/store.js';
import { cachePointToRequest, emitLedgerRequest } from './ledger/collect/common.js';
import { resolvePiInfo } from './delegate/pi.js';
import { Trash } from './trash.js';
import { randomUUID } from 'node:crypto';
import { TabsAi } from './tabs/ai.js';
import { TabsService } from './tabs/service.js';
import { VaultAi } from './vault/ai.js';
import { VaultService } from './vault/index.js';
import { StopStore } from './stops.js';
import { ToolProfiles } from './toolProfiles.js';
import { ToolStatsStore } from './toolStats.js';
import { CompactStatsStore } from './compactStats.js';
import { DotState } from './state.js';
import { UsageProvider, agyQuotaToUsage, fetchUsage, fetchAgyUsage, fetchVmQuota, parseCodexUsage, fetchIsolatedClaudeQuota, quotaInfoToAgy, type VmQuotaBridge } from './usage.js';
import { CliModelProbes, CliModelsDisk, CliModelsProvider, fetchCliModels, fetchIsolatedClaudeModels, fetchVmModels, type FetchedModels, type VmModelsBridge } from './cliModels.js';
import { HttpError, MAX_PLAN_SESSIONS, StateStore, Workspaces } from './workspaces.js';
import { setDelegateTuning } from './delegate/tuning.js';
import { Speech } from './speech/index.js';
import { TwoFaService } from './twofa/index.js';
import { ensureTwoFaPlugin } from './twofa/skill.js';
import { ensureShipPlugin } from './ship/skill.js';
import { findSourceRepo, setProjectSectionWrapper, setSourceRepo } from './skillAssets.js';
import { setUserAssetsRoot, syncStartupAssets } from './evolve/userAssets.js';
import { setWorkspaceSource } from './evolve/roots.js';
import { EvolveService } from './evolve/service.js';
import { createClaudeOneShot, type OneShotModelFn, type ClaudeOneShotDeps } from './evolve/triggerEval.js';
import { createEngineRunnerFactory, runVmAccountTest, type TranslateRunnerFactory, type TextRouteStep, type VmAccountTestDeps } from './engine/host/oneshotRunner.js';
import { createScheduledAgent } from './engine/host/automation.js';
import { createLegacySessionPort } from './engine/host/legacySession.js';
import { createLegacyAgent } from './scheduler/legacySession.js';
import { scheduleNotice } from './engine/host/scheduleNotice.js';
import { createGlobalNotifier } from './engine/host/notifier.js';
import type { AgentDeps } from './scheduler/executors/agent.js';
import { NetworkService } from './tailnet/watch.js';
import { AndroidService } from './android/service.js';
import { ANDROID_SERIAL_RE } from '@cosyee/shared';
import { MirrorOwners, attachTunnel, tunnelPortAllowed } from './android/share.js';
import { TailnetApi } from './tailnet/api.js';
import { TailnetNodes } from './tailnet/nodes.js';
import { RdpStatsSampler } from './tailnet/rdpStats.js';
import { TransferService } from './tailnet/transfer.js';
import { ensureEvolvePlugin, watchSkillAssets } from './evolve/skill.js';
import { SKILL_NAME_BY_DIR } from './evolve/targets.js';
import { readGlobalInjection } from './hello/global.js';
import { agentCommand } from './agentCommand.js';
import { ensureHelloPlugin, helloWrapperPath } from './hello/skill.js';
import { parsePerfLogConfig, startEventLoopMonitor } from './perfLog.js';
import { TerminalManager } from './terminal/index.js';

/** state.json 里最多保留多少个会话的配置记录（超出丢最久没用的） */
const MAX_SESSION_CONFIGS = 2000;
/** state.json 里计划记录的上限：每会话最多 20 条，总会话最多 2000 个（超出淘汰最旧） */
const MAX_PLANS_PER_SESSION = 20;

/** Pi 模型档位统一把 off 写成 none；保持声明顺序并去重 */
function piEffortValue(effort: string): string {
  return effort === 'off' ? 'none' : effort;
}
function normalizePiEfforts(efforts: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(efforts)) return undefined;
  const out: string[] = [];
  for (const effort of efforts) {
    const value = piEffortValue(effort);
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(HERE, '..');

export interface StartOptions {
  /** Process-local trusted authority only. No HTTP or persisted session override. */
  phase3?: LocalDualOptions['phase3'];
  /** Trusted process configuration only. Never accept adapters or routing over HTTP. */
  enginePlacement?: Required<Pick<LocalDualOptions, 'routing' | 'codexGuest'>> & (
    { piAdapter: NonNullable<LocalDualOptions['piAdapter']>; piGuest?: never } & Pick<LocalDualOptions, 'piLaunch'>
    | { piGuest: () => Promise<import('./engine/contract.js').GuestInstall>; piAdapter?: never; piLaunch?: never });
  /** 默认读 COSYEE_PORT，再默认 7878；传 0 则随机端口（测试用） */
  port?: number;
  /** 指定 claude 可执行文件（默认自动查找） */
  claudePath?: string;
  /** 覆盖 web/dist 目录；传 null 表示不托管静态文件 */
  webDist?: string | null;
  timings?: Partial<RunnerTimings>;
  /** state.json 位置，默认 COSYEE_HOME 或 ~/.cosyee */
  stateFile?: string;
  /** 版本号；不传则读 server/package.json（打包成单文件后读不到，由调用方传入） */
  version?: string;
  /** 源码仓库根目录（源码模式：内置 skill 可自我优化）；不传则按运行位置判断，null 表示安装版 */
  sourceRepo?: string | null;
  /** 桌面版访问令牌：设置后每个 HTTP 请求与 WS 升级都必须带 x-cosyee-token 头，否则 403；不设置则行为不变（网页版） */
  authToken?: string;
  /**
   * 监听地址，默认 127.0.0.1；0.0.0.0 / 具体 IP 时 Host / Origin 白名单随之放宽（见 security.allowedHostnames）。
   * 'tailscale'：只接受本机和 tailnet 内的连接（见 security.TAILSCALE_MODE）。
   */
  host?: string;
  /** 「在文件管理器中打开」用的 spawn（测试替换，默认 explorer.exe / open / xdg-open） */
  spawner?: Spawner;
  /** Windows「用默认应用打开」前查扩展名有没有默认程序（测试替换，默认走 `cmd /c assoc`） */
  assocProbe?: AssocProbe;
  observability?: boolean;
  /** 本机发来 POST /api/shutdown 时调用（见 http.ts）；不传则没有这个接口 */
  onShutdown?: () => void;
  /** 价格表来源（测试替换）；默认定期从官方页面更新，缓存放在 state.json 同目录的 pricing.json */
  pricing?: { table(): PriceTable; start?(): void; stop?(): void };
  usageV2?: boolean;
  /** 模型列表的拉取（测试替换，默认起一个 claude 进程发 initialize） */
  fetchCliModels?: (dir: string | null) => Promise<FetchedModels | null>;
  /** false = 模型列表不落盘（测试用） */
  cliModels?: false;
  /** 启动后在后台下载语音运行库和模型（朗读、语音输入、通话首次使用不用等） */
  prefetchSpeech?: boolean;
  /** Tailscale HTTPS 入口（见 tailscaleHttps.ts），经 /api/bootstrap 告诉网页 */
  httpsUrl?: () => string | null;
  /** 本机 MagicDNS 全名（kiro.rs 内网访问地址用） */
  tailnetDns?: () => string | null;
  /** 2FA GitHub 同步用的 fetch（测试可替换） */
  twoFaFetch?: typeof globalThis.fetch;
  /** 2FA 获取 GitHub Token 的函数（测试可替换） */
  twoFaGetToken?: () => Promise<string>;
  /** 2FA Agent 令牌（测试可覆盖，默认每次启动随机生成） */
  agentToken?: string;
}

export interface RunningServer {
  port: number;
  /** 本次启动生成的 2FA Agent 令牌（仅限 /api/2fa/agent/*） */
  agentToken: string;
  manager: Manager;
  sessions: Sessions;
  workspaces: Workspaces;
  store: StateStore;
  pins: Pins;
  trash: Trash;
  stops: StopStore;
  evolve: EvolveService;
  /** 优雅关闭：断开 WS、停止 HTTP、结束所有 claude 进程。 */
  stop(): Promise<void>;
}

function readVersion(): string {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SERVER_ROOT, 'package.json'), 'utf8')) as { version?: string };
    return j.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function findExtDist(): string | null {
  // 工具箱「Chrome 扩展」的安装源：包内 chrome-extension/（bundle.mjs 复制）；源码运行：chrome-extension/dist
  for (const dir of [path.join(HERE, 'chrome-extension'), path.resolve(SERVER_ROOT, '..', 'chrome-extension', 'dist')]) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  }
  return null;
}

function findWebDist(): string | null {
  // 独立服务端包（server/scripts/bundle.mjs）：server.mjs 同目录下的 web/；源码运行：仓库里的 web/dist
  for (const dir of [path.join(HERE, 'web'), path.resolve(SERVER_ROOT, '..', 'web', 'dist')]) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return null;
}

export interface StartOptions {
  /** 仅测试时缩短 WebSocket 心跳间隔 */
  heartbeatMs?: number;
}

const HEARTBEAT_MS = 30_000;

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const bindHost = opts.host ?? process.env.COSYEE_HOST ?? '127.0.0.1';
  if (bindHost !== TAILSCALE_MODE && !net.isIPv4(bindHost)) throw new Error(`监听地址必须是 IPv4 地址或 tailscale: ${bindHost}`);
  const setting = process.env.COSYEE_ENGINE_V2;
  if (setting !== undefined && opts.enginePlacement) throw new Error('不能同时配置两套引擎执行环境');
  if (setting === 'off') console.warn('[engine-v2] 本次启动已关闭新引擎，会话走本机网络，不经过账号绑定的出口');
  let opened: import('./engine/host/processPlacement.js').OpenedPlacement | undefined;
  const store = new StateStore(opts.stateFile);
  const features = bootFeatures(store, opts);
  const mode = opts.enginePlacement ? null : features.engineV2.placement.active;
  let topology: import('./egress/topology.js').TopologyService | undefined;
  const sources: Pick<import('./egress/topology.js').TopologyOptions, 'accounts' | 'browsers' | 'push'> = { accounts: async () => [],
    browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} } };
  let rollback: () => void | Promise<void> = () => store.closeAccounts();
  const home = opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome();
  try {
    const { openPlacementOrBlocked, openProcessTopology } = await import('./engine/host/processPlacement.js');
    // 账号与浏览器服务稍后才创建；它们的变动由接线处调用 topology.changed()。
    const accounts = () => sources.accounts();
    const browsers: typeof sources.browsers = {
      list: () => sources.browsers.list(), byProfiles: ids => sources.browsers.byProfiles(ids),
      stop: id => sources.browsers.stop(id), onChange: () => () => {},
    };
    if (mode) {
      opened = await openPlacementOrBlocked(home, mode, { accounts, browsers, push: msg => sources.push?.(msg) });
      topology = opened.placement.topology;
      if (opened.problem) {
        features.engineV2.placement.problem = opened.problem;
        console.warn(`[engine-v2] 这次不能运行，界面照常打开：${opened.problem}`);
      }
    } else {
      // 未启用时只供查看：不推送，避免账号变化触发虚拟机查询；配置损坏也不影响启动。
      topology = await openProcessTopology(home, { accounts, browsers }).then(x => x.topology, () => {
        console.warn('[topology] 虚拟机与网络配置无法读取，本次不可查看');
        return undefined;
      });
    }
    await store.load();
    return await assembleServer(opts, bindHost, store, features, cleanup => { rollback = cleanup; }, topology, sources, opened);
  } catch (error) {
    try { await rollback(); } catch { console.error('[accounts] 启动失败后清理异常'); }
    if (opened) await opened.placement.close();
    else await topology?.close();
    throw error;
  }
}

async function assembleServer(
  opts: StartOptions, bindHost: string, store: StateStore,
  features: ReturnType<typeof bootFeatures>,
  onStartupFailure: (cleanup: () => void | Promise<void>) => void,
  topology: import('./egress/topology.js').TopologyService | undefined,
  topologySources: Pick<import('./egress/topology.js').TopologyOptions, 'accounts' | 'browsers' | 'push'>,
  opened?: import('./engine/host/processPlacement.js').OpenedPlacement,
): Promise<RunningServer> {
  const owned = opened?.placement;
  // 看保存的运行位置，不看虚拟机是否打开：打不开时账号仍用隔离目录，不读本机登录。
  const vmMode = opened?.mode === 'wsl2';
  const accountBindings = (owned ?? opts.enginePlacement)?.routing.bindings;
  const hostGate = createHostGate(accountBindings);
  const canRun = createCanRun(accountBindings);
  const hostBlocked = (type: string) => (id: string) => hostGate(type, id);
  // 虚拟机模式的登录在虚拟机里进行，或按各类型自己的规则先选网络
  const loginBlocked = (type: string) => vmMode ? undefined : hostBlocked(type);
  // Kiro 账号由 Claude 和 Kiro CLI 两种方式使用，任一种留着节点都不从本机联网
  const kiroBlocked = (id: string) => hostGate('claude', id) ?? hostGate('kirocli', id);
  const wantPort = opts.port ?? (process.env.COSYEE_PORT ? Number(process.env.COSYEE_PORT) : 7878);
  const accountDb = store.accountDb;
  // 先建立代理或阻断外网，再初始化可能出网的服务。
  let broadcastGlobal: (msg: ServerMsg) => void = () => {};
  const proxy = new ProxyService({ broadcast: m => broadcastGlobal(m) });
  const proxyStart = proxy.start().catch((e) => console.error('[proxy] 启动失败:', e));

  const webDist = opts.webDist === undefined ? findWebDist() : opts.webDist;

  store.inheritStageOrigins();
  setDelegateTuning(store.getDelegateTuning());
  const setMessageOrigin = (origins: typeof store.state.sendOrigins, newId: string, fromId: string) => {
    delete origins[newId];
    origins[newId] = { sessionId: fromId };
    for (const id of Object.keys(origins).slice(0, -MAX_PLAN_SESSIONS)) delete origins[id];
    store.save();
  };
  const workspaces = new Workspaces(store);
  const dots = new DotState(store);
  const engines = new SessionEngines();
  const sessionHome = opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome();
  fs.mkdirSync(sessionHome, { recursive: true });
  const sessions = new Sessions(dots, null, path.join(sessionHome, 'session-scans.json'), {
    titleFile: path.join(sessionHome, 'session-titles.sqlite'),
  });
  const delegateRecord = new DelegateRecorder(path.join(opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome(), 'delegates'), undefined, {
    forkSrcOf: id => store.state.forks[id]?.src ?? null,
  });
  // Pins 的到期回调需要 manager，manager 又需要 pins：用闭包延后取
  let notifySidebar: () => void = () => {};
  // 有状态点（橙 / 绿 / 蓝）的会话自动置顶一直保留，状态消失后空闲 15 分钟才回到工作空间；跨机会话跳过自动置顶
  const pins = new Pins(store, {
    onExpire: () => notifySidebar(),
    hasStatus: (id) => dots.dot(id) !== null,
    isPeer: (id) => !!store.getSessionPeer(id) || !!store.getSkillOptSession(id),
  });
  const stops = new StopStore(store);
  const replies = new Replies(store);
  const trash = new Trash(store, dots, pins, undefined, stops, ids => manager.preparePurge(ids));
  const toolStats = new ToolStatsStore(undefined, undefined, 5_000);
  const compactStats = new CompactStatsStore();
  // 多账号：manager / sessions 与 accounts 互相需要，同样用闭包延后取
  let accounts: Accounts | null = null;
  let closingAccounts = false;
  const accountsOpen = () => {
    try { return !closingAccounts && store.accountDb === accountDb; } catch { return false; }
  };
  let listening = false;
  const routesReady = () => listening && accountsOpen();
  const useAccount = (key: AccountKey) => accountsOpen() ? acquireAccountUse(accountDb, key) : null;
  let cancelUsage: ((id: string) => void) | undefined;
  const claudeGeneration = (id: string) => {
    if (!accountsOpen()) return;
    try {
      const generation = accounts?.currentUsageGeneration(id);
      if (generation !== undefined) {
        const row = accountDb.get({ family: 'claude', id });
        if (row?.generation === generation && (row.api || row.observation?.login.status === 'loggedIn')) return generation;
      }
    } catch { /* 不能确认原代次时禁止实时回写。 */ }
    cancelUsage?.(id);
  };
  // 只有确认为订阅账号才返回 null。委派与翻译不传目录时也只用该行的原址。
  const resolveApi = (id: string, dir?: string | null) => {
    try {
      const key = { family: 'claude', id } as const;
      if (!accountsOpen()) throw new Error();
      assertAccountAvailable(accountDb, key);
      const row = accountDb.get(key);
      if (accounts && row && row.removedAt === null && !row.disabled && !row.hiddenIdentity && !accounts.isLoggingIn(id)) {
        const original = id === DEFAULT_ID ? null : row.dir;
        if (dir === undefined || dir === original || (dir && original && pathKey(dir) === pathKey(original))) {
          if (!row.api) return null;
          const api = accounts.resolveApi(id, original);
          if (api) return api;
        }
      }
    } catch { /* 不透传数据库、凭据文件或清理锁错误。 */ }
    throw new HttpError(409, 'Claude 账号配置不可用');
  };
  let agyAccounts: AgyAccounts | null = null;
  let codexAccounts: CodexAccounts | null = null;
  let codebuddyAccounts: CodeBuddyAccounts | null = null;
  let checkin: CheckinService | null = null;
  let dshAccounts: DshAccounts | null = null;
  let piAccounts: PiAccounts | null = null;
  // 执行代次只核对已选中的 SQL 键。原身份由各池的 captureAccount 独立保留。
  let runtimeSources: Record<AccountFamily, { isLoggingIn(id: string): boolean }> | undefined;
  const executionTarget = (backend: AccountFamily | 'kirocli', id: string) => {
    if (!accountsOpen() || !runtimeSources || !isSafeId(id) || id.length > 64) return;
    if (id === DEFAULT_ID && backend !== 'claude' && backend !== 'codex') return;
    const family = backend === 'kirocli' ? 'claude' : backend;
    const key = { family, id };
    try {
      assertAccountAvailable(accountDb, key);
      const row = accountDb.get(key);
      if (!row || row.family !== family || row.id !== id || row.removedAt !== null || row.disabled !== false ||
          row.hiddenIdentity !== undefined || (id !== DEFAULT_ID && !row.dir) ||
          (backend === 'kirocli' && row.api?.kind !== 'kiro') || !Number.isSafeInteger(row.generation) ||
          row.generation < 1 || runtimeSources[family].isLoggingIn(id) || !accountsOpen()) return;
      return row;
    } catch { return; }
  };
  const executionGeneration = (backend: AccountFamily | 'kirocli', id: string) => executionTarget(backend, id)?.generation;
  const kiroTarget = (id: string) => {
    const row = executionTarget('kirocli', id);
    if (row?.dir) return { dir: row.dir, generation: row.generation };
  };
  const captureExecution = (backend: 'codebuddy' | 'kirocli', id: string) => {
    const generation = executionGeneration(backend, id);
    let current = generation !== undefined;
    return () => current && (current = executionGeneration(backend, id) === generation);
  };
  let kiro: KiroService | null = null;
  let codebuddyGateway: CodeBuddyGateway | null = null;
  const codebuddyKeys = new GatewayKeyStore();
  // 保活委派路线里用到的 agy / codex / codebuddy / dsh / kirocli 账号
  const heldAccountsFor = (backend: 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'kirocli'): string[] => {
    if (!routesReady()) return [];
    const cfg = store.state.subagents;
    const ids: string[] = [];
    for (const r of [cfg.delegate.default, ...Object.values(cfg.delegate.agents ?? {})]) {
      if (r?.backend === backend) {
        const first = accountCandidates(r.group, { model: r.model, deps: routeDeps })[0];
        if (first && !ids.includes(first)) ids.push(first);
      }
    }
    return ids;
  };
  const captureAgy = (id: string) => {
    const current = accountsOpen() && agyAccounts?.captureAccount(id);
    return () => accountsOpen() && !!current && current();
  };
  const captureDsh = (id: string) => {
    const current = accountsOpen() && dshAccounts?.captureAccount(id);
    return () => accountsOpen() && !!current && current();
  };
  const captureAcp: NonNullable<AcpTranslateDeps['captureAccount']> = (backend, id) =>
    backend === 'agy' ? captureAgy(id) : backend === 'dsh' ? captureDsh(id) : captureExecution(backend, id);
  const agyGeneration = (id: string) => executionGeneration('agy', id);
  const codebuddyGeneration = (id: string) => executionGeneration('codebuddy', id);
  const codexGeneration = (id: string) => executionGeneration('codex', id);
  const acpPool = new AcpPool({
    executionGeneration: agyGeneration,
    modelGeneration: agyGeneration,
    captureAccount: captureAgy,
    activeAccountId: () => agyAccounts?.activeId() ?? '',
    heldAccountIds: () => heldAccountsFor('agy'),
    onProcReady: (id, pid) => void agyAccounts?.refreshFromLiveProc(id, pid, { retry: true }),
    onRunFinished: (id) => void agyAccounts?.refreshFromLiveProc(id),
  });
  // 账本：Kiro 账号每轮结束后节流查余额（只在 kiro.rs 已运行时查，不额外启动）
  const kiroBalanceCollector = new KiroBalanceCollector({
    fetchBalance: async (accountId) => {
      // 实际落账在单飞请求通过代次和时间复核后统一完成，这里只用轮末节流。
      if (kiro?.proxy.isRunning()) await accountSnapshots.balance(accountId);
      return null;
    },
  });
  const onExitPool = () => acpPool.dispose(true);
  process.once('exit', onExitPool);
  // CLI 预读可能在账号经理装配前完成。账号自身的 onChanged 不接入环境探测。
  let syncCli: ((id: DelegateBackendId, updated?: boolean) => void) | undefined;
  let syncCodexProtocol: (() => void) | undefined;
  const agyCli = new AgyCli({ pool: acpPool, guestVersion: () => vmMode ? AGY_GUEST_INSTALL.version : null, onChanged: () => syncCli?.('agy') });
  const agyBackend = new AgyBackend({
    pool: acpPool,
    accounts: {
      activeAccount: () => agyAccounts?.activeAccount() ?? null,
      accountFor: (id) => agyAccounts?.accountFor(id) ?? null,
      isLoggedIn: () => agyAccounts?.activeLoggedIn() ?? null,
      isAccountLoggedIn: (id) => agyAccounts?.loggedIn(id) ?? null,
    },
  });
  let notifyCodexChanged: () => void = () => {};
  const captureCodex = (id: string) => {
    const current = accountsOpen() && codexAccounts?.captureAccount(id);
    return () => accountsOpen() && !!current && current();
  };
  const codexPool = new CodexPool({
    executionGeneration: codexGeneration,
    captureAccount: captureCodex,
    activeAccountId: () => codexAccounts?.activeId() ?? DEFAULT_ID,
    heldAccountIds: () => heldAccountsFor('codex'),
    onRateLimits: (id, raw) => { if (accountsOpen()) codexAccounts?.noteRateLimits(id, raw); },
  });
  const onExitCodexPool = () => codexPool.dispose(true);
  process.once('exit', onExitCodexPool);
  const textCodexPool = new CodexPool({
    executionGeneration: codexGeneration,
    captureAccount: captureCodex,
    textOnly: true,
    activeAccountId: () => codexAccounts?.activeId() ?? DEFAULT_ID,
    onRateLimits: (id, raw) => { if (accountsOpen()) codexAccounts?.noteRateLimits(id, raw); },
  });
  let codexBackend!: CodexBackend;
  const codexCli = new CodexCli({
    pool: codexPool,
    onUpdated: () => {
      codexBackend.clearIncompatible();
      textCodexBackend.clearIncompatible();
      notifyCodexChanged();
    },
    onChanged: () => { syncCli?.('codex'); notifyCodexChanged(); },
  });
  const codexAccountSource: CodexAccountSource = {
    active: () => codexAccounts?.active() ?? { id: DEFAULT_ID, dir: codexDefaultAccountHome() },
    accountFor: (id) => codexAccounts?.accountFor(id) ?? (id === DEFAULT_ID ? { id: DEFAULT_ID, dir: codexDefaultAccountHome() } : null),
    activeLoggedIn: () => codexAccounts?.activeLoggedIn() ?? 'unknown',
    loggedIn: (id) => codexAccounts?.loggedIn(id) ?? (id === DEFAULT_ID ? 'unknown' : null),
  };
  const codexBackendOptions = {
    resolve: resolveCodexInfo,
    version: () => codexCli.cachedVersion(),
    accounts: codexAccountSource,
  };
  codexBackend = new CodexBackend({
    ...codexBackendOptions,
    pool: codexPool,
    onChanged: () => { syncCodexProtocol?.(); notifyCodexChanged(); },
  });
  const textCodexBackend = new CodexBackend({ ...codexBackendOptions, pool: textCodexPool });
  codexCli.prefetchVersion();
  const codebuddyPool = new AcpPool({
    flavor: codebuddyAcpFlavor,
    executionGeneration: codebuddyGeneration,
    modelGeneration: codebuddyGeneration,
    captureAccount: id => captureExecution('codebuddy', id),
    activeAccountId: () => codebuddyAccounts?.activeId() ?? '',
    heldAccountIds: () => heldAccountsFor('codebuddy'),
  });
  const onExitCodeBuddyPool = () => codebuddyPool.dispose(true);
  process.once('exit', onExitCodeBuddyPool);
  let notifyCodeBuddyChanged: () => void = () => {};
  const codebuddyCli = new CodeBuddyCli({
    pool: codebuddyPool,
    onUpdated: () => notifyCodeBuddyChanged(),
    onChanged: () => { syncCli?.('codebuddy'); notifyCodeBuddyChanged(); },
  });
  const codebuddyBackend = new CodeBuddyBackend({
    pool: codebuddyPool,
    accounts: {
      activeAccount: () => codebuddyAccounts?.activeAccount() ?? null,
      accountFor: (id) => codebuddyAccounts?.accountFor(id) ?? null,
      isLoggedIn: () => codebuddyAccounts?.activeLoggedIn() ?? null,
      isAccountLoggedIn: (id) => codebuddyAccounts?.loggedIn(id) ?? null,
    },
  });
  const dshPool = new AcpPool({
    flavor: dshAcpFlavor,
    executionGeneration: id => executionGeneration('dsh', id),
    captureAccount: captureDsh,
    activeAccountId: () => dshAccounts?.activeId() ?? '',
    heldAccountIds: () => heldAccountsFor('dsh'),
    // 跑完一轮余额就变了：标记过期；距上次轮末查询满 3 分钟才后台重读
    onRunFinished: (id) => {
      dshAccounts?.refreshAfterRun(id);
    },
  });
  const onExitDshPool = () => dshPool.dispose(true);
  process.once('exit', onExitDshPool);
  let notifyDshChanged: () => void = () => {};
  // 复用 DshCli 在组件探测/更新时已有的 Node 校验，不为账号展示另跑 node --version。
  let dshNodeReason: string | null = null;
  const dshCli = new DshCli({
    pool: dshPool,
    nodeError: (bin, env) => {
      if (accountsOpen()) dshNodeReason = null;
      const reason = dshNodeError(bin, env);
      if (accountsOpen()) dshNodeReason = reason;
      return reason;
    },
    onUpdated: () => { syncCli?.('dsh'); notifyDshChanged(); },
    onChanged: () => notifyDshChanged(),
  });
  const dshBackend = new DshBackend({
    pool: dshPool,
    accounts: {
      activeAccount: () => dshAccounts?.activeAccount() ?? null,
      accountFor: (id) => dshAccounts?.accountFor(id) ?? null,
      isLoggedIn: () => dshAccounts?.activeLoggedIn() ?? null,
      isAccountLoggedIn: (id) => dshAccounts?.loggedIn(id) ?? null,
    },
  });
  // Kiro CLI：通用 AcpPool + kirocli flavor；账号就是 Kiro 账号，令牌从 kiro.rs 里同一份凭据取
  const kirocliPool = new AcpPool({
    flavor: kirocliAcpFlavor,
    executionGeneration: id => executionGeneration('kirocli', id),
    captureAccount: id => captureExecution('kirocli', id),
    activeAccountId: () => kirocliAccounts.activeAccount()?.id ?? '',
    heldAccountIds: () => heldAccountsFor('kirocli'),
  });
  const onExitKirocliPool = () => kirocliPool.dispose(true);
  process.once('exit', onExitKirocliPool);
  let notifyKirocliChanged: () => void = () => {};
  const kirocliAccounts = new KirocliAccountSource({
    runtimeTarget: kiroTarget,
    listKiroAccounts: () => routesReady() ? accounts?.listKiroAccounts() ?? [] : [],
    credentialState: (id, dir) => kiro?.accountState(id, dir).credential ?? 'unknown',
    isolated: vmMode,
  });
  const kiroTokens = new KiroTokenSource({
    request: (method, pathname, body) => {
      if (!kiro) throw new Error('kiro.rs 服务未就绪');
      return kiro.proxy.request(method, pathname, body);
    },
    dataDir: () => kiro?.proxy.dataDir() ?? path.join(cosyeeHome(), 'kiro-rs', 'service'),
    accountDir: id => kiroTarget(id)?.dir ?? null,
    generation: id => kiroTarget(id)?.generation,
  });
  setKiroCliAuth(kiroTokens);
  const kirocliCli = new KiroCli({
    pool: kirocliPool,
    guestVersion: () => vmMode ? KIRO_GUEST_INSTALL.version : null,
    onUpdated: () => notifyKirocliChanged(),
    onChanged: () => { syncCli?.('kirocli'); notifyKirocliChanged(); },
  });
  kirocliCli.prefetchVersion();
  const kirocliBackend = new KiroCliBackend({ pool: kirocliPool, accounts: kirocliAccounts });
  // Pi：每次委派一个短进程（pi --mode rpc），账号状态全在 PiAccounts 里
  let notifyPiChanged: () => void = () => {};
  const trackPi = (id: string, generation?: number, purpose?: 'run' | 'models') => {
    if (!accountsOpen() || !piAccounts) throw new Error('Pi 账号已失效');
    return piAccounts.track(id, generation, purpose);
  };
  const piBackend = new PiBackend({
    accounts: {
      active: () => piAccounts?.active() ?? null,
      accountFor: (id) => piAccounts?.accountFor(id) ?? null,
      loggedIn: (id) => piAccounts?.loggedIn(id) ?? null,
      noteAuthError: (id, msg) => piAccounts?.noteAuthError(id, msg),
      noteAuthOk: (id) => piAccounts?.noteAuthOk(id),
      captureAccount: id => {
        const current = accountsOpen() && piAccounts?.captureAccount(id);
        return () => accountsOpen() && !!current && current();
      },
      track: trackPi,
    },
    onChanged: () => notifyPiChanged(),
  });
  const piCli = new PiCli({
    processes: () => piBackend.processes,
    onUpdated: () => {
      syncCli?.('pi');
      piBackend.invalidate();
      notifyPiChanged();
    },
    onChanged: () => notifyPiChanged(),
  });
  // 翻译、一次性任务和委派的逻辑完成可能早于子进程退出；以实际子空间核实 ID，close 才归还。
  const subagentProcesses = new Map<string, number>();
  const spawnSubagent = ((command: string, args: readonly string[], options: SpawnOptions) => {
    const dir = options.env?.CLAUDE_CONFIG_DIR;
    const credDir = options.env?.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    const id = dir && path.basename(dir);
    if (vmMode) throw new HttpError(409, '虚拟机模式下不能从本机启动 Claude');
    if (isIsolatedDir(dir, 'claude') || isIsolatedDir(credDir, 'claude')
      || (id && isIsolatedDir(accounts?.dirFor(id), 'claude'))) {
      throw new HttpError(409, '这个账号只能在虚拟机里使用');
    }
    const lease = id && pathKey(dir) === pathKey(subagentAccountDir(id)) && useAccount({ family: 'claude', id });
    if (!lease) throw new HttpError(409, 'Claude 账号配置不可用');
    try {
      const child = spawn(command, args, options);
      subagentProcesses.set(id, (subagentProcesses.get(id) ?? 0) + 1);
      child.once('close', () => {
        const count = (subagentProcesses.get(id) ?? 1) - 1;
        if (count) subagentProcesses.set(id, count);
        else subagentProcesses.delete(id);
        lease.release();
      });
      return child;
    } catch (error) {
      lease.release();
      throw error;
    }
  }) as typeof spawn;
  const claudeModels = {
    // 委派模型列表按账号的模型映射（Kiro / 配了映射的 API 账号），强度取该账号的 CLI 模型表
    apiConfigFor: resolveApi,
    cliModelList: (id: string, refresh: boolean) => cliModels.get(refresh, null, id).then((r) => r?.models ?? null).catch(() => null),
    accountLabel: (id: string) => routesReady() && accounts ? accounts.displayName(id) : null,
    subagentAccountId: () => routesReady() && accounts ? accounts.subagentClaudeId() : '',
    claudeGeneration,
  };
  const claudeBackend = new ClaudeBackend({
    ...claudeModels,
    claudePath: opts.claudePath,
    spawn: spawnSubagent,
    isLoggedIn: () => routesReady() && !!accounts?.subagentClaudeLoggedIn(),
    isAccountLoggedIn: (id) => routesReady() && accounts ? accounts.claudeLoggedIn(id) : null,
    prepareAccount: (id) => routesReady() && accounts ? accounts.prepareSubagent(id) : null,
    finishAccount: (id) => { if (accountsOpen()) accounts?.syncSubagentBack(id); },
  });
  // 选中翻译：译文按会话存 sidecar（~/.cosyee/translations/<id>.json）
  const translationStore = new TranslationStore(dots.stateDir);
  sessions.setFlags({
    engineOf: (id) => engines.knownEngineId(id),
    engineUsage: (id) => dual?.mainUsage(id),
    translationsOf: (id) => translationStore.read(id),
    translateUsageOf: (id) => translationStore.readUsage(id),
    isDeleted: (id) => trash.isDeleted(id),
    pinKind: (id) => pins.kind(id),
    configOf: (id) => store.state.sessionConfigs[id] ?? null,
    forkSrcOf: (id) => store.state.forks[id]?.src ?? null,
    repliesOf: (id) => replies.get(id),
    peerOf: (id) => store.getSessionPeer(id),
    createdByOf: (id) => store.getSessionCreatedBy(id),
    hasTalk: (id) => collabDb.hasLocalTurnForSession(id),
    hiddenOf: (id) => store.getSkillOptSession(id),
    peerMsgIdsOf: (id) => [...collabDb.listInTurnMsgIdsBySession(id), ...collabDb.listLocalTurnMsgIdsBySession(id)],
    delegateEntries: (id, toolUseId) => delegateRecord.read(id, toolUseId),
    delegateUsages: (id) => delegateRecord.listUsage(id),
    // 会话实际账号 id（有绑定且账号已移除时保留原绑定 id 并标 accountMissing）
    accountOf: (id) => engines.get(id).accountId ?? (accounts ? accounts.sessionAccountState(id).id : null),
    accountMissingOf: (id) => {
      const b = engines.get(id);
      if (b.engine === 'agy') return !b.accountId || !agyAccounts?.accountFor(b.accountId);
      if (b.engine === 'codex') return !b.accountId || !codexAccounts?.accountFor(b.accountId);
      if (b.engine === 'pi') return !b.accountId || !piAccounts?.accountFor(b.accountId);
      if (b.engine === 'codebuddy') return !b.accountId || !codebuddyAccounts?.accountFor(b.accountId);
      if (b.engine === 'dsh') return !b.accountId || !dshAccounts?.accountFor(b.accountId);
      if (b.engine === 'kirocli') return !b.accountId || !kirocliAccounts.accountFor(b.accountId);
      return accounts ? accounts.sessionAccountState(id).missing : false;
    },
    accountSwitchingOf: (id) => manager.pendingAccountSwitch(id),
    planOf: (id) => {
      const list = store.state.plans[id];
      const origin = store.sessionOriginOf(id);
      const planOrigin = store.state.planOrigins[id];
      if ((!list || list.length === 0) && !origin) return null;
      const last = list && list.length > 0 ? list[list.length - 1] : undefined;
      const plan = last
        ? {
            status: last.status,
            ...(last.toolUseId ? { toolUseId: last.toolUseId } : {}),
            ...(last.handoffTo ? { handoffTo: last.handoffTo } : {}),
            ...(last.auto ? { auto: true } : {}),
            at: last.at,
          }
        : undefined;
      const planHandoffs = list
        ?.filter((r) => r.status === 'handoff' && r.toolUseId && r.handoffTo)
        .map((r) => ({ toolUseId: r.toolUseId!, to: r.handoffTo! }));
      const planFrom = planOrigin
        ? { sessionId: planOrigin.sessionId, ...(planOrigin.toolUseId ? { toolUseId: planOrigin.toolUseId } : {}) }
        : undefined;
      return {
        ...(plan ? { plan } : {}),
        ...(planHandoffs && planHandoffs.length > 0 ? { planHandoffs } : {}),
        ...(planFrom ? { planFrom } : {}),
        ...(origin ? { origin } : {}),
      };
    },
    persistentOf: (id) => manager.persistentTasks(id),
  });
  // 内置浏览器（agent-browser）与 2FA 共用 <数据目录>/claude-plugin 本地插件目录
  const dataHome = () => (opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome());
  // 源码模式：tsx 直接跑源码，或从源码仓库编译出的服务包（服务管理里的「源码」启动）；安装版找不到仓库
  const sourceRepo = opts.sourceRepo !== undefined
    ? opts.sourceRepo
    : opts.version === undefined ? path.resolve(SERVER_ROOT, '..') : findSourceRepo(HERE);
  // 出厂资源优先读仓库里的；「回写为出厂版本」也以此判断是否源码模式
  setSourceRepo(sourceRepo);
  // 运行时一律读用户目录里的资源副本（读取前同步出厂版本）
  const userAssetsDir = path.join(dataHome(), 'assets');
  setUserAssetsRoot(userAssetsDir);
  setWorkspaceSource(() => workspaces.list().list);
  // 启动时整体同步一次，出厂更新待合并的状态马上能在面板里看到
  const withStartupAssets = syncStartupAssets((d, e) => console.warn(`[assets] 同步 ${d} 失败:`, e));
  let rerenderSkills: () => void = () => {};
  let conflictScan: OneShotModelFn;
  let oneShotModel: OneShotModelFn = () => Promise.reject(new Error('一次性模型调用器尚未初始化'));
  const evolve: EvolveService = new EvolveService({
    dataHome: dataHome(),
    sourceMode: () => !!sourceRepo,
    sourceRepo: () => sourceRepo ?? null,
    broadcast: (msg) => broadcastGlobal(msg),
    initialEnabled: store.state.evolveEnabled,
    onEnabledChange: (enabled) => {
      store.state.evolveEnabled = enabled;
      store.save();
      rerenderSkills();
      syncUserSkillBlocks();
    },
    onGrowthChange: () => {
      rerenderSkills();
      syncUserSkillBlocks();
    },
    findCwd: (id) => sessions.findCwd(id),
    visibleSkills: () => manager.listModelVisibleSkills(),
    conflictScan: (...args) => conflictScan(...args),
    oneShot: (sys, prompt, sig) => oneShotModel(sys, prompt, sig),
  });
  // 自装 skill 原件末尾的「上报」区块：纳入状态、开关切换与启动时同步；失败只记日志
  function syncUserSkillBlocks(): void {
    try {
      evolve.syncUserSkillBlocks();
    } catch (e) {
      console.error('同步自装 skill 上报区块失败', e);
    }
  }
  // 「网络」页：本机 tailscaled 的直连诊断与后台巡检（独立于自我优化开关，始终运行；没有 tailscale 时静默等待）
  const network = new NetworkService({
    dataHome: dataHome(),
    skillPath: path.join(dataHome(), 'claude-plugin', 'skills', 'toolkit', 'tailnet', 'SKILL.md'),
  });
  network.start();
  // 工具箱「文件传输」：后台用本机 tailscaled 接收 Taildrop 文件（没有 tailscale 时只记状态，不报错）
  const transfer = new TransferService({ dir: path.join(dataHome(), 'files'), broadcast: (msg) => broadcastGlobal(msg) });
  transfer.start();
  // 只有纳入成长（growth/config.json）且开关开启的 skill 才有页脚，内容按其上报点声明渲染
  const evolveFooterFor = (fullSkill: string): string | undefined => evolve.growthFooter(`skill:${fullSkill}`);
  const browserInstall = new BrowserInstall({ rootDir: () => path.join(dataHome(), 'agent-browser') });
  const officesRoot = () => path.join(dataHome(), 'offices');
  const toolkitRoot = () => path.join(dataHome(), 'toolkit');
  const officesPackManager = new PackManager({
    def: officesPack,
    root: officesRoot,
    packsDir: () => path.join(dataHome(), 'claude-plugin', 'packs', 'offices'),
  });
  let onGlobalChanged: () => void = () => {};
  const toolkitPackManager = new PackManager({
    def: toolkitPack,
    root: toolkitRoot,
    packsDir: () => path.join(dataHome(), 'claude-plugin', 'packs', 'toolkit'),
    onToolChange: (id) => {
      if (id === 'caveman') onGlobalChanged();
    },
  });
  // 每个 skill 单独兜底：源码模式下模型改坏某个 assets（如留下未替换的占位符）时，只记日志、保留上次渲染的文件，
  // 不能让整个插件目录生成失败，否则每次启动会话都会报错
  const mainPlugins = new ApplicationPlugins(() => browserInstall.binPath(), incomplete => {
    const renderSafely = (skill: string, fn: () => void): void => {
      try {
        fn();
      } catch (e) {
        incomplete();
        console.error(`生成内置 skill ${skill} 失败，沿用上次的文件`, e);
      }
    };
    const pluginDir = path.join(dataHome(), 'claude-plugin');
    const helloWrapper = helloWrapperPath(pluginDir);
    const helloWrapperPosix = process.platform === 'win32' ? helloWrapper.replace(/\\/g, '/') : helloWrapper;
    setProjectSectionWrapper(agentCommand({ mjs: helloWrapper + '.mjs', fallback: helloWrapperPosix }), (dir) => SKILL_NAME_BY_DIR[dir] ?? null);
    try {
      renderSafely('browser', () =>
        ensureBrowserPlugin({
          pluginDir,
          dataDir: path.join(dataHome(), 'browser'),
          install: browserInstall,
          vmMode,
          evolveFooter: evolveFooterFor('cosyee:browser'),
        }),
      );
      renderSafely('social', () => ensureSocialPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:social') }));
      renderSafely('2fa', () => ensureTwoFaPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:2fa') }));
      renderSafely('ship', () => ensureShipPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:ship') }));
      renderSafely('video', () => ensureVideoPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:video') }));
      renderSafely('offices', () =>
        ensureOfficesPlugin({ pluginDir, root: officesRoot(), evolveFooter: evolveFooterFor('cosyee:offices') }),
      );
      renderSafely('toolkit', () =>
        ensureToolkitPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:toolkit') }),
      );
      // 这个 skill 会从本机启动各家命令行，虚拟机模式下不提供
      renderSafely('delegate-probe', () => vmMode
        ? fs.rmSync(path.join(pluginDir, 'skills', 'delegate-probe'), { recursive: true, force: true })
        : void ensureDelegateProbePlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:delegate-probe') }));
      renderSafely('ui-design', () => ensureUiDesignPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:ui-design') }));
      renderSafely('sketch', () => ensureSketchPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:sketch') }));
      renderSafely('builtin-skill-creator', () =>
        ensureBuiltinSkillCreatorPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:builtin-skill-creator') }),
      );
      renderSafely('engine-onboarding', () =>
        ensureEngineOnboardingPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:engine-onboarding') }),
      );
      renderSafely('hello', () => ensureHelloPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:hello') }));
      renderSafely('mail', () => ensureMailPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:mail') }));
      renderSafely('evolve', () => ensureEvolvePlugin({ pluginDir }));
    } finally {
      setProjectSectionWrapper(null);
    }
    return pluginDir;
  }, () => { if (!vmMode) void browserInstall.ensureSkills(); });
  // Explicit refreshes and other engines retain their existing render path.
  const browserPlugin = () => mainPlugins.directory(true);
  let lastGlobalMain = readGlobalInjection('main');
  const checkGlobalInjection = () => {
    const next = readGlobalInjection('main');
    if (next === lastGlobalMain) return;
    lastGlobalMain = next;
    onGlobalChanged();
  };
  rerenderSkills = () => { browserPlugin(); };
  syncUserSkillBlocks();
  // Prepare generated local files alongside startup asset synchronization.
  // This does not open a session, start a CLI or fetch browser documentation.
  // Runs before the watcher starts, otherwise its own file activity triggers a second render.
  try { withStartupAssets(() => mainPlugins.prepare()); }
  catch (error) { console.warn('准备主会话内置技能失败，将在使用时重试', error); }
  const stopSkillWatcher = watchSkillAssets({ repoRoot: sourceRepo, userRoot: userAssetsDir }, () => {
    rerenderSkills();
    checkGlobalInjection();
  });
  setDelegatePluginDir(browserPlugin);
  let actualPort = wantPort;
  const agentToken = opts.agentToken ?? crypto.randomBytes(32).toString('hex');
  // 监听 0.0.0.0 或 tailscale 时 127.0.0.1 可达且通过 hostAllowed；监听指定非回环 IPv4 时用该 IP
  const agentApiHost = bindHost === '0.0.0.0' || bindHost === TAILSCALE_MODE ? '127.0.0.1' : bindHost;
  const toolProfiles = new ToolProfiles(store.state, () => store.save());
  const tailnetNodes = new TailnetNodes();
  const rdpStats = new RdpStatsSampler();
  // 协作发现与 Manager 共用生效目录，不走运行时账号解析或登录探测。
  let snapshotClaudeDir: AccountService['activeClaudeDir'] | undefined;
  const subagentConfigDir = () => {
    if (!accountsOpen()) return null;
    try { return snapshotClaudeDir?.() ?? null; } catch { return null; }
  };
  const collabPeers = new CollabPeers({
    overview: () => tailnetNodes.overview(),
    selfUrl: () => `http://127.0.0.1:${actualPort}`,
    localAgentNames: () => listLocalAgentNames({ configDir: subagentConfigDir() ?? baseClaudeHome(), cwd: store.state.current ?? '' }),
  });
  const collabDb = new CollabDb(path.join(store.dir, 'collab.db'));
  const collabMailbox = new Mailbox({ db: collabDb, peers: collabPeers });
  const remoteBackend = new RemoteBackend({ peers: collabPeers, db: collabDb, mailbox: collabMailbox });
  setRemoteAgentsProvider(() => {
    const self = collabPeers.selfPeer();
    const selfAgent = {
      name: self.agent,
      description: '在本机新建一个独立会话执行：会话出现在侧栏，用户可随时打开查看或接手，结果回到这里。适合需要完整会话能力（可再委派、可被用户介入）的较大任务。',
      prompt: '',
      source: 'userSettings' as const,
      omitClaudeMd: true,
      omitGitStatus: true,
      remote: { machine: self.name },
    };
    const remotes = collabPeers
      .list()
      .filter((peer) => peer.online && peer.name.toLowerCase() !== self.name.toLowerCase())
      .map((peer) => ({
        name: peer.agent,
        description: `在 ${peer.name}（${peer.os ?? '未知系统'}）上执行：由那台机器上的 agent 用它自己的环境处理，适合需要该机器文件、进程、网络、配置的任务`,
        prompt: '',
        source: 'userSettings' as const,
        omitClaudeMd: true,
        omitGitStatus: true,
        remote: { machine: peer.name },
      }));
    return [...remotes, selfAgent];
  });
  const delegateBackends: Record<DelegateBackendId | "remote", DelegateBackend> = { claude: claudeBackend, agy: agyBackend, codex: codexBackend, codebuddy: codebuddyBackend, dsh: dshBackend, pi: piBackend, kirocli: kirocliBackend, remote: remoteBackend };
  // 展示与实际运行分开。启动未完成或停机时不回退到读取凭据的运行候选。
  let publicAccounts: (() => SubagentAccountOption[]) | undefined;
  let publicModelSource: AccountService['subagentModelSource'] | undefined;
  let snapshotActiveId: AccountService['activeId'] | undefined;
  const subagentStateAccounts = () => ({
    accounts: publicAccounts && accountsOpen() ? publicAccounts() : [],
    unavailableReason: (id: DelegateBackendId) => publicAccounts && accountsOpen()
      ? subagentUnavailableReason(id, vmMode, environment[id].unavailableReason) : '账号状态暂不可用',
  });
  const delegateAccountsForGroup = (group: DelegateAccountGroup): SubagentAccountOption[] => {
    if (!routesReady() || !accounts) return [];
    const out: SubagentAccountOption[] = [];
    if (group === 'claude' || group === 'api' || group === 'kiro') {
      for (const a of accounts.list().list) {
        if (!a.loggedIn || store.isAccountDisabled('claude', a.id)) continue;
        if (vmMode && !isIsolatedDir(accounts.dirFor(a.id), 'claude')) continue;
        const e = a as { api?: unknown; kiro?: unknown };
        const g: DelegateAccountGroup = e.kiro ? 'kiro' : e.api ? 'api' : 'claude';
        if (g === group) {
          out.push({ backend: 'claude', id: a.id, label: a.label || a.name || (a.isDefault ? '默认账号' : a.id), group: g });
        }
      }
      return out;
    }
    if (group === 'agy') {
      for (const a of agyAccounts?.list({ probe: false }).list ?? []) {
        if (a.loggedIn === false || a.disabled) continue;
        out.push({ backend: 'agy', id: a.id, label: a.label || a.email || a.id, group: 'agy' });
      }
      return out;
    }
    if (group === 'codex') {
      for (const a of codexAccounts?.list({ probe: false }).list ?? []) {
        if (a.loggedIn === false || a.disabled) continue;
        out.push({ backend: 'codex', id: a.id, label: a.label || a.email || (a.isDefault ? '默认账号' : a.id), group: 'codex' });
      }
      return out;
    }
    if (group === 'codebuddy') {
      for (const a of codebuddyAccounts?.list({ probe: false }).list ?? []) {
        if (a.loggedIn === false || a.disabled) continue;
        out.push({ backend: 'codebuddy', id: a.id, label: a.label || a.nickname || a.id, group: 'codebuddy' });
      }
      return out;
    }
    if (group === 'dsh') {
      for (const a of dshAccounts?.list({ probe: false }).list ?? []) {
        if (a.loggedIn === false || a.disabled) continue;
        out.push({ backend: 'dsh', id: a.id, label: a.label || a.email || (a.authMode === 'apiKey' ? (a.baseUrl ? `API Key · ${a.baseUrl}` : 'API Key') : a.id), group: 'dsh' });
      }
      return out;
    }
    if (group === 'pi') {
      for (const a of piAccounts?.list().list ?? []) {
        if (!a.loggedIn || a.disabled) continue;
        out.push({ backend: 'pi', id: a.id, label: a.label || a.email || a.providerName || a.id, group: 'pi', subscription: a.authType === 'oauth' });
      }
      return out;
    }
    if (group === 'kirocli' && kirocliCli.installed()) {
      for (const a of accounts.listKiroAccounts()) {
        if (store.isAccountDisabled('claude', a.id) || kirocliAccounts.check(a.id).usable === false || !kirocliAccounts.accountFor(a.id)) continue;
        out.push({ backend: 'kirocli', id: a.id, label: a.label || a.id, group: 'kirocli' });
      }
    }
    return out;
  };
  const delegateAccounts = (): SubagentAccountOption[] => {
    if (!routesReady() || !accounts) return [];
    const out: SubagentAccountOption[] = [];
    for (const a of accounts.list().list) {
      if (!a.loggedIn || store.isAccountDisabled('claude', a.id)) continue;
      if (vmMode && !isIsolatedDir(accounts.dirFor(a.id), 'claude')) continue;
      const e = a as { api?: unknown; kiro?: unknown };
      out.push({ backend: 'claude', id: a.id, label: a.label || a.name || (a.isDefault ? '默认账号' : a.id), group: e.kiro ? 'kiro' : e.api ? 'api' : 'claude' });
    }
    for (const g of ['agy', 'codex', 'codebuddy', 'dsh', 'pi', 'kirocli'] as const) {
      out.push(...delegateAccountsForGroup(g));
    }
    return out;
  };
  // 本实例持有的回调不能在交接期间借用另一个宿主的进程默认路线。
  const routeDeps: RouteDeps = {
    backendFor: (id) => !routesReady() ? null : id === 'remote' ? remoteBackend : isDelegateBackendId(id) ? delegateBackends[id] : null,
    accountsForGroup: (group) => delegateAccountsForGroup(group).map((a) => a.id),
    defaultAccountForGroup: (group) => routesReady() ? store.state.delegateDefaultAccounts[group] ?? null : null,
  };
  // 选中翻译引擎：按「全局设置 → 翻译」选的路线保持一个待命进程；固定空目录做 cwd，不带项目上下文
  const translateCwd = () => path.join(dataHome(), 'translate');
  // 自动挑选时跳过现在不能运行的账号；一个都不能运行时保留原样，由引擎说明原因
  const runnable = (type: string, ids: string[]) => {
    const usable = ids.filter(id => canRun(type, id));
    return usable.length ? usable : ids;
  };
  const translateCandidates = (r: { group: DelegateAccountGroup; model: string | null }) =>
    runnable(backendForGroup(r.group), accountCandidates(r.group, { model: r.model, deps: routeDeps }));
  const claudeOneShotDeps = {
    executionGeneration: (id: string) => executionGeneration('claude', id),
    spawn: spawnSubagent,
    claudePath: () => (opts.claudePath !== undefined ? opts.claudePath : findClaude()),
    candidates: translateCandidates,
    prepare: (id: string) => routesReady() && accounts ? accounts.prepareSubagent(id) : null,
    apiConfigFor: resolveApi,
    finish: (id: string) => { if (accountsOpen()) accounts?.syncSubagentBack(id); },
    cwd: translateCwd,
  };
  const textAccountKind: NonNullable<TranslateServiceOptions['accountKind']> = (backend, id) =>
    backend === 'codex' ? codexAccounts?.accountKind(id) : backend === 'pi' ? piAccounts?.accountKind(id) : undefined;
  // 工厂建立时账号服务尚未就绪；首次实际调用才取得注册中心。选定后不回退，避免重复执行。
  const engineText = (legacy: TranslateRunnerFactory, pin?: string): TranslateRunnerFactory => {
    let next: TranslateRunnerFactory | undefined;
    return { create(route, options) {
      if (!dual || !isDelegateBackendId(route.backend)) return legacy.create(route, options);
      next ??= createEngineRunnerFactory({
        registry: dual.local.registry, cwd: translateCwd,
        candidates: r => {
          const ids = translateCandidates(r as TextRouteStep);
          return pin === undefined ? ids : ids.filter(id => id === pin);
        },
        executionGeneration: (backend, id) => executionGeneration(backend as DelegateBackendId, id),
        cliInstalled: b => b === 'claude' ? (vmMode || !!claudeOneShotDeps.claudePath())
          : b === 'codex' ? !!resolveCodexInfo() : b === 'pi' ? !!resolvePiInfo() : undefined,
        accountKind: (b, id) => isDelegateBackendId(b) ? textAccountKind(b, id) : undefined,
      });
      return next.create(route, options);
    } };
  };
  const claudeText = { candidates: translateCandidates,
    factory: engineText({ create: (route, o) => createClaudeRunner(claudeOneShotDeps, route, o) }),
  } satisfies ClaudeOneShotDeps;
  conflictScan = createClaudeOneShot(claudeText, 'sonnet', 120_000);
  oneShotModel = createClaudeOneShot(claudeText, 'haiku');
  const acpTextDeps: AcpTranslateDeps = {
    captureAccount: captureAcp,
    executionGeneration,
    bin: (b) => translateFlavor(b).resolveBin?.() ?? null,
    candidates: translateCandidates,
    accountFor: (b, id) =>
      (b === 'agy' ? agyAccounts?.accountFor(id) : b === 'codebuddy' ? codebuddyAccounts?.accountFor(id) : b === 'dsh' ? dshAccounts?.accountFor(id) : kirocliAccounts.accountFor(id)) ?? null,
    cwd: translateCwd,
  };
  const acpTranslate = new AcpTranslatePools(acpTextDeps);
  const acpMail = new AcpTranslatePools({ ...acpTextDeps, purpose: 'mail' });
  const acpTitle = new AcpTranslatePools({ ...acpTextDeps, purpose: 'title' });
  const onExitTranslatePools = () => {
    acpTranslate.dispose();
    acpMail.dispose();
    acpTitle.dispose();
    textCodexPool.dispose(true);
  };
  process.once('exit', onExitTranslatePools);
  const makeTextFactory = (acpPools: AcpTranslatePools, pin?: string) => {
    const candidates = pin === undefined ? translateCandidates : (route: Parameters<typeof translateCandidates>[0]) =>
      translateCandidates(route).filter(id => id === pin);
    const createAcpRunner = (...args: Parameters<AcpTranslatePools['create']>) => acpPools.create(...args);
    return engineText(routeFactory({
      claude: (route, o) => createClaudeRunner(pin === undefined ? claudeOneShotDeps : {...claudeOneShotDeps, candidates}, route, o),
      pi: (route, o) => {
        const runner = createPiRunner({
          info: () => resolvePiInfo(), candidates, cwd: translateCwd,
          accountFor: id => piAccounts?.accountFor(id) ?? null,
          executionGeneration: id => executionGeneration('pi', id),
        }, route, o);
        try {
          if (!runner.accountId || runner.accountGeneration === undefined) throw new StaleTranslateAccountError();
          const done = trackPi(runner.accountId, runner.accountGeneration, 'run');
          void runner.exited.then(done, done);
          return runner;
        } catch (error) {
          runner.dispose();
          throw error;
        }
      },
      codex: (route, o) => createCodexRunner({ backend: () => textCodexBackend, candidates: translateCandidates,
        executionGeneration: codexGeneration, cwd: translateCwd }, route, o),
      agy: createAcpRunner,
      codebuddy: createAcpRunner,
      dsh: createAcpRunner,
      kirocli: createAcpRunner,
    }), pin);
  };
  const accountKind: UsageLedgerOptions['accountKind'] = ({ type, accountId: id }) => ledgerAccountKind(type, id, {
    claude: accounts, codex: codexAccounts, pi: piAccounts, known: (engine, account) => !!executionTarget(engine, account),
  });
  const translateEngine = new TranslateEngine({
    factory: makeTextFactory(acpTranslate),
    onState: (state) => broadcastGlobal({ t: 'translate.state', state }),
    // 翻译失败认出额度用尽：记进委派共用的额度记忆（选号排到最后），换下一个账号重试
    quota: delegateQuota,
    accountLabel: (backend, id) => subagentStateAccounts().accounts.find(a => a.backend === backend && a.id === id)?.label,
  });
  const translate = new TranslateService({
    engine: translateEngine,
    store: translationStore,
    config: store,
    sessionExists: async (id, cwd) => !!(await sessions.locate(id, cwd)),
    accountKind: textAccountKind,
  });
  const titleTextFactory = makeTextFactory(acpTitle);
  const rebuild = new RebuildOrchestrator({
    sourceRepo,
    stateDir: dots.stateDir,
  });
  await rebuild.prepareStartup();
  // 上次被强杀残留的后端子进程：必须在 Manager 构造（会立刻自动续跑旧会话）之前清干净
  const ownerStartMs = Math.max(1, Date.now() - Math.round(process.uptime() * 1000));
  initChildRegistry(dots.stateDir, { ownerStartMs });
  proxy.monitor.journal = new Journal(path.join(dots.stateDir, 'children', `${process.pid}-${ownerStartMs}.jsonl`));
  await cleanupPreviousChildren().catch((e) => console.warn('清理残留子进程失败', e));
  // 会话间消息 / 跨机委派指定目录新建的会话：非协作工作空间时自动加入工作空间并刷新侧栏（不切换用户当前所在的工作空间）；
  // 协作工作空间不进工作空间列表（否则新建会话默认会落到协作目录），Skill 优化隐藏会话不处理
  const onSessionCreated = (id: string, cwd: string): void => {
    if (store.getSkillOptSession(id)) return;
    if (pathKey(normalizeDir(cwd)) !== pathKey(normalizeDir(store.collabWorkspace()))) workspaces.add(cwd);
    notifySidebar();
  };
  const mapCodexModels = (list: DelegateModelList) => list.models.map(m => ({
    id: m.value,
    name: m.displayName,
    efforts: m.efforts,
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.effortDescriptions !== undefined ? { effortDescriptions: m.effortDescriptions } : {}),
    ...(m.unsupportedEfforts !== undefined ? { unsupportedEfforts: m.unsupportedEfforts } : {}),
  }));
  // 不能从本机联网的账号改由引擎取模型，在它自己的位置运行
  const engineModels = async (type: string, accountId: string) => {
    if (!dual) return [];
    const list = await (await dual.local.registry.get(type)).models({ account: { machine: 'local', type, accountId } });
    return list.map(m => ({
      id: m.id, name: m.label || m.id,
      ...(m.efforts ? { efforts: [...m.efforts] } : {}),
      ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
      ...(m.effortDescriptions ? { effortDescriptions: { ...m.effortDescriptions } } : {}),
      ...(m.unsupportedEfforts ? { unsupportedEfforts: [...m.unsupportedEfforts] } : {}),
      ...(m.isDefault ? { isDefault: true } : {}),
    }));
  };
  let stopDelegateWatch: (() => void) | undefined;
  let automationFrames: ReturnType<typeof createGlobalNotifier> | undefined;
  const placement = owned ?? opts.enginePlacement;
  topologySources.push = msg => broadcastGlobal(msg);
  topologySources.accounts = async () => {
    if (!accountsOpen()) return [];
    const rows: import('./egress/topology.js').TopologyAccount[] = [];
    for (const a of codexAccounts?.list({ probe: false }).list ?? []) {
      rows.push({ ref: { machine: 'local', type: 'codex', accountId: a.id }, label: a.label || a.email || a.id,
        groupLabel: 'Codex', icon: 'codex', state: 'unknown', isDefault: !!a.isDefault });
    }
    for (const a of piAccounts?.list().list ?? []) {
      rows.push({ ref: { machine: 'local', type: 'pi', accountId: a.id }, label: a.label || a.email || a.providerName || a.id,
        groupLabel: 'Pi', icon: 'pi', state: 'unknown', isDefault: false });
    }
    // 其余引擎还不能在虚拟机里运行，只列出来说明原因，不能选节点。
    const waiting = (type: string, groupLabel: string, list: { id: string; label: string; isDefault?: boolean }[]) => {
      for (const a of list) {
        rows.push({ ref: { machine: 'local', type, accountId: a.id }, label: a.label, groupLabel, icon: type,
          state: 'unknown', isDefault: !!a.isDefault, unsupported: '虚拟机里还不能运行' });
      }
    };
    for (const a of accounts?.list().list ?? []) {
      if (a.kiro?.vm) {
        rows.push({ ref: { machine: 'local', type: 'kirocli', accountId: a.id }, label: a.label || a.kiro.email || a.id, groupLabel: 'Kiro',
          icon: 'kiro', state: 'unknown', isDefault: false });
        continue;
      }
      const unsupported = a.kiro || a.codebuddy ? '桥接账号不能在虚拟机里使用'
        : isIsolatedDir(accounts?.dirFor(a.id)) ? undefined : '请重新添加账号，在虚拟机里登录';
      rows.push({ ref: { machine: 'local', type: 'claude', accountId: a.id }, label: a.label || a.name || (a.isDefault ? '默认账号' : a.id),
        groupLabel: 'Claude', icon: 'claude', state: 'unknown', isDefault: a.isDefault, ...(unsupported && { unsupported }) });
    }
    for (const a of agyAccounts?.list({ probe: false }).list ?? []) {
      rows.push({ ref: { machine: 'local', type: 'agy', accountId: a.id }, label: a.label || a.email || a.id, groupLabel: 'Agy', icon: 'agy',
        state: 'unknown', isDefault: a.isDefault, ...(!agyAccounts?.accountFor(a.id) && { unsupported: '请重新添加账号，在虚拟机里登录' }) });
    }
    const hostOnly = (type: string, groupLabel: string, list: { id: string; label: string; isDefault?: boolean }[]) => {
      for (const a of list) {
        rows.push({ ref: { machine: 'local', type, accountId: a.id }, label: a.label, groupLabel, icon: type,
          state: 'unknown', isDefault: !!a.isDefault, directOnly: '还不能在虚拟机里运行，只能直连' });
      }
    };
    hostOnly('codebuddy', 'CodeBuddy', (codebuddyAccounts?.list({ probe: false }).list ?? []).map(a =>
      ({ id: a.id, label: a.label || a.nickname || a.id })));
    hostOnly('dsh', 'DSH', (dshAccounts?.list({ probe: false }).list ?? []).map(a => ({ id: a.id, label: a.label || a.email || a.id })));
    return rows;
  };
  const claudeListeners = new Set<() => void>();
  const codexListeners = new Set<() => void>();
  const adapterListeners = { agy: new Set<() => void>(), codebuddy: new Set<() => void>(),
    dsh: new Set<() => void>(), kirocli: new Set<() => void>() };
  const watchAdapter = (type: keyof typeof adapterListeners) => (cb: () => void) => {
    const listeners = adapterListeners[type];
    listeners.add(cb);
    return () => { listeners.delete(cb); };
  };
  const localPi = placement?.piGuest
    ? piPlacement(placement.routing.machine, () => accountsOpen() ? piAccounts : null, placement.piGuest)
    : undefined;
  // 未配置执行环境时不创建新引擎宿主：Claude、Codex、Pi 都走原执行器。
  // 只有新引擎会话会截短大结果。旧执行器不接。
  const toolResults = placement ? new ToolResults({
    dataHome: opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome(), scheduler,
    describe: id => {
      const row = dual?.record(id);
      return row && { engine: row.account.type, model: row.model };
    },
    parentOf: id => dual?.record(id)?.parent?.sessionId,
  }) : undefined;
  // 账本晚于引擎宿主打开，所以延后读取。
  let engineUsage: RegistryOptions['onEvent'];
  const engineDatabase = path.join(sessionHome, 'engine-v2.sqlite');
  const dual: DualApplication | undefined = placement ? new DualApplication(() => {
    if (!accountsOpen() || !accounts || !codexAccounts) throw new Error('本机账号服务尚未就绪');
    const guests = placement && 'claudeGuest' in placement ? placement : undefined;
    const kiroGuest = guests?.kiroGuest;
    return { accounts, codexAccounts, phase3: opts.phase3, toolResults,
      onProcessesIdle: ref => { if (ref.type === 'claude') accounts?.onProcessesIdle(ref.accountId); },
      acquireSessionUse: ref => {
        const family = familyForBackend(ref.type);
        return family ? useAccount({ family, id: ref.accountId }) : null;
      },
      installed: type => {
        if (!isDelegateBackendId(type)) return { available: false, reason: '引擎未注册' };
        if (vmMode && (type === 'claude' || type === 'agy' || type === 'kirocli')) return { available: true };
        cliWatch.check(type);
        const { installed, version, unavailableReason } = environment[type];
        return { available: installed && !unavailableReason, reason: unavailableReason, cliVersion: version ?? undefined };
      },
      // 打开会话时本来就会探测，顺便补上因文件变化而作废的版本
      onProbe: (type, { cliVersion }) => {
        if (!isDelegateBackendId(type) || environment[type].version) return;
        const version = cliVersion?.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0];
        if (version) applyCli(type, true, version);
      },
      onEvent: (id, event) => engineUsage?.(id, event), routing: placement?.routing, piAdapter: localPi?.piAdapter ?? placement?.piAdapter,
      watchClaudeAccounts(cb) { claudeListeners.add(cb); return () => { claudeListeners.delete(cb); }; },
      watchCodexAccounts(cb) { codexListeners.add(cb); return () => { codexListeners.delete(cb); }; },
      agy: agyAccounts ? { accounts: agyAccounts, watch: watchAdapter('agy'), guest: guests?.agyGuest } : undefined,
      codebuddy: codebuddyAccounts ? { accounts: codebuddyAccounts, watch: watchAdapter('codebuddy') } : undefined,
      dsh: dshAccounts ? { accounts: dshAccounts, watch: watchAdapter('dsh') } : undefined,
      kirocli: kiro ? {
        listKiroAccounts: () => accountsOpen() ? accounts?.listKiroAccounts() ?? [] : [],
        accountSource: kirocliAccounts, tokens: kiroTokens, service: kiro, watch: watchAdapter('kirocli'),
        ...(kiroGuest && { install: async () => kiroGuest }),
        pool: { async resolve(ref) {
          return resolveLocalKiroEndpoint(ref, {
            namespaceOf: r => placement.routing?.bindings.namespaceOf(r),
            kiroTarget,
            resolveApi,
          });
        } },
      } : undefined,
      piLaunch: localPi?.piLaunch ?? placement?.piLaunch,
      codexGuest: placement?.codexGuest,
      claudeGuest: guests?.claudeGuest,
      database: engineDatabase };
  }, () => mainPlugins.directory(), engineDatabase) : undefined;
  const keywordRoutes = new KeywordRoutes({
    auxiliary: () => store.getAuxiliaryConfig().title.route,
    accounts: () => subagentStateAccounts().accounts,
    generation: executionGeneration,
    factory: account => makeTextFactory(acpTitle, account),
    onUsage: (scope, target, point, meta) => {
      if (!point.id) return;
      const {backend, account} = target;
      emitLedgerRequest(cachePointToRequest(point, {
        backend, account, id:'capability-keywords:' + scope.session + ':' + point.id,
        at:point.at ?? Date.now(), session:scope.session, layer:'internal', agent:'capability-keywords',
        accountKind:meta.accountKind ?? textAccountKind(backend, account) ?? fallbackKind(backend),
        toolUseId:null, effort:null,
      }));
    },
  });
  const capabilities = new CapabilityService({
    state: path.join(sessionHome, 'capabilities'),
    vault: () => vault,
    generation: (engine, id) => isEngineId(engine) ? executionGeneration(engine, id) : undefined,
    routes: scope => keywordRoutes.forScope(scope),
    succeeded: (scope, model) => keywordRoutes.succeeded(scope, model),
  });
  const manager = new Manager({
    capabilities,
    dual,
    piV2: !!dual,
    deferRecover: true,
    useAccount,
    claudeGeneration,
    browserCardDir: dataHome(),
    engines,
    engineAccount: (engine, id) => {
      if (!accountsOpen()) return null;
      if (engine === 'kirocli') return (id === undefined ? kirocliAccounts.activeAccount() : kirocliAccounts.accountFor(id)) ?? null;
      const source = engine === 'agy' ? agyAccounts : engine === 'codex' ? codexAccounts
        : engine === 'codebuddy' ? codebuddyAccounts : engine === 'dsh' ? dshAccounts : piAccounts;
      const target = id === undefined ? source?.activeId() : id;
      if (!target || !source || store.isAccountDisabled(engine, target) || source.isLoggingIn(target) ||
          (target === DEFAULT_ID && (engine !== 'codex' || store.getHiddenLocalAccount('codex') !== null))) return null;
      const account = source.accountFor(target);
      return account?.id === target ? account : null;
    },
    engineLoggedIn: (engine, id) => {
      // 停用的账号没有执行目标；状态未知不算已登录
      if (engine === 'kirocli') return !!kiroTarget(id) && kirocliAccounts.check(id).usable === true;
      const source = engine === 'agy' ? agyAccounts : engine === 'codex' ? codexAccounts
        : engine === 'codebuddy' ? codebuddyAccounts : engine === 'dsh' ? dshAccounts : piAccounts;
      return !store.isAccountDisabled(engine, id) && source?.loggedIn(id) === true;
    },
    acpModels: engineModels,
    codexModels: async (accountId, refresh) => {
      const id = accountId || codexAccounts?.activeId();
      if (dual && id && hostGate('codex', id)) return engineModels('codex', id);
      const list = await codexBackend.models({ cwd: cosyeeHome(), accountId, refresh });
      return mapCodexModels(list);
    },
    codexCachedModels: (accountId) => {
      try {
        const list = codexBackend.cachedModels(accountId);
        return list?.models.length ? mapCodexModels(list) : null;
      } catch {
        return null;
      }
    },
    agyModels: async (id, refresh) => {
      const account = id ? agyAccounts?.accountFor(id) : agyAccounts?.activeAccount();
      if (vmMode) return account ? (await vmAgyModels(account.id)).map(m => ({ id: m.id, name: m.label, efforts: m.efforts })) : [];
      if (dual && account && hostGate('agy', account.id)) return engineModels('agy', account.id);
      const binPath = resolveAgy();
      if (!account || !binPath) return [];
      if (refresh || !acpPool.cachedModels(binPath, account.id)) {
        // 进程启动也计入等待上限，超时后停止后续临时会话重试。
        const signal = AbortSignal.timeout(10_000);
        await Promise.race([
          acpPool.models({ binPath, account, cwd: cosyeeHome(), refresh, signal }),
          new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
        ]);
      }
      const available = acpPool.cachedRawModels(binPath, account.id) as AvailableModel[] | undefined;
      return (available ?? []).map(m => ({ ...m, efforts: ['low', 'medium', 'high', 'xhigh'] }));
    },
    piModels: async (id, refresh) => {
      const acc = id ? piAccounts?.accountFor(id) : piAccounts?.active();
      if (!acc) return [];
      if (dual && hostGate('pi', acc.id)) return engineModels('pi', acc.id);
      const list = await piBackend.models({ cwd: cosyeeHome(), accountId: acc.id, refresh });
      return list.models.map(m => {
        const efforts = normalizePiEfforts(m.efforts);
        const unsupported = normalizePiEfforts(m.unsupportedEfforts);
        return {
          id: acc.provider + '/' + m.value,
          name: m.displayName,
          ...(efforts !== undefined ? { efforts } : {}),
          ...(typeof m.defaultEffort === 'string' ? { defaultEffort: piEffortValue(m.defaultEffort) } : {}),
          ...(m.effortDescriptions !== undefined
            ? { effortDescriptions: Object.fromEntries(Object.entries(m.effortDescriptions).map(([k, v]) => [piEffortValue(k), v])) }
            : {}),
          ...(unsupported !== undefined ? { unsupportedEfforts: unsupported } : {}),
        };
      });
    },
    engineDefaults: (engine, account) =>
      store.state.engineConfigs?.[engine + ':' + (account ?? '')] ?? store.state.engineConfigs?.[engine + ':'] ?? null,
    evolve,
    translations: translationStore,
    autoTitle: {
      isEnabled: () => !!store.getAuxiliaryConfig().title.route,
      generateTitle: async (description, { sessionId, timeoutMs, images }) => {
        const route = store.getAuxiliaryConfig().title.route;
        if (!route) return null;
        const out = await runAuxiliaryText(
          { factory: titleTextFactory, quota: delegateQuota },
          {
            route,
            systemPrompt: TITLE_SYSTEM_PROMPT,
            userMessage: description,
            images,
            timeoutMs,
            validate: cleanSessionTitle,
            onUsage: ({ step, point, meta }) => {
              try {
                if (!point.id) return;
                const account = meta.account || 'default';
                const accountKind = meta.accountKind ?? textAccountKind(meta.backend, account) ?? fallbackKind(meta.backend);
                emitLedgerRequest(cachePointToRequest(point, {
                  backend: meta.backend,
                  id: `title:${sessionId}:${point.id}`,
                  at: point.at ?? Date.now(),
                  account,
                  accountKind,
                  session: sessionId,
                  layer: 'internal',
                  agent: 'title',
                  toolUseId: null,
                  effort: step.effort ?? null,
                }));
              } catch { /* 用量只为记账 */ }
            },
          },
        );
        return out.text;
      },
    },
    toolProfiles,
    resumeExtras: (sessionId) => rebuild.resumeExtras(sessionId),
    onKiroTurnEnd: (id) => kiroBalanceCollector.poll(id),
    codexAccountKind: (id) => codexAccounts?.accountKind(id) ?? 'subscription',
    piAccountKind: (id) => piAccounts?.accountKind(id) ?? 'api',
    pluginDir: browserPlugin,
    sourceMode: !!sourceRepo,
    extraEnv: () => ({
      COSYEE_API_URL: `http://${agentApiHost}:${actualPort}`,
      COSYEE_AGENT_TOKEN: agentToken,
    }),
    rtkBin: () => {
      if (!toolkitPackManager.toolEnabled('rtk') || !toolkitPackManager.toolInstalled('rtk')) return null;
      return path.join(toolkitRoot(), 'bin', process.platform === 'win32' ? 'rtk.exe' : 'rtk');
    },
    cavemanLevel: () => {
      if (!toolkitPackManager.toolEnabled('caveman')) return null;
      const level = toolkitPackManager.toolLevel('caveman');
      return level === 'full' ? 'full' : 'lite';
    },
    dots,
    sessions,
    store,
    pins,
    stops,
    toolResults,
    delegateRecord,
    delegateBackends,
    delegateTitleOf: (id) => sessions.cachedTitle(id),
    delegateAccounts,
    subagentStateAccounts,
    subagentConfigDir,
    subagentCachedModels: (backend, id) => {
      if (!accountsOpen() || (backend !== 'claude' && backend !== 'agy' && backend !== 'codebuddy')) return null;
      const source = publicModelSource?.({ family: backend, id });
      if (!source || source.row.id !== id || source.row.family !== backend) return null;
      if (source.row.family === 'claude') {
        const { row } = source;
        return cachedMappedDelegateModels(row.kiro?.models ?? row.api?.models, !!row.kiro);
      }
      return (source.row.family === 'agy' ? acpPool : codebuddyPool).peekCachedModels(id, source.generation);
    },
    delegateDefaultAccounts: () => routesReady() ? store.state.delegateDefaultAccounts : {},
    accountMaxRuns: (family, id) => store.getAccountMaxRuns(family, id),
    promptCountdown: () => store.getPromptCountdown(),
    timings: opts.timings,
    claudePath: opts.claudePath,
    accountModels: {
      remembered: (aid) => store.state.accountConfigs?.[aid] ?? null,
      defaults: () => store.state.defaults,
      cliModels: (aid) => modelsDisk.get(aid)?.models ?? null,
    },
    configs: {
      get: (id) => store.state.sessionConfigs[id] ?? null,
      delete: (id) => {
        if (id in store.state.sessionConfigs) {
          delete store.state.sessionConfigs[id];
          store.save();
        }
      },
      set: (id, c) => {
        const engine = engines.knownEngineId(id);
        if (!engine) return;
        const cur = store.state.sessionConfigs[id];
        if (cur && (cur.engine ?? 'claude') === engine && cur.model === c.model && cur.effort === c.effort && !!cur.ultracode === !!c.ultracode && (cur.permissionMode ?? 'auto') === (c.permissionMode ?? 'auto')) return;
        delete store.state.sessionConfigs[id]; // 重新插入，保持「最近使用」在末尾
        store.state.sessionConfigs[id] = {
          ...(engine === 'claude' ? {} : { engine }),
          model: c.model,
          effort: c.effort,
          ...(c.ultracode ? { ultracode: true } : {}),
          ...(c.permissionMode === 'plan' ? { permissionMode: 'plan' as const } : {}), // auto 是缺省，不存
        };
        // 淘汰最旧的条目；带非默认权限模式的不淘汰，避免模式回落成 auto
        const keys = Object.keys(store.state.sessionConfigs);
        let excess = keys.length - MAX_SESSION_CONFIGS;
        for (const k of keys) {
          if (excess <= 0) break;
          if (store.state.sessionConfigs[k]?.permissionMode) continue;
          delete store.state.sessionConfigs[k];
          excess--;
        }
        store.save();
      },
    },
    tools: {
      get: () => store.state.disabledTools,
      set: (names) => {
        store.state.disabledTools = [...names];
        store.save();
      },
      agents: () => store.state.disabledAgents,
      setAgents: (names) => {
        store.state.disabledAgents = [...names];
        store.save();
      },
      known: () => store.state.knownTools,
      setKnown: (names) => {
        const cur = store.state.knownTools;
        if (cur.length === names.length && cur.every((n, i) => n === names[i])) return;
        store.state.knownTools = [...names];
        store.save();
      },
      knownDeferred: () => store.state.knownDeferredTools,
      setKnownDeferred: (names) => {
        const cur = store.state.knownDeferredTools;
        if (cur.length === names.length && cur.every((n, i) => n === names[i])) return;
        store.state.knownDeferredTools = [...names];
        store.save();
      },
    },
    subagents: {
      get: () => store.state.subagents,
      set: (c) => {
        store.state.subagents = structuredClone(c);
        store.save();
      },
    },
    idleCompact: {
      get: () => sanitizeIdleCompact(store.state.idleCompact),
      set: (s) => {
        store.state.idleCompact = s;
        store.save();
      },
    },
    compactWindow: {
      get: () => store.state.compactWindow,
      set: (w) => {
        store.state.compactWindow = w;
        store.save();
      },
    },
    skills: {
      get: () => store.state.skillOverrides,
      set: (name, mode) => {
        store.state.skillOverrides[name] = mode;
        store.save();
      },
      remove: (name) => {
        delete store.state.skillOverrides[name];
        store.save();
      },
      setMany: (modes) => {
        Object.assign(store.state.skillOverrides, modes);
        store.save();
      },
      seen: () => store.state.seenSkills,
      addSeen: (names) => {
        const set = new Set(store.state.seenSkills ?? []);
        for (const n of names) set.add(n);
        store.state.seenSkills = [...set];
        store.save();
      },
    },
    accounts: {
      resolve: (id) => accounts!.resolve(id),
      resolveForFork: (id) => accounts!.resolveForFork(id),
      resolveApi,
      sessionAccountState: (id) => accounts!.sessionAccountState(id),
      activeDir: () => accounts?.activeDir() ?? null,
      prepare: (id) => accounts?.prepare(id),
      syncFromSubagent: (id) => accounts?.syncSubagentBack(id, { silent: true }),
      bind: (sid, id) => accounts?.bind(sid, id),
      boundAccount: (sid) => accounts?.boundAccount(sid) ?? null,
      unbind: (sid) => accounts?.unbind(sid),
      isApi: (id) => accounts?.isApi(id) ?? false,
      isKiro: (id) => accounts?.isKiro(id) ?? false,
      validateTarget: (id) => accounts?.validateTarget(id) ?? { ok: false, code: 404, error: '账号不存在' },
      activeId: () => accounts?.activeId() ?? DEFAULT_ID,
      setDefaultAccount: (id) => accounts?.setDefaultAccount(id),
      onProcessesIdle: (id) => accounts?.onProcessesIdle(id),
    },
    forks: {
      set: (sessionId, cwd, src) => {
        store.state.forks[sessionId] = { cwd, src, at: Date.now() };
        store.save();
      },
    },
    peers: {
      set: (sessionId, peer) => store.setSessionPeer(sessionId, peer),
      get: (sessionId) => store.getSessionPeer(sessionId),
    },
    getPendingRemoteTask: (conversationId) => {
      const hit = collabDb.getPendingOutTask(conversationId);
      return hit ? { peer: hit.task.peer, sessionId: hit.task.session_id } : null;
    },
    plans: {
      upsert: (sessionId, rec) => {
        const existing = store.state.plans[sessionId] ?? [];
        const next = existing.slice();
        const idx = next.findIndex((r) => r.promptId === rec.promptId);
        const clean = {
          promptId: rec.promptId,
          ...(rec.toolUseId ? { toolUseId: rec.toolUseId } : {}),
          status: rec.status,
          at: rec.at,
          ...(rec.handoffTo ? { handoffTo: rec.handoffTo } : {}),
          ...(rec.auto ? { auto: true } : {}),
        };
        if (idx >= 0) {
          next[idx] = {
            ...clean,
            ...(!clean.toolUseId && next[idx]!.toolUseId ? { toolUseId: next[idx]!.toolUseId } : {}),
          };
        } else {
          next.push(clean);
          if (next.length > MAX_PLANS_PER_SESSION) next.splice(0, next.length - MAX_PLANS_PER_SESSION);
        }
        delete store.state.plans[sessionId]; // 重新插入，保持最近使用在末尾
        store.state.plans[sessionId] = next;
        const keys = Object.keys(store.state.plans);
        let excess = keys.length - MAX_PLAN_SESSIONS;
        for (const k of keys) {
          if (excess <= 0) break;
          delete store.state.plans[k];
          excess--;
        }
        store.save();
      },
      get: (sessionId, promptId) => store.state.plans[sessionId]?.find((r) => r.promptId === promptId),
      setOrigin: (newId, origin) => {
        delete store.state.planOrigins[newId];
        store.state.planOrigins[newId] = {
          sessionId: origin.sessionId,
          ...(origin.toolUseId ? { toolUseId: origin.toolUseId } : {}),
        };
        const keys = Object.keys(store.state.planOrigins);
        let excess = keys.length - MAX_PLAN_SESSIONS;
        for (const k of keys) {
          if (excess <= 0) break;
          delete store.state.planOrigins[k];
          excess--;
        }
        store.save();
      },
      setHandoffOrigin: (newId, fromId) => setMessageOrigin(store.state.handoffOrigins, newId, fromId),
      setSendOrigin: (newId, fromId) => setMessageOrigin(store.state.sendOrigins, newId, fromId),
      forget: (sessionId) => {
        let dirty = false;
        for (const origins of [store.state.handoffOrigins, store.state.sendOrigins]) {
          if (!origins[sessionId]) continue;
          delete origins[sessionId];
          dirty = true;
        }
        if (store.state.plans[sessionId]) {
          delete store.state.plans[sessionId];
          dirty = true;
        }
        if (store.state.planOrigins[sessionId]) {
          delete store.state.planOrigins[sessionId];
          dirty = true;
        }
        if (dirty) store.save();
      },
    },
    replies,
    sessionDefaults: () => store.state.defaults ?? null,
    handoffPrefOf: (account) => store.state.handoffPrefs?.[account] ?? null,
    onHandoffStarted: (account, pref) => store.setHandoffPref(account, pref),
    // 新会话首条消息：记下该账号的模型、全局默认模型、上次新会话账号（与 /api/defaults、draft-account 共用 StateStore 方法）
    onNewSessionStart: (account, config) => {
      store.rememberModelChoice(config, account);
      store.setLastDraftAccount(account);
    },
    onSessionCreated,
    suggestAccount: (exclude) => {
      if (!routesReady() || !accounts) return null;
      const list = accounts.list().list;
      return suggestAccountFromQuota(
        exclude,
        list.map((a) => ({
          id: a.id,
          loggedIn: a.loggedIn && accounts!.validateTarget(a.id).ok,
          isApi: Boolean(a.api || a.kiro || accounts!.isApi(a.id)),
          usage: usages.get(a.id)?.peek() ?? null,
        })),
      );
    },
  });
  onGlobalChanged = () => manager.onGlobalInjectionChanged();
  const collabExecutor = new CollabExecutor({
    db: collabDb,
    mailbox: collabMailbox,
    manager,
    sessions,
    collabWorkspace: () => store.collabWorkspace(),
    defaultConfig: () => store.state.defaults ?? { model: 'sonnet', effort: 'medium' },
    onSessionCreated,
  });
  // 会话间消息（session_send）：Runner 的工具回调经 Manager 转到这里
  setTimeout(() => {
    void manager.migrateTitles(store.state.workspaces.map(w => w.path))
      .catch(() => console.warn('[title] migration interrupted'));
  }, 5000).unref();
  const sessionMessenger = new SessionMessenger({
    db: collabDb,
    mailbox: collabMailbox,
    peers: collabPeers,
    manager,
    titleOf: (id) => sessions.cachedTitle(id),
    collabWorkspace: () => store.collabWorkspace(),
    onRemoteSessionCreated: (id, machine) => {
      if (store.setSessionCreatedBy(id, machine)) notifySidebar();
    },
  });
  manager.setSessionSender((fromId, args) => sessionMessenger.send(fromId, args));
  manager.setHandoffMail(msgId => sessionMessenger.mailState(msgId));
  const drain = new DrainController({
    manager,
    delegates: {
      drain: (o) => manager.drainDelegates(o),
      cancelDrain: () => manager.cancelDrainDelegates(),
    },
  });
  rebuild.attach({ drain, manager });
  drain.onChange((st) => manager.notifyDrain({
    active: st.active,
    phase: st.phase,
    ...(st.reason ? { reason: st.reason } : {}),
    ...(st.startedAt ? { startedAt: st.startedAt } : {}),
    ...(st.deadlineAt ? { deadlineAt: st.deadlineAt } : {}),
  }));
  registerPackRebuild(toolkitPackManager, (input) => rebuild.handle(input));
  notifySidebar = () => manager.notifySidebar();
  // 同一变更可能同时触发 SQL 发布和旧经理事件。离开提交栈后只通知一次。
  let notifyProjection: AccountService['notifyProjection'] | undefined;
  let accountsQueued = false;
  const notifySubagentAccounts = () => {
    if (accountsQueued || !publicAccounts || !accountsOpen()) return;
    accountsQueued = true;
    queueMicrotask(() => {
      accountsQueued = false;
      if (accountsOpen()) {
        manager.notifySubagentAccounts();
        topology?.changed();
      }
    });
  };
  notifyCodexChanged = () => {
    for (const cb of codexListeners) cb();
    manager.notifyCodex();
    notifySubagentAccounts();
  };
  notifyCodeBuddyChanged = () => {
    for (const cb of adapterListeners.codebuddy) cb();
    manager.notifyCodeBuddy();
    notifySubagentAccounts();
    checkin?.onAccountsChanged();
  };
  notifyDshChanged = () => {
    for (const cb of adapterListeners.dsh) cb();
    manager.notifyDsh();
    notifySubagentAccounts();
  };
  notifyPiChanged = () => {
    localPi?.changed();
    manager.notifyPi();
    notifySubagentAccounts();
  };
  notifyKirocliChanged = () => {
    for (const cb of adapterListeners.kirocli) cb();
    manager.notifyKirocli();
    notifySubagentAccounts();
    manager.notifyAccount(false);
  };
  // 额度用完 / 恢复（含到点自动失效）会改变各类型实际走的路线。
  const unsubQuota = delegateQuota.subscribe(notifySubagentAccounts);
  // 账号信息与额度按账号分开缓存（并行模式下每个会话看它自己账号的）
  const accountInfos = new Map<string, AccountProvider>();
  const usages = new Map<string, UsageProvider>();
  const modelLists = new Map<string, CliModelsProvider>();
  const modelProbes = new CliModelProbes();
  const modelsDisk = new CliModelsDisk(opts.cliModels === false ? null : path.join(opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome(), 'cli-models.json'));
  const resetProviders = ({ family, id }: AccountKey) => {
    const key = family === 'claude' ? id : `${family}:${id}`;
    usages.get(key)?.reset();
    usages.delete(key);
    if (family !== 'claude') return;
    accountInfos.get(key)?.reset();
    accountInfos.delete(key);
    const models = modelLists.get(key);
    if (models) models.reset();
    else modelsDisk.set(key, null);
    modelLists.delete(key);
  };
  const providerFor = <T>(map: Map<string, T>, make: (dir: string | null) => T, id: string, dir: string | null): T => {
    let p = map.get(id);
    if (!p) map.set(id, (p = make(dir)));
    return p;
  };
  const vmRunning = async () => (await owned?.vm.status().catch(() => null))?.state === 'running';
  const vmBridge: (VmQuotaBridge & VmModelsBridge) | undefined = vmMode && placement && dual ? {
    namespaceOf: ref => placement.routing.bindings.namespaceOf(ref),
    egressInfo: ref => placement.routing.bindings.info(ref),
    vmRunning,
    quota: async ref => (await dual.local.registry.get(ref.type)).quota(ref),
    models: async ref => (await dual.local.registry.get(ref.type)).models({ account: ref }),
  } : undefined;
  const vmAgyModels = async (id: string) => await fetchVmModels(vmBridge, 'agy', id) ?? [];
  const vmAgyQuota = async (id: string, signal?: AbortSignal, manual = false) =>
    quotaInfoToAgy(await fetchVmQuota(vmBridge, 'agy', id, manual, signal));
  // 用户手动刷新的额度可以拉起空闲的网络，后台刷新不行
  const manualAgyUsage = new Set<string>();
  const activeAccount = () => accounts ? { id: accounts.activeId(), dir: accounts.activeDir() } : { id: DEFAULT_ID, dir: null };
  const account = {
    get: () => {
      const a = activeAccount();
      if (!a.id) return Promise.resolve(null);
      // Kiro 账号：名字用备注名 / Kiro，套餐显示为 Kiro
      if (accounts?.isKiro(a.id)) return Promise.resolve({ name: accounts.displayName(a.id) ?? 'Kiro', plan: 'Kiro' });
      // API 账号没有 claude.ai 登录信息：名字用备注名 / 主机名，套餐显示为 API
      if (accounts?.isApi(a.id)) return Promise.resolve({ name: accounts.displayName(a.id) ?? 'API', plan: 'API' });
      return providerFor(accountInfos, (d) => new AccountProvider(d), a.id, a.dir).get();
    },
  };
  // 仅同一条事件的同步 peek / merge 共享证据，不缓存到下一帧或异步返回。
  let usageEvent: { id: string; generation: number } | undefined;
  const claudeUsageProvider = (id: string) => providerFor(usages, () => new UsageProvider(
    () => accountSnapshots.usage(id), undefined,
    () => usageEvent?.id === id && accountsOpen() ? usageEvent.generation : claudeGeneration(id),
  ), id, null);
  const fetchUsageByMode = (id: string, mode: boolean | 'normal' | 'refresh' | 'cached' | 'turn'): Promise<UsageInfo | null> => {
    const p = claudeUsageProvider(id);
    if (mode === 'cached') return Promise.resolve(p.peek());
    return mode === 'turn' ? p.afterTurn() : p.get(mode === 'refresh' || mode === true);
  };
  // invalidate 已限定请求和实例；同一请求等待期间 mergeEvent 替换的新值也不能被旧失证清掉。
  const invalidateOriginal = (provider: UsageProvider, invalidate: () => void) => {
    const original = provider.peek();
    return () => { if (provider.peek() === original) invalidate(); };
  };
  const usage = {
    get: (mode: boolean | 'normal' | 'refresh' | 'cached' | 'turn', session?: string | null, accountId?: string | null, engineHint?: EngineId | null) => {
      if (!accountsOpen()) return Promise.resolve(null);
      const binding = session ? engines.get(session) : null;
      if (binding && !isEngineId(binding.engine)) return Promise.resolve(null);
      const effEngine = engineHint ?? binding?.engine;
      if (mode === 'cached' && (effEngine === 'codex' || effEngine === 'agy')) {
        // 不经 active()/accountKind()：缓存未命中也不补读登录文件。
        try {
          const id = accountId || (binding?.engine === effEngine && binding.accountId) || snapshotActiveId?.(effEngine);
          return Promise.resolve(id ? usages.get(`${effEngine}:${id}`)?.peek() ?? null : null);
        } catch { return Promise.resolve(null); }
      }
      if (effEngine === 'codex') {
        const id = accountId || (binding?.engine === 'codex' ? binding.accountId : undefined);
        const account = id ? codexAccounts?.accountFor(id) : codexAccounts?.active();
        if (!account || codexAccounts?.accountKind(account.id) === 'api' || hostGate('codex', account.id)) return Promise.resolve(null);
        const p: UsageProvider = providerFor(usages, () => new UsageProvider({
          async fetchWithInvalidation(invalidate) {
            const info = resolveCodexInfo();
            if (!info) return null;
            return accountSnapshots.directUsage({ family: 'codex', id: account.id }, account.dir,
              () => codexPool.readRateLimitsRaw({ execPath: info.execPath, account, cwd: cosyeeHome() }),
              (raw, generation, at) => {
                codexAccounts?.noteRateLimits(account.id, raw, generation, at);
                return parseCodexUsage(raw, at);
              }, invalidateOriginal(p, invalidate));
          },
        }), 'codex:' + account.id, account.dir);
        return mode === 'turn' ? p.afterTurn() : p.get(mode === true || mode === 'refresh');
      }
      // 这几种没有会话额度条，不能落到下面的 Claude 查询
      if (effEngine === 'pi' || (effEngine && isAcpEngine(effEngine))) return Promise.resolve(null);
      if (effEngine === 'agy') {
        const id = accountId || (binding?.engine === 'agy' ? binding.accountId : undefined);
        const account = id ? agyAccounts?.accountFor(id) : agyAccounts?.activeAccount();
        if (!account || (!vmMode && hostGate('agy', account.id))) return Promise.resolve(null);
        const p: UsageProvider = providerFor(usages, d => new UsageProvider({
          fetchWithInvalidation: invalidate => accountSnapshots.directUsage(
            { family: 'agy', id: account.id }, d, async signal => {
              if (!vmMode) return fetchAgyUsage(d, signal);
              const quota = await vmAgyQuota(account.id, signal, manualAgyUsage.delete(account.id));
              return quota && agyQuotaToUsage(quota);
            }, info => info, invalidateOriginal(p, invalidate),
          ),
        }), 'agy:' + account.id, account.dir);
        if (vmMode && (mode === true || mode === 'refresh')) manualAgyUsage.add(account.id);
        return mode === 'turn' ? p.afterTurn() : p.get(mode === true || mode === 'refresh');
      }
      // account 优先（账号菜单里逐个账号看额度）：必须是已存在的账号，各账号各自缓存
      if (accountId) {
        const dir = accounts?.dirFor(accountId) ?? (accountId === DEFAULT_ID ? null : undefined);
        if (dir === undefined) throw new HttpError(404, '账号不存在');
        // API 账号按量计费，没有订阅额度
        if (accounts?.isApi(accountId)) return Promise.resolve(null);
        return fetchUsageByMode(accountId, mode);
      }
      const a = session && isSafeId(session) && accounts ? accounts.resolve(session) : activeAccount();
      if (!a.id || accounts?.isApi(a.id)) return Promise.resolve(null);
      return fetchUsageByMode(a.id, mode);
    },
  };
  setClaudeRateLimitListener((ev, id, at) => {
    if (!accountsOpen()) return;
    const generation = claudeGeneration(id);
    if (generation === undefined || accounts?.isApi(id)) return;
    const provider = claudeUsageProvider(id);
    const previous = usageEvent;
    usageEvent = { id, generation };
    let info: UsageInfo | null;
    try {
      if ((provider.peek()?.at ?? -1) >= at) return;
      provider.mergeEvent(ev, at);
      info = provider.peek();
    } finally { usageEvent = previous; }
    if (info?.at === at) accountSnapshots.noteUsage(id, info, generation);
  });
  // 模型菜单：账号实际可用的模型。与额度不同，API 账号也要（别名重映射会体现在里面）
  const cliModels = {
    get: async (refresh: boolean, session?: string | null, accountId?: string | null) => {
      if (closingAccounts) return null;
      let a: { id: string; dir: string | null };
      if (accountId) {
        const dir = accounts?.dirFor(accountId) ?? (accountId === DEFAULT_ID ? null : undefined);
        if (dir === undefined) throw new HttpError(404, '账号不存在');
        a = { id: accountId, dir };
      } else {
        a = session && isSafeId(session) && accounts ? accounts.resolve(session) : activeAccount();
      }
      if (!a.id) return null;
      if (isIsolatedDir(a.dir, 'claude')) {
        return providerFor(modelLists, () => new CliModelsProvider({
          id: a.id,
          fetcher: () => fetchIsolatedClaudeModels(vmBridge, a.id),
          disk: modelsDisk,
        }), a.id, a.dir).get(refresh);
      }
      // 虚拟机模式下本机账号不能用，也不能为它启动本机 Claude
      if (vmMode || (accounts?.isKiro(a.id) ? kiroBlocked(a.id) : hostGate('claude', a.id))) return null;
      // Kiro 账号：刷新时先从内置服务重新拉模型并写回映射（会触发账号重置），再取模型表；拉取失败保留旧映射
      if (refresh && accounts?.isKiro(a.id)) await kiro?.refreshModels(a.id).catch(() => false);
      if (closingAccounts) return null;
      const fetcher = opts.fetchCliModels ?? ((dir: string | null) => fetchCliModels(dir, modelProbes));
      return providerFor(modelLists, (d) => new CliModelsProvider({ id: a.id, fetcher: () => fetcher(d), disk: modelsDisk }), a.id, a.dir).get(refresh);
    },
  };
  // 常驻占用以 Manager 的实际 runner（含替换中未退出的进程）为准。
  const pools = (backend: 'agy' | 'codebuddy' | 'dsh' | 'kirocli', main: AcpPool) =>
    [main, acpTranslate.pool(backend), acpMail.pool(backend), acpTitle.pool(backend)];
  const acpPools = {
    agy: pools('agy', acpPool), codebuddy: pools('codebuddy', codebuddyPool),
    dsh: pools('dsh', dshPool), claude: pools('kirocli', kirocliPool),
  };
  const codexPools = [codexPool, textCodexPool];
  // 新引擎的委派进程不经过 spawnSubagent，与旧入口的进程相加；旧后端的进程两边都记，取较大者。
  // 虚拟机里的委派进程同样不经过连接池；本机模式的计数保持原样。
  const vmDelegate = (backend: 'agy' | 'kirocli') => {
    const bound = vmMode ? delegateBackends[backend] : undefined;
    return bound instanceof GenericDelegateBackend ? bound : undefined;
  };
  const claudeDelegates = (id?: string) => {
    const spawned = id === undefined ? [...subagentProcesses.values()].reduce((sum, n) => sum + n, 0) : subagentProcesses.get(id) ?? 0;
    const bound = delegateBackends.claude;
    const claude = bound instanceof GenericDelegateBackend ? spawned + bound.runningCount(id) : Math.max(spawned, claudeBackend.runningCount(id));
    return claude + (vmDelegate('kirocli')?.runningCount(id) ?? 0);
  };
  const familyDelegates = (family: AccountFamily, id?: string) => family === 'claude' ? claudeDelegates(id)
    : family === 'agy' ? vmDelegate('agy')?.runningCount(id) ?? 0 : 0;
  const mainCount = (family: AccountFamily, id?: string, idle = false) => {
    // Kiro 账号归在 Claude 家族
    if (idle && id !== undefined) return manager.processCount(id, family) + (family === 'claude' ? manager.processCount(id, 'kirocli') : 0);
    let count = 0;
    for (const session of manager.listActiveSessions()) {
      if (!session.running) continue;
      const engine = 'engine' in session ? session.engine : engines.knownEngineId(session.id);
      if (typeof engine !== 'string' || familyForBackend(engine) !== family || (id !== undefined && session.accountId !== id)) continue;
      count++;
    }
    return count;
  };
  const running = ({ family, id }: AccountKey) => {
    const main = mainCount(family, id);
    if (family === 'pi') return main + (piAccounts?.running(id) ?? 0);
    if (family === 'codex') return codexPools.reduce((n, pool) => n + pool.runningCount(id), main);
    return acpPools[family].reduce((n, pool) => n + pool.runningCount(id),
      main + familyDelegates(family, id));
  };
  // 经理自己核对登录、测试和 operation 租约（含自身登录豁免）。这里只看外部进程。
  const occupied = ({ family, id }: AccountKey) => {
    if (!id) return false;
    if (mainCount(family, id, true)) return true;
    if (family === 'pi') return !!piAccounts?.running(id);
    if (family === 'codex') return codexPools.some(pool => pool.stats(id).processes > 0);
    return acpPools[family].some(pool => pool.runningCount(id) > 0 || pool.hasAccountProcess(id))
      || familyDelegates(family, id) > 0;
  };
  const externalOccupancy = (family: AccountFamily) => ({ occupied: (id: string) => occupied({ family, id }) });
  const claudeRunning = (id?: string) => id === undefined
    ? acpPools.claude.reduce((n, pool) => n + pool.runningCount(), mainCount('claude') + claudeDelegates())
    : running({ family: 'claude', id });
  // 登录页的真实地址只经虚拟机浏览器打开，返回给界面的是本实例的地址
  const vmLoginPage = (type: LoginProfileType): VmLogin['page'] => ({ accountId, label, loginId, page }) => ({
    url: `${loginPagePath(loginId)}?profile=${loginProfileId(type, accountId)}`,
    end: vmBrowser ? vmBrowser.beginLogin(type, accountId, label, loginId, page) : async () => {},
  });
  const vmLoginReady = (type: string) => (id: string) =>
    !!placement?.routing.bindings.namespaceOf({ machine: 'local', type, accountId: id });
  const vmTestDeps: VmAccountTestDeps | undefined = vmMode && placement && dual ? {
    namespaceOf: ref => placement.routing.bindings.namespaceOf(ref),
    vmRunning,
    factory: accountId => createEngineRunnerFactory({
      registry: dual.local.registry,
      cwd: translateCwd,
      candidates: () => [accountId],
      executionGeneration: (backend, id) => executionGeneration(backend as DelegateBackendId, id),
      cliInstalled: b => b === 'claude' || b === 'agy' || b === 'kirocli' ? true : undefined,
      accountKind: (b, id) => isDelegateBackendId(b) ? textAccountKind(b, id) : undefined,
    }),
  } : undefined;
  accounts = new Accounts({
    store,
    hostBlocked: id => accounts?.isKiro(id) ? kiroBlocked(id) : hostGate('claude', id),
    isolated: vmMode,
    vmLogin: vmMode ? {
      ready: vmLoginReady('claude'),
      start: (id, signal) => dual!.local.claudeLogin.start(id, signal),
      profile: id => dual!.local.claudeLogin.profile(id),
      page: vmLoginPage('claude'),
    } : undefined,
    vmTestAccount: vmTestDeps && (o => runVmAccountTest(vmTestDeps, { ...o, type: 'claude' })),
    running: claudeRunning,
    processes: (id) => !id ? 0 : mainCount('claude', id, true) + claudeDelegates(id)
      + acpPools.claude.reduce((n, pool) => n + Number(pool.hasAccountProcess(id)), 0),
    stop: (match) => (match ? manager.stopAccounts(match, 5000) : manager.resetAll(5000)),
    stopDelegate: (id) => {
      claudeBackend.stopAccount(id);
      if (delegateBackends.claude instanceof GenericDelegateBackend) delegateBackends.claude.stopAccount(id);
      vmDelegate('kirocli')?.stopAccount(id);
    },
    vmTestKiro: vmTestDeps && ((id, timeoutMs) => runVmAccountTest(vmTestDeps, {
      type: 'kirocli', id, timeoutMs, prompt: AGY_TEST_PROMPT, model: null,
    })),
    kiroState: (id, dir) => {
      const st = kiro?.accountState(id, dir) ?? { proxy: 'stopped' as const, error: null, credential: 'unknown' as const };
      if (!kirocliCli.installed()) return { ...st, kirocli: false, kirocliReason: KIROCLI_NOT_INSTALLED };
      const c = kirocliAccounts.check(id);
      return { ...st, kirocli: c.usable !== false, kirocliReason: c.reason };
    },
    noteKiroConfig: (id, dir, generation, legacy) => {
      if (accountsOpen()) kiro?.noteAccountConfig(id, dir, generation, legacy);
    },
    kiroLoggingIn: id => kiro?.isLoggingIn(id) ?? false,
    removeKiroAccount: (id, dir) => kiro?.removeAccount(id, dir) ?? Promise.resolve(),
    codebuddyInfo: (id) => {
      const a = codebuddyAccounts?.accountFor(id);
      if (!a || store.isAccountDisabled('codebuddy', id)) return null;
      return { name: a.label || id, loggedIn: codebuddyAccounts?.loggedIn(id) === true };
    },
    codebuddyBaseUrl: () => `http://127.0.0.1:${actualPort}/codebuddy`,
    onChanged: (e) => {
      for (const cb of adapterListeners.kirocli) cb();
      notifyProjection?.(['claude']);
      accounts?.invalidateLoginCache(e.reset);
      if (e.reset) resetProviders({ family: 'claude', id: e.reset });
      if (e.notify === 'reload' || e.notify === 'refresh') manager.notifyAccount(e.notify === 'reload');
      if (e.notify === 'reload' || e.notify === 'refresh' || e.reset) notifySubagentAccounts();
    },
  });
  // 装配未完成时不能调用完整 stop（后面的资源尚未初始化）。先接管账号引用，监听前再移交给 stop。
  let stopSnapshots: (() => void) | undefined;
  let unregisterHook: (() => void) | undefined;
  let unregisterApi: (() => void) | undefined;
  let unregisterRoutes: (() => void) | undefined;
  const detachAccounts = () => {
    closingAccounts = true;
    try { stopSnapshots?.(); } finally { unregisterRoutes?.(); }
  };
  // 排空期间保留拒绝访问的解析器，避免在途调用退回独立模式读取凭据文件。
  const closeAccounts = () => {
    unregisterHook?.();
    unregisterApi?.();
    store.closeAccounts();
  };
  let stopUsage: (() => Promise<void>) | undefined;
  onStartupFailure(async () => {
    try {
      await stopUsage?.();
      detachAccounts();
      unsubQuota();
      accounts?.dispose();
      kiro?.disposeSync();
    } finally {
      closeAccounts();
    }
  });
  unregisterRoutes = setDefaultRouteDeps(routeDeps);
  unregisterApi = setClaudeApiResolver(resolveApi);
  accounts.init();
  kiro = new KiroService({
    accounts: {
      hostBlocked: kiroBlocked,
      listKiroAccounts: () => accounts!.listKiroAccounts(),
      allocateNewDir: () => accounts!.allocateKiroDir(),
      existingKiroDir: (id) => accounts!.existingKiroDir(id),
      generation: (id) => {
        const row = accountDb.get({ family: 'claude', id });
        return row?.api?.kind === 'kiro' && row.removedAt === null && !row.disabled ? row.generation : undefined;
      },
      kiroEmailTaken: (email, except) => accounts!.kiroEmailTaken(email, except),
      running: claudeRunning,
      stopAccountProcesses: async (id) => {
        kiroTokens.forget(id);
        for (const pool of acpPools.claude) pool.stopAccount(id);
        await accounts!.stopAccountProcesses(id);
      },
      commitNew: (id, dir, label, models) => accounts!.commitNewKiro(id, dir, label, models),
      commitRelogin: (id, label, models, generation) => {
        accounts!.commitReloginKiro(id, label, models, generation);
        // 重新登录后：Kiro CLI 进程里还是旧凭据，忙的排空、空闲的直接换掉
        kiroTokens.forget(id);
        for (const pool of acpPools.claude) pool.resetAccount(id);
      },
      discardDir: (dir) => accounts!.discardKiroDir(dir),
      applyAutoModelMap: (id, models, generation) => {
        if (generation === undefined) return false;
        const before = accountDb.revision;
        accounts!.kiroModelsChanged(id, models, generation);
        return accountDb.revision !== before;
      },
      infoChanged: (id, generation) => accounts!.kiroInfoChanged(id, generation),
      runtimeChanged: targets => notifyProjection?.([], targets ?? 'all'),
    },
    vm: vmMode ? {
      ready: vmLoginReady('kirocli'),
      start: async (id, signal, args) => {
        if (!dual?.local.kiroLogin) throw new HttpError(409, '虚拟机不可用，无法登录');
        return dual.local.kiroLogin(id, args, signal);
      },
      page: vmLoginPage('kirocli'),
      createPending: (method, label) => accounts!.createPendingKiro(method, label),
    } : undefined,
  });
  kiro.init();
  accounts.registerModelMapSource({
    id: 'kiro',
    label: 'kiro.rs',
    autoUpdates: true,
    match: (c) => !!c.kiro && !isVmKiro(c.kiro),
    list: async (id) => (await kiro!.modelList(id)).models,
    // 自定义标记已清掉：立即从 kiro.rs 重新拉取（失败保留旧映射，后台刷新会继续尝试）
    restore: async (id) => {
      await kiro!.refreshModels(id);
    },
  });
  unregisterHook = setBeforeClaudeEnv((dir) => {
    try {
      const c = resolveApi(path.basename(dir), dir);
      if (c?.kiro) kiro?.proxy.kick();
      else if (c?.codebuddy) accounts?.syncCodeBuddyBaseUrl(dir);
    } catch {
      throw new HttpError(409, 'Claude 账号配置不可用');
    }
  });
  const onExitKiro = () => kiro?.disposeSync();
  process.once('exit', onExitKiro);
  const onExitProxy = () => {
    try {
      proxy.killSync();
    } catch (error) {
      console.error('[proxy] 同步终止内核失败:', error);
    }
  };
  process.once('exit', onExitProxy);
  agyAccounts = new AgyAccounts({
    store,
    hostBlocked: hostBlocked('agy'),
    isolated: vmMode,
    // 这时其他账号服务还没建好，不能在这里取引擎，登录时才取。
    vmLogin: vmMode ? {
      ready: vmLoginReady('agy'),
      start: async (id, signal) => {
        if (!dual?.local.agyLogin) throw new HttpError(409, '虚拟机不可用，无法登录');
        return dual.local.agyLogin(id, signal);
      },
      page: vmLoginPage('agy'),
    } : undefined,
    vmQuota: vmMode ? vmAgyQuota : undefined,
    vmTest: vmTestDeps && (async (id, timeoutMs) => runVmAccountTest(vmTestDeps, {
      type: 'agy', id, timeoutMs, prompt: AGY_TEST_PROMPT,
      model: pickAgyTestModel((await vmAgyModels(id)).map(m => ({ id: m.id, name: m.label }))),
    })),
    running: (id) => running({ family: 'agy', id }),
    ...externalOccupancy('agy'),
    // 只有已捕获 Agy 原身份的池可提供额度来源；目录保护仍覆盖全部四池。
    livePids: (id) => id ? acpPool.refreshablePids(id) : [],
    stopAccount: (id, force) => {
      const delegate = vmDelegate('agy');
      if (!force && delegate?.runningCount(id)) return false;
      delegate?.stopAccount(id);
      return acpPools.agy.every(pool => pool.stopAccount(id, force));
    },
    resetAccount: (id) => acpPools.agy.forEach(pool => pool.resetAccount(id)),
    onChanged: () => {
      for (const cb of adapterListeners.agy) cb();
      notifyProjection?.(['agy']);
      manager.notifyAgy();
      notifySubagentAccounts();
    },
  });
  agyAccounts.init();
  codexAccounts = new CodexAccounts({
    store,
    hostBlocked: hostBlocked('codex'),
    loginBlocked: loginBlocked('codex'),
    running: (id) => running({ family: 'codex', id }),
    ...externalOccupancy('codex'),
    stopAccount: (id, force) => codexPools.every(pool => pool.stopAccount(id, force)),
    resetAccount: (id) => codexPools.forEach(pool => pool.resetAccount(id)),
    readAccount: (o) => codexPool.readAccount(o),
    readRateLimits: (o) => codexPool.readRateLimitsRaw(o),
    onChanged: () => { notifyProjection?.(['codex']); notifyCodexChanged(); },
  });
  codexAccounts.init();
  codebuddyAccounts = new CodeBuddyAccounts({
    store,
    hostBlocked: hostBlocked('codebuddy'),
    loginBlocked: loginBlocked('codebuddy'),
    running: (id) => running({ family: 'codebuddy', id }),
    ...externalOccupancy('codebuddy'),
    stopAccount: (id, force) => acpPools.codebuddy.every(pool => pool.stopAccount(id, force)),
    resetAccount: (id) => acpPools.codebuddy.forEach(pool => pool.resetAccount(id)),
    onChanged: () => { notifyProjection?.(['codebuddy']); notifyCodeBuddyChanged(); },
    creditsOf: (id) => checkin?.getBalanceSnapshot(id) ?? null,
    refreshCredits: (id) => checkin?.refreshBalanceThrottled(id) ?? Promise.resolve(false),
    quotaFile: path.join(opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome(), 'codebuddy-quota.json'),
  });
  codebuddyAccounts.init();
  codebuddyGateway = new CodeBuddyGateway({
    verifySource: (id, uid) => codebuddyAccounts?.verifySource(id, uid) ?? false,
    listAccounts: () => (codebuddyAccounts?.listRaw() ?? []).map((a) => ({ id: a.id, dir: a.dir, label: a.label || a.nickname || undefined })),
    loggedIn: (id) => codebuddyAccounts?.loggedIn(id) ?? null,
    resolveMainKey: (key) => {
      if (!key.startsWith('cbk_')) return null;
      for (const m of accounts?.codebuddyMainAccounts() ?? []) {
        // 某个主账号不可用不能阻断其他来源。匹配后仍须确认源账号未移除、停用或换号中。
        let c;
        try { c = resolveApi(m.id, m.dir); } catch { continue; }
        if (!c?.codebuddy || !c.apiKey || !keyEquals(key, c.apiKey)) continue;
        const id = c.codebuddy.accountId;
        const source = accountDb.get({ family: 'codebuddy', id });
        return source && source.removedAt === null && !source.disabled && !source.hiddenIdentity
          && codebuddyAccounts && !codebuddyAccounts.isLoggingIn(id) ? id : null;
      }
      return null;
    },
    shareKey: codebuddyKeys,
  });
  accounts.registerModelMapSource({
    id: 'codebuddy',
    label: 'CodeBuddy 网关',
    autoUpdates: false,
    match: (c) => !!c.codebuddy,
    list: async () => (codebuddyGateway?.modelList() ?? []).map((m) => m.id),
    restore: (id) => accounts!.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP),
  });
  setCodeBuddyQuotaSink((id, q, generation) => {
    if (!accountsOpen()) return;
    // 原始帧仍记历史，只有进程创建时携带的代次可以更新当前额度。
    recordCodeBuddyQuotaSnapshot(id, q);
    if (generation === undefined || !codebuddyAccounts || codebuddyAccounts.isLoggingIn(id)) return;
    const row = accountDb.get({ family: 'codebuddy', id });
    if (row && row.generation === generation && row.removedAt === null && !row.disabled && !row.hiddenIdentity) {
      codebuddyAccounts.noteQuota(id, q, generation);
    }
  });
  checkin = new CheckinService({
    balanceGeneration: id => {
      try {
        if (!accountsOpen() || !codebuddyAccounts || codebuddyAccounts.isLoggingIn(id)) return;
        const row = accountDb.get({ family: 'codebuddy', id });
        if (row && row.removedAt === null && !row.disabled && !row.hiddenIdentity) return row.generation;
      } catch { return undefined; }
    },
    listAccounts: () => codebuddyAccounts?.listRaw() ?? [],
    hostBlocked: hostBlocked('codebuddy'),
    file: path.join(opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome(), 'checkin.json'),
  });
  const vault = new VaultService({
    onLockChange: event => {
      if (event.state === 'locked') capabilities.decisions.cancel();
      broadcastGlobal(event);
      if (event.state === 'unlocked') {
        keepLogin.onVaultUnlocked();
        void migrateLegacyKeepLogin();
      } else if (event.state === 'locked') {
        keepLogin.onVaultLocked();
      }
    },
    getSettings: () => store.getVaultSettings(),
    setSettings: patch => store.setVaultSettings(patch),
    dir: () => path.join(dataHome(), 'vault'),
    mailbox: collabMailbox,
    collabPeers,
    broadcast: (msg) => broadcastGlobal(msg),
  });
  const vaultSnapshots = createSnapshotService(vault);
  // 代理订阅（含节点密码 / UUID）：vault 启用后改存 vault
  proxy.attachVault(vault);
  manager.attachVault(vault);
  const vaultAi = new VaultAi({
    service: vault, getConfig: kind => vault.getSettings().ai[kind],
    imageRoute: () => accountCandidates('pi', { model: null, deps: routeDeps }).length
      ? { route: { backend: 'pi', group: 'pi', model: null, effort: null } }
      : { route: null, reason: '没有可用的 Pi 账号（未安装或未登录）' },
    claudeDeps: claudeText, factory: makeTextFactory(acpMail), quota: delegateQuota,
  });
  const tabs = new TabsService(dataHome(), vault, new TabsAi({
    getConfig: kind => vault.getSettings().ai[kind],
    claudeDeps: claudeText, factory: makeTextFactory(acpMail), quota: delegateQuota,
  }), async text => {
    const sessionId = randomUUID();
    const cwd = defaultCollabWorkspace();
    const result = await manager.deliverSessionMessage({
      toId: sessionId, text, msgId: randomUUID(), mode: 'next', source: 'system', createCwd: cwd,
    });
    if (result !== 'ok') throw new Error('无法创建搜索会话');
    broadcastGlobal({ t: 'session.focus', sessionId, cwd });
    return sessionId;
  });
  const scheduleDb = new SqliteSchedulerPersist(path.join(dataHome(), 'scheduler.sqlite'));
  scheduler.setPersist(scheduleDb);
  const legacyAgent = {
    manager, backendFor: (id) => delegateBackends[id],
    defaultClaudeAccount: () => accounts?.activeId() ?? DEFAULT_ID,
    toolkitCommand: shq(path.join(dataHome(), 'claude-plugin', 'bin', 'cosyee-toolkit').replace(/\\/g, '/')),
  } satisfies AgentDeps;
  let scheduled: ReturnType<typeof createScheduledAgent> | undefined;
  const scheduleService = new ScheduleService({
    db: scheduleDb, engine: scheduler, vault, workspaces, ...legacyAgent,
    peers: collabPeers, mailbox: scheduleMailbox(collabMailbox),
    notice: dual && scheduleNotice(() => dual.local, manager),
    runAgent: dual && ((payload, run) => (scheduled ??= createScheduledAgent({
      engine: { registry: dual.local.registry, toolkitCommand: legacyAgent.toolkitCommand },
      supports: isDelegateBackendId,
      owns: id => dual.local.store.get(id)?.kind === 'automation',
      legacy: createLegacyAgent(createLegacySessionPort({
        store: dual.local.store, manager,
        peek: id => dual.local.registry.peekLocal(id),
        backendFor: id => { const b = delegateBackends[id]; return b instanceof GenericDelegateBackend ? b : null; },
      }), { toolkitCommand: legacyAgent.toolkitCommand }),
      defaultModel: (backend, account) => backend === 'claude'
        ? manager.defaultConfigForAccount(randomUUID(), account ?? legacyAgent.defaultClaudeAccount()).model : undefined,
      generation: (backend, account) => executionGeneration(backend as DelegateBackendId, account),
    }))(payload, run)),
    broadcast: (msg) => broadcastGlobal(msg),
  });
  const mail = new MailService({
    dataDir: path.join(opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome(), 'mail'),
    vault,
    getMsOverride: () => {
      const s = store.getMailSettings();
      return { clientId: s.msClientId, tenant: s.msTenant };
    },
    getSettings: () => store.getMailSettings(),
    setSettings: (patch) => store.setMailSettings(patch),
    aiDeps: claudeText,
    aiFactory: makeTextFactory(acpMail),
    aiQuota: delegateQuota,
    aiAccountKind: textAccountKind,
    onSynced: (accountId, added) => broadcastGlobal({ t: 'mail.synced', accountId, added }),
    onNotice: (notice) => broadcastGlobal(MailService.notifyEvent(notice, vault.isLocked())),
    onNoticesChanged: () => broadcastGlobal({ t: 'mail.notices' }),
    onDigest: (digest) => broadcastGlobal({ t: 'mail.digest', digest }),
  });
  attachMailRoutingVault(vault);
  const mailRouting = new MailRouting();
  // 工具箱「测试地址」：调插件目录里渲染出来的 address.py
  const address = new AddressService({
    scriptPath: () => path.join(dataHome(), 'claude-plugin', 'skills', 'toolkit', 'scripts', 'address.py'),
    // Nominatim 结果本地缓存（免费接口限速，重复查询直接用本地那份）
    cacheDir: () => path.join(dataHome(), 'cache', 'address'),
  });
  dshAccounts = new DshAccounts({
    store,
    hostBlocked: hostBlocked('dsh'),
    loginBlocked: loginBlocked('dsh'),
    running: (id) => running({ family: 'dsh', id }),
    ...externalOccupancy('dsh'),
    stopAccount: (id, force) => acpPools.dsh.every(pool => pool.stopAccount(id, force)),
    resetAccount: (id) => acpPools.dsh.forEach(pool => pool.resetAccount(id)),
    onChanged: () => { notifyProjection?.(['dsh']); notifyDshChanged(); },
  });
  dshAccounts.init();
  piAccounts = new PiAccounts({
    store,
    hostBlocked: hostBlocked('pi'),
    loginBlocked: loginBlocked('pi'),
    snapshotActiveId: () => {
      try { return accountsOpen() ? snapshotActiveId?.('pi') ?? null : null; }
      catch { return null; }
    },
    ...externalOccupancy('pi'),
    resetAccount: (id) => piBackend.invalidate(id),
    stopAccount: (id) => piBackend.stopAccount(id),
    onChanged: () => {
      notifyProjection?.(['pi']);
      piBackend.invalidate();
      notifyPiChanged();
    },
  });
  piAccounts.init();
  const sources = { claude: accounts, agy: agyAccounts, codex: codexAccounts, codebuddy: codebuddyAccounts, dsh: dshAccounts, pi: piAccounts };
  runtimeSources = sources;
  // 安装路径只在装配和对应 CLI 变更时解析。版本只来自组件已有的成功探测。
  type CliState = { installed: boolean; version: string | null; unavailableReason?: string };
  const missing: Record<DelegateBackendId, string> = {
    claude: '未安装 Claude CLI', agy: '未安装 Antigravity CLI', codex: '未安装 Codex CLI',
    codebuddy: '未安装 CodeBuddy Code', dsh: '未安装 DeepSeek Harness', pi: '未安装 Pi', kirocli: KIROCLI_NOT_INSTALLED,
  };
  const environment: Record<DelegateBackendId, CliState> = {
    claude: { installed: false, version: null }, agy: { installed: false, version: null },
    codex: { installed: false, version: null }, codebuddy: { installed: false, version: null },
    dsh: { installed: false, version: null }, pi: { installed: false, version: null }, kirocli: { installed: false, version: null },
  };
  const codexReason = (v: string | null) => v && versionLess(v, MIN_CODEX_VERSION)
    ? `Codex CLI 版本过低（${v}，需要 ${MIN_CODEX_VERSION} 或更新），请升级`
    : codexPool.protocolIncompatible() ?? undefined;
  syncCodexProtocol = () => {
    if (!accountsOpen()) return;
    const state = environment.codex;
    state.unavailableReason = state.installed ? codexReason(state.version) : missing.codex;
  };
  const applyCli = (id: DelegateBackendId, installed: boolean, version: string | null, error?: string) => {
    if (!accountsOpen()) return;
    const previous = environment[id];
    if (id === 'dsh' && !installed) dshNodeReason = null;
    const unavailableReason = error ?? (!installed ? missing[id] : id === 'codex' ? codexReason(version)
      : id === 'dsh' ? dshNodeReason ?? undefined : undefined);
    if (previous.installed === installed && previous.version === version && previous.unavailableReason === unavailableReason) return;
    environment[id] = { installed, version, unavailableReason };
    if (previous.installed !== installed) {
      if (id === 'kirocli') notifyProjection?.([], 'all');
      else notifyProjection?.([id]);
    }
    notifySubagentAccounts();
  };
  const syncingCli = new Set<DelegateBackendId>();
  syncCli = (id, updated = false) => {
    if (!accountsOpen() || syncingCli.has(id)) return;
    syncingCli.add(id);
    try {
      const installed = id === 'claude' ? claudeCliInstalledForSubagents(vmMode, !!(opts.claudePath ?? findClaude()))
        : id === 'kirocli' ? kirocliCli.installed() : sources[id].installed();
      // 更新成功后旧版本不再可信，等待下一次组件探测；普通 CLI 通知保留当代版本。
      applyCli(id, installed, installed && !updated ? environment[id].version : null);
    } catch {
      applyCli(id, false, null, '账号状态暂不可用');
    } finally {
      syncingCli.delete(id);
    }
  };
  // CLI 可能在应用外被安装、卸载或换了版本：查询时核对文件，变了就作废旧版本和旧的不可用原因
  const cliWatch = new CliFileWatch(id => {
    if (!accountsOpen()) return;
    if (id === 'codex') {
      codexBackend.clearIncompatible();
      textCodexBackend.clearIncompatible();
    }
    if (id === 'dsh') dshNodeReason = null;
    syncCli?.(id, true);
  }, id => id === 'claude' && opts.claudePath ? [opts.claudePath] : cliFiles(id));
  for (const id of DELEGATE_BACKEND_IDS) {
    cliWatch.accept(id);
    syncCli(id);
  }
  let stopping: Promise<void> | null = null;
  const accountSnapshots: AccountService = new AccountService({
    db: accountDb, isOpen: accountsOpen, scheduler, sources, broadcast: msg => broadcastGlobal(msg),
    onPublished: notifySubagentAccounts,
    onClaudeAccountsChanged: () => {
      for (const cb of claudeListeners) cb();
    },
    onUsageInvalid: id => usages.get(id)?.reset(),
    kiroRuntime: (id, generation) => {
      const row = accountDb.get({ family: 'claude', id });
      const vm = isIsolatedDir(row?.dir, 'kirocli');
      return { ...kiro!.peekAccountState(id, generation), kirocliInstalled: environment.kirocli.installed,
        // 登录流程核实后才写登录状态，这里不再读文件
        ...(vm && { vm: { loggedIn: row?.observation?.login.status === 'loggedIn' } }) };
    },
    onGenerationChange: (key, identityChanged, kiro) => {
      if (kiro) kiroTokens.forget(key.id);
      try { translateEngine.dropIdle(key); }
      catch { console.warn('[accounts] 清理失效翻译待命失败'); }
      resetProviders(key);
      if (!identityChanged) return;
      delegateQuota.clear(key.family, key.id);
      if (kiro) {
        delegateQuota.clear('kirocli', key.id);
        delegateQuota.noteKiroBalance(key.id, null);
      }
    },
    onUnavailable: () => {
      // StateStore 的订阅先运行；若同步失败已关库，本轮通知就取消采集，离开提交栈再关宿主。
      closingAccounts = true;
      if (listening) setImmediate(() => { void stop().catch(() => console.error('[accounts] 账号库失效，服务关闭异常')); });
    },
    families: () => {
      const state = (family: keyof typeof sources) => {
        const status = sources[family].currentLogin()?.status;
        const login = status === 'starting' || status === 'waiting' ? { status, accountId: null } : null;
        return { installed: environment[family].installed, duplicates: 0, login };
      };
      const claude = store.state.delegateDefaultAccounts.claude;
      return {
        claude: { ...state('claude'), ...(claude && { subagent: { claude } }) },
        agy: state('agy'), codex: state('codex'), pi: state('pi'), dsh: state('dsh'),
        codebuddy: { ...state('codebuddy'), localImport: { available: false, nickname: null, added: false } },
      };
    },
    running,
    occupied,
    hostBlocked: id => (accounts?.isKiro(id) ? kiroBlocked(id) : hostGate('claude', id)) !== undefined,
    usage: (id, dir, signal, manual = false) => isIsolatedDir(dir, 'claude')
      ? fetchIsolatedClaudeQuota(vmBridge, id, manual, signal)
      : fetchUsage(dir, signal),
    balance: async (id, dir, signal) => {
      // 旧 balance() 还会枚举全部凭据同步邮箱。这里只用同一 Admin 单账号余额入口，不启动服务。
      if (signal.aborted || !kiro!.proxy.isRunning() || kiro!.proxy.serviceState().proxy !== 'ready') return null;
      const meta = resolveApi(id, dir)?.kiro;
      if (!meta || !hasKiroCredential(meta)) return null;
      const { ok, json } = await kiro!.proxy.request('GET', `/credentials/${meta.credentialId}/balance`);
      if (signal.aborted || !ok || !json || typeof json !== 'object') return null;
      const { currentUsage, usageLimit, subscriptionTitle, nextResetAt } = json as Record<string, unknown>;
      if (typeof currentUsage !== 'number' || !Number.isFinite(currentUsage) || currentUsage < 0 ||
          typeof usageLimit !== 'number' || !Number.isFinite(usageLimit) || usageLimit < 0) return null;
      return { used: currentUsage, limit: usageLimit, subscription: typeof subscriptionTitle === 'string' ? subscriptionTitle : null,
        resetsAt: typeof nextResetAt === 'number' && Number.isFinite(nextResetAt) && nextResetAt > 0 ? Math.round(nextResetAt * 1000) : null };
    },
    record: (id, sample, at) => {
      if (sample.kind === 'claude') recordClaudeUsageSnapshot(sample.info, id, 'subscription');
      else {
        recordKiroBalanceSnapshot(id, sample.info, at);
        delegateQuota.noteKiroBalance(id, sample.info.resetsAt);
      }
    },
    cleanupKiro: (id, dir, recheck) => kiro!.cleanupRemoved(id, dir, recheck),
  });
  stopSnapshots = () => accountSnapshots.stop();
  snapshotClaudeDir = accountSnapshots.activeClaudeDir.bind(accountSnapshots);
  snapshotActiveId = accountSnapshots.activeId.bind(accountSnapshots);
  publicModelSource = accountSnapshots.subagentModelSource.bind(accountSnapshots);
  cancelUsage = id => accountSnapshots.cancelUsage(id);
  notifyProjection = accountSnapshots.notifyProjection.bind(accountSnapshots);
  publicAccounts = () => filterSubagentAccountsForMode(
    accountSnapshots.subagentAccounts(environment.kirocli.installed),
    vmMode,
    (id, type) => type === 'agy' ? !!agyAccounts?.accountFor(id) : isIsolatedDir(accounts.dirFor(id), type),
  );
  const previews = new Previews();
  const pricing = opts.pricing ?? new PricingService({ file: path.join(opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome(), 'pricing.json') });
  const books = await openUsageBooks({
    dir: dataHome(),
    enabled: features.usageV2.active,
    prices: () => pricing.table(),
    accountInfo: (backend, accountId) => {
      const family = backend === 'kirocli' ? 'claude' : backend;
      const name = accountSnapshots.ledgerName({ family, id: accountId });
      return name ? { name } : null;
    },
  });
  const usageApi = books.api;
  if (usageApi === null) features.usageV2.active = false;
  stopUsage = async () => {
    setLedgerSink(null);
    await books.stop();
  };
  setLedgerSink(books.sink);
  if (dual && books.engine) {
    engineUsage = books.engine({
      registry: () => dual.local.registry,
      accountKind,
      // Claude 主会话由帧采集记账：引擎事件里没有内部请求、快速模式和额度。
      skip: s => s.type === 'claude' && s.kind === 'chat',
    }).onEvent;
  }
  manager.setCompactPricing({
    priceTable: () => pricing.table(),
    ledgerWindows: books.reader?.list,
    engineUsage: books.official,
  });
  const stopUploadSweeper = startUploadSweeper();

  // COSYEE_BROWSER_NAMESPACE：只给测试用（另起一个服务时用另一套 agent-browser 后台进程，不碰正在用的浏览器）
  const browserBlocked = opened && !vmMode ? createBrowserGate(topology?.browserEgress, opened.problem) : undefined;
  const browser = new BrowserManager({
    profilesOnly: vmMode,
    profileBlocked: browserBlocked,
    onLoginTabs: (profile, tabs) => keepLogin.observeTabs(profile, tabs),
    cards: manager.browserCards,
    currentTurnUserId: id => manager.currentTurnUserId(id),
    interruptSession: id => manager.interruptSession(id),
    isSessionRunning: id => manager.isSessionRunning(id),
    install: browserInstall,
    dataDir: () => path.join(dataHome(), 'browser'),
    namespace: process.env.COSYEE_BROWSER_NAMESPACE || undefined,
    serverPort: () => actualPort,
    fromLocal,
    onTabConflict: (info) => evolve.reportTabConflict(info),
    onProfileDeleted: async profileId => {
      keepLogin.removeProfile(profileId);
    },
  });
  const vmBrowser = vmMode ? new VmBrowserEntry(browser, owned?.browser, opened?.problem) : undefined;
  if (vmBrowser?.facade) {
    topologySources.browsers = vmBrowser.facade;
    vmBrowser.facade.onChange(() => topology?.changed());
  } else topologySources.browsers.list = async () => browser.allTabs().map(p => ({ profileId: p.id, label: p.name, tabs: p.tabs.length }));
  proxy.monitor.chromePids = () => browser.status().profiles.filter(p => p.running)
    .map(p => browser.session(p.id).chrome.processPid()).filter((pid): pid is number => !!pid);
  setBrowserCallerReleaser(caller => vmBrowser ? vmBrowser.release(caller) : browser.releaseCaller(caller));
  setBrowserSessionLookup({
    titleOf: (id) => sessions.cachedTitle(id),
    sessionIds: () => sessions.cachedIds(),
    liveSessionIds: () => manager.liveSessionIds(),
  });
  const loginStates = createLoginStates({
    profileDir: (id) => browser.profileDir(id),
    session: (id) => browser.session(id),
    cacheFile: path.join(dataHome(), 'browser', 'login-cache.json'),
  });
  const loginStore = createLoginStore(vault);
  const keepLogin = new KeepLoginService({
    store: loginStore,
    listProfiles: () => browser.status().profiles.map(p => p.id),
    profileBlocked: browserBlocked,
    isVaultLocked: () => !vault.isEnabled() || vault.isLocked(),
    awaitMigration: true,
    isSnapshotRestoring: () => vault.isRestorePaused(),
    getSession: (profile) => browser.session(profile),
    suggestRule: async (ctx) => {
      const aux = store.getAuxiliaryConfig();
      const route = aux.title.route ?? aux.translate.route;
      if (!route) return null;
      const systemPrompt = [
        '你是浏览器登录态判定规则优化助手。只输出一个严格 JSON 对象：{"summary":"简短中文说明","rule":{...}}。',
        'rule 仅允许字段：hosts, loggedOutHosts, loggedOutTitlePatterns, loggedOutTextPatterns, loggedInTextPatterns, uncertainTextPatterns, accountMatch, accountPattern。',
        'hosts 和 loggedOutHosts 只能从提供的 registeredHosts 中精确选取；禁止通配域名、禁止硬编码邮箱、禁止嵌套量词危险正则。',
      ].join('\n');
      const userMessage = JSON.stringify({
        siteId: ctx.siteId,
        registeredHosts: ctx.registeredHosts,
        currentRule: ctx.currentRule,
        expected: ctx.expected,
        marker: ctx.marker,
        currentStatus: ctx.currentStatus,
        currentReason: ctx.currentReason,
        evidenceSummary: ctx.evidenceSummary ?? null,
      });
      const out = await runAuxiliaryText(
        { factory: titleTextFactory, quota: delegateQuota },
        { route, systemPrompt, userMessage, timeoutMs: 20_000 },
      );
      const raw = out.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      const parsed = JSON.parse(raw) as { summary?: unknown; rule?: unknown };
      if (!parsed || typeof parsed !== 'object' || !parsed.rule || typeof parsed.rule !== 'object') return null;
      return {
        summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
        rule: parsed.rule as import('@cosyee/shared').KeepLoginRuleSpec,
      };
    },
    onLoggedOut: (item) => broadcastGlobal({ t: 'browser.login', item }),
    onChanged: () => broadcastGlobal({ t: 'browser.login.changed' }),
  });
  // 本机模式下清除或选了节点后，马上重排这个身份的自动保活
  if (!vmMode) topology?.browserEgress.onChange(() => keepLogin.onStoreChanged());
  let legacyMigrated = false;
  const migrateLegacyKeepLogin = async () => {
    if (legacyMigrated || !vault.isEnabled() || vault.isLocked()) return;
    legacyMigrated = true;
    try {
      const legacyFile = path.join(dataHome(), 'browser', 'keep-login.json');
      await keepLogin.migrateFromLegacy(legacyFile, mail.listAccounts());
    } catch (e) {
      legacyMigrated = false;
      console.warn('[keep-login] 迁移旧登录态记录失败:', e);
    }
  };
  vault.onEnabled(() => {
    keepLogin.onVaultUnlocked();
    void migrateLegacyKeepLogin();
  });
  let pendingVaultSync = false;
  vault.onChange((kind, ids) => {
    if (kind === 'item' && ids.some(id => id === '__restore__' || id === '__restore_abort__')) capabilities.decisions.cancel();
    if (kind !== 'item' || pendingVaultSync) return;
    pendingVaultSync = true;
    queueMicrotask(() => {
      pendingVaultSync = false;
      keepLogin.onStoreChanged();
    });
  });
  const componentHome = () => (opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome());
  const ffmpegEngine = new FfmpegEngine({ rootDir: () => path.join(componentHome(), 'ffmpeg') });
  const ytdlpEngine = new YtdlpEngine({ rootDir: () => path.join(componentHome(), 'yt-dlp') });
  const android = new AndroidService({ home: componentHome(), bindHost, peers: collabPeers });

  // 仅退役目标后端的已有进程，忙任务完成后再退出。
  const retireBackend = (id: DelegateBackendId) => {
    if (id === 'pi') return; // 每次任务独立启动
    if (id === 'claude') return claudeBackend.retireAll();
    if (id === 'codex') {
      for (const pool of codexPools) pool.retireAll();
      return;
    }
    ({ agy: acpPool, codebuddy: codebuddyPool, dsh: dshPool, kirocli: kirocliPool })[id].retireAll();
    acpTranslate.retire(id);
    acpMail.retire(id);
    acpTitle.retire(id);
  };
  const unsubscribeBackendProxy = onProxyRuntimeChange((next, prev) => {
    for (const id of new Set([...next.directBackends, ...prev.directBackends])) {
      if (next.directBackends.includes(id) !== prev.directBackends.includes(id)) retireBackend(id);
    }
  });

  const ctx7Login = createCtx7PartLogin({
    toolkit: toolkitPackManager,
    root: toolkitRoot,
    openUrl: (url) => vmBrowser ? vmBrowser.request('POST', '/api/browser/tab', { action: 'new', url }, false)
      .then(result => (result as { targetId: string }).targetId) : browser.session().newTab(url),
  });

  // 本机组件版本与自动更新。服务端自己：源码运行（没有打包注入的版本）或桌面版（带访问令牌）只显示不更新
  const components = new ComponentUpdater({
    home: () => (opts.stateFile ? path.dirname(opts.stateFile) : cosyeeHome()),
    onProbed: (id, info) => {
      if (!accountsOpen() || !isDelegateBackendId(id)) return;
      // 只消费仍在组件缓存中的本次结果。更新会失效旧探测，不从过期快照补读。
      const cached = components.peekInfo(id);
      if (!cached || cached.installed !== info.installed || cached.version !== info.version) return;
      // Claude 适配器以读到版本号判安装，读版本失败不能推翻明确的路径证据。
      const installed = info.installed || (id === 'claude' && (vmMode || environment.claude.installed));
      cliWatch.accept(id);
      applyCli(id, installed, info.installed ? info.version : null);
    },
    onUpdated: (id) => {
      if (isDelegateBackendId(id)) {
        if (!accountsOpen()) return;
        if (id !== 'claude') retireBackend(id);
        if (id === 'codex') {
          codexBackend.clearIncompatible();
          textCodexBackend.clearIncompatible();
        }
        syncCli?.(id, true);
      }
      if (id === 'gh') {
        mainPlugins.invalidate();
        // 2FA skill 里写着 gh 的实际路径：装好后立即刷新（之后每次启动会话进程也会刷新）
        try {
          const pluginDir = path.join(dataHome(), 'claude-plugin');
          ensureTwoFaPlugin({ pluginDir, evolveFooter: evolveFooterFor('cosyee:2fa') });
        } catch (e) {
          console.error('刷新 2FA 插件失败', e);
        }
        return;
      }
      if (id === 'codex') {
        notifyCodexChanged();
        return;
      }
      if (id === 'codebuddy') {
        notifyCodeBuddyChanged();
        return;
      }
      if (id === 'dsh') {
        notifyDshChanged();
        return;
      }
      if (id === 'pi') {
        piBackend.invalidate();
        notifyPiChanged();
        return;
      }
      if (id === 'kirocli') {
        notifyKirocliChanged();
        return;
      }
    },
    adapters: [
      createClaudeAdapter({ claudePath: opts.claudePath, running: () => manager.runningCount() }),
      createKiroAdapter(kiro),
      createKiroCliAdapter(kirocliCli),
      createAgyAdapter(agyCli),
      createCodexAdapter(codexCli),
      createCodeBuddyAdapter(codebuddyCli),
      createDshAdapter(dshCli),
      createPiAdapter(piCli),
      // 目录固定为 <COSYEE_HOME>/gh：2FA 同步和桌面客户端按同一约定查找
      createGhAdapter(new GhEngine()),
      createFfmpegAdapter(ffmpegEngine),
      createYtdlpAdapter(ytdlpEngine, {
        settings: () => video.settings(),
        setSettings: (patch) => video.setSettings(patch),
        clearCache: () => video.clearCache(),
        cacheBytes: () => video.cacheBytes(),
      }),
      createPackAdapter(officesPackManager),
      createPackAdapter(toolkitPackManager, { logins: { context7: ctx7Login } }),
      createBrowserAdapter(browserInstall, browser),
      createAndroidAdapter(android),
      ...(['mihomo', 'xray'] as const).map((k) =>
        createProxyKernelAdapter(proxy.kernel.installs[k], {
          busy: () => (proxy.kernel.procs[k].state().running ? 1 : 0),
          beforeReplace: () => proxy.kernel.procs[k].stop(),
          afterUpdate: () => proxy.kernel.apply(),
        }),
      ),
      createServerAdapter({
        version: opts.version ?? readVersion(),
        custom: opts.version === undefined || opts.authToken !== undefined,
        running: () => manager.runningCount(),
      }),
    ],
  });

  const speech = new Speech({
    settings: { get: () => store.getSpeechSettings(), set: (patch) => store.setSpeechSettings(patch) },
  });
  const video = new VideoService({
    cacheDir: path.join(dataHome(), 'video-cache'),
    ffmpeg: ffmpegEngine,
    ytdlp: ytdlpEngine,
    browser: {
      running: (p = 'default') => browser.session(p).status().running,
      isUserControl: (p = 'default') => browser.session(p).isUserControl(),
      cdpUrl: (p = 'default') => browser.session(p).cdpUrl(),
      cookies: (p = 'default') => browser.session(p).cookies(),
      userAgent: (p = 'default') => browser.session(p).userAgent(),
    },
    speech,
    settings: { get: () => store.getVideoSettings(), set: (patch) => store.setVideoSettings(patch) },
    onJob: (job) => manager.notifyVideoJob(job),
    loginStates: (p = 'default') => loginStates(p),
  });
  keepLogin.setSocial({
    cooldownUntil: (p) => video.gate.status()[p]?.cooldownUntil ?? null,
    markBlocked: (p, reason) => video.gate.markBlocked(p, reason),
  });
  const twoFa = new TwoFaService({
    dir: () => path.join(dataHome(), '2fa'),
    fetch: opts.twoFaFetch,
    getToken: opts.twoFaGetToken,
    onChange: () => manager.notifyTwoFa(),
    vault,
  });
  const terminals = new TerminalManager({ workspaces, dataDir: dataHome });
  const sessionActivity = new SessionActivityService({
    sessions,
    forkSrcOf: (id) => store.state.forks[id]?.src ?? null,
    delegateRecord,
    liveDelegateIndex: (id) => manager.liveDelegateIndex(id),
  });
  let observability: ObservabilityHost | undefined;
  const handler = createHandler({
    features: featureApi(store, features, {
      home: sessionHome,
      resolveMemberLabels: async () => {
        const map = new Map<string, string>();
        const [accts, profiles] = await Promise.all([
          topologySources.accounts().catch(() => []),
          topologySources.browsers.list().catch(() => []),
        ]);
        for (const a of accts) {
          map.set(`account:${a.ref.type}:${a.ref.accountId}`, a.label);
        }
        for (const p of profiles) {
          map.set(`browser:${p.profileId}`, p.label);
        }
        return map;
      },
    }),
    engineApi: dual ? {
      get registry() { return dual.local.registry; },
      updated: (info, result) => manager.syncEngineConfigured(info, result),
      ownsChat(id, machine) {
        const row = dual.local.store.get(id);
        return machine === dual.local.registry.machine && row?.account.machine === machine && row.kind === 'chat' && !row.ephemeral;
      },
      // 不触碰上面的惰性 registry：查看默认清单不能启动任何引擎。
      defaultInventory: createDefaultInventory({
        workspaces: () => workspaces.list().list,
        pluginDir: () => path.join(dataHome(), 'claude-plugin'),
        disabledTools: () => toolProfiles.current().profile.disabledTools,
        skillOverrides: () => store.state.skillOverrides,
        recall: !!toolResults,
        // 只读保存的设置。activeId() 会回退到其他可用账号，不能用在这里。
        claudeAccount: () => accountsOpen() && accounts ? configuredClaudeAccount(store.state.accounts.active, {
          dirFor: id => accounts!.dirFor(id), disabled: id => store.isAccountDisabled('claude', id),
        }) : undefined,
      }),
    } : undefined,
    get observability() { return observability; },
    scheduler: scheduleService,
    sessionActivity,
    browserCards: manager.browserCards,
    toolResults,
    delegatePromptOf: (id, toolUseId) => delegateRecord.readPrompt(id, toolUseId),
    delegateVersions: async () => {
      const out: Partial<Record<DelegateBackendId, string | null>> = {};
      for (const id of DELEGATE_BACKEND_IDS) out[id] = environment[id].version;
      return out;
    },
    delegateModels: (cwd, refresh, backend, account) =>
      delegateBackends[backend].models({ cwd, refresh, ...(account ? { accountId: account } : {}) }),
    onDelegateDefaultChanged: (group: DelegateAccountGroup) => {
      notifySubagentAccounts();
      switch (group) {
        case 'claude':
        case 'api':
        case 'kiro':
          manager.notifyAccount(false);
          break;
        case 'kirocli':
          manager.notifyAccount(false);
          manager.notifyKirocli();
          break;
        case 'agy':
          manager.notifyAgy();
          break;
        case 'codex':
          manager.notifyCodex();
          break;
        case 'codebuddy':
          manager.notifyCodeBuddy();
          break;
        case 'dsh':
          manager.notifyDsh();
          break;
        case 'pi':
          manager.notifyPi();
          break;
      }
    },
    port: () => actualPort,
    version: opts.version ?? readVersion(),
    webDist,
    workspaces,
    sessions,
    manager,
    account,
    accounts,
    accountSnapshots,
    agyAccounts,
    codexAccounts,
    codebuddyAccounts,
    checkin,
    mail,
    mailRouting,
    address,
    dshAccounts,
    piAccounts,
    components,
    browser,
    vmBrowser,
    keepLogin,
    kiro,
    codebuddyGateway: () => codebuddyGateway,
    codebuddyKeys,
    usage,
    cliModels,
    store,
    previews,
    pins,
    trash,
    pricing,
    ledger: books.reader,
    usageV2: usageApi,
    toolStats,
    compactStats,
    spawner: opts.spawner,
    assocProbe: opts.assocProbe,
    authToken: opts.authToken,
    agentToken,
    host: bindHost,
    onShutdown: opts.onShutdown,
    speech,
    video,
    translate,
    packs: new Map([
      ['offices', officesPackManager],
      ['toolkit', toolkitPackManager],
    ]),
    siteGate: video.gate,
    evolve,
    network,
    proxy,
    topology,
    tailnetNodes,
    rdpStats,
    collabPeers,
    android,
    collabMailbox,
    transfer,
    tailnetApi: new TailnetApi(),
    twoFa,
    vault,
    vaultSnapshots,
    tabs,
    tabsExt: { src: findExtDist(), dir: path.join(dataHome(), 'chrome-extension') },
    vaultAi,
    httpsUrl: opts.httpsUrl,
    tailnetDns: opts.tailnetDns,
  });

  const server = http.createServer((req, res) => {
    if (closingAccounts) {
      res.writeHead(503, { Connection: 'close' });
      res.end();
      return;
    }
    // 编译重启请求可能持续 10+ 分钟，单独关闭该路由的请求/响应超时
    const route = req.url?.split('?')[0];
    if (req.method === 'POST' && (route === '/api/toolkit/agent/rebuild' || route === '/api/transfer/send')) {
      req.setTimeout(0);
      res.setTimeout(0);
    }
    void handler(req, res);
  });
  // Node 默认 requestTimeout 300 秒（从收到请求到请求体收完），大文件经 /api/transfer/send 上传会被掐断。
  // 只能整服务关掉；请求头仍受 headersTimeout（默认 60 秒）保护，空闲连接仍由 keepAliveTimeout 回收。
  server.requestTimeout = 0;
  // Tailscale 模式：不是本机、也不是从 tailnet 打到本机 Tailscale 地址的连接，在 TCP 层直接断开
  server.on('connection', (socket) => {
    if (!connectionAllowed(socket.localAddress, socket.remoteAddress, bindHost)) socket.destroy();
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: { threshold: 1024, concurrencyLimit: 10, zlibDeflateOptions: { level: 3, memLevel: 7 } },
  });
  function push(ws: WebSocket, raw: string) {
    const sent = beginSpan('push.queue');
    if (sent) ws.send(raw, error => sent(error ? 'error' : 'ok'));
    else ws.send(raw);
  }
  const agentSockets = new WeakSet<WebSocket>();
  broadcastGlobal = (msg) => {
    const raw = JSON.stringify(msg);
    for (const ws of wss.clients) {
      if (msg.t === 'engine.topology' && agentSockets.has(ws)) continue;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          push(ws, raw);
        } catch { /* 连接已断 */ }
      }
    }
  };
  // 内置浏览器画面：转发 agent-browser 的推流（帧是服务端发出的，前端只发输入，消息很小）
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  // 通话边生成边朗读：前端发增量文本，服务端推 24kHz s16le PCM 块
  const speechWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  // 流式语音识别：前端推 16kHz s16le PCM，服务端回传 partial / definite / final
  const sttWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  // 安卓投屏隧道：裸 TCP 字节流（adb / scrcpy 视频），不压缩
  const mirrorOwners = new MirrorOwners();
  const androidWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    const reject = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    try {
      if (!vmBrowser && browser.handleRelayUpgrade(req, socket, head)) return;
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${actualPort}`);
      if (opts.authToken && !requestAuthorized(req.headers, actualPort, opts.authToken)) return reject(403, 'Forbidden');
      if (
        url.pathname !== '/ws' &&
        url.pathname !== '/api/browser/stream' &&
        url.pathname !== '/api/terminal/ws' &&
        url.pathname !== '/api/tts/stream' &&
        url.pathname !== '/api/stt/stream' &&
        url.pathname !== '/api/android/share/tunnel'
      ) {
        return reject(404, 'Not Found');
      }
      if (!hostAllowed(req.headers.host, actualPort, bindHost)) return reject(403, 'Forbidden');
      const origin = req.headers.origin;
      if (!originAllowed(typeof origin === 'string' ? origin : undefined, actualPort, bindHost)) return reject(403, 'Forbidden');
      if (url.pathname === '/api/android/share/tunnel') {
        // 投屏隧道：共享开关打开或临时授权有效，且是 Tailscale 模式（对端经 tailnet 来）或本机回环
        const loop = isLoopbackAddr(req.socket.remoteAddress);
        if (!android.shareAllowed() || (bindHost !== TAILSCALE_MODE && !loop)) return reject(403, 'Forbidden');
        const port = Number(url.searchParams.get('port'));
        const serial = url.searchParams.get('serial') ?? '';
        const id = url.searchParams.get('session') ?? '';
        const control = url.searchParams.get('control') === '1';
        // 旧版观看端不带 serial / session：照旧直通，不参与「同一模拟器只保留一个投屏」
        const legacy = !serial && !id && !control;
        if (!legacy && (!ANDROID_SERIAL_RE.test(serial) || !/^[a-f0-9-]{36}$/.test(id))) return reject(400, 'Bad Request');
        if (!control && !tunnelPortAllowed(port)) return reject(400, 'Bad Request');
        android.renewShareGrant();
        androidWss.handleUpgrade(req, socket, head, (ws) => {
          alive.set(ws, true);
          ws.on('pong', () => alive.set(ws, true));
          if (legacy) attachTunnel(ws, port);
          else if (control) mirrorOwners.claim(serial, id, ws);
          else if (mirrorOwners.join(serial, id, ws)) attachTunnel(ws, port);
          else ws.terminate();
        });
        return;
      }
      if (url.pathname === '/api/browser/stream') {
        const view = url.searchParams.get('view') === 'state' ? 'state' : 'full';
        const sessionId = url.searchParams.get('session');
        browserWss.handleUpgrade(req, socket, head, (ws) => {
          alive.set(ws, true);
          ws.on('pong', () => alive.set(ws, true));
          if (vmBrowser) void vmBrowser.attach(ws, url.searchParams.get('profile') || 'default', view);
          else void browser.attach(ws, url.searchParams.get('profile'), view, sessionId);
        });
        return;
      }
      if (url.pathname === '/api/terminal/ws') {
        terminalWss.handleUpgrade(req, socket, head, (ws) => {
          alive.set(ws, true);
          ws.on('pong', () => alive.set(ws, true));
          const create = url.searchParams.get('create') === '1';
          void terminals.attach(ws, url.searchParams.get('root'), url.searchParams.get('id'), create);
        });
        return;
      }
      if (url.pathname === '/api/tts/stream') {
        speechWss.handleUpgrade(req, socket, head, (ws) => {
          alive.set(ws, true);
          ws.on('pong', () => alive.set(ws, true));
          speech.attachStream(ws);
        });
        return;
      }
      if (url.pathname === '/api/stt/stream') {
        sttWss.handleUpgrade(req, socket, head, (ws) => {
          alive.set(ws, true);
          ws.on('pong', () => alive.set(ws, true));
          speech.attachSttStream(ws);
        });
        return;
      }
      const trustedUserInput = fromLocal(req) && !!origin && !req.headers['x-cosyee-agent-token'];
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (req.headers['x-cosyee-agent-token'] !== undefined) agentSockets.add(ws);
        onConnection(ws, trustedUserInput);
      });
    } catch {
      reject(400, 'Bad Request');
    }
  });

  const alive = new WeakMap<WebSocket, boolean>();
  function onConnection(ws: WebSocket, trustedUserInput: boolean): void {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    const client = {
      trustedUserInput,
      send(msg: ServerMsg): void {
        if (ws.readyState === WebSocket.OPEN) push(ws, JSON.stringify(msg));
      },
      sendRaw(raw: string): void {
        if (ws.readyState === WebSocket.OPEN) push(ws, raw);
      },
      bufferedAmount(): number {
        return ws.bufferedAmount;
      },
      close(code?: number, reason?: string): void {
        if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
      },
    };
    const initial: ServerMsg = { t: 'proxy.state', readiness: getProxyReadiness() };
    try {
      const revision = accountSnapshots.revision();
      if (Number.isSafeInteger(revision) && revision >= 0) initial.accountRevision = revision;
    } catch { /* 账号快照暂不可用时仍发送原有首帧。 */ }
    client.send(initial);
    manager.addClient(client);
    ws.on('message', (data) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(data.toString('utf8')) as ClientMsg;
      } catch {
        return client.send({ t: 'error', message: '消息不是合法 JSON' });
      }
      manager.handle(client, msg);
    });
    const cleanup = () => manager.removeClient(client);
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  // 心跳：每 30s 发 ping；上一轮没回 pong 的连接直接终止
  const perfCfg = parsePerfLogConfig();
  const perfMonitor = perfCfg.enabled
    ? startEventLoopMonitor({ resolution: 10, reportIntervalMs: perfCfg.reportIntervalMs, slowMs: perfCfg.slowMs })
    : null;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const heartbeat = setInterval(() => {
    for (const set of [wss.clients, terminalWss.clients, speechWss.clients, sttWss.clients, browserWss.clients, androidWss.clients]) {
      for (const ws of set) {
        if (alive.get(ws) === false) {
          ws.terminate();
          continue;
        }
        alive.set(ws, false);
        try {
          ws.ping();
        } catch { /* 已断开 */ }
      }
    }
  }, heartbeatMs);
  heartbeat.unref();
  scheduler.observe({ id: 'ws.heartbeat', title: 'WebSocket 心跳', group: 'infra',
    intervalMs: heartbeatMs, note: '未收编：协议心跳，强实时' });

  onStartupFailure(stop);
  if (features.observability.active) {
    try { observability = await openObservability(path.join(dataHome(), 'observability', 'observability.db')); }
    catch { features.observability.active = false; console.warn('[observability] 本地观测初始化失败'); }
  }
  if (dual) {
    let bound: Promise<void> | undefined;
    dual.whenReady(({ registry }) => {
      automationFrames = createGlobalNotifier({ registry, broadcast: broadcastGlobal,
        accept: change => change.kind === 'session' && change.info.kind === 'automation' });
      bound = bindLocalDelegates(registry, delegateBackends, {
        claude: { ...claudeModels, useAccount: (id) => useAccount({ family: 'claude', id }) },
        readId: (taskId, caller) => delegateRecord.ports(caller).ids.readId(taskId),
      }).then(off => {
        if (stopping) off();
        else stopDelegateWatch = off;
      }, () => console.warn('[engine-v2] 委派引擎接入失败'));
    });
    try {
      dual.open();
      await bound;
    } catch (error) {
      const reason = error instanceof Error ? error.message : '引擎打不开';
      console.warn(`[engine-v2] ${reason}；发消息时会再试`);
      holdLocalDelegates(delegateBackends, reason);
    }
  }
  if (!accountsOpen()) throw new Error('账号库不可用');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(wantPort, listenAddress(bindHost), () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (!accountsOpen()) throw new Error('账号库不可用');
  actualPort = (server.address() as AddressInfo).port;
  listening = true;
  try {
    const homeDir = cosyeeHome();
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, 'agent-api.json'),
      JSON.stringify({ url: `http://${agentApiHost}:${actualPort}`, token: agentToken, pid: process.pid }, null, 2) + '\n',
      'utf8',
    );
  } catch (e) {
    console.warn('写入 agent-api.json 失败', e);
  }
  collabPeers.start();
  collabMailbox.start();
  const ready = waitProxyReady({ timeoutMs: Infinity });
  // 本机密钥可解开内核订阅，只有远端探测与同步等待网关。
  void vault.start(ready);
  function startAutoWork(): void {
    if (stopping || !accountsOpen()) return;
    evolve.startUpstreamCheck();
    const recover = () => {
      if (stopping || !accountsOpen()) return;
      manager.startRecovery();
      manager.recoverInterruptedDelegates();
    };
    // 引擎打不开时先不恢复旧会话，等它可用后补上。
    if (dual) dual.whenReady(() => queueMicrotask(recover));
    else recover();
    pricing.start?.();
    components.start();
    vaultSnapshots.start();
    if (!vmMode) keepLogin.start();
    void migrateLegacyKeepLogin();
    for (const profile of browser.allTabs()) keepLogin.observeTabs(profile.id, profile.tabs);
    if (opts.prefetchSpeech) {
      speech.prepare('tts');
      speech.prepare('stt');
    }
    twoFa.start();
    checkin?.start();
    translate.start();
    mail.start();
    scheduleService.start();
    accountSnapshots.start();
    scheduler.start();
    void collabExecutor.scanOnStartup().catch(() => {});
    void rebuild.deliverStartupNoticeIfNotResuming();
  }
  void ready.then(startAutoWork);

  function stop(): Promise<void> {
    stopping ??= (async () => {
      detachAccounts();
      for (const provider of usages.values()) provider.reset();
      for (const provider of modelLists.values()) provider.stop();
      const probesClosed = modelProbes.stop();
      setClaudeRateLimitListener(null);
      setCodeBuddyQuotaSink(null);
      unsubQuota();
      await scheduler.shutdown({ timeoutMs: 3000 });
      scheduleService.close();
      scheduler.setPersist(new MemorySchedulerPersist()); // db 已关闭，单例不能继续指向它
      scheduler.unobserve('ws.heartbeat');
      perfMonitor?.stop();
      clearInterval(heartbeat);
      stopSkillWatcher?.();
      mainPlugins.invalidate();
      // 先优雅停主会话与委派（abortAll 置 closing 并 silent abort，保留磁盘上的 running 状态），再销毁各进程池
      const engineFailures: unknown[] = [];
      try { await manager.shutdown(5000); }
      catch (error) { engineFailures.push(error); }
      automationFrames?.dispose();
      stopDelegateWatch?.();
      try { await dual?.dispose(); }
      catch (error) { engineFailures.push(error); }
      await delegateRecord.close();
      toolResults?.close();
      try { await vmBrowser?.close(); }
      catch (error) { engineFailures.push(error); }
      capabilities.close();
      vaultSnapshots.stop();
      vault.dispose();
      twoFa.dispose();
      collabExecutor.stop();
      remoteBackend.dispose();
      android.dispose();
      collabMailbox.stop();
      collabPeers.stop();
      setRemoteAgentsProvider(null);
      network.stop();
      unsubscribeBackendProxy();
      await proxyStart;
      let proxyFailure: { error: unknown } | undefined;
      try {
        await proxy.stop();
        process.off('exit', onExitProxy);
      } catch (error) {
        // 保留 exit 钩子，退出时仍可重试清理残留进程。
        proxyFailure = { error };
        console.error('[proxy] 关闭失败，尝试同步终止内核:', error);
        onExitProxy();
      }
      rdpStats.stop();
      transfer.stop();
      checkin?.stop();
      await mail.stop();
      video.dispose();
      pins.dispose();
      accounts?.dispose();
      agyAccounts?.dispose();
      agyCli.dispose();
      codexAccounts?.dispose();
      codexCli.dispose();
      codebuddyAccounts?.dispose();
      codebuddyCli.dispose();
      kirocliCli.dispose();
      setKiroCliAuth(null);
      dshAccounts?.dispose();
      dshCli.dispose();
      piAccounts?.dispose();
      piCli.dispose();
      piBackend.dispose();
      components.stop();
      officesPackManager.dispose();
      toolkitPackManager.dispose();
      keepLogin.stop();
      await browser.close().catch(() => {});
      browser.dispose();
      try { if (owned) await owned.close(); else await topology?.close(); }
      catch (error) { engineFailures.push(error); }
      manager.browserCards?.flush();
      manager.vaultCards?.flush();
      browserWss.close();
      for (const ws of terminalWss.clients) ws.terminate();
      terminalWss.close();
      for (const ws of speechWss.clients) ws.terminate();
      speechWss.close();
      await terminals.dispose();
      process.off('exit', onExitKiro);
      await kiro?.dispose();
      process.off('exit', onExitPool);
      acpPool.dispose();
      process.off('exit', onExitCodexPool);
      const codexClosed = codexPool.close();
      process.off('exit', onExitCodeBuddyPool);
      codebuddyPool.dispose();
      process.off('exit', onExitDshPool);
      dshPool.dispose();
      process.off('exit', onExitKirocliPool);
      kirocliPool.dispose();
      translate.dispose();
      process.off('exit', onExitTranslatePools);
      acpTranslate.dispose();
      acpMail.dispose();
      acpTitle.dispose();
      let closeTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.all([probesClosed, codexClosed, textCodexPool.close()]),
          new Promise<never>((_, reject) => {
            closeTimer = setTimeout(() => reject(new Error('模型查询或 Codex 后台进程仍未退出')), 5000);
          }),
        ]);
      } catch (error) { engineFailures.push(error); }
      finally { clearTimeout(closeTimer); }
      // Keep the process journal for startup reconciliation on failed close.
      if (!engineFailures.length) removeOwnJournal();
      pricing.stop?.();
      // 用量来源都停了才关账本，停机途中的最后几笔才不会丢。
      await stopUsage?.();
      try {
        collabDb.close();
      } catch { /* 忽略关闭失败 */ }
      try {
        await evolve.close();
      } catch { /* 忽略关闭失败 */ }
      stopUploadSweeper();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await sessions.flushScanCache();
      sessions.titles.close();
      await store.idle();
      if (engineFailures.length) {
        if (proxyFailure) engineFailures.push(proxyFailure.error);
        throw new AggregateError(engineFailures, '会话服务未完成关闭，已保留进程登记');
      }
      if (proxyFailure) throw proxyFailure.error;
    })().finally(async () => {
      // 正常停机已停过账本，这里兜底中途抛错的情形；可重复调用。
      await stopUsage?.();
      if (observability) {
        observability.sink.tryRecord({ kind: 'event', name: 'runtime.stop', at: Date.now(), status: 'stopped' });
        try { await observability.close(); }
        catch { console.warn('[observability] 本地观测关闭失败'); }
      }
    }).finally(closeAccounts);
    return stopping;
  }

  observability?.sink.tryRecord({ kind: 'event', name: 'runtime.start', at: Date.now(), status: 'started' });
  return { port: actualPort, agentToken, manager, sessions, workspaces, store, pins, trash, stops, evolve, stop };
}

export interface QuotaSuggestCandidate {
  id: string;
  loggedIn: boolean;
  missing?: boolean;
  isApi?: boolean;
  usage: UsageInfo | null;
}

/** 从候选账号的额度缓存中选出除 exclude 外剩余窗口百分比最多的可用账号（剩余 = 100 - max(已用)） */
export function suggestAccountFromQuota(
  exclude: string,
  candidates: readonly QuotaSuggestCandidate[],
): { account: string; remainPct: number } | null {
  let best: { account: string; remainPct: number } | null = null;
  for (const c of candidates) {
    if (c.id === exclude || !c.loggedIn || c.missing || c.isApi) continue;
    if (!c.usage || !c.usage.limits.length) continue;
    const maxUsed = Math.max(...c.usage.limits.map((l) => l.percent));
    const remainPct = Math.max(0, Math.min(100, Math.round(100 - maxUsed)));
    if (remainPct <= 0) continue;
    if (!best || remainPct > best.remainPct) {
      best = { account: c.id, remainPct };
    }
  }
  return best;
}

export interface LocalKiroPoolDeps {
  namespaceOf?: (ref: AccountRef) => string | null | undefined;
  kiroTarget: (accountId: string) => { dir?: string | null } | null | undefined;
  resolveApi: (accountId: string, dir?: string | null) => { baseUrl: string; kiro?: Parameters<typeof isLegacyKiro>[0] } | null | undefined;
}

/** 解析本机 Kiro CLI 账号对应的端点；非本机、非 kirocli、已绑定隔离环境或非新版 Kiro 配置时拒绝。 */
export function resolveLocalKiroEndpoint(
  ref: AccountRef,
  deps: LocalKiroPoolDeps,
): { namespaceId: null; group: string; credentialId: number; baseUrl: string } {
  // 本机实例按账号分组；绑定隔离环境的账号不得改走本机端点。
  if (ref.machine !== 'local' || ref.type !== 'kirocli' || deps.namespaceOf?.(ref) != null)
    throw new Error('没有对应位置的 Kiro 实例');
  const target = deps.kiroTarget(ref.accountId);
  const api = target && deps.resolveApi(ref.accountId, target.dir);
  if (!api?.kiro || !hasKiroCredential(api.kiro)) throw new Error('Kiro 账号配置不可用');
  return { namespaceId: null, group: ref.accountId, credentialId: api.kiro.credentialId, baseUrl: api.baseUrl };
}
