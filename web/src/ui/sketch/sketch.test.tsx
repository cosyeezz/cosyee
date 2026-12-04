// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FlowMetaContext, defaultSkillLoader } from '../flow/flowContext';
import SketchBlock from './SketchBlock';
import { hashSrc, hideOpenSketch, loadEdited, loadPending, saveEdit, sketchKind, takeSketchEdits } from './sketchEdits';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = 'sketch layout\nrow gap=20\n  box a 甲\n  box b 乙';

beforeEach(() => window.localStorage.clear());

describe('sketchEdits', () => {
  it('流式时末尾未闭合的 sketch 块换成占位，已闭合的原样保留', () => {
    const closed = '前文\n```sketch\nsketch idea\n```\n后文';
    expect(hideOpenSketch(closed)).toBe(closed);
    expect(hideOpenSketch('前文\n```sketch\nsketch idea\nhub')).toBe('前文\n*（草图绘制中…）*');
    expect(hideOpenSketch('```js\nx\n```\n```sketch\nsketch layout')).toBe('```js\nx\n```\n*（草图绘制中…）*');
    expect(hideOpenSketch('```bash\necho ```sketch')).toBe('```bash\necho ```sketch');
  });

  it('改动按会话暂存，发消息时追加并清空，还原后移出待带回', () => {
    const h = hashSrc(SRC);
    const edited = SRC + '\nmove a 10,0';
    saveEdit('s1', h, SRC, edited, 'move');
    saveEdit('s1', h, SRC, edited.replace('甲', '丙'), 'label');
    expect(loadEdited('s1', h)).toBe(edited.replace('甲', '丙'));
    expect(loadPending('s1')).toHaveLength(1);
    expect(loadPending('s1')[0]!.ops).toEqual(['move', 'label']);
    expect(loadPending('s2')).toEqual([]);

    const r = takeSketchEdits('s1', '看看这样行不行');
    expect(r.text).toBe('看看这样行不行\n\n我在画布上改了草图：\n\n```sketch\n' + edited.replace('甲', '丙') + '\n```');
    expect(r.reports[0]!.title).toBe('用户调整草图：layout：move+label');
    expect(loadPending('s1')).toEqual([]);
    expect(loadEdited('s1', h)).not.toBeNull();
    expect(takeSketchEdits('s1', 'x')).toEqual({ text: 'x', reports: [] });

    saveEdit('s1', h, SRC, edited, 'move');
    saveEdit('s1', h, SRC, SRC, null);
    expect(loadPending('s1')).toEqual([]);
    expect(loadEdited('s1', h)).toBeNull();
  });

  it('草图类型标签', () => {
    expect(sketchKind('sketch idea\ncompare\n  a')).toBe('idea/compare');
    expect(sketchKind('sketch layout 960\nwin x')).toBe('layout');
  });
});

describe('SketchBlock', () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const mount = (src: string, sessionId?: string) =>
    act(() =>
      root.render(
        <FlowMetaContext.Provider value={{ mcpServers: [], loadSkill: defaultSkillLoader, sessionId }}>
          <SketchBlock src={src} />
        </FlowMetaContext.Provider>,
      ),
    );

  it('画出元素，可切到源码', () => {
    mount(SRC);
    expect(host.querySelectorAll('.cz-sketch__item').length).toBeGreaterThanOrEqual(2);
    expect(host.textContent).toContain('甲');
    const toggle = [...host.querySelectorAll('button')].find((b) => b.textContent === '源码')!;
    act(() => toggle.click());
    expect(host.querySelector('pre code')?.textContent).toBe(SRC);
  });

  it('双击改字写回源码并进入待带回', () => {
    mount(SRC, 's9');
    const item = [...host.querySelectorAll('.cz-sketch__item')].find((g) => g.textContent === '甲')!;
    act(() => item.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const input = host.querySelector('input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, '丁');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(loadPending('s9')[0]!.src).toContain('box a 丁');
    expect(host.textContent).toContain('丁');
    expect(host.textContent).toContain('随下条消息带上');
  });

  it('源码有错时直接显示源码和问题数', () => {
    mount('box a 甲');
    expect(host.querySelector('svg')).toBeNull();
    expect(host.querySelector('pre code')?.textContent).toBe('box a 甲');
    expect(host.textContent).toMatch(/\d+ 个问题/);
  });
});

vi.mock('../../core/api', () => ({ api: { evolveReport: vi.fn(() => Promise.resolve({ ok: true })) } }));
