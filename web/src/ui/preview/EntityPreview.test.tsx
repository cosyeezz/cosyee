// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ContextUsage, RecentCalls, SkillDetail, ToolStats, Turn } from '@cosyee/shared';

vi.mock('../mdEditor/CodePane', () => ({
  default: function MockCodePane({
    value,
    onChange,
    onSave,
  }: {
    value: string;
    onChange: (v: string) => void;
    onSave?: () => void;
  }) {
    return (
      <textarea
        data-testid="mock-code-pane"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && onSave) {
            e.preventDefault();
            onSave();
          }
        }}
      />
    );
  },
}));

const apiMocks = vi.hoisted(() => ({
  getSkillDetail: vi.fn(),
  saveSkill: vi.fn(),
  getRecentCalls: vi.fn(),
}));

vi.mock('../../core/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getSkillDetail: apiMocks.getSkillDetail,
      saveSkill: apiMocks.saveSkill,
      getRecentCalls: apiMocks.getRecentCalls,
    },
  };
});

import { ApiError } from '../../core/api';
import { EntityPreview, type EntityPreviewProps } from './EntityPreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

const BASE_SKILL: SkillDetail = {
  name: 'my-skill',
  raw: '---\nname: my-skill\ndescription: 示例技能描述\n---\n\n# 技能正文\n\n原始说明内容',
  frontmatter: { name: 'my-skill', description: '示例技能描述', author: 'dev' },
  body: '# 技能正文\n\n原始说明内容',
  source: 'userSettings',
  dir: 'F:/workspace/.claude/skills/my-skill',
  path: 'F:/workspace/.claude/skills/my-skill/SKILL.md',
  writable: true,
  mode: 'on',
  tokens: 320,
  hash: 'hash-v1',
};

const EMPTY_RECENT: RecentCalls = {
  name: 'my-skill',
  kind: 'skill',
  total: 3,
  items: [
    {
      at: Date.now() - 120_000,
      summary: '检查当前页面样式',
      sessionId: 'sess-1',
      project: 'demo-app',
    },
  ],
};

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(props: Partial<EntityPreviewProps> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const full: EntityPreviewProps = {
    target: { kind: 'skill', name: 'my-skill' },
    nonce: 1,
    session: 'sess-1',
    cwd: 'F:/workspace',
    onClose: vi.fn(),
    ...props,
  };
  await act(async () => {
    root!.render(<EntityPreview {...full} />);
  });
  await flush();
  return { el: host, props: full };
}

