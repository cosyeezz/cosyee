import { sessionOriginOf } from '@cosyee/shared';
import { originChains, sessionIsRunning } from '../ui/sidebar/sidebarUtil';
// 外壳调试页：http://127.0.0.1:5173/?dev=shell
import { useMemo, useState } from 'react';
import { BUILTIN_PRICES, DEFAULT_SUBAGENTS } from '@cosyee/shared';
import type { CachePoint, CompactMark, ContextUsage, DelegateJobInfo, DelegateModelList, DeletedSession, SessionSummary, SkillMode, SubagentConfig, SubagentCost, SubagentRun, SubagentState, SubagentTypeInfo, Turn, UsageInfo, Workspace } from '@cosyee/shared';
import { AppShell } from '../ui/layout/AppShell';
import { NARROW_QUERY, useMediaQuery } from '../ui/layout/useMediaQuery';
import { PinnedRail } from '../ui/sidebar/PinnedRail';
import { Sidebar } from '../ui/sidebar/Sidebar';
import { SessionDetailContext } from '../ui/sidebar/sessionDetail';
import { WorkspaceMenu } from '../ui/sidebar/WorkspaceMenu';
import { SessionHeader, type HeaderAccountMark } from '../ui/header/SessionHeader';
import { SwitchAccountDialog } from '../ui/header/SwitchAccountDialog';
import { HandoffDialog } from '../ui/header/HandoffDialog';
import { ContextPanel } from '../ui/context/ContextPanel';
import { api } from '../core/api';
import { ChartRail } from '../ui/context/ChartRail';
import { SubagentOverlay } from '../ui/flow/SubagentOverlay';
import { FilesContext, type FilesApi } from '../ui/files/FileContext';
import {
  mockAccount,
  mockContextUsage,
  mockDeleted,
  mockNonGitPaths,
  mockPinned,
  mockSessionDetail,
  mockSessionsFor,
  mockWorkspaces,
} from '../mock/shell';

/** 上下文走势 / 缓存命中率的演示数据：第 4 次请求读了个大文件，第 5 次因此涨了一大截 */
const devTurns: Turn[] = [
  {
    id: 'dt0', userText: '看看这个项目的结构', attachments: [], status: 'done', statusText: '', answer: '', startedAt: 0,
    subagents: [
      { toolUseId: 'demo-native', title: '梳理 reducer 用量统计链路', subagentType: 'Explore', model: 'claude-sonnet-4-5-20250929', status: 'done', turn: { id: 'sub-demo-native', userText: '梳理 reducer', attachments: [], status: 'done', statusText: '', steps: [], answer: '', subagents: [], startedAt: 0 } },
      { toolUseId: 'demo-agy', title: '探索前端交互动效与布局细节', subagentType: 'Explore', delegate: true, model: 'gemini-4-neon', status: 'done', turn: { id: 'sub-demo-agy', userText: '探索前端交互动效', attachments: [], status: 'done', statusText: '', steps: [], answer: '', subagents: [], startedAt: 0 } },
    ],
    steps: [
      { kind: 'tool', id: 'd1', name: 'Glob', input: { pattern: 'src/**/*.ts' }, summary: 'Glob: src/**/*.ts', result: { content: 'a.ts b.ts '.repeat(80), isError: false } },
      { kind: 'tool', id: 'd2', name: 'Read', input: { file_path: 'src/reducer.ts' }, summary: 'Read: src/reducer.ts', result: { content: 'x'.repeat(56_000), isError: false } },
      { kind: 'tool', id: 'd3', name: 'Bash', input: { command: 'git log -5' }, summary: 'Bash: git log -5', result: { content: 'commit …'.repeat(60), isError: false } },
    ],
  },
  {
    id: 'dt1', userText: '把 reducer 拆开', attachments: [], status: 'done', statusText: '', answer: '', startedAt: 0, steps: [],
    subagents: [
      { toolUseId: 'demo-codex', title: '实现 UsageBoard 单测与类型校验', subagentType: 'general-purpose', delegate: true, model: 'gpt-5.3-codex', status: 'done', turn: { id: 'sub-demo-codex', userText: '补充单测', attachments: [], status: 'done', statusText: '', steps: [], answer: '', subagents: [], startedAt: 0 } },
    ],
  },
];
const devSubCosts: SubagentCost[] = [
  {
    agentId: 'ag-native-1', toolUseId: 'demo-native', agentType: 'Explore', source: 'native', requests: 4,
    cost: { input: 0.02, write: 0.14, read: 0.03, output: 0.04 }, uncached: 0.35, unpriced: 0, models: ['claude-sonnet-4-5-20250929'],
    points: [
      { id: 'dn1', turn: 0, input: 420, create: 22_000, read: 0, output: 380, rate: 0, model: 'claude-sonnet-4-5-20250929' },
      { id: 'dn2', turn: 0, input: 160, create: 6_400, read: 22_420, output: 520, rate: 77.4, model: 'claude-sonnet-4-5-20250929' },
    ],
  },
  {
    agentId: 'ag-agy-1', toolUseId: 'demo-agy', agentType: 'Explore', source: 'agy', requests: 3,
    cost: { input: 0.11, write: 0, read: 0.01, output: 0.03 }, uncached: 0.22, unpriced: 0, models: ['gemini-4-neon'],
    points: [
      { id: 'da1', turn: 0, input: 26_000, create: 0, read: 0, output: 450, rate: 0, model: 'gemini-4-neon', estimated: true },
      { id: 'da2', turn: 0, input: 8_400, create: 0, read: 26_000, output: 720, rate: 75.6, model: 'gemini-4-neon', estimated: true },
    ],
  },
  {
    agentId: 'ag-codex-1', toolUseId: 'demo-codex', agentType: 'general-purpose', source: 'codex', requests: 3,
    cost: { input: 0.04, write: 0, read: 0.01, output: 0.04 }, uncached: 0.14, unpriced: 0, models: ['gpt-5.3-codex'],
    points: [
      { id: 'dc1', turn: 0, input: 18_500, create: 0, read: 0, output: 640, rate: 0, model: 'gpt-5.3-codex' },
      { id: 'dc2', turn: 0, input: 3_200, create: 0, read: 18_500, output: 1_120, rate: 85.3, model: 'gpt-5.3-codex' },
    ],
  },
];
const devCompactions: CompactMark[] = [
  { id: 'cmp-1', turn: 1, trigger: 'auto', pre: 35_920, post: 18_400, durationMs: 3200, after: 'dm3', at: Date.now() - 60_000 },
];
const devCache: CachePoint[] = [
  [0, 0, 18_000, 120, undefined],
  [1, 18_000, 900, 40, ['d1']],
  [2, 18_900, 1_400, 30, ['d2', 'd3']],
  [3, 20_300, 15_600, 20, undefined],
  [4, 35_900, 1_200, 600, undefined],
  [5, 37_100, 800, 30, undefined],
].map(([i, read, create, input, tools], n) => ({
  id: `dm${i}`, turn: n < 4 ? 0 : 1, read: read as number, create: create as number, input: input as number,
  output: 420, model: 'claude-sonnet-4-5-20250929',
  rate: ((read as number) / ((read as number) + (create as number) + (input as number))) * 100,
  ...(tools ? { tools: tools as string[] } : {}),
}));

