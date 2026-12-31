import type { EngineModel, MainEngineId, SessionConfig } from '@cosyee/shared';
import type { AgyHostOptions } from '../adapters/agy/host.js';
import type { CodeBuddyHostOptions } from '../adapters/codebuddy/host.js';
import type { DshHostOptions } from '../adapters/dsh/host.js';
import type { KiroHostOptions } from './kiro.js';
import type { Accounts } from '../../accounts/index.js';
import type { CodexAccounts } from '../../accounts/codex.js';
import type { CodexAccountInfo } from '../adapters/codex/protocol.js';
import type { RunnerInit } from '../../claude/runnerTypes.js';
import type { ToolResults } from '../../toolResults/index.js';
import type { AccountGate, DriverProcess, EngineSession, EngineAdapter, GuestInstall, VmHost, VmStatus } from '../contract.js';
import type { RuntimeRegistry, RegistryOptions } from '../runtime/index.js';
import type { MailboxDeps } from '../../session/mailbox.js';
import type { LocalMainEngine, V2MainEngine } from './mainEngine.js';
import type { Opening, OpeningLookup, RecordData, Store } from '../runtime/store.js';
import type { Evidence } from '../runtime/nativeEvidence.js';
import type { createAppTools } from './appTools.js';

import type { MainCallBindingDeps } from '../../hub/mainCallBinding.js';
import type { HubChannelRegistry } from '../../hub/channelRegistry.js';

export interface RunnerExecutionHost {
  /** 只能由管理器核实原始登记与当前身份，不接受来自启动参数或模型的角色。 */
  resolve(runner: LocalMainEngine, accountId: string, cwd: string): RunnerIdentity | undefined;
}
export type RunnerIdentity = { kind: 'denied' } | { kind: 'ordinary'; current(): boolean } | {
  kind: 'owner';
  registry: HubChannelRegistry;
  /** 本 runner 固定版本；升版、撤权或替换时同步 abort，不给旧实例重签。 */
  retired: AbortSignal;
  begin(session: object, driverGeneration: number, signal: AbortSignal): {
    original: MainCallBindingDeps['original'];
    current(): MainCallBindingDeps['original'] | undefined;
    letterById: MainCallBindingDeps['letterById'];
  };
};

export type MainBinding = Omit<Opening, 'at'>;
export type MainMailboxHost = Pick<MailboxDeps, 'deliveryGuard'> & Required<Pick<MailboxDeps,
  'onQueueChange' | 'onQueueEmpty' | 'onDeliveryDeferred' | 'onDeliveryUnknown'>> & {
  /** 走正常的业务登记路径，包含工具权限、账号租约和退出回调。 */
  create(id: string, binding: MainBinding, config: SessionConfig | undefined): V2MainEngine;
  matches(id: string, binding: MainBinding): boolean;
};
export interface MainMailboxOwners {
  host(): MainMailboxHost;
  owner(id: string): LocalMainEngine | undefined;
  retiring(id: string): Promise<void>[];
  signal: AbortSignal;
}

