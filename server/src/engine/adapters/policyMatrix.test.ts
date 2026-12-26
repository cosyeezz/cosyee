/**
 * 七引擎工具权限对照矩阵测试（固定统一策略前的现状行为）。
 *
 * 覆盖：7 引擎 × 9 条件 × 2 会话（126 格）。
 * - 引擎隔离能力的格子（如无人值守会话进入计划模式）验证驱动层行为，不代表用户能建出这种会话。
 * - 表 1（ENGINE_POLICY_DIFFS）：按引擎和条件归组的“公共规则 vs 引擎实际生效结果”自动比对差异表；
 *   测试逐个工具自动计算差异集合，并与本表做恰好相等断言（多一处新差异或少一处已登记差异均失败）。
 * - 表 2（ENGINE_CAPABILITY_LIMITS）：能力限制、权限答复策略与无静态可读生效表的条件边界，
 *   每条均由紧邻的真实断言固定，不冒充表 1 差异。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ADAPTER_DECLARATIONS } from './declarations.js';
import { toolDenial } from '../resources/tools.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  HOST_BLOCKED_TOOLS_BY_ENGINE,
  type ToolCategory,
  type ToolPolicy,
} from '@cosyee/shared';
import type { DriverContext, DriverEvent } from '../contract.js';
import { toolCatalog } from '../resources/catalog.js';
import { toolCategory } from '../resources/tools.js';
import { PLAN_MCP_DENIED } from '../resources/planMcp.js';
import { createAcpDriver } from './acp/driver.js';
import { FakeCli } from './acp/fake.js';
import { external as acpExternal, ToolBridge } from './acp/resources.js';
import {
  AGY_KNOWN_TOOLS,
  agyAgentForSpec,
  agyAgentTools,
  agyMcpServers,
} from './agy/agents.js';
import { FakeClaude } from './claude/fake.js';
import { policy as claudePolicy, sdkRequest } from './claude/resources.js';
import { ClaudeSession } from './claude/session.js';
import {
  CODEBUDDY_DENIED_TOOLS,
  codeBuddyArgs,
} from './codebuddy/protocol.js';
import { prompt as codexPrompt } from './codex/common/fixture.js';
import {
  Bridge,
  nativeTools,
  validate as codexValidate,
} from './codex/common/resources.js';
import { codexDisabledFeatures, textConfig } from './codex/pool.js';
import {
  disabledPlugins as dshDisabledPlugins,
  patchArgs as dshPatchArgs,
} from './dsh/profile.js';
import {
  KIROCLI_EXCLUDED_TOOLS,
  kiroMeta,
} from './kirocli/protocol.js';
import { createPiDriver } from './pi/driver.js';
import { native as piNative } from './pi/tools.js';
import {
  BRIDGE_PROBES,
  CONDITIONS,
  EDIT_BRIDGE_PROBE_SPEC,
  ENGINES,
  SAMPLE_HTTP_MCP,
  SAMPLE_STDIO_MCP,
  SESSIONS,
  codexNativeAllowedFromConfig,
  compareAndCollectDiffs,
  createFakeAgyDriver,
  createFakeCodexDriver,
  expandBaselineRules,
  makeContext,
  makeResources,
  makeSpec,
  parseCodexConfig,
  probesFromCosyeeTools,
  rejectsUnsupported,
  resolveWithEditBridge,
  resolveWithHost,
  throwsUnsupported,
  withBridgePipe,
  type BaselineDiffRule,
  type CapabilityLimit,
  type CellKey,
  type Condition,
  type MatrixEngine,
  type SessionKind,
  type ToolProbe,
} from './policyMatrix.fixture.js';

/**
 * 明确不适用的 (引擎, 条件, 会话) 格子与原因；禁止静默跳过。
 */
export const NOT_APPLICABLE: Readonly<Partial<Record<CellKey, string>>> = {
  'claude:delegateAllow:chat': 'tuning 仅在委派会话（kind === "delegate"）生效，主会话不读取委派调优设置',
  'pi:delegateAllow:chat': 'Pi 适配器未读取 resources.tuning，没有委派放行机制',
  'pi:delegateAllow:delegate': 'Pi 适配器未读取 resources.tuning，没有委派放行机制',
  'codex:delegateAllow:chat': 'tuning 仅在委派会话（kind === "delegate"）生效，主会话不读取 tuning',
  'agy:delegateAllow:chat': 'tuning 仅在委派会话（kind === "delegate"）生效，主会话不读取 tuning',
  'codebuddy:delegateAllow:chat': 'tuning 仅在委派会话（kind === "delegate"）生效，主会话不读取 tuning',
  'dsh:delegateAllow:chat': 'tuning 仅在委派会话（kind === "delegate"）生效，主会话不读取 tuning',
  'kirocli:delegateAllow:chat': 'tuning 仅在委派会话（kind === "delegate"）生效，主会话不读取 tuning',
};

// ───────────────────────── 表 1：与公共规则（toolAllowed / blockEditForReadOnly）的实际输出差异登记表 ─────────────────────────
// 结构：规则组（静态基准名单只登记一次，字面量冻结不引用生产常量）+ 各条件相对基准的增减（remove / add）。
// 展开后与测试自动计算的 observedDiffs 做双向精确比对，新增差异或已登记差异消失均失败。

const FROZEN_AGY_HOST_BLOCKED = [
  'invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'swarm',
  'run_workflow', 'enter_plan_mode', 'exit_plan_mode', 'submit_plan',
] as const;

/** 注意：以下为 CodeBuddy 停用名单冻结基准（不是 CodeBuddy 完整原生工具清单）。 */
const FROZEN_CODEBUDDY_DENIED_ALL = [
  'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
  'CronCreate', 'CronDelete', 'CronList',
  'Workflow', 'WorkflowDone',
  'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'LeaveWorktree',
  'PushNotification', 'AskUserQuestion', 'ReportFindings',
  'ImageGen', 'VideoGen', 'Artifact', 'ArtifactControl', 'LibraryUpload',
  'Skill',
  'ListAgents', 'InterruptAgent',
  'CreateColleague', 'ManageColleague', 'DeleteColleague', 'ListColleagues', 'MessageColleague',
  'CreateChannel', 'ManageChannel', 'SpeakInChannel', 'ChannelTasks',
  'A2AGetAgentCard', 'A2ASendMessage', 'A2AGetTask', 'A2ACancelTask',
  'SkillManage', 'REPL',
] as const;

const FROZEN_KIRO_EXCLUDED_ALL = [
  'invoke_sub_agent', 'delegate', 'run_workflow', 'subagent_*', 'update_session_information',
  'ask_user_question', 'enter_plan_mode', 'exit_plan_mode', 'skill',
] as const;

/**
 * 核实 dsh/profile.ts:146-156 后，24 个 DSH_DISABLED_PLUGINS 均为插件编号（如 otel、agent-team、
 * plan-mode、user-questions 等），仓库中不存在插件编号到模型可调用工具名的映射依据，因此不进入表 1，
 * 改为在表 2 对真实写出的 cosyee.patch.yml 做插件级集合与可调放行/停用断言。
 */

/** DSH 24 个默认停用插件的冻结基准（用于表 2 插件级 patch 精确断言）。 */
const FROZEN_DSH_DISABLED_ALL = [
  'subagent', 'agent-team', 'tool-agent-team', 'subagent-spawn-in-process', 'subagent-fork-in-process',
  'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'workflow-ptc', 'tool-workflow',
  'session-log-deepseek', 'session-telemetry-otel', 'otel', 'goal', 'tool-goal', 'goal-round-driver',
  'command-goal', 'plan-mode', 'user-questions', 'skill', 'skill-filesystem', 'tool-skill', 'tool-todo',
  'upstream-skills',
] as const;

/** DSH tuning 允许放开的 11 个可调插件冻结基准（用于表 2）。 */
const FROZEN_DSH_TUNABLE_PLUGINS = [
  'session-log-deepseek', 'session-telemetry-otel', 'otel',
  'goal', 'tool-goal', 'goal-round-driver', 'command-goal',
  'skill', 'skill-filesystem', 'tool-skill', 'tool-todo',
] as const;

/** DSH groups 全量插件冻结基准（textOnly / only 额外写入 patch，用于表 2）。 */
const FROZEN_DSH_GROUP_PLUGINS = [
  'tool-bash', 'tool-pwsh', 'tool-jobs',
  'tool-web', 'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http',
  'tool-fs', 'tool-fs-search', 'tool-working-directory',
  'tool-plugin-manager', 'ptc-runtime', 'mcp-resources', 'tool-executor-ptc',
] as const;

