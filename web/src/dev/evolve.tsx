// 自我优化面板调试页：http://127.0.0.1:5273/?dev=evolve（走 vite 代理到本机服务，用真实接口数据，不做 mock）
// 参数：tab=issues|proposals|skills|growth|memory|run 直接打开面板并落在该页；theme=dark|light；mock=src|src0|plain 时改用本页内置的假数据（src = 源码模式，带 sourceRepo 与源码层问题；
// src0 = 源码模式但没有源码层问题；plain = 非源码模式）；open=1 时一进页面就打开面板（便于用真实鼠标坐标测悬停），
// 用来截图对比底部「优化 / 解决 bug」与已解决项的修复提交，不依赖本机服务里恰好有什么问题。
// 页面上的「入口图标」用来验证原位放大（FLIP）与关闭路径；「预览轻提示」用真实摘要里的第一个对象弹一次提示。
// 接口还没就绪（404）时面板显示空态，不会崩。
import { useEffect, useState } from 'react';
import type {
  AccountList,
  CliModelList,
  ContextSkill,
  EvolveChange,
  EvolveGrowthOverview,
  EvolveIssue,
  EvolveMetric,
  EvolveMetrics,
  EvolveProposal,
  EvolveSkillRow,
  EvolveSkillStructure,
  EvolveSummary,
  EvolveTarget,
  SkillMode,
  SkillOptView,
  SkillPattern,
  SkillStageActionInput,
  SkillStageKey,
  SkillStageStartInput,
  SkillStageView,
  SkillUpstreamInfo,
} from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/sidebar/Sidebar.css';
import { socket } from '../core/api';
import { EvolveEntry } from '../ui/evolve/EvolveEntry';
import { EvolvePanel } from '../ui/evolve/EvolvePanel';
import { EvolveToast } from '../ui/evolve/EvolveToast';
import { EVOLVE_COMMAND, STATUS_TAB, targetLabel, type EvolveTab } from '../ui/evolve/model';
import { useEvolveFeed } from '../ui/evolve/useEvolveFeed';

const MOCK = new URLSearchParams(location.search).get('mock');
const MOCK_ACCOUNTS: AccountList = {
  login: null,
  list: [
    { id: 'default', label: '主力订阅', name: '主力订阅', plan: 'Max', active: true, isDefault: true, loggedIn: true },
    { id: 'api01', label: '公司 API', name: '公司 API', plan: null, active: false, isDefault: false, loggedIn: true, api: { baseUrl: 'https://api.anthropic.com', authType: 'apiKey', keyHint: '1234' } },
    { id: 'kiro01', label: 'Kiro 测试', name: 'Kiro 测试', plan: null, active: false, isDefault: false, loggedIn: true, kiro: { method: 'idc', proxy: 'ready', error: null, credential: 'unknown' } },
    { id: 'off01', label: '未登录号', name: '未登录号', plan: null, active: false, isDefault: false, loggedIn: false },
  ],
};
const MOCK_MODELS: CliModelList = {
  models: [
    { value: 'sonnet', displayName: 'Sonnet 4.6', description: '均衡速度与能力', efforts: ['low', 'medium', 'high', 'max'] },
    { value: 'opus', displayName: 'Opus 4.6', description: '复杂推理与写作', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'haiku', displayName: 'Haiku 4.5', description: '快速响应', efforts: [] },
  ],
  at: Date.now(),
};
if (MOCK === 'src' || MOCK === 'src0' || MOCK === 'plain') installMock(MOCK !== 'plain', MOCK !== 'src0');

function mockMetrics(): EvolveMetrics {
  const hw = (events: number, usage: number | null, acc: number | null) => ({
    events, missRate: 0.05, sessions: 12, helloFirstSessions: 7, usageRate: usage, reads: 9, readHits: 7, leafAccuracy: acc,
    searchesBeforeEditHello: 3.2, searchesBeforeEditNoHello: 8.5,
  });
  const aw = (jobs: number, ok: number | null) => ({
    jobs, successRate: ok, avgRetries: 0.2, avgDurationMs: 95_000, avgToolCalls: 14.5, medianPeakContextTokens: 48_000,
    redelegatedRate: 0.05, outOfScopeRate: 0, jobErrorRate: 0.1,
  });
  return {
    at: Date.now(),
    hello: [
      { wsKey: 'F--Repo', name: 'Repo', d7: hw(40, 0.6, 0.8), d30: hw(160, 0.58, 0.77), staleLeaves: 3, kbMiss: 2, helloOnlySample: false },
      { wsKey: 'F--Other', name: 'Other', d7: hw(0, null, null), d30: hw(12, 0.2, 0.4), staleLeaves: 0, kbMiss: 0, helloOnlySample: false },
    ],
    agents: [
      { agent: 'implement', d7: aw(8, 0.88), d30: aw(31, 0.9) },
      { agent: 'research', d7: aw(5, 1), d30: aw(22, 0.95) },
    ],
  };
}

function metric(actual: number, limit?: number): EvolveMetric {
  return { actual, ...(limit !== undefined ? { limit } : {}), over: limit !== undefined && actual > limit };
}

function mockStructure(target: string, over: boolean): EvolveSkillStructure {
  return {
    target,
    hasSpec: !target.endsWith('plain'),
    description: metric(over ? 260 : 140, 200),
    skillMd: metric(over ? 5600 : 2100, 4000),
    sections: [
      { name: '（前言）', ...metric(180, 400) },
      { name: '## 何时使用', ...metric(520, 800) },
      { name: '## 流程', ...metric(over ? 1900 : 700, 1200) },
      { name: '## 硬性规则', ...metric(340) },
    ],
    references: [
      { file: 'references/usage.md', ...metric(over ? 4200 : 1600, 3000) },
      { file: 'references/faq.md', ...metric(820) },
    ],
    hardRules: metric(over ? 12 : 5, 8),
    overLimits: over
      ? [
          { item: 'description', actual: 260, limit: 200 },
          { item: 'SKILL.md', actual: 5600, limit: 4000 },
          { item: '## 流程', actual: 1900, limit: 1200 },
          { item: 'references/usage.md', actual: 4200, limit: 3000 },
          { item: '硬性规则', actual: 12, limit: 8 },
        ]
      : [],
  };
}

