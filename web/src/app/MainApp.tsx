// 主界面接线：把 api / socket / reducer 与 C3–C5 的组件连起来。组件本身不直接访问后端。
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { lazyRetry } from '../core/lazyRetry';
import { freezeShell } from './freezeShell';
import {
  ACCOUNT_KIND_ENGINE, BUILTIN_PRICES, DEFAULT_MAIN_ENGINE, hasModelMapping, MAIN_ENGINES, normalizeDisabledAgents,
  type Account, type AccountRow, type Attachment, type Bootstrap, type BrowserPickResult, type CachePoint, type CliModelList, type DelegateBackendId, type DelegateJobInfo, type DelegateRunRoute, type DeletedSession, type DrainStateView, type ModelListItem, type PendingPrompt, type PriceTable, type PromptReply, type QueueMode, type ReplySource,
  type EvolveTarget, type SessionConfig, type SessionSummary, type SessionUsage, type SkillMode, type SubagentCost, type SubagentRun, type ToolStats, type Workspace, type Turn,
} from '@cosyee/shared';
import type { CompactTarget, ContextSkill, SpeechUsageView, TranslationMap } from '@cosyee/shared';
import { DraftEnginePicker } from '../ui/composer/DraftEnginePicker';
import { DraftSetupPicker } from '../ui/composer/DraftSetupPicker';
import { hasLiveConsumer, selectedAccount, useEngineAccountLists, useEngineData } from './useEngineData';
import { accountStore, useAppAccountSnapshot } from '../core/accounts';
import { entryTitle } from '../ui/sidebar/accountParts';
import { sharedSkillSelection } from '../ui/capabilities/sharedSkillSelection';
import { api, ApiError, executionGate, watchConfiguration, isRemoteHost, setAuthRejectedHandler, type EngineId, isTransientDisconnectError, socket } from '../core/api';
import { getHistory } from '../core/historyCache';
import { SystemPromptCapsule } from '../ui/flow/systemPrompt/SystemPrompt';
import { hasActivitySummary, keepActivitySummaryFor, setActiveActivitySession, setActivitySummary, useActivitySummary } from '../core/activitySummary';
import { scheduleIdle } from '../core/idle';
import { isPageVisible, startVisibleInterval, useVisibleInterval } from '../core/visibility';
import { DrainContext, IDLE_DRAIN_STATE, normalizeDrainState } from '../core/drain';
import { DrainBanner } from '../ui/app/DrainBanner';
import { ProxyBanner } from '../ui/app/ProxyBanner';
import { proxyLockText, useProxyReadiness } from '../ui/app/useProxyReadiness';
import { upgradeToHttps } from '../core/speech/https';
import * as call from '../core/speech/call';
import { buildSttContext } from '../core/speech/sttStream';
import { CallBar } from '../ui/call/CallBar';
import { applyServerMode, resolveSessionConfig } from '../core/sessionConfig';
import { fitCodexEffort, followsModelEffort, initialEffort, usesAccountCatalog } from '../core/effort';
import { createPromptReplyTracker } from '../core/promptReply';
import { type InlinePrompt, wantPromptAutoHold } from '../ui/prompt/PromptBar';
import { addQuote, type QuoteReply } from '../core/quote';
import { uuid } from '../core/browser';
import { readLayout, saveLayout } from '../core/layoutPrefs';
import { readLastSession, saveLastSession } from '../core/lastSession';
import { forgetNewDraftId, newDraftId, setNewDraftId } from '../core/newDraftId';
import { readTerminalPrefs, saveTerminalPrefs } from '../core/terminalPrefs';
import { expandLabels } from '../core/composer';
import { delegateRouteFromHistory, recordFuller, rewindTo, subagentEffortFromHistory, subagentHistoryFromHistory, subagentModelFromHistory, withRecord } from '../core/reducer';
import { AppShell } from '../ui/layout/AppShell';
import { PinnedRail } from '../ui/sidebar/PinnedRail';
import { Sidebar } from '../ui/sidebar/Sidebar';
import { displayTitle, excludeHidden, excludePinned, samePath } from '../ui/sidebar/sidebarUtil';
import { WorkspaceMenu } from '../ui/sidebar/WorkspaceMenu';
import { SessionHeader } from '../ui/header/SessionHeader';
import { useSessionAccount } from './useSessionAccount';
import { useFeatures } from '../core/features';
import { FeatureSection } from '../ui/features/FeatureSection';
import { NetworkSection } from '../ui/network/NetworkSection';
import { COSYEE_MCP_SERVER } from '../ui/context/tools';
import { canUse } from '../engine/EngineDisplay';
import { EngineResources, EngineSessionPanel } from '../engine/EngineSessionPanel';
import { useEngineCatalog, useEngineSession } from '../engine/queries';
import { useMcpRefreshKey } from '../engine/useMcpRefreshKey';
import { settingChanges, useSessionConfigure } from '../engine/useSessionConfigure';
import { useDecisionsSync } from './useDecisionsSync';
import { useDecisions } from '../core/decisions';
import {
  draftPreselect,
  rememberedDraftAccount,
  rememberedDraftAccountForEngine,
  rememberedDraftEngine,
  useDraftModelMemory,
  withRememberedDraftAccount,
  withRememberedDraftEngine,
} from './useDraftModelMemory';
import { createRejectedSends } from './rejectedSends';
import { useSendWhenReady } from './useSendWhenReady';
import { DraftAccountPicker } from '../ui/composer/DraftAccountPicker';
import type { ClaudeAccountModels, DelegateModelsEntry } from '../ui/context/Subagents';
import { usePiModelVersions } from '../core/piModelVersions';
import { routeModelSourceKey } from '../ui/context/useRouteModelSources';
import type { Billing } from '../ui/context/UsageSection';
import { isHiddenTurn } from '../ui/flow/format';
import { scrollBehavior } from '../ui/flow/motion';
import { ConversationView } from '../ui/flow/ConversationView';
import type { DeliveryAction } from '../ui/flow/StopNotice';
import { openManage, useManageRequest } from '../ui/manage/open';
import { PLACEMENT_OPEN_EVENT } from '../ui/setup/open';
import type { SelectionSource } from '../ui/flow/SelectionToolbar';
import { useTranslations } from '../ui/flow/translate/useTranslations';
import { FlowSkeleton, useFlowSkeleton } from '../ui/flow/FlowSkeleton';
import { defaultVaultMemoClient } from '../core/vault/memoClient';
import { clearVaultUnlock } from '../core/vault/unlockToken';
import { hubWindowPayload } from '../ui/vault/hub/windowTarget';
import type { VaultCardActions } from '../ui/flow/VaultCard';
import { TABS, type HubTab, type HubTarget, type HubRequest } from '../ui/vault/hub/types';
import { VaultCardContext, BrowserCardContext, type BrowserCardActions } from '../ui/flow/browserCardContext';
import { FlowMetaContext, defaultSkillLoader, type FlowMeta } from '../ui/flow/flowContext';
import { flashToolElement, hasToolStep } from '../ui/flow/toolJump';
import { DelegateContext, type DelegateActions } from '../ui/flow/delegateContext';
import { FilesContext, type FileOpenRequest, type FilesApi, type ImageOpenRequest } from '../ui/files/FileContext';
import { isBrowserToggle } from '../ui/browser/input';
import { KeepLoginNotice } from '../ui/browser/KeepLoginNotice';
import { ProxyLeakNotice } from '../ui/app/ProxyLeakNotice';
import { BROWSER_OPEN_EVENT, openExternal, openInPanel, type BrowserLink, type BrowserOpenDetail } from '../ui/browser/links';

/** 顶栏 GitHub 图标打开的项目主页（桌面端标题栏 client/src-tauri/src/titlebar.js 里有同一地址） */
const GITHUB_URL = 'https://github.com/cosyeezz/cosyee';
/** Skill 优化阶段会话的工作目录：<数据目录>/evolve/skill-opt/<对象目录>/work */
const isStageDir = (dir: string) => /[\\/]evolve[\\/]skill-opt[\\/][^\\/]+[\\/]work[\\/]?$/i.test(dir);
import { ProfileMenu } from '../ui/browser/ProfileMenu';
import { type BrowserFocus, ALIVE_MS, browserWindowBridge, openChannel, parseMessage, popoutUrl } from '../ui/browser/popout';
import { Icon } from '../ui/icons/Icon';
import type { PickerMode } from '../ui/files/PickerDialog';
import {
  hasCosyeeTitlebar,
  installTitlebarTwoFaCompat,
  syncInjectedTitlebarState,
} from '../core/twofa/titlebarCompat';
import { hasPendingAutoCheckin, type CheckinOverview } from '../core/checkin/types';
import { useToolboxLayout, type ToolboxToolId } from '../core/toolbox/prefs';
import { useClientToolbox } from '../core/toolbox/clientToolbox';
import '../ui/servers/ServerMenu.css';
import { OpenUsage, ServiceDialog, useServiceTools } from '../ui/toolbox/ServiceTools';
import { ToolboxMenu } from '../ui/toolbox/ToolboxMenu';
import type { TaskSessionOption } from '../ui/tasks/types';

const ServerMenu = lazyRetry(() => import('../ui/servers/ServerMenu'), 'servers-menu');
const ContextPanel = lazyRetry(() => import('../ui/context/ContextPanel').then((m) => ({ default: m.ContextPanel })), 'context-panel');
const CapabilityCenter = lazyRetry(() => import('../ui/capabilities/CapabilityCenter').then(m => ({ default:m.CapabilityCenter })), 'capability-center');
const ChartRail = lazyRetry(() => import('../ui/context/ChartRail').then((m) => ({ default: m.ChartRail })), 'chart-rail');
const SessionDock = lazyRetry(() => import('../ui/flow/SessionDock').then((m) => ({ default: m.SessionDock })), 'session-dock');
const VideoJobs = lazyRetry(() => import('../ui/video/VideoJobs').then((m) => ({ default: m.VideoJobs })), 'video-jobs');
const SubagentOverlay = lazyRetry(() => import('../ui/flow/SubagentOverlay').then((m) => ({ default: m.SubagentOverlay })), 'subagent-overlay');
const FilePreview = lazyRetry(() => import('../ui/files/FilePreview').then((m) => ({ default: m.FilePreview })), 'file-preview');
const ImageViewer = lazyRetry(() => import('../ui/files/ImageViewer').then((m) => ({ default: m.ImageViewer })), 'image-viewer');
const BrowserPanel = lazyRetry(() => import('../ui/browser/BrowserPanel').then((m) => ({ default: m.BrowserPanel })), 'browser-panel');
const TerminalPanel = lazyRetry(() => import('../ui/terminal/TerminalPanel').then((m) => ({ default: m.TerminalPanel })), 'terminal-panel');
const PickerDialog = lazyRetry(() => import('../ui/files/PickerDialog').then((m) => ({ default: m.PickerDialog })), 'picker-dialog');
const EvolvePanel = lazyRetry(() => import('../ui/evolve/EvolvePanel').then((m) => ({ default: m.EvolvePanel })), 'evolve-panel');
const ManagePanel = lazyRetry(() => import('../ui/manage/ManagePanel'), 'manage-panel');
const PromptPanel = lazyRetry(() => import('../ui/prompt/PromptPanel').then((m) => ({ default: m.PromptPanel })), 'prompt-panel');
const PromptBar = lazyRetry(() => import('../ui/prompt/PromptBar').then((m) => ({ default: m.PromptBar })), 'prompt-bar');
const CheckinPanel = lazyRetry(() => import('../ui/checkin/CheckinPanel'), 'checkin-panel');
const TailnetPanel = lazyRetry(() => import('../ui/tailnet/TailnetPanel'), 'tailnet-panel');
const CollabPanel = lazyRetry(() => import('../ui/collab/CollabPanel'), 'collab-panel');
const SpeechUsagePanel = lazyRetry(() => import('../ui/speech/SpeechUsagePanel'), 'speech-usage-panel');
const FilesPanel = lazyRetry(() => import('../ui/transfer/FilesPanel'), 'files-panel');
const AndroidPanel = lazyRetry(() => import('../ui/android/AndroidPanel'), 'android-panel');
const AddressPanel = lazyRetry(() => import('../ui/address/AddressPanel'), 'address-panel');
const VaultHub = lazyRetry(() => import('../ui/vault/hub/VaultHub').then(m => ({ default: m.VaultHub })), 'vault-hub');
const TasksPanel = lazyRetry(() => import('../ui/tasks/TasksPanel'), 'tasks-panel');
const ChromeExtPanel = lazyRetry(() => import('../ui/chromeext/ChromeExtPanel'), 'chromeext-panel');
const DesignSystemPanel = lazyRetry(() => import('../ui/designSystem/DesignSystemPanel'), 'design-system-panel');
import type { EntityTarget } from '../ui/preview/EntityPreview';
const EntityPreview = lazyRetry(() => import('../ui/preview/EntityPreview').then((m) => ({ default: m.EntityPreview })), 'entity-preview');
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { snapshotUsageForMeter } from '../ui/usage/UsageMeter';
import { DraftWrites } from '../ui/composer/draftWrites';
import { rewriteEvolve, withLocalCommands } from '../ui/composer/slash';
import { carrySketchEdits } from '../ui/sketch/sketchEdits';
import { TransferNotice } from '../ui/transfer/TransferNotice';
import { MailNotice } from '../ui/mail/MailNotice';
import { usePanelWindowChannel } from '../ui/popout/usePanelWindowChannel';
import { VaultHost } from '../ui/vault/VaultHost';
import { ACCOUNT_AUTH_EVENT, listenAccountAuthChannel, startAccountAuth } from '../ui/sidebar/authProfile';
import { useEvolveFeed } from '../ui/evolve/useEvolveFeed';
import { BootSkeleton, ContextSkeleton } from './BootSkeleton';
import { draftDir, runStartInNewSession } from './startInNewSession';
import { useSessionStream } from './useSessionStream';
import { pathKey, useSessionSummaries } from './useSessionSummaries';
import { useSubagents } from './useSubagents';
import { useToolDraft } from './useToolDraft';
import { motionOK } from '../ui/motion/reduced';
import { HubShell } from '../ui/hub/HubShell';
import { ModeSwitch } from '../ui/hub/ModeSwitch';
import { runModeTransition } from '../ui/hub/modeTransition';
import { MODE_EVENT, MODE_STATE_EVENT, readMode, saveMode, type AppMode, type ModeEventDetail } from '../core/hubMode';
import { installHubModeTitlebarCompat } from '../core/hubModeTitlebarCompat';
import { useCssHeight } from '../ui/layout/useCssHeight';
import { NARROW_QUERY, useMediaQuery } from '../ui/layout/useMediaQuery';
import './MainApp.css';

function startSocket() {
  return socket.acquire();
}

const FALLBACK_CONFIG: SessionConfig = { model: 'sonnet', effort: 'medium' };
/** 非 Claude 新会话草稿的初始配置 */
const engineDraftConfig = (engine: EngineId): SessionConfig => ({
  engine, model: '', effort: initialEffort(engine),
});
const NO_ACCOUNT_CONFIGS: Record<string, SessionConfig> = {};
const NO_PROMPTS: PendingPrompt[] = [];
const NO_JOBS: DelegateJobInfo[] = [];
const NO_TURNS: Turn[] = [];

type NoticeTone = 'neutral' | 'ok' | 'warn' | 'danger';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * 新会话草稿：先分配好会话 id，右侧面板据此拉起探测进程（可在发第一条消息前调整 skill / MCP），第一条消息复用它。
 * 同一工作空间还没发出的新会话沿用同一个 id（见 newDraftId），切走再新建 / 刷新后输入框草稿还在。
 */
const draftSel = (cwd: string) => ({ id: newDraftId(cwd, uuid), cwd, fresh: true });

const SESSION_CACHE_MAX = 12;

