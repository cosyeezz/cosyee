// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

const d = (text: string, at = 1_700_000_000_000): Decision => ({ text, at });

async function mount(sessionId: string | null, items?: Decision[], onCorrect?: (text: string) => void) {
  if (sessionId && items) setDecisions(sessionId, items);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<DecisionStrip sessionId={sessionId} onCorrect={onCorrect} />));
}

const chips = () => [...host!.querySelectorAll<HTMLButtonElement>('.cz-dstrip__chip')];
const cards = () => [...document.querySelectorAll<HTMLElement>('.cz-dstrip__card')];
const click = async (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

describe('DecisionStrip', () => {
  it('没有纪要时整条不渲染', async () => {
    await mount('s1', []);
    expect(host!.innerHTML).toBe('');
    await mount('s1');
    expect(host!.innerHTML).toBe('');
  });

  it('胶囊按顺序显示序号与第一句', async () => {
    await mount('s1', [
      d('第一条。第二句不显示'),
      d('第二条\n第二行'),
      d('第三条'),
    ]);
    expect(host!.querySelector('.cz-dstrip__lead')?.textContent?.trim()).toBe('纪要');
    expect(chips().map((b) => b.textContent)).toEqual(['#1第一条', '#2第二条', '#3第三条']);
    expect(chips()[0].getAttribute('aria-label')).toBe('第 1 条纪要：第一条');
    expect(chips()[0].getAttribute('aria-expanded')).toBe('false');
  });

  it('点胶囊浮出 Markdown 卡片，底部「纠正」触发回调并关闭卡片', async () => {
    const onCorrect = vi.fn();
    await mount('s1', [d('**加粗** 的结论。后面还有补充')], onCorrect);
    await click(chips()[0]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0].getAttribute('aria-label')).toBe('第 1 条纪要');
    expect(cards()[0].textContent).toContain('加粗');
    expect(cards()[0].querySelector('strong')?.textContent).toBe('加粗');
    expect(cards()[0].textContent).toContain('后面还有补充');
    expect(chips()[0].getAttribute('aria-expanded')).toBe('true');

    const correctBtn = cards()[0].querySelector<HTMLButtonElement>('.cz-dstrip__correct');
    expect(correctBtn?.textContent).toBe('纠正');
    await click(correctBtn!);
    expect(onCorrect).toHaveBeenCalledWith('**加粗** 的结论。后面还有补充');
    expect(cards()).toHaveLength(0);
  });

  it('Esc 关闭卡片', async () => {
    await mount('s1', [d('结论 1')]);
    await click(chips()[0]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0].getAttribute('aria-label')).toBe('第 1 条纪要');
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(cards()).toHaveLength(0);
  });

  it('换会话后收起，切回来重新出现', async () => {
    setDecisions('s2', [d('另一会话结论')]);
    await mount('s1', [d('结论 1')]);
    await click(chips()[0]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0].getAttribute('aria-label')).toBe('第 1 条纪要');
    await act(async () => root!.render(<DecisionStrip sessionId="s2" />));
    expect(cards()).toHaveLength(0);
    expect(chips().map((b) => b.textContent)).toEqual(['#1另一会话结论']);
  });
});