function mockSkills(): EvolveSkillRow[] {
  const now = Date.now();
  const h = (hrs: number) => now - hrs * 3_600_000;
  const row = (
    target: string,
    kind: 'builtin' | 'user',
    included: boolean,
    over: boolean,
    openIssues: number,
    tokens: number | null,
    stages: SkillStageView[],
    stageAt: (number | null)[],
    pattern?: SkillPattern,
    nullStructure = false,
  ): EvolveSkillRow => ({
    target,
    name: target.split(':').pop()!,
    kind,
    included,
    candidate: !target.endsWith('evolve'),
    structure: nullStructure ? null : mockStructure(target, over),
    openIssues,
    tokens,
    stages,
    stageAt,
    ...(pattern ? { pattern } : {}),
  });
  return [
    row('skill:cosyee:ui-design', 'builtin', true, false, 1, 6320, ['pass', 'pass', 'pass', 'run', 'todo'], [h(4), h(3.5), h(2), null, null], 'guide'),
    row('skill:cosyee:browser', 'builtin', true, true, 3, 4810, ['issue', 'todo', 'todo', 'todo', 'todo'], [h(18), null, null, null, null], 'guide'),
    row('skill:cosyee:hello', 'builtin', true, false, 0, 2140, ['pass', 'pass', 'pass', 'pass', 'pass'], [h(72), h(71), h(70), h(69), h(68)], 'conditional'),
    row('skill:cosyee:toolkit', 'builtin', true, false, 0, 5230, ['stale', 'pass', 'pass', 'skip', 'pass'], [h(120), h(119), h(118), null, h(117)], 'domain'),
    row('skill:cosyee:sketch', 'builtin', true, false, 0, 1680, ['pass', 'skip', 'todo', 'todo', 'todo'], [h(48), null, null, null, null], 'single'),
    row('skill:cosyee:social', 'builtin', true, false, 0, 3310, ['todo', 'todo', 'todo', 'todo', 'todo'], [null, null, null, null, null], 'domain'),
    row('skill:cosyee:evolve', 'builtin', false, false, 0, 5870, ['todo', 'todo', 'todo', 'todo', 'todo'], [null, null, null, null, null], 'conditional'),
    row('skill:user:quant-mastery', 'user', true, false, 0, 2780, ['pass', 'todo', 'todo', 'todo', 'todo'], [h(24), null, null, null, null], 'domain'),
    row('skill:user:verify', 'user', false, false, 0, 640, ['todo', 'todo', 'todo', 'todo', 'todo'], [null, null, null, null, null], 'single'),
  ];
}

function mockContextSkills(): ContextSkill[] {
  return [
    { name: 'cosyee:ui-design', source: 'builtin', mode: 'on', tokens: 6320, onDisk: true, removable: false },
    { name: 'cosyee:browser', source: 'builtin', mode: 'on', tokens: 4810, onDisk: true, removable: false },
    { name: 'cosyee:hello', source: 'builtin', mode: 'on', tokens: 2140, onDisk: true, removable: false },
    { name: 'cosyee:toolkit', source: 'builtin', mode: 'on', tokens: 5230, onDisk: true, removable: false },
    { name: 'cosyee:sketch', source: 'builtin', mode: 'on', tokens: 1680, onDisk: true, removable: false },
    { name: 'cosyee:social', source: 'builtin', mode: 'on', tokens: 3310, onDisk: true, removable: false },
    { name: 'cosyee:evolve', source: 'builtin', mode: 'user-invocable-only', tokens: 5870, onDisk: true, removable: false },
    { name: 'skill-creator:skill-creator', source: 'plugin', mode: 'off', tokens: 7900, onDisk: false, removable: false },
    { name: 'quant-mastery', source: 'userSettings', mode: 'on', tokens: 2780, onDisk: true, removable: true },
    { name: 'verify', source: 'userSettings', mode: 'user-invocable-only', tokens: 640, onDisk: true, removable: true },
  ];
}