/** 调试页没有后端：路径操作只打印到控制台，让标题栏里的「显示 / 终端」按钮能看到 */
const devFiles: FilesApi = {
  cwd: mockWorkspaces[0].path,
  open: (req) => console.info('[dev] open', req),
  reveal: (path) => console.info('[dev] reveal', path),
  terminal: (path) => console.info('[dev] terminal', path),
};

const devDelegate: DelegateModelList = {
  models: [
    { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] },
    { value: 'gemini-4-pro-preview', displayName: 'Gemini 4 Pro (Preview)', efforts: ['low', 'high'] },
    { value: 'orch', displayName: 'Orchestrator (Beta)', efforts: [] },
  ],
  current: { model: 'gemini-4-neon', effort: 'high' },
  at: 0,
};

const devCodexDelegate: DelegateModelList = {
  models: [
    { value: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { value: 'gpt-5.2-codex', displayName: 'GPT-5.2 Codex', efforts: ['low', 'medium', 'high'] },
  ],
  current: { model: 'gpt-5.3-codex', effort: 'medium' },
  at: 0,
};

const devKirocliDelegate: DelegateModelList = {
  models: [
    { value: 'auto', displayName: 'Auto', efforts: [] },
    { value: 'claude-sonnet-4.5', displayName: 'Claude Sonnet 4.5', efforts: [] },
    { value: 'claude-haiku-4.5', displayName: 'Claude Haiku 4.5', efforts: [] },
  ],
  current: { model: 'auto', effort: null },
  at: 0,
};

/** ?dev=shell&stress=1：长名字、大数字，检查上下文栏在最窄时会不会溢出；&sub=claude|agy|codex|down|fallback 切换子代理演示状态（down = 默认路线额度用完 + CLI 已更新 + 单独路线不可用 + 长名字）；&overlay=native|codex|agy|kirocli|empty 打开子代理统计浮层 */
const devQuery = new URLSearchParams(location.search);
const stress = devQuery.has('stress');
const subMode = devQuery.get('sub');
type OverlayDemoKind = 'native' | 'codex' | 'agy' | 'kirocli' | 'empty';
// 代理类型详情浮窗的提示词：调试页不连后端，给一段固定正文（security-audit 演示「没有正文」）
api.subagentAgentPrompt = async (name: string) => {
  await new Promise((r) => setTimeout(r, 120));
  if (name === 'security-audit') throw new Error('没有可查看的定义正文');
  return {
    name,
    source: 'builtin',
    path: name === 'code-reviewer' ? 'F:/demo/.claude/agents/code-reviewer.md' : undefined,
    prompt: `You are **${name}**, a subagent.

## 职责
- 按任务说明完成交付物
- 遇到不确定的地方写明假设

## 输出
1. 结论
2. 证据（\`file:line\`）
3. 未完成项`,
  };
};

const overlayParam = devQuery.get('overlay') as OverlayDemoKind | null;

const nowTs = Date.now();
const mkPt = (over: Partial<CachePoint> & { id: string; input: number; create: number; read: number }): CachePoint => {
  const total = over.input + over.create + over.read;
  return {
    turn: 0,
    rate: total > 0 ? (over.read / total) * 100 : 0,
    ...over,
  };
};

const OVERLAY_DEMOS: Record<OverlayDemoKind, { label: string; run: SubagentRun; job?: DelegateJobInfo }> = {
  native: {
    label: '原生（精确）',
    run: {
      toolUseId: 'demo-native',
      title: '梳理 reducer 用量统计链路',
      subagentType: 'Explore',
      model: 'claude-sonnet-4-5-20250929',
      effort: 'medium',
      status: 'done',
      contextWindow: 200_000,
      cache: [
        mkPt({ id: 'n1', input: 420, create: 22_000, read: 0, output: 380, model: 'claude-sonnet-4-5-20250929', tools: ['nt1'] }),
        mkPt({ id: 'n2', input: 160, create: 6_400, read: 22_420, output: 520, model: 'claude-sonnet-4-5-20250929', tools: ['nt2'] }),
        mkPt({ id: 'n3', input: 90, create: 14_200, read: 28_980, output: 640, model: 'claude-sonnet-4-5-20250929' }),
        mkPt({ id: 'n4', input: 120, create: 1_800, read: 43_270, output: 910, model: 'claude-sonnet-4-5-20250929' }),
      ],
      turn: {
        id: 'sub-demo-native',
        userText: '检查 web/src/core/reducer 里缓存统计和历史还原的调用关系',
        attachments: [],
        status: 'done',
        statusText: '',
        steps: [
          { kind: 'tool', id: 'nt1', name: 'Glob', input: { pattern: 'web/src/core/reducer/*.ts' }, summary: 'Glob: web/src/core/reducer/*.ts', result: { content: 'live.ts history.ts cacheHit.ts delegate.ts', isError: false } },
          { kind: 'tool', id: 'nt2', name: 'Read', input: { file_path: 'web/src/core/reducer/live.ts' }, summary: 'Read: web/src/core/reducer/live.ts', result: { content: 'x'.repeat(28_000), isError: false } },
        ],
        answer: '已完成梳理：主线程统计落在 `SessionMeta.cache`，子代理统计落在 `SubagentRun.cache`。',
        subagents: [],
        startedAt: nowTs - 42_000,
        endedAt: nowTs - 3_000,
      },
    },
  },
  codex: {
    label: 'Codex（无写缓存）',
    run: {
      toolUseId: 'demo-codex',
      title: '实现 UsageBoard 单测与类型校验',
      subagentType: 'general-purpose',
      delegate: true,
      model: 'gpt-5.3-codex',
      effort: 'high',
      status: 'done',
      contextWindow: 400_000,
      cache: [
        mkPt({ id: 'c1', input: 18_500, create: 0, read: 0, output: 640, model: 'gpt-5.3-codex', tools: ['ct1'] }),
        mkPt({ id: 'c2', input: 3_200, create: 0, read: 18_500, output: 1_120, model: 'gpt-5.3-codex' }),
        mkPt({ id: 'c3', input: 2_100, create: 0, read: 21_700, output: 880, model: 'gpt-5.3-codex' }),
      ],
      turn: {
        id: 'sub-demo-codex',
        userText: '补充 UsageBoard 和 usageStats 的单元测试',
        attachments: [],
        status: 'done',
        statusText: '',
        steps: [
          { kind: 'tool', id: 'ct1', name: 'Bash', input: { command: 'npm test -w web' }, summary: 'Bash: npm test -w web', result: { content: 'PASS 12 tests', isError: false } },
        ],
        answer: '所有单测已通过。OpenAI / Codex 采用隐式缓存，`create = 0`，占用条展示读缓存与未缓存两段。',
        subagents: [],
        startedAt: nowTs - 68_000,
        endedAt: nowTs - 5_000,
      },
    },
  },
  agy: {
    label: 'Antigravity（估算）',
    run: {
      toolUseId: 'demo-agy',
      title: '探索前端交互动效与布局细节',
      subagentType: 'Explore',
      delegate: true,
      model: 'gemini-4-neon',
      effort: 'low',
      status: 'done',
      contextWindow: 1_000_000,
      cache: [
        mkPt({ id: 'a1', input: 26_000, create: 0, read: 0, output: 450, model: 'gemini-4-neon', estimated: true, tools: ['at1'] }),
        mkPt({ id: 'a2', input: 8_400, create: 0, read: 26_000, output: 720, model: 'gemini-4-neon', estimated: true }),
        mkPt({ id: 'a3', input: 4_100, create: 0, read: 34_400, output: 610, model: 'gemini-4-neon', estimated: true }),
      ],
      turn: {
        id: 'sub-demo-agy',
        userText: '检查 ChartRail 和 ContextPanel 的响应式断点与动画参数',
        attachments: [],
        status: 'done',
        statusText: '',
        steps: [
          { kind: 'tool', id: 'at1', name: 'Read', input: { file_path: 'web/src/ui/context/ChartRail.css' }, summary: 'Read: web/src/ui/context/ChartRail.css', result: { content: '/* ... */', isError: false } },
        ],
        answer: '已完成调研。悬停走势 / 命中率 / 花费图可查看「拆分按本轮合计估算」提示。',
        subagents: [],
        startedAt: nowTs - 29_000,
        endedAt: nowTs - 2_000,
      },
    },
  },
  kirocli: {
    label: 'Kiro CLI（credits）',
    run: {
      toolUseId: 'demo-kirocli',
      title: '核对 Kiro 月额度与账本口径',
      subagentType: 'Explore',
      delegate: true,
      route: { backend: 'kirocli', accountId: 'kiro-1', model: 'auto' },
      model: 'auto',
      status: 'done',
      contextWindow: 200_000,
      cache: [
        mkPt({ id: 'kirocli:s1:t1', input: 0, create: 0, read: 0, output: 0, model: 'auto', credits: 0.42, contextTokens: 18_400, tools: ['kt1'] }),
        mkPt({ id: 'kirocli:s1:t2', input: 0, create: 0, read: 0, output: 0, model: 'auto', credits: 0.31, contextTokens: 26_900 }),
      ],
      turn: {
        id: 'sub-demo-kirocli',
        userText: '核对 Kiro 账号的月额度窗口是否把 Kiro CLI 委派也算进去',
        attachments: [],
        status: 'done',
        statusText: '',
        steps: [
          { kind: 'tool', id: 'kt1', name: 'Read', input: { file_path: 'server/src/ledger/windows.ts' }, summary: 'Read: server/src/ledger/windows.ts', result: { content: '/* ... */', isError: false } },
        ],
        answer: 'Kiro CLI 只报 credits 和上下文占比，不报 token；花费卡显示 credits，上下文按占比估算。',
        subagents: [],
        startedAt: nowTs - 35_000,
        endedAt: nowTs - 4_000,
      },
    },
  },
  empty: {
    label: '无数据（运行中）',
    run: {
      toolUseId: 'demo-empty',
      title: '正在初始化代码审查任务',
      subagentType: 'code-reviewer',
      delegate: true,
      background: true,
      model: 'opus',
      effort: 'high',
      status: 'running',
      cache: [],
      turn: {
        id: 'sub-demo-empty',
        userText: '审查本次改动的所有边界条件',
        attachments: [],
        status: 'understanding',
        statusText: '正在理解问题',
        steps: [],
        answer: '',
        subagents: [],
        startedAt: nowTs - 6_000,
      },
    },
    job: {
      toolUseId: 'demo-empty',
      conversationId: 'conv-demo-empty',
      description: '正在初始化代码审查任务',
      background: true,
      state: 'running',
      startedAt: nowTs - 6_000,
      pending: 1,
      tail: '',
    },
  },
};
const devSubagentTypes: SubagentTypeInfo[] = [
  { name: 'Explore', description: 'Fast agent specialized for exploring codebases.', source: 'builtin', readOnly: true, model: 'haiku' },
  { name: 'Plan', description: 'Software architect agent for designing implementation plans.', source: 'builtin', readOnly: true },
  { name: 'general-purpose', description: 'General-purpose agent for complex multi-step tasks.', source: 'builtin' },
  { name: 'research', description: 'Read-only investigation.', source: 'builtin', readOnly: true },
  { name: 'verify', description: 'Runs things and reports results without changing code.', source: 'builtin' },
  { name: 'implement', description: 'Makes changes and verifies them itself.', source: 'builtin' },
  { name: 'ui-review', description: 'Read-only visual review against screenshots and acceptance criteria.', source: 'builtin', readOnly: true },
  { name: 'code-reviewer', description: '按团队规范审查 PR 变更与边界条件，指出潜在回归、类型问题和性能风险。', source: 'projectSettings', model: 'opus', effort: 'high' },
  { name: 'security-audit', description: '扫描敏感信息、权限绕过与不安全的依赖用法。', source: 'plugin', readOnly: true },
];

function initialSubagents(): SubagentState {
  const accounts: SubagentState['accounts'] = [
    { backend: 'claude', id: 'default', label: 'cosyeey', group: 'claude' },
    { backend: 'claude', id: 'api-1', label: '官方 API', group: 'api' },
    { backend: 'claude', id: 'kiro-1', label: 'Kiro 代理', group: 'kiro' },
    { backend: 'agy', id: 'agy-1', label: 'alex.chen@example.com', group: 'agy' },
    { backend: 'codex', id: 'default', label: 'dev@openai.com', group: 'codex' },
    { backend: 'kirocli', id: 'kiro-1', label: 'Kiro 代理', group: 'kirocli' },
  ];
  const baseConfig: SubagentConfig = {
    ...DEFAULT_SUBAGENTS,
    hiddenAgents: ['ui-review'],
    native: { ...DEFAULT_SUBAGENTS.native, agents: { Explore: { model: 'haiku', effort: 'low' } } },
    delegate: {
      default: { backend: 'claude', group: 'claude', model: null, effort: null },
      agents: {
        Explore: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'low' },
        'code-reviewer': { backend: 'claude', group: 'api', model: 'opus', effort: 'high' },
      },
    },
  };
  const common = {
    accounts,
    defaultAccounts: { claude: 'default', api: 'api-1', kiro: 'kiro-1', agy: 'agy-1', codex: 'default', kirocli: 'kiro-1' },
    routeFallbacks: {},
    agents: devSubagentTypes,
    disabledAgents: { native: ['security-audit'], delegate: ['security-audit'] },
  };
  if (subMode === 'delegate' || subMode === 'claude') {
    return { config: { ...baseConfig, mode: 'delegate' }, effective: 'delegate', ...common };
  }
  if (subMode === 'chain') {
    return {
      config: {
        ...baseConfig,
        mode: 'delegate',
        delegate: {
          ...baseConfig.delegate,
          default: {
            backend: 'claude', group: 'claude', model: null, effort: null,
            fallbacks: [{ group: 'kiro', model: null, effort: null }, { group: 'codex', model: null, effort: 'high' }],
          },
        },
      },
      effective: 'delegate',
      ...common,
    };
  }
  if (subMode === 'agy') {
    return {
      config: {
        ...baseConfig,
        mode: 'delegate',
        delegate: {
          ...baseConfig.delegate,
          default: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'high' },
        },
      },
      effective: 'delegate',
      ...common,
    };
  }
  if (subMode === 'codex') {
    return {
      config: {
        ...baseConfig,
        mode: 'delegate',
        delegate: {
          ...baseConfig.delegate,
          default: { backend: 'codex', group: 'codex', model: 'gpt-5.3-codex', effort: 'high' },
        },
      },
      effective: 'delegate',
      ...common,
    };
  }
  if (subMode === 'down') {
    // 默认路线额度用完 + CLI 已更新 + 单独路线也不可用 + 长名字的用户级代理
    const quota = '额度已用完，约 3h24m 后重置';
    return {
      config: {
        ...baseConfig,
        mode: 'delegate',
        delegate: {
          ...baseConfig.delegate,
          agents: {
            ...baseConfig.delegate.agents,
            research: { backend: 'codex', group: 'codex', model: 'gpt-5.3-codex', effort: 'medium' },
            implement: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'high' },
            Plan: { backend: 'claude', group: 'kiro', model: 'opus', effort: 'high' },
          },
        },
      },
      effective: 'delegate',
      ...common,
      agents: [
        ...devSubagentTypes,
        { name: 'impeccable-asset-producer', description: 'Produces clean reusable raster assets from a design brief.', source: 'userSettings' },
        { name: 'impeccable-documenter', description: 'Records DESIGN.md and its sidecar notes after a build.', source: 'userSettings' },
        { name: 'impeccable-manual-edit-applier', description: 'Applies manual edits the user made back into the source design.', source: 'userSettings' },
      ],
      disabledAgents: { native: [], delegate: ['Explore', 'Plan', 'general-purpose', 'security-audit', 'impeccable-asset-producer', 'impeccable-documenter', 'impeccable-manual-edit-applier'] },
      routeStatus: {
        default: { ok: false, reason: quota },
        'agent:implement': { ok: true, mcp: false },
        'agent:Plan': { ok: false, reason: quota },
      },
      probeStale: [{ backend: 'agy', from: '1.5.20', to: '1.5.21' }],
    };
  }
  if (subMode === 'fallback') {
    return {
      config: { ...baseConfig, mode: 'delegate' },
      effective: 'native',
      ...common,
      accounts: [],
      routeFallbacks: { Explore: 'Antigravity 账号未登录' },
      fallbackReason: '默认委派账号未登录',
    };
  }
  return { config: baseConfig, effective: 'native', ...common };
}
const devUsage: ContextUsage = stress
  ? {
      ...mockContextUsage,
      usedTokens: 1_845_200, totalTokens: 2_000_000, percent: 92.26, untilAutocompact: 1_098_400,
      toolTokens: [
        { name: 'Bash', tokens: 12_300, estimated: true },
        { name: 'Read', tokens: 1_200, estimated: true },
        { name: 'mcp__cosyee__delegate', tokens: 920 },
        { name: 'mcp__cosyee__delegate_send', tokens: 680 },
        { name: 'mcp__cosyee__delegate_stop', tokens: 260 },
        { name: 'mcp__cosyee__delegate_result', tokens: 540 },
        { name: 'mcp__cosyee__delegate_agents', tokens: 220, deferred: true, loaded: true },
        { name: 'WebFetch', tokens: 1_850, deferred: true, estimated: true, loaded: true },
        { name: 'Monitor', tokens: 3_850, deferred: true, estimated: true },
      ],
      disabledTools: ['WebSearch'],
      skills: [
        ...(mockContextUsage.skills ?? []),
        { name: 'some-plugin:a-really-long-skill-name-that-goes-on', mode: 'on', tokens: 12_340, source: 'plugin' },
      ],
      mcpServers: [
        ...(mockContextUsage.mcpServers ?? []),
        { name: 'a-very-long-mcp-server-name-for-testing', status: 'failed', tokens: 123_000, tools: [{ name: 'do_something_extremely_long_and_verbose', tokens: 12_000 }] },
      ],
    }
  : { ...mockContextUsage, disabledTools: ['WebSearch'] };
