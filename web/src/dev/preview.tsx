// EntityPreview 调试页：http://127.0.0.1:5173/?dev=preview
// 支持参数：theme=dark|light、kind=skill|tool、name=<名称>、max=1、closed=1
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ContextUsage, RecentCalls, SkillDetail, SkillMode, ToolStats, Turn } from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import { ApiError, api } from '../core/api';
import { EntityPreview, type EntityTarget } from '../ui/preview/EntityPreview';

const INITIAL_SKILLS: Record<string, SkillDetail> = {
  'my-workflow': {
    name: 'my-workflow',
    raw: `---
name: my-workflow
description: 自动化代码审查与发布前核对清单：检查类型、单测、样式变量与变更范围。
version: "2.1"
triggers: review, release, checklist
---

# 发布前核对流程

在提交关键界面或核心逻辑改动前，按以下顺序逐项验证：

## 1. 静态检查与测试

- 运行全仓类型检查，确认零报错
- 运行受影响模块与邻近模块的单元测试
- 检查新增样式是否全部引用设计令牌变量

\`\`\`bash
npm run typecheck
cd web && npx vitest run src/ui/preview
\`\`\`

## 2. 视觉与交互核查

| 维度 | 核对要点 |
| --- | --- |
| 主题适配 | 深浅两套主题对比度清晰，卡片边界自然 |
| 响应布局 | 窄宽单栏不溢出，宽屏双栏比例协调 |
| 动效克制 | 仅在显式关闭开关下停用动效，不跟随系统偏好 |

> 提示：按 \`Ctrl + S\` 保存后会立即更新哈希并清除未保存标记。
`,
    frontmatter: {
      name: 'my-workflow',
      description: '自动化代码审查与发布前核对清单：检查类型、单测、样式变量与变更范围。',
      version: '2.1',
      triggers: 'review, release, checklist',
    },
    body: '# 发布前核对流程',
    source: 'userSettings',
    dir: 'C:/Users/dev/.claude/skills/my-workflow',
    path: 'C:/Users/dev/.claude/skills/my-workflow/SKILL.md',
    writable: true,
    mode: 'on',
    tokens: 460,
    hash: 'a94f21c8e3017b2d',
  },
  'cosyee:ui-design': {
    name: 'cosyee:ui-design',
    raw: `---
name: ui-design
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用，带截图、录帧与逐帧采样闭环。
---

# 界面设计与交互动效（已自定义）

本副本已在用户目录自定义补充团队间距与排版约定：

- 卡片内边距统一采用 \`var(--sp-3)\` 与 \`var(--sp-4)\`
- 数值列统一开启 \`tabular-nums\` 对齐
- 避免「框套框」，子区块用发丝分割线或极浅底色区分
`,
    frontmatter: {
      name: 'ui-design',
      description: '设计、实现、打磨网页或桌面应用界面与交互动效时使用，带截图、录帧与逐帧采样闭环。',
    },
    body: '# 界面设计与交互动效（已自定义）',
    source: 'builtin',
    dir: 'C:/Users/dev/.app/assets/ui-design',
    path: 'C:/Users/dev/.app/assets/ui-design/SKILL.md',
    writable: true,
    mode: 'on',
    tokens: 580,
    hash: 'c71d80b4f21a9931',
    customized: true,
  },
  'anthropic-skills:pdf': {
    name: 'anthropic-skills:pdf',
    raw: `---
name: pdf
description: 读取、合并、拆分、填写、创建 PDF 文档，支持扫描件 OCR 提取。
author: official-plugin
---

# PDF 文档处理技能

提供 PDF 文本抽取、表格解析、页面合并拆分以及表单填充的标准工作流。

1. 优先使用结构化文本抽取
2. 遇到扫描件自动切换 OCR 管线
3. 输出前核对页数与版面完整度
`,
    frontmatter: {
      name: 'pdf',
      description: '读取、合并、拆分、填写、创建 PDF 文档，支持扫描件 OCR 提取。',
      author: 'official-plugin',
    },
    body: '# PDF 文档处理技能',
    source: 'plugin',
    dir: 'C:/Users/dev/.claude/plugins/anthropic-skills/pdf',
    path: 'C:/Users/dev/.claude/plugins/anthropic-skills/pdf/SKILL.md',
    writable: false,
    readonlyReason: '插件提供的 skill，更新插件时会被覆盖',
    mode: 'user-invocable-only',
    tokens: null,
    hash: '8f02cc19a11e4022',
  },
  simplify: {
    name: 'simplify',
    raw: '',
    frontmatter: {},
    body: '',
    source: 'bundled',
    dir: null,
    path: null,
    writable: false,
    readonlyReason: 'CLI 自带 skill，内容在程序内，无法查看或编辑',
    mode: 'user-invocable-only',
    tokens: null,
    hash: '',
  },
};