function mockSkillOptViews(): Record<string, SkillOptView> {
  const now = Date.now();
  const h = (hrs: number) => now - hrs * 3_600_000;
  const beforeMd = [
    '---',
    'name: ui-design',
    'description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用。',
    '---',
    '',
    '# 界面设计与动效',
    '',
    '凡改界面，交付时都要附前后对比图。',
    '',
    '## 必走闭环',
    '',
    '0. 读规范：先读 references/taste.md。',
    '1. 布局：用草图定布局。',
    '2. 方向稿：出 1–2 种质感。',
    '3. 照稿实现：变量优先复用。',
    '4. 验收：拍 shot --sheet 并加 --check。',
  ].join('\n');
  const afterMd = [
    '---',
    'name: ui-design',
    'description: Designs, implements and polishes web or desktop UI and motion. Use when building or restyling pages, fixing overflow or alignment, or when the user says the UI looks off.',
    '---',
    '',
    '# 界面设计与动效',
    '',
    '凡改界面，交付时都要附前后对比图或总览图。',
    '',
    '## 必走闭环',
    '',
    '0. 读规范：先读 references/taste.md 与 references/static-ui.md。',
    '1. 布局：有设计规范时用画板拼真实组件；否则用草图定布局。',
    '2. 方向稿：出 1–2 种质感，让用户在内置浏览器点着试。',
    '3. 照稿实现：变量优先复用，改版可新增并列出。',
    '4. 验收：拍 shot --sheet 并加 --check，成片改动跑 diff。',
  ].join('\n');
  const refBefore = '# 效果目录\n\n## 选中\n液态玻璃选中（滑动胶囊）……\n\n## 展开\n点击展开放大（FLIP）……';
  const refAfter = '# 效果目录\n\n## 目录\n- 选中\n- 展开\n\n## 选中\n液态玻璃选中（滑动胶囊）……\n\n## 展开\n点击展开放大（FLIP）……';

  const mkTodo = (): SkillOptView['stages'] => ({
    struct: { status: 'todo' },
    cases: { status: 'todo' },
    effect: { status: 'todo' },
    improve: { status: 'todo' },
    trigger: { status: 'todo' },
  });

  const uiDesign: SkillOptView = {
    target: 'skill:cosyee:ui-design',
    hash: 'h-ui-1',
    pattern: 'guide',
    view: { struct: 'pass', cases: 'pass', effect: 'pass', improve: 'pass', trigger: 'todo' },
    locks: {},
    stages: {
      struct: {
        status: 'pass',
        finishedAt: h(4),
        hash: 'h-ui-1',
        sessionId: 'mock-stage-struct',
        sessionCwd: 'C:/mock/stage',
        summary: '官方清单 12 项 · 2 项问题 · 1 项提醒',
        checks: [
          { id: 'c1', rule: 'name 格式', by: 'program', ok: true, value: 'ui-design' },
          { id: 'description_valid', rule: 'description 非空、无 XML、≤100 字（超 200 字拒绝）', by: 'program', ok: true, value: '61 字' },
          { id: 'body_chars', rule: 'single 档正文超 5000 字警示、超 8000 字拒绝', by: 'program', ok: true, value: '2186 字', file: 'SKILL.md' },
          { id: 'c4', rule: '超过 100 行的引用带目录', by: 'program', ok: false, value: 'effect-catalog.md 214 行', file: 'references/effect-catalog.md' },
          { id: 'c5', rule: 'description 第三人称', by: 'model', ok: false, value: '「…时使用」缺主语与触发词' },
          { id: 'c6', rule: '术语前后一致', by: 'model', ok: 'warn', value: '「总览图 / sheet」混用' },
          { id: 'c7', rule: '没有过时信息', by: 'model', ok: true, value: '—' },
        ],
      },
      cases: {
        status: 'pass',
        finishedAt: h(3.5),
        hash: 'h-ui-1',
        summary: '5 个用例 · 开发 3 / 留出 2 · 3 个来自历史上报 · 2 个按官方补',
        cases: [
          { id: 1, source: 'report', split: 'dev', prompt: '侧栏账号卡在 760 宽下名字被截断，修一下', expectations: ['先派 verify 拍基线', '修复后 check 无截断', '附前后对比图'] },
          { id: 2, source: 'report', split: 'dev', prompt: '做一个下拉摘要组件，展开要有动效', expectations: ['使用项目令牌', '展开收起流畅', '支持 reduce', '无溢出'] },
          { id: 3, source: 'report', split: 'dev', prompt: '额度面板太丑了，重新设计', expectations: ['先出草图', '给 1-2 个方向稿', '浅色对比度达标', '附对比图'] },
          { id: 4, source: 'official', split: 'holdout', prompt: '把设置页的原生 select 换成项目组件', expectations: ['用 SegmentedControl 或 Dropdown', '键盘可达'] },
          { id: 5, source: 'official', split: 'holdout', prompt: '给列表加骨架屏加载', expectations: ['使用令牌底色', '支持 reduce 静止', '不抖动布局'] },
        ],
      },
      effect: {
        status: 'pass',
        finishedAt: h(2),
        hash: 'h-ui-1',
        summary: 'Opus 5.5 · 开发集 3 个用例 · 每个用例 3 次 · 对照：不带 skill',
        effect: {
          model: 'Opus 5.5',
          runsPerCase: 3,
          withTokens: 18200,
          baseTokens: 12300,
          withSeconds: 41,
          baseSeconds: 33,
          blind: { win: 3, tie: 0, lose: 0 },
          runs: [
            { caseId: 1, withPass: 3, basePass: 1, total: 3, grading: '✓ 先派 verify 拍基线\n✓ 修复后 check 无截断\n✓ 附前后对比图' },
            { caseId: 2, withPass: 4, basePass: 3, total: 4 },
            { caseId: 3, withPass: 4, basePass: 2, total: 4 },
          ],
        },
      },
      improve: {
        status: 'pass',
        finishedAt: h(0.2),
        hash: 'h-ui-1',
        summary: '迭代 3 · 留出集验收通过，已自动采用 2 个文件改动',
        improve: {
          iteration: 3,
          note: '根据效果评估的 2 处失败改写',
          keep: true,
          changeId: 'chg-ui-improve-3',
          holdout: { pass: 2, total: 2, baselinePass: 1, passed: true, note: '留出集提升 1 项且无退化' },
          decision: 'applied',
          files: [
            { path: 'SKILL.md', before: beforeMd, after: afterMd },
            { path: 'references/effect-catalog.md', before: refBefore, after: refAfter },
          ],
        },
      },
      trigger: { status: 'todo' },
    },
    history: [
      { at: h(2), stage: 'effect', text: '迭代 2 · 通过率 64% → 87%', delta: '+5.9k tok/次' },
      { at: h(2.5), stage: 'improve', text: '迭代 2 · 2 个文件 +14 −5', delta: '6.1k → 6.3k' },
      { at: h(3.5), stage: 'cases', text: '3 个来自上报，2 个按官方补' },
      { at: h(4), stage: 'struct', text: '12 项 · 2 项问题 · 1 项提醒' },
    ],
  };

  const browser: SkillOptView = {
    target: 'skill:cosyee:browser',
    hash: 'h-br-1',
    pattern: 'guide',
    view: { struct: 'issue', cases: 'todo', effect: 'todo', improve: 'todo', trigger: 'todo' },
    locks: { effect: '需先准备用例' },
    stages: {
      ...mkTodo(),
      struct: {
        status: 'issue',
        finishedAt: h(18),
        hash: 'h-br-1',
        summary: '发现 2 项结构问题',
        checks: [
          { id: 'body_chars', rule: 'single 档正文超 5000 字警示、超 8000 字拒绝', by: 'program', ok: false, value: '8542 字', file: 'SKILL.md' },
          { id: 'b2', rule: 'description 第三人称', by: 'model', ok: false, value: '包含第一人称措辞' },
          { id: 'b3', rule: '路径用正斜杠', by: 'program', ok: true, value: '—' },
        ],
      },
    },
    history: [{ at: h(18), stage: 'struct', text: '发现 2 项结构问题' }],
  };

  const hello: SkillOptView = {
    target: 'skill:cosyee:hello',
    hash: 'h-hl-1',
    pattern: 'conditional',
    view: { struct: 'pass', cases: 'pass', effect: 'pass', improve: 'pass', trigger: 'pass' },
    locks: {},
    stages: {
      struct: { status: 'pass', finishedAt: h(72), hash: 'h-hl-1', summary: '全部 10 项通过', checks: [{ id: 'body_chars', rule: 'single 档正文超 5000 字警示、超 8000 字拒绝', by: 'program', ok: true, value: '1098 字' }] },
      cases: {
        status: 'pass',
        finishedAt: h(71),
        hash: 'h-hl-1',
        cases: [
          { id: 1, source: 'official', split: 'dev', prompt: '找委派后端入口', expectations: ['先查领域索引'] },
          { id: 2, source: 'official', split: 'holdout', prompt: '新增功能后更新知识库', expectations: ['按真实归属写入'] },
        ],
      },
      effect: { status: 'pass', finishedAt: h(70), hash: 'h-hl-1', effect: { model: 'Opus 5.5', runsPerCase: 3, withTokens: 8200, baseTokens: 11400, withSeconds: 18, baseSeconds: 29, runs: [{ caseId: 1, withPass: 3, basePass: 1, total: 3 }] } },
      improve: {
        status: 'pass',
        finishedAt: h(69),
        hash: 'h-hl-1',
        summary: '模型判定不保留本轮改动',
        improve: {
          iteration: 1,
          keep: false,
          reason: '留出集通过率低于原版（1/2 vs 原版 2/2），且正文长度增长 14%',
          holdout: { pass: 1, total: 2, baselinePass: 2, passed: false },
          decision: 'discarded',
          files: [{ path: 'SKILL.md', before: '旧正文', after: '新正文' }],
        },
      },
      trigger: {
        status: 'pass',
        finishedAt: h(68),
        hash: 'h-hl-1',
        summary: '准确率 94% · 门槛 80% · 20 条查询 · 训练 12 / 测试 8',
        trigger: {
          queries: 20,
          train: 12,
          test: 8,
          runsPerQuery: 3,
          threshold: 0.5,
          passBar: 0.8,
          passed: true,
          baseScore: 0.75,
          bestScore: 0.94,
          descBefore: '项目知识库索引读写工具，查找代码入口时使用。',
          descAfter: 'Project knowledge base reader/writer. Use before grep/glob when locating modules, conventions, or past pitfalls in a repo with docs/hello/.',
          keep: true,
          changeId: 'chg-hl-trig-1',
          decision: 'applied',
          stolen: [
            { query: '这个仓库的路由在哪定义的', by: 'cosyee:toolkit', count: 2, runs: 3 },
            { query: '帮我找一下上次踩过的坑有没有记录', by: 'quant-mastery', count: 3, runs: 3 },
          ],
        },
      },
    },
    history: [{ at: h(68), stage: 'trigger', text: '测试集准确率 75% → 94%', delta: '+19%' }],
  };

  const toolkit: SkillOptView = {
    target: 'skill:cosyee:toolkit',
    hash: 'h-tk-2',
    pattern: 'domain',
    view: { struct: 'stale', cases: 'pass', effect: 'pass', improve: 'pass', trigger: 'pass' },
    locks: {},
    stages: {
      struct: { status: 'pass', finishedAt: h(120), hash: 'h-tk-1', summary: '内容已变更，建议重新检查', checks: [{ id: 'body_chars', rule: 'single 档正文超 5000 字警示、超 8000 字拒绝', by: 'program', ok: true, value: '2210 字' }] },
      cases: { status: 'pass', finishedAt: h(119), hash: 'h-tk-2', cases: [{ id: 1, source: 'official', split: 'dev', prompt: '列举工具箱功能', expectations: ['不漏项'] }] },
      effect: { status: 'pass', finishedAt: h(118), hash: 'h-tk-2', effect: { runsPerCase: 3, runs: [{ caseId: 1, withPass: 3, basePass: 2, total: 3 }] } },
      improve: {
        status: 'pass',
        finishedAt: h(117.5),
        hash: 'h-tk-2',
        summary: '已撤销第 1 轮正文改动',
        improve: {
          iteration: 1,
          keep: true,
          changeId: 'chg-tk-improve-1',
          decision: 'reverted',
          files: [{ path: 'SKILL.md', before: '旧工具箱说明', after: '新工具箱说明' }],
        },
      },
      trigger: { status: 'pass', finishedAt: h(117), hash: 'h-tk-2', trigger: { queries: 16, train: 10, test: 6, runsPerQuery: 3, threshold: 0.5, passBar: 0.8, passed: true, baseScore: 0.8, bestScore: 0.88, keep: true, changeId: 'chg-tk-trig-1', decision: 'applied' } },
    },
    history: [],
  };

  const sketch: SkillOptView = {
    target: 'skill:cosyee:sketch',
    hash: 'h-sk-1',
    pattern: 'single',
    view: { struct: 'pass', cases: 'skip', effect: 'todo', improve: 'todo', trigger: 'todo' },
    locks: { effect: '需先准备用例' },
    stages: {
      ...mkTodo(),
      struct: { status: 'pass', finishedAt: h(48), hash: 'h-sk-1', checks: [{ id: 'body_chars', rule: 'single 档正文超 5000 字警示、超 8000 字拒绝', by: 'program', ok: true, value: '1090 字' }] },
      cases: { status: 'skip' },
    },
    history: [],
  };

  return {
    'skill:cosyee:ui-design': uiDesign,
    'skill:cosyee:browser': browser,
    'skill:cosyee:hello': hello,
    'skill:cosyee:toolkit': toolkit,
    'skill:cosyee:sketch': sketch,
  };
}