function upsertLru<V>(map: Map<string, { value: V; sig: string }>, key: string, value: V, sig: string): boolean {
  const prev = map.get(key);
  if (prev && prev.sig === sig) {
    map.delete(key);
    map.set(key, prev);
    return false;
  }
  map.delete(key);
  map.set(key, { value, sig });
  while (map.size > SESSION_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return true;
}

/** 流式期间把传给右栏的 turns 节流到约 1s 一次；非运行或切会话立即返回最新 turns，轮结束时立刻算准 */
function useThrottledTurns(turns: Turn[] | undefined, running: boolean, sessionId: string | null): Turn[] | undefined {
  const [throttled, setThrottled] = useState<Turn[] | undefined>(turns);
  const stateRef = useRef<{ sessionId: string | null; lastAt: number; latest: Turn[] | undefined; timer: number | null }>({
    sessionId,
    lastAt: 0,
    latest: turns,
    timer: null,
  });
  stateRef.current.latest = turns;

  const immediate = !running || stateRef.current.sessionId !== sessionId;
  useEffect(() => {
    const st = stateRef.current;
    if (!running || st.sessionId !== sessionId) {
      st.sessionId = sessionId;
      st.lastAt = Date.now();
      if (st.timer !== null) {
        window.clearTimeout(st.timer);
        st.timer = null;
      }
      setThrottled(turns);
      return;
    }
    const now = Date.now();
    const elapsed = now - st.lastAt;
    if (elapsed >= 1000) {
      st.lastAt = now;
      if (st.timer !== null) {
        window.clearTimeout(st.timer);
        st.timer = null;
      }
      setThrottled(turns);
      return;
    }
    if (st.timer === null) {
      st.timer = window.setTimeout(() => {
        st.timer = null;
        st.lastAt = Date.now();
        setThrottled(st.latest);
      }, 1000 - elapsed);
    }
  }, [turns, running, sessionId]);

  useEffect(() => () => {
    if (stateRef.current.timer !== null) {
      window.clearTimeout(stateRef.current.timer);
      stateRef.current.timer = null;
    }
  }, []);

  return immediate ? turns : throttled;
}

/**
 * 子代理花费与完整 token 用量快照：按会话 LRU 缓存（最多 12 条）。
 * 依赖中不包含派生自结果的“是否有缓存”标志，避免首次结果写回缓存后自触发重拉；
 * 仅在 effect 内部读取 ref 决定延迟时长。
 */
export function useSessionCostsAndUsage(args: {
  boot: boolean;
  selKey: string | null;
  cwd: string | null;
  running: boolean;
  viewLoading: boolean;
}) {
  const { boot, selKey, cwd, running, viewLoading } = args;
  const subCostsCacheRef = useRef<Map<string, { value: SubagentCost[]; sig: string }>>(new Map());
  const sessionUsageCacheRef = useRef<Map<string, { value: SessionUsage | null; sig: string }>>(new Map());
  const [, setSubCostTick] = useState(0);
  const subCostSeq = useRef(0);
  const waitHistory = !(selKey && (subCostsCacheRef.current.has(selKey) || sessionUsageCacheRef.current.has(selKey))) && viewLoading;

  useEffect(() => {
    if (!boot || !selKey || !cwd || running || waitHistory) return;
    const seq = ++subCostSeq.current;
    const hasCache = subCostsCacheRef.current.has(selKey) || sessionUsageCacheRef.current.has(selKey);
    const delayMs = hasCache ? 50 : 200;
    const timeoutMs = hasCache ? 600 : 1500;
    return scheduleIdle(() => {
      api.subagentCosts(selKey, cwd)
        .then((r) => {
          if (seq !== subCostSeq.current) return;
          if (upsertLru(subCostsCacheRef.current, selKey, r.items, JSON.stringify(r.items))) {
            setSubCostTick((n) => n + 1);
          }
        })
        .catch(() => {
          if (seq !== subCostSeq.current || subCostsCacheRef.current.has(selKey)) return;
          if (upsertLru(subCostsCacheRef.current, selKey, [], '[]')) setSubCostTick((n) => n + 1);
        });
      api.sessionUsage(selKey, cwd)
        .then((data) => {
          if (seq !== subCostSeq.current) return;
          if (upsertLru(sessionUsageCacheRef.current, selKey, data, JSON.stringify(data))) {
            setSubCostTick((n) => n + 1);
          }
        })
        .catch(() => {
          if (seq !== subCostSeq.current || sessionUsageCacheRef.current.has(selKey)) return;
          if (upsertLru(sessionUsageCacheRef.current, selKey, null, 'null')) setSubCostTick((n) => n + 1);
        });
    }, { delayMs, timeoutMs });
  }, [boot, selKey, cwd, running, waitHistory]);

  return {
    subCosts: selKey ? subCostsCacheRef.current.get(selKey)?.value ?? null : null,
    sessionUsage: selKey ? sessionUsageCacheRef.current.get(selKey)?.value ?? null : null,
  };
}

/**
 * 会话活动汇总同步：只在首载 / 切会话、轮结束（running true → false）、委派状态变化、重连时拉取；
 * 轮开始不拉；依赖中不放 hasCache 避免首次写回缓存时重复触发 effect。
 */
export function useSessionActivitySync(args: {
  boot: boolean;
  selKey: string | null;
  cwd: string | null;
  running: boolean;
  viewLoading: boolean;
  delegatesKey: string;
  reconnectEpoch: number;
}) {
  const { boot, selKey, cwd, running, viewLoading, delegatesKey, reconnectEpoch } = args;
  const activitySeq = useRef(0);
  const waitHistory = !(selKey && hasActivitySummary(selKey)) && viewLoading;
  const prevActivityRef = useRef<{
    selKey: string | null;
    cwd: string | null;
    running: boolean;
    delegatesKey: string;
    reconnectEpoch: number;
    fetched: boolean;
  }>({ selKey: null, cwd: null, running: false, delegatesKey: '', reconnectEpoch: 0, fetched: false });

  useEffect(() => {
    if (!selKey || !cwd) {
      setActiveActivitySession(null);
      prevActivityRef.current = { selKey: null, cwd: null, running, delegatesKey, reconnectEpoch, fetched: false };
      return;
    }
    keepActivitySummaryFor(selKey);
    if (!boot || waitHistory) {
      if (prevActivityRef.current.selKey !== selKey || prevActivityRef.current.cwd !== cwd) {
        prevActivityRef.current = { selKey, cwd, running, delegatesKey, reconnectEpoch, fetched: false };
      }
      return;
    }

    const prev = prevActivityRef.current;
    const sessionChanged = prev.selKey !== selKey || prev.cwd !== cwd;
    const turnEnded = !sessionChanged && prev.running && !running;
    const turnStarted = !sessionChanged && !prev.running && running;
    const delegatesChanged = !sessionChanged && prev.delegatesKey !== delegatesKey;
    const reconnected = !sessionChanged && prev.reconnectEpoch !== reconnectEpoch;
    const needInitialFetch = !prev.fetched;

    // 轮开始不拉；非四种触发时机不拉
    if (turnStarted && !delegatesChanged && !reconnected && !needInitialFetch) {
      prevActivityRef.current = { ...prev, running };
      return;
    }
    if (!sessionChanged && !needInitialFetch && !turnEnded && !delegatesChanged && !reconnected) {
      prevActivityRef.current = { ...prev, running };
      return;
    }

    prevActivityRef.current = { selKey, cwd, running, delegatesKey, reconnectEpoch, fetched: false };
    const seq = ++activitySeq.current;
    const hasCache = hasActivitySummary(selKey);
    const delayMs = hasCache ? 50 : 150;
    const timeoutMs = hasCache ? 600 : 1200;
    return scheduleIdle(() => {
      prevActivityRef.current.fetched = true;
      api.sessionActivity(selKey, cwd)
        .then((data) => { if (seq === activitySeq.current) setActivitySummary(selKey, data); })
        .catch(() => { /* 取不到时各处退回本地统计 */ });
    }, { delayMs, timeoutMs });
  }, [boot, selKey, cwd, running, waitHistory, delegatesKey, reconnectEpoch]);
}

/** 复用主窗口连接；独立使用 useSubagents 的选择器不额外订阅。 */
export function useSubagentEvents({ refreshSubagents, receiveAccountPatch, reconnectSubagents }: Pick<
  ReturnType<typeof useSubagents>, 'refreshSubagents' | 'receiveAccountPatch' | 'reconnectSubagents'
>) {
  useEffect(() => {
    const off = socket.on((m) => {
      if (m.t !== 'subagents.changed') return;
      if (m.accountPatch === undefined) refreshSubagents();
      else receiveAccountPatch(m.accountPatch);
    });
    const offReconnect = socket.onReconnect(reconnectSubagents);
    return () => { off(); offReconnect(); };
  }, [refreshSubagents, receiveAccountPatch, reconnectSubagents]);
}

/** 仅用户操作发请求。展示字段变化不丢缓存；旧族级失效、换用户或换模型源时隔离在途结果。 */
export function useDelegateModels(identity: string | undefined, rows: readonly AccountRow[] | undefined, authLostRef: { readonly current: boolean }) {
  const delegateEpoch = useRef(0);
  const epoch = delegateEpoch.current;
  const cache = useMemo(() => new Map<string, {
    source: string; entry: DelegateModelsEntry; refresh: boolean;
  }>(), [identity, epoch]);
  const versions = usePiModelVersions();
  const sources = useMemo(() => {
    const keys = new Map<string, string>();
    for (const row of rows ?? []) {
      const backend = row.family === 'claude' ? (row.kiro ? ACCOUNT_KIND_ENGINE.kiro : null) : row.family;
      if (!backend) continue;
      const source = routeModelSourceKey(row, versions);
      if (source !== undefined) keys.set(`${backend}:${row.id}`, source);
    }
    return keys;
  }, [rows, versions]);
  const live = useRef<typeof cache>();
  const sourceRef = useRef(sources);
  const [entries, setDelegateModels] = useState<Record<string, DelegateModelsEntry>>({});
  useLayoutEffect(() => {
    live.current = cache;
    return () => { live.current = undefined; cache.clear(); };
  }, [cache]);
  useLayoutEffect(() => {
    sourceRef.current = sources;
    for (const [key, value] of cache) if (sources.get(key) !== value.source) cache.delete(key);
  }, [cache, sources]);
  const delegateModels = useMemo(() => {
    let out = entries;
    for (const [key, entry] of Object.entries(entries)) {
      const value = cache.get(key);
      if (value?.entry === entry && sources.get(key) === value.source) continue;
      if (out === entries) out = { ...entries };
      delete out[key];
    }
    return out;
  }, [cache, sources, entries]);
  useLayoutEffect(() => {
    if (delegateModels !== entries) setDelegateModels(delegateModels);
  }, [delegateModels, entries]);
  const loadDelegateModels = useCallback((backend: DelegateBackendId, accountId: string, refresh: boolean) => {
    const key = `${backend}:${accountId}`;
    const source = sourceRef.current.get(key);
    const active = () => !!identity && live.current === cache && !authLostRef.current && delegateEpoch.current === epoch;
    if (!active() || !source) return;
    const prev = cache.get(key);
    if (prev && ((!refresh && prev.entry.list) || (prev.entry.loading && (!refresh || prev.refresh)))) return;
    const list = prev?.entry.list ?? null;
    const pending = { source, refresh, entry: { list, error: null, loading: true } };
    cache.set(key, pending);
    setDelegateModels(prev => ({ ...prev, [key]: pending.entry }));
    const finish = (entry: DelegateModelsEntry) => {
      if (!active() || cache.get(key) !== pending) return;
      cache.set(key, { source, refresh, entry });
      setDelegateModels(prev => ({ ...prev, [key]: entry }));
    };
    api.delegateModels({ backend, account: accountId, refresh }).then(next => {
      if (!Array.isArray(next?.models)) throw new Error('模型列表无效');
      finish({ list: next, error: null, loading: false });
    }).catch(e => finish({ list, error: errText(e), loading: false }));
  }, [authLostRef, cache, epoch, identity]);
  return { delegateModels, loadDelegateModels, delegateEpoch, setDelegateModels };
}

// 同一批回调之间不等 React 提交；ref 和渲染状态只能从这里一起写。
function useCommittedState<T extends object | null>(initial: T) {
  const [value, render] = useState(initial);
  const latest = useRef(initial);
  const commit = useCallback((next: T | ((prev: T) => T)) => {
    const value = typeof next === 'function' ? (next as (prev: T) => T)(latest.current) : next;
    latest.current = value;
    render(value);
  }, []);
  return [value, commit, latest] as const;
}

export function MainApp() {
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [authCycle, setAuthCycle] = useState(0);
  const [authLost, setAuthLost] = useState(false);
  const authLostRef = useRef(false);
  // 远程连接：服务端桌面上的窗口（系统选择对话框、文件管理器、终端）远程设备看不到。
  // 选择文件 / 文件夹改用网页版选择窗口（在远端浏览服务端的文件）；文件管理器、终端的按钮不显示
  const remote = !!boot?.remote;
  const [webPick, setWebPick] = useState<{ mode: PickerMode; title: string } | null>(null);
  const webPickDone = useRef<((paths: string[]) => void) | null>(null);
  const askPaths = useCallback(
    (mode: PickerMode, title: string) =>
      new Promise<string[]>((resolve) => {
        webPickDone.current?.([]); // 已有一个打开着：当作取消
        webPickDone.current = resolve;
        setWebPick({ mode, title });
      }),
    [],
  );
  const finishWebPick = useCallback((paths: string[]) => {
    const done = webPickDone.current;
    webPickDone.current = null;
    setWebPick(null);
    done?.(paths);
  }, []);
  /** 输入框「+」：桌面版 → Electron 原生对话框；本机浏览器 → 服务端弹对话框；远程 → 网页版选择窗口 */
  const pickFiles = useCallback<typeof api.pick>(async (mode) => {
    if (window.cosyeeDesktop?.pick) {
      const paths = await window.cosyeeDesktop.pick(mode ?? 'mixed', '选择文件或文件夹', '');
      return paths.length ? api.pickPaths(paths) : { items: [], supportsMixed: true };
    }
    if (!remote) return api.pick(mode);
    const paths = await askPaths('mixed', '添加文件或文件夹');
    return paths.length ? api.pickPaths(paths) : { items: [], supportsMixed: true };
  }, [remote, askPaths]);
  /**
   * 自我优化的阶段对话：主界面切到阶段会话，复用整套主会话能力（会话流、输入框及其下方全部能力）。
   * dock：面板开着，会话列整块渲染进面板 Skill 页右栏（不显示标题栏、工作空间与两侧栏）；
   * full：最大化，面板关掉，主界面正常打开这个会话，顶栏带「返回自我优化」。
   * 上一份会话状态存起来，关面板 / 点「返回」时恢复。
   */
  const evolveSkillsRef = useRef<readonly ContextSkill[] | undefined>(undefined);
  type OuterTarget = { id?: string; cwd: string } | null;
  const [stageView, commitStageView, stageViewRef] = useCommittedState<{
    sessionId: string;
    cwd: string;
    mode: 'dock' | 'full';
    prev: {
      sel: { id: string; cwd: string; fresh: boolean } | null;
      // 未替换时恢复原快照；替换后到退出阶段才打开会话或在指定目录新建草稿。
      replacement?: OuterTarget;
      collapsed: boolean;
      ctxCollapsed: boolean;
      config: SessionConfig;
      evolveOpen: { target: string | null; tab?: import('../ui/evolve/model').EvolveTab; nonce: number } | null;
    };
  } | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; tone?: NoticeTone } | null>(null);
  const [connection, setConnection] = useState({ connected: true, everConnected: false });
  const wsConnected = connection.connected;
  const wsConnectedRef = useRef(wsConnected);
  wsConnectedRef.current = wsConnected;
  const [wsState, setWsState, workspaceRef] = useCommittedState<{ current: string | null; list: Workspace[] }>({ current: null, list: [] });
  const [deleted, setDeleted] = useState<DeletedSession[]>([]);
  const [wsLoaded, setWsLoaded] = useState(false);
  /** 启动时的选择（含异步核对上次会话是否还在）已做完：之后才允许「自动打开第一个」 */
  const [startupDone, setStartupDone] = useState(false);
  /** 打开的会话。cwd 是它所属的工作空间：从「置顶」点开别的工作空间的会话时，不改变当前工作空间与列表 */
  const [sel, commitSel, selRef] = useCommittedState<{ id: string; cwd: string; fresh: boolean } | null>(null);
  const outerSession = useCallback((): typeof sel | OuterTarget => {
    const prev = stageViewRef.current?.prev;
    if (!prev) return selRef.current;
    return prev.replacement === undefined ? prev.sel : prev.replacement;
  }, [stageViewRef, selRef]);
  /**
   * 已调用 selectSession、新的 sel 还没提交。启动时在 effect 里选中会话，同一轮靠后的 effect 和
   * 账号快照触发的同步渲染看到的仍是旧 sel，不能据此改写配置。
   */
  const selecting = useRef(false);
  useLayoutEffect(() => { selecting.current = false; }, [sel]);
  const accountIdentity = boot ? `${boot.homeDir}\u0000${authCycle}\u0000${authLost ? 'denied' : 'ok'}` : undefined;
  const accountSnapshot = useAppAccountSnapshot(authLost ? undefined : boot?.homeDir, authCycle);
  useEffect(() => {
    setAuthRejectedHandler(() => {
      authLostRef.current = true;
      wsConnectedRef.current = false;
      setConnection(prev => ({ ...prev, connected: false }));
      setAuthLost(true);
      setAuthCycle((n) => n + 1);
      accountStore.clear();
      socket.close();
    });
    return () => setAuthRejectedHandler(undefined);
  }, []);
  const [branch, setBranch] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(() => readLayout().left);
  /** 右侧上下文栏收起；新开会话、切换会话都保持当前布局 */
  const [ctxCollapsed, setCtxCollapsed] = useState(() => readLayout().right);
  // 两侧收起状态记下来：刷新 / 重开 / 桌面端切换服务器都沿用（见 core/layoutPrefs）
  useEffect(() => {
    saveLayout({ left: collapsed, right: ctxCollapsed });
  }, [collapsed, ctxCollapsed]);
  /** 窄屏（手机）：两侧栏是浮层抽屉，同一时间最多开一个；与宽屏的收起状态各管各的 */
  const narrow = useMediaQuery(NARROW_QUERY);
  const [drawer, setDrawer] = useState<'left' | 'right' | null>(null);
  const closeDrawer = useCallback(() => setDrawer(null), []);
  // 安卓客户端的返回手势（外壳脚本派发可取消的 cosyee:back）：有打开的抽屉就先关抽屉
  useEffect(() => {
    if (!narrow || !drawer) return;
    const onBack = (e: Event) => { e.preventDefault(); setDrawer(null); };
    window.addEventListener('cosyee:back', onBack);
    return () => window.removeEventListener('cosyee:back', onBack);
  }, [narrow, drawer]);
  /** 内置终端面板开关与停靠高度（持久化到 localStorage 键 cz-terminal） */
  const [termPrefs, setTermPrefs] = useState(readTerminalPrefs);
  useEffect(() => saveTerminalPrefs(termPrefs), [termPrefs]);
  const toggleTerminal = useCallback(() => setTermPrefs((p) => ({ ...p, open: !p.open })), []);
  const closeTerminal = useCallback(() => setTermPrefs((p) => (p.open ? { ...p, open: false } : p)), []);
  const setTermHeight = useCallback((height: number) => setTermPrefs((p) => (p.height === height ? p : { ...p, height })), []);
  // 安卓返回手势：打开终端时先关闭终端
  useEffect(() => {
    if (!termPrefs.open) return;
    const onBack = (e: Event) => { e.preventDefault(); closeTerminal(); };
    window.addEventListener('cosyee:back', onBack);
    return () => window.removeEventListener('cosyee:back', onBack);
  }, [termPrefs.open, closeTerminal]);
  const [draftEngine, setDraftEngine] = useState<EngineId>(DEFAULT_MAIN_ENGINE);
  const [config, setConfig, configRef] = useCommittedState<SessionConfig>(FALLBACK_CONFIG);
  const [drainState, setDrainState] = useState<DrainStateView>(IDLE_DRAIN_STATE);
  const [openSub, setOpenSub] = useState<{ turnId: string; toolUseId: string } | null>(null);
  const [loadedSub, setLoadedSub] = useState<SubagentRun | null>(null);
  const [ctxLoading, setCtxLoading] = useState(false);
  const [toolStats, setToolStats] = useState<ToolStats | null>(null);
  /** 选中回复带来的引用文字（可累积多段）；由输入框负责拼进消息并在发送后清除 */
  const [quotes, setQuotes] = useState<readonly QuoteReply[]>([]);
  const composerRef = useRef<ComposerHandle>(null);
  /** 内置浏览器面板：标题栏地球按钮（cosyee:browser 事件）或 ⇧⌘P / Ctrl+Shift+P 开关；应用里点的 http(s) 链接也在面板里打开 */
  const [choosingBrowser, setChoosingBrowser] = useState(false);
  const [browserFocus, setBrowserFocus] = useState<BrowserFocus>();
  const [browserOpen, setBrowserOpen] = useState(false);
  /** 点链接要在面板里打开的地址；面板关掉就作废，免得下次打开面板又跳一次 */
  const [browserLink, setBrowserLink] = useState<BrowserLink | null>(null);
  const closeBrowser = useCallback(() => setBrowserOpen(false), []);
  /** 面板开着时又按了开关：交给面板决定（本机窄栏：Chrome 在后台就调到前台，已在前台就收起；远程直接关） */
  const [browserToggle, setBrowserToggle] = useState(0);
  const browserOpenRef = useRef(false);
  browserOpenRef.current = browserOpen;
  useEffect(() => {
    if (!browserOpen) {
      setBrowserLink(null);
      setBrowserFocus(undefined);
    }
  }, [browserOpen]);
  const insertPicked = useCallback((text: string) => composerRef.current?.insertChips([{ kind: 'el', path: text }]) ?? false, []);
  const onBrowserPick = useCallback((r: BrowserPickResult) => insertPicked(r.text), [insertPicked]);
  /**
   * 独立窗口（ui/browser/popout.ts，只在桌面端有）：开着时开关键 / 地球按钮切到那个窗口，应用里点的链接也在那里打开，
   * 停靠面板不再打开。开没开看最近一次 hello（弹出窗口每 2 秒发一次），系统直接关掉窗口时最多 5 秒后就退回停靠面板。
   */
  const browserBridge = useMemo(browserWindowBridge, []);
  const [popoutSeen, setPopoutSeen] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const popped = popoutSeen > 0 && now - popoutSeen < ALIVE_MS;
  const poppedRef = useRef(false);
  poppedRef.current = popped;
  const browserChRef = useRef<BroadcastChannel | null>(null);
  useVisibleInterval(() => setNow(Date.now()), 1000, popped);
  const openPopout = useCallback(
    (link: string | null, profile?: string) => {
      if (!browserBridge) return;
      browserBridge.open(popoutUrl(link, location.href, profile)).catch((e: unknown) => console.warn('打开内置浏览器窗口失败', e));
    },
    [browserBridge],
  );
  const popOut = useCallback(() => {
    // 面板当前的地址由服务端那边的浏览器记着，独立窗口连上同一个身份就是同一页，不用再带地址
    setBrowserOpen(false);
    const t = Date.now();
    setNow(t);
    setPopoutSeen(t);
    openPopout(null);
  }, [openPopout]);
  useEffect(() => {
    if (!browserBridge) return;
    const ch = openChannel();
    if (!ch) return;
    browserChRef.current = ch;
    const onMessage = (e: MessageEvent) => {
      const m = parseMessage(e.data);
      if (!m) return;
      if (m.type === 'hello') {
        const t = Date.now();
        setNow(t);
        setPopoutSeen(t);
      } else if (m.type === 'bye') setPopoutSeen(0);
      else if (m.type === 'login') window.dispatchEvent(new CustomEvent('cosyee:login', { detail: { id: m.id, open: true } }));
      else if (m.type === 'pick') ch.postMessage({ type: 'ack', id: m.id, ok: insertPicked(m.text) });
      else if (m.type === 'dock') {
        ch.postMessage({ type: 'ack', id: m.id, ok: true });
        setPopoutSeen(0);
        setBrowserOpen(true);
        browserBridge.close().catch((err: unknown) => console.warn('关闭内置浏览器窗口失败', err));
      }
    };
    ch.addEventListener('message', onMessage);
    // 主窗口刚加载（或刷新）：问一下独立窗口还在不在
    ch.postMessage({ type: 'ping' });
    return () => {
      ch.removeEventListener('message', onMessage);
      ch.close();
      if (browserChRef.current === ch) browserChRef.current = null;
    };
  }, [browserBridge, insertPicked]);
  useEffect(() => {
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const toggle = () => {
      if (poppedRef.current) openPopout(null);
      else if (browserOpenRef.current) setBrowserToggle((n) => n + 1);
      else setBrowserOpen(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || !isBrowserToggle(e, mac)) return;
      e.preventDefault();
      toggle();
    };
    // 链接点击（ui/browser/links.ts）：preventDefault 表示收下了，链接就不再用默认方式打开
    const openLink = (e: Event) => {
      const { url, profile } = (e as CustomEvent<Partial<BrowserOpenDetail> | null>).detail ?? {};
      if (typeof url !== 'string') return;
      e.preventDefault();
      if (poppedRef.current) {
        // 窗口还开着：消息里的链接由它打开，原生层只把它切到前面；窗口其实已经关了就带着地址重新打开
        browserChRef.current?.postMessage({ type: 'link', url, profile });
        openPopout(url, profile);
        return;
      }
      setBrowserLink((l) => ({ url, profile, seq: (l?.seq ?? 0) + 1 }));
      setBrowserOpen(true);
    };
    const chooseProfile = () => setChoosingBrowser(open => !open);
    window.addEventListener('cosyee:browser', chooseProfile);
    window.addEventListener('keydown', onKey);
    window.addEventListener(BROWSER_OPEN_EVENT, openLink);
    // 告诉桌面客户端的标题栏：可以显示浏览器按钮了
    (window as { __cosyeeBrowserReady?: boolean }).__cosyeeBrowserReady = true;
    window.dispatchEvent(new Event('cosyee:browser-ready'));
    return () => {
      window.removeEventListener('cosyee:browser', chooseProfile);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(BROWSER_OPEN_EVENT, openLink);
    };
  }, [openPopout]);
  // 标题栏地球按钮的高亮：停靠面板开着或独立窗口开着都算开
  const browserShown = browserOpen || popped;
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:browser-state', { detail: { open: browserShown } }));
  }, [browserShown]);

  /** 两步验证（2FA）、每日签到、工具箱：桌面端由标题栏按钮触发（cosyee:* 事件），网页 / 手机端在顶栏右侧显示入口 */
  const [hub, setHub] = useState<(HubTarget & { popped?: boolean }) | null>(null);
  const hubSeq = useRef(0);
  const closeHub = useCallback(() => {
    hubSeq.current++;
    setHub(null);
  }, []);

  const [checkinOpen, setCheckinOpen] = useState(false);
  const [checkinLoaded, setCheckinLoaded] = useState(false);
  const [checkinOverview, setCheckinOverview] = useState<CheckinOverview | null>(null);

  const [tailnetOpen, setTailnetOpen] = useState(false);
  const [tailnetLoaded, setTailnetLoaded] = useState(false);

  const [collabOpen, setCollabOpen] = useState(false);
  const [collabLoaded, setCollabLoaded] = useState(false);

  const [filesOpen, setFilesOpen] = useState(false);
  const [filesLoaded, setFilesLoaded] = useState(false);

  const [androidOpen, setAndroidOpen] = useState(false);
  const [androidLoaded, setAndroidLoaded] = useState(false);

  const [designOpen, setDesignOpen] = useState(false);
  const [designLoaded, setDesignLoaded] = useState(false);

  const [addressOpen, setAddressOpen] = useState(false);
  const [addressLoaded, setAddressLoaded] = useState(false);

  const [tasksOpen, setTasksOpen] = useState(false);
  const [tasksLoaded, setTasksLoaded] = useState(false);

  const [toolboxOpen, setToolboxOpen] = useState(false);
  const { usage, health, panel: servicePanel, toggle: toggleService, openUsage, close: closeService } = useServiceTools(!!boot);
  const { layout: toolLayout, placement: toolPlacement, setLayout: setToolLayout } = useToolboxLayout(usage, health);
  const checkinDot = hasPendingAutoCheckin(checkinOverview);

  const [chromeExtOpen, setChromeExtOpen] = useState(false);
  const [chromeExtLoaded, setChromeExtLoaded] = useState(false);
  const closeOtherPanels = useCallback((except: Exclude<ToolboxToolId, 'browser'>) => {
    setToolboxOpen(false);
    if (except !== 'checkin') setCheckinOpen(false);
    if (except !== 'address') setAddressOpen(false);
    if (except !== 'vault') setHub(prev => prev?.popped ? prev : null);
    if (except !== 'tasks') setTasksOpen(false);
    if (except !== 'chromeext') setChromeExtOpen(false);
    if (except !== 'tailnet') setTailnetOpen(false);
    if (except !== 'collab') setCollabOpen(false);
    if (except !== 'speech') setSpeechUsageOpen(false);
    if (except !== 'files') setFilesOpen(false);
    if (except !== 'design') setDesignOpen(false);
    if (except !== 'android') setAndroidOpen(false);
    if (except !== 'usage' && except !== 'health') closeService();
  }, [closeService]);

  const hubWin = usePanelWindowChannel('vault', {
    onDock: () => {
      closeOtherPanels('vault');
      setHub({ tab: hub?.tab ?? 'account', seq: ++hubSeq.current });
    },
    onTab: value => {
      const tab = TABS.find(t => t.value === value)?.value;
      if (tab) setHub(prev => prev?.popped && prev.tab === tab ? prev : { tab, seq: hubSeq.current, popped: true });
    },
  });
  const activeTab = hub?.popped && !hubWin.popped ? undefined : hub?.tab;
  const twoFaOpen = activeTab === 'otp';
  const mailShown = activeTab === 'mail';
  const vaultOpen = !!activeTab;
  const loginOpen = activeTab === 'sessions';
  const vaultOpenRef = useRef(false);
  vaultOpenRef.current = vaultOpen;
  useEffect(() => socket.on(m => {
    if (m.t === 'vault.lock' && m.state === 'locked') clearVaultUnlock();
  }), []);

  const openHub = useCallback(async (request: HubRequest) => {
    const target: HubTarget = { ...request, seq: ++hubSeq.current };
    if (hubWin.hasBridge) {
      const payload = await hubWindowPayload(target);
      if (target.seq !== hubSeq.current) return;
      const ok = await hubWin.popout({ query: payload.query }, payload);
      if (target.seq !== hubSeq.current) return;
      if (ok) {
        setHub({ ...target, popped: true });
        return;
      }
    }
    closeOtherPanels('vault');
    setHub(target);
  }, [closeOtherPanels, hubWin.hasBridge, hubWin.popout]);

  const toggleHub = useCallback((tab: HubTab) => {
    if (hubWin.hasBridge) return void openHub({ tab });
    if (activeTab !== tab) return void openHub({ tab });
    closeHub();
  }, [hubWin.hasBridge, activeTab, openHub, closeHub]);
  const toggleLogin = useCallback(() => toggleHub('sessions'), [toggleHub]);
  const toggleTwoFa = useCallback(() => toggleHub('otp'), [toggleHub]);
  const toggleMail = useCallback(() => toggleHub('mail'), [toggleHub]);
  const toggleVault = useCallback(() => toggleHub('account'), [toggleHub]);
  const openChromeExt = useCallback(() => {
    closeOtherPanels('chromeext');
    setChromeExtLoaded(true);
    setChromeExtOpen(true);
  }, [closeOtherPanels]);
  const closeChromeExt = useCallback(() => setChromeExtOpen(false), []);
  const toggleChromeExt = useCallback(() => {
    if (chromeExtOpen) closeChromeExt();
    else openChromeExt();
  }, [chromeExtOpen, closeChromeExt, openChromeExt]);

  const toggleCheckin = useCallback(() => {
    setCheckinLoaded(true);
    if (!checkinOpen) closeOtherPanels('checkin');
    setCheckinOpen((o) => !o);
  }, [checkinOpen, closeOtherPanels]);
  const closeCheckin = useCallback(() => setCheckinOpen(false), []);


  const toggleAddress = useCallback(() => {
    setAddressLoaded(true);
    if (!addressOpen) closeOtherPanels('address');
    setAddressOpen((o) => !o);
  }, [addressOpen, closeOtherPanels]);
  const closeAddress = useCallback(() => setAddressOpen(false), []);


  const openTasks = useCallback(() => {
    setTasksLoaded(true);
    closeOtherPanels('tasks');
    setTasksOpen(true);
  }, [closeOtherPanels]);
  const closeTasks = useCallback(() => setTasksOpen(false), []);
  const toggleTasks = useCallback(() => {
    if (tasksOpen) closeTasks();
    else openTasks();
  }, [tasksOpen, closeTasks, openTasks]);

  const toggleTailnet = useCallback(() => {
    setTailnetLoaded(true);
    if (!tailnetOpen) closeOtherPanels('tailnet');
    setTailnetOpen((o) => !o);
  }, [tailnetOpen, closeOtherPanels]);
  const closeTailnet = useCallback(() => setTailnetOpen(false), []);
  // 服务器下拉的远程连接图标在凭据没配好时转到这里：打开 Tailscale 面板并展开那台机器的远程连接卡片
  const [tailnetRemote, setTailnetRemote] = useState<{ nodeId: string; name: string; guide?: string } | null>(null);
  const openTailnetRemote = useCallback(
    (t: { nodeId: string; name: string; guide?: string }) => {
      setTailnetRemote({ ...t });
      setTailnetLoaded(true);
      closeOtherPanels('tailnet');
      setTailnetOpen(true);
    },
    [closeOtherPanels],
  );

  const toggleCollab = useCallback(() => {
    setCollabLoaded(true);
    if (!collabOpen) closeOtherPanels('collab');
    setCollabOpen((o) => !o);
  }, [collabOpen, closeOtherPanels]);
  const closeCollab = useCallback(() => setCollabOpen(false), []);

  // 语音用量管理页（居中模态）；图标上的小红点 = 有云端额度已停用
  const [speechUsageOpen, setSpeechUsageOpen] = useState(false);
  const [speechUsageLoaded, setSpeechUsageLoaded] = useState(false);
  const [speechUsageDot, setSpeechUsageDot] = useState(false);
  const toggleSpeechUsage = useCallback(() => {
    setSpeechUsageLoaded(true);
    if (!speechUsageOpen) closeOtherPanels('speech');
    setSpeechUsageOpen((o) => !o);
  }, [speechUsageOpen, closeOtherPanels]);
  const closeSpeechUsage = useCallback(() => setSpeechUsageOpen(false), []);
  const onSpeechUsageView = useCallback((v: SpeechUsageView) => setSpeechUsageDot(v.anyStopped), []);
  // 右栏「语音」小节的「用量与计费」入口：只打开，不切换
  useEffect(() => {
    const openUsage = () => {
      setSpeechUsageLoaded(true);
      closeOtherPanels('speech');
      setSpeechUsageOpen(true);
    };
    window.addEventListener('cosyee:speech-usage', openUsage);
    return () => window.removeEventListener('cosyee:speech-usage', openUsage);
  }, [closeOtherPanels]);
  // 桌面标题栏的「语音用量」按钮：切换面板；preventDefault 告诉标题栏这个页面认识该事件
  useEffect(() => {
    const onSpeech = (e: Event) => {
      e.preventDefault();
      toggleSpeechUsage();
    };
    window.addEventListener('cosyee:speech', onSpeech);
    return () => window.removeEventListener('cosyee:speech', onSpeech);
  }, [toggleSpeechUsage]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:speech-state', { detail: { open: speechUsageOpen } }));
  }, [speechUsageOpen]);
  useEffect(() => {
    if (!boot) return;
    let alive = true;
    const poll = () => {
      api.speechUsage().then((v) => alive && setSpeechUsageDot(v.anyStopped), () => {});
    };
    const cancelIdle = scheduleIdle(() => {
      if (isPageVisible()) poll();
    }, { delayMs: 600, timeoutMs: 2500 });
    const stopPoll = startVisibleInterval(poll, 5 * 60_000);
    return () => {
      alive = false;
      cancelIdle();
      stopPoll();
    };
  }, [boot]);

  const toggleFiles = useCallback(() => {
    setFilesLoaded(true);
    if (!filesOpen) closeOtherPanels('files');
    setFilesOpen((o) => !o);
  }, [filesOpen, closeOtherPanels]);
  const closeFiles = useCallback(() => setFilesOpen(false), []);
  const openFiles = useCallback(() => {
    setFilesLoaded(true);
    closeOtherPanels('files');
    setFilesOpen(true);
  }, [closeOtherPanels]);

  const toggleDesign = useCallback(() => {
    setDesignLoaded(true);
    if (!designOpen) closeOtherPanels('design');
    setDesignOpen((o) => !o);
  }, [designOpen, closeOtherPanels]);
  const closeDesign = useCallback(() => setDesignOpen(false), []);

  const toggleAndroid = useCallback(() => {
    setAndroidLoaded(true);
    if (!androidOpen) closeOtherPanels('android');
    setAndroidOpen((o) => !o);
  }, [androidOpen, closeOtherPanels]);
  const closeAndroid = useCallback(() => setAndroidOpen(false), []);

  const toggleToolbox = useCallback(() => {
    setToolboxOpen((o) => !o);
  }, []);
  const closeToolbox = useCallback(() => setToolboxOpen(false), []);

  const handleSelectToolboxTool = useCallback(
    (id: ToolboxToolId) => {
      if (id === 'twofa') {
        toggleTwoFa();
      } else if (id === 'browser') {
        window.dispatchEvent(new CustomEvent('cosyee:browser'));
      } else if (id === 'checkin') {
        toggleCheckin();
      } else if (id === 'tailnet') {
        toggleTailnet();
      } else if (id === 'speech') {
        toggleSpeechUsage();
      } else if (id === 'files') {
        toggleFiles();
      } else if (id === 'design') {
        toggleDesign();
      } else if (id === 'collab') {
        toggleCollab();
      } else if (id === 'android') {
        toggleAndroid();
      } else if (id === 'mail') {
        toggleMail();
      } else if (id === 'address') {
        toggleAddress();
      } else if (id === 'vault') {
        toggleVault();
      } else if (id === 'tasks') {
        toggleTasks();
      } else if (id === 'login') {
        toggleLogin();
      } else if (id === 'chromeext') {
        toggleChromeExt();
      } else if (id === 'usage' || id === 'health') {
        closeOtherPanels(id);
        toggleService(id);
      }
    },
    [closeOtherPanels, toggleService, toggleTwoFa, toggleCheckin, toggleTailnet, toggleSpeechUsage, toggleFiles, toggleDesign, toggleCollab, toggleAndroid, toggleMail, toggleAddress, toggleVault, toggleTasks, toggleLogin, toggleChromeExt],
  );

  // 启动空闲后静默拉一次签到缓存状态，用于顶栏 / 工具箱上的未签警告点（不占首屏关键路径）
  useEffect(() => {
    if (!boot) return;
    let cancelled = false;
    const cancelIdle = scheduleIdle(() => {
      api.checkinStatus(false)
        .then((data) => { if (!cancelled) setCheckinOverview(data); })
        .catch(() => {});
    }, { delayMs: 600, timeoutMs: 2500 });
    return () => { cancelled = true; cancelIdle(); };
  }, [boot]);

  const [serverAnchor, setServerAnchor] = useState<Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'> | null>(null);
  const [serverName, setServerName] = useState(location.hostname);
  const closeServers = useCallback(() => setServerAnchor(null), []);
  const toggleServers = useCallback((rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>) => {
    setServerAnchor(old => old ? null : rect);
    setToolboxOpen(false);
    if (!hubWin.poppedRef.current) closeHub();
    setCheckinOpen(false);
    setTailnetOpen(false);
    setCollabOpen(false);
    setFilesOpen(false);
    setDesignOpen(false);
    setAndroidOpen(false);
    setSpeechUsageOpen(false);
  }, [closeHub, hubWin.poppedRef]);
  useEffect(() => {
    const toggle = (e: Event) => {
      const rect = (e as CustomEvent).detail;
      if (!rect) return;
      e.preventDefault();
      toggleServers(rect);
    };
    window.addEventListener('cosyee:servers-menu', toggle);
    return () => window.removeEventListener('cosyee:servers-menu', toggle);
  }, [toggleServers]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:servers-menu-state', { detail: { open: !!serverAnchor } }));
  }, [serverAnchor]);
  useEffect(() => {
    if (toolboxOpen || (vaultOpen && !hubWin.popped) || checkinOpen || tailnetOpen || collabOpen ||
        filesOpen || designOpen || androidOpen || speechUsageOpen || addressOpen || tasksOpen || chromeExtOpen) closeServers();
  }, [toolboxOpen, vaultOpen, hubWin.popped, checkinOpen, tailnetOpen, collabOpen, filesOpen,
      designOpen, androidOpen, speechUsageOpen, addressOpen, tasksOpen, chromeExtOpen, closeServers]);
  const [hasTitlebar, setHasTitlebar] = useState(() => hasCosyeeTitlebar());
  // 工作台 / 管家：标题栏（或浏览器顶栏）派发 cosyee:mode，这里统一切换并回报 cosyee:mode-state
  const [mode, setMode] = useState<AppMode>(readMode);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const switchMode = useCallback((next: AppMode, at?: { x?: number; y?: number }) => {
    if (next === modeRef.current) return;
    modeRef.current = next;
    saveMode(next);
    runModeTransition(next, () => setMode(next), at);
  }, []);
  useEffect(() => {
    const onMode = (e: Event) => {
      const d = (e as CustomEvent<ModeEventDetail>).detail;
      if (d && (d.mode === 'work' || d.mode === 'hub')) switchMode(d.mode, d);
    };
    window.addEventListener(MODE_EVENT, onMode);
    const stopCompat = installHubModeTitlebarCompat(() => modeRef.current);
    return () => {
      window.removeEventListener(MODE_EVENT, onMode);
      stopCompat();
    };
  }, [switchMode]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(MODE_STATE_EVENT, { detail: { mode } }));
  }, [mode, hasTitlebar]);
  useEffect(() => {
    if (hasTitlebar) return;
    let active = true;
    api.collabPeers().then(({ self }) => {
      if (active && self) setServerName(self);
    }).catch(() => {});
    return () => { active = false; };
  }, [hasTitlebar]);
  useEffect(() => {
    window.addEventListener('cosyee:2fa', toggleTwoFa);
    window.addEventListener('cosyee:checkin', toggleCheckin);
    window.addEventListener('cosyee:tailnet', toggleTailnet);
    window.addEventListener('cosyee:files', toggleFiles);
    window.addEventListener('cosyee:design', toggleDesign);
    window.addEventListener('cosyee:collab', toggleCollab);
    window.addEventListener('cosyee:android', toggleAndroid);
    window.addEventListener('cosyee:mail', toggleMail);
    window.addEventListener('cosyee:address', toggleAddress);
    window.addEventListener('cosyee:vault', toggleVault);
    const onLogin = (e: Event) => {
      const loginId = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (loginId || (e as CustomEvent).detail?.open) void openHub({ tab: 'sessions', loginId });
      else toggleLogin();
    };
    window.addEventListener('cosyee:login', onLogin);
    // 保险箱内嵌面板发起 AI 账号授权时先收起隐私面板，避免遮住账号添加弹窗；独立窗口经通道转发到主窗口
    const onAccountAuth = () => {
      if (!hubWin.poppedRef.current) closeHub();
    };
    window.addEventListener(ACCOUNT_AUTH_EVENT, onAccountAuth);
    const stopAuthChannel = listenAccountAuthChannel((profile, kind) => startAccountAuth(profile, kind, false));
    window.addEventListener('cosyee:tasks', toggleTasks);
    window.addEventListener('cosyee:toolbox', toggleToolbox);
    const stopCompat = installTitlebarTwoFaCompat(setHasTitlebar, () => vaultOpenRef.current);
    return () => {
      window.removeEventListener('cosyee:2fa', toggleTwoFa);
      window.removeEventListener('cosyee:checkin', toggleCheckin);
      window.removeEventListener('cosyee:tailnet', toggleTailnet);
      window.removeEventListener('cosyee:files', toggleFiles);
      window.removeEventListener('cosyee:design', toggleDesign);
      window.removeEventListener('cosyee:collab', toggleCollab);
      window.removeEventListener('cosyee:android', toggleAndroid);
      window.removeEventListener('cosyee:mail', toggleMail);
      window.removeEventListener('cosyee:address', toggleAddress);
      window.removeEventListener('cosyee:vault', toggleVault);
      window.removeEventListener('cosyee:login', onLogin);
      window.removeEventListener(ACCOUNT_AUTH_EVENT, onAccountAuth);
      stopAuthChannel();
      window.removeEventListener('cosyee:tasks', toggleTasks);
      window.removeEventListener('cosyee:toolbox', toggleToolbox);
      stopCompat();
    };
  }, [toggleTwoFa, toggleCheckin, toggleTailnet, toggleFiles, toggleDesign, toggleCollab, toggleAndroid, toggleMail, toggleAddress, toggleVault, toggleTasks, openHub, closeHub, hubWin.poppedRef, toggleLogin, toggleToolbox]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:checkin-state', { detail: { open: checkinOpen } }));
  }, [checkinOpen]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:tailnet-state', { detail: { open: tailnetOpen } }));
  }, [tailnetOpen]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:files-state', { detail: { open: filesOpen } }));
  }, [filesOpen]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:design-state', { detail: { open: designOpen } }));
  }, [designOpen]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:collab-state', { detail: { open: collabOpen } }));
  }, [collabOpen]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:address-state', { detail: { open: addressOpen } }));
  }, [addressOpen]);
  useEffect(() => {
    syncInjectedTitlebarState(vaultOpen);
    window.dispatchEvent(new CustomEvent('cosyee:vault-state', { detail: { open: vaultOpen } }));
  }, [vaultOpen]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:tasks-state', { detail: { open: tasksOpen } }));
  }, [tasksOpen]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('cosyee:android-state', { detail: { open: androidOpen } }));
  }, [androidOpen]);
  const clientToolbox = useClientToolbox({
    initialLayout: toolLayout,
    onSelectTool: handleSelectToolboxTool,
    active: {
      twofa: twoFaOpen,
      browser: browserShown,
      checkin: checkinOpen,
      tailnet: tailnetOpen,
      speech: speechUsageOpen,
      files: filesOpen,
      design: designOpen,
      collab: collabOpen,
      android: androidOpen,
      mail: mailShown,
      address: addressOpen,
      vault: vaultOpen,
      tasks: tasksOpen,
      login: loginOpen,
      chromeext: chromeExtOpen,
      usage: servicePanel?.id === 'usage',
      health: servicePanel?.id === 'health',
    },
    checkinDot,
    speechDot: speechUsageDot,
  });
  useEffect(() => {
    if (clientToolbox) return;
    const detail = { open: toolboxOpen, placement: toolPlacement, order: toolLayout.topbar, checkinDot, speechDot: speechUsageDot };
    (window as { __cosyeeToolboxState?: typeof detail }).__cosyeeToolboxState = detail;
    window.dispatchEvent(new CustomEvent('cosyee:toolbox-state', { detail }));
  }, [clientToolbox, toolboxOpen, toolPlacement, toolLayout, checkinDot, speechUsageDot]);

  const configs = useRef(new Map<string, SessionConfig>());
  /** 本页已发过消息的会话（决定 isNew） */
  const sentIds = useRef(new Set<string>());
  /** 是否是还没发过消息的新会话草稿（磁盘上没有记录） */
  const isDraft = (s: { id: string; fresh: boolean } | null): boolean => !!s && s.fresh && !sentIds.current.has(s.id);
  /** 最近一次见到的 slash 命令与 skills（新会话还没有 init 时沿用） */
  const lastMeta = useRef<{ slash: string[]; skills: string[] }>({ slash: [], skills: [] });

  const flash = useCallback((message: string, tone?: NoticeTone) => {
    const next = { message, tone };
    setNotice(next);
    window.setTimeout(() => setNotice((n) => (n === next ? null : n)), 4000);
  }, []);

  const [draftWrites] = useState(() => new DraftWrites(flash));
  const cwd = wsState.current;
  // 跨机协同：协作工作空间不进工作空间列表，但其中全部会话都读进来，归入侧栏「跨机协作」组
  const [collabDir, setCollabDir] = useState<string | null>(null);
  const collabDirRef = useRef<string | null>(null);
  collabDirRef.current = collabDir;
  const { sessions, allSessions, pins, pinsLoaded, sessionsFor, preloaded, verifySession, loadSessions, loadPins,
    receive, resetRequests, loadStageSessions, loadStage, cancelStage, retainOpened, findSession, readSummary, readPins, readSessions,
    patchSummary, optimistic, beginDelete, removeSessions } = useSessionSummaries(
    cwd, wsState.list, collabDir, wsLoaded, connection, flash,
  );
  const setStageView = useCallback((next: typeof stageView) => {
    // 同批打开再关闭可能根本没有阶段渲染，必须在写入视图时同步释放单查行。
    retainOpened(next?.sessionId);
    commitStageView(next);
  }, [commitStageView, retainOpened]);
  const selectionCount = useRef(0);
  const watchSelection = useCallback((id: string | undefined) => {
    const count = selectionCount.current;
    return () => count === selectionCount.current && selRef.current?.id === id;
  }, [selRef]);
  const setSel = useCallback((next: typeof sel, source: 'user' | 'auto' | 'outer' = 'user') => {
    if (source === 'user' || next?.id !== selRef.current?.id) selectionCount.current++;
    if (stageViewRef.current && stageViewRef.current.sessionId !== next?.id) setStageView(null);
    commitSel(next);
  }, [commitSel, setStageView, stageViewRef, selRef]);
  const taskSessions = useMemo<TaskSessionOption[]>(
    () => [...allSessions]
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .map(({ id, title, cwd, lastActiveAt }) => ({ id, title: displayTitle(title), cwd, updatedAt: lastActiveAt })),
    [allSessions],
  );
  /** 当前打开的会话所属的目录（没有打开会话时就是当前工作空间） */
  const selCwd = sel?.cwd ?? cwd;
  const { view, patch, loadOlder, loadAllOlder, ensureLoaded } = useSessionStream(sel?.id ?? null, selCwd, sel?.fresh ?? false);

  const viewTurnsRef = useRef<readonly Turn[]>([]);
  viewTurnsRef.current = view?.conv.turns ?? [];

  const onRestoreQuotes = useCallback((restored: QuoteReply[]) => {
    setQuotes((prev) => (prev.length === 0 && restored.length === 0 ? prev : restored));
  }, []);

  const resolveSelection = useCallback(({ turnId, ...source }: SelectionSource): ReplySource => {
    const turns = viewTurnsRef.current;
    const owner = source.toolUseId && turns.find((t) => t.steps.some((s) => s.kind === 'tool' && s.id === source.toolUseId));
    const turn = owner || turns.find((t) => t.id === turnId);
    return { ...source, msgId: turn?.userId || turn?.id || turnId };
  }, []);

  const onReply = useCallback((q: string, reply: string, selSource?: SelectionSource) => {
    // 回复跟着它的引用走（不再拼进输入框，免得多段回复粘在一起、分不清对应哪段）；完全相同的引用不重复加
    const source = selSource?.turnId ? resolveSelection(selSource) : undefined;
    setQuotes((list) => addQuote(list, q, reply, source));
    composerRef.current?.appendText(''); // 只聚焦输入框，Enter 即可发送
  }, [resolveSelection]);
  const onCorrectDecision = useCallback((text: string) => {
    onReply(`纪要：${text}`, '');
  }, [onReply]);
  // 选中翻译：已保存的译文在会话视图里，进行中的在 useTranslations 里
  const patchTranslations = useCallback((sid: string, fn: (m: TranslationMap) => TranslationMap) => {
    patch((v) => {
      if (v.id === sid) v.translations = fn(v.translations);
    });
  }, [patch]);
  const translations = useTranslations({ sessionId: view?.id ?? null, cwd: selCwd ?? undefined, saved: view?.translations, patchSaved: patchTranslations });
  const translateSelection = translations.translate;
  const onTranslate = useCallback((selSource: SelectionSource) => {
    translateSelection(resolveSelection(selSource));
  }, [translateSelection, resolveSelection]);
  const onRemoveQuote = useCallback((index: number) => setQuotes((list) => list.filter((_, i) => i !== index)), []);
  const onEditQuoteReply = useCallback(
    (index: number, reply: string) => setQuotes((list) => list.map((q, i) => (i === index ? { ...q, reply } : q))),
    [],
  );
  const onClearQuotes = useCallback(() => {
    if (selRef.current?.id === sel?.id) setQuotes((q) => (q.length ? [] : q));
  }, [sel?.id, selRef]);
  const onFocusDraftQuote = useCallback((index: number) => composerRef.current?.focusQuote(index), []);

  const scheduleNotificationPermission = useRef<Promise<NotificationPermission> | null>(null);
  useEffect(() => {
    let active = true;
    const stop = socket.on((m) => {
      if (m.t !== 'schedule.notify') return;
      if (m.channels.includes('app')) {
        const tone = { info: 'neutral', ok: 'ok', warn: 'warn', error: 'danger' } as const;
        flash(m.body ? `${m.title}：${m.body}` : m.title, tone[m.level]);
      }
      if (!m.channels.includes('system') || typeof Notification === 'undefined') return;
      void (async () => {
        let permission = Notification.permission;
        if (permission === 'default') {
          scheduleNotificationPermission.current ??= Promise.resolve().then(() => Notification.requestPermission());
          permission = await scheduleNotificationPermission.current;
        }
        if (!active || permission !== 'granted') return;
        const notification = new Notification(m.title, { body: m.body });
        notification.onclick = () => {
          window.focus();
          openTasks();
          notification.close();
        };
      })().catch(() => { /* 系统通知不可用时保留应用内提示 */ });
    });
    return () => {
      active = false;
      stop();
    };
  }, [flash, openTasks]);

  // 子代理（全局 + 按当前工作区读取项目级代理类型 + 带当前会话 id 判断是否仍用旧设置）：
  // 等首屏启动选会话完成并在空闲后再拉，避免启动前用 cwd=null 多打一次请求且不占首屏关键路径
  const activeSessionId = sel && !isDraft(sel) ? sel.id : null;
  const delegation = useSubagents(flash, selCwd, activeSessionId, {
    enabled: !!boot && !authLost && startupDone,
    identity: accountIdentity,
    authLostRef,
    defer: true,
  });
  useSubagentEvents(delegation);
  const { subagents, applySubagentState } = delegation;

  // ───────────── 启动 ─────────────

  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const wsListRef = useRef(wsState.list);
  wsListRef.current = wsState.list;
  /** 启动 / 切换工作空间后还没有做过“自动打开第一个会话”；点“新会话”后置 false，避免覆盖用户的选择 */
  const autoPick = useRef(true);
  /** 启动时为上次会话提前发起 loadSessions 的目录，用来避免 workspaces 回来后再重复请求一次 */
  const preloadedCwdRef = useRef<string | null>(null);
  const deletedSeq = useRef(0);
  const loadDeleted = useCallback(() => {
    const seq = ++deletedSeq.current;
    api.deleted()
      .then((list) => { if (seq === deletedSeq.current) setDeleted(list); })
      .catch((e) => {
        if (!isTransientDisconnectError(e, wsConnectedRef.current)) flash(`读取已删除列表失败：${errText(e)}`);
      });
  }, [flash]);

  const startupSeq = useRef(0);
  const workspaceTicket = useRef(0);
  const workspacePending = useRef(false);
  const workspaceComplete = useRef(false);
  const loadWorkspaces = useCallback((startup = false) => {
    const ticket = ++workspaceTicket.current;
    workspacePending.current = true;
    api.workspaces().then(w => {
      if (ticket !== workspaceTicket.current) return;
      workspaceComplete.current = true;
      setWsState(w);
      setWsLoaded(true);
    }, e => {
      if (ticket !== workspaceTicket.current || authLostRef.current) return;
      // 只有实际断线才会在重连时补拉，HTTP 错误类型不能代替连接状态。
      if (!startup && !wsConnectedRef.current) return;
      if (!workspaceComplete.current) setFatal(errText(e));
      else flash(`读取工作空间失败：${errText(e)}`);
    }).finally(() => {
      if (ticket === workspaceTicket.current) workspacePending.current = false;
    });
  }, [flash]);
  const writeWorkspace = useCallback((next: Parameters<typeof setWsState>[0]) => {
    setWsState(next);
    // 局部写入不能代替首份完整列表，也不能丢掉在途刷新中的其他目录。
    if (!workspaceComplete.current || workspacePending.current) loadWorkspaces();
  }, [loadWorkspaces]);
  // 首屏并发启动：bootstrap / workspaces / pins / deleted / WebSocket 同时发起；
  // 若本地记着上次会话，同时预拉该会话的列表与 history，消除串行等待链
  useEffect(() => {
    const seq = ++startupSeq.current;
    let cancelled = false;
    const releaseSocket = startSocket();
    const last = readLastSession();
    if (last && !last.draft) {
      api.prefetchHistory(last.id, last.cwd);
    }
    if (last?.cwd) {
      preloadedCwdRef.current = last.cwd;
      void loadSessions(last.cwd);
    }
    api.bootstrap()
      .then((b) => {
        if (cancelled || seq !== startupSeq.current || authLostRef.current) return;
        if (b.httpsUrl) void upgradeToHttps(b.httpsUrl);
        const savedEngine = rememberedDraftEngine(b);
        setDraftEngine(savedEngine);
        setBoot(b);
        setAuthCycle((n) => n + 1);
        if (!selRef.current) {
          setConfig(usesAccountCatalog(savedEngine) ? b.defaults : engineDraftConfig(savedEngine));
        }
      })
      .catch((e) => {
        if (cancelled || seq !== startupSeq.current || authLostRef.current) return;
        setFatal(errText(e));
      });
    loadWorkspaces(true);
    loadPins();
    loadDeleted();
    return () => {
      cancelled = true;
      ++workspaceTicket.current;
      accountStore.clear();
      releaseSocket();
    };
  }, [loadSessions, loadPins, loadDeleted, loadWorkspaces]);

  useEffect(() => {
    if (!cwd) return;
    if (preloadedCwdRef.current && samePath(preloadedCwdRef.current, cwd)) {
      preloadedCwdRef.current = null;
      if (preloaded(cwd)) return;
    }
    void loadSessions(cwd);
  }, [cwd, loadSessions, preloaded]);

  // 工作空间列表变化（启动读完、新增）后，把其余工作空间的会话也读进来
  const wsPaths = wsState.list.map((w) => w.path).join('\n');
  useEffect(() => {
    for (const w of wsListRef.current) {
      if (samePath(w.path, cwdRef.current)) continue;
      if (preloadedCwdRef.current && samePath(preloadedCwdRef.current, w.path)) {
        preloadedCwdRef.current = null;
        if (preloaded(w.path)) continue;
      }
      if (!preloaded(w.path)) void loadSessions(w.path);
    }
  }, [wsPaths, loadSessions, preloaded]);

  // 协同工作空间：启动空闲后问一次服务端（老版本服务端没有这个接口，静默）；不在列表里时单独读它的会话
  useEffect(() => {
    if (!boot) return;
    let cancelled = false;
    const cancelIdle = scheduleIdle(() => {
      api.collabInfo().then((i) => { if (!cancelled) setCollabDir(i.workspace); }, () => {});
    }, { delayMs: 800, timeoutMs: 3000 });
    return () => { cancelled = true; cancelIdle(); };
  }, [boot]);
  useEffect(() => {
    if (!collabDir || samePath(collabDir, cwdRef.current) || wsListRef.current.some((w) => samePath(w.path, collabDir))) return;
    if (!preloaded(collabDir)) void loadSessions(collabDir);
  }, [collabDir, wsPaths, loadSessions, preloaded]);

  // Skill 优化阶段会话：启动空闲后读一次，之后随阶段目录的会话变化与侧栏刷新重读（老版本服务端没有这个接口，静默）
  useEffect(() => {
    if (!boot) return;
    return scheduleIdle(loadStageSessions, { delayMs: 900, timeoutMs: 3500 });
  }, [boot, loadStageSessions]);

  // 分支跟着「打开的会话」走（置顶里别的工作空间的会话也要显示它自己的分支）
  useEffect(() => {
    setBranch(null);
    if (selCwd) api.git(selCwd).then((r) => setBranch(r.branch)).catch(() => setBranch(null));
  }, [selCwd]);

  const refreshSidebar = useCallback(() => {
    resetRequests();
    loadWorkspaces();
    loadSessions(cwdRef.current);
    for (const w of wsListRef.current) if (!samePath(w.path, cwdRef.current)) loadSessions(w.path);
    const cd = collabDirRef.current;
    if (cd && !samePath(cd, cwdRef.current) && !wsListRef.current.some((w) => samePath(w.path, cd))) loadSessions(cd);
    loadStageSessions();
    loadPins();
    loadDeleted();
  }, [resetRequests, loadWorkspaces, loadSessions, loadPins, loadDeleted, loadStageSessions]);

  const [reconnectEpoch, setReconnectEpoch] = useState(0);
  const engineConfigure = useSessionConfigure({
    isCurrent: (id) => selRef.current?.id === id,
    publish: (id, actual) => {
      configs.current.set(id, { ...actual });
      if (selRef.current?.id === id) setConfig({ ...actual });
      patchSummary(id, { config: { ...actual } });
    },
    restore: (id, setting) => {
      const known = configs.current.get(id);
      if (known) configs.current.set(id, { ...known, ...setting });
      if (selRef.current?.id === id) setConfig((c) => ({ ...c, ...setting }));
    },
    notify: (message, failed) => flash(message, failed ? 'danger' : undefined),
  });

  // 全局消息：会话列表刷新（任何工作空间的变化都可能影响置顶里的行）、侧栏整体刷新、账号切换、错误提示
  useEffect(() => socket.on((m) => {
    if (m.t === 'session.focus') {
      // Chrome 扩展的 AI 搜索新建了会话：切过去（会话建在默认协作工作空间，列表可能还没刷新到它）
      selectSessionRef.current(m.sessionId, m.cwd ?? collabDirRef.current ?? undefined, 'auto');
      return;
    }
    if (m.t === 'sessions.changed') {
      const result = receive(m);
      if (result === 'old') return;
      if (result === 'reset') return refreshSidebar();
      const scopes = new Set(m.scopes);
      if (scopes.size === 4) return refreshSidebar();
      for (const dir of new Map(m.dirs.map(d => [pathKey(d), d])).values()) {
        if (samePath(dir, cwd) || wsListRef.current.some(w => samePath(w.path, dir)) || samePath(dir, collabDirRef.current)) {
          void loadSessions(dir);
        } else if (pins.some(p => samePath(p.cwd, dir))) scopes.add('pins');
        if (isStageDir(dir)) scopes.add('stage');
      }
      if (scopes.has('pins')) void loadPins();
      if (scopes.has('stage')) loadStageSessions();
      if (scopes.has('deleted')) loadDeleted();
      if (scopes.has('workspaces')) loadWorkspaces();
    } else if (m.t === 'account-switch') {
      // 单会话换账号完成：先就地改会话行的账号（模型菜单 / 映射 / 计费都按它走），随后的完整摘要再从服务端对齐
      if (m.state === 'done' && m.sessionId !== '*' && m.to) {
        patchSummary(m.sessionId, { account: m.to, accountMissing: false, accountSwitching: null });
      }
    } else if (m.t === 'session.config') {
      engineConfigure.push(m.sessionId, m.config, m.revision ?? 0);
    } else if (m.t === 'agy.changed' || m.t === 'codex.changed' || m.t === 'codebuddy.changed' || m.t === 'dsh.changed' || m.t === 'pi.changed' || m.t === 'kirocli.changed') {
      // 旧族级通知只作委派模型失效信号。账号由 accounts.delta 维护，委派路由由 subagents.changed 对齐。
      delegateEpoch.current += 1;
      setDelegateModels({});
    } else if (m.t === 'translate.state') {
      // 翻译子代理状态（预热中 / 就绪 / 翻译中 / 出错）：转给右侧「翻译」小节
      window.dispatchEvent(new CustomEvent('cosyee:translate-state', { detail: m.state }));
    } else if (m.t === 'drain.state') {
      setDrainState(normalizeDrainState(m.state));
    } else if (m.t === 'error') flash(m.message);
  }), [cwd, pins, receive, loadSessions, loadPins, loadStageSessions, loadDeleted, loadWorkspaces, refreshSidebar, flash, patchSummary, engineConfigure.push]);

  // 断线重连（后端重启、电脑休眠唤醒等）：断线期间错过的列表变化与子代理可用性全部重读；
  // 服务端只在 active 时给新连接补发 drain.state，重连后先重置为 idle
  useEffect(() => socket.onReconnect(() => {
    setDrainState(IDLE_DRAIN_STATE);
    ctxAutoTried.current = null;
    refreshSidebar();
    setReconnectEpoch((n) => n + 1);
  }), [refreshSidebar]);

  // WebSocket 连接状态（断线时在界面上提示，避免消息默默排队、用户以为发不了；断线后排空横幅由断线提示接管）
  useEffect(() => socket.onConnChange((connected) => {
    wsConnectedRef.current = connected;
    setConnection(prev => ({ connected, everConnected: connected || prev.everConnected }));
    if (!connected) setDrainState(IDLE_DRAIN_STATE);
    // 重连先走 refreshSidebar，首次连上则只补尚未取得的列表。
    else if (!workspaceComplete.current && !workspacePending.current && !authLostRef.current) loadWorkspaces();
  }), [loadWorkspaces]);

  // ───────────── 当前会话派生数据 ─────────────

  const turns = view?.conv.turns ?? NO_TURNS;
  // 会话开头的系统提示词入口：换会话重新拉；轮数或最后一轮状态变了也重拉（新一轮可能带来新版本）
  const loadSysPrompt = useCallback(
    () => (sel ? api.systemPrompt(sel.id, sel.cwd) : Promise.reject(new Error('no session'))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sel?.id, sel?.cwd],
  );
  const sysPromptKey = `${turns.length}:${turns[turns.length - 1]?.status ?? ''}`;
  // 会话流里真正显示的轮：本地命令（/compact、/model 等）整轮不渲染，判断「空会话」也按这个数
  const shownTurns = useMemo(() => turns.filter((t) => !isHiddenTurn(t)), [turns]);
  // 加载会话：骨架屏 → 骨架淡出、内容逐块浮现
  const skeleton = useFlowSkeleton(!!view?.loading);
  const meta = view?.conv.meta;
  // 切换会话：新会话加载期间，旧对话留在原位淡出（不先闪成空白）；新内容到了再整体换上、逐块浮现
  const lastFlow = useRef<{ key: string; turns: typeof turns; meta: typeof meta } | null>(null);
  if (view && !view.loading && !view.loadError) lastFlow.current = shownTurns.length > 0 ? { key: view.id, turns, meta } : null;
  const heldFlow = view?.loading && motionOK() ? lastFlow.current : null;
  // 未发过消息的新会话草稿与刚打开的历史会话不会收到 system/init，用探测进程采到的 context.skills / slashCommands 兜底
  const ctxSkills = useMemo(
    () => (view?.context?.skills ? view.context.skills.filter((s) => s.mode !== 'off').map((s) => s.name) : []),
    [view?.context?.skills],
  );
  const rawSlashCommands = meta?.slashCommands?.length
    ? meta.slashCommands
    : view?.context?.slashCommands?.length
      ? view.context.slashCommands
      : lastMeta.current.slash;
  const skills = meta?.skills?.length
    ? meta.skills
    : ctxSkills.length
      ? ctxSkills
      : lastMeta.current.skills;
  if (rawSlashCommands.length) lastMeta.current.slash = rawSlashCommands;
  // 页面自己提供的 /evolve 补进斜杠菜单（发出前改写成 /cosyee:evolve，见 onSend）
  const slashCommands = useMemo(() => withLocalCommands(rawSlashCommands), [rawSlashCommands]);
  if (skills.length) lastMeta.current.skills = skills;
  const running = view?.status === 'running' || view?.status === 'starting';
  const current = sel ? findSession(sel.id) ?? null : null;
  const draftId = sel && isDraft(sel) ? sel.id : null;
  const engine = !sel || draftId ? draftEngine
    : current?.engine ?? current?.config?.engine ?? configs.current.get(sel.id)?.engine ?? DEFAULT_MAIN_ENGINE;
  const engineInfo = MAIN_ENGINES[engine];
  const accountCatalog = engineInfo.model.mode === 'account';
  const implicitAccount = 'implicitHostDefault' in engineInfo;
  const { bindDraft } = engineInfo.ui;
  const featureControl = useFeatures(!!boot);
  const engineCatalog = useEngineCatalog(!!boot).data;
  const engineSession = useEngineSession(boot ? activeSessionId ?? undefined : undefined);
  const engineView = engineSession.data;
  // 回合结束后重读会话：出口、能力可能在运行中变化，新会话也要等首条消息后才有记录
  const reloadEngineSession = engineSession.reload;
  const { key: mcpRefreshKey, touch: touchMcp } = useMcpRefreshKey(activeSessionId, running,
    view?.id === activeSessionId ? view?.conv.meta.mcpServers : undefined);
  const engineRun = useRef({ id: activeSessionId, running });
  useEffect(() => {
    const last = engineRun.current;
    engineRun.current = { id: activeSessionId, running };
    if (last.id === activeSessionId && last.running && !running) reloadEngineSession();
  }, [activeSessionId, running, reloadEngineSession]);
  /** 工作空间列表里实际显示的会话（已置顶的在「置顶」里） */
  const readListed = useCallback((dir: string, pinned: SessionSummary[]) =>
    excludeHidden(excludePinned(readSessions(dir), pinned)), [readSessions]);
  const selId = sel?.id ?? null;

  // ───────────── 工作空间与会话切换 ─────────────

  /** 新会话输入框里换工作空间：停在这个工作空间的空白新会话上（不去打开它的某个旧会话） */
  const selectWorkspace = useCallback((path: string) => {
    cancelStage();
    api.setCurrentWorkspace(path)
      .then(() => {
        autoPick.current = false;
        writeWorkspace((w) => ({ ...w, current: path }));
        setSel(draftSel(path));
        setOpenSub(null);
      })
      .catch((e) => flash(errText(e)));
  }, [flash, cancelStage, writeWorkspace, setSel]);

  const openFolder = useCallback(() => {
    const picked: Promise<{ workspace: Workspace | null }> = window.cosyeeDesktop?.pick
      ? window.cosyeeDesktop.pick('folders', '选择工作空间文件夹', '').then(
          ([dir]): Promise<{ workspace: Workspace | null }> | { workspace: null } =>
            dir ? api.openWorkspace(dir) : { workspace: null })
      : remote
      ? askPaths('folder', '打开文件夹').then(([dir]): Promise<{ workspace: Workspace | null }> | { workspace: null } =>
          dir ? api.openWorkspace(dir) : { workspace: null })
      : api.pickWorkspace();
    picked
      .then(({ workspace }) => {
        if (!workspace) return;
        cancelStage();
        autoPick.current = false;
        writeWorkspace((w) => ({
          current: workspace.path,
          list: w.list.some((x) => samePath(x.path, workspace.path)) ? w.list : [...w.list, workspace],
        }));
        setSel(draftSel(workspace.path)); // 新打开的文件夹：直接进入它的新会话
      })
      .catch((e) => flash(`打开文件夹失败：${errText(e)}`));
  }, [flash, remote, askPaths, cancelStage, writeWorkspace, setSel]);

  // 阶段显示期间只更新返回目标，不预取、不标已读、不改当前配置。
  const replaceOuter = useCallback((replacement: OuterTarget) => {
    const stage = stageViewRef.current;
    if (!stage) return false;
    setStageView({ ...stage, prev: { ...stage.prev, replacement } });
    return true;
  }, [stageViewRef, setStageView]);

  /** dirHint：列表里还没有这个会话时用它的工作目录（刚分支出来的会话，侧栏可能还没刷新到） */
  const selectSession = useCallback((id: string, dirHint?: string, source: 'user' | 'auto' | 'outer' = 'user') => {
    // 会话可能来自当前工作空间的列表，也可能来自「置顶」（任何工作空间）
    const hit = readSummary(id);
    const dir = hit?.cwd ?? dirHint ?? cwd;
    if (!dir) return;
    if (source === 'outer' && replaceOuter({ id, cwd: dir })) return;
    // 切换会话：点击当下就发首页或增量校验请求，不等渲染提交 + useSessionStream 的 effect（useSessionStream 首次读取时复用）
    // 首条消息没发出去的会话没有记录可读，按草稿打开；本页刚又发出过的以本页为准
    const draft = !!hit?.draft && !sentIds.current.has(id);
    const next = { id, cwd: dir, fresh: draft };
    const nextConfig = configs.current.get(id) ?? resolveSessionConfig(hit, boot?.defaults ?? FALLBACK_CONFIG);
    if (id !== selRef.current?.id && !draft) api.prefetchHistory(id, dir, getHistory(dir, id)?.version);
    if (source === 'user') cancelStage();
    setSel(next, source);
    selecting.current = true;
    setOpenSub(null);
    setConfig(nextConfig);
    if (draft && !returnedDrafts.current.has(id)) {
      // 刷新页面后内存里没有当时的选择，用服务端记下的
      configs.current.set(id, nextConfig);
      returnedDrafts.current.set(id, { engine: hit?.engine ?? DEFAULT_MAIN_ENGINE, ...(hit?.account ? { account: hit.account } : {}) });
    }
    const undo = hit?.dot === 'unread' ? optimistic(id, 'dot', null) : undefined;
    api.viewed(id, dir).catch(() => undo?.());
  }, [cwd, boot, readSummary, optimistic, cancelStage, replaceOuter, selRef, setSel, setConfig]);

  const openDraft = useCallback((targetDir?: string | null) => {
    autoPick.current = false;
    const dir = cwdRef.current;
    // 已经停在空白的新会话上：沿用它（不再多起一个探测进程）；否则在当前打开的会话所属的工作空间里新建（没有打开会话就用当前工作空间）；
    // 会话目录不是已打开的工作空间（委派 / 跨机协作指定的目录）时也用当前工作空间
    const s = selRef.current;
    const d = targetDir === undefined ? draftDir(s?.cwd ?? dir, wsListRef.current, dir) : targetDir;
    const next = targetDir === undefined && s && isDraft(s) ? s : d ? draftSel(d) : null;
    const nextEngine = rememberedDraftEngine(boot);
    const c = configRef.current;
    const nextConfig = usesAccountCatalog(nextEngine) ? (boot?.defaults ?? FALLBACK_CONFIG)
      : (c.engine === nextEngine ? c : engineDraftConfig(nextEngine));
    setSel(next);
    setOpenSub(null);
    setDraftEngine(nextEngine);
    if (draftEngine !== nextEngine) {
      setDraftAcct(null);
      draftInitRef.current = null;
    }
    setConfig(nextConfig);
    setDraftEpoch((n) => n + 1); // 沿用同一个草稿时也重新选回账号记忆的模型
  }, [boot, draftEngine, selRef, configRef, setSel, setConfig]);
  const newSession = useCallback(() => {
    cancelStage();
    openDraft();
  }, [cancelStage, openDraft]);

  // 自我优化：达阈值圆点 / 轻提示来自服务端推送；面板里发起优化、跳转会话都走已有的新建 / 切换会话
  const evolveFeed = useEvolveFeed();
  const [evolveOpen, setEvolveOpen] = useState<{ target: string | null; tab?: import('../ui/evolve/model').EvolveTab; nonce: number } | null>(null);
  const openEvolve = useCallback((target: string | null = null, tab?: import('../ui/evolve/model').EvolveTab) => {
    setEvolveOpen((prev) => ({ target, tab, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);
  const [manage, closeManage] = useManageRequest(accountIdentity);
  const openNetwork = useCallback(() => openManage({ initialTab: 'vm' }), []);
  // 引擎打不开时的「查看运行位置」：露出右侧栏，再由「运行设置」小节自己展开并滚到位
  const [placementLocate, setPlacementLocate] = useState(false);
  const placementLocated = useCallback(() => setPlacementLocate(false), []);
  useEffect(() => {
    const open = () => {
      if (narrow) setDrawer('right');
      else setCtxCollapsed(false);
      setPlacementLocate(true);
    };
    window.addEventListener(PLACEMENT_OPEN_EVENT, open);
    return () => window.removeEventListener(PLACEMENT_OPEN_EVENT, open);
  }, [narrow]);
  const toggleEvolve = useCallback(async (enabled: boolean) => {
    try {
      await evolveFeed.setEnabled(enabled);
    } catch (e) {
      flash(`设置自我优化失败：${errText(e)}`);
    }
  }, [evolveFeed.setEnabled, flash]);
  const jumpToSession = useCallback((id: string): boolean => {
    const hit = readSummary(id);
    if (!hit) return false;
    selectSession(id);
    if (narrow) closeDrawer();
    return true;
  }, [readSummary, selectSession, narrow, closeDrawer]);

  /** 面板开着、右栏接上阶段会话期间盖在主界面上的静态背景副本；撤掉它的函数 */
  const unfreezeShell = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (evolveOpen) return;
    unfreezeShell.current?.();
    unfreezeShell.current = null;
  }, [evolveOpen]);
  useEffect(() => () => unfreezeShell.current?.(), []);

  /** 进入阶段对话前的会话与布局（只取最外层：dock ↔ full 来回切换时沿用第一次的） */
  const stagePrev = useCallback((cur: { prev: NonNullable<typeof stageView>['prev'] } | null) =>
    cur?.prev ?? { sel: selRef.current, collapsed, ctxCollapsed, config: configRef.current, evolveOpen },
  [collapsed, ctxCollapsed, configRef, evolveOpen, selRef]);

  /**
   * 切到阶段会话。mode=dock：面板保持打开，会话列渲染进 Skill 页右栏；mode=full（最大化）：关面板，主界面正常打开，
   * reopen 记下「返回自我优化」时重开面板落在哪个 skill。dirHint 缺省时向服务端问会话所在目录。
   */
  const enterStage = useCallback((id: string, dirHint: string | null, mode: 'dock' | 'full', reopen?: string | null) => {
    cancelStage();
    const apply = (dir: string, summary: SessionSummary | null) => {
      const prev = stageViewRef.current;
      if (prev?.sessionId !== id || prev.mode !== mode) {
        const p = stagePrev(prev);
        const evo = mode === 'full' && reopen !== undefined
          ? { target: reopen, tab: 'skills' as const, nonce: (p.evolveOpen?.nonce ?? 0) + 1 }
          : p.evolveOpen;
        setStageView({ sessionId: id, cwd: dir, mode, prev: { ...p, evolveOpen: evo } });
      }
      if (selRef.current?.id !== id) {
        setOpenSub(null);
        setQuotes([]);
        setSel({ id, cwd: dir, fresh: false });
        setConfig(configs.current.get(id) ?? resolveSessionConfig(summary, boot?.defaults ?? FALLBACK_CONFIG));
      }
      if (mode === 'full') {
        setEvolveOpen(null);
        setDrawer(null);
      }
    };
    if (dirHint) {
      apply(dirHint, readSummary(id) ?? null);
      return;
    }
    loadStage(id, apply).catch(e => flash(`打不开阶段对话：${errText(e)}`));
  }, [stagePrev, readSummary, loadStage, cancelStage, boot, flash, stageViewRef, selRef, setStageView, setSel, setConfig]);

  /** 恢复进入阶段对话前的会话与配置；reopen=true 时连面板一起恢复（最大化后点「返回自我优化」） */
  const restoreStagePrev = useCallback((reopen: boolean) => {
    const p = stageViewRef.current?.prev;
    if (!p) return;
    setStageView(null);
    const target = p.replacement;
    if (target === undefined) {
      setSel(p.sel, 'auto');
      // 只接受外层会话自己的新配置；阶段改过的全局默认不参与恢复。
      setConfig((p.sel && configs.current.get(p.sel.id)) ?? p.config);
    } else if (target?.id) selectSession(target.id, target.cwd, 'auto');
    else openDraft(target?.cwd ?? null);
    if (reopen) setEvolveOpen(p.evolveOpen);
    setOpenSub(null);
    setQuotes([]);
  }, [stageViewRef, setStageView, setSel, setConfig, selectSession, openDraft]);

  /** Skill 页右栏要显示的阶段会话变了（换 skill / 换阶段 / 刚开始一个阶段）；null = 没有可显示的，退回原会话 */
  const dockStage = useCallback((ref: { sessionId: string; cwd: string | null } | null) => {
    if (ref) {
      // 面板是浮窗：切到阶段会话前先把背景冻住，关面板（或最大化）时才撤掉，后面的侧栏、会话流不跟着变
      if (!unfreezeShell.current && selRef.current?.id !== ref.sessionId) unfreezeShell.current = freezeShell();
      enterStage(ref.sessionId, ref.cwd, 'dock');
      return;
    }
    cancelStage();
    // 最大化时面板卸载不能把刚打开的会话退掉。
    if (stageViewRef.current?.mode === 'dock') restoreStagePrev(false);
  }, [enterStage, restoreStagePrev, cancelStage, stageViewRef, selRef]);

  /** 最大化：关面板，主界面正常打开这个阶段会话（面板里的「最大化」与历史抽屉「展开」都走这里） */
  const openStageSession = useCallback((id: string, dirHint: string | null, target?: string | null) => {
    enterStage(id, dirHint, 'full', target ?? evolveOpen?.target ?? null);
  }, [enterStage, evolveOpen]);

  /** 关面板：右栏嵌着阶段对话时，主界面退回进入前的会话 */
  const closeEvolve = useCallback(() => {
    setEvolveOpen(null);
    dockStage(null);
  }, [dockStage]);

  /** 退出最大化的阶段对话（顶栏「返回自我优化」）：恢复进入前的会话，并重开面板 */
  const closeStageSession = useCallback(() => {
    cancelStage();
    restoreStagePrev(true);
  }, [restoreStagePrev, cancelStage]);

  // 记下打开的会话，刷新 / 重开页面后回到它（草稿只记工作空间）；阶段对话是隐藏会话，不记，免得重启后进来找不到
  useEffect(() => {
    if (sel && !stageView) saveLastSession({ id: sel.id, cwd: sel.cwd, draft: isDraft(sel) });
  }, [sel, stageView]); // eslint-disable-line react-hooks/exhaustive-deps

  // 启动时：先回到上次打开的会话；它已不存在（被删、工作空间已移除）时，有置顶就打开第一个置顶会话
  // （置顶可来自任何工作空间，先切到它所属的工作空间）；都没有走下面的老逻辑。
  // 只在启动时做一次；之后用户主动切换工作空间仍打开该工作空间列表里的第一个
  const startupPick = useRef(true);
  const selectSessionRef = useRef(selectSession);
  selectSessionRef.current = selectSession;
  // 启动异步核对结束时再判断，用户可能已经选中普通会话或打开了阶段。
  const pickStartup = useCallback((dir: string, id?: string) => {
    if (outerSession()) return;
    autoPick.current = false;
    if (id) selectSessionRef.current(id, dir, 'outer');
    else if (!replaceOuter({ cwd: dir })) setSel(draftSel(dir));
  }, [outerSession, replaceOuter, setSel]);
  useEffect(() => {
    if (!startupPick.current || !boot || !pinsLoaded || !wsLoaded) return;
    startupPick.current = false;
    const finish = () => setStartupDone(true);
    if (outerSession()) return finish();
    const openFirstPin = () => {
      const first = readPins().find((p) => !p.hidden);
      if (!first) return finish();
      if (samePath(first.cwd, workspaceRef.current.current)) {
        pickStartup(first.cwd, first.id);
        return finish();
      }
      const settle = (changed: boolean) => {
        if (outerSession()) return finish();
        const next = readPins().find(p => !p.hidden);
        if (!next) return finish(); // 置顶已清空，交给当前目录的自动选择
        if (!samePath(next.cwd, first.cwd)) return openFirstPin();
        if (changed) writeWorkspace((w) => ({
          current: next.cwd,
          list: w.list.some(x => samePath(x.path, next.cwd)) ? w.list : [...w.list, { path: next.cwd, name: next.cwd.split(/[\\/]/).filter(Boolean).pop() ?? next.cwd }],
        }));
        pickStartup(next.cwd, next.id);
        finish();
      };
      // 工作空间已不在列表里时，只打开会话，不改当前工作空间。
      void api.setCurrentWorkspace(first.cwd).then(() => settle(true), () => settle(false));
    };
    const last = readLastSession();
    if (!last) return openFirstPin();
    const pinned = readPins().find((p) => p.id === last.id);
    if (pinned) {
      pickStartup(pinned.cwd, pinned.id);
      return finish();
    }
    const knownDir = () => samePath(last.cwd, workspaceRef.current.current) || workspaceRef.current.list.some(w => samePath(w.path, last.cwd));
    if (!knownDir()) return openFirstPin();
    if (last.draft) {
      pickStartup(last.cwd);
      return finish();
    }
    const selectHit = () => {
      if (outerSession()) return finish();
      const latest = readSessions(last.cwd).find(s => s.id === last.id);
      if (!latest || !knownDir()) return openFirstPin();
      pickStartup(latest.cwd, latest.id);
      finish();
    };
    // 目录连续重拉时跟到最新请求结束，再从摘要索引和置顶读取目标。
    void verifySession(last.cwd, last.id).then(selectHit);
  }, [boot, pinsLoaded, wsLoaded, cwd, wsState.list, verifySession, outerSession, pickStartup, writeWorkspace, readPins, readSessions, workspaceRef]);

  // 启动 / 切换工作空间后，列表加载完且没有选中会话时，自动打开列表（显示顺序）里的第一个
  useEffect(() => {
    if (!startupDone || !autoPick.current || !cwd || !samePath(sessionsFor.current, cwd)) return; // 列表还没为当前工作空间加载完
    autoPick.current = false; // 每次只尝试一次（空列表也算），之后不再抢用户的选择
    const first = readListed(cwd, readPins())[0];
    pickStartup(first?.cwd ?? cwd, first?.id);
  }, [sessions, pins, cwd, readListed, readPins, pickStartup, startupDone]);

  // ───────────── 发送、中断、配置 ─────────────

  // startInNewSession 和 onConfigChange 在模型列表之前定义，共用当前模型对应的账号。
  const modelAccountRef = useRef<string | null>(null);
  const modelListRef = useRef<readonly ModelListItem[] | null | undefined>(null);
  // 新会话底栏选的执行账号：按草稿会话 id 记，换了草稿就不算数
  const [draftAcct, setDraftAcct, draftAcctRef] = useCommittedState<{ id: string; account: string } | null>(null);
  /** 新建会话次数（沿用同一草稿 id 时也变），让草稿重新选回账号记忆的模型 */
  const [draftEpoch, setDraftEpoch] = useState(0);

  const rejectedSends = useRef(createRejectedSends());
  /** 首条消息被拒后会话退回草稿；sentIds 是 ref，改了要主动重渲染 */
  const [, bumpRejected] = useState(0);
  /** 退回草稿的会话当时用的引擎和账号；配置在 configs 里。再次发送或用户改选后移除 */
  const returnedDrafts = useRef(new Map<string, { engine: EngineId; account?: string }>());
  const beforeExecution = useCallback((sessionId: string, unsent?: string) => {
    const stayed = watchSelection(sessionId);
    return executionGate(sessionId, () => stayed() ? sessionId : null, ok => {
      if (unsent) draftWrites.restore(sessionId, unsent, 'append');
      if (!ok && stayed()) flash('配置未成功，消息尚未发送，请核对配置后重试', 'danger');
    });
  }, [flash, watchSelection, draftWrites]);
  /** 向指定会话发一条消息（sendText 与 startInNewSession 共用，避免 setSel 后闭包仍持有旧会话） */
  const dispatchSend = useCallback(function dispatch(
    target: { id: string; cwd: string; isNew: boolean; config: SessionConfig; hidden?: boolean; account?: string },
    text: string,
    mode?: QueueMode,
    replyTo?: ReplySource[],
    /** 输入框原文：给了才会在服务端明确拒发时恢复 */
    original?: string,
    immediate = false,
  ): string | undefined {
    if (authLostRef.current) return undefined;
    const waiting = !target.isNew && beforeExecution(target.id, original ?? text);
    if (waiting) {
      void waiting.then(ok => { if (ok) dispatch({ ...target, config: configs.current.get(target.id) ?? target.config }, text, mode, replyTo, original, immediate); });
      return;
    }
    const cfg = target.config;
    // 新会话底栏选了账号：首条消息带上，服务端把新会话固定到该账号
    const pick = draftAcctRef.current;
    const picked = target.isNew && pick?.id === target.id ? pick.account : undefined;
    const account = target.account ?? picked;
    if (picked) setDraftAcct(null);
    returnedDrafts.current.delete(target.id);
    // 任何方式发出消息，立刻停止正在进行的朗读（含手动朗读）并清空队列
    const selected = selRef.current?.id === target.id;
    if (selected) call.onUserTextSent();
    sentIds.current.add(target.id);
    if (target.isNew) forgetNewDraftId(target.id); // 发出后不再作为该工作空间的新会话沿用
    if (selected && !target.hidden && !stageViewRef.current) saveLastSession({ id: target.id, cwd: target.cwd, draft: false }); // 草稿发出首条消息后就是真会话了
    configs.current.set(target.id, cfg); // 这个会话此刻显示的配置就是实际执行的配置
    // 消息 id 由前端生成：CLI 以它作为 user 消息的 uuid，也是之后 rewind / 撤回 / 立即发送的目标
    const msgId = uuid();
    const hasReplyTo = !!replyTo && replyTo.length > 0;
    if (original && !target.hidden) {
      rejectedSends.current.record({ sessionId: target.id, id: msgId, text: original, cwd: target.cwd, config: cfg, ...(account ? { account } : {}) });
    }
    socket.send({
      t: 'send',
      sessionId: target.id,
      cwd: target.cwd,
      isNew: target.isNew,
      text,
      ...(target.isNew ? { config: cfg } : {}),
      id: msgId,
      ...(mode ? { mode } : {}),
      ...(hasReplyTo ? { replyTo } : {}),
      ...(account ? { account } : {}),
    });
    if (hasReplyTo) {
      patch((v) => {
        if (v.id === target.id) v.replies = { ...v.replies, [msgId]: replyTo };
      });
    }
    if (immediate) socket.send({ t: 'queue.sendNow', sessionId: target.id, id: msgId });
    return msgId;
  }, [patch, beforeExecution, selRef, stageViewRef, draftAcctRef, setDraftAcct]);

  // 回调属于渲染它的输入框。选择已切走时只能读该会话的记录，不能借用新页面的配置。
  const ownerConfig = useCallback(() => selRef.current?.id === sel?.id ? configRef.current
    : (sel && configs.current.get(sel.id)) ?? config, [sel, config, selRef, configRef]);

  /** mode 只在执行中有意义：next=插话（并入当前这一轮），later=排队（这一轮结束后再发）；空闲时后端一律立即开始新一轮 */
  const sendText = useCallback((text: string, mode?: QueueMode, source?:
    | { kind: 'composer'; original: string; replyTo?: ReplySource[]; adoptedId?: string }
    | { kind: 'call'; immediate: boolean }): string | undefined => {
    if (!selCwd) return undefined;
    const composer = source?.kind === 'composer' ? source : undefined;
    const adoptedId = composer?.adoptedId;
    const cfg = (adoptedId && configs.current.get(adoptedId)) || ownerConfig();
    let id = adoptedId ?? sel?.id;
    let isNew = false;
    if (!id) {
      id = uuid();
      isNew = true;
      if (!selRef.current) {
        if (composer) draftWrites.adopt(id);
        cancelStage();
        setSel({ id, cwd: selCwd, fresh: true });
      }
    } else if (sel?.fresh && !sentIds.current.has(id)) {
      isNew = true;
    }
    return dispatchSend({ id, cwd: selCwd, isNew, config: { ...cfg, engine: cfg.engine ?? engine } }, text, mode,
      composer?.replyTo, source?.kind === 'call' ? text : composer?.original, source?.kind === 'call' && source.immediate);
  }, [selCwd, sel, ownerConfig, engine, dispatchSend, cancelStage, selRef, setSel, draftWrites]);

  /**
   * 打开（或沿用同目录）空白新会话并直接发送首条消息；窄屏顺手收起抽屉。
   * 带 dir 时在该目录开新会话（「解决 bug」开在源码仓库）。不碰旧会话编辑器，保留旧会话草稿。
   */
  const startInNewSession = useCallback((text: string, dir?: string) => {
    if (authLostRef.current) return;
    if (!implicitAccount && !modelAccountRef.current) {
      flash('请先选择可用的执行账号');
      return;
    }
    if (!accountCatalog && (!config.model || (modelListRef.current && !modelListRef.current.some(m => m.value === config.model)))) {
      flash(!modelListRef.current ? '请先刷新模型列表' : modelListRef.current.length ? '请选择可用模型' : '该账号暂无可用模型');
      return;
    }
    runStartInNewSession({
      current: selRef.current,
      fallbackCwd: cwdRef.current,
      workspaces: wsListRef.current,
      isDraft,
      newId: uuid,
      defaultConfig: accountCatalog ? { ...(boot?.defaults ?? FALLBACK_CONFIG), engine }
        : { engine, model: config.model, effort: config.effort },
      setAutoPick: (v) => { autoPick.current = v; },
      setSel: next => { cancelStage(); setSel(next); },
      setOpenSub,
      setConfig,
      closeDrawer: narrow ? closeDrawer : undefined,
      send: (target, body) => { dispatchSend({ ...target, account: implicitAccount ? undefined : modelAccountRef.current ?? undefined }, rewriteEvolve(body), undefined, undefined, body); },
    }, text, dir);
  }, [boot, narrow, closeDrawer, dispatchSend, engine, implicitAccount, accountCatalog, config.model, config.effort, flash, cancelStage]);


  const promptRepliesRef = useRef<ReturnType<typeof createPromptReplyTracker> | null>(null);
  if (!promptRepliesRef.current) promptRepliesRef.current = createPromptReplyTracker((m) => socket.send(m), uuid);

  // 计划待审批（队首是计划卡）时，主输入框发出的内容就是「继续完善」的修改意见：`@"路径"`（文件 / 粘贴的图片）原样带上，模型自己去读
  const reviewPlanId = view?.prompts?.[0]?.kind === 'plan' ? view.prompts[0].id : undefined;
  // 意图确认卡待处理（队首）时，主输入框发出的内容 = 对理解的纠正
  const intentId = view?.prompts?.[0]?.kind === 'intent' ? view.prompts[0].id : undefined;
  // 倒计时暂停：compact 仍随输入框有字暂停；intent / plan 不再随打字暂停，卡内操作、划词回复和未发送引用会暂停
  const [composerEmpty, setComposerEmpty] = useState(true);
  const [selectionReplyOpen, setSelectionReplyOpen] = useState(false);
  const [promptCardHold, setPromptCardHold] = useState(false);
  const headPrompt = view?.prompts?.[0];
  const countdownId =
    headPrompt && (headPrompt.kind === 'intent' || headPrompt.kind === 'plan' || headPrompt.kind === 'compact') && headPrompt.seconds
      ? headPrompt.id
      : undefined;
  const wantHold = wantPromptAutoHold(headPrompt?.kind, composerEmpty, promptCardHold, quotes.length > 0, selectionReplyOpen);
  const sentHold = useRef<{ id: string; hold: boolean } | null>(null);
  useEffect(() => {
    if (!sel || !countdownId || headPrompt?.kind === 'question') return;
    const last = sentHold.current;
    const serverCardHeld = headPrompt?.kind === 'compact' ? !!headPrompt.held : (!!headPrompt?.held && !headPrompt?.paused);
    const current = last?.id === countdownId ? last.hold : serverCardHeld;
    if (current === wantHold) return;
    sentHold.current = { id: countdownId, hold: wantHold };
    socket.send({ t: 'prompt.hold', sessionId: sel.id, id: countdownId, hold: wantHold });
    // headPrompt.held 只在换卡时读一次初值，之后以本端发出的为准，避免和服务端回推互相打架
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel?.id, countdownId, wantHold]);
  const onPromptPauseToggle = useCallback((id: string, paused: boolean) => {
    if (!sel) return;
    socket.send({ t: 'prompt.hold', sessionId: sel.id, id, hold: paused, manual: true });
  }, [sel]);
  // 操作条上改倒计时时长：先存全局（以后的卡都用它），再让当前卡按新秒数从头计时
  const onPromptRetime = useCallback((prompt: InlinePrompt, seconds: number) => {
    if (!sel) return;
    const sessionId = sel.id;
    const patch = prompt.kind === 'intent' ? { intentSeconds: seconds } : { planSeconds: seconds };
    api.setPromptCountdown(patch).then(
      () => socket.send({ t: 'prompt.retime', sessionId, id: prompt.id, seconds }),
      (e: unknown) => console.warn('保存倒计时时长失败', e),
    );
  }, [sel]);
  const onSend = useCallback((text: string, _attachments: Attachment[], mode?: QueueMode, replyTo?: ReplySource[], adoptedId?: string) => {
    if (reviewPlanId && sel) {
      const feedback = text.trim();
      if (feedback) promptRepliesRef.current!.send(sel.id, reviewPlanId, { kind: 'revise', feedback });
      return undefined;
    }
    if (intentId && sel) {
      const correction = text.trim();
      if (correction) promptRepliesRef.current!.send(sel.id, intentId, { kind: 'intentCorrect', text: correction });
      return undefined;
    }
    return sendText(carrySketchEdits(current?.id, rewriteEvolve(text)), mode, { kind: 'composer', original: text, replyTo, adoptedId });
  }, [sendText, reviewPlanId, intentId, sel, current?.id]);

  const onQueueSendNow = useCallback(async (id: string) => {
    if (!sel) return;
    const pending = beforeExecution(sel.id);
    if (!pending || await pending) socket.send({ t: 'queue.sendNow', sessionId: sel.id, id });
  }, [sel, beforeExecution]);
  const onQueueCancel = useCallback((id: string) => {
    if (sel) socket.send({ t: 'queue.cancel', sessionId: sel.id, id });
  }, [sel]);

  /**
   * 双击 Esc 浮层里可回退的消息：有 userId 且不是 steering 的轮（CLI 的 rewind 列表不含插话）；
   * 会话流里没显示的本地命令轮（/compact、/model 等）也不列出
   */
  const rewindTargets = useMemo(
    () => shownTurns.filter((t) => t.userId && !t.steer && !t.local && !t.note).map((t) => ({ id: t.userId!, text: t.userText })),
    [shownTurns],
  );
  /** 进行中的 rewind 请求 id，用来对应 rewind.result */
  const rewindReq = useRef(new Map<string, { reqId: string; targetId: string }>());
  const onRewind = useCallback((targetId: string) => {
    if (!sel || !selCwd || rewindReq.current.has(sel.id)) return;
    const reqId = uuid();
    rewindReq.current.set(sel.id, { reqId, targetId });
    socket.send({ t: 'rewind', sessionId: sel.id, cwd: selCwd, config: ownerConfig(), targetId, reqId });
  }, [sel, selCwd, ownerConfig]);

  // 撤回 / 回退 / prompt.reply 的结果：把原文填回输入框
  const recoverText = useCallback((id: string, text: string, how?: 'append' | 'replace') => {
    draftWrites.restore(id, text, how);
  }, [draftWrites]);
  useEffect(() => socket.onConnChange(connected => {
    if (connected) return;
    const queued = socket.queuedRequestIds();
    rejectedSends.current.disconnect(queued);
    promptRepliesRef.current?.disconnect(queued);
    for (const [id, request] of rewindReq.current) if (!queued.has(request.reqId)) rewindReq.current.delete(id);
  }), []);
  // 非当前会话可能尚未在本页发送过，按它自己的快照补齐模式更新的基线。
  const applyMode = useCallback((m: Parameters<typeof applyServerMode>[0]) => {
    const id = m.sessionId;
    const selected = selRef.current?.id ?? null;
    if (id !== selected && !configs.current.has(id)) {
      const prev = stageViewRef.current?.prev;
      const row = readSummary(id);
      if (prev?.sel?.id === id) configs.current.set(id, prev.config);
      else if (row) configs.current.set(id, resolveSessionConfig(row, boot?.defaults ?? FALLBACK_CONFIG));
    }
    const next = applyServerMode(m, selected, configRef.current, configs.current);
    if (next) setConfig(next);
  }, [boot, readSummary, configRef, selRef, stageViewRef, setConfig]);
  const promptReplyConfigRef = useRef<{ id: string | null; onConfigChange: (c: SessionConfig) => void } | null>(null);
  useEffect(() => socket.on((m) => {
    const rejected = rejectedSends.current.handle(m);
    if (rejected) {
      let owner = rejected.sessionId;
      if (m.t === 'send.rejected' && m.retryNew) {
        // 会话还没开始：退回草稿，下次仍按新会话发送，并恢复当时选的引擎、账号、模型和强度
        const { sessionId, cwd: dir, account, config: cfg } = rejected;
        sentIds.current.delete(sessionId);
        const draft = newDraftId(dir, () => sessionId);
        const selected = selRef.current?.id === sessionId;
        if (selected || draft === sessionId) returnedDrafts.current.set(sessionId, { engine: cfg?.engine ?? DEFAULT_MAIN_ENGINE, ...(account ? { account } : {}) });
        if (selected) {
          saveLastSession({ id: sessionId, cwd: dir, draft: true });
          const cur = selRef.current;
          if (cur && !cur.fresh) setSel({ ...cur, fresh: true }, 'auto');
          bumpRejected((n) => n + 1);
        } else owner = draft;
      }
      recoverText(owner, rejected.text);
      return;
    }
    if (m.t === 'queue.cancelled') {
      if (m.ok) recoverText(m.sessionId, m.text ?? '', 'append');
      else if (m.sessionId === selRef.current?.id && !draftWrites.deleted(m.sessionId)) flash('这条消息已经开始执行，无法撤回');
    } else if (m.t === 'rewind.result') {
      const request = rewindReq.current.get(m.sessionId);
      if (!request || m.reqId !== request.reqId || m.targetId !== request.targetId) return;
      rewindReq.current.delete(m.sessionId);
      if (m.ok) {
        patch((v) => { if (v.id === m.sessionId) v.conv = rewindTo(v.conv, m.targetId); });
        recoverText(m.sessionId, m.prefillText ?? '', 'replace');
      } else if (m.sessionId === selRef.current?.id) {
        flash(`回退失败：${m.error ?? '未知原因'}`);
      }
    } else if (m.t === 'mode') {
      applyMode(m);
    } else if (m.t === 'prompt.reply.result') {
      promptRepliesRef.current?.handleResult(m, {
        currentSessionId: () => selRef.current?.id ?? null,
        onApproveOk: (sessionId, isCurrent) => {
          const live = promptReplyConfigRef.current;
          if (isCurrent && live?.id === sessionId) {
            live.onConfigChange({ ...configRef.current, permissionMode: 'auto' });
          } else {
            applyMode({ sessionId, permissionMode: 'auto' });
          }
        },
        restoreText: (id, text) => recoverText(id, text, 'append'),
        flash,
      });
    }
  }), [flash, patch, recoverText, selRef, configRef, setSel, applyMode]);

  const onInterrupt = useCallback(() => {
    if (sel) socket.send({ t: 'interrupt', sessionId: sel.id });
  }, [sel]);
  const onRetryNow = useCallback(() => {
    if (sel) socket.send({ t: 'retry.now', sessionId: sel.id });
  }, [sel]);
  const onResolveDelivery = useCallback((messageId: string, action: DeliveryAction) => {
    if (sel) socket.send({ t: 'delivery.resolve', sessionId: sel.id, messageId, action });
  }, [sel]);
  const onRetryCancel = useCallback(() => {
    if (sel) socket.send({ t: 'retry.cancel', sessionId: sel.id });
  }, [sel]);
  const onCompactNow = useCallback((compact: CompactTarget) => {
    if (sel) socket.send({ t: 'retry.compact', sessionId: sel.id, compact });
  }, [sel]);

  // 委派任务：停止（子代理行与浮层里的按钮）
  const selId0 = sel?.id ?? null;
  const onDelegateStop = useCallback((toolUseId: string) => {
    if (selId0) socket.send({ t: 'delegate.stop', sessionId: selId0, toolUseId });
  }, [selId0]);
  const delegateActions = useMemo<DelegateActions>(() => ({ stop: onDelegateStop }), [onDelegateStop]);

  // ───────────── 通话模式 ─────────────
  // 全双工通话：控制逻辑在 core/speech/call.ts，这里负责发消息、中断与同步当前会话状态。

  const callState = useSyncExternalStore(call.subscribe, call.getState);
  const callLive = useRef({ sendText, onInterrupt, onQueueSendNow, running, canSend: !!selCwd, shownTurns });
  callLive.current = { sendText, onInterrupt, onQueueSendNow, running, canSend: !!selCwd, shownTurns };
  const getSttContext = useCallback(() => buildSttContext(callLive.current.shownTurns), []);

  const onCall = useCallback(() => {
    if (call.inCall()) { call.hangup(); return; }
    void call.start({
      send: (text) => {
        const cur = callLive.current;
        if (!cur.canSend) return false;
        // 执行中开口 = 打断它：先排进去，再立即发送（中断当前这一轮，马上执行这句话），不等这一轮做完
        cur.sendText(text, cur.running ? 'next' : undefined, { kind: 'call', immediate: cur.running });
        return true;
      },
      interrupt: () => callLive.current.onInterrupt(),
      running: () => callLive.current.running,
      sttContext: getSttContext,
    });
  }, [getSttContext]);

  const answerStreaming = !!view?.conv.book?.textStreaming[''];
  useEffect(() => {
    if (callState.phase !== 'active') return;
    call.syncSession({
      sessionId: sel?.id ?? null,
      loading: !view || view.id !== sel?.id || view.loading,
      running,
      turns: shownTurns,
      answerStreaming,
      prompts: view?.prompts ?? NO_PROMPTS,
    });
  }, [callState.phase, sel?.id, view?.id, view?.loading, running, shownTurns, answerStreaming, view?.prompts]);

  // 离开页面（切走工作空间不算）时挂断，释放麦克风
  useEffect(() => () => call.hangup(), []);

  // 通话出错（如无法打开麦克风）时在顶部提示一下
  useEffect(() => {
    if (callState.phase === 'off' && callState.error) flash(callState.error);
  }, [callState, flash]);

  const onConfigChange = useCallback((next: SessionConfig) => {
    const c = { ...next, engine };
    const prev = ownerConfig();
    const stayed = watchSelection(sel?.id);
    const selected = stayed();
    if (selected) setConfig(c);
    if (sel) configs.current.set(sel.id, c);
    // 全局记忆：下次启动 / 新会话沿用
    // 权限模式只属于当前会话：不进全局默认，新会话永远从自动模式开始
    // 同时记为模型菜单所用账号的最后一次配置（新会话切到该账号时选回）
    const acct = modelAccountRef.current;
    const remember = ({ permissionMode: _pm, ...persistent }: SessionConfig) => {
      if (!selected || !stayed()) return;
      api.saveDefaults(persistent, acct).catch(() => { /* 记忆失败不影响使用 */ });
      if (!accountCatalog) {
        const key = engine + ':' + (acct ?? '');
        setBoot((b) => b && { ...b, engineConfigs: { ...b.engineConfigs, [key]: persistent } });
      } else setBoot((b) => (b
        ? {
            ...b,
            defaults: persistent,
            ...(acct ? { accountConfigs: { ...b.accountConfigs, [acct]: { model: persistent.model, effort: persistent.effort } } } : {}),
          }
        : b));
    };
    if (activeSessionId) {
      void engineConfigure.configure(activeSessionId, prev, c, settingChanges(prev, c), remember);
    } else remember(c);
  }, [sel, watchSelection, ownerConfig, setConfig, engine, accountCatalog, activeSessionId, engineConfigure.configure]);

  useLayoutEffect(() => { promptReplyConfigRef.current = { id: selId, onConfigChange }; }, [selId, onConfigChange]);

  const onPromptReply = useCallback(async (id: string, reply: PromptReply, stillValid?: () => boolean) => {
    if (!sel) return;
    if (reply.kind === 'approve' || reply.kind === 'revise' || reply.kind === 'intentCorrect' || reply.kind === 'intentConfirm') {
      const pending = beforeExecution(sel.id, reply.kind === 'revise' ? reply.feedback : reply.kind === 'intentCorrect' ? reply.text : undefined);
      if (pending && !await pending) return;
    }
    if (!stillValid || stillValid()) promptRepliesRef.current!.send(sel.id, id, reply);
  }, [sel, beforeExecution]);

  /** 计划审批卡「新会话执行」：服务端中断原会话并以计划为首条消息新开会话，这里切过去订阅它的实时流；account = 新会话固定到该账号 */
  const onPlanHandoff = useCallback(async (promptId: string, account?: string) => {
    if (!sel) return;
    const stayed = watchSelection(sel.id);
    const pending = beforeExecution(sel.id);
    if (pending && !await pending) return;
    const { sessionId, cwd: dir } = await api.planHandoff(sel.id, promptId, account);
    const c: SessionConfig = { ...ownerConfig(), permissionMode: 'auto' };
    configs.current.set(sessionId, c);
    // 首条消息已由服务端发出：按「草稿发出首条消息后」的状态切过去（记录可能还没落盘，不拉历史，靠订阅的 replay）
    sentIds.current.add(sessionId);
    if (!stayed()) { flash('已交接到新会话，见侧栏'); return; }
    autoPick.current = false;
    cancelStage();
    setSel({ id: sessionId, cwd: dir, fresh: true });
    setOpenSub(null);
    setConfig(c);
  }, [sel, beforeExecution, ownerConfig, watchSelection, flash, cancelStage, setSel, setConfig]);

  /** 计划审批卡「换账号执行 → 当前窗口」：等本会话切到 account 并固定（旧进程已关），再批准计划，走 stale 批准路径用新账号续接 */
  const onPlanSwitchApprove = useCallback(async (promptId: string, account: string) => {
    if (!sel) return;
    const stayed = watchSelection(sel.id);
    if (!stayed()) return;
    const config = watchConfiguration(sel.id);
    try {
      await api.switchSessionAccount(sel.id, { account, wait: true });
      if (!stayed()) return;
      await onPromptReply(promptId, { kind: 'approve' }, () => {
        if (!stayed()) return false;
        if (config.ok()) return true;
        flash('配置未成功，计划尚未批准，请核对配置后重试', 'danger');
        return false;
      });
    } finally {
      config.dispose();
    }
  }, [sel, watchSelection, onPromptReply, flash]);

  const onRename = useCallback((title: string) => {
    if (!sel) return;
    if (!current) { flash('会话还没有记录，发送第一条消息后才能改名'); return; }
    const undo = optimistic(sel.id, 'title', title);
    const reload = () => { loadSessions(sel.cwd); loadPins(); };
    api.rename(sel.id, sel.cwd, title)
      .catch((e) => { undo?.(); flash(`改名失败：${errText(e)}`); reload(); });
  }, [sel, current, flash, loadSessions, loadPins, optimistic]);

  /**
   * 从某条用户消息之前分支出新会话：服务端把源记录里这条消息之前的内容写成一份新记录（源会话一字不改）。
   * stay=false 时切到新会话，并把这条消息的原文填回输入框（改一改再发，等于非破坏性的「回退」）；
   * stay=true 时留在当前会话，新会话随侧栏刷新出现。
   */
  const onFork = useCallback((targetId: string, stay: boolean) => {
    if (!sel || !selCwd) return;
    const dir = selCwd;
    const turn = shownTurns.find((t) => t.userId === targetId);
    const prefill = turn ? expandLabels(turn.userText, turn.attachments) : '';
    // 第一条消息之前没有内容：分支就是同一工作目录下的空白新会话（沿用当前模型 / 思考强度），原文先写入新会话草稿再切换
    if (turns[0]?.userId === targetId) {
      if (stay || selRef.current?.id !== sel.id) return;
      // 会话目录不是已打开的工作空间（委派 / 跨机协作指定的目录）时，新会话开在当前工作空间
      const d = draftDir(dir, wsListRef.current, cwdRef.current);
      if (!d) return;
      // 预填原文时另起一个 id（不覆盖该工作空间新会话里已有的草稿），并记为它的新会话
      const next = prefill ? { id: uuid(), cwd: d, fresh: true } : draftSel(d);
      if (prefill) {
        draftWrites.restore(next.id, prefill, 'prefill');
        setNewDraftId(d, next.id);
      }
      autoPick.current = false;
      setDraftEngine(engine);
      cancelStage();
      setSel(next);
      setOpenSub(null);
      return;
    }
    const stayed = watchSelection(sel.id);
    api.forkSession(sel.id, dir, targetId)
      .then(({ sessionId }) => {
        configs.current.set(sessionId, config);
        if (!stay && prefill) draftWrites.restore(sessionId, prefill, 'prefill');
        if (!stay && stayed() && !draftWrites.deleted(sessionId)) selectSession(sessionId, dir);
        else flash('已分支出新会话，见侧栏');
      })
      .catch((e) => flash(`分支失败：${errText(e)}`));
  }, [sel, selCwd, turns, shownTurns, config, selectSession, flash, engine, cancelStage, watchSelection, draftWrites, selRef, setSel]);

  /**
   * 从某条助手回复之后分支出新会话：targetId 是下一组用户消息的 id，省略表示复制整份记录。
   * stay=false 时切到新会话且不预填输入框，直接接着往下聊；stay=true 时留在当前会话。
   */
  const onForkAfter = useCallback((targetId: string | undefined, stay: boolean) => {
    if (!sel || !selCwd) return;
    const dir = selCwd;
    const stayed = watchSelection(sel.id);
    api.forkSession(sel.id, dir, targetId)
      .then(({ sessionId }) => {
        configs.current.set(sessionId, config);
        if (!stay && stayed() && !draftWrites.deleted(sessionId)) selectSession(sessionId, dir);
        else flash('已分支出新会话，见侧栏');
      })
      .catch((e) => flash(`分支失败：${errText(e)}`));
  }, [sel, selCwd, config, selectSession, flash, watchSelection, draftWrites]);

  // 新会话底栏选 / 清执行账号：服务端立即固定并用该账号重新预热（首条消息直接复用预热进程），顺带刷新上下文面板；
  // 失败时退回原来的选择。首条消息仍带上账号，作为兜底
  // 底栏手动选账号与新草稿预选记忆账号共用这一条路径
  const applyDraftAccount = useCallback((id: string, dir: string, draftEngine: EngineId, account: string | null) => {
    const prev = draftAcctRef.current;
    setDraftAcct(account ? { id, account } : null);
    api.setDraftAccount(id, dir, account)
      .then((u) => {
        // 服务端已记为上次新会话账号；值没变时不换 boot 对象，免得白白重渲染
        setBoot((b) => (b ? withRememberedDraftAccount(b, draftEngine, account) : b));
        if (u) patch((v) => { if (v.id === id) v.context = u; });
      })
      .catch((e) => {
        setDraftAcct((cur) => (cur?.id === id && cur.account === (account ?? undefined) ? prev : cur));
        flash(`选择账号失败：${errText(e)}`);
      });
  }, [patch, flash]);
  const pickDraftAccount = useCallback((account: string | null) => {
    if (!sel || selRef.current?.id !== sel.id) return;
    returnedDrafts.current.delete(sel.id);
    if (bindDraft) {
      applyDraftAccount(sel.id, sel.cwd, engine, account);
      return;
    }
    setDraftAcct(account ? { id: sel.id, account } : null);
    setBoot((b) => (b ? withRememberedDraftAccount(b, engine, account) : b));
    api.saveDraftPrefs({ account: { engine, id: account } }).catch(() => {});
  }, [sel, bindDraft, engine, applyDraftAccount]);

  // ───────────── 上下文面板 ─────────────

  /** auto：打开会话时的自动采集，MCP 列表此时本来就会读取，不再重查 */
  const refreshContext = useCallback((opts?: { background?: boolean; auto?: boolean }) => {
    if (!sel || (!current && !sel.fresh)) return;
    const id = sel.id;
    setCtxLoading(true);
    api.refreshContext(id, sel.cwd, isDraft(sel))
      .then((u) => {
        if (u) patch((v) => { if (v.id === id) v.context = u; });
        if (!opts?.auto) touchMcp(id);
      })
      .catch((e) => {
        if (opts?.background && isTransientDisconnectError(e, wsConnectedRef.current)) {
          if (ctxAutoTried.current === id) ctxAutoTried.current = null;
          return;
        }
        flash(`刷新上下文失败：${errText(e)}`);
      })
      .finally(() => setCtxLoading(false));
  }, [sel, current, patch, flash, touchMcp]);
  const onRefreshContext = useCallback(() => refreshContext(), [refreshContext]);

  // 所有会话的工具累计调用次数：换会话、一轮结束（记录有新增）时重新取；服务端是增量扫描，开销很小。
  // 取不到（老服务端没有这个接口）就保持空，面板只显示本会话的次数。
  const toolStatsSeq = useRef(0);
  const loadToolStats = useCallback(() => {
    const seq = ++toolStatsSeq.current;
    api.getToolStats()
      .then((s) => { if (seq === toolStatsSeq.current) setToolStats(s); })
      .catch(() => {});
  }, []);
  const selKey = sel?.id ?? null;
  const viewLoading = !!view?.loading;
  useEffect(() => {
    if (!boot || !startupDone || running || viewLoading) return;
    return scheduleIdle(loadToolStats, { delayMs: 200, timeoutMs: 1500 });
  }, [boot, startupDone, selKey, running, viewLoading, loadToolStats]);

  // 花费：价格表（服务端定期从官方页面更新，取不到用内置表）只取一次；已有内置表兜底，推迟到空闲拉取
  const [pricing, setPricing] = useState<PriceTable>(BUILTIN_PRICES);
  useEffect(() => {
    if (!boot) return;
    return scheduleIdle(() => {
      api.getPricing().then(setPricing).catch(() => {});
    }, { delayMs: 400, timeoutMs: 2000 });
  }, [boot]);
  // 子代理的花费与完整 token 用量快照由服务端读记录算好：按会话 LRU 缓存（最多 12 条），
  // 切回有缓存的会话立即显示旧值并在让出首帧后后台刷新；内容不变不换引用、不触发重渲染
  const subCostCwd = sel && !isDraft(sel) ? sel.cwd : null;
  const { subCosts: curSubCosts, sessionUsage: curSessionUsage } = useSessionCostsAndUsage({
    boot: !!boot,
    selKey,
    cwd: subCostCwd,
    running,
    viewLoading,
  });
  // 会话活动汇总（子代理 / 技能 / MCP / 调用次数）：历史按轮懒加载后前端只有部分轮次，以服务端汇总为准。
  // 只在首载 / 切换会话、轮结束（running true → false）、委派状态变化、重连时拉取；轮开始不拉；内容不变不触发重渲染
  const delegatesKey = useMemo(
    () => (view?.delegates ?? []).map((j) => `${j.toolUseId}:${j.state}`).join(','),
    [view?.delegates],
  );
  useSessionActivitySync({
    boot: !!boot,
    selKey,
    cwd: subCostCwd,
    running,
    viewLoading,
    delegatesKey,
    reconnectEpoch,
  });
  // 纪要：首载 / 切会话 / 轮结束 / 重连时读一次，之后跟随 ws { t: 'decisions' } 快照；
  // 与右侧面板共用 core/decisions 的缓存，横条只读
  useDecisionsSync({ boot: !!boot, selKey: activeSessionId, running, reconnectEpoch });
  // 账号菜单、会话行、计费方式和额度共享同一份只读快照。
  const engineAccounts = useEngineAccountLists(accountSnapshot);
  const accounts = engineAccounts.claude ?? null;
  const account = useMemo<Account | null>(() => {
    const active = accounts?.list.find(a => a.active);
    return active?.loggedIn ? { name: entryTitle(active), plan: active.plan } : null;
  }, [accounts]);
  const sessionAccounts = engineAccounts[engine] ?? null;
  const draftPick = draftId && draftAcct?.id === draftId ? draftAcct.account : null;
  const boundAccount = draftId ? draftPick : current?.account;
  const missingAccount = !draftId && current?.accountMissing;
  const capabilityScope = !authLost && selId && !draftId && selCwd && !missingAccount && !isRemoteHost()
    && engineInfo.ui.capabilityPanel
    ? JSON.stringify([selId,selCwd,engine,boundAccount,authCycle]) : null;
  const [managing, setManaging] = useState<string|null>(null);
  const openCapabilities = useCallback(()=>setManaging(capabilityScope),[capabilityScope]);
  useEffect(()=>{setManaging(null)},[capabilityScope]);
  const modelSource = useMemo(() => selectedAccount(sessionAccounts, boundAccount, missingAccount),
    [sessionAccounts, boundAccount, missingAccount]);
  const billing = useMemo<Billing>(() => {
    const acc = modelSource;
    if (!acc?.api) return 'subscription';
    const base = acc.api.baseUrl.trim();
    return !base || /^https?:\/\/api\.anthropic\.com(\/|$)/i.test(base) ? 'api' : 'thirdParty';
  }, [modelSource]);
  // 圆环只读目标样本，轮末仍保留由服务端节流的单账号采集。
  const usageId = modelSource?.id;
  const usageRow = useMemo(() => accountSnapshot?.rows.find(a => a.family === engineInfo.family && a.id === usageId),
    [accountSnapshot?.rows, engineInfo.family, usageId]);
  const usageKind = !accountIdentity || authLost || !usageRow || usageRow.disabled || usageRow.login.status !== 'loggedIn' ? null
    : usageRow.family === 'claude' && (usageRow.api || usageRow.kiro || usageRow.codebuddy) ? null
    : usageRow.family === 'codex' && usageRow.authMode !== 'chatgpt' ? null
    : MAIN_ENGINES[usageRow.family].ui.meter === 'none' ? null : usageRow.family;
  const turnSession = activeSessionId && current?.id === activeSessionId && view?.id === activeSessionId
    ? activeSessionId : null;
  // 只传不含身份内容的引用；同一目标的额度更新不能打断正在观察的一轮。
  const usageTarget = useMemo(() => ({}), [selId, engine, usageId, accountIdentity, usageKind, turnSession, usageRow?.login.lastLoginAt]);
  const liveUsageTarget = useRef<object>();
  useLayoutEffect(() => {
    liveUsageTarget.current = usageTarget;
    return () => { liveUsageTarget.current = undefined; };
  }, [usageTarget]);
  const [usageReset, setUsageReset] = useState(0);
  const usageSnapshot = useMemo(() => usageId && usageKind && usageRow
    ? snapshotUsageForMeter(usageRow, Date.now()) : null, [usageId, usageKind, usageRow, usageReset]);
  useEffect(() => {
    if (!usageSnapshot) return;
    let next = Infinity;
    for (const limit of usageSnapshot.limits) if (limit.resetsAt !== null) next = Math.min(next, limit.resetsAt);
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setUsageReset(n => n + 1), Math.max(0, Math.min(next - Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [usageSnapshot]);
  const loadUsage = useCallback(async (refresh: boolean | 'turn') => {
    if (!usageId || !usageKind || !usageRow || authLostRef.current || liveUsageTarget.current !== usageTarget) return null;
    if (refresh === 'turn' && turnSession && MAIN_ENGINES[usageKind].ui.meter === 'turn') {
      // 服务端按当前绑定补采，结果只由账号快照下发。
      void api.turnEnd(turnSession).catch(() => {});
    }
    return usageSnapshot;
  }, [usageId, usageKind, usageTarget, turnSession, usageRow, usageSnapshot]);
  /** 任一账号生效的模型映射（会话悬浮卡片用）；订阅账号 / 没配映射 = null */
  const accountModelMapOf = useCallback((id: string) => {
    const a = accounts?.list.find((x) => x.id === id);
    const m = a?.api?.models ?? a?.kiro?.models;
    return hasModelMapping(m) ? m! : null;
  }, [accounts]);
  /** 配了映射的 API 账号：模型菜单改用它的映射项（订阅账号与没配映射的 API 账号不变） */
  const modelMap = useMemo(() => {
    // Kiro 账号的映射是从内置 kiro.rs 服务自动拉取的，放在 kiro.models
    const m = modelSource?.api?.models ?? modelSource?.kiro?.models;
    return hasModelMapping(m) ? m! : null;
  }, [modelSource]);
  // 模型菜单：会话所用账号实际可用的模型（CLI 报告的）。按账号记住，切会话时不闪回内置表；拉不到 = null（菜单用内置表）
  const modelAccount = modelSource?.id ?? null;
  // 登录或模型来源变化只使旧列表失效；选中账号、额度或委派变化不触发探测。
  const modelSourceKey = useCallback((row: AccountRow | undefined) => JSON.stringify([row?.login.status, row?.login.lastLoginAt,
    row?.family === 'claude' ? [row.api, row.kiro?.models, row.codebuddy?.accountId]
      : row?.family === 'pi' ? row.provider : null]), []);
  const dynamicKey = engineInfo.model.mode === 'dynamic' && modelAccount ? sessionAccounts?.modelKeys?.get(modelAccount) : undefined;
  const modelKey = useMemo(() => dynamicKey ?? modelSourceKey(usageRow), [dynamicKey, usageRow, modelSourceKey]);
  const engineData = useEngineData(engine, modelAccount, modelKey, accountIdentity);
  const rewindEnabled = engineView ? canUse(engineView.capabilities, 'rewind') : engineData.caps ? engineData.caps.rewind !== false : engineInfo.ui.rewind;
  const canForkMessage = engineView ? canUse(engineView.capabilities, 'fork') : engineInfo.ui.acceptCatalogFork && (engineData.caps?.fork ?? engineInfo.ui.messageFork);
  modelAccountRef.current = modelAccount;
  const modelLists = useMemo(() => new Map<string, CliModelList & { key: string }>(), [accountIdentity]);
  const [modelListTick, setModelListTick] = useState(0);
  const storeModels = useCallback((account: string, key: string, r: CliModelList) => {
    modelLists.set(account, { ...r, key });
    setModelListTick((n) => n + 1);
  }, [modelLists]);
  const modelList = useMemo<readonly ModelListItem[] | null | undefined>(() => {
    if (!accountCatalog) return engineData.models;
    const cached = modelAccount ? modelLists.get(modelAccount) : undefined;
    return cached?.key === modelKey ? cached.models : null;
  }, [accountCatalog, engineData.models, modelAccount, modelKey, modelLists, modelListTick]);
  modelListRef.current = modelList;
  // 退回来的草稿按发送时的模型和强度恢复，压过账号记忆
  const returned = draftId && modelAccount && returnedDrafts.current.get(draftId)?.engine === engine
    ? configs.current.get(draftId) : undefined;
  // 记忆仅展示；仍需按主线规则用已加载的可用列表校验草稿。
  const rememberedModel = !accountCatalog && modelAccount && !modelList && (!sel || draftId)
    ? returned ?? boot?.engineConfigs?.[`${engine}:${modelAccount}`] ?? boot?.engineConfigs?.[`${engine}:`] : undefined;
  // 新会话默认按当前主代理类型恢复上次用的账号（已删除 / 停用 / 未登录则安全回退到默认账号）；
  // 每个「草稿:主代理类型」只初始化一次（draftInitRef 防止重复请求），用户清掉后不再填回。
  // Claude 且与全局当前账号不同时走和底栏手动选一样的 setDraftAccount，让预热进程与上下文面板也用它。
  const draftInitRef = useRef<string | null>(null);
  useEffect(() => {
    if (!draftId) {
      draftInitRef.current = null;
      return;
    }
    if (!sel || !boot || !sessionAccounts) return;
    const initKey = `${draftId}:${engine}`;
    if (draftInitRef.current === initKey) {
      if (draftAcctRef.current?.id === draftId && !rememberedDraftAccount(draftAcctRef.current.account, sessionAccounts.list)) {
        setDraftAcct(null);
      }
      return;
    }
    // 首条消息没发出去、退回来的草稿：用发送时的选择，不套用账号记忆
    const back = returnedDrafts.current.get(draftId);
    if (back) {
      draftInitRef.current = `${draftId}:${back.engine}`;
      if (back.engine !== engine) setDraftEngine(back.engine);
      const cfg = configs.current.get(draftId);
      if (cfg) setConfig({ ...cfg, engine: back.engine });
      setDraftAcct(back.account ? { id: draftId, account: back.account } : null);
      return;
    }
    draftInitRef.current = initKey;
    if (draftAcctRef.current?.id === draftId) {
      if (!rememberedDraftAccount(draftAcctRef.current.account, sessionAccounts.list)) setDraftAcct(null);
      return;
    }
    const pre = draftPreselect(rememberedDraftAccountForEngine(boot, engine), sessionAccounts.list);
    if (!pre) return;
    if (bindDraft && pre.sync) applyDraftAccount(draftId, sel.cwd, engine, pre.account);
    else setDraftAcct({ id: draftId, account: pre.account });
  }, [bindDraft, engine, draftId, sel, boot, sessionAccounts, applyDraftAccount]);
  const changeDraftEngine = (next: EngineId) => {
    if (next === engine || selRef.current?.id !== sel?.id) return;
    if (draftId) returnedDrafts.current.delete(draftId);
    setDraftEngine(next);
    setDraftAcct(null);
    draftInitRef.current = null;
    setDraftEpoch((n) => n + 1);
    setConfig((c) => ({
      ...(usesAccountCatalog(next) ? boot?.defaults ?? FALLBACK_CONFIG : engineDraftConfig(next)),
      engine: next, permissionMode: c.permissionMode,
    }));
    setBoot((b) => (b ? withRememberedDraftEngine(b, next) : b));
    api.saveDraftPrefs({ lastDraftEngine: next }).catch(() => {});
  };
  const accountConfigs = boot ? (accountCatalog ? boot.accountConfigs : boot.engineConfigs) ?? NO_ACCOUNT_CONFIGS : undefined;
  const draftConfigs = useMemo(() => accountConfigs && returned
    ? { ...accountConfigs, [accountCatalog ? modelAccount! : `${engine}:${modelAccount}`]: returned }
    : accountConfigs, [accountConfigs, returned, accountCatalog, engine, modelAccount]);
  // 草稿的有效账号变了：选回该账号记忆的模型，没有记忆时按该账号可选模型兜底
  useDraftModelMemory({
    engine,
    draftId: !sel && !accountCatalog ? 'unsaved' : draftId,
    account: modelAccount,
    memory: draftConfigs,
    list: modelList,
    map: modelMap,
    loading: !accountCatalog && engineData.loading,
    epoch: draftEpoch,
    fallback: boot?.defaults ?? null,
    setConfig,
    superseded: () => selecting.current,
  });
  const { waiting: sendWaiting, wait: sendWhenReady, cancel: cancelWaitingSend } = useSendWhenReady({
    target: JSON.stringify([sel?.id, engine, modelAccount, modelKey]),
    models: modelList,
    loading: engineData.loading,
    error: engineData.error,
    model: config.model,
    submit: useCallback(() => composerRef.current?.submit(), []),
    flash,
  });
  // 已有会话（强度可跟随模型默认的引擎）：模型能力明确且当前强度不被支持时回默认，并同步会话配置 / 记忆
  const fittedRef = useRef('');
  useEffect(() => {
    if (!followsModelEffort(engine) || draftId || !sel) return;
    if (config.engine && config.engine !== engine) return;
    if (!modelList?.length) return;
    const raw = modelList.find((m) => m.value === config.model)?.efforts;
    if (raw === undefined) return;
    const effort = fitCodexEffort(config.effort, raw);
    if (effort === config.effort) return;
    // 配置接口失败会退回原值：同一组合只自动修正一次，避免反复提交
    const key = [sel.id, config.model, config.effort].join('\n');
    if (fittedRef.current === key) return;
    fittedRef.current = key;
    onConfigChange({ ...config, effort });
  }, [engine, draftId, sel, config, modelList, onConfigChange]);
  // 子代理委派：Claude 账号按账号复用 modelLists 缓存；agy / codex 按 backend+account 打开菜单时才拉
  const [claudeLoadingTick, setClaudeLoadingTick] = useState(0);
  const claudeRequests = useMemo(() => new Map<string, {
    key: string; refresh: boolean; request: Promise<boolean>; accepts: Set<() => boolean>;
  }>(), [modelLists]);
  const claudeRequestsLive = useRef(claudeRequests);
  const catalogRows = useMemo(() => {
    const rows = new Map<string, AccountRow>();
    for (const row of accountSnapshot?.rows ?? []) {
      if (row.family === 'claude' && !row.disabled && row.login.status === 'loggedIn') rows.set(row.id, row);
    }
    return rows;
  }, [accountSnapshot?.rows]);
  const accountRowsRef = useRef<typeof catalogRows | undefined>(catalogRows);
  useLayoutEffect(() => {
    claudeRequestsLive.current = claudeRequests;
    return () => { claudeRequests.clear(); accountRowsRef.current = undefined; };
  }, [claudeRequests]);
  useLayoutEffect(() => {
    accountRowsRef.current = catalogRows;
    if (!modelLists.size && !claudeRequests.size) return;
    for (const [id, item] of modelLists) if (modelSourceKey(catalogRows.get(id)) !== item.key) modelLists.delete(id);
    for (const [id, item] of claudeRequests) if (modelSourceKey(catalogRows.get(id)) !== item.key) claudeRequests.delete(id);
  }, [catalogRows, claudeRequests, modelLists, modelSourceKey]);
  const alwaysAccept = () => true;
  const requestClaudeModels = useCallback((accountId: string, refresh = false, accept?: () => boolean) => {
    if (authLostRef.current || claudeRequestsLive.current !== claudeRequests) return Promise.resolve(false);
    const row = accountRowsRef.current?.get(accountId);
    if (!row) return Promise.resolve(false);
    const key = modelSourceKey(row);
    if (!refresh && modelLists.get(accountId)?.key === key) return Promise.resolve(true);
    const pending = claudeRequests.get(accountId);
    if (pending?.key === key && (!refresh || pending.refresh)) {
      pending.accepts.add(accept ?? alwaysAccept);
      return pending.request;
    }
    const accepts = new Set<() => boolean>([accept ?? alwaysAccept]);
    setClaudeLoadingTick(n => n + 1);
    const request = api.cliModels({ account: accountId, refresh })
      .then((r) => {
        const active = claudeRequests.get(accountId);
        const currentRow = accountRowsRef.current?.get(accountId);
        if (authLostRef.current || claudeRequestsLive.current !== claudeRequests || active?.request !== request || active.key !== key ||
            !currentRow || modelSourceKey(currentRow) !== key ||
            !hasLiveConsumer(active.accepts) || !Array.isArray(r?.models)) return false;
        storeModels(accountId, key, r);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (claudeRequestsLive.current === claudeRequests && claudeRequests.get(accountId)?.request === request) {
          claudeRequests.delete(accountId);
          setClaudeLoadingTick(n => n + 1);
        }
      });
    claudeRequests.set(accountId, { key, refresh, request, accepts });
    return request;
  }, [claudeRequests, modelLists, modelSourceKey, storeModels]);
  const loadClaudeModels = useCallback(async (id: string, refresh = false) => {
    await requestClaudeModels(id, refresh);
  }, [requestClaudeModels]);
  const loadSessionModels = useCallback((id: string, accept?: () => boolean) =>
    requestClaudeModels(id, false, accept), [requestClaudeModels]);
  const refreshModels = useCallback(async () => {
    if (modelAccount) await loadClaudeModels(modelAccount, true);
  }, [modelAccount, loadClaudeModels]);
  const openModels = useCallback(() => {
    if (!modelAccount) return;
    if (accountCatalog) void loadClaudeModels(modelAccount);
    else void engineData.refresh(false);
  }, [accountCatalog, modelAccount, loadClaudeModels, engineData.refresh]);
  const claudeSubagentModels = useMemo(() => {
    const out: Record<string, ClaudeAccountModels> = {};
    for (const acc of accounts?.list ?? []) {
      const m = acc.api?.models ?? acc.kiro?.models;
      const cached = modelLists.get(acc.id);
      const pending = claudeRequests.get(acc.id);
      const key = cached || pending ? modelSourceKey(catalogRows.get(acc.id)) : undefined;
      out[acc.id] = {
        list: cached && cached.key === key ? cached.models : null,
        map: hasModelMapping(m) ? m! : null,
        loading: !!pending && pending.key === key,
      };
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, catalogRows, modelLists, modelSourceKey, modelListTick, claudeLoadingTick, claudeRequests]);
  const { delegateEpoch, setDelegateModels, delegateModels, loadDelegateModels } = useDelegateModels(accountIdentity, accountSnapshot?.rows, authLostRef);
  const taskAccounts = subagents?.accounts;
  const taskDefaults = subagents?.defaultAccounts;
  const taskModelSources = useMemo(() => taskAccounts ? {
    accounts: taskAccounts, defaultAccounts: taskDefaults,
    claudeModels: claudeSubagentModels, delegateModels,
    onLoadClaude: loadClaudeModels, onLoadDelegate: loadDelegateModels,
  } : null, [taskAccounts, taskDefaults, claudeSubagentModels, delegateModels, loadClaudeModels, loadDelegateModels]);
  // 点花费图的柱子：滚到会话流里的这一轮，并短暂高亮；若该轮尚未加载（分页模式），先按需向上加载到位
  const scrollAndFlashTurn = useCallback((turnId: string) => {
    const id = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(turnId) : turnId;
    const el = document.querySelector<HTMLElement>(`.cz-app__flow .cz-flow__item[data-turn-id~="${id}"]`);
    if (!el) return;
    if (narrow) setDrawer(null);
    el.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
    el.classList.remove('is-flash');
    void el.offsetWidth;
    el.classList.add('is-flash');
    window.setTimeout(() => el.classList.remove('is-flash'), 1400);
  }, [narrow]);
  // 计划互跳：定位并高亮某个 tool_use（必要时先按需加载更早历史，并触发所属轮展开）
  const [focusTool, setFocusTool] = useState<{ id: string; seq: number } | null>(null);
  const focusToolSeqRef = useRef(0);
  const pendingToolJumpRef = useRef<{ sessionId: string; toolUseId: string } | null>(null);
  const scrollAndFlashTool = useCallback((toolUseId: string) => {
    const tryFlash = () => {
      const flowRoot = document.querySelector<HTMLElement>('.cz-app__flow');
      const hit = flashToolElement(toolUseId, { root: flowRoot ?? document, behavior: scrollBehavior() });
      if (hit && narrow) setDrawer(null);
      return hit;
    };
    const triggerAndFlash = () => {
      setFocusTool({ id: toolUseId, seq: ++focusToolSeqRef.current });
      requestAnimationFrame(() => {
        if (!tryFlash()) requestAnimationFrame(() => tryFlash());
      });
    };
    if (hasToolStep(viewTurnsRef.current, toolUseId)) {
      triggerAndFlash();
      return;
    }
    if (!view?.hasMore) return;
    void ensureLoaded((c) => hasToolStep(c.turns, toolUseId)).then((ok) => {
      if (!ok) return;
      triggerAndFlash();
    });
  }, [narrow, view?.hasMore, ensureLoaded]);
  const onJumpSession = useCallback((sessionId: string, toolUseId?: string) => {
    if (selRef.current?.id === sessionId) {
      if (toolUseId) scrollAndFlashTool(toolUseId);
      return;
    }
    pendingToolJumpRef.current = toolUseId ? { sessionId, toolUseId } : null;
    if (!jumpToSession(sessionId)) {
      pendingToolJumpRef.current = null;
    }
  }, [jumpToSession, scrollAndFlashTool]);
  useEffect(() => {
    const pending = pendingToolJumpRef.current;
    if (!pending || !view || view.loading || view.id !== pending.sessionId) return;
    pendingToolJumpRef.current = null;
    scrollAndFlashTool(pending.toolUseId);
  }, [view?.id, view?.loading, scrollAndFlashTool]);
  const jumpToTurn = useCallback((index: number) => {
    const offset = view?.conv.turnOffset ?? 0;
    const localIdx = index - offset;
    const t = localIdx >= 0 ? view?.conv.turns[localIdx] : undefined;
    if (t) {
      scrollAndFlashTurn(t.id);
      return;
    }
    if (!view?.hasMore) return;
    void ensureLoaded((c) => (c.turnOffset ?? 0) <= index).then((ok) => {
      if (!ok) return;
      requestAnimationFrame(() => scrollAndFlashTurn(`t${index}`));
    });
  }, [view, ensureLoaded, scrollAndFlashTurn]);
  // 点已发出回复图标：跳到回复消息所在轮（若未加载则先按需加载）
  const onJumpReply = useCallback((replyMsgId: string) => {
    const found = view?.conv.turns.find((t) => t.userId === replyMsgId || t.id === replyMsgId);
    if (found) {
      scrollAndFlashTurn(found.id);
      return;
    }
    if (!view?.hasMore) return;
    void ensureLoaded((c) => c.turns.some((t) => t.userId === replyMsgId || t.id === replyMsgId), replyMsgId).then((ok) => {
      if (!ok) return;
      requestAnimationFrame(() => {
        const hit = viewTurnsRef.current.find((t) => t.userId === replyMsgId || t.id === replyMsgId);
        if (hit) scrollAndFlashTurn(hit.id);
      });
    });
  }, [view, ensureLoaded, scrollAndFlashTurn]);
  // 反向跳到被引用原文：若原文轮次尚未加载，按需向上加载
  const onEnsureSource = useCallback(
    (source: ReplySource) => ensureLoaded((c) => c.turns.some((t) => t.userId === source.msgId || t.id === source.msgId), source.msgId),
    [ensureLoaded],
  );
  // 双击 Esc 打开回退列表时，若还有更早页则一次补全全部轮次
  const onOpenRewind = useCallback(() => {
    if (view?.hasMore) void loadAllOlder();
  }, [view?.hasMore, loadAllOlder]);

  // 打开已有会话时后端若没有缓存（例如刚重启），自动采集一次，不用再点「刷新」；
  // 新会话草稿也自动采集（后端用 --session-id 拉起探测进程），这样发第一条消息前就能调整 skill / MCP。
  // 每次打开只自动试一次（切走再切回会重试），失败 / 无数据时停在空态，由用户手动刷新。
  const ctxAutoTried = useRef<string | null>(null);
  useEffect(() => {
    if (!sel) { ctxAutoTried.current = null; return; }
    if ((!sel.fresh && !current) || view?.id !== sel.id || !view.contextChecked || view.context) return;
    if (ctxAutoTried.current === sel.id) return;
    ctxAutoTried.current = sel.id;
    refreshContext({ background: true, auto: true });
  }, [sel, current, view, refreshContext]);

  // 仅使用当前本机会话返回的文档版本；有范围策略的行等待后端回传实际状态。
  const skillViewId = view?.id;
  const contextSkills = view?.context?.skills;
  const skillSelection = useCallback((modes: Record<string, SkillMode>) =>
    sharedSkillSelection(selId, skillViewId, contextSkills, modes, remote || isRemoteHost()),
  [selId, skillViewId, contextSkills, remote]);

  // 无范围策略时沿用乐观更新，失败时重新采集纠正
  const setSkillMode = useCallback((name: string, mode: SkillMode) => {
    const id = sel?.id;
    if (id) {
      patch((v) => {
        if (v.id !== id || !v.context) return;
        v.context = {
          ...v.context,
          skills: v.context.skills.map((s) => (s.name === name && !s.skillPolicy ? { ...s, mode, tokens: mode === 'on' ? s.tokens : null } : s)),
        };
      });
    }
    api.setSkillMode(name, mode, mode === 'on' ? skillSelection({ [name]: mode }) : undefined).catch((e) => {
      flash(`设置 skill 失败：${errText(e)}`);
      refreshContext({ background: true });
    });
  }, [sel, patch, flash, refreshContext, skillSelection]);

  // 批量设置 skill（勾选批量操作 / 撤销）
  const setSkillModes = useCallback((modes: Record<string, SkillMode>) => {
    const id = sel?.id;
    if (id) {
      patch((v) => {
        if (v.id !== id || !v.context) return;
        v.context = {
          ...v.context,
          skills: v.context.skills.map((s) => {
            if (s.skillPolicy || !Object.hasOwn(modes, s.name)) return s;
            const mode = modes[s.name];
            return mode ? { ...s, mode, tokens: mode === 'on' ? s.tokens : null } : s;
          }),
        };
      });
    }
    api.setSkillModes(modes, skillSelection(modes)).catch((e) => {
      flash(`批量设置 skill 失败：${errText(e)}`);
      refreshContext({ background: true });
    });
  }, [sel, patch, flash, refreshContext, skillSelection]);

  // 移除 skill：先让列表里的它消失；失败则提示并重新采集
  const removeSkill = useCallback((name: string) => {
    const id = sel?.id;
    if (!sel) return;
    if (id) {
      patch((v) => {
        if (v.id !== id || !v.context) return;
        v.context = { ...v.context, skills: v.context.skills.filter((s) => s.name !== name) };
      });
    }
    api.removeSkill(name, isDraft(sel) ? null : sel.id, sel.cwd)
      .then(({ backup }) => flash(`已移除技能「${name}」。备份保存在 ${backup}。已加载的内容可能保留到会话重开。`))
      .catch((e) => {
        flash(`移除 skill 失败：${errText(e)}`);
        refreshContext({ background: true });
      });
  }, [sel, patch, flash, refreshContext]);

  // 在服务端文件管理器中选中该 skill 的 SKILL.md
  const revealSkill = useCallback((name: string) => {
    if (!sel) return;
    api.revealSkill(name, isDraft(sel) ? null : sel.id, sel.cwd)
      .catch((e) => flash(`打开文件位置失败：${errText(e)}`));
  }, [sel, flash]);

  // 工具 / 子代理草稿：开关与子代理修改先写入补丁式草稿，点底部「新会话生效 / 实时生效」统一提交
  const liveContext = sel && view?.id === sel.id ? view.context : null;
  // 会话级切换执行账号：会话行菜单、确认框、等待提示条、交给新会话、账号轨迹
  const acctUi = useSessionAccount({
    engine,
    accounts: sessionAccounts,
    engineAccounts,
    engines: engineCatalog,
    identity: accountIdentity,
    engineConfigs: boot?.engineConfigs,
    current: activeSessionId ? current : null,
    selectSession,
    flash,
    view,
    running,
    pricing,
    model: sel && view?.id === sel.id ? view.conv.meta.model : null,
    contextTokens: liveContext?.usedTokens ?? null,
    findSession,
    models: claudeSubagentModels,
    loadModels: loadSessionModels,
    accountConfigs: boot?.accountConfigs,
    defaults: boot?.defaults ?? null,
    config: activeSessionId ? config : null,
  });
  const proxyReadiness = useProxyReadiness();
  const proxyLock = proxyLockText(proxyReadiness);
  const proxyLockRef = useRef(proxyLock);
  proxyLockRef.current = proxyLock;
  const beforeSend = useCallback(() => {
    if (!selCwd) return false;
    const model = ownerConfig().model;
    if (authLostRef.current) {
      flash('授权已失效，请重新授权');
      return false;
    }
    if (!wsConnectedRef.current) {
      flash('连接已断开，消息暂未发送');
      return false;
    }
    if (proxyLockRef.current) {
      flash(proxyLockRef.current);
      return false;
    }
    if ((!implicitAccount || draftPick) && (!sel || draftId) && !modelAccount) {
      flash('请先选择可用的执行账号');
      return false;
    }
    if (!accountCatalog && (!sel || draftId)) {
      if (!Array.isArray(modelList)) {
        void engineData.refresh(false);
        if (composerRef.current?.hasContent() || quotes.length) sendWhenReady(rememberedModel?.model || config.model);
        return false;
      }
      if (!modelList.length) {
        flash('该账号暂无可用模型');
        return false;
      }
      if (!modelList.some((m) => m.value === model)) {
        flash(model ? '所选模型已不可用，请重新选择' : '请选择模型');
        return false;
      }
    }
    // 计划、意图的反馈不带模型，不受影响
    if (sel && !draftId && !model && !reviewPlanId && !intentId) {
      flash('会话的模型还没恢复，请选择模型后再发送');
      return false;
    }
    if (activeSessionId && current && (current.accountMissing || (current.account && sessionAccounts && !modelAccount))) {
      acctUi.openDialog(current, null);
      return false;
    }
    return activeSessionId ? beforeExecution(activeSessionId) ?? true : true;
  }, [beforeExecution, activeSessionId, current, acctUi.openDialog, implicitAccount, accountCatalog, sel, draftId, draftPick, sessionAccounts, modelAccount, modelList, config.model, engineData.refresh, flash,
    quotes.length, rememberedModel, sendWhenReady, reviewPlanId, intentId, selCwd, ownerConfig]);
  const toolDraft = useToolDraft(
    {
      subagents,
      disabledTools: liveContext?.disabledTools ?? [],
      disabledAgents: normalizeDisabledAgents(subagents?.disabledAgents ?? liveContext?.disabledAgents),
    },
    {
      sessionId: activeSessionId,
      cwd: selCwd,
      onApplied: (res, apply) => {
        applySubagentState(res.state);
        const id = sel?.id;
        if (id) {
          patch((v) => {
            if (v.id !== id || !v.context) return;
            v.context = {
              ...v.context,
              disabledTools: res.disabledTools,
              disabledAgents: res.disabledAgents,
              ...(apply === 'live' || apply === 'session' ? { profileStale: false } : {}),
            };
          });
        }
        if (apply === 'live' || apply === 'session') refreshContext({ background: true });
      },
      onError: (e) => flash(`应用设置失败：${errText(e)}`),
    },
  );
  const toggleTool = toolDraft.setTool;
  const toggleAgent = toolDraft.setAgent;
  const overlayUsage = useMemo(
    () => toolDraft.overlayContext(liveContext),
    [toolDraft.overlayContext, liveContext],
  );
  // 上下文面板里的运行设置与引擎内容；用 useMemo 保持引用，面板才能跳过无关重渲染
  const { settings: featureSettings, error: featureError, busy: featureBusy, save: saveFeature, reload: reloadFeatures } = featureControl;
  const featureSection = useMemo(
    () => (featureSettings || featureError) && (
      <FeatureSection settings={featureSettings} error={featureError} busy={featureBusy} save={saveFeature} reload={reloadFeatures}
        locate={placementLocate} onLocated={placementLocated} />
    ) || undefined,
    [featureSettings, featureError, featureBusy, saveFeature, reloadFeatures, placementLocate, placementLocated],
  );
  const networkSection = useMemo(
    () => <NetworkSection onOpen={openNetwork} />,
    [openNetwork],
  );
  const { error: engineError, missing: engineMissing, loading: engineLoading } = engineSession;
  // 旧快照已列出 MCP 时不重复列
  const showEngineMcp = !!overlayUsage && !overlayUsage.mcpServers?.some((s) => s.name !== COSYEE_MCP_SERVER);
  const enginePanel = useMemo(
    () => (activeSessionId ? (
      <EngineSessionPanel key={activeSessionId} showMcp={showEngineMcp} refreshKey={mcpRefreshKey}
        session={{ data: engineView, error: engineError, missing: engineMissing, reload: reloadEngineSession }} />
    ) : undefined),
    [activeSessionId, showEngineMcp, mcpRefreshKey, engineView, engineError, engineMissing, reloadEngineSession],
  );
  const engineDefaults = engineCatalog?.find((item) => item.type === engine)?.capabilities ?? engineView?.capabilities;
  const onResourcesSaved = useCallback(() => {
    reloadEngineSession();
    if (activeSessionId) touchMcp(activeSessionId);
  }, [reloadEngineSession, touchMcp, activeSessionId]);
  const resourcePanel = useMemo(
    () => (engineDefaults && (engineView || !engineLoading) ? (
      <EngineResources key={sel?.id} type={engine} defaultCwd={cwd ?? undefined} capabilities={engineDefaults} view={engineView} onSaved={onResourcesSaved} />
    ) : undefined),
    [engineDefaults, engineView, engineLoading, sel?.id, engine, cwd, onResourcesSaved],
  );
  const onCommitToolDraft = useCallback((apply: 'new' | 'live' | 'session') => {
    void toolDraft.commit(apply).catch(() => {});
  }, [toolDraft.commit]);
  const onApplySessionProfile = useCallback(() => {
    void toolDraft.commit('session', {}).catch(() => {});
  }, [toolDraft.commit]);

  // MCP 开关：切换期间禁用该开关，等后端返回切换后的上下文
  const [mcpBusy, setMcpBusy] = useState<string | null>(null);
  const toggleMcp = useCallback((server: string, enabled: boolean) => {
    if (!sel || (!current && !sel.fresh) || mcpBusy) return;
    const id = sel.id;
    setMcpBusy(server);
    api.toggleMcp(id, server, enabled, sel.cwd, isDraft(sel))
      .then((u) => {
        if (u) patch((v) => { if (v.id === id) v.context = u; });
        touchMcp(id);
      })
      .catch((e) => flash(`${enabled ? '启用' : '停用'} MCP 失败：${errText(e)}`))
      .finally(() => setMcpBusy(null));
  }, [sel, current, mcpBusy, patch, flash, touchMcp]);

  // 自动压缩窗口（全局）：乐观更新显示值；运行中的会话由服务端重新采集后推送新的触发点
  const setCompactWindow = useCallback((w: number | null) => {
    const id = sel?.id;
    if (id) patch((v) => { if (v.id === id && v.context) v.context = { ...v.context, compactWindow: w }; });
    api.setCompactWindow(w)
      .then(() => { if (w === null) flash('已恢复默认压缩窗口；运行中的会话可能要重启后才完全回到默认'); })
      .catch((e) => {
        flash(`设置压缩窗口失败：${errText(e)}`);
        refreshContext({ background: true });
      });
  }, [sel, patch, flash, refreshContext]);

  // 闲置预压缩（全局）：乐观更新显示值，失败时提示并后台刷新
  const setIdleCompact = useCallback((change: { enabled?: boolean; minTokens?: number }) => {
    const id = sel?.id;
    if (id) {
      patch((v) => {
        if (v.id !== id || !v.context) return;
        const cur = v.context.idleCompact ?? { enabled: true, minTokens: 50_000 };
        v.context = { ...v.context, idleCompact: { ...cur, ...change } };
      });
    }
    api.setIdleCompact(change).catch((e) => {
      flash(`设置闲置预压缩失败：${errText(e)}`);
      refreshContext({ background: true });
    });
  }, [sel, patch, flash, refreshContext]);

  const compact = useCallback(() => {
    if (!sel || running || isDraft(sel)) return;
    sendText('/compact');
  }, [sel, running, sendText]);

  // ───────────── 侧栏：置顶 / 删除 / 恢复 / 工作空间管理 ─────────────

  const togglePin = useCallback((s: SessionSummary) => {
    (s.pinned ? api.unpinSession(s.id) : api.pinSession(s.id, s.cwd))
      .catch((e) => { void loadPins(); flash(`${s.pinned ? '取消置顶' : '置顶'}失败：${errText(e)}`); });
  }, [loadPins, flash]);

  const selectAfterDelete = useCallback((ids: string[], ticket: number) => {
    const outer = outerSession();
    const draft = outer?.id && ('fresh' in outer ? isDraft(outer) : readSummary(outer.id)?.draft);
    // 恢复重拉过的行保留在索引里，但删除操作仍应切离本批删除的目标。
    const gone = new Set(ids);
    removeSessions(ids, ticket);
    if (outer?.id && gone.has(outer.id)) {
      if (draft) forgetNewDraftId(outer.id);
      const ws = workspaceRef.current;
      const pinned = readPins();
      const next = (ws.current && readListed(ws.current, pinned).find(s => !gone.has(s.id)))
        || pinned.find(p => !p.hidden && !gone.has(p.id));
      if (next) selectSession(next.id, next.cwd, 'outer');
      else {
        const dir = draftDir(outer.cwd, ws.list, ws.current);
        if (!replaceOuter(dir ? { cwd: dir } : null)) openDraft(dir);
      }
    }
    // 先修正返回目标，再退出被删的阶段；同一批可能两者都删。
    const stage = stageViewRef.current;
    if (stage && gone.has(stage.sessionId)) restoreStagePrev(stage.mode === 'full');
  }, [readListed, readPins, workspaceRef, selectSession, openDraft, removeSessions, outerSession, replaceOuter, stageViewRef, restoreStagePrev, readSummary]);

  const deleteSession = useCallback((s: SessionSummary) => {
    const ticket = beginDelete();
    api.deleteSession(s.id, s.cwd)
      .then((r) => selectAfterDelete(r.deletedIds ?? [s.id], ticket))
      .catch((e) => { flash(`删除失败：${errText(e)}`); void loadSessions(s.cwd); loadDeleted(); void loadPins(); });
  }, [selectAfterDelete, loadSessions, loadPins, loadDeleted, flash]);

  const restoreSession = useCallback((id: string) => {
    api.restoreSession(id).catch((e) => { loadDeleted(); flash(`恢复失败：${errText(e)}`); });
  }, [loadDeleted, flash]);

  const forgetPurged = useCallback(({ purgedIds }: { purgedIds: readonly string[] }) => {
    const ids = new Set(purgedIds);
    rejectedSends.current.forget(ids);
    promptRepliesRef.current?.forget(ids);
    for (const id of ids) {
      draftWrites.purge(id);
      rewindReq.current.delete(id);
      returnedDrafts.current.delete(id);
    }
  }, []);
  const purgeSession = useCallback((id: string) => {
    api.purgeSession(id).then(forgetPurged).catch((e) => {
      const ids = e instanceof ApiError && e.data.purgedIds;
      if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) forgetPurged({ purgedIds: ids });
      flash(`永久删除失败：${errText(e)}`);
      loadDeleted();
    });
  }, [forgetPurged, loadDeleted, flash]);

  const deleteSessions = useCallback((dir: string, ids: string[], excludeOrigins?: string[]) => {
    const ticket = beginDelete();
    api.deleteSessions(dir, ids, excludeOrigins)
      .then((r) => {
        selectAfterDelete(r.deletedIds ?? (r.skipped ? [] : ids), ticket);
        if (r.skipped > 0) flash(`已删除 ${r.deleted} 个会话，${r.skipped} 组因会话正在执行而跳过`);
      })
      .catch((e) => { flash(`删除失败：${errText(e)}`); void loadSessions(dir); loadDeleted(); void loadPins(); });
  }, [selectAfterDelete, loadSessions, loadDeleted, loadPins, flash]);

  const restoreSessions = useCallback((ids: string[]) => {
    api.restoreDeleted(ids).catch((e) => { loadDeleted(); flash(`恢复失败：${errText(e)}`); });
  }, [loadDeleted, flash]);

  const purgeSessions = useCallback((ids: string[]) => {
    api.purgeDeleted(ids)
      .then((r) => {
        forgetPurged(r);
        if (r.failed > 0) flash(`${r.failed} 个会话永久删除失败：${r.error ?? '未知原因'}`);
      })
      .catch((e) => { loadDeleted(); flash(`永久删除失败：${errText(e)}`); });
  }, [forgetPurged, loadDeleted, flash]);

  // 侧栏回调稳定化：通过 ref 读取最新闭包，避免 MainApp 随 WS 流重渲染时破坏 Sidebar / SessionRow 的 memo
  const sidebarActionsRef = useRef({
    narrow,
    closeDrawer,
    newSession,
    selectSession,
    togglePin,
    deleteSession,
    restoreSession,
    purgeSession,
    deleteSessions,
    restoreSessions,
    purgeSessions,
  });
  sidebarActionsRef.current = {
    narrow,
    closeDrawer,
    newSession,
    selectSession,
    togglePin,
    deleteSession,
    restoreSession,
    purgeSession,
    deleteSessions,
    restoreSessions,
    purgeSessions,
  };
  const onSidebarNewSession = useCallback(() => {
    const a = sidebarActionsRef.current;
    if (a.narrow) a.closeDrawer();
    a.newSession();
  }, []);
  const onSidebarCollapse = useCallback(() => {
    const a = sidebarActionsRef.current;
    if (a.narrow) a.closeDrawer();
    else setCollapsed(true);
  }, []);
  const onSidebarSelectSession = useCallback((id: string) => {
    const a = sidebarActionsRef.current;
    if (a.narrow) a.closeDrawer();
    a.selectSession(id);
  }, []);
  const onSidebarTogglePin = useCallback((s: SessionSummary) => sidebarActionsRef.current.togglePin(s), []);
  const onSidebarDeleteSession = useCallback((s: SessionSummary) => sidebarActionsRef.current.deleteSession(s), []);
  const onSidebarRestoreSession = useCallback((id: string) => sidebarActionsRef.current.restoreSession(id), []);
  const onSidebarPurgeSession = useCallback((id: string) => sidebarActionsRef.current.purgeSession(id), []);
  const onSidebarDeleteSessions = useCallback((dir: string, ids: string[], excludeOrigins?: string[]) => sidebarActionsRef.current.deleteSessions(dir, ids, excludeOrigins), []);
  const onSidebarRestoreSessions = useCallback((ids: string[]) => sidebarActionsRef.current.restoreSessions(ids), []);
  const onSidebarPurgeSessions = useCallback((ids: string[]) => sidebarActionsRef.current.purgeSessions(ids), []);

  const moveWorkspaceTop = useCallback((path: string) => {
    api.moveWorkspaceTop(path)
      .then((r) => writeWorkspace((w) => ({ ...w, list: r.list })))
      .catch((e) => flash(`置于顶部失败：${errText(e)}`));
  }, [flash]);

  const removeWorkspace = useCallback((path: string) => {
    api.removeWorkspace(path)
      .then((r) => {
        // 只改 Cosyee 的最近列表；移除的是当前工作空间时，服务端已切到下一个（或没有）
        if (stageViewRef.current) {
          if (samePath(outerSession()?.cwd, path)) replaceOuter(r.current ? { cwd: r.current } : null);
        } else if (!samePath(r.current, workspaceRef.current.current)) {
          cancelStage();
          autoPick.current = true;
          setSel(null);
          setOpenSub(null);
        } else if (selRef.current && samePath(selRef.current.cwd, path)) {
          cancelStage();
          setSel(r.current ? draftSel(r.current) : null);
          setOpenSub(null);
        }
        writeWorkspace({ current: r.current, list: r.list });
      })
      .catch((e) => flash(`移除失败：${errText(e)}`));
  }, [workspaceRef, selRef, stageViewRef, outerSession, replaceOuter, flash, cancelStage, writeWorkspace, setSel]);

  const revealWorkspace = useCallback((path: string) => {
    api.revealWorkspace(path).catch((e) => flash(`打开文件夹失败：${errText(e)}`));
  }, [flash]);

  // ───────────── 子代理浮层 ─────────────

  const liveRun = useMemo(() => {
    if (!openSub) return null;
    return turns.find((t) => t.id === openSub.turnId)?.subagents.find((s) => s.toolUseId === openSub.toolUseId) ?? null;
  }, [openSub, turns]);

  // 历史里的子代理只有一条 Agent 调用，过程在单独的 jsonl 里，按需加载
  useEffect(() => {
    setLoadedSub(null);
    if (!liveRun || !sel || liveRun.delegate === true) return;
    const empty = liveRun.turn.steps.length === 0 && !liveRun.turn.answer;
    if (!empty || liveRun.status === 'running') return;
    let alive = true;
    api.subagent(sel.id, liveRun.toolUseId, sel.cwd)
      .then(({ entries }) => {
        if (!alive) return;
        const hist = subagentHistoryFromHistory(entries, { title: liveRun.title, toolUseId: liveRun.toolUseId, running: liveRun.status === 'running' });
        const model = subagentModelFromHistory(entries) ?? liveRun.model;
        const effort = subagentEffortFromHistory(entries) ?? liveRun.effort;
        setLoadedSub({
          ...liveRun,
          turn: hist.turn,
          ...(hist.prevTurns ? { prevTurns: hist.prevTurns } : {}),
          ...(hist.cache ? { cache: hist.cache } : {}),
          ...(hist.contextWindow !== undefined ? { contextWindow: hist.contextWindow } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        });
      })
      .catch(() => { /* 没有子代理记录就显示空 */ });
    return () => { alive = false; };
    // 只在打开的目标变化时加载
  }, [openSub?.turnId, openSub?.toolUseId, sel?.id, sel?.cwd, liveRun?.status]);

  // 委派的过程：会话记录里没有，刷新 / 重启后从服务端的过程记录补。
  // 运行中且页面上的不全（中途刷新过）就轮询；从头看着的只查一次，之后用实时推送
  const [delegateRec, setDelegateRec] = useState<{
    id: string;
    turn: Turn;
    prevTurns?: Turn[];
    cache?: CachePoint[];
    contextWindow?: number;
    model?: string;
    effort?: string;
    route?: DelegateRunRoute;
  } | null>(null);
  const liveRunRef = useRef(liveRun);
  liveRunRef.current = liveRun;
  const recId = liveRun?.delegate === true ? liveRun.toolUseId : null;
  useEffect(() => {
    if (!recId || !sel) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let paused = false;
    const load = () => {
      if (!alive) return;
      if (!isPageVisible()) {
        paused = true;
        return;
      }
      api.subagent(sel.id, recId, sel.cwd)
        .then(({ entries }) => {
          const run = liveRunRef.current;
          if (!alive || run?.toolUseId !== recId) return;
          const hist = subagentHistoryFromHistory(entries, { title: run.title, toolUseId: recId, running: run.status === 'running' });
          setDelegateRec({
            id: recId,
            turn: hist.turn,
            prevTurns: hist.prevTurns,
            cache: hist.cache,
            contextWindow: hist.contextWindow,
            model: subagentModelFromHistory(entries),
            effort: subagentEffortFromHistory(entries),
            route: delegateRouteFromHistory(entries),
          });
          if (run.status === 'running' && recordFuller(run, hist.turn, hist.prevTurns)) {
            if (isPageVisible()) timer = setTimeout(load, 1500);
            else paused = true;
          }
        })
        .catch(() => { /* 没有过程记录（旧的委派）就只显示结果 */ });
    };
    const onVis = () => {
      if (!alive) return;
      if (document.hidden) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
          paused = true;
        }
      } else if (paused) {
        paused = false;
        load();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    load();
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [recId, sel?.id, sel?.cwd, liveRun?.status]);

  const overlayRun = useMemo(() => {
    if (loadedSub && liveRun && loadedSub.toolUseId === liveRun.toolUseId) return loadedSub;
    if (!liveRun || delegateRec?.id !== liveRun.toolUseId) return liveRun;
    const run = withRecord(liveRun, delegateRec.turn, { cache: delegateRec.cache, contextWindow: delegateRec.contextWindow, prevTurns: delegateRec.prevTurns });
    const model = run.model ?? delegateRec.model;
    const effort = run.effort ?? delegateRec.effort;
    const route = run.route ?? delegateRec.route;
    return model === run.model && effort === run.effort && route === run.route
      ? run
      : { ...run, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(route ? { route } : {}) };
  }, [loadedSub, liveRun, delegateRec]);
  // 汇总里的占位行：所在轮还没加载，先按需向上加载到那一轮再打开（轮 id 即 `t<全量序号>`）
  const onOpenSubagent = useCallback((turnId: string, toolUseId: string) => {
    const has = (ts: readonly Turn[]) => ts.some((t) => t.subagents.some((s) => s.toolUseId === toolUseId));
    if (has(viewTurnsRef.current)) {
      setOpenSub({ turnId, toolUseId });
      return;
    }
    const index = turnId.startsWith('t') ? Number(turnId.slice(1)) : NaN;
    void ensureLoaded((c) => has(c.turns) || (Number.isFinite(index) && (c.turnOffset ?? 0) <= index)).then((ok) => {
      if (!ok) return;
      requestAnimationFrame(() => {
        const hit = viewTurnsRef.current.find((t) => t.subagents.some((s) => s.toolUseId === toolUseId));
        setOpenSub({ turnId: hit?.id ?? turnId, toolUseId });
      });
    });
  }, [ensureLoaded]);
  const closeSub = useCallback(() => setOpenSub(null), []);

  // ───────────── 本地文件预览 ─────────────

  /** 当前打开的文件预览（nonce：同一路径再次点击也会重新定位 / 刷新） */
  const [preview, setPreview] = useState<{ path: string; line?: number; nonce: number } | null>(null);
  /** 当前打开的 skill / 工具预览浮窗 */
  const [entity, setEntity] = useState<(EntityTarget & { nonce: number }) | null>(null);
  /** 触发预览的元素：关闭后焦点还给它 */
  const openerRef = useRef<HTMLElement | null>(null);
  const previewOpen = useRef(false);
  previewOpen.current = preview != null || entity != null;
  const selDir = sel?.cwd ?? null;

  const openPreview = useCallback((req: FileOpenRequest, opener?: HTMLElement | null) => {
    // 预览里再点链接时不覆盖最初的触发元素
    if (!previewOpen.current) openerRef.current = opener ?? (document.activeElement as HTMLElement | null);
    setEntity(null);
    setPreview((p) => ({ path: req.path, ...(req.line ? { line: req.line } : {}), nonce: (p?.nonce ?? 0) + 1 }));
  }, []);
  const closePreview = useCallback((restoreFocus: boolean) => {
    setPreview(null);
    const el = openerRef.current;
    openerRef.current = null;
    if (restoreFocus && el && el.isConnected) el.focus();
  }, []);
  const openEntity = useCallback((target: EntityTarget, opener?: HTMLElement | null) => {
    if (!previewOpen.current) openerRef.current = opener ?? (document.activeElement as HTMLElement | null);
    setPreview(null);
    setEntity((e) => ({ kind: target.kind, name: target.name, nonce: (e?.nonce ?? 0) + 1 }));
  }, []);
  const closeEntity = useCallback((restoreFocus: boolean) => {
    setEntity(null);
    const el = openerRef.current;
    openerRef.current = null;
    if (restoreFocus && el && el.isConnected) el.focus();
  }, []);
  const onOpenSkill = useCallback((name: string, el?: HTMLElement | null) => openEntity({ kind: 'skill', name }, el), [openEntity]);
  const onOpenTool = useCallback((name: string, el?: HTMLElement | null) => openEntity({ kind: 'tool', name }, el), [openEntity]);
  const sessionTitle = useCallback(
    (id: string) => findSession(id)?.title,
    [findSession],
  );
  const jumpEntitySession = useCallback((id: string) => {
    jumpToSession(id);
    closeEntity(false);
  }, [jumpToSession, closeEntity]);
  /** 当前打开的图片查看器（灯箱） */
  const [imageViewer, setImageViewer] = useState<(ImageOpenRequest & { opener: HTMLElement | null; nonce: number }) | null>(null);
  const openImage = useCallback((req: ImageOpenRequest, opener?: HTMLElement | null) => {
    setImageViewer((v) => ({
      paths: req.paths,
      index: req.index,
      srcs: req.srcs,
      virtual: req.virtual,
      opener: opener ?? (document.activeElement as HTMLElement | null),
      nonce: (v?.nonce ?? 0) + 1,
    }));
  }, []);
  const closeImage = useCallback(() => {
    setImageViewer(null);
  }, []);
  // 切换会话 / 工作空间：预览属于旧会话，直接关掉
  useEffect(() => { setPreview(null); setEntity(null); setImageViewer(null); openerRef.current = null; }, [selId]);

  const filesApi = useMemo<FilesApi | null>(() => {
    if (!selId || !selDir) return null;
    return {
      cwd: selDir,
      session: selId,
      open: openPreview,
      openImage,
      platform: boot?.platform,
      rawUrl: (path: string) => api.fileRawUrl({ session: selId, cwd: selDir, path }),
      exec: (lang, code, onOutput, signal) => api.execSnippet({ session: selId, cwd: selDir, lang, code }, onOutput, signal),
      ...(remote
        ? {
            downloadUrl: (path: string) => api.fileDownloadUrl({ session: selId, cwd: selDir, path }),
          }
        : {
            reveal: (path: string) => { api.revealFile({ session: selId, cwd: selDir, path }).catch((e) => flash(`打开文件管理器失败：${errText(e)}`)); },
            terminal: (path: string) => { api.openTerminalAt({ session: selId, cwd: selDir, path }).catch((e) => flash(`打开终端失败：${errText(e)}`)); },
            openLocal: (path: string) => {
              api.openFile({ session: selId, cwd: selDir, path }).then(
                (r) => {
                  if (r.noHandler) flash('没有能打开这种文件的程序，已取消打开（不会弹「选择打开方式」窗口）');
                  else if (r.revealed) flash('可执行文件和脚本不直接运行，已在文件管理器中显示');
                },
                (e) => flash(`打开文件失败：${errText(e)}`),
              );
            },
          }),
    };
  }, [selId, selDir, openPreview, openImage, flash, remote, boot?.platform]);

  const onLocatePrompt = useCallback((p: { id: string; toolUseId?: string }) => {
    if (p.toolUseId) {
      scrollAndFlashTool(p.toolUseId);
      return;
    }
    const el = document.querySelector<HTMLElement>(`.cz-app__flow [data-prompt-id="${CSS.escape(p.id)}"]`);
    el?.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
  }, [scrollAndFlashTool]);

  // 技能 / MCP 面板用：MCP 服务器名（解析 mcp__ 工具名）
  const mcpKey = JSON.stringify(meta?.mcpServers?.map((m) => m.name) ?? []);
  const pendingPrompts = useMemo(() => {
    const list = view?.prompts;
    if (!list?.length) return undefined;
    const m = new Map<string, PendingPrompt>();
    for (const p of list) {
      if ((p.kind === 'intent' || p.kind === 'plan') && p.toolUseId) m.set(p.toolUseId, p);
    }
    return m.size > 0 ? m : undefined;
  }, [view?.prompts]);
  const vaultCardActions = useMemo<VaultCardActions>(() => ({
    client: defaultVaultMemoClient,
    sessionId: current?.id,
    onOpen: (card) => openHub({
      itemId: card.itemId,
      // 带验证码的条目只在「验证码」页列出
      tab: card.types.includes('otp') ? 'otp' : card.types.includes('note') && !card.types.includes('login') ? 'note' : 'account',
    }),
  }), [current?.id, openHub]);
  const focusBrowserTab = useCallback(async ({ profile, targetId }: { profile: string; targetId: string }) => {
    try {
      await api.browserTab(profile, 'switch', targetId);
      if (poppedRef.current) {
        browserChRef.current?.postMessage({ type: 'focus', profile, targetId });
        openPopout(null);
      } else if (!boot?.remote && !(await api.browserStatus()).headless) {
        await api.browserDisplay(profile, 'front', targetId);
      } else {
        setBrowserFocus((f) => ({ profile, targetId, seq: (f?.seq ?? 0) + 1 }));
        setBrowserOpen(true);
      }
    } catch (e) { flash(errText(e)); }
  }, [boot?.remote, openPopout, flash]);

  useEffect(() => {
    const focus = (event: Event) => void focusBrowserTab((event as CustomEvent<Parameters<typeof focusBrowserTab>[0]>).detail);
    window.addEventListener('cosyee:browser-focus', focus);
    return () => window.removeEventListener('cosyee:browser-focus', focus);
  }, [focusBrowserTab]);

  const browserCardActions = useMemo<BrowserCardActions>(() => {
    const failed = (e: unknown) => flash(errText(e));
    return {
      summary: current ? displayTitle(current.title) : undefined,
      onTakeOver: ({ profile, targetId }) => api.browserTakeOver(profile, targetId).catch(failed),
      onResume: async ({ profile, targetId }) => {
        try {
          await api.browserControl(profile, 'ai', targetId);
          sendText('我已完成浏览器上的操作，请继续', running ? 'next' : undefined);
        } catch (e) { failed(e); }
      },
      onOpen: focusBrowserTab,
    };
  }, [current?.title, flash, sendText, running, focusBrowserTab]);

  const flowMeta = useMemo<FlowMeta>(
    () => ({
      mcpServers: JSON.parse(mcpKey) as string[],
      loadSkill: defaultSkillLoader,
      subagentConfig: subagents?.config ?? null,
      pricing,
      delegates: view?.delegates ?? NO_JOBS,
      planHandoffs: current?.planHandoffs,
      planBrief: current?.plan,
      pendingPrompts,
      planFrom: current?.planFrom,
      peer: current?.peer,
      sessionId: current?.id,
      findSession,
      onJumpSession,
      focusTool,
    }),
    [mcpKey, subagents?.config, pricing, view?.delegates, current?.planHandoffs, current?.plan, pendingPrompts, current?.planFrom, current?.peer, current?.id, findSession, onJumpSession, focusTool],
  );

  // 输入框是浮在会话流上的磨砂卡片：量出它的高度，会话流底部按 --composer-h 让出位置
  const mainRef = useRef<HTMLDivElement>(null);
  const composerWrapRef = useRef<HTMLDivElement>(null);
  useCssHeight(mainRef, composerWrapRef, '--composer-h', [!!boot, !!cwd]);

  // 开发态面板快照导出：hook 必须在下面的早退之前调用，内容在渲染段按需赋值
  const panelSnapRef = useRef<() => unknown>(() => null);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as Window & { __czPanelSnapshot?: () => unknown };
    w.__czPanelSnapshot = () => panelSnapRef.current();
    return () => {
      delete w.__czPanelSnapshot;
    };
  }, []);

  // 懒加载面板锁存：首次需要展示时再下载 chunk 并保持挂载（保留退场动画与状态）
  const ctxVisible = narrow ? drawer === 'right' : !ctxCollapsed;
  const [ctxLoaded, setCtxLoaded] = useState(ctxVisible);
  if (ctxVisible && !ctxLoaded) setCtxLoaded(true);

  const chartRailWant = ctxCollapsed && !narrow && (!!overlayUsage || (!!sel && view?.id === sel.id && (view.conv.meta.cache?.length ?? 0) > 0));
  const [chartRailLoaded, setChartRailLoaded] = useState(false);
  if (chartRailWant && !chartRailLoaded) setChartRailLoaded(true);

  const termWant = termPrefs.open && !!selCwd;
  const [termLoaded, setTermLoaded] = useState(false);
  if (termWant && !termLoaded) setTermLoaded(true);

  const hasPrompts = (view?.prompts?.length ?? 0) > 0;
  const [promptLoaded, setPromptLoaded] = useState(false);
  if (hasPrompts && !promptLoaded) setPromptLoaded(true);

  const [subOverlayLoaded, setSubOverlayLoaded] = useState(false);
  if (overlayRun && !subOverlayLoaded) setSubOverlayLoaded(true);

  const dockSummary = useActivitySummary(sel?.id ?? null);
  const sessionDecisions = useDecisions(activeSessionId);
  const hasSessionDecisions = (sessionDecisions?.length ?? 0) > 0;
  const hasDockActivity = useMemo(
    () =>
      hasSessionDecisions ||
      turns.some((t) => t.subagents.length > 0 || t.steps.length > 0 || t.userText.includes('⟦会话间消息｜')) ||
      !!(dockSummary && (dockSummary.subagents.length > 0 || dockSummary.skills.length > 0 || dockSummary.mcp.length > 0 || (dockSummary.sessionMsgs?.length ?? 0) > 0)),
    [hasSessionDecisions, turns, dockSummary],
  );

  // ContextPanel props 稳定化（确保 React.memo 生效）+ 流式期间 turns 节流 1s
  const liveCtxTurns = sel && view?.id === sel.id ? view.conv.turns : undefined;
  const ctxTurns = useThrottledTurns(liveCtxTurns, running, sel?.id ?? null);
  const collapseCtx = useCallback(() => setCtxCollapsed(true), []);
  const onJumpSkill = useCallback((name?: string) => openEvolve(name ?? null, 'skills'), [openEvolve]);
  const onOpenEvolveRoot = useCallback(() => openEvolve(), [openEvolve]);
  const sessionAgents = sel && view?.id === sel.id ? view.conv.meta.agents : undefined;
  const ctxSubagents = useMemo(
    () => (toolDraft.overlayState ? {
      state: toolDraft.overlayState,
      onChange: toolDraft.setSubagents,
      modelList,
      modelMap,
      claudeModels: claudeSubagentModels,
      onLoadClaudeModels: loadClaudeModels,
      delegateModels,
      onLoadDelegateModels: loadDelegateModels,
      sessionAgents,
      onToggleAgent: toggleAgent,
      onStartInNewSession: startInNewSession,
      cwd,
    } : null),
    [toolDraft.overlayState, toolDraft.setSubagents, modelList, modelMap, claudeSubagentModels, loadClaudeModels, delegateModels, loadDelegateModels, sessionAgents, toggleAgent, startInNewSession, cwd],
  );
  const ctxToolDraft = useMemo(
    () => ({
      dirty: toolDraft.dirty,
      busy: toolDraft.busy,
      hasEnable: toolDraft.hasEnable,
      count: toolDraft.changeCount,
      changedTools: toolDraft.changedTools,
      onCommit: onCommitToolDraft,
      onCancel: toolDraft.cancel,
      onApplySession: activeSessionId ? onApplySessionProfile : undefined,
    }),
    [toolDraft.dirty, toolDraft.busy, toolDraft.hasEnable, toolDraft.changeCount, toolDraft.changedTools, onCommitToolDraft, toolDraft.cancel, activeSessionId, onApplySessionProfile],
  );
  const ctxEvolve = useMemo(
    () => ({
      summary: evolveFeed.summary,
      onOpen: onOpenEvolveRoot,
      onToggle: toggleEvolve,
    }),
    [evolveFeed.summary, onOpenEvolveRoot, toggleEvolve],
  );

  // ───────────── 渲染 ─────────────

  if (!boot && authLost) {
    return (
      <div className="cz-app__fatal" role="alert">
        授权已失效，请重新授权
      </div>
    );
  }
  if (fatal) {
    return (
      <div className="cz-app__fatal">
        无法连接后端：{fatal}
      </div>
    );
  }
  if (!boot) {
    return (
      <BootSkeleton
        narrow={narrow}
        sidebarCollapsed={collapsed}
        contextCollapsed={ctxCollapsed}
      />
    );
  }

  const showWorkspacePicker = !sel || isDraft(sel);
  // 自我优化 Skill 页合并展示的是「进入阶段对话前那个会话」的上下文 skills，切到阶段会话后不跟着变
  // 面板的 skill 列表取用户自己会话的上下文：右栏接上阶段会话时冻结；面板开着时退回原会话、上下文还没加载回来的空档也沿用上一份，列表不来回变
  if (!stageView && (overlayUsage?.skills || !evolveOpen)) evolveSkillsRef.current = overlayUsage?.skills;
  /** 阶段对话嵌在自我优化面板 Skill 页右栏：会话列渲染进面板，主界面这一块留空 */
  const stageDocked = !!evolveOpen && stageView?.mode === 'dock' && sel?.id === stageView.sessionId;
  /** 当前打开的是自我优化阶段会话：新建会话按钮置灰 */
  const inStageSession = !!sel && (stageView?.sessionId === sel.id || !!current?.skillOpt);
  /** 从 Skill 面板最大化打开的阶段会话：侧栏只展开「自我优化」到它所在的阶段 */
  const evolveFocusId = stageView?.mode === 'full' && sel?.id === stageView.sessionId ? stageView.sessionId : null;

  const noticeColor = notice?.tone && notice.tone !== 'neutral' ? `var(--${notice.tone})` : undefined;
  const noticeView = notice && (
    <div
      className="cz-app__notice"
      role="status"
      style={notice.tone && { position: 'fixed', zIndex: 950, color: noticeColor, borderColor: noticeColor }}
    >
      {notice.message}
    </div>
  );
  const main = !cwd ? (
    <div className="cz-app__empty">
      <p>先打开一个文件夹作为工作空间</p>
      <button type="button" className="cz-app__btn" onClick={openFolder}>打开文件夹…</button>
    </div>
  ) : (
    <div className="cz-app__main" ref={mainRef}>
      <div className={`cz-app__flow${heldFlow ? ' is-leaving' : ''}`}>
        {heldFlow ? (
          <ConversationView
            key={heldFlow.key}
            turns={heldFlow.turns}
            meta={heldFlow.meta}
            sessionKey={heldFlow.key}
          />
        ) : view?.loading ? null : view?.loadError ? (
          <div className="cz-app__hint">加载会话失败：{view.loadError}</div>
        ) : shownTurns.length === 0 && !hasSessionDecisions && !view?.compression && !view?.stop?.undelivered && !view?.stop?.setup ? (
          <div className="cz-app__hint">{!sel || isDraft(sel) ? '新会话：输入消息开始' : ''}</div>
        ) : (
          <ConversationView
            key={view?.id ?? 'none'}
            turns={turns}
            compression={view?.compression}
            waitingMessages={view?.queue.filter(q => q.held === 'compact').length}
            meta={meta}
            onReplyOpenChange={setSelectionReplyOpen}
            onReply={onReply}
            replies={view?.replies}
            onTranslate={onTranslate}
            translations={translations.items}
            translationActions={translations.actions}
            draftQuotes={quotes}
            onFocusDraftQuote={onFocusDraftQuote}
            onJumpReply={onJumpReply}
            onFork={canForkMessage ? onFork : undefined}
            onForkAfter={canForkMessage ? onForkAfter : undefined}
            sessionKey={sel?.id ?? null}
            reveal={skeleton.reveal}
            stop={acctUi.transferring ? null : view?.stop ?? null}
            onResolveDelivery={onResolveDelivery}
            onRetryNow={onRetryNow}
            onRetryCancel={onRetryCancel}
            onCompactNow={onCompactNow}
            stopHandoff={acctUi.stopHandoff}
            onChooseNetwork={acctUi.chooseNetwork}
            hasMore={view?.hasMore ?? false}
            loadingMore={view?.loadingMore ?? false}
            onLoadMore={loadOlder}
            onLoadAllMore={loadAllOlder}
            turnOffset={view?.conv.turnOffset ?? 0}
            onEnsureSource={onEnsureSource}
            header={sel && !isDraft(sel) ? <SystemPromptCapsule kind="main" load={loadSysPrompt} refreshKey={sysPromptKey} onTranslate={onTranslate} translations={translations.items} translationActions={translations.actions} /> : undefined}
            footer={
              // 会话活动区（会话往来 / 子代理 / 技能 / MCP / 纪要）与视频任务放在会话流末尾，按需加载
              <>
                {acctUi.notice}
                {hasDockActivity && (
                  <Suspense fallback={null}>
                    <SessionDock
                      turns={turns}
                      sessionKey={sel?.id ?? null}
                      onOpenSubagent={onOpenSubagent}
                      onCorrectDecision={onCorrectDecision}
                      turnOffset={view?.conv.turnOffset ?? 0}
                      delegates={view?.delegates ?? NO_JOBS}
                    />
                  </Suspense>
                )}
                <Suspense fallback={null}>
                  <VideoJobs sessionKey={sel?.id ?? null} />
                </Suspense>
              </>
            }
          />
        )}
        {/* 骨架固定在这个位置渲染：加载中 → 淡出是同一个元素，不会重新挂载闪一下 */}
        {skeleton.phase !== 'off' && <FlowSkeleton leaving={skeleton.phase === 'leaving'} />}
      </div>
      {/* 侧栏收起时左侧浮出置顶会话，只能点了切换；窄屏用抽屉，不显示；嵌在自我优化面板里时不要两侧浮条 */}
      {!stageDocked && <PinnedRail
        open={collapsed && !narrow}
        pinned={pins}
        workspaces={wsState.list}
        currentSessionId={sel?.id ?? null}
        onSelectSession={selectSession}
      />}
      {/* 上下文栏收起时右侧留白里浮出上下文占用和几张图（留白够宽才出现）；窄屏用抽屉，不显示 */}
      {chartRailLoaded && !stageDocked && (
        <Suspense fallback={null}>
          <ChartRail
            open={ctxCollapsed && !narrow}
            usage={overlayUsage}
            cache={sel && view?.id === sel.id ? view.conv.meta.cache : undefined}
            turns={ctxTurns}
            compactions={sel && view?.id === sel.id ? view.conv.meta.compactions : undefined}
            subCosts={curSubCosts}
            subagents={subagents?.config ?? null}
            subagentAccounts={subagents?.accounts}
            accounts={accounts?.list}
            pricing={pricing}
            model={sel && view?.id === sel.id ? view.conv.meta.model : undefined}
            billing={billing}
            onJumpTurn={jumpToTurn}
          />
        </Suspense>
      )}
      <DrainBanner state={drainState} hidden={!wsConnected} />
      {authLost && <div className="cz-app__notice cz-app__notice--warn" role="alert">授权已失效，请重新授权</div>}
      {!wsConnected && !authLost && <div className="cz-app__notice cz-app__notice--warn" role="status">连接已断开，正在重连…</div>}
      <ProxyBanner readiness={proxyReadiness} onOpen={() => openEvolve(null, 'network')} hidden={!wsConnected || !!notice || (drainState.active && drainState.phase !== 'idle')} />
      {!notice?.tone && noticeView}
      {!notice && sendWaiting && <div className="cz-app__notice" role="status">正在加载模型，加载完自动发送</div>}
      <div className="cz-app__composer" ref={composerWrapRef} onInputCapture={sendWaiting ? () => {
        cancelWaitingSend('内容有改动，请重新按回车发送');
      } : undefined} onClickCapture={(event) => {
        // 主线 ModelMenu 用 click 切换展开状态；只在展开前读取，不改菜单或强制刷新。
        if (event.target instanceof Element && event.target.closest('.cz-composer__foot button.cz-model__trigger[aria-expanded="false"]:enabled')) {
          openModels();
        }
      }}>
        {/* 首次出现待处理请求后再加载并保持挂载：intent / plan 走操作条 PromptBar，question / compact 走弹窗卡 PromptPanel */}
        {promptLoaded && (
          <Suspense fallback={null}>
            {headPrompt && (headPrompt.kind === 'intent' || headPrompt.kind === 'plan') && (
              <PromptBar
                prompt={headPrompt}
                more={(view?.prompts?.length ?? 1) - 1}
                onReply={onPromptReply}
                onPauseToggle={onPromptPauseToggle}
                onLocate={onLocatePrompt}
                onHandoff={onPlanHandoff}
                accountMenu={acctUi.planAccounts}
                onSwitchApprove={onPlanSwitchApprove}
                onCardHold={setPromptCardHold}
                onRetime={onPromptRetime}
              />
            )}
            <PromptPanel
              items={headPrompt && (headPrompt.kind === 'intent' || headPrompt.kind === 'plan') ? NO_PROMPTS : (view?.prompts ?? NO_PROMPTS)}
              onReply={onPromptReply}
            />
          </Suspense>
        )}
        <CallBar
          state={callState}
          needsAttention={!!view?.prompts?.length}
          running={running}
          onHangup={call.hangup}
          onSkip={call.skipSpeaking}
          onInterrupt={onInterrupt}
        />
        <Composer
          ref={composerRef}
          quotes={quotes}
          onRemoveQuote={onRemoveQuote}
          onEditQuoteReply={onEditQuoteReply}
          onClearQuotes={onClearQuotes}
          onRestoreQuotes={onRestoreQuotes}
          beforeSend={beforeSend}
          draftWrites={draftWrites}
          onSend={onSend}
          planReview={!!reviewPlanId || !!intentId}
          reviewTarget={reviewPlanId ? `plan:${reviewPlanId}` : intentId ? `intent:${intentId}` : undefined}
          onEmptyChange={setComposerEmpty}
          placeholder={reviewPlanId ? '继续完善：说说计划哪里要改（Enter 发送）' : intentId ? '纠正理解：直接说哪里不对（Enter 发送）' : undefined}
          queue={view?.queue}
          onQueueSendNow={onQueueSendNow}
          onQueueCancel={onQueueCancel}
          rewindTargets={rewindTargets}
          rewindEnabled={rewindEnabled}
          onRewind={onRewind}
          onOpenRewind={onOpenRewind}
          onInterrupt={onInterrupt}
          running={running}
          onCall={onCall}
          callActive={callState.phase !== 'off'}
          getSttContext={getSttContext}
          sessionKey={sel?.id ?? null}
          pick={pickFiles}
          paste={api.paste}
          upload={api.upload}
          remote={remote}
          supportsMixed={boot.supportsMixedPick}
          previewInfo={api.previewInfo}
          previewRawUrl={api.previewRawUrl}
          slashCommands={slashCommands}
          skills={skills}
          config={engineInfo.ui.ultracode ? config : { ...config, engine, ultracode: false,
            ...(rememberedModel && { model: rememberedModel.model, effort: rememberedModel.effort }) }}
          onConfigChange={onConfigChange}
          loadUsage={loadUsage}
          usageTarget={usageTarget}
          usageSnapshot={usageSnapshot}
          disabled={!!view?.loading}
          lock={proxyLock}
          ultracodeAvailable={engineInfo.ui.ultracode ? view?.applied?.ultracodeAvailable : false}
          modelMap={modelMap}
          modelList={modelList}
          onRefreshModels={accountCatalog ? refreshModels : engineData.refresh}
          footLeft={showWorkspacePicker ? (
            // 只在新会话（还没发出第一条消息）时显示；会话开始后工作空间与账号就固定了
            narrow ? (
              <DraftSetupPicker
                engine={draftEngine}
                onEngineChange={changeDraftEngine}
                engines={engineCatalog}
                workspace={{
                  workspaces: wsState.list,
                  currentWorkspace: selCwd,
                  onSelectWorkspace: selectWorkspace,
                  onOpenFolder: openFolder,
                  onMoveToTop: moveWorkspaceTop,
                  onRemove: removeWorkspace,
                  onReveal: remote ? undefined : revealWorkspace,
                }}
                account={sel && acctUi.draftAccounts ? {
                  menu: acctUi.draftAccounts,
                  value: draftAcct && draftAcct.id === sel.id ? draftAcct.account : null,
                  onChange: pickDraftAccount,
                } : undefined}
                accountLoading={!!sel && acctUi.draftAccountsLoading}
              />
            ) : (
            <>
              <DraftEnginePicker value={draftEngine} onChange={changeDraftEngine} engines={engineCatalog} />
              <WorkspaceMenu
                workspaces={wsState.list}
                currentWorkspace={selCwd}
                onSelectWorkspace={selectWorkspace}
                onOpenFolder={openFolder}
                onMoveToTop={moveWorkspaceTop}
                onRemove={removeWorkspace}
                onReveal={remote ? undefined : revealWorkspace}
              />
              {sel && acctUi.draftAccounts && (
                <DraftAccountPicker
                  menu={acctUi.draftAccounts}
                  value={draftAcct && draftAcct.id === sel.id ? draftAcct.account : null}
                  onChange={pickDraftAccount}
                />
              )}
            </>
            )
          ) : undefined}
        />
      </div>
    </div>
  );

  if (import.meta.env.DEV) {
    panelSnapRef.current = () => {
      const meta = sel && view?.id === sel.id ? view.conv.meta : undefined;
      return sanitizePanelSnapshot({
        usage: overlayUsage,
        cache: meta?.cache,
        turns: sel && view?.id === sel.id ? view.conv.turns : undefined,
        toolStats,
        tools: meta?.tools,
        compactions: meta?.compactions,
        cliCost: meta?.cliCost,
        model: meta?.model,
        subCosts: curSubCosts,
        sessionUsage: curSessionUsage,
        pricing,
        billing,
        accounts: accounts?.list,
        subagents: toolDraft.overlayState
          ? {
              state: toolDraft.overlayState,
              modelList,
              modelMap,
              claudeModels: claudeSubagentModels,
              delegateModels,
              sessionAgents: meta?.agents,
            }
          : null,
        evolve: { summary: evolveFeed.summary },
      });
    };
  }

  return (
    <OpenUsage.Provider value={openUsage}>
    <DrainContext.Provider value={drainState}>
    <FilesContext.Provider value={filesApi}>
    <VaultCardContext.Provider value={vaultCardActions}>
    <BrowserCardContext.Provider value={browserCardActions}>
    <FlowMetaContext.Provider value={flowMeta}>
    <DelegateContext.Provider value={delegateActions}>
      {mode === 'hub' ? (
        <HubShell showModeSwitch={!hasTitlebar} onOpenSettings={() => openManage()} />
      ) : (
      <AppShell
        lead={!hasTitlebar ? <>
          <button className="smd-crumb" aria-expanded={!!serverAnchor} aria-haspopup="dialog"
            onClick={e => toggleServers(e.currentTarget.getBoundingClientRect())}>
            <Icon name="tailnet" size={14} /><span>{serverName}</span><Icon name="chevron-down" size={12} />
          </button>
          <ModeSwitch mode={mode} />
        </> : undefined}
        narrow={narrow}
        onDismiss={closeDrawer}
        sidebarCollapsed={narrow ? drawer !== 'left' : collapsed}
        onToggleSidebar={() => {
          if (narrow) setDrawer((d) => (d === 'left' ? null : 'left'));
          else setCollapsed((v) => !v);
        }}
        onNewSession={newSession}
        newSessionDisabled={inStageSession}
        contextCollapsed={narrow ? drawer !== 'right' : ctxCollapsed}
        onToggleContext={() => (narrow ? setDrawer((d) => (d === 'right' ? null : 'right')) : setCtxCollapsed((v) => !v))}
        topActions={!hasTitlebar ? (() => {
          // 顶栏工具按工具箱里保存的顺序排列（工具箱托盘拖动调整）
          const toolBtn: Record<ToolboxToolId, ReactNode> = {
              twofa: (
              <button
                key="twofa"
                type="button"
                className="cz-shell__expand"
                data-twofa-trigger=""
                onClick={toggleTwoFa}
                title="动态验证码"
                aria-label="动态验证码"
                aria-pressed={twoFaOpen}
              >
                <Icon name="twofa" size={18} />
              </button>
              ),
              browser: (
              <button
                key="browser"
                type="button"
                className="cz-shell__expand"
                data-browser-trigger=""
                onClick={() => window.dispatchEvent(new CustomEvent('cosyee:browser'))}
                title="内置浏览器"
                aria-label="内置浏览器"
                aria-expanded={choosingBrowser} aria-pressed={browserShown}
              >
                <Icon name="globe" size={18} />
              </button>
              ),
              checkin: (
              <button
                key="checkin"
                type="button"
                className="cz-shell__expand"
                data-checkin-trigger=""
                onClick={toggleCheckin}
                title="每日签到"
                aria-label="每日签到"
                aria-pressed={checkinOpen}
              >
                <Icon name="checkin" size={18} />
                {checkinDot && <span className="cz-shell__dot" aria-hidden="true" />}
              </button>
              ),
              tailnet: (
              <button
                key="tailnet"
                type="button"
                className="cz-shell__expand"
                onClick={toggleTailnet}
                title="Tailscale"
                aria-label="Tailscale"
                aria-pressed={tailnetOpen}
              >
                <Icon name="tailnet" size={18} />
              </button>
              ),
              speech: (
              <button
                key="speech"
                type="button"
                className="cz-shell__expand"
                onClick={toggleSpeechUsage}
                title={speechUsageDot ? '语音用量（有云端额度已停用）' : '语音用量'}
                aria-label="语音用量"
                aria-haspopup="dialog"
                aria-pressed={speechUsageOpen}
              >
                <Icon name="waveform" size={18} />
                {speechUsageDot && <span className="cz-shell__dot" aria-hidden="true" />}
              </button>
              ),
              files: (
              <button
                key="files"
                type="button"
                className="cz-shell__expand"
                onClick={toggleFiles}
                title="文件传输"
                aria-label="文件传输"
                aria-pressed={filesOpen}
              >
                <Icon name="transfer" size={18} />
              </button>
              ),
              collab: (
              <button
                key="collab"
                type="button"
                className="cz-shell__expand"
                data-collab-trigger=""
                onClick={toggleCollab}
                title="跨机协同"
                aria-label="跨机协同"
                aria-pressed={collabOpen}
              >
                <Icon name="collab-pc" size={18} />
              </button>
              ),
              design: (
              <button
                key="design"
                type="button"
                className="cz-shell__expand"
                data-design-trigger=""
                onClick={toggleDesign}
                title="设计系统"
                aria-label="设计系统"
                aria-pressed={designOpen}
              >
                <Icon name="palette" size={18} />
              </button>
              ),
              android: (
              <button
                key="android"
                type="button"
                className="cz-shell__expand"
                onClick={toggleAndroid}
                title="安卓模拟器"
                aria-label="安卓模拟器"
                aria-pressed={androidOpen}
              >
                <Icon name="android" size={18} />
              </button>
              ),
              mail: (
              <button
                key="mail"
                type="button"
                className="cz-shell__expand"
                onClick={toggleMail}
                title="邮件"
                aria-label="邮件"
                aria-haspopup="dialog"
                aria-pressed={mailShown}
              >
                <Icon name="mail" size={18} />
              </button>
              ),
              address: (
              <button
                key="address"
                type="button"
                className="cz-shell__expand"
                onClick={toggleAddress}
                title="测试地址"
                aria-label="测试地址"
                aria-haspopup="dialog"
                aria-pressed={addressOpen}
              >
                <Icon name="address" size={18} />
              </button>
              ),
              vault: (
                <button
                  key="vault"
                  type="button"
                  className="cz-shell__expand"
                  onClick={toggleVault}
                  title="隐私"
                  aria-label="隐私"
                  aria-haspopup="dialog"
                  aria-pressed={vaultOpen}
                >
                  <Icon name="folder-lock" size={18} />
                </button>
              ),
              tasks: (
                <button
                  key="tasks"
                  type="button"
                  className="cz-shell__expand"
                  onClick={toggleTasks}
                  title="定时任务"
                  aria-label="定时任务"
                  aria-haspopup="dialog"
                  aria-pressed={tasksOpen}
                >
                  <Icon name="schedule" size={18} />
                </button>
              ),
              login: (
                <button
                  key="login"
                  type="button"
                  className="cz-shell__expand"
                  onClick={toggleLogin}
                  title="登录态"
                  aria-label="登录态"
                  aria-haspopup="dialog"
                  aria-pressed={loginOpen}
                >
                  <Icon name="key" size={18} />
                </button>
              ),
              usage: <button key="usage" type="button" className="cz-shell__expand" title="用量" aria-label="用量"
                aria-haspopup="dialog" aria-pressed={servicePanel?.id === 'usage'} onClick={() => handleSelectToolboxTool('usage')}>
                <Icon name="chart" size={18} />
              </button>,
              health: <button key="health" type="button" className="cz-shell__expand" title="系统健康" aria-label="系统健康"
                aria-haspopup="dialog" aria-pressed={servicePanel?.id === 'health'} onClick={() => handleSelectToolboxTool('health')}>
                <Icon name="pulse" size={18} />
              </button>,
              chromeext: (
                <button
                  key="chromeext"
                  type="button"
                  className="cz-shell__expand"
                  onClick={toggleChromeExt}
                  title="Chrome 扩展"
                  aria-label="Chrome 扩展"
                  aria-haspopup="dialog"
                  aria-pressed={chromeExtOpen}
                >
                  <Icon name="puzzle" size={18} />
                </button>
              ),
          };
          return (
            <>
              {toolLayout.topbar.map((id) => toolBtn[id])}
              <button
                type="button"
                className="cz-shell__expand"
                onClick={() => {
                  if (!openInPanel(GITHUB_URL)) void openExternal(GITHUB_URL);
                }}
                title="GitHub 项目主页"
                aria-label="GitHub"
              >
                <Icon name="github" size={18} />
              </button>
              <button
                type="button"
                className="cz-shell__expand"
                data-toolbox-trigger=""
                onClick={toggleToolbox}
                title="工具箱"
                aria-label="工具箱"
                aria-haspopup="menu"
                aria-expanded={toolboxOpen}
                aria-pressed={toolboxOpen}
              >
                <Icon name="toolbox" size={18} />
                {!toolPlacement.checkin && checkinDot && <span className="cz-shell__dot" aria-hidden="true" />}
              </button>
            </>
          );
        })() : undefined}
        sidebar={
          <Sidebar
            workspaces={wsState.list}
            sessions={allSessions}
            pinned={pins}
            deleted={deleted}
            currentSessionId={sel?.id ?? null}
            account={account}
            collabDir={collabDir}
            evolveFocusId={evolveFocusId}
            onNewSession={onSidebarNewSession}
            onCollapse={onSidebarCollapse}
            onSelectSession={onSidebarSelectSession}
            onTogglePin={onSidebarTogglePin}
            onDeleteSession={onSidebarDeleteSession}
            rowAccountOf={acctUi.rowAccountOf}
            modelMapOf={accountModelMapOf}
            onLocateSession={onJumpSession}
            onRestoreSession={onSidebarRestoreSession}
            onPurgeSession={onSidebarPurgeSession}
            onDeleteSessions={onSidebarDeleteSessions}
            onPreviewDelete={api.previewDelete}
            onRestoreSessions={onSidebarRestoreSessions}
            onPurgeSessions={onSidebarPurgeSessions}
          />
        }
        header={selCwd ? (
          <SessionHeader
            title={current?.title ?? null}
            back={stageView?.mode === 'full' ? { label: '自我优化', onClick: closeStageSession } : undefined}
            cwd={selCwd}
            branch={branch}
            session={current}
            engine={engine}
            waiting={sel && view?.id === sel.id ? view.waiting : null}
            onRename={onRename}
            terminalOpen={termPrefs.open}
            onToggleTerminal={toggleTerminal}
            account={acctUi.headerMark}
            onHandoff={acctUi.onHandoff}
          />
        ) : null}
        main={stageDocked ? null : main}
        bottom={termLoaded ? (
          <Suspense fallback={termWant ? <div style={{ height: termPrefs.height }} /> : null}>
            <TerminalPanel
              open={termWant}
              root={selCwd}
              height={termPrefs.height}
              onHeightChange={setTermHeight}
              onClose={closeTerminal}
              onOpenSystemTerminal={filesApi?.terminal}
            />
          </Suspense>
        ) : null}
        context={ctxLoaded ? (
          <Suspense fallback={<ContextSkeleton />}>
            <ContextPanel
              onCapabilities={capabilityScope ? openCapabilities : undefined}
              showClaudeControls={engineInfo.tools.route === 'sdk'}
              hidden={!ctxVisible}
              sessionId={sel?.id ?? null}
              usage={overlayUsage}
              cache={sel && view?.id === sel.id ? view.conv.meta.cache : undefined}
              turns={ctxTurns}
              toolStats={toolStats}
              loading={ctxLoading}
              onRefresh={onRefreshContext}
              onCompact={compact}
              onCompactWindow={setCompactWindow}
              onIdleCompact={setIdleCompact}
              compactDisabled={!sel || isDraft(sel) || running}
              onCollapse={narrow ? closeDrawer : collapseCtx}
              onJumpSkill={onJumpSkill}
              onOpenSkill={onOpenSkill}
              tools={sel && view?.id === sel.id ? view.conv.meta.tools : undefined}
              onToolToggle={toggleTool}
              onOpenTool={onOpenTool}
              onMcpToggle={toggleMcp}
              mcpBusy={mcpBusy}
              compactions={sel && view?.id === sel.id ? view.conv.meta.compactions : undefined}
              cliCost={sel && view?.id === sel.id ? view.conv.meta.cliCost : undefined}
              model={sel && view?.id === sel.id ? view.conv.meta.model : undefined}
              subCosts={curSubCosts}
              sessionUsage={curSessionUsage}
              pricing={pricing}
              billing={billing}
              accounts={accounts?.list}
              accountTrail={acctUi.trail}
              onJumpTurn={jumpToTurn}
              onOpenSubagent={onOpenSubagent}
              subagents={ctxSubagents}
              toolDraft={ctxToolDraft}
              evolve={ctxEvolve}
              featureSection={featureSection}
              networkSection={networkSection}
              enginePanel={enginePanel}
              resourcePanel={resourcePanel}
            />
          </Suspense>
        ) : null}
      />
      )}
      {acctUi.dialog}
      {managing && managing === capabilityScope && selId && selCwd && (
        <Suspense fallback={null}>
          <CapabilityCenter key={managing} engine={engine} session={selId} workspace={selCwd}
            onClose={()=>setManaging(null)} onChange={()=>{
              // Read the current snapshot only. Managing a catalog must not wake an idle CLI.
              void api.context(selId).then(u=>{
                if (u) patch(v=>{if (v.id === selId) v.context = u});
              }).catch(()=>{ /* The visible manager reports its own refresh errors. */ });
            }}/>
        </Suspense>
      )}
      {acctUi.handoffDialog}
      {webPick && (
        <Suspense fallback={null}>
          <PickerDialog mode={webPick.mode} title={webPick.title} onDone={finishWebPick} />
        </Suspense>
      )}
      {subOverlayLoaded && (
        <Suspense fallback={null}>
          <SubagentOverlay
            run={overlayRun}
            onClose={closeSub}
            subagents={subagents?.config ?? null}
            subagentAccounts={subagents?.accounts}
            accounts={accounts?.list}
            sessionBilling={billing}
            pricing={pricing}
            cliCost={sel && view?.id === sel.id ? view.conv.meta.cliCost : undefined}
            modelMap={modelMap}
            delegates={view?.delegates ?? NO_JOBS}
            onDelegateStop={onDelegateStop}
            sessionId={selId}
            cwd={selDir}
            onTranslate={onTranslate}
            translations={translations.items}
            translationActions={translations.actions}
          />
        </Suspense>
      )}
      {preview && selId && selDir && (
        <Suspense fallback={null}>
          <FilePreview session={selId} cwd={selDir} path={preview.path} line={preview.line} nonce={preview.nonce} onClose={closePreview} />
        </Suspense>
      )}
      {imageViewer && (
        <Suspense fallback={null}>
          <ImageViewer
            key={imageViewer.nonce}
            paths={imageViewer.paths}
            initialIndex={imageViewer.index}
            srcs={imageViewer.srcs}
            virtual={imageViewer.virtual}
            opener={imageViewer.opener}
            onClose={closeImage}
          />
        </Suspense>
      )}
      {entity && (
        <Suspense fallback={null}>
          <EntityPreview
            target={{ kind: entity.kind, name: entity.name }}
            nonce={entity.nonce}
            session={selId}
            cwd={selDir}
            usage={overlayUsage ?? undefined}
            tools={sel && view?.id === sel.id ? view.conv.meta.tools : undefined}
            turns={sel && view?.id === sel.id ? view.conv.turns : undefined}
            toolStats={toolStats ?? undefined}
            onSkillMode={setSkillMode}
            onToolToggle={toggleTool}
            onSkillReveal={remote ? undefined : revealSkill}
            sessionTitle={sessionTitle}
            onJumpSession={jumpEntitySession}
            onClose={closeEntity}
          />
        </Suspense>
      )}
      {choosingBrowser && <ProfileMenu onClose={() => setChoosingBrowser(false)} onSelect={async (profile, targetId) => {
        if (targetId) await api.browserTab(profile, 'switch', targetId);
        const focus = { profile, targetId: targetId ?? '' };
        if (poppedRef.current) {
          browserChRef.current?.postMessage({ type: 'focus', ...focus });
          openPopout(null);
        } else {
          setBrowserFocus(prev => ({ ...focus, seq: (prev?.seq ?? 0) + 1 }));
          setBrowserOpen(true);
        }
      }} />}
      {browserOpen && (
        <Suspense fallback={null}>
          <BrowserPanel sessionId={activeSessionId} onClose={closeBrowser} onPick={onBrowserPick} link={browserLink} focus={browserFocus} onPopout={browserBridge ? popOut : undefined} remote={!!boot?.remote} toggleSeq={browserToggle} />
        </Suspense>
      )}
      {evolveOpen && (
        <Suspense fallback={null}>
          <EvolvePanel
            summary={evolveFeed.summary}
            sessionId={sel?.id ?? null}
            rev={evolveFeed.rev}
            focusTarget={evolveOpen.target}
            initialTab={evolveOpen.tab}
            focusNonce={evolveOpen.nonce}
            contextSkills={evolveSkillsRef.current}
            onSkillMode={setSkillMode}
            onSkillModes={setSkillModes}
            onSkillRemove={removeSkill}
            onSkillReveal={remote ? undefined : revealSkill}
            onOpenStageSession={openStageSession}
            onStageDock={dockStage}
            stageDock={stageDocked ? { sessionId: stageView!.sessionId, node: main } : null}
            onClose={closeEvolve}
            onJumpSession={jumpToSession}
            onStartInNewSession={startInNewSession}
          />
        </Suspense>
      )}
      {manage && (
        <Suspense fallback={null}>
          <ManagePanel key={manage.seq} {...manage.target} onClose={closeManage} />
        </Suspense>
      )}
      {serverAnchor && (
        <Suspense fallback={null}>
          <ServerMenu anchor={serverAnchor} onClose={closeServers} onRemoteSetup={openTailnetRemote} />
        </Suspense>
      )}
      {servicePanel && <ServiceDialog id={servicePanel.id} session={servicePanel.account ? undefined : activeSessionId}
        account={servicePanel.account || (activeSessionId ? current?.account : undefined)} close={closeService} />}
      {!clientToolbox && (
        <ToolboxMenu
          hasTitlebar={hasTitlebar}
          open={toolboxOpen}
          onClose={closeToolbox}
          layout={toolLayout}
          onLayoutChange={setToolLayout}
          speechDot={speechUsageDot}
          onSelectTool={handleSelectToolboxTool}
          checkinDot={checkinDot}
          activeTool={servicePanel?.id ?? (vaultOpen ? 'vault' : tasksOpen ? 'tasks' : chromeExtOpen ? 'chromeext' : addressOpen ? 'address' : androidOpen ? 'android' : collabOpen ? 'collab' : designOpen ? 'design' : filesOpen ? 'files' : speechUsageOpen ? 'speech' : tailnetOpen ? 'tailnet' : checkinOpen ? 'checkin' : browserShown ? 'browser' : null)}
        />
      )}
      {checkinLoaded && (
        <Suspense fallback={null}>
          <CheckinPanel
            open={checkinOpen}
            onClose={closeCheckin}
            initialOverview={checkinOverview}
            onOverviewChange={setCheckinOverview}
          />
        </Suspense>
      )}
      {tailnetLoaded && (
        <Suspense fallback={null}>
          <TailnetPanel
            open={tailnetOpen}
            onClose={closeTailnet}
            onStartInNewSession={startInNewSession}
            remoteRequest={tailnetRemote}
          />
        </Suspense>
      )}
      {collabLoaded && (
        <Suspense fallback={null}>
          <CollabPanel open={collabOpen} onClose={closeCollab} sessions={allSessions} onJump={jumpToSession} onWorkspaceChange={setCollabDir} />
        </Suspense>
      )}
      {speechUsageLoaded && (
        <Suspense fallback={null}>
          <SpeechUsagePanel open={speechUsageOpen} onClose={closeSpeechUsage} onView={onSpeechUsageView} />
        </Suspense>
      )}
      {filesLoaded && (
        <Suspense fallback={null}>
          <FilesPanel open={filesOpen} onClose={closeFiles} />
        </Suspense>
      )}
      {androidLoaded && (
        <Suspense fallback={null}>
          <AndroidPanel open={androidOpen} onClose={closeAndroid} />
        </Suspense>
      )}
      {addressLoaded && (
        <Suspense fallback={null}>
          <AddressPanel open={addressOpen} onClose={closeAddress} />
        </Suspense>
      )}
      {hub && !hub.popped && !hubWin.popped && (
        <Suspense fallback={null}>
          <VaultHub open mode="dock" target={hub} onClose={closeHub}
            onTabChange={tab => setHub({ tab, seq: hub.seq })} />
        </Suspense>
      )}
      {tasksLoaded && (
        <Suspense fallback={null}>
          <TasksPanel open={tasksOpen} onClose={closeTasks} sessions={taskSessions} onOpenSession={jumpToSession} modelSources={taskModelSources} />
        </Suspense>
      )}
      {chromeExtLoaded && (
        <Suspense fallback={null}>
          <ChromeExtPanel open={chromeExtOpen} onClose={closeChromeExt} />
        </Suspense>
      )}
      {designLoaded && (
        <Suspense fallback={null}>
          <DesignSystemPanel
            open={designOpen}
            onClose={closeDesign}
            sessionId={sel?.id ?? ''}
            cwd={selCwd ?? undefined}
            onGenerate={startInNewSession}
          />
        </Suspense>
      )}
      <TransferNotice suppressed={filesOpen} onOpen={openFiles} />
      <MailNotice suppressed={mailShown && !hubWin.popped}
        onOpen={messageId => void openHub({ tab: 'mail', messageId })}
        onOpenDigest={digestId => void openHub({ tab: 'mail', digestId })} />
      <KeepLoginNotice />
      <ProxyLeakNotice onOptimize={startInNewSession} onOpen={() => openEvolve(null, 'network')} onNotice={flash} />
      {notice?.tone && noticeView}
      <VaultHost />
    </DelegateContext.Provider>
    </FlowMetaContext.Provider>
    </BrowserCardContext.Provider>
    </VaultCardContext.Provider>
    </FilesContext.Provider>
    </DrainContext.Provider>
    </OpenUsage.Provider>
  );
}

/** 仅开发模式下供 window.__czPanelSnapshot() 脱敏导出：用户主目录替换为 ~，去掉任何认证 token 字段 */
function sanitizePanelSnapshot(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`]+/g, '~')
      .replace(/(?:\/Users\/|\/home\/)[^/\s"'`]+/g, '~');
  }
  if (value === null || typeof value !== 'object') return typeof value === 'function' ? undefined : value;
  if (Array.isArray(value)) return value.map((item) => sanitizePanelSnapshot(item));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || typeof v === 'function') continue;
    if (/token/i.test(k) && k !== 'toolTokens' && !(/tokens$/i.test(k) && (v === null || typeof v === 'number'))) continue;
    out[k] = sanitizePanelSnapshot(v);
  }
  return out;
}