const devTools = [
  'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Monitor', 'SendMessage',
  'mcp__cosyee__delegate', 'mcp__cosyee__delegate_send', 'mcp__cosyee__delegate_stop', 'mcp__cosyee__delegate_result', 'mcp__cosyee__delegate_agents',
  'CustomProbe',
];


// 会话行账号演示（?acct=switching）：把模拟数据里的账号名换成账号 id，行上显示账号名；switching 时 s1 显示「切换中 → 工作账号」
const DEV_ACCT_Q = new URLSearchParams(location.search).get('acct');
/** &evolve=1：侧栏「自我优化」组带几条阶段会话；&evolve=focus：再模拟从 Skill 面板最大化打开其中一条 */
const DEV_EVOLVE_Q = new URLSearchParams(location.search).get('evolve');
const devStage = (id: string, title: string, target: string, stage: 'struct' | 'effect' | 'cases', ago: number): SessionSummary => ({
  id, cwd: `C:/Users/dev/.cosyee/evolve/skill-opt/${target.replace(/:/g, '__')}`, title,
  lastActiveAt: Date.now() - ago * 60_000, dot: null, pinned: null, hidden: true, skillOpt: { target, stage },
});
const DEV_STAGES: SessionSummary[] = DEV_EVOLVE_Q ? [
  devStage('evo-h1', '/cosyee:evolve skill:skill:cosyee:hello stage:struct', 'skill:cosyee:hello', 'struct', 5),
  devStage('evo-h2', '补用例', 'skill:cosyee:hello', 'cases', 40),
  devStage('evo-e1', '/cosyee:evolve skill:skill:cosyee:evolve stage:effect', 'skill:cosyee:evolve', 'effect', 90),
  devStage('evo-b1', '', 'skill:cosyee:browser', 'struct', 300),
] : [];
const DEV_ACCT_IDS: Record<string, string> = { 个人: 'a', 工作: 'b' };
function withDevAcct(s: SessionSummary): SessionSummary {
  if (!DEV_ACCT_Q || !s.account || !DEV_ACCT_IDS[s.account]) return s;
  return {
    ...s,
    account: DEV_ACCT_IDS[s.account],
    accountSwitching: s.id === 's1' && DEV_ACCT_Q === 'switching' ? { to: 'c', since: Date.now() } : s.accountSwitching,
  };
}