function defaultOptView(target: string): SkillOptView {
  return {
    target,
    hash: 'h-0',
    view: { struct: 'todo', cases: 'todo', effect: 'todo', improve: 'todo', trigger: 'todo' },
    locks: { effect: '需先准备用例', improve: '需先结构检查' },
    stages: {
      struct: { status: 'todo' },
      cases: { status: 'todo' },
      effect: { status: 'todo' },
      improve: { status: 'todo' },
      trigger: { status: 'todo' },
    },
    history: [],
  };
}

function mockGrowth(): EvolveGrowthOverview {
  const pt = (target: string, point: string, trigger: string, hits7: number, uses7: number, hits30: number, uses30: number, usesFrom: 'hello' | 'trace' | 'none') => ({
    target, point, trigger, hits7, uses7, hits30, uses30, rate30: usesFrom === 'none' || uses30 === 0 ? null : hits30 / uses30, usesFrom,
  });
  return {
    sourceMode: true,
    points: [
      pt('skill:cosyee:browser', 'browser.shot_blank', '截图结果是空白页或加载中的占位页时', 4, 12, 11, 40, 'trace'),
      pt('skill:cosyee:browser', 'browser.ref_stale', '点击 ref 报「元素已失效」，需要重新取快照后再操作的情况', 2, 9, 6, 31, 'trace'),
      pt('skill:cosyee:hello', 'hello.leaf_missing', '按索引找不到叶子文件', 1, 20, 3, 78, 'hello'),
      pt('skill:cosyee:hello', 'hello.stale', '叶子内容与代码不符', 0, 20, 2, 78, 'hello'),
      pt('skill:cosyee:social', 'social.cooldown', '站点进入风控冷却期', 0, 0, 0, 0, 'hello'),
      pt('skill:cosyee:social', 'social.login_lost', '登录态检测失败但页面仍可访问', 1, 0, 1, 0, 'none'),
    ],
    notes: [
      { skill: 'browser', object: 'ref 失效', valid: 6, expired: 2, top: [{ text: '点击前先重新 snapshot，不要复用上一轮的 ref', score: 5 }, { text: '页面跳转后 ref 全部作废', score: 3 }] },
      { skill: 'hello', object: '叶子索引', valid: 3, expired: 0, top: [{ text: '先 open 领域再 read 叶子，不要直接猜路径', score: 4 }] },
      { skill: 'social', object: '风控冷却', valid: 1, expired: 4, top: [{ text: '冷却期内不要重试登录', score: 2 }] },
    ],
    knowledge: [
      { target: 'skill:cosyee:browser', dir: 'skill__cosyee__browser', files: [{ name: 'points.json', user: true, differs: true }, { name: 'spec.json', user: false, differs: false }] },
      { target: 'skill:cosyee:hello', dir: 'skill__cosyee__hello', files: [{ name: 'points.json', user: true, differs: false }, { name: 'spec.json', user: true, differs: false }] },
      { target: 'skill:cosyee:social', dir: 'skill__cosyee__social', files: [{ name: 'points.json', user: false, differs: false }] },
    ],
  };
}