const FACTORY_UI_DESIGN_RAW = `---
name: ui-design
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用，带截图、录帧与逐帧采样闭环。
---

# 界面设计与交互动效（内置原版）

遵循基线截图 → 量化规格 → 实现 → 对比验收闭环。
`;

const DELEGATE_SCHEMA = {
  type: 'object',
  required: ['agent', 'prompt'],
  properties: {
    agent: {
      type: 'string',
      description: '目标智能体名称，如 explore / coder / reviewer',
    },
    prompt: {
      type: 'string',
      description: '需要子智能体完成的完整任务说明与上下文要求',
    },
    background: {
      type: 'boolean',
      description: '是否在后台异步执行，完成后通过结果 ID 回传',
      default: true,
    },
    options: {
      type: 'object',
      description: '可选执行参数配置',
      required: ['mode'],
      properties: {
        mode: {
          type: 'string',
          enum: ['auto', 'readonly', 'plan'],
          description: '子智能体执行权限模式',
          default: 'auto',
        },
        maxSteps: {
          type: 'number',
          description: '单次任务最大工具调用轮次上限',
          default: 40,
        },
      },
    },
  },
};

const COMPACT_SCHEMA = {
  type: 'object',
  properties: {
    focus: {
      type: 'string',
      description: '压缩摘要时优先保留的上下文重点说明',
    },
  },
};

const MOCK_USAGE: ContextUsage = {
  usedTokens: 48200,
  totalTokens: 200000,
  percent: 24.1,
  categories: [
    { name: 'System tools', tokens: 12400, percent: 6.2 },
    { name: 'System tools (deferred)', tokens: 5800, percent: null },
    { name: 'Messages', tokens: 29000, percent: 14.5 },
  ],
  deferred: [],
  mcpTools: [],
  agents: [],
  skills: [
    { name: 'my-workflow', mode: 'on', tokens: 460, source: 'userSettings' },
    { name: 'cosyee:ui-design', mode: 'on', tokens: 580, source: 'builtin' },
    { name: 'anthropic-skills:pdf', mode: 'user-invocable-only', tokens: null, source: 'plugin' },
    { name: 'simplify', mode: 'user-invocable-only', tokens: null, source: 'bundled' },
  ],
  mcpServers: [
    {
      name: 'cosyee',
      status: 'connected',
      tokens: 1480,
      tools: [
        {
          name: 'delegate',
          tokens: 720,
          description:
            '把独立子任务派发给委派智能体在同一工作目录里并行完成，默认后台运行，结束后回传结果 ID。\n\ninput_schema: ' +
            JSON.stringify(DELEGATE_SCHEMA),
        },
        { name: 'delegate_send', tokens: 210, description: '给已有的委派任务追加指令或插话。' },
        { name: 'delegate_stop', tokens: 160, description: '停止正在运行的委派任务。' },
        { name: 'delegate_result', tokens: 190, description: '凭完成通知或 delegate_stop 返回的 result_id 读取任务完整输出。' },
        { name: 'delegate_agents', tokens: 200, description: '列出当前可委派的智能体清单与用途。' },
        {
          name: 'request_compaction',
          tokens: 240,
          description:
            '在阶段性工作完成后主动请求压缩当前会话上下文，压缩后自动继续执行。\n\ninput_schema: ' +
            JSON.stringify(COMPACT_SCHEMA),
        },
      ],
    },
  ],
  tools: [
    'Read',
    'Edit',
    'Bash',
    'mcp__cosyee__delegate',
    'mcp__cosyee__delegate_send',
    'mcp__cosyee__delegate_stop',
    'mcp__cosyee__delegate_result',
    'mcp__cosyee__delegate_agents',
    'mcp__cosyee__request_compaction',
  ],
  disabledTools: [],
  toolTokens: [
    { name: 'Read', tokens: 860, estimated: true },
    { name: 'Edit', tokens: 1120, estimated: true },
    { name: 'mcp__cosyee__delegate', tokens: 720 },
    { name: 'mcp__cosyee__delegate_send', tokens: 210 },
    { name: 'mcp__cosyee__delegate_stop', tokens: 160 },
    { name: 'mcp__cosyee__delegate_result', tokens: 190 },
    { name: 'mcp__cosyee__delegate_agents', tokens: 200, deferred: true, loaded: true },
    { name: 'mcp__cosyee__request_compaction', tokens: 240, deferred: true },
  ],
  toolLoad: {
    Read: { load: 'resident' },
    Edit: { load: 'resident' },
    mcp__cosyee__delegate: { load: 'resident' },
    mcp__cosyee__delegate_send: { load: 'resident' },
    mcp__cosyee__delegate_stop: { load: 'resident' },
    mcp__cosyee__delegate_result: { load: 'resident' },
    mcp__cosyee__delegate_agents: { load: 'deferred', loaded: true },
    mcp__cosyee__request_compaction: { load: 'deferred' },
  },
  untilAutocompact: 118000,
  at: Date.now(),
};

