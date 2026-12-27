import path from 'node:path';
import type { DriverSession, NativeSessionRef } from '../contract.js';
import { isMainEngineId, type ContextWindowSource, type EngineMessage, type LedgerAccountKind, type MainEngineId, type OptionalCap, type PromptSegment, type ToolLoadEntry } from '@cosyee/shared';
import { agyRotationCompleted } from './agy/rotation.js';
import { agyCatalog, agyPrompt } from './agy/catalog.js';
import { codexCatalog } from './codex/catalog.js';
import { claudeMainControl } from './claude/mainControl.js';
import { claudeStorage } from './claude/storage.js';
import { codexStorage } from './codex/storage.js';
import { piStorage } from './pi/storage.js';
import { piCatalog } from './pi/catalog.js';

export interface StaticToolMeta {
  description: string;
  source: string;
}

export const CLAUDE_CONTROL_REQUESTS = [
  'apply_flag_settings', 'get_context_usage', 'get_settings', 'mcp_status', 'mcp_toggle', 'rename_session',
] as const;
const standardControls = ['get_context_usage', 'get_settings', 'rename_session'] as const;
const standardWindows = ['measured', 'catalog'] as const;
const common = ['steer', 'fork', 'compact', 'images', 'ask', 'plan', 'effort', 'quota', 'login'] as const;
const acp = ['compact', 'ask', 'plan', 'effort', 'login', 'background'] as const;

interface HostPolicy {
  spawn?: 'sdk' | 'app-server' | 'rpc' | 'acp';
  autoTurnExitPlan?: boolean;
  quotaSuffix?(retryAt: number | null, now: number, duration: (ms: number) => string): string;
  // 共享池只允许查询当前租约，取消也必须交给持有该租约的驱动。
  cancel: 'normal' | 'pool' | 'fast';
  watchdog: 'first' | 'progress' | 'quiet';
  compactTimeoutMs: number;
  compactRestart?: { product: string; ignoreAwaited?: boolean };
  compactByHook?: boolean;
  compactWithoutFocus?: boolean;
  rotationCompleted?(previous: string | undefined, native?: NativeSessionRef | null): boolean;
  configureBeforeLoad?: boolean;
  appendImages?(text: string, content: EngineMessage['content']): void;
}
const ordinary: HostPolicy = { cancel: 'normal', watchdog: 'first', compactTimeoutMs: 300_000 };

interface FileSources {
  findClaude(env: NodeJS.ProcessEnv): string | null;
  resolveAgy(env: NodeJS.ProcessEnv): string | null;
  resolveKiroCli(env: NodeJS.ProcessEnv): string | null;
  resolveCodexInfo(env: NodeJS.ProcessEnv): { execPath: string; rawPath: string } | null;
  resolveCodeBuddyInfo(env: NodeJS.ProcessEnv): { execPath: string; rawPath: string } | null;
  resolveDshInfo(env: NodeJS.ProcessEnv): { binJs: string } | null;
  resolvePiInfo(env: NodeJS.ProcessEnv): { cliJs?: string | null; rawPath: string; pkgRoot?: string | null } | null;
}
const single = (file: string | null) => file ? [file] : [];
const manifest = (entry: string) => path.join(entry, '..', '..', 'package.json');