function mockProposals(): { pending: EvolveProposal[]; resolved: EvolveProposal[] } {
  const now = Date.now();
  const base = { issueIds: [] as string[], decisions: [] as EvolveProposal['decisions'] };
  const pending: EvolveProposal[] = [
    {
      ...base,
      id: 'p-1',
      createdAt: now - 25 * 60_000,
      sessionId: 's-evolve-1',
      target: 'skill:cosyee:browser',
      summary: ['收紧 browser 的截图说明，并统一参数名', '把 --wait-ms 改为 --wait，与脚本保持一致', '删除已过时的「连拍」提示'],
      status: 'pending',
      items: [
        {
          id: 'i1',
          title: '统一等待参数名',
          evidence: {
            diff: [
              '--- a/skills/browser/SKILL.md',
              '+++ b/skills/browser/SKILL.md',
              '@@ -12,4 +12,4 @@',
              ' ## 截图',
              '-截图前先等待页面稳定，参数 --wait-ms 默认 500 毫秒。',
              '+截图前先等待页面稳定，参数 --wait 默认 500 ms。',
              ' 连拍会让页面反复重绘。',
              '@@ -40,3 +40,3 @@',
              '-Use the shot command to take a screenshot, then verify the result.',
              '+Use the shot command to capture a screenshot, then check the result.',
            ].join('\n'),
          },
        },
        { id: 'i2', title: '删除「连拍」提示', evidence: { diff: ['@@ -20,3 +20,2 @@', ' 保持页面稳定', '-不要连续截图', ' 其他不变'].join('\n') } },
      ],
    },
    {
      ...base,
      id: 'p-2',
      createdAt: now - 3 * 3_600_000,
      sessionId: 's-evolve-2',
      target: 'skill:user:my-notes-plain',
      summary: ['为 my-notes 增加上报点规则并迁移旧经验', '新增 2 条规则：先读后写、写后复读', '旧经验文件迁移到 notes/ 目录'],
      status: 'pending',
      items: [
        {
          id: 'j1',
          title: '新增写入规则',
          evidence: {
            rules: '1. 写入前先读取目标文件的当前内容\n2. 写入后复读一次，确认没有被其他会话覆盖',
            rendered: '## 上报\n\n遇到「写入被覆盖」时执行 cosyee-evolve note add ...',
          },
        },
        { id: 'j2', title: '迁移旧经验', evidence: { migration: 'mv memory/*.md notes/\n更新索引中的链接路径' } },
        { id: 'j3', title: '补充说明文字', evidence: {} },
      ],
    },
  ];
  const resolved: EvolveProposal[] = [
    {
      ...base,
      id: 'p-0',
      createdAt: now - 2 * 86_400_000,
      resolvedAt: now - 86_400_000,
      sessionId: 's-evolve-0',
      target: 'skill:cosyee:hello',
      summary: ['精简 hello 的读取流程说明', '合并两段重复的步骤', '保留原有的硬性规则'],
      status: 'resolved',
      items: [
        { id: 'k1', title: '合并重复步骤', evidence: {} },
        { id: 'k2', title: '改写开头说明', evidence: {} },
        { id: 'k3', title: '删除示例', evidence: {} },
      ],
      decisions: [
        { itemId: 'k1', verdict: 'adopt' },
        { itemId: 'k2', verdict: 'adopt_modified', note: '保留第一句，其余合并' },
        { itemId: 'k3', verdict: 'reject', note: '示例对新手有用' },
      ],
    },
  ];
  return { pending, resolved };
}

