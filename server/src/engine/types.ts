// 主会话引擎的公开面，由 engine/host/mainEngine.ts 实现，Manager 只通过它操作会话。
import { MAIN_ENGINES, MAIN_ENGINE_IDS } from '@cosyee/shared';
import type {
  PendingPrompt,
  PromptReply,
  QueueItem,
  QueueMode,
  RunStatus,
  SessionConfig,
  Effort,
  WaitingDetail,
  CosyeeUserEvent,
  MainEngineId,
} from '@cosyee/shared';
import type { InflightPhase } from '../state.js';
import type { DrainReason, RunnerHooks } from '../claude/runnerTypes.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

export type EngineId = MainEngineId;

export interface EngineModel {
  id: string;
  name: string;
  efforts?: string[];
  /** Codex：模型默认思考强度；不存在 / null = 没有明确默认值 */
  defaultEffort?: Effort | null;
}

export interface EngineCaps {
  /** 运行中插话（mode:'next'） */
  steer: boolean;
  rewind: 'native' | 'fork' | false;
  fork: boolean;
  /** host = 由 Cosyee 按用量触发 */
  compact: 'native' | 'host';
  /** 引擎支持的 control request subtype（cc 为 6 种；新引擎为空） */
  controlRequests: readonly string[];
  images: boolean;
  models(): Promise<EngineModel[]>;
}

/** 引擎事件回调：沿用 RunnerHooks 的全部事件，名字与语义不变 */
export type EngineHooks = RunnerHooks;

/** claude 引擎支持的 control request subtype */
export const CLAUDE_CONTROL_REQUESTS = [
  'apply_flag_settings',
  'get_context_usage',
  'get_settings',
  'mcp_status',
  'mcp_toggle',
  'rename_session',
] as const;

export const claudeCaps: EngineCaps = {
  steer: true,
  rewind: 'native',
  fork: true,
  compact: 'native',
  controlRequests: CLAUDE_CONTROL_REQUESTS,
  images: true,
  // 模型表按账号缓存，Manager.engineList 读取 cliModels.ts 的结果。
  models: async () => [],
};

/** CodeBuddy、DeepSeek Harness、Kiro CLI 作主会话时的能力，与各自适配器声明的一致 */
export const acpCaps: EngineCaps = {
  steer: false,
  rewind: false,
  fork: false,
  compact: 'native',
  controlRequests: ['get_context_usage', 'get_settings', 'rename_session'],
  images: false,
  models: async () => [],
};

export type AcpEngineId = { [K in EngineId]: (typeof MAIN_ENGINES)[K]['acp'] extends true ? K : never }[EngineId];
export const ACP_ENGINES: readonly AcpEngineId[] = MAIN_ENGINE_IDS.filter((id): id is AcpEngineId => MAIN_ENGINES[id].acp);
/** 经 ACP 接入、只能由新引擎运行的三家 */
export const isAcpEngine = (engine: string): engine is AcpEngineId => (ACP_ENGINES as readonly string[]).includes(engine);

/** Agy、Codex、Pi 作主会话时的能力，steer / rewind / fork / images 与适配器声明一致（adapters/capabilities.test.ts 核对） */
const nativeCaps = (rewind: EngineCaps['rewind'], compact: EngineCaps['compact']): EngineCaps => ({
  steer: true, rewind, fork: true, compact, controlRequests: acpCaps.controlRequests, images: true, models: async () => [],
});
const MAIN_CAPS: Record<EngineId, EngineCaps> = {
  claude: claudeCaps,
  agy: nativeCaps(false, 'host'),
  codex: nativeCaps('native', 'host'),
  pi: nativeCaps('fork', 'native'),
  codebuddy: acpCaps, dsh: acpCaps, kirocli: acpCaps,
};
export const mainCaps = (engine: EngineId): EngineCaps => MAIN_CAPS[engine];

export interface MainEngine {
  readonly engine: EngineId;
  readonly caps: EngineCaps;
  /** 进程启动时写进系统提示的权限模式。之后切换不会改已发送的提示 */
  readonly promptPermissionMode?: string;

  // 身份
  readonly sessionId: string;
  readonly cwd: string;
  readonly accountId: string | null;

  // 状态
  readonly status: RunStatus;
  readonly phase: InflightPhase | null;
  readonly phaseToolUseId: string | undefined;
  readonly config: SessionConfig;
  readonly alive: boolean;
  readonly exited: boolean;
  readonly pid: number | undefined;
  readonly holdingForRestart: boolean;
  readonly awaitingBackground: boolean;
  readonly draining: boolean;
  /** 本轮正按临时自动权限执行（见 send 的 auto），计划模式限制按本轮实际模式判断 */
  readonly autoTurn?: boolean;

  // 生命周期
  start(): void;
  shutdown(graceMs?: number): void;
  killSync(): void;
  kill(): void;

  // 回合
  send(
    text: string,
    config: SessionConfig,
    id?: string,
    mode?: QueueMode,
    origin?: CosyeeUserEvent['origin'],
    source?: CosyeeUserEvent['source'],
    /** 无人值守消息：计划模式会话只在这条消息的回合用自动权限，不改保存的模式。旧 Runner 忽略 */
    auto?: boolean,
  ): void;
  /** 返回 Promise 时，兑现才算已受理；messageId 相同的不重复投递 */
  inject(text: string, config: SessionConfig, messageId?: string): void | Promise<void>;
  pushExternal(e: Json): void;
  interrupt(accepted?: (owner: object, turn: string | number) => void): void;
  fork?(targetId?: string): Promise<string>;
  loadSession?(opts?: { allowDuringDrain?: boolean }): Promise<void>;
  rewind(targetId: string): Promise<Json>;
  sendNow(id: string): Promise<{ ok: boolean; state?: string }>;
  cancelQueued(id: string): Promise<{ ok: boolean; text?: string }>;

  // 队列与卡片
  queueItems(): QueueItem[];
  promptItems(): PendingPrompt[];
  reply(id: string, reply: PromptReply): boolean;
  holdPrompt(id: string, hold: boolean, manual?: boolean): boolean;
  retimePrompt(id: string, seconds: number): boolean;
  addPendingNote(note: string): void;

  // 排空 / 重启
  setHoldForRestart(enabled: boolean): void;
  setDraining(enabled: boolean, reason?: DrainReason): void;
  clearHeldForRestart(): void;

  // 重建判定
  readonly resetPending: boolean;
  readonly compactedAt: number;
  readonly liveChangedAt: number;
  markInputsChanged(): void;
  canReset(): boolean;

  // 配置 / 实时生效
  setConfig(config: SessionConfig): void;
  profileId: string | null;
  readonly startPeerPrompt: string | null;
  readonly liveDisabled: string[];
  readonly bootTools?: string[];
  readonly toolExposure?: import('./kit/catalog.js').EngineExposure;
  readonly runningTools?: string[];
  readonly toolState?: import('@cosyee/shared').EngineToolSnapshot;
  liveApply(baseDeny: string[], profileId: string): Promise<void>;

  // 观察
  snapshot(): { status: RunStatus; events: unknown[] };
  /** 交接准入也需检查尚未进入等待态的排队消息与后台任务。 */
  waitingDetail(includeActive?: boolean): WaitingDetail | null;
  /** 委派通知被交接暂留时，主动复核已经收到 result 的等待轮。 */
  settleWaiting(): void;

  // 能力可选（由 caps 声明，Manager 先查再调）
  request(subtype: string, extra?: Json, timeoutMs?: number): Promise<Json>;
  initInfo?(): Promise<Json | null>;
}