interface Declaration {
  cli: {
    bin: string;
    files(sources: FileSources, env: NodeJS.ProcessEnv): string[];
    windows?: { entry: string; name: string; alias?: string; stringBin?: boolean; codexNative?: boolean };
    executable?: boolean;
    wrapper?: 'native-sibling';
    isolatedHome?(args: string[], env?: NodeJS.ProcessEnv): string | undefined;
    gatewayDomain?: boolean;
  };
  host: HostPolicy;
  history: 'native' | 'runtime';
  directory: 'bound' | 'directory' | 'site';
  storage: typeof claudeStorage | typeof codexStorage | typeof piStorage | { kind: 'session' | 'acp' };
  text: {
    slot: 'single' | 'reusable';
    lowest?: 'low' | 'none';
    fallbackKind: LedgerAccountKind;
    shortEffort?: 'standard';
    warmSettingsModel?: boolean;
    persistent?: boolean;
  };
  policy: {
    differences: Record<string, string>;
    catalog?: {
      meta: Record<string, StaticToolMeta>;
      visible(model?: string): string[];
      candidates?: readonly string[];
      resident?: readonly string[];
      bridgeLoad?(name: string, bridge: boolean, state: { codexMcp?: 'resident' | 'deferred' }): ToolLoadEntry['load'];
    };
    prompt?: {
      prefix?: string;
      injectMemory?: boolean;
      planByPermission?: boolean;
      omitSkills?: boolean;
      agentRestriction?: string;
      delegatePreview?(text: string): PromptSegment;
    };
    skillDirectory?: string;
    startupSkills?: 'fixed' | 'slash';
    hideIdleTools?: boolean;
    capabilityNote?: string;
    mainActive?: string[];
    taskActive?: readonly string[];
    excluded?: readonly string[];
    agentGroup?: string[];
    delegate?: { lockCoreTools: boolean; hostReadOnlyGuard: boolean };
    limitation?: string;
  };
  optional: readonly OptionalCap[];
  rewindMode?: 'native' | 'fork';
  forkScope?: 'message' | 'whole';
  compact: 'native' | 'host';
  controls: readonly string[];
  control?(session: { live?: DriverSession; start(): Promise<DriverSession> } | undefined,
    subtype: string, extra: Record<string, unknown>): Promise<Record<string, unknown> | null> | null;
  triggerWindowSources: readonly ContextWindowSource[];
}