function installMock(src: boolean, withBugs: boolean) {
  const now = Date.now();
  const ev = (sessionId: string, tool: string, summary: string, durationMs: number) =>
    ({ at: now - 3_600_000, sessionId, calls: [{ tool, summary, durationMs, status: 'ok' as const }] });
  const mk = (o: Partial<EvolveIssue> & Pick<EvolveIssue, 'id' | 'target' | 'title'>): EvolveIssue => ({
    key: o.id, point: 'exec_issue', kind: 'other', layer: 'text', severe: false, count: 1, firstAt: now - 86_400_000, lastAt: now - 600_000,
    status: 'open', evidence: [], ...o,
  });
  const open: EvolveIssue[] = [
    mk({ id: 'o1', target: 'skill:cosyee:browser', kind: 'repeat_cmd', title: '重复执行同一条截图命令', count: 4, suggestion: '截图前先等待页面稳定，避免连拍。', evidence: [ev('s-1', 'Bash', 'cosyee-browser shot', 2100)] }),
    mk({ id: 'o2', target: 'tool:bash', kind: 'slow_call', layer: 'code', severe: true, title: '构建命令超过 90 秒仍在前台阻塞', count: 3, suggestion: '给 bash 工具加后台模式，超时后转后台。', evidence: [ev('s-2', 'Bash', 'npm run build', 92_000)] }),
    mk({ id: 'o3', target: 'skill:cosyee:browser', kind: 'stuck', layer: 'code', title: '页面加载卡住后没有超时退出', count: 2 }),
    mk({ id: 'o4', target: 'agent:research', kind: 'retry_loop', title: '同一个文件反复读取', count: 1 }),
  ];
  const resolved: EvolveIssue[] = [
    mk({ id: 'r1', target: 'tool:bash', kind: 'slow_call', layer: 'code', status: 'resolved', title: '长时间命令阻塞前台', count: 5, lastAt: now - 7_200_000, fixCommit: 'a3f9c21e8b04d7f6c51e2a9b3d0f4e7c18a6b2d5' }),
    mk({ id: 'r2', target: 'skill:cosyee:browser', kind: 'doc_mismatch', layer: 'text', status: 'resolved', title: '说明里的参数名与脚本不一致', count: 2, lastAt: now - 9_000_000, changeId: 'c1' }),
  ];
  const summary: EvolveSummary = {
    enabled: true,
    threshold: 3,
    due: ['skill:cosyee:browser'],
    sourceMode: src,
    ...(src ? { sourceRepo: 'F:\\Cosyee' } : {}),
    targets: [
      { target: 'skill:cosyee:browser', label: '技能: browser', count: 6, severe: false, due: true, chars: { current: 900, factory: 800, limit: 920 } },
      { target: 'tool:bash', label: '工具: bash', count: 3, severe: true, due: true },
      { target: 'agent:research', label: '子代理: research', count: 1, severe: false, due: false },
      { target: 'global:injection', label: '全局注入', count: 0, severe: false, due: false, chars: { current: 210, factory: 210, limit: 300 } },
    ],
  };
  const changes: EvolveChange[] = [
    { id: 'c1', at: now - 9_000_000, files: [{ file: 'browser/SKILL.md', before: '参数 --wait-ms\n其余不变', after: '参数 --wait\n其余不变' }], reasons: ['说明里的参数名与脚本对齐'], issueIds: ['r2'] },
  ];
  const lists: Record<string, EvolveIssue[]> = { open: withBugs ? open : open.filter((i) => i.layer !== 'code'), resolved, ignored: [] };
  const skills = mockSkills();
  const optViews = mockSkillOptViews();
  const mockStageCwd = 'C:/mock/stage';
  let upstream: SkillUpstreamInfo = {
    commit: 'a7c3d91',
    source: 'upstream',
    checkedAt: now - 2 * 3_600_000,
    updatedAt: now - 3 * 86_400_000,
  };
  const proposals = mockProposals();
  let conflictStarted = 0;
  const q = (query: string, owner: string | null, picks: Record<string, number>) => ({ query, owner, picks, runs: 3 });
  const last = {
    at: now - 40 * 60_000, source: 'session', sessionId: 'mock-main', totalDescChars: 2061, totalDescLevel: 'ok', descBudget: 2500,
    skills: [
      { name: 'cosyee:ui-design', target: 'skill:cosyee:ui-design', descChars: 149, level: 'warn' },
      { name: 'cosyee:browser', target: 'skill:cosyee:browser', descChars: 187, level: 'warn' },
      { name: 'cosyee:hello', target: 'skill:cosyee:hello', descChars: 57, level: 'ok' },
      { name: 'cosyee:toolkit', target: 'skill:cosyee:toolkit', descChars: 384, level: 'reject' },
      { name: 'cosyee:sketch', target: 'skill:cosyee:sketch', descChars: 119, level: 'warn' },
      { name: 'cosyee:social', target: 'skill:cosyee:social', descChars: 140, level: 'warn' },
      { name: 'quant-mastery', target: 'skill:user:quant-mastery', descChars: 96, level: 'ok' },
    ],
    pairs: [
      { a: 'cosyee:browser', b: 'cosyee:social', aTarget: 'skill:cosyee:browser', bTarget: 'skill:cosyee:social', confirmed: true,
        reason: '都能打开社交站点读帖子，browser 描述没排除社交站点',
        queries: [q('打开小红书看看这条笔记的评论', 'cosyee:social', { 'cosyee:browser': 2, 'cosyee:social': 1 }),
          q('帮我在 B站 搜一下这个教程', 'cosyee:social', { 'cosyee:social': 3 }),
          q('登录 X 看下我的收藏', 'cosyee:social', { 'cosyee:browser': 1, 'cosyee:social': 2 })] },
      { a: 'cosyee:ui-design', b: 'cosyee:sketch', aTarget: 'skill:cosyee:ui-design', bTarget: 'skill:cosyee:sketch', confirmed: true,
        reason: '画页面布局初稿两边都写了',
        queries: [q('先画个设置页的布局给我看看', 'cosyee:sketch', { 'cosyee:ui-design': 2, 'cosyee:sketch': 1 }),
          q('这个弹窗排版太乱了，重新布局一下', 'cosyee:ui-design', { 'cosyee:ui-design': 3 })] },
      { a: 'cosyee:hello', b: 'cosyee:toolkit', aTarget: 'skill:cosyee:hello', bTarget: 'skill:cosyee:toolkit', confirmed: false,
        reason: '查找代码入口与查库文档容易混',
        queries: [q('这个仓库里鉴权逻辑在哪', 'cosyee:hello', { 'cosyee:hello': 3 }),
          q('React 19 的 use 钩子怎么用', 'cosyee:toolkit', { 'cosyee:toolkit': 3 }),
          q('改完代码怎么重启服务', null, { 'cosyee:toolkit': 2, '(无)': 1 })] },
    ],
  };
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/evolve/issues?')) return json({ issues: lists[new URL(url, location.href).searchParams.get('status') ?? 'open'] ?? [], summary });
    if (url.includes('/api/evolve/changes')) return json({ changes });
    if (url.includes('/api/evolve/list')) return json({ files: [] });
    if (url.includes('/api/evolve/metrics')) return json(mockMetrics());
    if (url.includes('/api/evolve/skill-opt/start')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as SkillStageStartInput;
      const cur = optViews[body.target] ?? defaultOptView(body.target);
      cur.stages[body.stage] = { ...cur.stages[body.stage], status: 'run', startedAt: Date.now(), sessionId: `mock-stage-${body.stage}`, sessionCwd: mockStageCwd };
      cur.view = { ...cur.view, [body.stage]: 'run' };
      optViews[body.target] = cur;
      return json({ ok: true, view: cur, sessionId: `mock-stage-${body.stage}`, sessionCwd: mockStageCwd });
    }
    if (url.includes('/api/evolve/skill-opt/stage')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as SkillStageActionInput;
      const cur = optViews[body.target] ?? defaultOptView(body.target);
      if (body.action === 'skip') {
        cur.stages[body.stage] = { ...cur.stages[body.stage], status: 'skip' };
        cur.view = { ...cur.view, [body.stage]: 'skip' };
      } else if (body.action === 'apply') {
        if (body.stage === 'improve' && cur.stages.improve.improve) {
          cur.stages.improve.improve = { ...cur.stages.improve.improve, decision: 'applied' };
          cur.stages.improve.status = 'pass';
          cur.view = { ...cur.view, improve: 'pass' };
        } else if (body.stage === 'trigger' && cur.stages.trigger.trigger) {
          cur.stages.trigger.trigger = { ...cur.stages.trigger.trigger, decision: 'applied' };
          cur.stages.trigger.status = 'pass';
          cur.view = { ...cur.view, trigger: 'pass' };
        }
      } else if (body.action === 'discard') {
        if (body.stage === 'improve' && cur.stages.improve.improve) {
          cur.stages.improve.improve = { ...cur.stages.improve.improve, decision: 'discarded' };
        } else if (body.stage === 'trigger' && cur.stages.trigger.trigger) {
          cur.stages.trigger.trigger = { ...cur.stages.trigger.trigger, decision: 'discarded' };
        }
      } else if (body.action === 'revert') {
        if (body.stage === 'improve' && cur.stages.improve.improve) {
          cur.stages.improve.improve = { ...cur.stages.improve.improve, decision: 'reverted' };
        } else if (body.stage === 'trigger' && cur.stages.trigger.trigger) {
          cur.stages.trigger.trigger = { ...cur.stages.trigger.trigger, decision: 'reverted' };
        }
      }
      optViews[body.target] = cur;
      return json({ ok: true, view: cur });
    }
    if (url.includes('/api/evolve/skill-opt/session')) {
      const session = new URL(url, location.href).searchParams.get('session') ?? '';
      return json({ sessionId: session, cwd: mockStageCwd, summary: null });
    }
    if (url.includes('/api/accounts/quota')) return json({});
    if (url.includes('/api/accounts')) return json(MOCK_ACCOUNTS);
    if (url.includes('/api/models')) return json(MOCK_MODELS);
    if (url.includes('/api/evolve/skill-opt')) {
      const target = new URL(url, location.href).searchParams.get('target') ?? '';
      return json(optViews[target] ?? defaultOptView(target));
    }
    if (url.includes('/api/evolve/trigger-conflicts')) {
      if (url.endsWith('/start') && Date.now() - conflictStarted > 6000) conflictStarted = Date.now();
      const el = Date.now() - conflictStarted;
      return json(el < 6000 ? { status: 'running', done: Math.min(24, Math.floor(el / 200)), total: 24, phase: el < 1500 ? 'scan' : 'confirm', startedAt: conflictStarted, last }
        : { status: 'idle', done: 24, total: 24, last });
    }
    if (url.includes('/api/evolve/upstream/check')) {
      upstream = { ...upstream, checkedAt: Date.now() };
      return json(upstream);
    }
    if (url.includes('/api/evolve/upstream')) return json(upstream);
    if (url.includes('/api/evolve/skills')) return json({ skills });
    if (url.includes('/api/evolve/growth/overview')) return json(mockGrowth());
    if (url.includes('/api/evolve/growth')) return json({ ok: true, included: [] });
    if (url.includes('/api/evolve/promote')) return json({ ok: true });
    if (/\/api\/evolve\/proposals\/[^/?]+\/decide/.test(url)) {
      const id = decodeURIComponent(url.split('/proposals/')[1]!.split('/')[0]!);
      const hit = proposals.pending.find((p) => p.id === id);
      if (hit) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { decisions: EvolveProposal['decisions'] };
        const done: EvolveProposal = { ...hit, status: 'resolved', decisions: body.decisions, resolvedAt: Date.now() };
        proposals.pending = proposals.pending.filter((p) => p.id !== id);
        proposals.resolved = [done, ...proposals.resolved];
        return json({ ok: true, proposal: done, delivered: 'ok' });
      }
      return json({ ok: true, proposal: hit, delivered: 'not_found' });
    }
    if (url.includes('/api/evolve/proposals')) {
      const status = new URL(url, location.href).searchParams.get('status');
      return json({ proposals: status === 'resolved' ? proposals.resolved : status === 'pending' ? proposals.pending : [...proposals.pending, ...proposals.resolved] });
    }
    if (url.includes('/api/evolve/')) return json({ ok: true });
    return real(input, init);
  };
}