export interface LocalDualContext {
  registeredRunner?: LocalMainEngine;
  engine: MainEngineId;
  init: RunnerInit;
  /** 会话当前配置，会话内重启进程时按它启动 */
  config?(): SessionConfig;
  accountId: string;
  nativeId?: string;
  onNativeId(id: string): void;
  /** 引擎自己压缩后，钩子来取要带回的内容 */
  compactContext?(recordAllowed?: boolean): string | null;
  bindRecordAllowed?(check: () => boolean): void;
  /** 正在排空时返回拒绝新工具的理由 */
  toolGate?(): string | null;
  /** 每批工具执行完后要附带的提醒 */
  toolBatch?(calls: { name: string; input: unknown }[]): string | null;
  /** 模型请求压缩，本轮结束后执行 */
  requestCompaction?(): string | undefined;
}
export interface LocalDualOptions {
  executionHost?: RunnerExecutionHost;
  ownsHubRegistry?(registry: HubChannelRegistry): boolean;
  /** 同步查宿主维护的负责人归属索引；未能确认普通身份时拒绝。 */
  isHubProtected?(sessionId: string): boolean;
  accounts: Partial<Pick<Accounts, 'guestAccount'>> & Pick<Accounts, 'listAsync' | 'dirFor' | 'activeId' | 'subagentClaudeId' | 'sessionAccountState' | 'resolveApi'>;
  watchClaudeAccounts?(cb: () => void): () => void;
  codexAccounts: Pick<CodexAccounts, 'list' | 'accountFor'>;
  watchCodexAccounts?(cb: () => void): () => void;
  onCodexRateLimits?(accountId: string, raw: unknown, generation?: number): void;
  onCodexProtocolChange?(reason: string | null): void;
  /** 不传时不截短，也不登记回查工具 */
  toolResults?: Pick<ToolResults, 'toolResult' | 'recall'>;
  createAppTools: typeof createAppTools;
  database?: string;
  gate?: AccountGate;
  piAdapter?: EngineAdapter;
  agy?: Omit<AgyHostOptions, 'locate' | 'machine' | 'placement' | 'legacy'>;
  codebuddy?: Omit<CodeBuddyHostOptions, 'locate' | 'machine' | 'legacy'>;
  dsh?: Omit<DshHostOptions, 'locate' | 'machine' | 'legacy'>;
  kirocli?: Omit<KiroHostOptions, 'legacy'>;
  piLaunch?(accountId: string): { command: string; args?: readonly string[]; dir: string; provider?: string } | undefined;
  codexGuest?: GuestInstall;
  claudeGuest?: GuestInstall;
  /** 只订阅已有虚拟机，不获得启动权限。包含尚未建会话行的绑定。 */
  mailboxVm?: { host: Pick<VmHost, 'status' | 'onState'>; usesVm(sessionId: string, openingOf: OpeningLookup): boolean } | {
    vmIdOf(sessionId: string, openingOf: OpeningLookup): string | undefined;
    lifecycle(vmId: string): { status(): VmStatus; onStatus(cb: (status: VmStatus) => void): () => void } | undefined;
    onChange(cb: () => void): () => void;
  };
  routing?: Pick<RegistryOptions, 'machine' | 'bindings' | 'route' | 'sandbox' | 'forAccount' | 'forVm'> & { gate: AccountGate };
  /** 引擎事件的旁路，用来记账。不影响事件交付 */
  onEvent?: RegistryOptions['onEvent'];
  onProcessesIdle?: RegistryOptions['onProcessesIdle'];
  acquireSessionUse?: RegistryOptions['acquireSessionUse'];
  installed?: RegistryOptions['installed'];
  onProbe?: RegistryOptions['onProbe'];
  models?(engine: LocalDualContext['engine'], accountId: string, fresh?: boolean): Promise<EngineModel[]>;
}
export interface LocalDualRuntime {
  readonly registry: RuntimeRegistry;
  readonly mailbox: import('../../session/mailbox.js').SessionMailbox;
  readonly store: Store;
  readonly handoffs: import('../../session/coordinator/handoffStore.js').HandoffStore;
  readonly vmLogin: {
    start(type: MainEngineId, accountId: string, signal: AbortSignal, args?: readonly string[]): Promise<DriverProcess>;
    fetch(type: MainEngineId, accountId: string, url: string, init: RequestInit): Promise<Response>;
    profile(type: MainEngineId, accountId: string): Promise<Record<string, unknown> | null>;
  };
  open(context: LocalDualContext): Promise<EngineSession>;
  nativeId(sessionId: string): string | undefined;
  /** 在引擎自己的历史里查一组消息是否已写入 */
  evidence(sessionId: string, messageIds: readonly string[]): Promise<Evidence>;
  recoverOutputEvidence?(active: () => boolean): Promise<void>;
  release(sessionId: string, expected?: EngineSession): Promise<void>;
  /** restore：换号失败退回时，把会话记录里的模型和强度一并还原 */
  switchAccount(sessionId: string, from: string, to: string, restore?: Pick<RecordData, 'model' | 'effort'>): Promise<void>;
  /** 账号在用的进程数：委派、一次性等非主会话进程和常驻宿主（含空闲）。主会话由会话层计数 */
  running(type: string, accountId?: string): number;
  /** 正在跑一轮的非主会话数 */
  busy(type: string, accountId?: string): number;
  /** 本机账号所有会话进程的 PID（含主会话），虚拟机里的不给 */
  pids(type: string, accountId: string): number[];
  /** 移除账号前停掉它的空闲进程和驱动；还有一轮在跑时不动并返回 false */
  stop(type: string, accountId: string): boolean;
  /** 重新登录后换代：空闲的立即释放，在跑的等会话进程都退出后释放 */
  reset(type: string, accountId: string): void;
  /** 配置或组件变化后，该类引擎所有账号按 reset 换代 */
  retire(type: string): void;
  /** 重启该类引擎的非主会话进程；有一轮在跑时只有 force 才中断。running 是当时在跑的数量 */
  stopAll(type: string, force?: boolean): { stopped: boolean; running: number };
  /** 通过新引擎/驱动读取 Codex 账号原始登录态与套餐信息 */
  codexAccount(accountId: string, signal?: AbortSignal): Promise<CodexAccountInfo>;
  /** 通过新引擎/驱动读取 Codex 账号原始多组限额（apiKey 返回 null） */
  codexRateLimits(accountId: string, signal?: AbortSignal): Promise<unknown>;
  /** 本机 Codex 运行期发现的协议不兼容提示；null 表示无 */
  codexProtocolIncompatible(): string | null;
  /** CLI 升级或文件变更后清除本机 Codex 协议不兼容标记 */
  clearCodexIncompatible(): void;
  dispose(): Promise<void>;
}