// 只放静态声明。登录、额度和禁用原因仍由适配器按实际注入的服务决定。
const declarations = {
  claude: {
    cli: { bin: 'claude', files: (s, env) => single(s.findClaude(env)), executable: true,
      windows: { name: '@anthropic-ai/claude-code', entry: 'cli.js' } },
    directory: 'bound', storage: claudeStorage, history: 'native',
    host: { ...ordinary, spawn: 'sdk', autoTurnExitPlan: true, watchdog: 'progress', compactTimeoutMs: 600_000,
      compactRestart: { product: 'Claude Code', ignoreAwaited: true }, compactByHook: true,
      quotaSuffix: retryAt => retryAt !== null ? `usage limit reached|${Math.round(retryAt)}` : 'usage limit reached' },
    text: { slot: 'single', lowest: 'low', fallbackKind: 'subscription', shortEffort: 'standard' },
    policy: {
      startupSkills: 'fixed',
      capabilityNote: 'Claude 在启动时固定 SDK 清单，外部 MCP 和原生加载由 CLI 控制。',
      differences: {
        'chat-appResources-disables-native-agent': '主会话委派由宿主接管，禁用原生子代理',
        'delegate-policy-disables-native-and-disallowed': '委派禁止再委派，并默认停用 Skill、Workflow 等',
        'delegate-unlocks-locked': '委派角色可进一步限制 Claude 原生核心工具',
        'delegate-readonly-keeps-edit-bridge': '只读委派沿用 Claude 自身的写入限制，不额外过滤编辑桥',
      },
      delegate: { lockCoreTools: false, hostReadOnlyGuard: false },
      limitation: '设置和旧配置由宿主规范化桥名，SDK 清单仍须按完整 MCP 编号登记',
    },
    optional: ['steer', 'rewind', 'fork', 'compact', 'images', 'ask', 'plan', 'effort', 'quota', 'login', 'subagents'],
    forkScope: 'message', rewindMode: 'native', compact: 'native', controls: CLAUDE_CONTROL_REQUESTS, control: claudeMainControl, triggerWindowSources: standardWindows,
  },
  agy: {
    cli: { bin: 'agy', files: (s, env) => single(s.resolveAgy(env)), executable: true, wrapper: 'native-sibling',
      isolatedHome(args) {
        const value = (name: string) => args[args.indexOf(name) + 1] ?? '';
        return args.includes('--gemini-dir') ? path.join(value('--gemini-dir'), value('--app-data-dir')) : undefined;
      } },
    directory: 'site', storage: { kind: 'session' }, history: 'runtime',
    host: { ...ordinary, spawn: 'acp', configureBeforeLoad: true,
      compactRestart: { product: 'Agy' }, rotationCompleted: agyRotationCompleted,
      quotaSuffix(retryAt, now, duration) {
        return retryAt !== null ? `额度已用完，约 ${duration(retryAt - now)} 后重置` : '额度已用完';
      } },
    text: { slot: 'reusable', lowest: 'low', fallbackKind: 'subscription' },
    policy: {
      catalog: agyCatalog, prompt: agyPrompt, hideIdleTools: true,
      differences: {
        'host-blocked-native': '宿主接管子代理和计划控制，不交给原生命令',
        'delegate-baseline-subset': '委派 Agent 仅显式配置五项，任务管理由 CLI 补入',
      },
      taskActive: ['read_file', 'write_file', 'edit_file', 'run_command', 'search_web'],
    },
    forkScope: 'whole', optional: common, compact: 'host', controls: standardControls, triggerWindowSources: ['measured', 'catalog', 'inferred'],
  },
  codex: {
    cli: { bin: 'codex', executable: true,
      windows: { name: '@openai/codex', entry: 'bin/codex.js', stringBin: true, codexNative: true },
      files(s, env) {
        const info = s.resolveCodexInfo(env);
        return info ? [info.execPath, info.rawPath] : [];
      } },
    directory: 'directory', storage: codexStorage, history: 'runtime',
    host: { ...ordinary, spawn: 'app-server', cancel: 'pool',
      appendImages(text, content) {
        for (const [, path] of text.matchAll(/@"([^"\r\n]+\.(?:png|jpe?g|gif|webp))"/gi)) content.push({ type: 'image', path });
      } },
    text: { slot: 'reusable', lowest: 'low', fallbackKind: 'subscription', persistent: true },
    policy: {
      catalog: codexCatalog, prompt: { injectMemory: true }, skillDirectory: 'Codex', startupSkills: 'slash',
      capabilityNote: 'Codex 只使用已有的宿主工具接口。启动清单中以斜杠点名的技能可能保留文档头和目录占位符。',
      differences: {
        'apply-patch-unhideable': '没有隐藏开关，纯文本靠沙箱和审批拒绝写入',
        'pool-disables-native-subagent': '进程池整组关闭原生子代理，没有单项开关',
      },
      agentGroup: ['spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent'],
    },
    forkScope: 'message', optional: [...common, 'rewind'], rewindMode: 'native', compact: 'host', controls: standardControls, triggerWindowSources: ['measured'],
  },
  pi: {
    cli: { bin: 'pi', executable: true,
      windows: { name: '@earendil-works/pi-coding-agent', entry: 'dist/bundle/cli.js', stringBin: true },
      files(s, env) {
        const info = s.resolvePiInfo(env);
        return info ? [info.cliJs ?? info.rawPath, ...info.pkgRoot ? [path.join(info.pkgRoot, 'package.json')] : []] : [];
      } },
    directory: 'site', storage: piStorage, history: 'runtime',
    host: { ...ordinary, spawn: 'rpc', cancel: 'fast', watchdog: 'quiet' },
    text: { slot: 'single', lowest: 'none', fallbackKind: 'api', warmSettingsModel: true },
    policy: {
      catalog: piCatalog, prompt: { prefix: '', injectMemory: true }, skillDirectory: 'Pi',
      differences: { 'chat-boot-active-native-subset': '主会话只激活四项，其余按需加载' },
      mainActive: ['read', 'bash', 'edit', 'write'],
    },
    optional: ['compact', 'images', 'steer', 'rewind', 'fork', 'ask', 'plan', 'effort', 'login'],
    forkScope: 'message', rewindMode: 'fork', compact: 'native', controls: standardControls, triggerWindowSources: standardWindows,
  },
  codebuddy: {
    cli: { bin: 'codebuddy', executable: true, gatewayDomain: true,
      windows: { name: '@tencent-ai/codebuddy-code', alias: 'cbc', entry: 'bin/codebuddy' },
      files(s, env) {
        const info = s.resolveCodeBuddyInfo(env);
        return info ? [info.execPath, info.rawPath, manifest(info.execPath)] : [];
      } },
    directory: 'site', storage: { kind: 'acp' }, history: 'runtime',
    host: { ...ordinary, spawn: 'acp' },
    text: { slot: 'reusable', lowest: 'none', fallbackKind: 'subscription' },
    policy: {
      differences: { 'static-deny-list-not-full-catalog': 'CLI 只接受设置中的排除表，不提供完整目录' },
      excluded: [
        'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage',
        'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
        'CronCreate', 'CronDelete', 'CronList', 'Workflow', 'WorkflowDone',
        'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'LeaveWorktree',
        'PushNotification', 'AskUserQuestion', 'ReportFindings',
        'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload', 'Skill',
        'ListAgents', 'InterruptAgent',
        'CreateColleague', 'ManageColleague', 'DeleteColleague', 'ListColleagues', 'MessageColleague',
        'CreateChannel', 'ManageChannel', 'SpeakInChannel', 'ChannelTasks',
        'A2AGetAgentCard', 'A2ASendMessage', 'A2AGetTask', 'A2ACancelTask', 'SkillManage', 'REPL',
      ],
    },
    optional: acp, compact: 'native', controls: standardControls, triggerWindowSources: standardWindows,
  },
  dsh: {
    cli: { bin: 'dsh', windows: { name: '@deepseek-ai/dsh', entry: 'lib/bin.js', stringBin: true },
      files(s, env) {
        const info = s.resolveDshInfo(env);
        return info ? [info.binJs, manifest(info.binJs)] : [];
      } },
    directory: 'site', storage: { kind: 'acp' }, history: 'runtime',
    host: { ...ordinary, spawn: 'acp', compactRestart: { product: 'DeepSeek Harness' }, compactWithoutFocus: true },
    text: { slot: 'reusable', lowest: 'none', fallbackKind: 'api' },
    policy: { differences: {}, limitation: '只支持插件粒度，不把插件编号冒充工具名' },
    optional: acp, compact: 'native', controls: standardControls, triggerWindowSources: standardWindows,
  },
  kirocli: {
    cli: { bin: 'kiro-cli', files: (s, env) => single(s.resolveKiroCli(env)), executable: true,
      isolatedHome: (_, env) => env?.KIRO_HOME },
    directory: 'site', storage: { kind: 'acp' }, history: 'runtime',
    host: { ...ordinary, spawn: 'acp' },
    text: { slot: 'reusable', fallbackKind: 'kiro' },
    policy: {
      prompt: { omitSkills: true },
      differences: { 'static-excluded-list': '自定义 Agent 排除原生委派、工作流、交互和技能' },
      excluded: ['invoke_sub_agent', 'delegate', 'run_workflow', 'subagent_*', 'update_session_information',
        'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'skill'],
    },
    optional: ['compact', 'ask', 'plan', 'login', 'background'],
    compact: 'native', controls: standardControls, triggerWindowSources: standardWindows,
  },
} satisfies Record<MainEngineId, Declaration>;

export const ADAPTER_DECLARATIONS: {
  [K in MainEngineId]: Declaration & { policy: typeof declarations[K]['policy'] }
} = declarations;

export function cliFor(engine: string) {
  return isMainEngineId(engine) ? ADAPTER_DECLARATIONS[engine].cli : undefined;
}

export function storageFor(engine: string) {
  return isMainEngineId(engine) ? ADAPTER_DECLARATIONS[engine].storage : undefined;
}

export function hostPolicy(engine: string): HostPolicy {
  return isMainEngineId(engine) ? ADAPTER_DECLARATIONS[engine].host : ordinary;
}

export function textPolicy(engine: string): Declaration['text'] | undefined {
  return isMainEngineId(engine) ? ADAPTER_DECLARATIONS[engine].text : undefined;
}

export type SingleUseEngine = { [K in MainEngineId]: typeof declarations[K]['text']['slot'] extends 'single' ? K : never }[MainEngineId];

export function singleUseText(engine: string): engine is SingleUseEngine {
  return textPolicy(engine)?.slot === 'single';
}

export function adapterPolicy(engine: string | undefined): Declaration['policy'] | undefined {
  return isMainEngineId(engine) ? ADAPTER_DECLARATIONS[engine].policy : undefined;
}
