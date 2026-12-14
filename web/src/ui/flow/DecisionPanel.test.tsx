// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Decision, Turn } from '@cosyee/shared';
import { clearDecisions, setDecisions } from '../../core/decisions';
import { SessionDock } from './SessionDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => { clearDecisions(); });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  clearDecisions();
});

const d = (text: string, at = 1_700_000_000_000): Decision => ({ text, at });

function makeTurn(over: Partial<Turn> = {}): Turn {
  return {
    id: 't1',
    userText: 'hi',
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    subagents: [],
    skills: [],
    answer: 'ok',
    startedAt: 1_700_000_000_000,
    ...over,
  };
}

async function renderDock(opts: {
  sessionKey: string | null;
  turns?: readonly Turn[];
  items?: Decision[];
  onCorrect?: (text: string) => void;
}) {
  if (opts.sessionKey && opts.items !== undefined) setDecisions(opts.sessionKey, opts.items);
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => {
    root!.render(
      <SessionDock
        turns={opts.turns ?? [makeTurn()]}
        sessionKey={opts.sessionKey}
        onCorrectDecision={opts.onCorrect}
      />,
    );
  });
}

const headBtn = () => host!.querySelector<HTMLButtonElement>('.cz-flow__decisions .cz-dock__head');
const rows = () => [...host!.querySelectorAll<HTMLButtonElement>('.cz-decision__row')];
const details = () => [...host!.querySelectorAll<HTMLElement>('.cz-decision__detail')];
const click = async (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

describe('SessionDock 纪要面板', () => {
  it('没有纪要且没有其它活动时整块不渲染', async () => {
    await renderDock({ sessionKey: 's1', items: [] });
    expect(host!.innerHTML).toBe('');
  });

  it('非活动轮默认收起为标题行，点击标题展开按顺序显示序号与第一句', async () => {
    await renderDock({
      sessionKey: 's1',
      items: [
        d('第一条。第二句不显示'),
        d('第二条\n第二行'),
        d('第三条'),
      ],
    });
    expect(headBtn()?.textContent).toBe('已记录 3 条纪要');
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(0);

    await click(headBtn()!);
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('true');
    expect(rows().map((r) => `${r.querySelector('.cz-decision__no')?.textContent}${r.querySelector('.cz-flow__agent-title')?.textContent}`)).toEqual([
      '#1第一条',
      '#2第二条',
      '#3第三条',
    ]);
  });

  it('当前活动轮记录纪要时自动展开，流式执行中显示动态标题，轮次结束后自动收起', async () => {
    const busyTurn = makeTurn({
      status: 'running',
      steps: [{
        kind: 'tool',
        id: 'step-1',
        name: 'mcp__cosyee__record_decision',
        input: { text: '结论 A' },
        summary: 'record_decision: 结论 A',
        streaming: true,
      }],
    });
    await renderDock({ sessionKey: 's1', turns: [busyTurn], items: [d('结论 A')] });
    expect(headBtn()?.textContent).toBe('正在记录纪要 … 共 1 条');
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('true');
    expect(rows()).toHaveLength(1);

    // 工具完成但当前轮仍在继续：保持展开，标题变为已记录
    const liveTurn = makeTurn({
      status: 'running',
      steps: [{
        kind: 'tool',
        id: 'step-1',
        name: 'mcp__cosyee__record_decision',
        input: { text: '结论 A' },
        summary: 'record_decision: 结论 A',
        streaming: false,
        result: { content: '已记录 1 条。', isError: false },
      }],
    });
    await renderDock({ sessionKey: 's1', turns: [liveTurn] });
    expect(headBtn()?.textContent).toBe('已记录 1 条纪要');
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('true');

    // 当前轮结束：自动收起成一行标题
    const doneTurn = makeTurn({
      status: 'done',
      steps: liveTurn.steps,
    });
    await renderDock({ sessionKey: 's1', turns: [doneTurn] });
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(0);
  });

  it('点击纪要行在行内展开 Markdown 全文，「纠正」触发回调并收起详情', async () => {
    const onCorrect = vi.fn();
    await renderDock({
      sessionKey: 's1',
      items: [d('**加粗** 的结论。后面还有补充')],
      onCorrect,
    });
    await click(headBtn()!);
    expect(rows()).toHaveLength(1);
    expect(details()).toHaveLength(0);

    await click(rows()[0]!);
    expect(rows()[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(details()).toHaveLength(1);
    expect(details()[0]!.querySelector('strong')?.textContent).toBe('加粗');
    expect(details()[0]!.textContent).toContain('后面还有补充');

    const correctBtn = details()[0]!.querySelector<HTMLButtonElement>('.cz-decision__correct');
    expect(correctBtn?.textContent).toBe('纠正');
    await click(correctBtn!);
    expect(onCorrect).toHaveBeenCalledWith('**加粗** 的结论。后面还有补充');
    expect(details()).toHaveLength(0);
  });

  it('切换会话时面板展开态复位', async () => {
    setDecisions('s2', [d('另一会话结论')]);
    await renderDock({ sessionKey: 's1', items: [d('结论 1')] });
    await click(headBtn()!);
    expect(rows()).toHaveLength(1);

    await renderDock({ sessionKey: 's2' });
    expect(headBtn()?.textContent).toBe('已记录 1 条纪要');
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(0);
  });
});