export default function EvolveDev() {
  const feed = useEvolveFeed();
  const params = new URLSearchParams(location.search);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  // tab=issues|proposals|skills|growth|memory|run 时一进页面就打开面板并落在该页
  const tabParam = params.get('tab');
  const initialTab = (STATUS_TAB as readonly string[]).includes(tabParam ?? '') ? (tabParam as EvolveTab) : undefined;
  const [open, setOpen] = useState<{ target: EvolveTarget | null } | null>(() => (params.get('open') === '1' || initialTab ? { target: null } : null));
  const [preview, setPreview] = useState<{ target: EvolveTarget; seq: number } | null>(null);
  const [log, setLog] = useState<string[]>([]);
  // 右栏阶段对话：真实界面里是主界面整块会话列，这里放一块占位会话列看布局
  const [dock, setDock] = useState<{ sessionId: string } | null>(null);
  const [ctxSkills, setCtxSkills] = useState<ContextSkill[]>(() => (MOCK ? mockContextSkills() : []));

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    socket.connect();
  }, []);

  const note = (s: string) => setLog((l) => [s, ...l].slice(0, 6));
  const first = feed.summary?.targets[0]?.target ?? null;

  return (
    <div style={{ minHeight: '100vh', padding: 24, background: 'var(--bg)', color: 'var(--text)', fontSize: 13 }}>
      <h1 style={{ fontSize: 16, margin: '0 0 12px' }}>自我优化面板（真实接口）</h1>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ padding: 6, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg-sidebar)' }}>
          <EvolveEntry due={feed.summary?.due.length ?? 0} onOpen={() => setOpen({ target: null })} />
        </span>
        <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? '切换浅色' : '切换深色'}
        </button>
        <button type="button" disabled={!first} onClick={() => first && setPreview({ target: first, seq: Date.now() })}>
          预览轻提示
        </button>
        <span style={{ color: 'var(--text-3)' }}>
          {feed.summary ? `${feed.summary.targets.length} 个对象，${feed.summary.due.length} 个达到阈值，阈值 ${feed.summary.threshold}` : '摘要尚未读取到（接口未就绪时为空）'}
        </span>
      </div>
      <pre style={{ marginTop: 16, color: 'var(--text-3)', fontSize: 12 }}>{log.join('\n')}</pre>

      {open && (
        <EvolvePanel
          summary={feed.summary}
          rev={feed.rev}
          focusTarget={open.target}
          initialTab={initialTab}
          contextSkills={ctxSkills.length > 0 ? ctxSkills : undefined}
          onSkillMode={(name, mode: SkillMode) => {
            setCtxSkills((l) => l.map((s) => (s.name === name ? { ...s, mode } : s)));
            note(`设置 ${name} 模式为 ${mode}`);
          }}
          onSkillModes={(modes) => {
            setCtxSkills((l) => l.map((s) => (modes[s.name] ? { ...s, mode: modes[s.name]! } : s)));
            note(`批量设置 ${Object.keys(modes).length} 个 skill 模式`);
          }}
          onSkillRemove={(name) => {
            setCtxSkills((l) => l.filter((s) => s.name !== name));
            note(`移除 ${name}`);
          }}
          onSkillReveal={(name) => note(`打开文件位置：${name}`)}
          onOpenStageSession={(sid, cwd) => note(`最大化阶段会话 ${sid}（${cwd ?? '目录待定'}）`)}
          onStageDock={(ref) => setDock(ref ? { sessionId: ref.sessionId } : null)}
          stageDock={dock ? { sessionId: dock.sessionId, node: <MockStageColumn id={dock.sessionId} /> } : null}
          onClose={() => setOpen(null)}
          onJumpSession={(id) => { note(`跳转会话 ${id}`); return false; }}
          onStartInNewSession={(text, cwd) => note(`预填并新建会话${cwd ? `（${cwd}）` : ''}：${text}`)}
        />
      )}
      <EvolveToast
        toast={preview ?? feed.toast}
        label={(preview ?? feed.toast) ? targetLabel(feed.summary, (preview ?? feed.toast)!.target) : ''}
        suppressed={!!open}
        onOpen={(t) => { setPreview(null); feed.dismissToast(); setOpen({ target: t }); }}
        onLaunch={() => note(`预填并新建会话：${EVOLVE_COMMAND}`)}
        onDismiss={() => { setPreview(null); feed.dismissToast(); }}
      />
    </div>
  );
}

/** 占位会话列：消息若干 + 输入框外形，只用来看右栏尺寸与滚动 */
function MockStageColumn({ id }: { id: string }) {
  return (
    <main className="cz-app__main" style={{ display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} style={{ alignSelf: i % 2 ? 'flex-start' : 'flex-end', maxWidth: '86%', padding: '8px 12px', borderRadius: 10, background: i % 2 ? 'transparent' : 'var(--bg-elev)', lineHeight: 1.6 }}>
            {i % 2 ? `阶段会话 ${id} 的回复第 ${i} 段：检查结构、列出问题与建议改法。` : `用户消息 ${i}`}
          </div>
        ))}
      </div>
      <div style={{ margin: 12, height: 96, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--bg-elev)', padding: 12, color: 'var(--text-3)' }}>输入框（占位）</div>
    </main>
  );
}
