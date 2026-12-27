// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionSummary, Turn } from '@cosyee/shared';
import { FlowMetaContext, defaultSkillLoader, type FlowMeta } from './flowContext';
import { TurnView } from './TurnView';
import { UserMessage } from './UserMessage';
import { flashToolElement, hasToolStep } from './toolJump';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: JSX.Element) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.useRealTimers();
});

const baseMeta: FlowMeta = {
  mcpServers: [],
  loadSkill: defaultSkillLoader,
};

const mkSession = (id: string, title: string, dot: SessionSummary['dot'] = null): SessionSummary => ({
  phase: 'idle',
  id,
  cwd: '/w',
  title,
  lastActiveAt: 1,
  dot,
  pinned: null,
});

describe('执行计划首条消息卡片化与互跳', () => {
  const planMsg = 'Implement the following plan:\n\n# 实施步骤\n\n1. 改协议\n2. 改前端';

  it('首轮 + planFrom + 指定前缀：渲染折叠「执行计划」卡，支持展开与定位来源', () => {
    const onJumpSession = vi.fn();
    const origin = mkSession('orig-1', '架构规划');
    const el = mount(
      <FlowMetaContext.Provider
        value={{
          ...baseMeta,
          planFrom: { sessionId: 'orig-1', toolUseId: 'toolu_plan_1' },
          findSession: (id) => (id === 'orig-1' ? origin : undefined),
          onJumpSession,
        }}
      >
        <UserMessage text={planMsg} attachments={[]} isFirstTurn />
      </FlowMetaContext.Provider>,
    );

    const card = el.querySelector('.ui-card.cz-flow__exec-plan');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('执行计划');
    expect(card!.textContent).toContain('来自 架构规划');
    expect(card!.textContent).toContain('定位计划来源');
    // 默认折叠：正文未渲染
    expect(el.querySelector('.cz-flow__exec-plan-body')).toBeNull();

    // 点击标题切换展开
    const toggle = el.querySelector<HTMLButtonElement>('.cz-flow__exec-plan-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const body = el.querySelector('.cz-flow__exec-plan-body');
    expect(body).not.toBeNull();
    expect(body!.textContent).toContain('实施步骤');
    expect(body!.textContent).not.toContain('Implement the following plan:');

    // 点击「定位计划来源」触发 jump
    const link = el.querySelector<HTMLButtonElement>('.cz-flow__exec-plan-origin .ui-link')!;
    act(() => link.click());
    expect(onJumpSession).toHaveBeenCalledWith('orig-1', 'toolu_plan_1');
  });

  it('非首轮或无 planFrom 或前缀不符：仍渲染普通用户气泡', () => {
    const el = mount(
      <FlowMetaContext.Provider value={{ ...baseMeta, planFrom: { sessionId: 'orig-1', toolUseId: 't1' } }}>
        <UserMessage text={planMsg} attachments={[]} isFirstTurn={false} />
      </FlowMetaContext.Provider>,
    );
    expect(el.querySelector('.cz-flow__exec-plan')).toBeNull();
    expect(el.querySelector('.cz-flow__bubble')).not.toBeNull();

    mount(
      <FlowMetaContext.Provider value={baseMeta}>
        <UserMessage text={planMsg} attachments={[]} isFirstTurn />
      </FlowMetaContext.Provider>,
    );
    expect(el.querySelector('.cz-flow__exec-plan')).toBeNull();
    expect(el.querySelector('.cz-flow__bubble')).not.toBeNull();
  });
});

describe('原会话计划块行尾链接与 tool 定位', () => {
  const planTurn: Turn = {
    id: 't0',
    userText: '帮我出方案',
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [
      {
        kind: 'tool',
        id: 'toolu_exit_1',
        name: 'ExitPlanMode',
        input: { plan: '# Plan' },
        summary: 'ExitPlanMode',
      },
    ],
    answer: '计划已生成',
    subagents: [],
    startedAt: 1,
    endedAt: 2,
  };

  it('ExitPlanMode 匹配 planHandoffs 时，回合收起状态下也在正文显示执行会话标题、状态点与打开按钮', () => {
    const onJumpSession = vi.fn();
    const execSession = mkSession('exec-1', '执行重构', 'waiting');
    const el = mount(
      <FlowMetaContext.Provider
        value={{
          ...baseMeta,
          planHandoffs: [{ toolUseId: 'toolu_exit_1', to: 'exec-1' }],
          findSession: (id) => (id === 'exec-1' ? execSession : undefined),
          onJumpSession,
        }}
      >
        <TurnView turn={planTurn} />
      </FlowMetaContext.Provider>,
    );

    // 未展开：展开区没挂载，提醒仍在
    expect(el.querySelector('.cz-flow__steps')).toBeNull();
    const note = el.querySelector<HTMLElement>('.cz-flow__turn > .cz-flow__plan-handoff');
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain('已在新会话执行 →');
    expect(note!.textContent).toContain('执行重构');
    expect(note!.querySelector('.cz-flow__plan-dot--waiting')).not.toBeNull();

    const openBtn = note!.querySelector<HTMLButtonElement>('.cz-flow__plan-open')!;
    act(() => openBtn.click());
    expect(onJumpSession).toHaveBeenCalledWith('exec-1');
  });

  it('展开后计划块带 data-tool-use-id，提醒不在块里重复', () => {
    const el = mount(
      <FlowMetaContext.Provider
        value={{ ...baseMeta, planHandoffs: [{ toolUseId: 'toolu_exit_1', to: 'exec-1' }], focusTool: { id: 'toolu_exit_1', seq: 1 } }}
      >
        <TurnView turn={planTurn} />
      </FlowMetaContext.Provider>,
    );
    const blockEl = el.querySelector<HTMLElement>('.cz-prompt-block[data-tool-use-id="toolu_exit_1"]');
    expect(blockEl).not.toBeNull();
    expect(blockEl!.querySelector('.cz-flow__plan-handoff')).toBeNull();
    expect(el.querySelectorAll('.cz-flow__plan-handoff')).toHaveLength(1);
  });

  it('转交后原会话的计划工具结果是中断错误，块显示「已转新会话执行」而非失败', () => {
    const interrupted: Turn = {
      ...planTurn,
      steps: [{ ...planTurn.steps[0]!, result: { content: 'interrupted', isError: true } } as Turn['steps'][number]],
    };
    const el = mount(
      <FlowMetaContext.Provider
        value={{ ...baseMeta, planHandoffs: [{ toolUseId: 'toolu_exit_1', to: 'exec-1' }], focusTool: { id: 'toolu_exit_1', seq: 1 } }}
      >
        <TurnView turn={interrupted} />
      </FlowMetaContext.Provider>,
    );
    const blockEl = el.querySelector<HTMLElement>('.cz-prompt-block[data-tool-use-id="toolu_exit_1"]')!;
    expect(blockEl).not.toBeNull();
    expect(blockEl.classList.contains('is-error')).toBe(false);
    expect(blockEl.querySelector('.cz-prompt-block__badge')?.textContent).toBe('已转新会话执行');
  });

  it('hasToolStep 与 flashToolElement 能正确定位、滚动并短暂高亮计划块', () => {
    vi.useFakeTimers();
    expect(hasToolStep([planTurn], 'toolu_exit_1')).toBe(true);
    expect(hasToolStep([planTurn], 'missing')).toBe(false);

    const el = mount(
      <FlowMetaContext.Provider value={{ ...baseMeta, focusTool: { id: 'toolu_exit_1', seq: 1 } }}>
        <TurnView turn={planTurn} />
      </FlowMetaContext.Provider>,
    );
    const blockEl = el.querySelector<HTMLElement>('.cz-prompt-block[data-tool-use-id="toolu_exit_1"]')!;
    const scrollSpy = vi.fn();
    blockEl.scrollIntoView = scrollSpy;

    expect(flashToolElement('missing', { root: el })).toBe(false);
    expect(flashToolElement('toolu_exit_1', { root: el, behavior: 'auto', durationMs: 1400 })).toBe(true);
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
    expect(blockEl.classList.contains('is-flash')).toBe(true);

    vi.advanceTimersByTime(1400);
    expect(blockEl.classList.contains('is-flash')).toBe(false);
  });
});