const NOW = Date.now();

const MOCK_TURNS: Turn[] = [
  {
    id: 'turn-1',
    userText: '帮我核对预览浮窗的实现细节',
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [
      {
        kind: 'tool',
        id: 'st-1',
        name: 'Read',
        input: { file_path: 'web/src/ui/files/FilePreview.tsx' },
        summary: 'web/src/ui/files/FilePreview.tsx',
        result: { isError: false, content: 'ok' },
      },
      {
        kind: 'tool',
        id: 'st-2',
        name: 'Read',
        input: { file_path: 'web/src/styles/tokens.css' },
        summary: 'web/src/styles/tokens.css',
        result: { isError: false, content: 'ok' },
      },
    ],
    answer: '已完成核对',
    skills: [
      { id: 'sk-1', name: 'my-workflow', source: 'user', status: 'loaded', args: '--strict' },
      { id: 'sk-2', name: 'cosyee:ui-design', source: 'model', status: 'loaded', args: '预览浮窗验收' },
    ],
    subagents: [
      {
        toolUseId: 'sub-1',
        title: '排查样式令牌与容器查询断点',
        subagentType: 'explore',
        status: 'done',
        delegate: true,
        turn: {
          id: 'sub-t1',
          userText: '排查样式令牌',
          attachments: [],
          status: 'done',
          statusText: '',
          steps: [],
          answer: '完成',
          subagents: [],
          startedAt: NOW - 180_000,
        },
      },
    ],
    startedAt: NOW - 300_000,
  },
];

const MOCK_STATS: ToolStats = {
  counts: {
    Read: 1284,
    mcp__cosyee__delegate: 64,
    mcp__cosyee__request_compaction: 19,
  },
  skills: {
    'my-workflow': 18,
    'cosyee:ui-design': 42,
    'anthropic-skills:pdf': 7,
    simplify: 12,
  },
  sessions: 36,
  at: NOW,
};

const SESSION_TITLES: Record<string, string> = {
  'sess-a': '预览浮窗与编辑器联调',
  'sess-b': '上下文面板样式打磨',
  'sess-c': '工作区工具统计优化',
};

const PRESETS: { label: string; target: EntityTarget }[] = [
  { label: 'Skill（可写）', target: { kind: 'skill', name: 'my-workflow' } },
  { label: 'Skill（内置已自定义）', target: { kind: 'skill', name: 'cosyee:ui-design' } },
  { label: 'Skill（插件只读）', target: { kind: 'skill', name: 'anthropic-skills:pdf' } },
  { label: 'Skill（CLI 自带）', target: { kind: 'skill', name: 'simplify' } },
  { label: '工具（应用自带 + Schema）', target: { kind: 'tool', name: 'mcp__cosyee__delegate' } },
  { label: '工具（CLI 内置）', target: { kind: 'tool', name: 'Read' } },
];