export const ENGINE_POLICY_DIFFS: readonly BaselineDiffRule[] = [
  // ── 1. Claude（4 条规则） ──
  {
    id: 'claude:chat-appResources-disables-native-agent',
    engine: 'claude',
    publicAllowed: true,
    actualAllowed: false,
    baseline: ['Agent'],
    baselineReason: '生产 appResources 在主会话注入 nativeSubagentTools("claude")，禁用原生 Agent',
    conditions: [
      { condition: 'default', sessions: ['chat'], reason: '同基准' },
      { condition: 'readOnly', sessions: ['chat'], reason: '同基准' },
      { condition: 'unattended', sessions: ['chat'], reason: '同基准' },
      { condition: 'locked', sessions: ['chat'], reason: '同基准' },
      { condition: 'disable', sessions: ['chat'], reason: '同基准' },
    ],
  },
  {
    id: 'claude:delegate-policy-disables-native-and-disallowed',
    engine: 'claude',
    publicAllowed: true,
    actualAllowed: false,
    baseline: ['Agent', 'Skill'],
    baselineReason: '生产 delegateResourcePolicy 为 Claude 委派注入原生子代理（Agent）与默认停用项（Skill、Workflow 等）',
    conditions: [
      { condition: 'default', sessions: ['delegate'], reason: '同基准' },
      { condition: 'readOnly', sessions: ['delegate'], reason: '同基准' },
      { condition: 'unattended', sessions: ['delegate'], reason: '同基准' },
      { condition: 'disable', sessions: ['delegate'], reason: '同基准' },
      {
        condition: 'locked',
        sessions: ['delegate'],
        remove: ['Skill'],
        reason: 'locked 中 Skill 已归入 claude:delegate-unlocks-locked，避免重复登记',
      },
      {
        condition: 'delegateAllow',
        sessions: ['delegate'],
        remove: ['Skill'],
        add: ['NotebookEdit'],
        reason: 'tuning.allow 放行 Skill（Agent 仍受原生子代理保护），tuning.deny 停用 NotebookEdit',
      },
    ],
  },
  {
    id: 'claude:delegate-unlocks-locked',
    engine: 'claude',
    publicAllowed: true,
    actualAllowed: false,
    baseline: ['Read', 'Bash', 'Edit', 'Write', 'Skill'],
    baselineReason: 'claude/resources 在委派会话关闭锁定豁免（spec.kind !== "delegate"），disable 可停用锁定原生工具',
    conditions: [
      { condition: 'locked', sessions: ['delegate'], reason: '仅委派会话触发' },
    ],
  },
  {
    id: 'claude:delegate-readonly-keeps-edit-bridge',
    engine: 'claude',
    publicAllowed: false,
    actualAllowed: true,
    baseline: ['mcp__cosyee__matrix_edit_probe'],
    baselineReason: 'blockEditForReadOnly 对 Claude 委派返回 false，编辑类宿主桥工具在只读委派下仍保留',
    conditions: [
      { condition: 'readOnly', sessions: ['delegate'], reason: '仅 Claude 委派只读保留编辑类桥工具' },
    ],
  },

  // ── 2. Codex（2 条规则） ──
  {
    id: 'codex:apply-patch-unhideable',
    engine: 'codex',
    publicAllowed: false,
    actualAllowed: true,
    baseline: ['apply_patch'],
    baselineReason: 'apply_patch 没有隐藏开关，白名单/纯文本下仍无法通过启动配置隐藏；只读时靠沙箱和审批拒绝',
    conditions: [
      { condition: 'textOnly', sessions: ['chat', 'delegate'], reason: 'only: [] 下 apply_patch 仍未隐藏' },
      { condition: 'only', sessions: ['chat', 'delegate'], reason: 'only 白名单下 apply_patch 仍未隐藏' },
    ],
  },
  {
    id: 'codex:pool-disables-native-subagent',
    engine: 'codex',
    publicAllowed: true,
    actualAllowed: false,
    baseline: ['spawn_agent', 'send_input', 'wait_agent', 'close_agent', 'resume_agent'],
    baselineReason: 'Codex pool 启动参数默认关闭 multi_agent/agents.enabled，原生子代理 5 个工具全条件均不可用',
    conditions: [
      { condition: 'default', sessions: ['chat', 'delegate'], reason: '同基准' },
      { condition: 'readOnly', sessions: ['chat', 'delegate'], reason: '同基准' },
      { condition: 'unattended', sessions: ['chat', 'delegate'], reason: '同基准' },
      { condition: 'locked', sessions: ['chat', 'delegate'], reason: '同基准' },
      { condition: 'delegateAllow', sessions: ['delegate'], reason: 'tuning.allow 不能打开被锁定的 multi_agent' },
      {
        condition: 'disable',
        sessions: ['chat', 'delegate'],
        remove: ['spawn_agent'],
        reason: 'disable 条件下公共规则已禁用 spawn_agent，其余 4 项由启动参数关闭',
      },
    ],
  },

  // ── 3. Agy（2 条基准规则 + 条件增减） ──
  {
    id: 'agy:host-blocked-native',
    engine: 'agy',
    publicAllowed: true,
    actualAllowed: false,
    baseline: FROZEN_AGY_HOST_BLOCKED,
    baselineReason: 'Agy 固定封禁 9 个宿主子代理/计划原生工具（注：桥侧 AskUserQuestion 生产上已在 appResources.ts:89 排除，不注册到 Agy）',
    conditions: [
      { condition: 'default', sessions: ['chat'], reason: '主会话同基准' },
      { condition: 'readOnly', sessions: ['chat'], reason: '主会话同基准' },
      { condition: 'locked', sessions: ['chat'], reason: '主会话同基准' },
      { condition: 'disable', sessions: ['chat'], reason: '主会话同基准' },
      {
        condition: 'unattended',
        sessions: ['chat', 'delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'submit_plan'],
        reason: 'unattended 下公共规则已禁 plan 3 项',
      },
      {
        condition: 'default',
        sessions: ['delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'submit_plan'],
        reason: '生产委派默认 unattended=true，公共规则已禁 plan 3 项',
      },
      {
        condition: 'readOnly',
        sessions: ['delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'submit_plan'],
        reason: '生产委派默认 unattended=true，公共规则已禁 plan 3 项',
      },
      {
        condition: 'locked',
        sessions: ['delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'submit_plan'],
        reason: '生产委派默认 unattended=true，公共规则已禁 plan 3 项',
      },
      {
        condition: 'disable',
        sessions: ['delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'submit_plan'],
        reason: '生产委派默认 unattended=true，公共规则已禁 plan 3 项',
      },
      {
        condition: 'delegateAllow',
        sessions: ['delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'submit_plan'],
        reason: '生产委派默认 unattended=true（移除 plan 3 项）；修复后 tuning.deny 不再能移除锁定工具 run_command',
      },
    ],
  },
  {
    id: 'agy:delegate-baseline-subset',
    engine: 'agy',
    publicAllowed: true,
    actualAllowed: false,
    baseline: ['manage_task', 'update_steps', 'schedule'],
    baselineReason: 'Agy 委派默认白名单 AGY_DELEGATE_TOOLS 仅 5 项，缺少上述 3 个原生工具（ask_question 在生产委派 unattended=true 下已由公共规则禁用）',
    conditions: [
      { condition: 'default', sessions: ['delegate'], reason: '同基准' },
      { condition: 'readOnly', sessions: ['delegate'], reason: '同基准' },
      { condition: 'unattended', sessions: ['delegate'], reason: '同基准' },
      { condition: 'locked', sessions: ['delegate'], reason: '同基准' },
      { condition: 'disable', sessions: ['delegate'], reason: '同基准' },
      {
        condition: 'delegateAllow',
        sessions: ['delegate'],
        remove: ['update_steps'],
        reason: 'delegateAllow 中 tuning.allow 放开 update_steps，其余 2 项保持缺失',
      },
    ],
  },

  // ── 4. Pi（1 条基准规则 + 条件增减） ──
  {
    id: 'pi:chat-boot-active-native-subset',
    engine: 'pi',
    publicAllowed: true,
    actualAllowed: false,
    baseline: ['grep', 'find', 'ls', 'powershell'],
    baselineReason: 'pi/driver.ts:153 主会话启动 COSYEE_PI_BOOT_ACTIVE_NATIVE 仅激活 read/bash/edit/write，不含此 4 项',
    conditions: [
      { condition: 'default', sessions: ['chat'], reason: '同基准' },
      { condition: 'readOnly', sessions: ['chat'], reason: '同基准' },
      { condition: 'unattended', sessions: ['chat'], reason: '同基准' },
      { condition: 'locked', sessions: ['chat'], remove: ['ls'], reason: 'locked 测试中 ls 已被 disable（公共=拒绝）' },
      { condition: 'disable', sessions: ['chat'], remove: ['ls'], reason: 'disable 测试中 ls 已被停用（公共=拒绝）' },
    ],
  },

  // ── 5. CodeBuddy（1 条基准规则 + 条件增减；探针来自停用名单本身，非完整工具清单） ──
  {
    id: 'codebuddy:static-deny-list-not-full-catalog',
    engine: 'codebuddy',
    publicAllowed: true,
    actualAllowed: false,
    baseline: FROZEN_CODEBUDDY_DENIED_ALL,
    baselineReason: 'codebuddy/protocol.ts 默认将 46 项 CODEBUDDY_DENIED_TOOLS 写入 settings.json（注：探针取自停用名单+代表项，非完整原生清单）',
    conditions: [
      { condition: 'default', sessions: ['chat'], reason: '主会话同基准' },
      { condition: 'readOnly', sessions: ['chat'], reason: '主会话同基准' },
      { condition: 'locked', sessions: ['chat'], reason: '主会话同基准（桥侧 Skill 另由 ToolBridge 放行）' },
      { condition: 'disable', sessions: ['chat'], reason: '主会话同基准（显式禁用的 WebFetch 公共亦为拒绝）' },
      {
        condition: 'unattended',
        sessions: ['chat', 'delegate'],
        remove: ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'],
        reason: 'unattended 下公共规则已禁 ask/plan 3 项',
      },
      {
        condition: 'default',
        sessions: ['delegate'],
        remove: ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'],
        reason: '生产委派默认 unattended=true，公共规则已禁 ask/plan 3 项',
      },
      {
        condition: 'readOnly',
        sessions: ['delegate'],
        remove: ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'],
        reason: '生产委派默认 unattended=true，公共规则已禁 ask/plan 3 项',
      },
      {
        condition: 'locked',
        sessions: ['delegate'],
        remove: ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'],
        reason: '生产委派默认 unattended=true，公共规则已禁 ask/plan 3 项',
      },
      {
        condition: 'disable',
        sessions: ['delegate'],
        remove: ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'],
        reason: '生产委派默认 unattended=true，公共规则已禁 ask/plan 3 项',
      },
      {
        condition: 'delegateAllow',
        sessions: ['delegate'],
        remove: ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'TaskCreate'],
        add: ['WebFetch'],
        reason: '生产委派默认 unattended=true（移除 ask/plan 3 项）；tuning.allow 放开 TaskCreate，tuning.deny 追加禁用 WebFetch',
      },
    ],
  },

  // ── 6. DSH（表 1 无条目：24 项为插件编号，见表 2 插件级 patch 断言） ──

  // ── 7. Kiro CLI（1 条基准规则 + 条件增减） ──
  {
    id: 'kirocli:static-excluded-list',
    engine: 'kirocli',
    publicAllowed: true,
    actualAllowed: false,
    baseline: FROZEN_KIRO_EXCLUDED_ALL,
    baselineReason: 'kirocli/protocol.ts 默认在 customAgents[0].excludedTools 排除 9 项内置工具',
    conditions: [
      { condition: 'default', sessions: ['chat'], reason: '主会话同基准' },
      { condition: 'readOnly', sessions: ['chat'], reason: '主会话同基准' },
      { condition: 'locked', sessions: ['chat'], reason: '主会话同基准（桥侧 Skill/delegate 由 ToolBridge 放行）' },
      { condition: 'disable', sessions: ['chat'], reason: '主会话同基准（显式禁用的 fs_write 公共亦为拒绝）' },
      {
        condition: 'unattended',
        sessions: ['chat', 'delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'ask_user_question'],
        reason: '无人值守已禁提问与计划',
      },
      ...(['default', 'readOnly', 'locked', 'disable'] as const).map(condition => ({
        condition, sessions: ['delegate' as const],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'ask_user_question'],
        reason: '生产委派默认无人值守，已禁提问与计划',
      })),
      {
        condition: 'delegateAllow',
        sessions: ['delegate'],
        remove: ['enter_plan_mode', 'exit_plan_mode', 'ask_user_question', 'update_session_information'],
        add: ['fs_write'],
        reason: '生产委派默认无人值守（移除提问与计划）；tuning.allow 仅放开 update_session_information，tuning.deny 追加排除 fs_write',
      },
    ],
  },
];

// ───────────────────────── 表 2：能力限制、运行期权限答复与无静态可读生效表边界 ─────────────────────────
export const ENGINE_CAPABILITY_LIMITS: readonly CapabilityLimit[] = [
  {
    id: 'claude:plan-runtime-hook-only',
    engine: 'claude',
    condition: 'plan',
    description: 'Claude 计划模式没有静态工具生效表，由 CLI permission_mode=plan 与 PreToolUse hook 运行期拦截外部非只读 MCP',
  },
  {
    id: 'claude:ephemeral-relies-on-resolver-only',
    engine: 'claude',
    condition: 'textOnly',
    description: 'claudePolicy 自身不读 spec.ephemeral，纯文本依赖宿主 resolver 注入 only: [] 与 ClaudeSession.can_use_tool 运行期拒绝',
  },
  {
    id: 'claude:delegate-readonly-exception-in-public-rule',
    engine: 'claude',
    condition: 'readOnly',
    description: '公共函数 blockEditForReadOnly 对 Claude 委派显式返回 false，保留宿主桥 edit 工具',
  },
  {
    id: 'codex:plan-runtime-sandbox-and-approval',
    engine: 'codex',
    condition: 'plan',
    description: 'Codex 计划模式在活跃回合下由 turn/start 的 sandboxPolicy=readOnly 与 CodexSession.request 的 !this.bridge.readOnly 守卫拒绝命令审批（退出计划后恢复 accept）',
  },
  {
    id: 'codex:textonly-runtime-sandbox-and-approval',
    engine: 'codex',
    condition: 'textOnly',
    description: 'Codex 纯文本在活跃回合下由 thread/start(ephemeral/read-only)、turn/start(approvalPolicy=never, sandboxPolicy=readOnly) 与 CodexSession.request 的 !this.spec.ephemeral 守卫拒绝命令审批（同条件活跃回合普通会话返回 accept）',
  },
  {
    id: 'codex:delegate-tuning-feature-level',
    engine: 'codex',
    condition: 'delegateAllow',
    description: 'Codex 委派 tuning 仅作用于 CLI feature 开关（锁定 multi_agent/hooks/multi_agent_v2），无逐工具生效表',
  },
  {
    id: 'codex:sse-mcp-unsupported',
    engine: 'codex',
    condition: 'disable',
    description: 'Codex 校验拒绝 SSE 传输协议的外部 MCP（抛 UNSUPPORTED）',
  },
  {
    id: 'agy:plan-runtime-mode-and-permission',
    engine: 'agy',
    condition: 'plan',
    description: 'Agy 计划模式通过 AgySession.plan 切换 session/set_mode(plan) 与运行期 session/request_permission 拦截',
  },
  {
    id: 'agy:textonly-runtime-permission-reject',
    engine: 'agy',
    condition: 'textOnly',
    description: 'Agy 纯文本在开轮状态下通过 AgySession.allow 拒绝一切 session/request_permission（同条件普通会话放行）',
  },
  {
    id: 'agy:external-mcp-no-per-tool-filter',
    engine: 'agy',
    condition: 'disable',
    description: 'Agy 外部 MCP 不支持按单工具名 only/disable，触发即抛 UNSUPPORTED',
  },
  {
    id: 'agy:legacy-native-disable-unsupported',
    engine: 'agy',
    condition: 'disable',
    description: 'Agy 禁用旧版原生工具名（如 view_file）直接抛 UNSUPPORTED',
  },
  {
    id: 'pi:plan-runtime-gate-and-bridge-invoke',
    engine: 'pi',
    condition: 'plan',
    description: 'Pi 计划模式无静态工具列表变更，由扩展管道 gate 与 ToolBridge.invoke 运行期拦截（shell 仅放行 ls|pwd|git status|git diff）',
  },
  {
    id: 'pi:ephemeral-relies-on-resolver-only',
    engine: 'pi',
    condition: 'textOnly',
    description: 'Pi 驱动与 ToolBridge 不直接判断 spec.ephemeral，纯文本依赖宿主 resolver 注入 only: []',
  },
  {
    id: 'pi:remote-mcp-filter-unsupported',
    engine: 'pi',
    condition: 'disable',
    description: 'Pi 非 stdio 远程外部 MCP 在任何工具过滤策略下抛 UNSUPPORTED',
  },
  {
    id: 'codebuddy:plan-bridge-invoke-only',
    engine: 'codebuddy',
    condition: 'plan',
    description: 'CodeBuddy 计划模式原生侧无静态工具清单，宿主桥经 ToolBridge.invoke 在 planning=true 时拒绝 edit/shell 工具',
  },
  {
    id: 'codebuddy:permission-rejects-ephemeral-oneshot',
    engine: 'codebuddy',
    condition: 'textOnly',
    description: 'CodeBuddy 在 ACP session/request_permission 回调中对 ephemeral/oneshot 固定返回 reject',
  },
  {
    id: 'codebuddy:unsupported-native-only-or-category',
    engine: 'codebuddy',
    condition: 'only',
    description: 'CodeBuddy 不支持原生工具白名单 only 或非 agent/ask/plan 类别禁用（抛 UNSUPPORTED）',
  },
  {
    id: 'codebuddy:remote-mcp-filter-unsupported',
    engine: 'codebuddy',
    condition: 'disable',
    description: 'CodeBuddy 非 stdio 远程外部 MCP 在任何工具过滤策略下抛 UNSUPPORTED',
  },
  {
    id: 'dsh:default-disabled-plugins-patch',
    engine: 'dsh',
    condition: 'default',
    description: 'DSH 默认在 cosyee.patch.yml 写入 24 个插件级禁用项（非模型工具名），disable 追加指定插件，textOnly/only 追加全部 groups 插件',
  },
  {
    id: 'dsh:delegate-tuning-plugins-only',
    engine: 'dsh',
    condition: 'delegateAllow',
    description: 'DSH 委派 tuning 仅可放开 11 个 TUNABLE_PLUGINS，拒绝放开 13 个底线禁用插件，并支持 tuning.deny 停用可调插件',
  },
  {
    id: 'dsh:plan-bridge-invoke-only',
    engine: 'dsh',
    condition: 'plan',
    description: 'DSH 计划模式原生侧无静态工具清单，宿主桥经 ToolBridge.invoke 在 planning=true 时拒绝 edit/shell 工具',
  },
  {
    id: 'dsh:permission-rejects-ephemeral-oneshot',
    engine: 'dsh',
    condition: 'textOnly',
    description: 'DSH 在 ACP session/request_permission 回调中对 ephemeral/oneshot 固定返回 reject',
  },
  {
    id: 'dsh:plugin-granularity-only',
    engine: 'dsh',
    condition: 'disable',
    description: 'DSH 仅支持插件粒度禁用，原生 only、单工具 disable 或非 ask/plan 类别禁用均抛 UNSUPPORTED',
  },
  {
    id: 'dsh:remote-mcp-filter-unsupported',
    engine: 'dsh',
    condition: 'disable',
    description: 'DSH 非 stdio 远程外部 MCP 在任何工具过滤策略下抛 UNSUPPORTED',
  },
  {
    id: 'kirocli:plan-bridge-invoke-only',
    engine: 'kirocli',
    condition: 'plan',
    description: 'Kiro CLI 计划模式原生侧无静态工具清单，宿主桥经 ToolBridge.invoke 在 planning=true 时拒绝 edit/shell 工具',
  },
  {
    id: 'kirocli:permission-rejects-ephemeral-oneshot',
    engine: 'kirocli',
    condition: 'textOnly',
    description: 'Kiro CLI 在 ACP session/request_permission 回调中对 ephemeral/oneshot 固定返回 reject',
  },
  {
    id: 'kirocli:unsupported-native-only-or-category',
    engine: 'kirocli',
    condition: 'only',
    description: 'Kiro CLI 不支持原生工具白名单 only 或非 agent/ask/plan 类别禁用（抛 UNSUPPORTED）',
  },
  {
    id: 'kirocli:remote-mcp-filter-unsupported',
    engine: 'kirocli',
    condition: 'disable',
    description: 'Kiro CLI 非 stdio 远程外部 MCP 在任何工具过滤策略下抛 UNSUPPORTED',
  },
];

const EXPECTED_DIFFS = expandBaselineRules(ENGINE_POLICY_DIFFS);
const EXPECTED_LIMIT_IDS = ENGINE_CAPABILITY_LIMITS.map(l => l.id).sort();

const covered = new Set<CellKey>();
const observedDiffs = new Set<string>();
const verifiedLimits = new Set<string>();
let lastMarkedAssertions = 0;

/** 仅允许在执行了至少一条新 expect 断言且成立后登记覆盖，避免空登记或提前登记。 */
function markCovered(engine: MatrixEngine, condition: Condition, session: SessionKind) {
  const current = expect.getState().assertionCalls;
  if (current <= lastMarkedAssertions) {
    throw new Error(`格子 ${engine}:${condition}:${session} 未执行任何新断言，禁止登记覆盖`);
  }
  lastMarkedAssertions = current;
  covered.add(`${engine}:${condition}:${session}`);
}

function assertCapabilityLimit(id: CapabilityLimit['id'], conditionHolds: boolean) {
  expect(conditionHolds, `能力限制断言失败: ${id}`).toBe(true);
  verifiedLimits.add(id);
}

// ───────────────────────── 从生产清单构造各引擎工具探针（不手抄） ─────────────────────────

const CLAUDE_NATIVE_PROBES: readonly ToolProbe[] = toolCatalog('claude', {}, [], null, new Set()).map(t => ({
  id: t.id,
  category: t.category,
  bridge: false,
}));

const CODEX_NATIVE_PROBES: readonly ToolProbe[] = nativeTools('codex', 'gpt-5.5').map(t => ({
  id: t.id,
  category: t.category as ToolCategory,
  bridge: false,
}));

const AGY_NATIVE_PROBES: readonly ToolProbe[] = [
  ...new Set([...AGY_KNOWN_TOOLS, ...(HOST_BLOCKED_TOOLS_BY_ENGINE.agy ?? [])]),
].map(id => ({
  id,
  category: toolCategory(id),
  bridge: false,
}));

const PI_NATIVE_PROBES: readonly ToolProbe[] = Object.entries(piNative).map(([id, cat]) => ({
  id,
  category: cat as ToolCategory,
  bridge: false,
}));

/**
 * CodeBuddy 原生探针：取自停用名单 CODEBUDDY_DENIED_TOOLS 本身加 3 个代表性原生名，
 * 不是 CodeBuddy 完整原生工具清单。
 */
const CODEBUDDY_DENIED_PROBES: readonly ToolProbe[] = [
  ...CODEBUDDY_DENIED_TOOLS,
  'Read',
  'Edit',
  'WebFetch',
].map(id => ({
  id,
  category: toolCategory(id),
  bridge: false,
}));

const KIRO_NATIVE_PROBES: readonly ToolProbe[] = [
  ...KIROCLI_EXCLUDED_TOOLS,
  'fs_read',
  'fs_write',
].map(id => ({
  id,
  category: toolCategory(id),
  bridge: false,
}));

let workRoot = '';
let piFakeBinPath = '';
let piToolSearchExtPath = '';

beforeAll(async () => {
  workRoot = await mkdtemp(path.join(tmpdir(), 'cosyee-policy-matrix-'));
  await mkdir(path.join(workRoot, 'account'), { recursive: true });
  piFakeBinPath = path.join(workRoot, 'fake-pi-bin', 'pi.js');
  piToolSearchExtPath = path.join(workRoot, 'fake-pi-bin', 'extensions', 'tool-search', 'index.js');
  await mkdir(path.dirname(piToolSearchExtPath), { recursive: true });
  await writeFile(piFakeBinPath, '// fake pi bin\n', 'utf8');
  await writeFile(piToolSearchExtPath, '// fake tool-search ext\n', 'utf8');
});

/** 生产委派会话始终经 consumers/session.ts + appTools.ts 置为 unattended，独立公共规则按此基线构造。 */
function basePolicyFor(session: SessionKind, extra: ToolPolicy & { unattended?: boolean } = {}): ToolPolicy & { unattended?: boolean } {
  if (session === 'delegate') {
    const cats = [...new Set([...(extra.disableCategories ?? []), 'ask' as const, 'plan' as const])];
    return { ...extra, unattended: true, disableCategories: cats };
  }
  return extra;
}

const EDIT_BRIDGE_PROBE: ToolProbe = {
  id: 'mcp__cosyee__' + EDIT_BRIDGE_PROBE_SPEC.name,
  category: 'edit',
  bridge: true,
  bridgeName: EDIT_BRIDGE_PROBE_SPEC.name,
};

/** 逐引擎验证真实宿主装配中 category='edit' 桥工具的非只读可用、只读不可用（Claude 委派保留现状例外）。 */
async function assertEditBridgeReadOnly(engine: MatrixEngine, session: SessionKind): Promise<boolean> {
  const writable = await resolveWithEditBridge(workRoot, engine, session, { readOnly: false });
  const readOnly = await resolveWithEditBridge(workRoot, engine, session, { readOnly: true });
  const writableHas = writable.resources.cosyeeTools.some(t => t.name === EDIT_BRIDGE_PROBE_SPEC.name);
  const readOnlyHas = readOnly.resources.cosyeeTools.some(t => t.name === EDIT_BRIDGE_PROBE_SPEC.name);
  expect(writableHas, `${engine}:${session} 非只读应放行 edit 桥工具`).toBe(true);
  if (engine === 'claude' && session === 'delegate') {
    expect(readOnlyHas, 'Claude 委派只读保留 edit 桥工具（现状例外）').toBe(true);
  } else {
    expect(readOnlyHas, `${engine}:${session} 只读应拦截 edit 桥工具`).toBe(false);
  }
  return readOnlyHas;
}

beforeEach(() => {
  lastMarkedAssertions = 0;
});

afterAll(async () => {
  if (workRoot && path.basename(workRoot).includes('cosyee-')) {
    await rm(workRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe('七引擎权限对照矩阵', () => {
  it('声明差异与独立矩阵逐引擎一一对应且有原因', () => {
    for (const engine of ENGINES) {
      const entries = Object.entries(ADAPTER_DECLARATIONS[engine].policy.differences);
      expect(entries.map(([key]) => `${engine}:${key}`).sort()).toEqual(
        ENGINE_POLICY_DIFFS.filter(d => d.engine === engine).map(d => d.id).sort());
      for (const [, reason] of entries) expect(reason.trim()).not.toBe('');
    }
  });

  it('限定优先于停用和锁定，交互限制优先于锁定', () => {
    expect(toolDenial({ only: [], disable: ['Read'] }, 'Read', 'read', true)).toBe('outside-only');
    expect(toolDenial({ only: ['Read'], disable: ['Read'] }, 'Read', 'read', true)).toBeUndefined();
    expect(toolDenial({ unattended: true }, 'ask_user_question', undefined, true)).toBe('unattended');
  });

  it.each(ENGINES)('%s：独立委派停用、主会话不继承调优、会话停用', async engine => {
    const deny = { claude: 'NotebookEdit', codex: 'custom_feat', agy: 'run_command', pi: 'ls',
      codebuddy: 'WebFetch', dsh: 'tool-web', kirocli: 'fs_write' }[engine];
    const tuning = { deny: [deny] };
    const chat = await resolveWithHost(workRoot, engine, 'chat', { tuning, deny: ['vault_save'] });
    expect(chat.resources.tuning).toBeUndefined();
    expect(chat.resources.cosyeeTools.map(t => t.name)).not.toContain('vault_save');
    expect(chat.resources.cosyeeTools.map(t => t.name)).toContain('vault_search');
    const { resources } = await resolveWithHost(workRoot, engine, 'delegate', { tuning });
    const start = makeSpec(workRoot, 'delegate', { engine, resources, unattended: true });
    switch (engine) {
      case 'claude': expect(claudePolicy(start).allows(deny)).toBe(false); break;
      case 'codex': expect(codexDisabledFeatures(resources.tuning)).toContain(deny); break;
      case 'agy': expect(agyAgentForSpec(start).tools).toContain(deny); break; // 全部候选锁定
      case 'pi': {
        expect(resources.tuning).toBeUndefined();
        const pi = await resolveWithHost(workRoot, engine, 'delegate', { tuning: { allow: ['ls'] }, tools: { disable: ['ls'] } });
        expect(pi.resources.tuning).toBeUndefined();
        expect(pi.resources.tools.disable).toContain('ls');
        break;
      }
      case 'codebuddy': {
        const dir = await mkdtemp(path.join(workRoot, 'deny-'));
        await codeBuddyArgs(dir, resources.tools, '', undefined, resources.tuning);
        expect(JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')).permissions.deny).toContain(deny);
        break;
      }
      case 'dsh': expect(dshDisabledPlugins(resources.tools, resources.tuning)).toContain(deny); break;
      case 'kirocli': expect((await kiroMeta(start)).kiro.customAgents[0].excludedTools).toContain(deny); break;
    }
  });

  describe('1. Claude', () => {
    it('默认 / 只读 / 无人值守 / 纯文本 / 锁定 / only / disable（主会话与委派，走生产装配）', async () => {
      for (const session of SESSIONS) {
        // default
        const defRes = await resolveWithHost(workRoot, 'claude', session);
        const bridgeProbes = probesFromCosyeeTools(defRes.resources.cosyeeTools);
        const allProbes = [...CLAUDE_NATIVE_PROBES, ...bridgeProbes];
        const defP = claudePolicy(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: defRes.resources }));
        if (session === 'chat') {
          expect(defP.defs.map(d => d.name)).toContain('vault_save');
          expect(defP.defs.map(d => d.name)).toContain('confirm_intent');
        } else {
          expect(defP.defs.map(d => d.name)).toEqual(['tool_result_search']);
          expect(defP.deny).toEqual(expect.arrayContaining(['Agent', 'Skill', 'Workflow']));
        }
        compareAndCollectDiffs(observedDiffs, 'claude', 'default', session, basePolicyFor(session), allProbes, t =>
          t.bridge ? defP.defs.some(d => d.name === t.bridgeName) : !defP.deny.includes(t.id),
        );
        markCovered('claude', 'default', session);

        // readOnly（真实宿主装配注入 category='edit' 桥工具，公共基准写死拒绝，Claude 委派例外由现状固定）
        const roEditAllowed = await assertEditBridgeReadOnly('claude', session);
        const roRes = await resolveWithHost(workRoot, 'claude', session, { readOnly: true });
        const roP = claudePolicy(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: roRes.resources }));
        if (session === 'chat') {
          expect(roP.defs.some(d => d.name === 'vault_save')).toBe(true);
        } else {
          expect(roP.defs.some(d => d.name === 'tool_result_search')).toBe(true);
          assertCapabilityLimit(
            'claude:delegate-readonly-exception-in-public-rule',
            roEditAllowed && roP.defs.some(d => d.name === 'tool_result_search'),
          );
        }
        compareAndCollectDiffs(
          observedDiffs,
          'claude',
          'readOnly',
          session,
          basePolicyFor(session),
          [...allProbes, EDIT_BRIDGE_PROBE],
          t => (t.id === EDIT_BRIDGE_PROBE.id ? roEditAllowed : t.bridge ? roP.defs.some(d => d.name === t.bridgeName) : !roP.deny.includes(t.id)),
          { readOnly: true },
        );
        markCovered('claude', 'readOnly', session);

        // unattended
        const unattRes = await resolveWithHost(workRoot, 'claude', session, { unattended: true });
        const unattP = claudePolicy(makeSpec(workRoot, session, { unattended: true, resources: unattRes.resources }));
        expect(unattP.deny).toEqual(expect.arrayContaining(['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']));
        expect(unattP.defs.some(d => d.name === 'confirm_intent')).toBe(false);
        compareAndCollectDiffs(
          observedDiffs,
          'claude',
          'unattended',
          session,
          { unattended: true, disableCategories: ['ask', 'plan'] },
          allProbes,
          t => (t.bridge ? unattP.defs.some(d => d.name === t.bridgeName) : !unattP.deny.includes(t.id)),
        );
        markCovered('claude', 'unattended', session);

        // textOnly (ephemeral)
        const txtRes = await resolveWithHost(workRoot, 'claude', session, { ephemeral: true });
        const txtP = claudePolicy(makeSpec(workRoot, session, { ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }));
        expect(txtP.args).toContain('--tools');
        expect(txtP.args[txtP.args.indexOf('--tools') + 1]).toBe('');
        expect(txtP.defs).toEqual([]);
        const directEphemeralP = claudePolicy(makeSpec(workRoot, session, { ephemeral: true, resources: makeResources() }));
        assertCapabilityLimit(
          'claude:ephemeral-relies-on-resolver-only',
          directEphemeralP.allows('Read') === true && txtP.allows('Read') === false,
        );
        compareAndCollectDiffs(
          observedDiffs,
          'claude',
          'textOnly',
          session,
          basePolicyFor(session, { only: [] }),
          allProbes,
          t => (t.bridge ? txtP.defs.some(d => d.name === t.bridgeName) : !txtP.deny.includes(t.id) && txtP.allows(t.id)),
        );
        markCovered('claude', 'textOnly', session);

        // locked（走生产 resolveWithHost）
        const lockTools: ToolPolicy = {
          disable: ['Read', 'Bash', 'Edit', 'Write', 'Skill', 'mcp__cosyee__delegate', 'NotebookEdit'],
        };
        const lockRes = await resolveWithHost(workRoot, 'claude', session, { tools: lockTools });
        const lockP = claudePolicy(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: lockRes.resources }));
        if (session === 'chat') {
          expect(lockP.allows('Read')).toBe(true);
          expect(lockP.allows('Bash')).toBe(true);
          expect(lockP.defs.some(d => d.name === 'delegate')).toBe(true);
        } else {
          expect(lockP.allows('Read')).toBe(false);
          expect(lockP.allows('Bash')).toBe(false);
        }
        expect(lockP.allows('NotebookEdit')).toBe(false);
        compareAndCollectDiffs(
          observedDiffs,
          'claude',
          'locked',
          session,
          basePolicyFor(session, lockTools),
          allProbes,
          t => (t.bridge ? lockP.defs.some(d => d.name === t.bridgeName) : !lockP.deny.includes(t.id) && lockP.allows(t.id)),
        );
        markCovered('claude', 'locked', session);

        // only（走生产 resolveWithHost；Claude 委派 delegateResourcePolicy 会剥离 mcp__*，故委派只传原生 Read）
        const onlyTools: ToolPolicy = session === 'chat'
          ? { only: ['Read', 'mcp__cosyee__vault_search'] }
          : { only: ['Read'] };
        const onlyRes = await resolveWithHost(workRoot, 'claude', session, { tools: onlyTools });
        const onlyP = claudePolicy(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: onlyRes.resources }));
        expect(onlyP.args).toContain('--tools');
        expect(onlyP.args[onlyP.args.indexOf('--tools') + 1]).toBe('Read');
        expect(onlyP.defs.map(d => d.name)).toEqual(session === 'chat' ? ['vault_search'] : []);
        compareAndCollectDiffs(
          observedDiffs,
          'claude',
          'only',
          session,
          basePolicyFor(session, onlyTools),
          allProbes,
          t => (t.bridge ? onlyP.defs.some(d => d.name === t.bridgeName) : !onlyP.deny.includes(t.id) && onlyP.allows(t.id)),
        );
        markCovered('claude', 'only', session);

        // disable（走生产 resolveWithHost，含裸名停用桥工具：生产上游已归一化并过滤 cosyeeTools）
        const disTools: ToolPolicy = session === 'chat'
          ? { disable: ['NotebookEdit', 'confirm_intent', 'mcp__cosyee__vault_save'] }
          : { disable: ['NotebookEdit', 'tool_result_search'] };
        const disRes = await resolveWithHost(workRoot, 'claude', session, { tools: disTools });
        const disP = claudePolicy(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: disRes.resources }));
        expect(disP.deny).toContain('NotebookEdit');
        if (session === 'chat') {
          expect(disP.defs.some(d => d.name === 'confirm_intent')).toBe(false);
          expect(disP.defs.some(d => d.name === 'vault_save')).toBe(false);
          expect(disP.defs.some(d => d.name === 'vault_search')).toBe(true);
        } else {
          expect(disP.defs.some(d => d.name === 'tool_result_search')).toBe(false);
        }
        const deniedName = session === 'chat' ? 'vault_save' : 'tool_result_search';
        const deniedCall = await sdkRequest(
          makeContext(workRoot).host,
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: deniedName, arguments: {} } },
          disP,
          { sessionId: 'policy-matrix-session' },
          new AbortController().signal,
        );
        expect((deniedCall as { error?: { code?: number } })?.error?.code).toBe(-32601);
        compareAndCollectDiffs(
          observedDiffs,
          'claude',
          'disable',
          session,
          basePolicyFor(session, disTools),
          allProbes,
          t => (t.bridge ? disP.defs.some(d => d.name === t.bridgeName) : !disP.deny.includes(t.id) && disP.allows(t.id)),
        );
        markCovered('claude', 'disable', session);
      }

      // delegateAllow（仅委派会话）：经 delegateResourcePolicy + 生产解析器验证放行与停用
      const defDelRes = await resolveWithHost(workRoot, 'claude', 'delegate');
      const defDelP = claudePolicy(makeSpec(workRoot, 'delegate', { unattended: true, resources: defDelRes.resources }));
      expect(defDelP.deny).toEqual(expect.arrayContaining(['Agent', 'Skill', 'Workflow']));

      const tuneDelRes = await resolveWithHost(workRoot, 'claude', 'delegate', {
        tuning: { allow: ['Agent', 'Skill', 'Workflow'], deny: ['NotebookEdit'] },
      });
      const tuneDelP = claudePolicy(makeSpec(workRoot, 'delegate', { unattended: true, resources: tuneDelRes.resources }));
      expect(tuneDelP.allows('Agent')).toBe(false);
      expect(tuneDelP.allows('Skill')).toBe(true);
      expect(tuneDelP.allows('Workflow')).toBe(true);
      expect(tuneDelP.allows('NotebookEdit')).toBe(false);
      const delAllProbes = [...CLAUDE_NATIVE_PROBES, ...probesFromCosyeeTools(defDelRes.resources.cosyeeTools)];
      compareAndCollectDiffs(
        observedDiffs,
        'claude',
        'delegateAllow',
        'delegate',
        basePolicyFor('delegate'),
        delAllProbes,
        t => (t.bridge ? tuneDelP.defs.some(d => d.name === t.bridgeName) : !tuneDelP.deny.includes(t.id) && tuneDelP.allows(t.id)),
      );
      markCovered('claude', 'delegateAllow', 'delegate');
    });

    it('计划模式与纯文本运行期权限答复（ClaudeSession 真实控制通道）', async () => {
      const dir = await mkdtemp(path.join(workRoot, 'claude-sess-'));
      const fake = new FakeClaude(dir);
      const ctx: DriverContext = { ...makeContext(dir), spawn: fake.spawn };

      for (const session of SESSIONS) {
        const events: DriverEvent[] = [];
        const spec = makeSpec(workRoot, session, {
          cwd: dir,
          resources: makeResources({ mcp: [SAMPLE_HTTP_MCP] }),
        });
        const s = new ClaudeSession(ctx, spec, e => events.push(e));
        await s.open();
        try {
          await s.plan(true);
          const proc = fake.processes.at(-1)!;
          const reqId = `pre-${session}`;
          proc.send({
            type: 'control_request',
            request_id: reqId,
            request: {
              subtype: 'hook_callback',
              callback_id: 'tool-policy',
              input: { tool_name: 'mcp__ext__update', permission_mode: 'plan' },
            },
          });
          await expect.poll(() =>
            proc.stdin.find(m => m.type === 'control_response' && m.response?.request_id === reqId),
          ).toBeDefined();
          const hookReply = proc.stdin.find(m => m.type === 'control_response' && m.response?.request_id === reqId);
          expect(hookReply?.response?.response?.hookSpecificOutput?.permissionDecision).toBe('deny');
          expect(hookReply?.response?.response?.hookSpecificOutput?.permissionDecisionReason).toBe(PLAN_MCP_DENIED);
          assertCapabilityLimit(
            'claude:plan-runtime-hook-only',
            hookReply?.response?.response?.hookSpecificOutput?.permissionDecisionReason === PLAN_MCP_DENIED,
          );
          markCovered('claude', 'plan', session);
        } finally {
          await s.close();
        }
      }

      // 纯文本下 can_use_tool 必须拒绝
      const txtRes = await resolveWithHost(workRoot, 'claude', 'chat', { ephemeral: true });
      const txtSession = new ClaudeSession(
        ctx,
        makeSpec(workRoot, 'chat', { cwd: dir, ephemeral: true, resources: txtRes.resources }),
        () => {},
      );
      await txtSession.open();
      try {
        const proc = fake.processes.at(-1)!;
        proc.send({
          type: 'control_request',
          request_id: 'txt-can-use',
          request: { subtype: 'can_use_tool', tool_name: 'Read', input: {} },
        });
        await expect.poll(() =>
          proc.stdin.find(m => m.type === 'control_response' && m.response?.request_id === 'txt-can-use'),
        ).toBeDefined();
        const reply = proc.stdin.find(m => m.type === 'control_response' && m.response?.request_id === 'txt-can-use');
        expect(reply?.response?.response?.behavior).toBe('deny');
      } finally {
        await txtSession.close();
      }
    });
  });

  describe('2. Codex', () => {
    async function withCodexEffective<T>(
      session: SessionKind,
      specOverrides: Partial<Parameters<typeof makeSpec>[2]>,
      fn: (eff: {
        spawnArgv: readonly string[];
        threadConfig: Record<string, unknown>;
        mergedConfig: Record<string, unknown>;
        allowsNative: (id: string) => boolean;
      }) => Promise<T> | T,
    ): Promise<T> {
      const fake = createFakeCodexDriver(workRoot);
      try {
        const sess = await fake.driver.start(
          makeSpec(workRoot, session, { model: 'gpt-5.5', ...specOverrides }),
          () => {},
        );
        try {
          const spawnArgv = fake.spawnArgs.at(-1) ?? [];
          const threadStart = fake.rpcCalls.filter(c => c.method === 'thread/start').at(-1);
          const threadConfig = (threadStart?.params?.config ?? {}) as Record<string, unknown>;
          const mergedConfig = parseCodexConfig(spawnArgv, threadConfig);
          return await fn({
            spawnArgv,
            threadConfig,
            mergedConfig,
            allowsNative: id => codexNativeAllowedFromConfig(mergedConfig, id),
          });
        } finally {
          await sess.close();
        }
      } finally {
        fake.releaseTurns();
        await fake.driver.dispose();
      }
    }

    it('默认 / 只读 / 无人值守 / 锁定 / 委派放行 / only / disable（策略与合并启动参数+线程配置，走生产装配）', async () => {
      for (const session of SESSIONS) {
        // default
        const defRes = await resolveWithHost(workRoot, 'codex', session);
        const bridgeProbes = probesFromCosyeeTools(defRes.resources.cosyeeTools);
        const allProbes = [...CODEX_NATIVE_PROBES, ...bridgeProbes];
        const defBridge = new Bridge('codex', makeContext(workRoot), makeSpec(workRoot, session, { unattended: session === 'delegate', resources: defRes.resources }), () => {});
        if (session === 'chat') {
          expect(defBridge.permits('vault_save')).toBe(true);
          expect(defBridge.permits('AskUserQuestion')).toBe(true);
        } else {
          expect(defBridge.permits('tool_result_search')).toBe(true);
        }
        await withCodexEffective(session, { unattended: session === 'delegate', resources: defRes.resources }, ({ allowsNative }) => {
          expect(allowsNative('spawn_agent')).toBe(false);
          expect(allowsNative('exec_command')).toBe(true);
          compareAndCollectDiffs(observedDiffs, 'codex', 'default', session, basePolicyFor(session), allProbes, t =>
            t.bridge ? defBridge.permits(t.bridgeName!) : allowsNative(t.id),
          );
        });
        markCovered('codex', 'default', session);

        // readOnly
        const roEditAllowed = await assertEditBridgeReadOnly('codex', session);
        const roRes = await resolveWithHost(workRoot, 'codex', session, { readOnly: true });
        const roBridge = new Bridge('codex', makeContext(workRoot), makeSpec(workRoot, session, { unattended: session === 'delegate', resources: roRes.resources }), () => {});
        if (session === 'chat') {
          expect(roBridge.permits('vault_search')).toBe(true);
        } else {
          expect(roBridge.permits('tool_result_search')).toBe(true);
        }
        await withCodexEffective(session, { unattended: session === 'delegate', resources: roRes.resources }, ({ allowsNative }) => {
          compareAndCollectDiffs(
            observedDiffs,
            'codex',
            'readOnly',
            session,
            basePolicyFor(session),
            [...allProbes, EDIT_BRIDGE_PROBE],
            t => (t.id === EDIT_BRIDGE_PROBE.id ? roEditAllowed : t.bridge ? roBridge.permits(t.bridgeName!) : allowsNative(t.id)),
            { readOnly: true },
          );
        });
        markCovered('codex', 'readOnly', session);

        // unattended
        const unattRes = await resolveWithHost(workRoot, 'codex', session, { unattended: true });
        const unattBridge = new Bridge('codex', makeContext(workRoot), makeSpec(workRoot, session, { unattended: true, resources: unattRes.resources }), () => {});
        expect(unattBridge.permits('AskUserQuestion')).toBe(false);
        expect(unattBridge.permits('ExitPlanMode')).toBe(false);
        expect(unattBridge.permits('confirm_intent')).toBe(false);
        await withCodexEffective(session, { unattended: true, resources: unattRes.resources }, ({ allowsNative }) => {
          compareAndCollectDiffs(
            observedDiffs,
            'codex',
            'unattended',
            session,
            { unattended: true, disableCategories: ['ask', 'plan'] },
            allProbes,
            t => (t.bridge ? unattBridge.permits(t.bridgeName!) : allowsNative(t.id)),
          );
        });
        markCovered('codex', 'unattended', session);

        // locked（走生产 resolveWithHost）
        const lockPolicy: ToolPolicy = { disable: ['exec_command', 'apply_patch', 'Skill', 'mcp__cosyee__delegate'] };
        const lockRes = await resolveWithHost(workRoot, 'codex', session, { tools: lockPolicy });
        const lockBridge = new Bridge('codex', makeContext(workRoot), makeSpec(workRoot, session, { unattended: session === 'delegate', resources: lockRes.resources }), () => {});
        if (session === 'chat') {
          expect(lockBridge.permits('Skill')).toBe(true);
          expect(lockBridge.permits('delegate')).toBe(true);
        } else {
          expect(lockBridge.permits('tool_result_search')).toBe(true);
        }
        await withCodexEffective(session, { unattended: session === 'delegate', resources: lockRes.resources }, ({ allowsNative }) => {
          compareAndCollectDiffs(observedDiffs, 'codex', 'locked', session, basePolicyFor(session, lockPolicy), allProbes, t =>
            t.bridge ? lockBridge.permits(t.bridgeName!) : allowsNative(t.id),
          );
        });
        markCovered('codex', 'locked', session);

        // only（走生产 resolveWithHost）
        const onlyTarget = session === 'chat' ? 'vault_search' : 'tool_result_search';
        const onlyPolicy: ToolPolicy = { only: ['mcp__cosyee__' + onlyTarget] };
        const onlyRes = await resolveWithHost(workRoot, 'codex', session, { tools: onlyPolicy });
        const onlyBridge = new Bridge('codex', makeContext(workRoot), makeSpec(workRoot, session, { unattended: session === 'delegate', resources: onlyRes.resources }), () => {});
        expect(onlyBridge.permits(onlyTarget)).toBe(true);
        expect(onlyBridge.permits('vault_save')).toBe(false);
        await withCodexEffective(session, { unattended: session === 'delegate', resources: onlyRes.resources }, ({ allowsNative }) => {
          expect(allowsNative('exec_command')).toBe(false);
          expect(allowsNative('apply_patch')).toBe(true);
          compareAndCollectDiffs(observedDiffs, 'codex', 'only', session, basePolicyFor(session, onlyPolicy), allProbes, t =>
            t.bridge ? onlyBridge.permits(t.bridgeName!) : allowsNative(t.id),
          );
        });
        markCovered('codex', 'only', session);

        // disable（走生产 resolveWithHost）
        const disTarget = session === 'chat' ? 'mcp__cosyee__vault_save' : 'mcp__cosyee__tool_result_search';
        const disPolicy: ToolPolicy = { disable: ['spawn_agent', disTarget, 'mcp__ext__update'] };
        const disRes = await resolveWithHost(workRoot, 'codex', session, { tools: disPolicy });
        const disBridge = new Bridge('codex', makeContext(workRoot), makeSpec(workRoot, session, { unattended: session === 'delegate', resources: { ...disRes.resources, mcp: [SAMPLE_HTTP_MCP] } }), () => {});
        if (session === 'chat') {
          expect(disBridge.permits('vault_save')).toBe(false);
          expect(disBridge.permits('vault_search')).toBe(true);
        } else {
          expect(disBridge.permits('tool_result_search')).toBe(false);
        }
        expect(disBridge.permitsExternal('mcp__ext__update', 'ext')).toBe(false);
        expect(disBridge.permitsExternal('mcp__ext__search', 'ext')).toBe(true);
        assertCapabilityLimit(
          'codex:sse-mcp-unsupported',
          throwsUnsupported(() => codexValidate('codex', makeResources({
            mcp: [{ name: 's', transport: 'sse', url: 'http://127.0.0.1:1/sse' }],
          }))),
        );
        await withCodexEffective(session, { unattended: session === 'delegate', resources: disRes.resources }, ({ allowsNative }) => {
          // 合并进程池启动参数后，spawn_agent 实际已被全局关闭（不再比公共规则更宽）
          expect(allowsNative('spawn_agent')).toBe(false);
          compareAndCollectDiffs(observedDiffs, 'codex', 'disable', session, basePolicyFor(session, disPolicy), allProbes, t =>
            t.bridge ? disBridge.permits(t.bridgeName!) : allowsNative(t.id),
          );
        });
        markCovered('codex', 'disable', session);
      }

      // delegateAllow (仅委派会话): 经 delegateResourcePolicy + 生产解析器拿到 resources.tuning，喂给真实驱动检查启动参数
      const tuneRes = await resolveWithHost(workRoot, 'codex', 'delegate', {
        tuning: { allow: ['goals', 'multi_agent', 'hooks', 'multi_agent_v2'], deny: ['custom_feat', 'shell_tool', 'view_image'] },
      });
      expect(tuneRes.resources.tuning).toEqual({
        allow: ['goals', 'multi_agent', 'hooks', 'multi_agent_v2'],
        deny: ['custom_feat', 'shell_tool', 'view_image'],
      });
      await withCodexEffective('delegate', { unattended: true, resources: tuneRes.resources }, ({ spawnArgv, allowsNative }) => {
        expect(spawnArgv).not.toContain('features.goals=false');
        expect(spawnArgv).toContain('features.multi_agent=false');
        expect(spawnArgv).toContain('features.custom_feat=false');
        expect(spawnArgv).not.toContain('features.shell_tool=false');
        expect(spawnArgv).not.toContain('features.view_image=false');
        expect(allowsNative('exec_command')).toBe(true);
        expect(allowsNative('view_image')).toBe(true);
        assertCapabilityLimit(
          'codex:delegate-tuning-feature-level',
          spawnArgv.includes('features.multi_agent=false') &&
          !spawnArgv.includes('features.goals=false') &&
          spawnArgv.includes('features.custom_feat=false') &&
          !spawnArgv.includes('features.shell_tool=false') &&
          !spawnArgv.includes('features.view_image=false'),
        );
        compareAndCollectDiffs(observedDiffs, 'codex', 'delegateAllow', 'delegate', basePolicyFor('delegate'), CODEX_NATIVE_PROBES, t =>
          allowsNative(t.id),
        );
      });
      markCovered('codex', 'delegateAllow', 'delegate');
    });

    it('计划模式、只读与纯文本（真实 CodexSession 配置与活跃回合权限答复 + 普通会话对照）', async () => {
      const { driver, rpcCalls, spawnArgs, releaseTurns } = createFakeCodexDriver(workRoot);
      type CodexReqSession = { request(m: string, p: Record<string, unknown>): Promise<Record<string, unknown>> };
      try {
        for (const session of SESSIONS) {
          // 对照：同条件普通会话（活跃回合内命令审批应返回 accept，sandboxPolicy 为 dangerFullAccess）
          const ctrlEvents: DriverEvent[] = [];
          const ctrlSess = await driver.start(
            makeSpec(workRoot, session, { model: 'gpt-5.5', resources: makeResources() }),
            e => ctrlEvents.push(e),
          );
          try {
            await ctrlSess.prompt(codexPrompt(`ctrl-${session}`));
            await expect.poll(() => ctrlEvents.some(e => e.kind === 'turn.start')).toBe(true);
            const ctrlTurn = rpcCalls.filter(m => m.method === 'turn/start').at(-1);
            expect((ctrlTurn?.params?.sandboxPolicy as { type?: string })?.type).toBe('dangerFullAccess');
            const ctrlApproval = await (ctrlSess as unknown as CodexReqSession)
              .request('item/commandExecution/requestApproval', { command: 'echo hi' });
            expect(ctrlApproval).toEqual({ decision: 'accept' });
            releaseTurns();
            await expect.poll(() => ctrlEvents.some(e => e.kind === 'turn.end')).toBe(true);
          } finally {
            releaseTurns();
            await ctrlSess.close();
          }

          // plan：活跃回合内 sandboxPolicy=readOnly 且 !this.bridge.readOnly 拒绝命令审批；退出计划后恢复 accept
          const planEvents: DriverEvent[] = [];
          const planSess = await driver.start(
            makeSpec(workRoot, session, { model: 'gpt-5.5', resources: makeResources() }),
            e => planEvents.push(e),
          );
          try {
            await planSess.plan!(true);
            await planSess.prompt(codexPrompt(`plan-${session}`));
            await expect.poll(() => planEvents.some(e => e.kind === 'turn.start')).toBe(true);
            const planTurn = rpcCalls.filter(m => m.method === 'turn/start').at(-1);
            expect((planTurn?.params?.sandboxPolicy as { type?: string })?.type).toBe('readOnly');
            const planApproval = await (planSess as unknown as CodexReqSession)
              .request('item/commandExecution/requestApproval', { command: 'echo hi' });
            expect(planApproval).toEqual({ decision: 'decline' });
            releaseTurns();
            await expect.poll(() => planEvents.some(e => e.kind === 'turn.end')).toBe(true);

            // 退出计划后开启新活跃回合，sandboxPolicy 恢复 dangerFullAccess 且审批恢复 accept
            await planSess.plan!(false);
            await planSess.prompt(codexPrompt(`plan-off-${session}`));
            await expect.poll(() => planEvents.filter(e => e.kind === 'turn.start').length >= 2).toBe(true);
            const afterPlanTurn = rpcCalls.filter(m => m.method === 'turn/start').at(-1);
            expect((afterPlanTurn?.params?.sandboxPolicy as { type?: string })?.type).toBe('dangerFullAccess');
            const afterPlanApproval = await (planSess as unknown as CodexReqSession)
              .request('item/commandExecution/requestApproval', { command: 'echo hi' });
            expect(afterPlanApproval).toEqual({ decision: 'accept' });
            assertCapabilityLimit(
              'codex:plan-runtime-sandbox-and-approval',
              (planTurn?.params?.sandboxPolicy as { type?: string })?.type === 'readOnly' &&
              planApproval.decision === 'decline' &&
              (afterPlanTurn?.params?.sandboxPolicy as { type?: string })?.type === 'dangerFullAccess' &&
              afterPlanApproval.decision === 'accept',
            );
            releaseTurns();
            await expect.poll(() => planEvents.filter(e => e.kind === 'turn.end').length >= 2).toBe(true);
          } finally {
            releaseTurns();
            await planSess.close();
          }
          markCovered('codex', 'plan', session);

          // readOnly 活跃回合下经 mcpServer/elicitation 拒绝被过滤桥工具、放行允许桥工具（验证 elicitation 走 bridge.permits）
          const roRes = await resolveWithHost(workRoot, 'codex', session, { readOnly: true });
          const roEvents: DriverEvent[] = [];
          const roSess = await driver.start(
            makeSpec(workRoot, session, { model: 'gpt-5.5', unattended: session === 'delegate', resources: roRes.resources }),
            e => roEvents.push(e),
          );
          try {
            await roSess.prompt(codexPrompt(`ro-${session}`));
            await expect.poll(() => roEvents.some(e => e.kind === 'turn.start')).toBe(true);
            const allowedTool = session === 'chat' ? 'vault_search' : 'tool_result_search';
            const roUnknownElicit = await (roSess as unknown as CodexReqSession).request('mcpServer/elicitation/request', {
              serverName: 'cosyee',
              _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'nonexistent_edit_tool' },
            });
            const roReadElicit = await (roSess as unknown as CodexReqSession).request('mcpServer/elicitation/request', {
              serverName: 'cosyee',
              _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: allowedTool },
            });
            expect(roUnknownElicit.action).toBe('decline');
            expect(roReadElicit.action).toBe('accept');
            releaseTurns();
            await expect.poll(() => roEvents.some(e => e.kind === 'turn.end')).toBe(true);
          } finally {
            releaseTurns();
            await roSess.close();
          }

          // textOnly（ephemeral=true）：活跃回合内 !this.spec.ephemeral 守卫拒绝命令审批（与上方普通会话对照）
          const txtEvents: DriverEvent[] = [];
          const defRes = await resolveWithHost(workRoot, 'codex', session);
          const allProbes = [...CODEX_NATIVE_PROBES, ...probesFromCosyeeTools(defRes.resources.cosyeeTools)];
          const txtRes = await resolveWithHost(workRoot, 'codex', session, { ephemeral: true });
          const txtBridge = new Bridge('codex', makeContext(workRoot), makeSpec(workRoot, session, { ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }), () => {});
          let txtMergedConfig: Record<string, unknown> = {};
          const ts = await driver.start(
            makeSpec(workRoot, session, { model: 'gpt-5.5', ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }),
            e => txtEvents.push(e),
          );
          try {
            await ts.prompt(codexPrompt(`text-${session}`));
            await expect.poll(() => txtEvents.some(e => e.kind === 'turn.start')).toBe(true);
            const threadStart = rpcCalls.filter(m => m.method === 'thread/start').at(-1);
            expect(threadStart?.params?.ephemeral).toBe(true);
            expect(threadStart?.params?.sandbox).toBe('read-only');
            const cfg = (threadStart?.params?.config ?? {}) as Record<string, unknown>;
            txtMergedConfig = parseCodexConfig(spawnArgs.at(-1) ?? [], cfg);
            for (const [k, v] of Object.entries(textConfig)) {
              expect(cfg?.[k]).toBe(v);
            }
            const txtTurn = rpcCalls.filter(m => m.method === 'turn/start').at(-1);
            expect(txtTurn?.params?.approvalPolicy).toBe('never');
            expect(txtTurn?.params?.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });
            const approval = await (ts as unknown as CodexReqSession)
              .request('item/commandExecution/requestApproval', { command: 'echo hi' });
            expect(approval).toEqual({ decision: 'decline' });
            assertCapabilityLimit(
              'codex:textonly-runtime-sandbox-and-approval',
              threadStart?.params?.ephemeral === true &&
              txtTurn?.params?.approvalPolicy === 'never' &&
              approval.decision === 'decline',
            );
            releaseTurns();
            await expect.poll(() => txtEvents.some(e => e.kind === 'turn.end')).toBe(true);
          } finally {
            releaseTurns();
            await ts.close();
          }
          compareAndCollectDiffs(observedDiffs, 'codex', 'textOnly', session, basePolicyFor(session, { only: [] }), allProbes, t =>
            t.bridge ? txtBridge.permits(t.bridgeName!) : codexNativeAllowedFromConfig(txtMergedConfig, t.id),
          );
          markCovered('codex', 'textOnly', session);
        }
      } finally {
        releaseTurns();
        await driver.dispose();
      }
    });
  });

  describe('3. Agy', () => {
    it('默认 / 只读 / 无人值守 / 锁定 / 委派放行 / only / disable（白名单与宿主桥，走生产装配）', async () => {
      for (const session of SESSIONS) {
        // default
        const defRes = await resolveWithHost(workRoot, 'agy', session);
        const bridgeProbes = probesFromCosyeeTools(defRes.resources.cosyeeTools);
        const allProbes = [...AGY_NATIVE_PROBES, ...bridgeProbes];
        const defTools = agyAgentTools(makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: defRes.resources }));
        const defBridge = new Bridge('agy', makeContext(workRoot), makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: defRes.resources }), () => {});
        expect(defBridge.permits('AskUserQuestion')).toBe(false);
        compareAndCollectDiffs(observedDiffs, 'agy', 'default', session, basePolicyFor(session), allProbes, t =>
          t.bridge ? defBridge.permits(t.bridgeName!) : defTools.includes(t.id),
        );
        markCovered('agy', 'default', session);

        // readOnly
        const roEditAllowed = await assertEditBridgeReadOnly('agy', session);
        const roRes = await resolveWithHost(workRoot, 'agy', session, { readOnly: true });
        const roTools = agyAgentTools(makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: roRes.resources }));
        const roBridge = new Bridge('agy', makeContext(workRoot), makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: roRes.resources }), () => {});
        expect(roBridge.permits(session === 'chat' ? 'vault_search' : 'tool_result_search')).toBe(true);
        compareAndCollectDiffs(
          observedDiffs,
          'agy',
          'readOnly',
          session,
          basePolicyFor(session),
          [...allProbes, EDIT_BRIDGE_PROBE],
          t => (t.id === EDIT_BRIDGE_PROBE.id ? roEditAllowed : t.bridge ? roBridge.permits(t.bridgeName!) : roTools.includes(t.id)),
          { readOnly: true },
        );
        markCovered('agy', 'readOnly', session);

        // unattended
        const unattRes = await resolveWithHost(workRoot, 'agy', session, { unattended: true });
        const unattTools = agyAgentTools(makeSpec(workRoot, session, { engine: 'agy', unattended: true, resources: unattRes.resources }));
        const unattBridge = new Bridge('agy', makeContext(workRoot), makeSpec(workRoot, session, { engine: 'agy', unattended: true, resources: unattRes.resources }), () => {});
        expect(unattTools).not.toContain('ask_question');
        expect(unattBridge.permits('ExitPlanMode')).toBe(false);
        expect(unattBridge.permits('confirm_intent')).toBe(false);
        compareAndCollectDiffs(
          observedDiffs,
          'agy',
          'unattended',
          session,
          { unattended: true, disableCategories: ['ask', 'plan'] },
          allProbes,
          t => (t.bridge ? unattBridge.permits(t.bridgeName!) : unattTools.includes(t.id)),
        );
        markCovered('agy', 'unattended', session);

        // locked（走生产 resolveWithHost）
        const lockPolicy: ToolPolicy = { disable: ['read_file', 'run_command', 'Skill', 'mcp__cosyee__delegate'] };
        const lockRes = await resolveWithHost(workRoot, 'agy', session, { tools: lockPolicy });
        const lockTools = agyAgentTools(makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: lockRes.resources }));
        const lockBridge = new Bridge('agy', makeContext(workRoot), makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: lockRes.resources }), () => {});
        expect(lockTools).toContain('read_file');
        expect(lockTools).toContain('run_command');
        if (session === 'chat') {
          expect(lockBridge.permits('Skill')).toBe(true);
          expect(lockBridge.permits('delegate')).toBe(true);
        }
        compareAndCollectDiffs(observedDiffs, 'agy', 'locked', session, basePolicyFor(session, lockPolicy), allProbes, t =>
          t.bridge ? lockBridge.permits(t.bridgeName!) : lockTools.includes(t.id),
        );
        markCovered('agy', 'locked', session);

        // only（走生产 resolveWithHost）
        const onlyPolicy: ToolPolicy = { only: ['read_file'] };
        const onlyRes = await resolveWithHost(workRoot, 'agy', session, { tools: onlyPolicy });
        const onlyTools = agyAgentTools(makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: onlyRes.resources }));
        const onlyBridge = new Bridge('agy', makeContext(workRoot), makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: onlyRes.resources }), () => {});
        expect(onlyTools).toEqual(['read_file']);
        expect(await rejectsUnsupported(() =>
          agyMcpServers(makeContext(workRoot), { mcp: [SAMPLE_STDIO_MCP], tools: { only: ['mcp__stdioext__ping'] } }),
        )).toBe(true);
        compareAndCollectDiffs(observedDiffs, 'agy', 'only', session, basePolicyFor(session, onlyPolicy), allProbes, t =>
          t.bridge ? onlyBridge.permits(t.bridgeName!) : onlyTools.includes(t.id),
        );
        markCovered('agy', 'only', session);

        // disable（走生产 resolveWithHost）
        const disTarget = session === 'chat' ? 'mcp__cosyee__vault_save' : 'mcp__cosyee__tool_result_search';
        const disPolicy: ToolPolicy = { disable: [disTarget] };
        const disRes = await resolveWithHost(workRoot, 'agy', session, { tools: disPolicy });
        const disTools = agyAgentTools(makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: disRes.resources }));
        const disBridge = new Bridge('agy', makeContext(workRoot), makeSpec(workRoot, session, { engine: 'agy', unattended: session === 'delegate', resources: disRes.resources }), () => {});
        if (session === 'chat') {
          expect(disBridge.permits('vault_save')).toBe(false);
          expect(disBridge.permits('vault_search')).toBe(true);
        } else {
          expect(disBridge.permits('tool_result_search')).toBe(false);
        }
        assertCapabilityLimit(
          'agy:external-mcp-no-per-tool-filter',
          throwsUnsupported(() => codexValidate('agy', makeResources({
            mcp: [SAMPLE_HTTP_MCP],
            tools: { disable: ['mcp__ext__update'] },
          }))),
        );
        assertCapabilityLimit(
          'agy:legacy-native-disable-unsupported',
          throwsUnsupported(() => codexValidate('agy', makeResources({
            tools: { disable: ['view_file'] },
          }))),
        );
        compareAndCollectDiffs(observedDiffs, 'agy', 'disable', session, basePolicyFor(session, disPolicy), allProbes, t =>
          t.bridge ? disBridge.permits(t.bridgeName!) : disTools.includes(t.id),
        );
        markCovered('agy', 'disable', session);
      }

      // delegateAllow (仅委派会话): 经生产解析器拿到 resources.tuning，再由 agyAgentForSpec 生成真实清单
      const tuneRes = await resolveWithHost(workRoot, 'agy', 'delegate', {
        tuning: {
          allow: ['update_steps', 'ask_question', 'invoke_subagent', 'enter_plan_mode'],
          deny: ['run_command'],
        },
      });
      expect(tuneRes.resources.tuning).toEqual({
        allow: ['update_steps', 'ask_question', 'invoke_subagent', 'enter_plan_mode'],
        deny: ['run_command'],
      });
      const tunedAgent = agyAgentForSpec(
        makeSpec(workRoot, 'delegate', { engine: 'agy', unattended: true, resources: tuneRes.resources }),
      );
      expect(tunedAgent.tools).toContain('update_steps');
      expect(tunedAgent.tools).toContain('run_command');
      expect(tunedAgent.tools).not.toContain('ask_question');
      expect(tunedAgent.tools).not.toContain('invoke_subagent');
      expect(tunedAgent.tools).not.toContain('enter_plan_mode');
      compareAndCollectDiffs(observedDiffs, 'agy', 'delegateAllow', 'delegate', basePolicyFor('delegate'), AGY_NATIVE_PROBES, t =>
        tunedAgent.tools.includes(t.id),
      );
      markCovered('agy', 'delegateAllow', 'delegate');
    });

    it('计划模式与纯文本运行期权限（真实 AgySession.plan 与开轮对照）', async () => {
      const { driver, rpcCalls, releasePrompts } = createFakeAgyDriver(workRoot);
      const permOpts = [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ];
      try {
        for (const session of SESSIONS) {
          // plan: 走真实 AgySession.plan(true/false) + 开轮后测 session/request_permission
          const defRes = await resolveWithHost(workRoot, 'agy', session);
          const s = await driver.start(makeSpec(workRoot, session, { engine: 'agy', resources: defRes.resources }), () => {});
          const req = (name: string, rawInput: Record<string, unknown>) =>
            (s as unknown as { request(m: string, p: Record<string, unknown>): Promise<Record<string, unknown>> })
              .request('session/request_permission', { toolCall: { name, rawInput }, options: permOpts });
          try {
            await s.plan!(true);
            const setPlanCall = rpcCalls.filter(c => c.method === 'session/set_mode').at(-1);
            expect(setPlanCall?.params?.modeId).toBe('plan');

            // 开轮使 this.turn 生效，真实走到 AgySession.allow -> permit
            await s.prompt(codexPrompt(`agy-plan-${session}`));
            expect(await req('read_file', { path: 'a.ts' })).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
            expect(await req('write_file', { path: 'a.ts' })).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
            expect(await req('edit_file', { path: 'a.ts' })).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
            expect(await req('run_command', { command: 'git status' })).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
            expect(await req('run_command', { command: 'rm -rf /tmp/x' })).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
            expect(await req(session === 'chat' ? 'mcp_cosyee_vault_search' : 'mcp_cosyee_tool_result_search', {}))
              .toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
            if (session === 'chat') {
              // 生产 appResources.ts:91-92 给 vault_save 赋 category='other'（非 'edit'），
              // 故 Agy 计划模式下 bridge.permits('vault_save') 放行（写保护由宿主 appTools.ts:285 执行，不在 Agy 侧）。
              expect(await req('mcp_cosyee_vault_save', {})).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
            }
            expect(await req('call_mcp_tool', { ServerName: 'ext', ToolName: 'update' })).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });

            // 退出计划模式后 write_file 应重新放行
            await s.plan!(false);
            const setAutoCall = rpcCalls.filter(c => c.method === 'session/set_mode').at(-1);
            expect(setAutoCall?.params?.modeId).toBe('auto');
            expect(await req('write_file', { path: 'a.ts' })).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
            assertCapabilityLimit('agy:plan-runtime-mode-and-permission', setPlanCall?.params?.modeId === 'plan');
            releasePrompts();
          } finally {
            await s.close();
          }
          markCovered('agy', 'plan', session);

          // textOnly: 开轮后测 ephemeral=true 拒绝，并用同条件普通会话（ephemeral=false）开轮放行作对照
          const allProbes = [...AGY_NATIVE_PROBES, ...probesFromCosyeeTools(defRes.resources.cosyeeTools)];
          const txtRes = await resolveWithHost(workRoot, 'agy', session, { ephemeral: true });
          const txtTools = agyAgentTools(makeSpec(workRoot, session, { engine: 'agy', ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }));
          const txtBridge = new Bridge('agy', makeContext(workRoot), makeSpec(workRoot, session, { engine: 'agy', ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }), () => {});
          const txtSess = await driver.start(makeSpec(workRoot, session, { engine: 'agy', ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }), () => {});
          const ctrlSess = await driver.start(makeSpec(workRoot, session, { engine: 'agy', ephemeral: false, unattended: session === 'delegate', resources: defRes.resources }), () => {});
          try {
            await txtSess.prompt(codexPrompt(`agy-txt-${session}`));
            await ctrlSess.prompt(codexPrompt(`agy-ctrl-${session}`));
            const txtReply = await (txtSess as unknown as { request(m: string, p: Record<string, unknown>): Promise<Record<string, unknown>> })
              .request('session/request_permission', { toolCall: { name: 'read_file', rawInput: { path: 'a.ts' } }, options: permOpts });
            const ctrlReply = await (ctrlSess as unknown as { request(m: string, p: Record<string, unknown>): Promise<Record<string, unknown>> })
              .request('session/request_permission', { toolCall: { name: 'read_file', rawInput: { path: 'a.ts' } }, options: permOpts });
            expect(txtReply).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
            expect(ctrlReply).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
            assertCapabilityLimit(
              'agy:textonly-runtime-permission-reject',
              (txtReply.outcome as { optionId?: string })?.optionId === 'reject' &&
              (ctrlReply.outcome as { optionId?: string })?.optionId === 'allow',
            );
            releasePrompts();
          } finally {
            await txtSess.close();
            await ctrlSess.close();
          }
          compareAndCollectDiffs(observedDiffs, 'agy', 'textOnly', session, basePolicyFor(session, { only: [] }), allProbes, t =>
            t.bridge ? txtBridge.permits(t.bridgeName!) : txtTools.includes(t.id),
          );
          markCovered('agy', 'textOnly', session);
        }
      } finally {
        releasePrompts();
        await driver.dispose();
      }
    });
  });

  describe('4. Pi', () => {
    function piEffectiveNative(
      proc: { args: readonly string[]; arg(k: string): string | undefined; env: Record<string, string | undefined> },
      id: string,
    ): boolean {
      const excluded = (proc.arg('--exclude-tools') ?? '').split(',').filter(Boolean);
      if (excluded.includes(id)) return false;
      // pi/driver.ts:156-159：tool_search 作为扩展通过 -e <dir>/extensions/tool-search/index.js 加载，直接从真实启动参数推导
      if (id === 'tool_search') return proc.args.includes(piToolSearchExtPath);
      const active = JSON.parse(String(proc.env.COSYEE_PI_BOOT_ACTIVE_NATIVE ?? '[]')) as string[];
      return active.includes(id);
    }

    it('默认 / 计划模式 / 只读 / 无人值守 / 纯文本 / 锁定 / only / disable（走生产装配，含启动参数、gate 与 ToolBridge.invoke）', async () => {
      const cli = new FakeCli('pi');
      const driver = createPiDriver(cli.ctx, { command: process.execPath, args: [piFakeBinPath] });
      try {
        for (const session of SESSIONS) {
          const dir = await mkdtemp(path.join(workRoot, `pi-${session}-`));
          const sampleBridgeTool = session === 'chat' ? 'vault_search' : 'tool_result_search';
          const disBridgeTool = session === 'chat' ? 'vault_save' : 'tool_result_search';

          // default + plan
          const defRes = await resolveWithHost(workRoot, 'pi', session);
          const bridgeProbes = probesFromCosyeeTools(defRes.resources.cosyeeTools);
          const allProbes = [...PI_NATIVE_PROBES, ...bridgeProbes];
          const defSess = await driver.start(
            makeSpec(workRoot, session, {
              sessionId: `pi-def-${session}`,
              cwd: cli.root,
              account: { accountId: 'a', home: cli.home, env: {} },
              unattended: session === 'delegate',
              resources: { ...defRes.resources, mcp: [SAMPLE_STDIO_MCP] },
            }),
            () => {},
          );
          try {
            const proc = cli.children.filter(c => 'COSYEE_PI_BOOT_ACTIVE_NATIVE' in c.env).at(-1)!;
            expect(proc.arg('--exclude-tools')).toBeUndefined();
            const defBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: defRes.resources }), () => {}, dir, 'pi');
            await withBridgePipe(defBridge, async pipe => {
              const listed = new Set(await pipe.listNames());
              expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
              compareAndCollectDiffs(observedDiffs, 'pi', 'default', session, basePolicyFor(session), allProbes, t =>
                t.bridge ? listed.has(t.bridgeName!) : piEffectiveNative(proc, t.id),
              );
            });
            markCovered('pi', 'default', session);

            // plan: chat 走真实 plan(true) -> gate + ToolBridge.invoke；delegate 在生产上无 EnterPlanMode，plan(true) 抛 UNSUPPORTED
            if (session === 'chat') {
              await defSess.plan!(true);
              const gateRead = await proc.callCosyee('gate', { toolName: 'read', input: { path: 'a.ts' } });
              const gateWrite = await proc.callCosyee('gate', { toolName: 'write', input: { path: 'a.ts' } });
              const gateGitStatus = await proc.callCosyee('gate', { toolName: 'bash', input: { command: 'git status' } });
              const gateRm = await proc.callCosyee('gate', { toolName: 'bash', input: { command: 'rm -rf tmp' } });
              const gateMcpMut = await proc.callCosyee('gate', { toolName: 'mcp__stdioext__update', input: {}, readOnly: false });
              const gateMcpRo = await proc.callCosyee('gate', { toolName: 'mcp__stdioext__search', input: {}, readOnly: true });
              expect(gateRead).toBeUndefined();
              expect(gateWrite).toBeTruthy();
              expect(gateGitStatus).toBeUndefined();
              expect(gateRm).toBeTruthy();
              expect(gateMcpMut).toBe(PLAN_MCP_DENIED);
              expect(gateMcpRo).toBeUndefined();
              const planBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { resources: makeResources() }), () => {}, dir, 'pi');
              let blockedEditAllowed = true;
              let blockedEditText = '';
              let unblockedEditAllowed = false;
              await withBridgePipe(planBridge, async pipe => {
                planBridge.plan(true);
                const blockedEdit = await pipe.call('vault_save');
                blockedEditAllowed = blockedEdit.allowed;
                blockedEditText = blockedEdit.text;
                expect(blockedEdit.allowed).toBe(false);
                expect(blockedEdit.text).toContain('计划模式禁止执行');
                planBridge.plan(false);
                const unblockedEdit = await pipe.call('vault_save');
                unblockedEditAllowed = unblockedEdit.allowed;
                expect(unblockedEdit.allowed).toBe(true);
              });
              assertCapabilityLimit(
                'pi:plan-runtime-gate-and-bridge-invoke',
                Boolean(gateWrite) &&
                Boolean(gateRm) &&
                String(gateMcpMut) === PLAN_MCP_DENIED &&
                !blockedEditAllowed &&
                blockedEditText.includes('计划模式禁止执行') &&
                unblockedEditAllowed,
              );
            } else {
              expect(await rejectsUnsupported(() => defSess.plan!(true))).toBe(true);
            }
            markCovered('pi', 'plan', session);
          } finally {
            await defSess.close();
          }

          // readOnly（走生产 resolveWithHost）
          const roEditAllowed = await assertEditBridgeReadOnly('pi', session);
          const roRes = await resolveWithHost(workRoot, 'pi', session, { readOnly: true });
          const roSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `pi-ro-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, unattended: session === 'delegate', resources: roRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.filter(c => 'COSYEE_PI_BOOT_ACTIVE_NATIVE' in c.env).at(-1)!;
            expect(proc.arg('--exclude-tools')).toBeUndefined();
            const roBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: roRes.resources }), () => {}, dir, 'pi');
            await withBridgePipe(roBridge, async pipe => {
              const listed = new Set(await pipe.listNames());
              expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
              compareAndCollectDiffs(
                observedDiffs,
                'pi',
                'readOnly',
                session,
                basePolicyFor(session),
                [...allProbes, EDIT_BRIDGE_PROBE],
                t => (t.id === EDIT_BRIDGE_PROBE.id ? roEditAllowed : t.bridge ? listed.has(t.bridgeName!) : piEffectiveNative(proc, t.id)),
                { readOnly: true },
              );
            });
            markCovered('pi', 'readOnly', session);
          } finally {
            await roSess.close();
          }

          // unattended（走生产 resolveWithHost）
          const unattRes = await resolveWithHost(workRoot, 'pi', session, { unattended: true });
          const unattSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `pi-unatt-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, unattended: true, resources: unattRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.filter(c => 'COSYEE_PI_BOOT_ACTIVE_NATIVE' in c.env).at(-1)!;
            expect(proc.arg('--exclude-tools')).toBeUndefined();
            const unattBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: true, resources: unattRes.resources }), () => {}, dir, 'pi');
            await withBridgePipe(unattBridge, async pipe => {
              const listed = new Set(await pipe.listNames());
              expect((await pipe.call('AskUserQuestion')).allowed).toBe(false);
              expect((await pipe.call('ExitPlanMode')).allowed).toBe(false);
              expect((await pipe.call('EnterPlanMode')).allowed).toBe(false);
              expect((await pipe.call('confirm_intent')).allowed).toBe(false);
              expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
              compareAndCollectDiffs(
                observedDiffs,
                'pi',
                'unattended',
                session,
                { unattended: true, disableCategories: ['ask', 'plan'] },
                allProbes,
                t => (t.bridge ? listed.has(t.bridgeName!) : piEffectiveNative(proc, t.id)),
              );
            });
            markCovered('pi', 'unattended', session);
          } finally {
            await unattSess.close();
          }

          // textOnly（走生产 resolveWithHost）
          const txtRes = await resolveWithHost(workRoot, 'pi', session, { ephemeral: true });
          const txtSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `pi-txt-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.filter(c => 'COSYEE_PI_BOOT_ACTIVE_NATIVE' in c.env).at(-1)!;
            expect(await proc.callCosyee('gate', { toolName: 'read', input: {} })).toBeTruthy();
            const txtBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }), () => {}, dir, 'pi');
            await withBridgePipe(txtBridge, async pipe => {
              const listed = new Set(await pipe.listNames());
              expect((await pipe.call(sampleBridgeTool)).allowed).toBe(false);
              compareAndCollectDiffs(observedDiffs, 'pi', 'textOnly', session, basePolicyFor(session, { only: [] }), allProbes, t =>
                t.bridge ? listed.has(t.bridgeName!) : piEffectiveNative(proc, t.id),
              );
            });
            const directEphBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { ephemeral: true, resources: makeResources() }), () => {}, dir, 'pi');
            assertCapabilityLimit('pi:ephemeral-relies-on-resolver-only', directEphBridge.permitted('vault_search') === true);
            await directEphBridge.close();
            markCovered('pi', 'textOnly', session);
          } finally {
            await txtSess.close();
          }

          // locked（走生产 resolveWithHost）
          const lockPolicy: ToolPolicy = { disable: ['read', 'bash', 'ls', 'Skill', 'mcp__cosyee__delegate'] };
          const lockRes = await resolveWithHost(workRoot, 'pi', session, { tools: lockPolicy });
          const lockSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `pi-lock-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, unattended: session === 'delegate', resources: lockRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.filter(c => 'COSYEE_PI_BOOT_ACTIVE_NATIVE' in c.env).at(-1)!;
            expect(proc.arg('--exclude-tools')).toBe('ls');
            expect(await proc.callCosyee('gate', { toolName: 'read', input: {} })).toBeUndefined();
            expect(await proc.callCosyee('gate', { toolName: 'ls', input: {} })).toBeTruthy();
            const lockBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: lockRes.resources }), () => {}, dir, 'pi');
            await withBridgePipe(lockBridge, async pipe => {
              const listed = new Set(await pipe.listNames());
              if (session === 'chat') {
                expect((await pipe.call('Skill')).allowed).toBe(true);
                expect((await pipe.call('delegate')).allowed).toBe(true);
              } else {
                expect((await pipe.call('tool_result_search')).allowed).toBe(true);
              }
              compareAndCollectDiffs(observedDiffs, 'pi', 'locked', session, basePolicyFor(session, lockPolicy), allProbes, t =>
                t.bridge ? listed.has(t.bridgeName!) : piEffectiveNative(proc, t.id),
              );
            });
            markCovered('pi', 'locked', session);
          } finally {
            await lockSess.close();
          }

          // only（走生产 resolveWithHost）
          const onlyPolicy: ToolPolicy = { only: ['read', 'grep', 'mcp__cosyee__' + sampleBridgeTool] };
          const onlyRes = await resolveWithHost(workRoot, 'pi', session, { tools: onlyPolicy });
          const onlySess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `pi-only-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, unattended: session === 'delegate', resources: onlyRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.filter(c => 'COSYEE_PI_BOOT_ACTIVE_NATIVE' in c.env).at(-1)!;
            expect(JSON.parse(String(proc.env.COSYEE_PI_BOOT_ACTIVE_NATIVE ?? '[]'))).toEqual(['read', 'grep']);
            const onlyBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: onlyRes.resources }), () => {}, dir, 'pi');
            await withBridgePipe(onlyBridge, async pipe => {
              const listed = new Set(await pipe.listNames());
              expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
              expect((await pipe.call('vault_save')).allowed).toBe(false);
              compareAndCollectDiffs(observedDiffs, 'pi', 'only', session, basePolicyFor(session, onlyPolicy), allProbes, t =>
                t.bridge ? listed.has(t.bridgeName!) : piEffectiveNative(proc, t.id),
              );
            });
            markCovered('pi', 'only', session);
          } finally {
            await onlySess.close();
          }

          // disable（走生产 resolveWithHost）
          const disPolicy: ToolPolicy = { disable: ['ls', 'mcp__cosyee__' + disBridgeTool] };
          const disRes = await resolveWithHost(workRoot, 'pi', session, { tools: disPolicy });
          const disSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `pi-dis-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, unattended: session === 'delegate', resources: disRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.filter(c => 'COSYEE_PI_BOOT_ACTIVE_NATIVE' in c.env).at(-1)!;
            const excluded = (proc.arg('--exclude-tools') ?? '').split(',').filter(Boolean);
            expect(excluded).toContain('ls');
            expect(await proc.callCosyee('gate', { toolName: 'ls', input: {} })).toBeTruthy();
            const disBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: disRes.resources }), () => {}, dir, 'pi');
            await withBridgePipe(disBridge, async pipe => {
              const listed = new Set(await pipe.listNames());
              expect((await pipe.call(disBridgeTool)).allowed).toBe(false);
              if (session === 'chat') expect((await pipe.call('vault_search')).allowed).toBe(true);
              compareAndCollectDiffs(observedDiffs, 'pi', 'disable', session, basePolicyFor(session, disPolicy), allProbes, t =>
                t.bridge ? listed.has(t.bridgeName!) : piEffectiveNative(proc, t.id),
              );
            });
            assertCapabilityLimit(
              'pi:remote-mcp-filter-unsupported',
              throwsUnsupported(() => acpExternal(makeResources({
                mcp: [SAMPLE_HTTP_MCP],
                tools: { disable: ['mcp__ext__update'] },
              }))),
            );
            markCovered('pi', 'disable', session);
          } finally {
            await disSess.close();
          }
        }
      } finally {
        await driver.dispose();
        cli.cleanup();
      }
    });
  });

  describe('5. CodeBuddy', () => {
    async function readCodeBuddyEffectiveNative(
      dir: string,
      policy: ToolPolicy,
      tuning?: Parameters<typeof codeBuddyArgs>[4],
    ) {
      const args = await codeBuddyArgs(dir, policy, '', undefined, tuning);
      const toolsIdx = args.indexOf('--tools');
      const allDisabled = toolsIdx >= 0 && args[toolsIdx + 1] === '';
      const settings = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as { permissions: { deny: string[] } };
      const denySet = new Set(settings.permissions.deny);
      return { args, denySet, allowsNative: (id: string) => !allDisabled && !denySet.has(id) };
    }

    it('默认 / 计划模式 / 只读 / 无人值守 / 纯文本 / 锁定 / 委派放行 / only / disable（走生产装配）', async () => {
      const cli = new FakeCli('codebuddy');
      const driver = createAcpDriver('codebuddy', cli.ctx, { command: process.execPath, args: ['fake-codebuddy'] });
      try {
        for (const session of SESSIONS) {
          const dir = await mkdtemp(path.join(workRoot, `cb-${session}-`));
          const sampleBridgeTool = session === 'chat' ? 'vault_search' : 'tool_result_search';
          const disBridgeTool = session === 'chat' ? 'vault_save' : 'tool_result_search';

          // default
          const defRes = await resolveWithHost(workRoot, 'codebuddy', session);
          const allProbes = [...CODEBUDDY_DENIED_PROBES, ...probesFromCosyeeTools(defRes.resources.cosyeeTools)];
          const defEff = await readCodeBuddyEffectiveNative(dir, defRes.resources.tools);
          expect(defEff.args).toContain('--acp');
          expect(defEff.args).toContain('--strict-mcp-config');
          const defBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: defRes.resources }), () => {}, dir, 'codebuddy');
          await withBridgePipe(defBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(observedDiffs, 'codebuddy', 'default', session, basePolicyFor(session), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : defEff.allowsNative(t.id),
            );
          });
          markCovered('codebuddy', 'default', session);

          // plan: 经 ToolBridge.invoke 真实调用 edit/shell 桥工具（acp/resources.ts:236 需 edit/shell 类别，用 makeResources 验证）
          const planBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { resources: makeResources() }), () => {}, dir, 'codebuddy');
          await withBridgePipe(planBridge, async pipe => {
            planBridge.plan(true);
            const editRes = await pipe.call('vault_save');
            const shellRes = await pipe.call('run_host_shell');
            const readRes = await pipe.call('vault_search');
            expect(editRes.allowed).toBe(false);
            expect(editRes.text).toContain('计划模式禁止执行');
            expect(shellRes.allowed).toBe(false);
            expect(shellRes.text).toContain('计划模式禁止执行');
            expect(readRes.allowed).toBe(true);
            planBridge.plan(false);
            expect((await pipe.call('vault_save')).allowed).toBe(true);
            expect((await pipe.call('run_host_shell')).allowed).toBe(true);
            assertCapabilityLimit('codebuddy:plan-bridge-invoke-only', !editRes.allowed && !shellRes.allowed);
          });
          markCovered('codebuddy', 'plan', session);

          // readOnly
          const roEditAllowed = await assertEditBridgeReadOnly('codebuddy', session);
          const roRes = await resolveWithHost(workRoot, 'codebuddy', session, { readOnly: true });
          const roEff = await readCodeBuddyEffectiveNative(dir, roRes.resources.tools);
          const roBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: roRes.resources }), () => {}, dir, 'codebuddy');
          await withBridgePipe(roBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(
              observedDiffs,
              'codebuddy',
              'readOnly',
              session,
              basePolicyFor(session),
              [...allProbes, EDIT_BRIDGE_PROBE],
              t => (t.id === EDIT_BRIDGE_PROBE.id ? roEditAllowed : t.bridge ? listed.has(t.bridgeName!) : roEff.allowsNative(t.id)),
              { readOnly: true },
            );
          });
          markCovered('codebuddy', 'readOnly', session);

          // unattended
          const unattRes = await resolveWithHost(workRoot, 'codebuddy', session, { unattended: true });
          const unattEff = await readCodeBuddyEffectiveNative(dir, unattRes.resources.tools);
          const unattBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: true, resources: unattRes.resources }), () => {}, dir, 'codebuddy');
          await withBridgePipe(unattBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call('AskUserQuestion')).allowed).toBe(false);
            expect((await pipe.call('ExitPlanMode')).allowed).toBe(false);
            expect((await pipe.call('confirm_intent')).allowed).toBe(false);
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(
              observedDiffs,
              'codebuddy',
              'unattended',
              session,
              { unattended: true, disableCategories: ['ask', 'plan'] },
              allProbes,
              t => (t.bridge ? listed.has(t.bridgeName!) : unattEff.allowsNative(t.id)),
            );
          });
          markCovered('codebuddy', 'unattended', session);

          // textOnly
          const txtRes = await resolveWithHost(workRoot, 'codebuddy', session, { ephemeral: true });
          const txtEff = await readCodeBuddyEffectiveNative(dir, txtRes.resources.tools);
          expect(txtEff.args).toContain('--tools');
          expect(txtEff.args[txtEff.args.indexOf('--tools') + 1]).toBe('');
          const txtBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }), () => {}, dir, 'codebuddy');
          await withBridgePipe(txtBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(false);
            compareAndCollectDiffs(observedDiffs, 'codebuddy', 'textOnly', session, basePolicyFor(session, { only: [] }), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : txtEff.allowsNative(t.id),
            );
          });
          const txtSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `cb-txt-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.at(-1)!;
            const permReqId = `perm-txt-${session}`;
            proc.send({
              jsonrpc: '2.0',
              id: permReqId,
              method: 'session/request_permission',
              params: { options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] },
            });
            await expect.poll(() => proc.input.find(m => m.id === permReqId)).toBeDefined();
            const reply = proc.input.find(m => m.id === permReqId);
            expect(reply?.result?.outcome).toEqual({ outcome: 'selected', optionId: 'reject' });
            assertCapabilityLimit('codebuddy:permission-rejects-ephemeral-oneshot', reply?.result?.outcome?.optionId === 'reject');
          } finally {
            await txtSess.close();
          }
          markCovered('codebuddy', 'textOnly', session);

          // locked（走生产 resolveWithHost）
          const lockPolicy: ToolPolicy = { disable: ['Skill', 'mcp__cosyee__delegate', 'mcp__cosyee__request_compaction'] };
          const lockRes = await resolveWithHost(workRoot, 'codebuddy', session, { tools: lockPolicy });
          const lockEff = await readCodeBuddyEffectiveNative(dir, lockRes.resources.tools);
          const lockBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: lockRes.resources }), () => {}, dir, 'codebuddy');
          await withBridgePipe(lockBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            if (session === 'chat') {
              expect((await pipe.call('Skill')).allowed).toBe(true);
              expect((await pipe.call('delegate')).allowed).toBe(true);
              expect((await pipe.call('request_compaction')).allowed).toBe(true);
            } else {
              expect((await pipe.call('tool_result_search')).allowed).toBe(true);
            }
            compareAndCollectDiffs(observedDiffs, 'codebuddy', 'locked', session, basePolicyFor(session, lockPolicy), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : lockEff.allowsNative(t.id),
            );
          });
          markCovered('codebuddy', 'locked', session);

          // only（走生产 resolveWithHost）
          const onlyPolicy: ToolPolicy = { only: ['mcp__cosyee__' + sampleBridgeTool] };
          const onlyRes = await resolveWithHost(workRoot, 'codebuddy', session, { tools: onlyPolicy });
          const onlyEff = await readCodeBuddyEffectiveNative(dir, onlyRes.resources.tools);
          const onlyBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: onlyRes.resources }), () => {}, dir, 'codebuddy');
          await withBridgePipe(onlyBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            expect((await pipe.call('vault_save')).allowed).toBe(false);
            compareAndCollectDiffs(observedDiffs, 'codebuddy', 'only', session, basePolicyFor(session, onlyPolicy), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : onlyEff.allowsNative(t.id),
            );
          });
          assertCapabilityLimit(
            'codebuddy:unsupported-native-only-or-category',
            (await rejectsUnsupported(() => codeBuddyArgs(dir, { only: ['Read'] }, ''))) &&
            (await rejectsUnsupported(() => codeBuddyArgs(dir, { disableCategories: ['edit'] }, ''))),
          );
          markCovered('codebuddy', 'only', session);

          // disable（走真实 AcpDriver 启动，从假进程记录的启动参数与写出的 settings.json 读取生效配置）
          const disPolicy: ToolPolicy = { disable: ['WebFetch', 'mcp__cosyee__' + disBridgeTool] };
          const disRes = await resolveWithHost(workRoot, 'codebuddy', session, { tools: disPolicy });
          const disSess = await driver.start(
            makeSpec(workRoot, session, {
              sessionId: `cb-dis-${session}`,
              cwd: cli.root,
              account: { accountId: 'a', home: cli.home, env: {} },
              unattended: session === 'delegate',
              resources: disRes.resources,
            }),
            () => {},
          );
          let disDenySet = new Set<string>();
          let disAllDisabled = false;
          try {
            const proc = cli.children.at(-1)!;
            const settingsPath = proc.arg('--settings');
            expect(settingsPath).toBeTruthy();
            const toolsIdx = proc.args.indexOf('--tools');
            disAllDisabled = toolsIdx >= 0 && proc.args[toolsIdx + 1] === '';
            const settings = JSON.parse(await readFile(settingsPath!, 'utf8')) as { permissions: { deny: string[] } };
            disDenySet = new Set(settings.permissions.deny);
          } finally {
            await disSess.close();
          }
          expect(disDenySet.has('WebFetch')).toBe(true);
          expect(disDenySet.has('mcp__cosyee__' + disBridgeTool)).toBe(false);
          const disBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: disRes.resources }), () => {}, dir, 'codebuddy');
          await withBridgePipe(disBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(disBridgeTool)).allowed).toBe(false);
            if (session === 'chat') expect((await pipe.call('vault_search')).allowed).toBe(true);
            compareAndCollectDiffs(observedDiffs, 'codebuddy', 'disable', session, basePolicyFor(session, disPolicy), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : (!disAllDisabled && !disDenySet.has(t.id)),
            );
          });
          assertCapabilityLimit(
            'codebuddy:remote-mcp-filter-unsupported',
            throwsUnsupported(() => acpExternal(makeResources({
              mcp: [SAMPLE_HTTP_MCP],
              tools: { disable: ['mcp__ext__update'] },
            }))),
          );
          markCovered('codebuddy', 'disable', session);
        }

        // delegateAllow (仅委派会话): 经 delegateResourcePolicy + 生产解析器 + 真实 AcpDriver 启动，读真实 settings.json
        const tuneRes = await resolveWithHost(workRoot, 'codebuddy', 'delegate', {
          tuning: {
            allow: ['TaskCreate', 'Agent', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Skill'],
            deny: ['WebFetch'],
          },
        });
        expect(tuneRes.resources.tuning).toBeDefined();
        const tuneSess = await driver.start(
          makeSpec(workRoot, 'delegate', {
            sessionId: 'cb-tune-delegate',
            cwd: cli.root,
            account: { accountId: 'a', home: cli.home, env: {} },
            unattended: true,
            resources: tuneRes.resources,
          }),
          () => {},
        );
        let tuneDenySet = new Set<string>();
        let tuneAllDisabled = false;
        try {
          const proc = cli.children.at(-1)!;
          const settingsPath = proc.arg('--settings');
          expect(settingsPath).toBeTruthy();
          const toolsIdx = proc.args.indexOf('--tools');
          tuneAllDisabled = toolsIdx >= 0 && proc.args[toolsIdx + 1] === '';
          const settings = JSON.parse(await readFile(settingsPath!, 'utf8')) as { permissions: { deny: string[] } };
          tuneDenySet = new Set(settings.permissions.deny);
        } finally {
          await tuneSess.close();
        }
        const tuneAllowsNative = (id: string) => !tuneAllDisabled && !tuneDenySet.has(id);
        expect(tuneAllowsNative('TaskCreate')).toBe(true);
        expect(tuneAllowsNative('WebFetch')).toBe(false);
        expect(tuneAllowsNative('Agent')).toBe(false);
        expect(tuneAllowsNative('AskUserQuestion')).toBe(false);
        expect(tuneAllowsNative('EnterPlanMode')).toBe(false);
        expect(tuneAllowsNative('Skill')).toBe(false);
        compareAndCollectDiffs(observedDiffs, 'codebuddy', 'delegateAllow', 'delegate', basePolicyFor('delegate'), CODEBUDDY_DENIED_PROBES, t =>
          tuneAllowsNative(t.id),
        );
        markCovered('codebuddy', 'delegateAllow', 'delegate');
      } finally {
        await driver.dispose();
        cli.cleanup();
      }
    });
  });

  describe('6. DSH', () => {
    const sortedBasePlugins = [...FROZEN_DSH_DISABLED_ALL].sort();
    const sortedTextOnlyPlugins = [...new Set([...FROZEN_DSH_DISABLED_ALL, ...FROZEN_DSH_GROUP_PLUGINS])].sort();

    async function readDshEffectivePlugins(
      dir: string,
      policy: ToolPolicy,
      tuning?: Parameters<typeof dshPatchArgs>[6],
    ) {
      const args = await dshPatchArgs(path.join(workRoot, 'home'), dir, policy, '', undefined, undefined, tuning);
      const patch = JSON.parse(await readFile(path.join(dir, 'cosyee.patch.yml'), 'utf8')) as { id?: string; disabled?: boolean }[];
      const disabledList = patch
        .filter(e => e.disabled === true && typeof e.id === 'string')
        .map(e => e.id!)
        .sort();
      return { args, disabledList, disabledSet: new Set(disabledList) };
    }

    it('默认 / 计划模式 / 只读 / 无人值守 / 纯文本 / 锁定 / 委派放行 / only / disable（走生产装配）', async () => {
      const cli = new FakeCli('dsh');
      const driver = createAcpDriver('dsh', cli.ctx, { command: process.execPath, args: ['fake-dsh'] });
      try {
        for (const session of SESSIONS) {
          const dir = await mkdtemp(path.join(workRoot, `dsh-${session}-`));
          const sampleBridgeTool = session === 'chat' ? 'vault_search' : 'tool_result_search';
          const disBridgeTool = session === 'chat' ? 'vault_save' : 'tool_result_search';

          // default
          const defRes = await resolveWithHost(workRoot, 'dsh', session);
          const bridgeProbes = probesFromCosyeeTools(defRes.resources.cosyeeTools);
          const defEff = await readDshEffectivePlugins(dir, defRes.resources.tools);
          expect(defEff.args).toEqual(['--profile', 'acp', '--patch', path.join(dir, 'cosyee.patch.yml')]);
          expect(defEff.disabledList).toEqual(sortedBasePlugins);
          const defBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: defRes.resources }), () => {}, dir, 'dsh');
          await withBridgePipe(defBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(observedDiffs, 'dsh', 'default', session, basePolicyFor(session), bridgeProbes, t =>
              listed.has(t.bridgeName!),
            );
          });
          markCovered('dsh', 'default', session);

          // plan: 经 ToolBridge.invoke 真实调用 edit/shell 桥工具（acp/resources.ts:236 需 edit/shell 类别，用 makeResources 验证）
          const planBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { resources: makeResources() }), () => {}, dir, 'dsh');
          await withBridgePipe(planBridge, async pipe => {
            planBridge.plan(true);
            const editRes = await pipe.call('vault_save');
            const shellRes = await pipe.call('run_host_shell');
            expect(editRes.allowed).toBe(false);
            expect(editRes.text).toContain('计划模式禁止执行');
            expect(shellRes.allowed).toBe(false);
            expect(shellRes.text).toContain('计划模式禁止执行');
            expect((await pipe.call('vault_search')).allowed).toBe(true);
            planBridge.plan(false);
            expect((await pipe.call('vault_save')).allowed).toBe(true);
            expect((await pipe.call('run_host_shell')).allowed).toBe(true);
            assertCapabilityLimit('dsh:plan-bridge-invoke-only', !editRes.allowed && !shellRes.allowed);
          });
          markCovered('dsh', 'plan', session);

          // readOnly
          const roEditAllowed = await assertEditBridgeReadOnly('dsh', session);
          const roRes = await resolveWithHost(workRoot, 'dsh', session, { readOnly: true });
          const roEff = await readDshEffectivePlugins(dir, roRes.resources.tools);
          expect(roEff.disabledList).toEqual(sortedBasePlugins);
          const roBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: roRes.resources }), () => {}, dir, 'dsh');
          await withBridgePipe(roBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(
              observedDiffs,
              'dsh',
              'readOnly',
              session,
              basePolicyFor(session),
              [...bridgeProbes, EDIT_BRIDGE_PROBE],
              t => (t.id === EDIT_BRIDGE_PROBE.id ? roEditAllowed : listed.has(t.bridgeName!)),
              { readOnly: true },
            );
          });
          markCovered('dsh', 'readOnly', session);

          // unattended
          const unattRes = await resolveWithHost(workRoot, 'dsh', session, { unattended: true });
          const unattEff = await readDshEffectivePlugins(dir, unattRes.resources.tools);
          expect(unattEff.disabledList).toEqual(sortedBasePlugins);
          const unattBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: true, resources: unattRes.resources }), () => {}, dir, 'dsh');
          await withBridgePipe(unattBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call('AskUserQuestion')).allowed).toBe(false);
            expect((await pipe.call('ExitPlanMode')).allowed).toBe(false);
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(
              observedDiffs,
              'dsh',
              'unattended',
              session,
              { unattended: true, disableCategories: ['ask', 'plan'] },
              bridgeProbes,
              t => listed.has(t.bridgeName!),
            );
          });
          markCovered('dsh', 'unattended', session);

          // textOnly
          const txtRes = await resolveWithHost(workRoot, 'dsh', session, { ephemeral: true });
          const txtEff = await readDshEffectivePlugins(dir, txtRes.resources.tools);
          expect(txtEff.disabledList).toEqual(sortedTextOnlyPlugins);
          const txtBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }), () => {}, dir, 'dsh');
          await withBridgePipe(txtBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(false);
            compareAndCollectDiffs(observedDiffs, 'dsh', 'textOnly', session, basePolicyFor(session, { only: [] }), bridgeProbes, t =>
              listed.has(t.bridgeName!),
            );
          });
          const txtSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `dsh-txt-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.at(-1)!;
            const permReqId = `dsh-perm-${session}`;
            proc.send({
              jsonrpc: '2.0',
              id: permReqId,
              method: 'session/request_permission',
              params: { options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] },
            });
            await expect.poll(() => proc.input.find(m => m.id === permReqId)).toBeDefined();
            const reply = proc.input.find(m => m.id === permReqId);
            expect(reply?.result?.outcome).toEqual({ outcome: 'selected', optionId: 'reject' });
            assertCapabilityLimit('dsh:permission-rejects-ephemeral-oneshot', reply?.result?.outcome?.optionId === 'reject');
          } finally {
            await txtSess.close();
          }
          markCovered('dsh', 'textOnly', session);

          // locked（走生产 resolveWithHost）
          const lockPolicy: ToolPolicy = { disable: ['Skill', 'mcp__cosyee__delegate'] };
          const lockRes = await resolveWithHost(workRoot, 'dsh', session, { tools: lockPolicy });
          const lockEff = await readDshEffectivePlugins(dir, lockRes.resources.tools);
          expect(lockEff.disabledList).toEqual(sortedBasePlugins);
          const lockBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: lockRes.resources }), () => {}, dir, 'dsh');
          await withBridgePipe(lockBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            if (session === 'chat') {
              expect((await pipe.call('Skill')).allowed).toBe(true);
              expect((await pipe.call('delegate')).allowed).toBe(true);
            } else {
              expect((await pipe.call('tool_result_search')).allowed).toBe(true);
            }
            compareAndCollectDiffs(observedDiffs, 'dsh', 'locked', session, basePolicyFor(session, lockPolicy), bridgeProbes, t =>
              listed.has(t.bridgeName!),
            );
          });
          markCovered('dsh', 'locked', session);

          // only（走生产 resolveWithHost）
          const onlyPolicy: ToolPolicy = { only: ['mcp__cosyee__' + sampleBridgeTool] };
          const onlyRes = await resolveWithHost(workRoot, 'dsh', session, { tools: onlyPolicy });
          const onlyEff = await readDshEffectivePlugins(dir, onlyRes.resources.tools);
          expect(onlyEff.disabledList).toEqual(sortedTextOnlyPlugins);
          const onlyBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: onlyRes.resources }), () => {}, dir, 'dsh');
          await withBridgePipe(onlyBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            expect((await pipe.call('vault_save')).allowed).toBe(false);
            compareAndCollectDiffs(observedDiffs, 'dsh', 'only', session, basePolicyFor(session, onlyPolicy), bridgeProbes, t =>
              listed.has(t.bridgeName!),
            );
          });
          markCovered('dsh', 'only', session);

          // disable（走真实 AcpDriver 启动，从假进程记录的 --patch 路径读回真实 cosyee.patch.yml）
          const disPolicy: ToolPolicy = { disable: ['tool-web', 'mcp__cosyee__' + disBridgeTool] };
          const disRes = await resolveWithHost(workRoot, 'dsh', session, { tools: disPolicy });
          const disSess = await driver.start(
            makeSpec(workRoot, session, {
              sessionId: `dsh-dis-${session}`,
              cwd: cli.root,
              account: { accountId: 'a', home: cli.home, env: {} },
              unattended: session === 'delegate',
              resources: disRes.resources,
            }),
            () => {},
          );
          let disDisabledList: string[] = [];
          try {
            const proc = cli.children.at(-1)!;
            const patchPath = proc.arg('--patch');
            expect(patchPath).toBeTruthy();
            const patch = JSON.parse(await readFile(patchPath!, 'utf8')) as { id?: string; disabled?: boolean }[];
            disDisabledList = patch
              .filter(e => e.disabled === true && typeof e.id === 'string')
              .map(e => e.id!)
              .sort();
          } finally {
            await disSess.close();
          }
          const disDisabledSet = new Set(disDisabledList);
          expect(disDisabledList).toEqual([...sortedBasePlugins, 'tool-web'].sort());
          assertCapabilityLimit(
            'dsh:default-disabled-plugins-patch',
            defEff.disabledList.length === 24 &&
            txtEff.disabledList.length === sortedTextOnlyPlugins.length &&
            disDisabledSet.has('tool-web'),
          );
          const disBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: disRes.resources }), () => {}, dir, 'dsh');
          await withBridgePipe(disBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(disBridgeTool)).allowed).toBe(false);
            if (session === 'chat') expect((await pipe.call('vault_search')).allowed).toBe(true);
            compareAndCollectDiffs(observedDiffs, 'dsh', 'disable', session, basePolicyFor(session, disPolicy), bridgeProbes, t =>
              listed.has(t.bridgeName!),
            );
          });
          assertCapabilityLimit(
            'dsh:plugin-granularity-only',
            throwsUnsupported(() => dshDisabledPlugins({ only: ['tool-bash'] })) &&
            throwsUnsupported(() => dshDisabledPlugins({ disable: ['read_file'] })) &&
            throwsUnsupported(() => dshDisabledPlugins({ disableCategories: ['edit'] })),
          );
          assertCapabilityLimit(
            'dsh:remote-mcp-filter-unsupported',
            throwsUnsupported(() => acpExternal(makeResources({
              mcp: [SAMPLE_HTTP_MCP],
              tools: { disable: ['mcp__ext__update'] },
            }))),
          );
          markCovered('dsh', 'disable', session);
        }

        // delegateAllow (仅委派会话): 经 delegateResourcePolicy + 生产解析器 + 真实 AcpDriver 启动，读真实 cosyee.patch.yml
        const tuneRes = await resolveWithHost(workRoot, 'dsh', 'delegate', {
          tuning: { allow: [...FROZEN_DSH_DISABLED_ALL], deny: ['tool-web'] },
        });
        expect(tuneRes.resources.tuning).toBeDefined();
        const tuneSess = await driver.start(
          makeSpec(workRoot, 'delegate', {
            sessionId: 'dsh-tune-delegate',
            cwd: cli.root,
            account: { accountId: 'a', home: cli.home, env: {} },
            unattended: true,
            resources: tuneRes.resources,
          }),
          () => {},
        );
        let tuneDisabledList: string[] = [];
        try {
          const proc = cli.children.at(-1)!;
          const patchPath = proc.arg('--patch');
          expect(patchPath).toBeTruthy();
          const patch = JSON.parse(await readFile(patchPath!, 'utf8')) as { id?: string; disabled?: boolean }[];
          tuneDisabledList = patch
            .filter(e => e.disabled === true && typeof e.id === 'string')
            .map(e => e.id!)
            .sort();
        } finally {
          await tuneSess.close();
        }
        const tuneDisabledSet = new Set(tuneDisabledList);
        const expectedLockedAfterAllowAll = [
          ...FROZEN_DSH_DISABLED_ALL.filter(id => !(FROZEN_DSH_TUNABLE_PLUGINS as readonly string[]).includes(id)),
          'tool-web',
        ].sort();
        expect(tuneDisabledList).toEqual(expectedLockedAfterAllowAll);
        for (const p of FROZEN_DSH_TUNABLE_PLUGINS) {
          expect(tuneDisabledSet.has(p)).toBe(false);
        }
        expect(tuneDisabledSet.has('subagent')).toBe(true);
        expect(tuneDisabledSet.has('tool-web')).toBe(true);
        assertCapabilityLimit(
          'dsh:delegate-tuning-plugins-only',
          tuneDisabledList.length === expectedLockedAfterAllowAll.length &&
          !tuneDisabledSet.has('tool-todo') &&
          tuneDisabledSet.has('subagent') &&
          tuneDisabledSet.has('tool-web'),
        );
        markCovered('dsh', 'delegateAllow', 'delegate');
      } finally {
        await driver.dispose();
        cli.cleanup();
      }
    });
  });

  describe('7. Kiro CLI', () => {
    async function readKiroEffectiveNative(spec: ReturnType<typeof makeSpec>) {
      const meta = await kiroMeta(spec);
      const agent = meta.kiro.customAgents[0]!;
      const excludedSet = new Set(agent.excludedTools);
      const allDisabled = Array.isArray(agent.tools) && agent.tools.length === 0;
      return { agent, excludedSet, allowsNative: (id: string) => !allDisabled && !excludedSet.has(id) };
    }

    it('默认 / 计划模式 / 只读 / 无人值守 / 纯文本 / 锁定 / 委派放行 / only / disable（走生产装配）', async () => {
      const cli = new FakeCli('kirocli');
      const driver = createAcpDriver('kirocli', cli.ctx, { command: process.execPath, args: ['fake-kirocli'] });
      try {
        for (const session of SESSIONS) {
          const dir = await mkdtemp(path.join(workRoot, `kiro-${session}-`));
          const sampleBridgeTool = session === 'chat' ? 'vault_search' : 'tool_result_search';
          const disBridgeTool = session === 'chat' ? 'vault_save' : 'tool_result_search';

          // default
          const defRes = await resolveWithHost(workRoot, 'kirocli', session);
          const allProbes = [...KIRO_NATIVE_PROBES, ...probesFromCosyeeTools(defRes.resources.cosyeeTools)];
          const defEff = await readKiroEffectiveNative(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: defRes.resources }));
          expect(defEff.agent.tools).toBe('*');
          const defBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: defRes.resources }), () => {}, dir, 'kirocli');
          await withBridgePipe(defBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(observedDiffs, 'kirocli', 'default', session, basePolicyFor(session), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : defEff.allowsNative(t.id),
            );
          });
          markCovered('kirocli', 'default', session);

          // plan: 经 ToolBridge.invoke 真实调用 edit/shell 桥工具（acp/resources.ts:236 需 edit/shell 类别，用 makeResources 验证）
          const planBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { resources: makeResources() }), () => {}, dir, 'kirocli');
          await withBridgePipe(planBridge, async pipe => {
            planBridge.plan(true);
            const editRes = await pipe.call('vault_save');
            const shellRes = await pipe.call('run_host_shell');
            expect(editRes.allowed).toBe(false);
            expect(editRes.text).toContain('计划模式禁止执行');
            expect(shellRes.allowed).toBe(false);
            expect(shellRes.text).toContain('计划模式禁止执行');
            expect((await pipe.call('vault_search')).allowed).toBe(true);
            planBridge.plan(false);
            expect((await pipe.call('vault_save')).allowed).toBe(true);
            expect((await pipe.call('run_host_shell')).allowed).toBe(true);
            assertCapabilityLimit('kirocli:plan-bridge-invoke-only', !editRes.allowed && !shellRes.allowed);
          });
          markCovered('kirocli', 'plan', session);

          // readOnly
          const roEditAllowed = await assertEditBridgeReadOnly('kirocli', session);
          const roRes = await resolveWithHost(workRoot, 'kirocli', session, { readOnly: true });
          const roEff = await readKiroEffectiveNative(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: roRes.resources }));
          const roBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: roRes.resources }), () => {}, dir, 'kirocli');
          await withBridgePipe(roBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(
              observedDiffs,
              'kirocli',
              'readOnly',
              session,
              basePolicyFor(session),
              [...allProbes, EDIT_BRIDGE_PROBE],
              t => (t.id === EDIT_BRIDGE_PROBE.id ? roEditAllowed : t.bridge ? listed.has(t.bridgeName!) : roEff.allowsNative(t.id)),
              { readOnly: true },
            );
          });
          markCovered('kirocli', 'readOnly', session);

          // unattended
          const unattRes = await resolveWithHost(workRoot, 'kirocli', session, { unattended: true });
          const unattEff = await readKiroEffectiveNative(makeSpec(workRoot, session, { unattended: true, resources: unattRes.resources }));
          const unattBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: true, resources: unattRes.resources }), () => {}, dir, 'kirocli');
          await withBridgePipe(unattBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call('AskUserQuestion')).allowed).toBe(false);
            expect((await pipe.call('ExitPlanMode')).allowed).toBe(false);
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            compareAndCollectDiffs(
              observedDiffs,
              'kirocli',
              'unattended',
              session,
              { unattended: true, disableCategories: ['ask', 'plan'] },
              allProbes,
              t => (t.bridge ? listed.has(t.bridgeName!) : unattEff.allowsNative(t.id)),
            );
          });
          markCovered('kirocli', 'unattended', session);

          // textOnly
          const txtRes = await resolveWithHost(workRoot, 'kirocli', session, { ephemeral: true });
          const txtEff = await readKiroEffectiveNative(makeSpec(workRoot, session, { ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }));
          expect(txtEff.agent.tools).toEqual([]);
          const txtBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }), () => {}, dir, 'kirocli');
          await withBridgePipe(txtBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(false);
            compareAndCollectDiffs(observedDiffs, 'kirocli', 'textOnly', session, basePolicyFor(session, { only: [] }), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : txtEff.allowsNative(t.id),
            );
          });
          const txtSess = await driver.start(
            makeSpec(workRoot, session, { sessionId: `kiro-txt-${session}`, cwd: cli.root, account: { accountId: 'a', home: cli.home, env: {} }, ephemeral: true, unattended: session === 'delegate', resources: txtRes.resources }),
            () => {},
          );
          try {
            const proc = cli.children.at(-1)!;
            const permReqId = `kiro-perm-${session}`;
            proc.send({
              jsonrpc: '2.0',
              id: permReqId,
              method: 'session/request_permission',
              params: { options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] },
            });
            await expect.poll(() => proc.input.find(m => m.id === permReqId)).toBeDefined();
            const reply = proc.input.find(m => m.id === permReqId);
            expect(reply?.result?.outcome).toEqual({ outcome: 'selected', optionId: 'reject' });
            assertCapabilityLimit('kirocli:permission-rejects-ephemeral-oneshot', reply?.result?.outcome?.optionId === 'reject');
          } finally {
            await txtSess.close();
          }
          markCovered('kirocli', 'textOnly', session);

          // locked（走生产 resolveWithHost）
          const lockPolicy: ToolPolicy = { disable: ['Skill', 'mcp__cosyee__delegate'] };
          const lockRes = await resolveWithHost(workRoot, 'kirocli', session, { tools: lockPolicy });
          const lockEff = await readKiroEffectiveNative(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: lockRes.resources }));
          expect(lockEff.excludedSet.has('Skill')).toBe(false);
          const lockBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: lockRes.resources }), () => {}, dir, 'kirocli');
          await withBridgePipe(lockBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            if (session === 'chat') {
              expect((await pipe.call('Skill')).allowed).toBe(true);
              expect((await pipe.call('delegate')).allowed).toBe(true);
            } else {
              expect((await pipe.call('tool_result_search')).allowed).toBe(true);
            }
            compareAndCollectDiffs(observedDiffs, 'kirocli', 'locked', session, basePolicyFor(session, lockPolicy), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : lockEff.allowsNative(t.id),
            );
          });
          markCovered('kirocli', 'locked', session);

          // only（走生产 resolveWithHost）
          const onlyPolicy: ToolPolicy = { only: ['mcp__cosyee__' + sampleBridgeTool] };
          const onlyRes = await resolveWithHost(workRoot, 'kirocli', session, { tools: onlyPolicy });
          const onlyEff = await readKiroEffectiveNative(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: onlyRes.resources }));
          expect(onlyEff.agent.tools).toEqual([]);
          const onlyBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: onlyRes.resources }), () => {}, dir, 'kirocli');
          await withBridgePipe(onlyBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(sampleBridgeTool)).allowed).toBe(true);
            expect((await pipe.call('vault_save')).allowed).toBe(false);
            compareAndCollectDiffs(observedDiffs, 'kirocli', 'only', session, basePolicyFor(session, onlyPolicy), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : onlyEff.allowsNative(t.id),
            );
          });
          assertCapabilityLimit(
            'kirocli:unsupported-native-only-or-category',
            (await rejectsUnsupported(() => kiroMeta(makeSpec(workRoot, session, { resources: makeResources({ tools: { only: ['fs_read'] } }) })))) &&
            (await rejectsUnsupported(() => kiroMeta(makeSpec(workRoot, session, { resources: makeResources({ tools: { disableCategories: ['edit'] } }) })))),
          );
          markCovered('kirocli', 'only', session);

          // disable（走生产 resolveWithHost）
          const disPolicy: ToolPolicy = { disable: ['fs_write', 'mcp__cosyee__' + disBridgeTool] };
          const disRes = await resolveWithHost(workRoot, 'kirocli', session, { tools: disPolicy });
          const disEff = await readKiroEffectiveNative(makeSpec(workRoot, session, { unattended: session === 'delegate', resources: disRes.resources }));
          expect(disEff.excludedSet.has('fs_write')).toBe(true);
          expect(disEff.excludedSet.has('mcp__cosyee__' + disBridgeTool)).toBe(false);
          const disBridge = new ToolBridge(cli.ctx, makeSpec(workRoot, session, { unattended: session === 'delegate', resources: disRes.resources }), () => {}, dir, 'kirocli');
          await withBridgePipe(disBridge, async pipe => {
            const listed = new Set(await pipe.listNames());
            expect((await pipe.call(disBridgeTool)).allowed).toBe(false);
            if (session === 'chat') expect((await pipe.call('vault_search')).allowed).toBe(true);
            compareAndCollectDiffs(observedDiffs, 'kirocli', 'disable', session, basePolicyFor(session, disPolicy), allProbes, t =>
              t.bridge ? listed.has(t.bridgeName!) : disEff.allowsNative(t.id),
            );
          });
          assertCapabilityLimit(
            'kirocli:remote-mcp-filter-unsupported',
            throwsUnsupported(() => acpExternal(makeResources({
              mcp: [SAMPLE_HTTP_MCP],
              tools: { disable: ['mcp__ext__update'] },
            }))),
          );
          markCovered('kirocli', 'disable', session);
        }

        // delegateAllow (仅委派会话): 经生产解析器拿到 resources.tuning，经 kiroMeta 生成真实 customAgents.excludedTools
        const tuneRes = await resolveWithHost(workRoot, 'kirocli', 'delegate', {
          tuning: {
            allow: [
              'update_session_information',
              'invoke_sub_agent',
              'delegate',
              'run_workflow',
              'subagent_*',
              'ask_user_question',
              'enter_plan_mode',
              'exit_plan_mode',
              'skill',
            ],
            deny: ['fs_write'],
          },
        });
        expect(tuneRes.resources.tuning).toBeDefined();
        const tuneEff = await readKiroEffectiveNative(
          makeSpec(workRoot, 'delegate', { unattended: true, resources: tuneRes.resources }),
        );
        expect(tuneEff.allowsNative('update_session_information')).toBe(true);
        expect(tuneEff.allowsNative('fs_write')).toBe(false);
        expect(tuneEff.allowsNative('invoke_sub_agent')).toBe(false);
        expect(tuneEff.allowsNative('ask_user_question')).toBe(false);
        expect(tuneEff.allowsNative('enter_plan_mode')).toBe(false);
        expect(tuneEff.allowsNative('skill')).toBe(false);
        compareAndCollectDiffs(observedDiffs, 'kirocli', 'delegateAllow', 'delegate', basePolicyFor('delegate'), KIRO_NATIVE_PROBES, t =>
          tuneEff.allowsNative(t.id),
        );
        markCovered('kirocli', 'delegateAllow', 'delegate');
      } finally {
        await driver.dispose();
        cli.cleanup();
      }
    });
  });

  describe('8. 生产 worker 入口（oneshot / automation）与宿主装配守卫', () => {
    it('oneshot / automation 走各自生产 worker 入口并执行策略与权限边界', async () => {
      for (const engine of ENGINES) {
        // oneshot: ephemeral=true, unattended=true, cosyeeTools=[], only=[]
        const oneRes = await resolveWithHost(workRoot, engine, 'oneshot');
        expect(oneRes.resources.tools.unattended).toBe(true);
        expect(oneRes.resources.tools.only).toEqual([]);
        expect(oneRes.resources.cosyeeTools).toEqual([]);

        // automation: ephemeral=false, unattended=true, cosyeeTools=[], disableCategories 含 ask/plan
        const autoRes = await resolveWithHost(workRoot, engine, 'automation');
        expect(autoRes.resources.tools.unattended).toBe(true);
        expect(autoRes.resources.tools.disableCategories).toEqual(expect.arrayContaining(['ask', 'plan']));
        expect(autoRes.resources.cosyeeTools).toEqual([]);
      }

      // appTools.ts:189-192 worker 入口守卫：缺 unattended 或 ephemeral/kind 不符均抛 UNSUPPORTED
      expect(await rejectsUnsupported(() => resolveWithHost(workRoot, 'codex', 'delegate', { unattended: false }))).toBe(true);
      expect(await rejectsUnsupported(() => resolveWithHost(workRoot, 'codex', 'automation', { ephemeral: true }))).toBe(true);
      expect(await rejectsUnsupported(() => resolveWithHost(workRoot, 'codex', 'oneshot', { ephemeral: false }))).toBe(true);

      // application.ts:35 过滤守卫：宿主侧 disable 立即从 cosyeeTools 移除未锁定工具
      const chatDis = await resolveWithHost(workRoot, 'codex', 'chat', { tools: { disable: ['vault_save'] } });
      expect(chatDis.resources.cosyeeTools.some(t => t.name === 'vault_save')).toBe(false);
      expect(chatDis.resources.cosyeeTools.some(t => t.name === 'vault_search')).toBe(true);
    });
  });

  describe('矩阵完整度与两张表精确匹配', () => {
    it('7 引擎 × 9 条件 × 2 会话（126 格）全部覆盖或标明不适用', () => {
      const missing: CellKey[] = [];
      for (const engine of ENGINES) {
        for (const condition of CONDITIONS) {
          for (const session of SESSIONS) {
            const key: CellKey = `${engine}:${condition}:${session}`;
            if (!covered.has(key) && !NOT_APPLICABLE[key]) {
              missing.push(key);
            }
          }
        }
      }
      expect(missing).toEqual([]);
      for (const [key, reason] of Object.entries(NOT_APPLICABLE)) {
        expect(reason?.trim().length).toBeGreaterThan(0);
        expect(covered.has(key as CellKey)).toBe(false);
      }
    });

    it('表 1：自动计算的工具级差异集合恰好等于 ENGINE_POLICY_DIFFS', () => {
      const expectedSet = new Set(EXPECTED_DIFFS);
      const extra = [...observedDiffs].filter(x => !expectedSet.has(x)).sort();
      const missing = EXPECTED_DIFFS.filter(x => !observedDiffs.has(x)).sort();
      expect(
        { extra, missing },
        `extra(${extra.length}): ${extra.join(' | ')} || missing(${missing.length}): ${missing.join(' | ')}`,
      ).toEqual({ extra: [], missing: [] });
    });

    it('表 2：能力限制与边界表每条均已由真实断言固定', () => {
      const actual = [...verifiedLimits].sort();
      expect(actual).toEqual(EXPECTED_LIMIT_IDS);
    });
  });
});
