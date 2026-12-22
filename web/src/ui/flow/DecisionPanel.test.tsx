// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Decision, Turn } from '@cosyee/shared';
import { api } from '../../core/api';
import { clearDecisions, setDecisions } from '../../core/decisions';
import { DecisionList, splitDetailIds, type LoadNoteDetail } from './DecisionPanel';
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
  vi.restoreAllMocks();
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
  archived?: number;
  onCorrect?: (text: string) => void;
}) {
  if (opts.sessionKey && opts.items !== undefined) setDecisions(opts.sessionKey, opts.items, opts.archived);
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
  it('点行尾编号才读取当前会话的详情，重渲染不重复请求', async () => {
    const spy = vi.spyOn(api, 'noteDetail').mockResolvedValue({ text: '编号详情' });
    const props = { sessionKey: 's1', items: [d('主条目 #3')] };
    await renderDock(props);
    await click(headBtn()!);
    expect(spy).not.toHaveBeenCalled();
    await click(host!.querySelector<HTMLButtonElement>('.cz-decision__ref')!);
    expect(spy).toHaveBeenCalledWith('s1', '3');
    expect(host!.querySelector('.cz-decision__note')?.textContent).toContain('编号详情');
    await renderDock(props);
    expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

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

  it('当前活动轮记录纪要时默认仍收起，busy 状态显示动态标题，轮次结束后保持收起，可手动展开', async () => {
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
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(0);

    // 工具完成但当前轮仍在继续：仍保持默认收起，标题变为已记录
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
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(0);

    // 当前轮结束：仍收起，可手动点击展开
    const doneTurn = makeTurn({
      status: 'done',
      steps: liveTurn.steps,
    });
    await renderDock({ sessionKey: 's1', turns: [doneTurn] });
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(0);
    await click(headBtn()!);
    expect(headBtn()?.getAttribute('aria-expanded')).toBe('true');
    expect(rows()).toHaveLength(1);
  });

  it('有归档时标题追加计数，展开后懒加载只读归档并只显示已移出当前纪要的条目', async () => {
    const archiveSpy = vi.spyOn(api, 'decisionArchive').mockResolvedValue({
      archivedCount: 3,
      versions: [
        { version: 2, at: '2026-01-02T03:04:05.000Z', from: 4, to: 2, items: ['保留条目', '旧条目 A'] },
        { version: 1, at: '2026-01-01T00:00:00.000Z', from: 3, to: 2, items: ['保留条目', '旧条目 B', '旧条目 C'] },
      ],
    });
    await renderDock({
      sessionKey: 's1',
      items: [d('保留条目'), d('当前新增')],
      archived: 3,
    });
    expect(headBtn()?.textContent).toBe('已记录 2 条纪要 · 已归档 3 条');
    await click(headBtn()!);
    expect(rows()).toHaveLength(2);
    const toggle = host!.querySelector<HTMLButtonElement>('.cz-decision__archive-toggle');
    expect(toggle?.textContent).toBe('查看归档');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(archiveSpy).not.toHaveBeenCalled();

    await click(toggle!);
    expect(archiveSpy).toHaveBeenCalledWith('s1');
    await act(async () => { await Promise.resolve(); });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const body = host!.querySelector<HTMLElement>('.cz-decision__archive-body')!;
    expect(body.textContent).toContain('第 2 版');
    expect(body.textContent).toContain('第 1 版');
    expect(body.textContent).toContain('旧条目 A');
    expect(body.textContent).toContain('旧条目 B');
    expect(body.textContent).toContain('旧条目 C');
    expect(body.textContent).not.toContain('保留条目');
    expect(body.textContent).not.toContain('当前新增');
    expect(body.querySelectorAll('button')).toHaveLength(0);
    expect([...body.querySelectorAll('time')].map((t) => t.getAttribute('dateTime'))).toEqual([
      '2026-01-02T03:04:05.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);

    // 收起再打开使用已加载的归档，不重复请求
    await click(toggle!);
    await click(toggle!);
    expect(archiveSpy).toHaveBeenCalledTimes(1);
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

describe('纪要编号详情', () => {
  it('只识别行尾的编号', () => {
    expect(splitDetailIds('方案定案 #3')).toEqual({ body: '方案定案', ids: ['3'] });
    expect(splitDetailIds('两份 #3 #12')).toEqual({ body: '两份', ids: ['3', '12'] });
    for (const text of ['修复 #3 的问题', '没有编号', 'a#3', '#标签']) {
      expect(splitDetailIds(text)).toEqual({ body: text, ids: [] });
    }
    expect(splitDetailIds('a#3 #4、#5#4')).toEqual({ body: 'a#3', ids: ['4', '5'] });
    expect(splitDetailIds('#1234567890')).toEqual({ body: '#1234567890', ids: [] });
  });

  it('编号很多的长行也很快', () => {
    const text = `x${' #1'.repeat(100_000)} 尾`;
    const started = performance.now();
    expect(splitDetailIds(text).ids).toEqual([]);
    expect(splitDetailIds(text.slice(0, -2)).body).toBe('x');
    expect(performance.now() - started).toBeLessThan(500);
  });

  const renderList = async (items: Decision[], loadDetail?: LoadNoteDetail) => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(<DecisionList items={items} loadDetail={loadDetail} />); });
  };
  const refs = () => [...host!.querySelectorAll<HTMLButtonElement>('.cz-decision__ref')];

  it('点编号读取并展开详情，再点收起；没有编号的行没有按钮', async () => {
    const load = vi.fn(async (id: string) => (id === '3' ? '详情 **全文**' : null));
    await renderList([d('方案定案 #3 #4'), d('普通一条')], load);
    expect(refs().map((el) => el.textContent)).toEqual(['#3', '#4']);
    expect(load).not.toHaveBeenCalled();
    await act(async () => { refs()[0]!.click(); });
    expect(host!.querySelector('.cz-decision__note strong')?.textContent).toBe('全文');
    await act(async () => { refs()[1]!.click(); });
    expect(host!.querySelector('.cz-decision__note')?.textContent).toBe('没有找到 #4 的详情');
    await act(async () => { refs()[1]!.click(); });
    expect(host!.querySelector('.cz-decision__note')).toBeNull();
  });

  it('读取失败显示原因；没接读取方法时编号按文字显示', async () => {
    await renderList([d('方案定案 #3')], async () => { throw new Error('断开连接'); });
    await act(async () => { refs()[0]!.click(); });
    expect(host!.querySelector('.cz-decision__note')?.textContent).toBe('读取失败：断开连接');
    act(() => root!.unmount());
    host!.remove();
    await renderList([d('方案定案 #3')]);
    expect(refs()).toHaveLength(0);
    expect(host!.querySelector('.cz-flow__agent-title')?.textContent).toBe('方案定案 #3');
  });
});