function parseInitialTarget(params: URLSearchParams): EntityTarget {
  const kind = params.get('kind') === 'tool' ? 'tool' : 'skill';
  const name = params.get('name');
  if (name) return { kind, name };
  return kind === 'tool'
    ? { kind: 'tool', name: 'mcp__cosyee__delegate' }
    : { kind: 'skill', name: 'my-workflow' };
}

export default function PreviewDev() {
  const params = useMemo(() => new URLSearchParams(location.search), []);
  const themeParam = params.get('theme');
  const maxParam = params.get('max') === '1';
  const startClosed = params.get('closed') === '1';

  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    themeParam === 'light' || (themeParam !== 'dark' && document.documentElement.dataset.theme === 'light')
      ? 'light'
      : 'dark',
  );
  const [target, setTarget] = useState<EntityTarget>(() => parseInitialTarget(params));
  const [open, setOpen] = useState(!startClosed);
  const [nonce, setNonce] = useState(1);
  const [usage, setUsage] = useState<ContextUsage>(MOCK_USAGE);
  const [lastAction, setLastAction] = useState<string>('就绪');

  const storeRef = useRef<Record<string, SkillDetail>>(structuredClone(INITIAL_SKILLS));
  const origApiRef = useRef<{
    getSkillDetail: typeof api.getSkillDetail;
    saveSkill: typeof api.saveSkill;
    getRecentCalls: typeof api.getRecentCalls;
  } | null>(null);

  // 同步挂载 mock，确保子组件首次 useEffect 调用前已生效
  if (!origApiRef.current) {
    origApiRef.current = {
      getSkillDetail: api.getSkillDetail,
      saveSkill: api.saveSkill,
      getRecentCalls: api.getRecentCalls,
    };

    api.getSkillDetail = async (name: string) => {
      const hit = storeRef.current[name];
      if (!hit) throw new Error(`未找到示例技能：${name}`);
      return structuredClone(hit);
    };

    api.saveSkill = async (input) => {
      const hit = storeRef.current[input.name];
      if (!hit) throw new ApiError('技能不存在', 404, {});
      if (input.reset) {
        const nextHash = 'factory0012a9b4';
        storeRef.current[input.name] = {
          ...hit,
          raw: FACTORY_UI_DESIGN_RAW,
          hash: nextHash,
          customized: false,
        };
        return { hash: nextHash, customized: false };
      }
      if (input.baseHash && input.baseHash !== hit.hash) {
        const err = new ApiError('文件已被外部修改', 409, { hash: hit.hash }) as ApiError & { hash?: string };
        err.hash = hit.hash;
        throw err;
      }
      const nextHash = Math.random().toString(16).slice(2, 18).padEnd(16, '0');
      storeRef.current[input.name] = {
        ...hit,
        raw: input.raw ?? hit.raw,
        hash: nextHash,
        customized: input.name.startsWith('cosyee:') ? true : hit.customized,
      };
      return { hash: nextHash, customized: storeRef.current[input.name]!.customized };
    };

    api.getRecentCalls = async (kind, name): Promise<RecentCalls> => ({
      name,
      kind,
      total: kind === 'skill' ? (MOCK_STATS.skills?.[name] ?? 5) : (MOCK_STATS.counts[name] ?? 12),
      items: [
        {
          at: NOW - 15 * 60_000,
          summary: kind === 'skill' ? '验收预览浮窗深浅主题与宽窄布局' : 'web/src/ui/preview/EntityPreview.tsx',
          sessionId: 'sess-a',
          project: 'workspace-main',
        },
        {
          at: NOW - 2 * 3600_000,
          summary: kind === 'skill' ? '排查工具栏液态胶囊切换动画' : 'web/src/ui/context/ContextPanel.tsx',
          sessionId: 'sess-b',
          project: 'workspace-main',
          subagent: true,
        },
        {
          at: NOW - 26 * 3600_000,
          summary: kind === 'skill' ? '整理调用记录跨会话跳转体验' : 'server/src/toolStats.ts',
          sessionId: 'sess-c',
          project: 'workspace-main',
        },
      ],
    });
  }

  useEffect(() => {
    return () => {
      if (!origApiRef.current) return;
      api.getSkillDetail = origApiRef.current.getSkillDetail;
      api.saveSkill = origApiRef.current.saveSkill;
      api.getRecentCalls = origApiRef.current.getRecentCalls;
      origApiRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (themeParam === 'dark' || themeParam === 'light') {
      document.documentElement.dataset.theme = themeParam;
    }
  }, [themeParam]);

  const toggleTheme = () => {
    const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    setTheme(next);
  };

  // ?max=1 时打开后自动最大化
  useEffect(() => {
    if (!maxParam || !open) return;
    const t = setTimeout(() => {
      const btn = document.querySelector<HTMLButtonElement>('.cz-ep [aria-label="最大化"]');
      btn?.click();
    }, 40);
    return () => clearTimeout(t);
  }, [maxParam, open, nonce]);

  const openEntity = (next: EntityTarget) => {
    setTarget(next);
    setOpen(true);
    setNonce((n) => n + 1);
  };

  return (
    <div
      style={{
        minHeight: '100dvh',
        padding: 16,
        background: 'var(--bg)',
        backgroundImage: 'var(--ambient)',
        color: 'var(--text)',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 8,
          padding: '10px 12px',
          border: '1px solid var(--border)',
          borderRadius: 'var(--r-md)',
          background: 'var(--bg-elev)',
          fontSize: 'var(--fs-xs)',
        }}
      >
        <strong style={{ fontSize: 'var(--fs-sm)', marginRight: 4 }}>EntityPreview 调试页</strong>
        {PRESETS.map((p) => {
          const active = open && target.kind === p.target.kind && target.name === p.target.name;
          return (
            <button
              key={`${p.target.kind}:${p.target.name}`}
              type="button"
              data-dev-preset={`${p.target.kind}:${p.target.name}`}
              onClick={() => openEntity(p.target)}
              style={{
                height: 26,
                padding: '0 10px',
                borderRadius: 'var(--r-sm)',
                border: '1px solid var(--border-strong)',
                background: active ? 'var(--accent)' : 'var(--bg)',
                color: active ? 'var(--on-accent)' : 'var(--text)',
                cursor: 'pointer',
              }}
            >
              {p.label}
            </button>
          );
        })}
        <button
          type="button"
          onClick={toggleTheme}
          style={{
            height: 26,
            padding: '0 10px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--border-strong)',
            background: 'var(--bg)',
            color: 'var(--text-2)',
            cursor: 'pointer',
            marginLeft: 'auto',
          }}
        >
          {theme === 'dark' ? '切换浅色' : '切换深色'}
        </button>
        <span style={{ color: 'var(--text-3)' }}>{lastAction}</span>
      </div>

      {open && (
        <EntityPreview
          target={target}
          nonce={nonce}
          session="sess-a"
          cwd="F:/Cosyee"
          usage={usage}
          turns={MOCK_TURNS}
          toolStats={MOCK_STATS}
          onSkillMode={(name, mode: SkillMode) => {
            if (storeRef.current[name]) storeRef.current[name]!.mode = mode;
            setUsage((u) => ({
              ...u,
              skills: u.skills.map((s) => (s.name === name ? { ...s, mode } : s)),
            }));
            setLastAction(`切换状态：${name} → ${mode}`);
          }}
          onToolToggle={(name, enabled) => {
            setUsage((u) => {
              const set = new Set(u.disabledTools ?? []);
              if (enabled) set.delete(name);
              else set.add(name);
              return { ...u, disabledTools: [...set] };
            });
            setLastAction(`工具开关：${name} → ${enabled ? '启用' : '停用'}`);
          }}
          onSkillReveal={(name) => setLastAction(`打开目录：${name}`)}
          sessionTitle={(id) => SESSION_TITLES[id]}
          onJumpSession={(id) => setLastAction(`跳转会话：${SESSION_TITLES[id] ?? id}`)}
          onClose={() => {
            setOpen(false);
            setLastAction('已关闭浮窗');
          }}
        />
      )}
    </div>
  );
}
