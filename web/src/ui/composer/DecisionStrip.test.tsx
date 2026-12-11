// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Decision } from '@cosyee/shared';
import { clearDecisions, setDecisions } from '../../core/decisions';
import { DecisionStrip } from './DecisionStrip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => { clearDecisions(); });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  clearDecisions();
  document.querySelectorAll('.cz-dstrip__card').forEach((el) => el.remove());
});

const d = (n: number, over: Partial<Decision> = {}): Decision => ({
  n, at: 1_700_000_000_000, decision: `结论 ${n}`, reason: '', source: 'model', ...over,
});

async function mount(sessionId: string | null, items?: Decision[]) {
  if (sessionId && items) setDecisions(sessionId, items);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<DecisionStrip sessionId={sessionId} />));
}

const chips = () => [...host!.querySelectorAll<HTMLButtonElement>('.cz-dstrip__chip')];
const cards = () => [...document.querySelectorAll<HTMLElement>('.cz-dstrip__card')];
const click = async (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

describe('DecisionStrip', () => {
  it('没有定稿时整条不渲染', async () => {
    await mount('s1', []);
    expect(host!.innerHTML).toBe('');
    await mount('s1');
    expect(host!.innerHTML).toBe('');
  });

  it('列出有效条目，被取代的不出现，来源有对应的类名', async () => {
    await mount('s1', [
      d(1, { decision: '第一条' }),
      d(2, { decision: '第二条\n第二行', replaces: 1, source: 'correction' }),
      d(3, { decision: '第三条', source: 'user' }),
    ]);
    expect(chips().map((b) => b.textContent)).toEqual(['#2第二条', '#3第三条']);
    expect(chips()[0].classList.contains('is-correction')).toBe(true);
    expect(chips()[1].classList.contains('is-user')).toBe(true);
    expect(chips()[0].getAttribute('aria-expanded')).toBe('false');
  });

  it('点胶囊浮出 Markdown 卡片，再点关闭', async () => {
    await mount('s1', [d(1, { decision: '**加粗** 的结论', reason: '理由一句' })]);
    await click(chips()[0]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0].textContent).toContain('加粗');
    expect(cards()[0].querySelector('strong')?.textContent).toBe('加粗');
    expect(cards()[0].textContent).toContain('理由一句');
    expect(chips()[0].getAttribute('aria-expanded')).toBe('true');

    await click(chips()[0]);
    expect(cards()).toHaveLength(0);
  });

  it('Esc 关闭卡片', async () => {
    await mount('s1', [d(1)]);
    await click(chips()[0]);
    expect(cards()).toHaveLength(1);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(cards()).toHaveLength(0);
  });

  it('换会话后收起，切回来重新出现', async () => {
    setDecisions('s2', [d(5)]);
    await mount('s1', [d(1)]);
    await click(chips()[0]);
    expect(cards()).toHaveLength(1);
    await act(async () => root!.render(<DecisionStrip sessionId="s2" />));
    expect(cards()).toHaveLength(0);
    expect(chips().map((b) => b.textContent)).toEqual(['#5结论 5']);
  });
});