function setTextareaValue(ta: HTMLTextAreaElement, next: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(ta, next);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  apiMocks.getSkillDetail.mockReset();
  apiMocks.saveSkill.mockReset();
  apiMocks.getRecentCalls.mockReset();
  apiMocks.getSkillDetail.mockResolvedValue(BASE_SKILL);
  apiMocks.getRecentCalls.mockResolvedValue(EMPTY_RECENT);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

describe('EntityPreview - Skill 页', () => {
  it('加载只读技能时展示只读原因且编辑器为只读模式', async () => {
    apiMocks.getSkillDetail.mockResolvedValue({
      ...BASE_SKILL,
      name: 'plugin:pdf',
      source: 'plugin',
      writable: false,
      readonlyReason: '插件提供的 skill，更新插件时会被覆盖',
    });

    const { el } = await mount({ target: { kind: 'skill', name: 'plugin:pdf' } });
    expect(el.textContent).toContain('插件提供的 skill，更新插件时会被覆盖');
    expect(el.textContent).toContain('插件');
    expect(el.querySelector('[data-testid="mock-code-pane"]')).toBeNull();
    expect(el.querySelector('.cz-ep__save-btn')).toBeNull();
  });

  it('CLI 自带技能（raw 为空）不渲染编辑器，展示说明卡', async () => {
    apiMocks.getSkillDetail.mockResolvedValue({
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
    });

    const { el } = await mount({ target: { kind: 'skill', name: 'simplify' } });
    expect(el.textContent).toContain('CLI 自带技能');
    expect(el.textContent).toContain('CLI 自带 skill，内容在程序内，无法查看或编辑');
    expect(el.querySelector('[role="radio"][aria-checked="true"]')?.textContent).toBe('手动');
    expect(el.textContent).not.toContain('不占上下文');
    expect(el.querySelector('.cz-mde')).toBeNull();
  });

  it('按需覆盖不选中旧投影的手动，三态按钮只改全局', async () => {
    apiMocks.getSkillDetail.mockResolvedValue({
      ...BASE_SKILL, mode: 'user-invocable-only',
      skillPolicy: { global: 'on', mode: 'deferred', override: 'deferred' },
    });
    const onSkillMode = vi.fn();
    const { el } = await mount({ onSkillMode });
    expect(el.querySelector('[aria-label="全局技能状态"] [aria-checked="true"]')?.textContent).toBe('开');
    expect(el.textContent).toContain('本范围：按需 · 覆盖设置：按需');
    expect(el.innerHTML).not.toContain('不占上下文');
    act(() => { el.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]!.click(); });
    expect(onSkillMode).toHaveBeenCalledWith('my-skill', 'user-invocable-only');
  });

  it('共享技能默认仅手动，全局仍选中开', async () => {
    apiMocks.getSkillDetail.mockResolvedValue({
      ...BASE_SKILL, mode: 'user-invocable-only',
      skillPolicy: { global: 'on', mode: 'manual', manualDefault: true },
    });
    const { el } = await mount();
    expect(el.querySelector('[aria-label="全局技能状态"] [aria-checked="true"]')?.textContent).toBe('开');
    expect(el.textContent).toContain('共享技能默认仅手动 · 可在能力管理中调整本范围');
  });

  it('全局禁用时区分实际策略与已保存的覆盖', async () => {
    apiMocks.getSkillDetail.mockResolvedValue({
      ...BASE_SKILL, mode: 'off',
      skillPolicy: { global: 'off', mode: 'disabled', override: 'resident', block: 'global' },
    });
    const { el } = await mount();
    expect(el.textContent).toContain('本范围：禁用 · 全局禁用 · 覆盖设置：常驻');
    expect(el.textContent).toContain('能力管理');
    expect(el.innerHTML).not.toContain('模型能看到');
  });

  it('保存成功后更新 hash、清除 dirty 并展示保存提示', async () => {
    apiMocks.saveSkill.mockResolvedValue({ hash: 'hash-v2' });
    const { el } = await mount();

    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="mock-code-pane"]')!;
    expect(ta).not.toBeNull();

    await act(async () => {
      setTextareaValue(ta, BASE_SKILL.raw + '\n新增一行');
    });

    const saveBtn = el.querySelector<HTMLButtonElement>('.cz-ep__save-btn')!;
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.click();
    });
    await flush();

    expect(apiMocks.saveSkill).toHaveBeenCalledWith({
      name: 'my-skill',
      session: 'sess-1',
      cwd: 'F:/workspace',
      raw: BASE_SKILL.raw + '\n新增一行',
      baseHash: 'hash-v1',
    });
    expect(el.textContent).toContain('已保存，新会话生效；手动 skill 下次 /名字 调用即生效');
    expect(el.textContent).toContain('#hash-v2');
    expect(saveBtn.disabled).toBe(true);
  });

  it('保存 409 冲突时支持「载入外部版本」和「仍然覆盖」两种处理', async () => {
    const conflictErr = new ApiError('文件已被外部修改', 409, { hash: 'hash-ext' }) as ApiError & { hash?: string };
    conflictErr.hash = 'hash-ext';
    apiMocks.saveSkill.mockRejectedValueOnce(conflictErr);

    const { el } = await mount();
    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="mock-code-pane"]')!;

    await act(async () => {
      setTextareaValue(ta, BASE_SKILL.raw + '\n本地修改');
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('.cz-ep__save-btn')!.click();
    });
    await flush();

    expect(el.textContent).toContain('文件已被外部修改');
    const overwriteBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.cz-ep__banner-btn')).find(
      (b) => b.textContent === '仍然覆盖',
    )!;
    expect(overwriteBtn).toBeDefined();

    // 测试「仍然覆盖」：带 409 返回的 hash 重试
    apiMocks.saveSkill.mockResolvedValueOnce({ hash: 'hash-v3' });
    await act(async () => {
      overwriteBtn.click();
    });
    await flush();

    expect(apiMocks.saveSkill).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseHash: 'hash-ext', raw: BASE_SKILL.raw + '\n本地修改' }),
    );
    expect(el.textContent).toContain('#hash-v3');

    // 再触发一次 409 并测试「载入外部版本」
    const conflictErr2 = new ApiError('再次冲突', 409, { hash: 'hash-ext-2' }) as ApiError & { hash?: string };
    conflictErr2.hash = 'hash-ext-2';
    apiMocks.saveSkill.mockRejectedValueOnce(conflictErr2);
    apiMocks.getSkillDetail.mockResolvedValueOnce({
      ...BASE_SKILL,
      raw: '# 外部最新版本',
      hash: 'hash-ext-2',
    });

    await act(async () => {
      setTextareaValue(ta, '又一次修改');
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('.cz-ep__save-btn')!.click();
    });
    await flush();

    const reloadBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.cz-ep__banner-btn')).find(
      (b) => b.textContent === '载入外部版本',
    )!;
    await act(async () => {
      reloadBtn.click();
    });
    await flush();

    expect(ta.value).toBe('# 外部最新版本');
  });

  it('有未保存修改时 Esc 关闭先弹出浮窗内行内确认，确认后才关闭', async () => {
    const onClose = vi.fn();
    const { el } = await mount({ onClose });
    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="mock-code-pane"]')!;

    await act(async () => {
      setTextareaValue(ta, '未保存草稿');
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(el.textContent).toContain('当前有未保存的修改');

    const keepBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.cz-ep__banner-btn')).find(
      (b) => b.textContent === '继续编辑',
    )!;
    await act(async () => {
      keepBtn.click();
    });
    expect(el.textContent).not.toContain('当前有未保存的修改');

    // 再次 Esc 并点击「放弃修改」
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    const discardBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.cz-ep__banner-btn')).find(
      (b) => b.textContent === '放弃修改',
    )!;
    await act(async () => {
      discardBtn.click();
    });
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('内置已自定义技能支持行内二次确认「恢复内置版」', async () => {
    apiMocks.getSkillDetail.mockResolvedValue({
      ...BASE_SKILL,
      name: 'cosyee:ui-design',
      source: 'plugin',
      customized: true,
    });
    apiMocks.saveSkill.mockResolvedValue({ hash: 'hash-factory', customized: false });

    const { el } = await mount({ target: { kind: 'skill', name: 'cosyee:ui-design' } });
    expect(el.textContent).toContain('已自定义');

    const resetTrigger = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('恢复内置版'),
    )!;
    expect(resetTrigger).toBeDefined();

    await act(async () => {
      resetTrigger.click();
    });
    expect(el.textContent).toContain('恢复内置版将覆盖当前自定义内容');

    apiMocks.getSkillDetail.mockResolvedValueOnce({
      ...BASE_SKILL,
      name: 'cosyee:ui-design',
      source: 'plugin',
      customized: false,
      hash: 'hash-factory',
    });

    const confirmBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.cz-ep__banner-btn')).find(
      (b) => b.textContent === '确认恢复',
    )!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    expect(apiMocks.saveSkill).toHaveBeenCalledWith({
      name: 'cosyee:ui-design',
      session: 'sess-1',
      cwd: 'F:/workspace',
      reset: true,
    });
    expect(el.textContent).toContain('#hash-factory');
  });

  it('无未保存修改时按 Esc 直接触发关闭', async () => {
    const onClose = vi.fn();
    await mount({ onClose });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledWith(true);
  });
});

