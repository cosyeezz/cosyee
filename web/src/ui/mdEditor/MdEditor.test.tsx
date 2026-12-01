// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('./CodePane', () => ({
  default: function MockCodePane({
    value,
    onChange,
    onSave,
    onScrollRatio,
  }: {
    value: string;
    onChange: (v: string) => void;
    onSave?: () => void;
    onScrollRatio?: (r: number) => void;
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
        onScroll={() => onScrollRatio?.(0.5)}
      />
    );
  },
}));

import { MdEditor, type MdEditorProps } from './MdEditor';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

async function mount(props: Partial<MdEditorProps> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const full: MdEditorProps = {
    value: '# 标题\n\n正文内容',
    onChange: vi.fn(),
    storageKey: 'test.mde',
    ...props,
  };
  await act(async () => {
    root!.render(<MdEditor {...full} />);
  });
  return { el: host, props: full };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

describe('MdEditor', () => {
  it('模式切换与 localStorage 持久化（编辑 / 分栏 / 预览）', async () => {
    const { el } = await mount({ storageKey: 'mde.mode.test', initialMode: 'split' });
    const radios = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.map((b) => b.textContent)).toEqual(['编辑', '分栏', '预览']);
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true');
    expect(el.querySelector('[data-pane="edit"]')).not.toBeNull();
    expect(el.querySelector('[data-pane="preview"]')).not.toBeNull();

    // 切到「编辑」
    await act(async () => {
      radios[0]!.click();
    });
    expect(localStorage.getItem('mde.mode.test.mode')).toBe('edit');
    expect(el.querySelector('[data-pane="edit"]')).not.toBeNull();
    expect(el.querySelector('[data-pane="preview"]')).toBeNull();

    // 切到「预览」
    await act(async () => {
      radios[2]!.click();
    });
    expect(localStorage.getItem('mde.mode.test.mode')).toBe('preview');
    expect(el.querySelector('[data-pane="edit"]')).toBeNull();
    expect(el.querySelector('[data-pane="preview"]')).not.toBeNull();

    // 重新挂载应恢复持久化的 preview 模式
    act(() => root?.unmount());
    host?.remove();
    const remount = await mount({ storageKey: 'mde.mode.test', initialMode: 'split' });
    expect(remount.el.querySelector('.cz-mde')!.getAttribute('data-mode')).toBe('preview');
    expect(remount.el.querySelector('[data-pane="edit"]')).toBeNull();
  });

  it('分隔条键盘调节：←/→ 步进 2%、Shift 步进 10%，并夹在 20–80 且持久化', async () => {
    const { el } = await mount({ storageKey: 'mde.ratio.test', initialMode: 'split' });
    const sep = el.querySelector<HTMLElement>('[role="separator"]')!;
    expect(sep).not.toBeNull();
    expect(sep.getAttribute('aria-valuenow')).toBe('50');

    // ArrowRight +2 -> 52
    await act(async () => {
      sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(sep.getAttribute('aria-valuenow')).toBe('52');
    expect(localStorage.getItem('mde.ratio.test.ratio')).toBe('52');

    // ArrowLeft -2 -> 50
    await act(async () => {
      sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(sep.getAttribute('aria-valuenow')).toBe('50');

    // Shift + ArrowLeft 4 次 -> 夹到 20
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }));
      });
    }
    expect(sep.getAttribute('aria-valuenow')).toBe('20');
    expect(localStorage.getItem('mde.ratio.test.ratio')).toBe('20');

    // Shift + ArrowRight 8 次 -> 夹到 80
    for (let i = 0; i < 8; i++) {
      await act(async () => {
        sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
      });
    }
    expect(sep.getAttribute('aria-valuenow')).toBe('80');
    expect(localStorage.getItem('mde.ratio.test.ratio')).toBe('80');
  });

  it('左右互换按钮：交换面板顺序并持久化到 localStorage', async () => {
    const { el } = await mount({ storageKey: 'mde.swap.test', initialMode: 'split' });
    const paneOrder = (container: HTMLElement) =>
      Array.from(container.querySelectorAll<HTMLElement>('.cz-mde__pane')).map((n) => n.dataset.pane);

    expect(paneOrder(el)).toEqual(['edit', 'preview']);
    const swapBtn = el.querySelector<HTMLButtonElement>('[aria-label="左右互换"]')!;
    expect(swapBtn).not.toBeNull();

    await act(async () => {
      swapBtn.click();
    });
    expect(paneOrder(el)).toEqual(['preview', 'edit']);
    expect(localStorage.getItem('mde.swap.test.swapped')).toBe('1');

    // 重新挂载应保持互换后的顺序
    act(() => root?.unmount());
    host?.remove();
    const remount = await mount({ storageKey: 'mde.swap.test', initialMode: 'split' });
    expect(paneOrder(remount.el)).toEqual(['preview', 'edit']);
  });

  it('只读模式：只有预览区，模式切换与分隔条隐藏', async () => {
    localStorage.setItem('mde.ro.test.mode', 'edit');
    const { el } = await mount({ storageKey: 'mde.ro.test', readOnly: true });
    expect(el.querySelector('[role="radiogroup"]')).toBeNull();
    expect(el.querySelector('[role="separator"]')).toBeNull();
    expect(el.querySelector('[data-pane="edit"]')).toBeNull();
    expect(el.querySelector('[data-pane="preview"]')).not.toBeNull();
    expect(el.querySelector('.cz-mde__preview-inner h1')!.textContent).toBe('标题');
  });

  it('frontmatter 渲染为顶部键值小卡，且不进入正文', async () => {
    const md = [
      '---',
      'name: ui-design',
      'tags: [motion, css, markdown]',
      'description: 通用文档编辑',
      '---',
      '',
      '# 正文标题',
      '',
      '正文段落',
    ].join('\n');
    const { el } = await mount({ storageKey: 'mde.fm.test', initialMode: 'preview', value: md });
    const fm = el.querySelector('.cz-mde__fm');
    expect(fm).not.toBeNull();
    const keys = Array.from(fm!.querySelectorAll('.cz-mde__fm-key')).map((n) => n.textContent);
    expect(keys).toEqual(['name', 'tags', 'description']);
    const tags = Array.from(fm!.querySelectorAll('.cz-mde__fm-tag')).map((n) => n.textContent);
    expect(tags).toEqual(['motion', 'css', 'markdown']);
    // 正文只渲染 # 正文标题，不含 YAML 字段名
    const bodyText = el.querySelector('.cz-flow__md')!.textContent ?? '';
    expect(bodyText).toContain('正文标题');
    expect(bodyText).not.toContain('ui-design');
  });

  it('Ctrl+S / Cmd+S 调用 onSave 且不重复触发；dirty 显示未保存小点', async () => {
    const onSave = vi.fn();
    const { el } = await mount({ storageKey: 'mde.save.test', initialMode: 'split', onSave, dirty: true });
    expect(el.querySelector('.cz-mde__dirty')).not.toBeNull();
    expect(el.querySelector('.cz-mde__dirty')!.textContent).toContain('未保存');

    // 在编辑区触发 Ctrl+S（CodePane 消费并 preventDefault，根节点不重复触发）
    const ta = el.querySelector<HTMLTextAreaElement>('[data-testid="mock-code-pane"]')!;
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);

    // 在预览区触发 Cmd+S（根节点捕获）
    const preview = el.querySelector<HTMLElement>('[data-pane="preview"]')!;
    await act(async () => {
      preview.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(onSave).toHaveBeenCalledTimes(2);
  });
});