export default function ShellDev() {
  const narrow = useMediaQuery(NARROW_QUERY);
  const [drawer, setDrawer] = useState<'left' | 'right' | null>(null);
  const [ctxCollapsed, setCtxCollapsed] = useState(false);
  const [subagents, setSubagents] = useState<SubagentState>(initialSubagents);
  const [workspaces, setWorkspaces] = useState<Workspace[]>(mockWorkspaces);
  const [currentWs, setCurrentWs] = useState<string>(mockWorkspaces[0].path);
  // 每个工作空间各自的会话，切换时保留改名结果
  const [sessionsByWs, setSessionsByWs] = useState<Record<string, SessionSummary[]>>(() => ({
    [mockWorkspaces[0].path]: mockSessionsFor(mockWorkspaces[0].path),
  }));
  const [pins, setPins] = useState<SessionSummary[]>(() => mockPinned().map(withDevAcct));
  const [deleted, setDeleted] = useState<DeletedSession[]>(mockDeleted);
  const [currentId, setCurrentId] = useState<string | null>(DEV_EVOLVE_Q === 'focus' ? 'evo-h1' : 's1');
  const [devFocus, setDevFocus] = useState<string | null>(DEV_EVOLVE_Q === 'focus' ? 'evo-h1' : null);
  const [collapsed, setCollapsed] = useState(false);
  const [signedIn] = useState(true);

  const [usage, setUsage] = useState<ContextUsage | null>(devUsage);
  const [loading, setLoading] = useState(false);
  const [overlayDemo, setOverlayDemo] = useState<OverlayDemoKind | null>(
    overlayParam && overlayParam in OVERLAY_DEMOS ? overlayParam : null,
  );

  const sessions = sessionsByWs[currentWs] ?? mockSessionsFor(currentWs);
  // 侧栏按工作空间分组，所以给它所有工作空间的会话
  const allSessions = useMemo(
    () => [...workspaces.flatMap((w) => sessionsByWs[w.path] ?? mockSessionsFor(w.path)), ...DEV_STAGES].map(withDevAcct),
    [workspaces, sessionsByWs],
  );
  const current = useMemo(
    () => allSessions.find((s) => s.id === currentId) ?? pins.find((s) => s.id === currentId) ?? null,
    [allSessions, pins, currentId],
  );

  const updateSessions = (fn: (list: SessionSummary[]) => SessionSummary[]) =>
    setSessionsByWs((m) => ({ ...m, [currentWs]: fn(m[currentWs] ?? mockSessionsFor(currentWs)) }));

  const selectWorkspace = (path: string) => {
    setCurrentWs(path);
    setCurrentId(null);
  };

  const selectSession = (id: string) => {
    setCurrentId(id);
    if (id !== devFocus) setDevFocus(null);
    // 查看后清除蓝点
    updateSessions((l) => l.map((s) => (s.id === id && s.dot === 'unread' ? { ...s, dot: null } : s)));
  };

  // 置顶 / 删除 / 恢复 / 工作空间管理：dev 页全在本地模拟，不走网络
  const togglePin = (s: SessionSummary) =>
    setPins((l) => {
      if (s.pinned) return l.filter((x) => x.id !== s.id);
      // 与服务端一致：新手动置顶排在已有手动置顶之后、自动置顶之前
      const n = l.filter((x) => x.pinned === 'manual').length;
      return [...l.slice(0, n), { ...s, pinned: 'manual' as const }, ...l.slice(n)];
    });

  const deleteSessions = (ids: string[], excludeOrigins?: string[]) => {
    const rows = [...pins, ...allSessions.filter((s) => !pins.some((p) => p.id === s.id))];
    const chain = originChains(rows, { exclude: new Set(excludeOrigins) });
    const gone = new Map<string, SessionSummary>();
    for (const id of ids) {
      const root = rows.find((s) => s.id === id);
      if (!root) continue;
      const group = [root, ...chain(root)];
      if (!group.some(sessionIsRunning)) for (const s of group) gone.set(s.id, s);
    }
    setPins((l) => l.filter((x) => !gone.has(x.id)));
    setSessionsByWs((m) => {
      const next: Record<string, SessionSummary[]> = {};
      for (const [k, v] of Object.entries(m)) next[k] = v.filter((x) => !gone.has(x.id));
      return next;
    });
    const at = Date.now();
    setDeleted((l) => [...Array.from(gone.values(), (s) => ({
      id: s.id, cwd: s.cwd, title: s.title, origin: sessionOriginOf(s), deletedAt: at,
    })), ...l]);
    if (currentId && gone.has(currentId)) setCurrentId(null);
  };

  const deletedGroup = (ids: string[]) => {
    const chain = originChains(deleted, { ignoreRunning: true });
    return deleted.filter((d) => ids.includes(d.id)).flatMap((d) => [d, ...chain(d)]);
  };

  const restoreSessions = (ids: string[]) => {
    const restored = new Map(deletedGroup(ids).map((d) => [d.id, d]));
    setDeleted((l) => l.filter((x) => !restored.has(x.id)));
    setSessionsByWs((m) => {
      const next = { ...m };
      for (const d of restored.values()) {
        const base = next[d.cwd] ?? mockSessionsFor(d.cwd);
        const back: SessionSummary = {
          id: d.id, cwd: d.cwd, title: d.title, origin: d.origin, lastActiveAt: Date.now(), dot: null, pinned: null,
        };
        next[d.cwd] = [back, ...base];
      }
      return next;
    });
  };

  const purgeSessions = (ids: string[]) => {
    const gone = new Set(deletedGroup(ids).map((d) => d.id));
    setDeleted((l) => l.filter((x) => !gone.has(x.id)));
  };

  const moveWorkspaceTop = (path: string) =>
    setWorkspaces((l) => {
      const w = l.find((x) => x.path === path);
      return w ? [w, ...l.filter((x) => x.path !== path)] : l;
    });

  const removeWorkspace = (path: string) => {
    const rest = workspaces.filter((w) => w.path !== path);
    setWorkspaces(rest);
    if (path === currentWs && rest[0]) selectWorkspace(rest[0].path);
  };

  const openFolder = () => {
    const n = workspaces.length + 1;
    const ws: Workspace = { path: `E:\\demo\\folder-${n}`, name: `folder-${n}` };
    setWorkspaces((l) => [...l, ws]);
    selectWorkspace(ws.path);
  };

  // 标题栏账号按钮演示（常显，点击打开切换框）：?acct=switching 看「切换中 → 工作账号」
  const [devTerm, setDevTerm] = useState(false);
  const devAcctMode = new URLSearchParams(location.search).get('acct');
  const [devAcct, setDevAcct] = useState('b');
  const DEV_ACCTS: Record<string, string> = { a: '个人 Max', b: '团队 Pro', c: '工作账号', d: '备用' };
  const devAccount: HeaderAccountMark = {
    label: DEV_ACCTS[devAcct] ?? devAcct,
    switching: devAcctMode === 'switching' ? '工作账号' : null,
    onOpen: () => setDevSwitch(''),
  };
  const devRowAccount = {
    active: devAcct,
    labelOf: (id: string) => DEV_ACCTS[id] ?? id,
    onSwitch: (_s: SessionSummary) => setDevSwitch(''),
    onHandoff: (_s: SessionSummary) => setDevHandoff(true),
  };
  // 切换确认框演示：?swdlg=1 | low | running | stopped（low 预选「个人 Max」，stopped 带「立即执行」）；
  // 点标题栏账号按钮或会话行菜单「切换账号」也会打开（devSwitch 为空串 = 不预选）
  const devSwdlg = new URLSearchParams(location.search).get('swdlg');
  const [devSwitch, setDevSwitch] = useState<string | null>(devSwdlg ? (devSwdlg === 'low' ? 'a' : '') : null);
  // 交给新会话框演示：?handoff=1（第一次，无记忆）| saved（有记忆）| running（会话执行中，主按钮置灰）；点标题下方「交给新会话」也会打开
  const devHandoffQ = new URLSearchParams(location.search).get('handoff');
  const [devHandoff, setDevHandoff] = useState(!!devHandoffQ);
  const devQuota = (used5h: number, usedWeek: number): UsageInfo => ({
    at: Date.now(),
    limits: [
      { kind: 'session', percent: used5h, severity: used5h >= 90 ? 'critical' : used5h >= 70 ? 'warning' : 'normal', resetsAt: Date.now() + 2.2 * 3600_000 },
      { kind: 'weekly', percent: usedWeek, severity: usedWeek >= 90 ? 'critical' : usedWeek >= 70 ? 'warning' : 'normal', resetsAt: Date.now() + 3.5 * 86400_000 },
    ],
  });
  const rename = (title: string) => {
    if (!currentId) return;
    updateSessions((l) => l.map((s) => (s.id === currentId ? { ...s, title } : s)));
  };

  const refresh = () => {
    setLoading(true);
    setTimeout(() => {
      setUsage((u) => ({ ...(u ?? devUsage), at: Date.now() }));
      setLoading(false);
    }, 800);
  };

  const flip = (off: string[] | undefined, name: string, enabled: boolean) =>
    enabled ? (off ?? []).filter((n) => n !== name) : [...(off ?? []), name];
  const setSkillModes = (modes: Record<string, SkillMode>) =>
    setUsage((u) => (u ? { ...u, skills: u.skills?.map((s) => (s.name in modes ? { ...s, mode: modes[s.name]! } : s)) } : u));

  const compact = () => {
    setUsage((u) =>
      u
        ? {
            ...u,
            usedTokens: 12_000,
            percent: 6,
            untilAutocompact: 155_000,
            categories: u.categories.map((c) =>
              c.name === 'Messages' ? { ...c, tokens: 2_400, percent: 1.2 } : c.name === 'Free space' ? { ...c, tokens: 140_000, percent: 70 } : c,
            ),
          }
        : u,
    );
  };

  return (
    <SessionDetailContext.Provider value={mockSessionDetail}>
    <FilesContext.Provider value={devFiles}>
    <AppShell
      narrow={narrow}
      onDismiss={() => setDrawer(null)}
      sidebarCollapsed={narrow ? drawer !== 'left' : collapsed}
      onToggleSidebar={() => (narrow ? setDrawer('left') : setCollapsed((v) => !v))}
      onNewSession={() => setCurrentId(null)}
      newSessionDisabled={!!current?.skillOpt}
      contextCollapsed={narrow ? drawer !== 'right' : ctxCollapsed}
      onToggleContext={() => (narrow ? setDrawer('right') : setCtxCollapsed((v) => !v))}
      sidebar={
        <Sidebar
          workspaces={workspaces}
          sessions={allSessions}
          pinned={pins}
          deleted={deleted}
          currentSessionId={currentId}
          evolveFocusId={devFocus}
          account={signedIn ? mockAccount : null}
          onNewSession={() => setCurrentId(null)}
          onCollapse={() => (narrow ? setDrawer(null) : setCollapsed(true))}
          onSelectSession={selectSession}
          onTogglePin={togglePin}
          onDeleteSession={(s) => deleteSessions([s.id])}
          rowAccount={devRowAccount}
          onRestoreSession={(id) => restoreSessions([id])}
          onPurgeSession={(id) => purgeSessions([id])}
          onDeleteSessions={(_cwd, ids, excludeOrigins) => deleteSessions(ids, excludeOrigins)}
          onRestoreSessions={restoreSessions}
          onPurgeSessions={purgeSessions}
        />
      }
      header={
        <SessionHeader
          title={current ? current.title : null}
          cwd={currentWs}
          branch={mockNonGitPaths.includes(currentWs) ? null : 'main'}
          session={current}
          onRename={rename}
          terminalOpen={devTerm}
          onToggleTerminal={() => setDevTerm((v) => !v)}
          account={devAccount}
          onHandoff={() => setDevHandoff(true)}
        />
      }
      main={<>{devHandoff && (
        <HandoffDialog
          from={{ id: devAcct, label: devAccount.label }}
          accounts={[
            { id: 'b', label: '团队 Pro', quota: devQuota(97, 40) },
            { id: 'a', label: '个人 Max', quota: devQuota(42, 20) },
            { id: 'c', label: '工作账号', quota: devQuota(10, 34) },
            { id: 'e', label: 'API Key（按量）', quota: null },
            { id: 'd', label: '备用', disabled: true, note: '未登录' },
          ]}
          pref={devHandoffQ === 'saved'
            ? { organize: { account: 'a', model: 'claude-sonnet-4-6', effort: 'low' }, target: { account: 'c', model: 'claude-opus-4-8', effort: 'high' } }
            : devHandoffQ === 'agy' || devHandoffQ === 'empty'
              ? { organize: { account: 'a', model: 'claude-sonnet-4-6', effort: 'low' }, target: { account: 'g1', model: 'gemini-3-pro', effort: 'high', engine: 'agy' } }
              : null}
          session={{ model: 'claude-opus-4-8', effort: 'high' }}
          memory={{ c: { model: 'claude-sonnet-4-6', effort: 'high' } }}
          defaults={{ model: 'claude-opus-4-8', effort: 'medium' }}
          running={devHandoffQ === 'running'}
          sourceEngine="claude"
          targets={devHandoffQ === 'claude-only' ? undefined : {
            agy: {
              accounts: devHandoffQ === 'empty' ? [{ id: 'g1', label: 'me@gmail.com', disabled: true, note: '未登录' }] : [
                { id: 'g1', label: 'me@gmail.com', quota: [
                  { key: 'gemini:5h', label: '5h', percent: 30, severity: 'normal', resetsAt: Date.now() + 2 * 3600e3, group: 'Gemini' },
                  { key: 'claude:5h', label: '5h', percent: 70, severity: 'warning', resetsAt: Date.now() + 3 * 3600e3, group: 'Claude · GPT' },
                ] },
                { id: 'a', label: 'work@gmail.com', quota: [{ key: 'gemini:5h', label: '5h', percent: 100, severity: 'critical', resetsAt: Date.now() + 5400e3, group: 'Gemini' }] },
              ],
              models: { g1: { list: [{ value: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'medium', 'high'] }], map: null }, a: { list: [{ value: 'gemini-3-pro', displayName: 'Gemini 3 Pro', efforts: ['low', 'medium', 'high'] }], map: null } },
              defaults: { model: 'gemini-3-pro', effort: 'medium' },
            },
            codex: {
              accounts: [{ id: 'default', label: 'ChatGPT Plus', quota: [{ key: 'codex:primary', label: '5 小时', percent: 12, severity: 'normal', resetsAt: Date.now() + 4 * 3600e3 }] }],
              models: { default: { list: [{ value: 'gpt-5.5-codex', displayName: 'GPT-5.5 Codex', efforts: ['low', 'medium', 'high', 'xhigh'] }], map: null } },
              defaults: { model: 'gpt-5.5-codex', effort: 'high' },
            },
            pi: { accounts: null, defaults: { model: '', effort: 'medium' } },
          }}
          onConfirm={async () => { await new Promise((ok) => setTimeout(ok, 600)); }}
          onClose={() => setDevHandoff(false)}
        />
      )}
      {devSwitch !== null && (
        <SwitchAccountDialog
          from={{ id: devAcct, label: devAccount.label }}
          targets={[
            { id: 'b', label: '团队 Pro', quota: devQuota(42, 20) },
            { id: 'a', label: '个人 Max', quota: devQuota(97, 61) },
            { id: 'c', label: '工作账号', quota: devQuota(10, 34) },
            { id: 'f', label: '共享 Pro', quota: devQuota(0, 100) },
            { id: 'e', label: 'API Key（按量）', quota: null },
            { id: 'd', label: '备用', disabled: true, note: '未登录' },
          ].map((t) => ({ ...t, current: t.id === devAcct })).sort((x, y) => Number(y.current) - Number(x.current))}
          initial={devSwitch || null}
          running={devSwdlg === 'running' || devSwdlg === 'low'}
          stopped={devSwdlg === 'stopped'}
          memory={{ c: { model: 'claude-sonnet-4-6', effort: 'high' } }}
          defaults={{ model: 'claude-opus-4-8', effort: 'medium' }}
          contextTokens={128_400}
          recacheUsd={0.4815}
          onConfirm={async (r) => { await new Promise((ok) => setTimeout(ok, 600)); setDevAcct(r.account); }}
          onClose={() => setDevSwitch(null)}
        />
      )}
      {
        <div style={{ flex: 1, position: 'relative', display: 'grid', placeItems: 'center', color: 'var(--text-3)', fontSize: 'var(--fs-sm)', container: 'cz-main / inline-size' }}>
          <PinnedRail
            open={collapsed && !narrow}
            pinned={pins}
            workspaces={workspaces}
            currentSessionId={currentId}
            onSelectSession={selectSession}
          />
          <ChartRail
            open={ctxCollapsed && !narrow}
            usage={usage}
            cache={devCache}
            turns={devTurns}
            compactions={devCompactions}
            subCosts={devSubCosts}
            subagents={subagents.config}
            subagentAccounts={subagents.accounts}
            billing={devQuery.get('billing') === 'subscription' ? 'subscription' : 'api'}
            pricing={BUILTIN_PRICES}
          />
          <div style={{ textAlign: 'center', lineHeight: 2 }}>
            <div>会话流 + 输入框 占位</div>
            <div>点账户栏可切换「已登录 / 未登录」</div>
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              {/* 工作空间选择器真实位置在输入框左下角（仅新会话草稿）；这里单独摆一份方便调样式 */}
              <WorkspaceMenu
                workspaces={workspaces}
                currentWorkspace={currentWs}
                onSelectWorkspace={selectWorkspace}
                onOpenFolder={openFolder}
                onMoveToTop={moveWorkspaceTop}
                onRemove={removeWorkspace}
                onReveal={() => undefined}
              />
            </div>
            <button
              type="button"
              onClick={() => setUsage((u) => (u ? null : mockContextUsage))}
              style={{ background: 'var(--bg-elev)', border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', padding: '4px 12px', cursor: 'pointer' }}
            >
              切换上下文：{usage ? '有数据 → 空态' : '空态 → 有数据'}
            </button>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 6, marginTop: 10 }}>
              {(Object.keys(OVERLAY_DEMOS) as OverlayDemoKind[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setOverlayDemo(k)}
                  style={{ background: 'var(--bg-elev)', border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', padding: '4px 10px', cursor: 'pointer', color: 'var(--text-2)' }}
                >
                  子代理浮层：{OVERLAY_DEMOS[k].label}
                </button>
              ))}
            </div>
          </div>
        </div>
      }</>}
      context={
        <ContextPanel
          usage={usage}
          loading={loading}
          onRefresh={refresh}
          onCompact={compact}
          onCompactWindow={(w) => setUsage((u) => (u ? { ...u, compactWindow: w } : u))}
          onIdleCompact={(c) => setUsage((u) => (u ? { ...u, idleCompact: { ...(u.idleCompact ?? { enabled: true, minTokens: 50_000 }), ...c } } : u))}
          onCollapse={() => (narrow ? setDrawer(null) : setCtxCollapsed(true))}
          onJumpSkill={(name) => console.info('[dev] jump skill', name)}
          onMcpToggle={(server, enabled) =>
            setUsage((u) =>
              u ? { ...u, mcpServers: u.mcpServers?.map((s) => (s.name === server ? { ...s, status: enabled ? 'connected' : 'disabled' } : s)) } : u,
            )
          }
          tools={devTools}
          onToolToggle={(name, enabled) => setUsage((u) => (u ? { ...u, disabledTools: flip(u.disabledTools, name, enabled) } : u))}
          toolStats={stress ? { counts: { Bash: 123_456, Read: 8_921 }, skills: { impeccable: 1_234 }, sessions: 88, at: 0 } : null}
          cache={devCache}
          turns={devTurns}
          compactions={devCompactions}
          subCosts={devSubCosts}
          billing={devQuery.get('billing') === 'subscription' ? 'subscription' : 'api'}
          onOpenSubagent={(_turnId, toolUseId) => {
            const k = (Object.keys(OVERLAY_DEMOS) as OverlayDemoKind[]).find((x) => OVERLAY_DEMOS[x].run.toolUseId === toolUseId);
            if (k) setOverlayDemo(k);
          }}
          subagents={{
            state: subagents,
            onChange: (c: SubagentConfig) =>
              setSubagents((prev) => {
                const def = c.delegate.default;
                const defOk = !!def && prev.accounts.some((a) => a.backend === def.backend && a.id === def.accountId);
                return { ...prev, config: c, effective: c.mode === 'delegate' && defOk ? 'delegate' : 'native' };
              }),
            delegateModels: {
              'agy:agy-1': { list: devDelegate, error: null, loading: false },
              'codex:default': { list: devCodexDelegate, error: null, loading: false },
              'kirocli:kiro-1': { list: devKirocliDelegate, error: null, loading: false },
            },
            onLoadDelegateModels: () => undefined,
            onStartInNewSession: (text: string) => console.info('[dev] start in new session', text),
            sessionAgents: ['Explore', 'Plan', 'general-purpose', 'statusline-setup', 'fork'],
            onToggleAgent: (mode, name, enabled) =>
              setSubagents((prev) => {
                const cur = prev.disabledAgents ?? { native: [], delegate: [] };
                return { ...prev, disabledAgents: { ...cur, [mode]: flip(cur[mode], name, enabled) } };
              }),
            defaultOpen: !!subMode,
          }}
        />
      }
    />
    <SubagentOverlay
      run={overlayDemo ? OVERLAY_DEMOS[overlayDemo].run : null}
      onClose={() => setOverlayDemo(null)}
      subagents={{
        ...subagents.config,
        delegate: {
          ...subagents.config.delegate,
          agents: {
            ...subagents.config.delegate.agents,
            'general-purpose': { backend: 'codex', group: 'codex', model: 'gpt-5.3-codex', effort: 'high' },
          },
        },
      }}
      subagentAccounts={subagents.accounts}
      sessionBilling="subscription"
      pricing={BUILTIN_PRICES}
      delegates={overlayDemo && OVERLAY_DEMOS[overlayDemo].job ? [OVERLAY_DEMOS[overlayDemo].job!] : []}
      onDelegateStop={(id) => console.info('[dev] stop delegate', id)}
    />
    </FilesContext.Provider>
    </SessionDetailContext.Provider>
  );
}