describe('EntityPreview - 工具页', () => {
  const USAGE: ContextUsage = {
    usedTokens: 12000,
    totalTokens: 200000,
    percent: 6,
    categories: [
      { name: 'System tools', tokens: 8500, percent: 4.25 },
      { name: 'System tools (deferred)', tokens: 3200, percent: null },
    ],
    deferred: [],
    mcpTools: [],
    agents: [],
    skills: [],
    mcpServers: [
      {
        name: 'cosyee',
        status: 'connected',
        tokens: 900,
        tools: [
          {
            name: 'AgentStart',
            tokens: 620,
            description:
              '派发任务给委派子智能体处理。\n\ninput_schema: ' +
              JSON.stringify({
                type: 'object',
                required: ['prompt', 'options'],
                properties: {
                  prompt: { type: 'string', description: '任务指令' },
                  options: {
                    type: 'object',
                    required: ['timeout'],
                    properties: {
                      timeout: { type: 'number', description: '超时毫秒数', default: 30000 },
                    },
                  },
                },
              }),
          },
          { name: 'AgentAppend', tokens: 120, description: '追加消息' },
        ],
      },
    ],
    tools: ['Read', 'mcp__cosyee__AgentStart', 'mcp__cosyee__AgentAppend'],
    disabledTools: [],
    toolTokens: [
      { name: 'Read', tokens: 450, estimated: true },
      { name: 'mcp__cosyee__AgentStart', tokens: 620 },
      { name: 'mcp__cosyee__AgentAppend', tokens: 120 },
    ],
    toolLoad: {
      Read: { load: 'resident' },
      mcp__cosyee__AgentStart: { load: 'resident' },
      mcp__cosyee__AgentAppend: { load: 'resident' },
    },
    untilAutocompact: 150000,
    at: Date.now(),
  };

  const TURNS: Turn[] = [
    {
      id: 't1',
      userText: '检查代码',
      attachments: [],
      status: 'done',
      statusText: '',
      steps: [
        {
          kind: 'tool',
          id: 's1',
          name: 'Read',
          input: { file_path: 'src/index.ts' },
          summary: 'src/index.ts',
          result: { isError: false, content: 'ok' },
        },
      ],
      answer: '完成',
      subagents: [],
      startedAt: Date.now() - 60_000,
    },
  ];

  const STATS: ToolStats = {
    counts: { Read: 42, mcp__cosyee__AgentStart: 7 },
    sessions: 5,
    at: Date.now(),
  };

  it('应用自带工具拆出描述与 JSON Schema 参数表，并可切换原始 JSON，其他代理工具独立展示', async () => {
    apiMocks.getRecentCalls.mockResolvedValue({
      name: 'mcp__cosyee__AgentStart',
      kind: 'tool',
      total: 7,
      items: [],
    });
    const { el } = await mount({
      target: { kind: 'tool', name: 'mcp__cosyee__AgentStart' },
      usage: USAGE,
      turns: TURNS,
      toolStats: STATS,
      onToolToggle: vi.fn(),
    });

    expect(el.textContent).toContain('应用自带');
    expect(el.textContent).toContain('派发任务给委派子智能体处理。');
    expect(el.textContent).toContain('prompt');
    expect(el.textContent).toContain('timeout');
    expect(el.textContent).toContain('必填');
    expect(el.textContent).not.toContain('配套辅助工具');
    expect(el.textContent).not.toContain('AgentAppend');

    // 切换查看原始 JSON
    const toggleBtn = el.querySelector<HTMLButtonElement>('.cz-ep__schema-toggle')!;
    await act(async () => {
      toggleBtn.click();
    });
    expect(el.querySelector('.cz-ep__json')?.textContent).toContain('"timeout"');
  });

  it('CLI 内置工具显示无单工具定义说明与估算 token', async () => {
    apiMocks.getRecentCalls.mockResolvedValue({
      name: 'Read',
      kind: 'tool',
      total: 42,
      items: [],
    });
    const { el } = await mount({
      target: { kind: 'tool', name: 'Read' },
      usage: USAGE,
      turns: TURNS,
      toolStats: STATS,
    });

    expect(el.textContent).toContain('内置');
    expect(el.textContent).toContain('CLI 不提供单个工具的定义原文，只给合计 token');
    expect(el.textContent).toContain('~450');
    expect(el.textContent).toContain('src/index.ts');
  });
});
