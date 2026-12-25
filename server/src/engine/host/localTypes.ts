import type { EngineModel, MainEngineId, SessionConfig } from '@cosyee/shared';
import type { AgyHostOptions } from '../adapters/agy/host.js';
import type { CodeBuddyHostOptions } from '../adapters/codebuddy/host.js';
import type { DshHostOptions } from '../adapters/dsh/host.js';
import type { KiroHostOptions } from './kiro.js';
import type { Accounts } from '../../accounts/index.js';
import type { CodexAccounts } from '../../accounts/codex.js';
import type { RunnerInit } from '../../claude/runnerTypes.js';
import type { ToolResults } from '../../toolResults/index.js';
import type { AccountGate, DriverProcess, EngineSession, EngineAdapter, GuestInstall } from '../contract.js';
import type { RuntimeRegistry, RegistryOptions } from '../runtime/index.js';
import type { RecordData, Store } from '../runtime/store.js';
import type { Evidence } from '../runtime/nativeEvidence.js';
import type { createAppTools, AppToolOptions } from './appTools.js';

export interface LocalDualContext {
  engine: MainEngineId;
  init: RunnerInit;
  /** 会话当前配置，会话内重启进程时按它启动 */
  config?(): SessionConfig;
  accountId: string;
  nativeId?: string;
  onNativeId(id: string): void;
  /** 引擎自己压缩后，钩子来取要带回的内容 */
  compactContext?(): string | null;
  /** 正在排空时返回拒绝新工具的理由 */
  toolGate?(): string | null;
  /** 每批工具执行完后要附带的提醒 */
  toolBatch?(calls: { name: string; input: unknown }[]): string | null;
  /** 模型请求压缩，本轮结束后执行 */
  requestCompaction?(focus: string): string | undefined;
}
export interface LocalDualOptions {
  accounts: Pick<Accounts, 'listAsync' | 'dirFor' | 'activeId' | 'subagentClaudeId' | 'sessionAccountState' | 'resolveApi'>;
  watchClaudeAccounts?(cb: () => void): () => void;
  codexAccounts: Pick<CodexAccounts, 'list' | 'accountFor'>;
  watchCodexAccounts?(cb: () => void): () => void;
  phase3?: AppToolOptions['phase3'];
  /** 不传时不截短，也不登记回查工具 */
  toolResults?: Pick<ToolResults, 'toolResult' | 'recall'>;
  createAppTools: typeof createAppTools;
  database?: string;
  gate?: AccountGate;
  piAdapter?: EngineAdapter;
  agy?: Omit<AgyHostOptions, 'machine' | 'placement' | 'legacy' | 'takeReminders'>;
  codebuddy?: Omit<CodeBuddyHostOptions, 'machine' | 'legacy'>;
  dsh?: Omit<DshHostOptions, 'machine' | 'legacy'>;
  kirocli?: Omit<KiroHostOptions, 'legacy'>;
  piLaunch?(accountId: string): { command: string; args?: readonly string[]; dir: string; provider?: string } | undefined;
  codexGuest?: GuestInstall;
  claudeGuest?: GuestInstall;
  routing?: Pick<RegistryOptions, 'machine' | 'bindings' | 'sandbox'> & { gate: AccountGate };
  /** 引擎事件的旁路，用来记账。不影响事件交付 */
  onEvent?: RegistryOptions['onEvent'];
  onProcessesIdle?: RegistryOptions['onProcessesIdle'];
  acquireSessionUse?: RegistryOptions['acquireSessionUse'];
  installed?: RegistryOptions['installed'];
  onProbe?: RegistryOptions['onProbe'];
  models?(engine: LocalDualContext['engine'], accountId: string): Promise<EngineModel[]>;
}
export interface LocalDualRuntime {
  readonly registry: RuntimeRegistry;
  readonly store: Store;
  /** 在账号的执行位置登录 Claude，供账号服务调用 */
  readonly claudeLogin: {
    start(accountId: string, signal: AbortSignal): Promise<DriverProcess>;
    profile(accountId: string): Promise<Record<string, unknown> | null>;
  };
  /** 在账号的执行位置登录 Antigravity，没有接入时不存在 */
  agyLogin?(accountId: string, signal: AbortSignal): Promise<DriverProcess>;
  /** 在账号的执行位置运行一条 Kiro 登录命令，没有接入时不存在 */
  kiroLogin?(accountId: string, args: readonly string[], signal: AbortSignal): Promise<DriverProcess>;
  open(context: LocalDualContext): Promise<EngineSession>;
  nativeId(sessionId: string): string | undefined;
  /** 在引擎自己的历史里查一组消息是否已写入 */
  evidence(sessionId: string, messageIds: readonly string[]): Promise<Evidence>;
  release(sessionId: string, expected?: EngineSession): Promise<void>;
  /** restore：换号失败退回时，把会话记录里的模型和强度一并还原 */
  switchAccount(sessionId: string, from: string, to: string, restore?: Pick<RecordData, 'model' | 'effort'>): Promise<void>;
  dispose(): Promise<void>;
}
