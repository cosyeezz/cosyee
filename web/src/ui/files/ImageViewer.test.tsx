// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FilesContext, type FilesApi, type ImageOpenRequest } from './FileContext';
import { ImageThumbs } from './ImageThumbs';
import { ImageViewer } from './ImageViewer';
import { Markdown } from '../flow/Markdown';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function setImageNaturalSize(img: HTMLImageElement, nw: number, nh: number) {
  Object.defineProperty(img, 'naturalWidth', { value: nw, configurable: true });
  Object.defineProperty(img, 'naturalHeight', { value: nh, configurable: true });
  Object.defineProperty(img, 'complete', { value: true, configurable: true });
}

function fireImgLoad(img: HTMLImageElement, nw = 1600, nh = 900) {
  setImageNaturalSize(img, nw, nh);
  act(() => {
    img.dispatchEvent(new Event('load'));
  });
}

function Harness({
  paths,
  markdown,
  withRawUrl = true,
  openSpy,
  revealSpy,
}: {
  paths?: string[];
  markdown?: string;
  withRawUrl?: boolean;
  openSpy: ReturnType<typeof vi.fn>;
  revealSpy?: ReturnType<typeof vi.fn>;
}) {
  const [viewer, setViewer] = useState<(ImageOpenRequest & { opener: HTMLElement | null; nonce: number }) | null>(null);
  const files: FilesApi = {
    cwd: 'F:\\proj',
    open: openSpy,
    reveal: revealSpy,
    ...(withRawUrl
      ? {
          rawUrl: (p) => `data:image/png;base64,${encodeURIComponent(p)}`,
          openImage: (req, opener) =>
            setViewer((v) => ({
              paths: req.paths,
              index: req.index,
              srcs: req.srcs,
              virtual: req.virtual,
              opener: opener ?? (document.activeElement as HTMLElement | null),
              nonce: (v?.nonce ?? 0) + 1,
            })),
        }
      : {}),
  };
  return (
    <FilesContext.Provider value={files}>
      {paths && <ImageThumbs paths={paths} />}
      {markdown != null && <Markdown text={markdown} />}
      {viewer && (
        <ImageViewer
          key={viewer.nonce}
          paths={viewer.paths}
          initialIndex={viewer.index}
          srcs={viewer.srcs}
          virtual={viewer.virtual}
          opener={viewer.opener}
          onClose={() => setViewer(null)}
        />
      )}
    </FilesContext.Provider>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.useRealTimers();
});

function mount(ui: JSX.Element) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(ui));
  return host;
}

describe('ImageViewer', () => {
  it('点缩略图打开查看器并获得焦点，Esc 关闭后焦点还给缩略图', () => {
    const openSpy = vi.fn();
    const el = mount(<Harness paths={['F:\\proj\\a.png', 'F:\\proj\\b.png']} openSpy={openSpy} />);
    const thumbs = el.querySelectorAll<HTMLButtonElement>('.cz-thumb');
    expect(thumbs).toHaveLength(2);

    act(() => thumbs[1]!.click());
    const dialog = document.body.querySelector<HTMLElement>('.cz-iv');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('role')).toBe('dialog');
    expect(dialog!.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog);
    expect(dialog!.querySelector('.cz-iv__name')!.textContent).toBe('b.png');
    expect(dialog!.querySelector('.cz-iv__name')!.getAttribute('title')).toBe('F:\\proj\\b.png');
    expect(dialog!.querySelector('.cz-iv__counter')!.textContent).toBe('2 / 2');
    expect(openSpy).not.toHaveBeenCalled();

    // Esc 关闭并在动画结束后还焦点给触发的缩略图
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(document.body.querySelector('.cz-iv')).toBeNull();
    expect(document.activeElement).toBe(thumbs[1]);
  });

  it('← / → 键切换同组图片，切换后缩放复位', () => {
    const openSpy = vi.fn();
    const el = mount(<Harness paths={['F:\\proj\\one.png', 'F:\\proj\\two.png', 'F:\\proj\\three.png']} openSpy={openSpy} />);
    const thumbs = el.querySelectorAll<HTMLButtonElement>('.cz-thumb');

    act(() => thumbs[0]!.click());
    const dialog = document.body.querySelector<HTMLElement>('.cz-iv')!;
    expect(dialog.querySelector('.cz-iv__counter')!.textContent).toBe('1 / 3');
    expect(dialog.querySelector('.cz-iv__name')!.textContent).toBe('one.png');

    // 先加载第一张（1600x900，在 1280x900 下 fitScale = (1280-96)/1600 = 0.74 → 74%）并放大到 100%
    const img1 = dialog.querySelector<HTMLImageElement>('.cz-iv__img')!;
    fireImgLoad(img1, 1600, 900);
    expect(dialog.querySelector('.cz-iv__pct')!.textContent).toBe('74%');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    expect(dialog.querySelector('.cz-iv__pct')!.textContent).toBe('100%');

    // → 切到第二张，缩放复位到新图的适应比例
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(dialog.querySelector('.cz-iv__counter')!.textContent).toBe('2 / 3');
    expect(dialog.querySelector('.cz-iv__name')!.textContent).toBe('two.png');
    const img2 = dialog.querySelector<HTMLImageElement>('.cz-iv__img')!;
    fireImgLoad(img2, 1600, 900);
    expect(dialog.querySelector('.cz-iv__pct')!.textContent).toBe('74%');

    // ← 切回第一张
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(dialog.querySelector('.cz-iv__counter')!.textContent).toBe('1 / 3');
    expect(dialog.querySelector('.cz-iv__name')!.textContent).toBe('one.png');
  });

  it('键盘 + / - / 1 / 0 缩放改变百分比，≥300% 时启用 pixelated', () => {
    const openSpy = vi.fn();
    const el = mount(<Harness paths={['F:\\proj\\shot.png']} openSpy={openSpy} />);
    act(() => el.querySelector<HTMLButtonElement>('.cz-thumb')!.click());

    const dialog = document.body.querySelector<HTMLElement>('.cz-iv')!;
    const img = dialog.querySelector<HTMLImageElement>('.cz-iv__img')!;
    fireImgLoad(img, 1600, 900);
    const pctEl = () => dialog.querySelector('.cz-iv__pct')!.textContent;

    expect(pctEl()).toBe('74%');

    // + 放大一次（74% * 1.25 ≈ 93%）
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
    });
    expect(pctEl()).toBe('93%');

    // - 缩小回 74%
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', bubbles: true }));
    });
    expect(pctEl()).toBe('74%');

    // 1 切到 100%
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    });
    expect(pctEl()).toBe('100%');
    expect(img.classList.contains('is-pixelated')).toBe(false);

    // 连续 + 放大到 >= 300%
    for (let i = 0; i < 6; i++) {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', bubbles: true }));
      });
    }
    expect(parseInt(pctEl()!, 10)).toBeGreaterThanOrEqual(300);
    expect(img.classList.contains('is-pixelated')).toBe(true);

    // 0 回到适应窗口
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
    });
    expect(pctEl()).toBe('74%');
    expect(img.classList.contains('is-pixelated')).toBe(false);
  });

  it('加载失败显示错误文案和「在预览中打开」按钮，点击转交 files.open', () => {
    const openSpy = vi.fn();
    const el = mount(<Harness paths={['F:\\proj\\broken.png']} openSpy={openSpy} />);
    act(() => el.querySelector<HTMLButtonElement>('.cz-thumb')!.click());

    const dialog = document.body.querySelector<HTMLElement>('.cz-iv')!;
    const img = dialog.querySelector<HTMLImageElement>('.cz-iv__img')!;
    act(() => {
      img.dispatchEvent(new Event('error'));
    });

    expect(dialog.querySelector('.cz-iv__state.is-error')?.textContent).toContain('无法加载图片');
    const fallbackBtn = dialog.querySelector<HTMLButtonElement>('.cz-iv__fallback')!;
    expect(fallbackBtn.textContent).toBe('在预览中打开');

    act(() => fallbackBtn.click());
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(document.body.querySelector('.cz-iv')).toBeNull();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0]![0]).toEqual({ path: 'F:\\proj\\broken.png' });
  });

  it('Markdown 图片链接：有 rawUrl 时打开查看器，没有 rawUrl 时保持 files.open', () => {
    const openSpy1 = vi.fn();
    const el1 = mount(<Harness markdown="看 [图](shots/a.png)" withRawUrl={true} openSpy={openSpy1} />);
    const link1 = el1.querySelector<HTMLButtonElement>('button.cz-filelink')!;
    act(() => link1.click());
    expect(document.body.querySelector('.cz-iv')).not.toBeNull();
    expect(openSpy1).not.toHaveBeenCalled();

    // 卸载第一个，测无 rawUrl 时退回 files.open
    act(() => root?.unmount());
    host?.remove();
    const openSpy2 = vi.fn();
    const el2 = mount(<Harness markdown="看 [图](shots/a.png)" withRawUrl={false} openSpy={openSpy2} />);
    const link2 = el2.querySelector<HTMLButtonElement>('button.cz-filelink')!;
    act(() => link2.click());
    expect(document.body.querySelector('.cz-iv')).toBeNull();
    expect(openSpy2).toHaveBeenCalledTimes(1);
    expect(openSpy2.mock.calls[0]![0]).toEqual({ path: 'F:\\proj\\shots\\a.png' });
  });

  it('Markdown 本地图片 ![]()：显示缩略图，点击打开查看器；读取失败退回链接文字，不留破图', () => {
    const openSpy = vi.fn();
    const el = mount(<Harness markdown="截图：![登录页](shots/login.png)" openSpy={openSpy} />);
    const thumb = el.querySelector<HTMLButtonElement>('button.cz-thumb--md')!;
    expect(thumb.dataset.filePath).toBe('F:\\proj\\shots\\login.png');
    const img = thumb.querySelector('img')!;
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${encodeURIComponent('F:\\proj\\shots\\login.png')}`);
    act(() => thumb.click());
    expect(document.body.querySelector('.cz-iv__name')?.textContent).toBe('login.png');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      vi.advanceTimersByTime(300);
    });

    act(() => {
      img.dispatchEvent(new Event('error'));
    });
    expect(el.querySelector('.cz-thumb--md')).toBeNull();
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('button.cz-filelink')?.textContent).toBe('登录页');
  });

  it('Markdown 网络图片：点击按原地址放大，不提供文件操作；地址被安全过滤时只显示说明文字', () => {
    const openSpy = vi.fn();
    const revealSpy = vi.fn();
    const el = mount(<Harness markdown="![图](https://example.com/a.png) ![坏](javascript:alert(1))" openSpy={openSpy} revealSpy={revealSpy} />);
    const imgs = el.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(el.textContent).toContain('坏');
    act(() => el.querySelector<HTMLButtonElement>('button.cz-thumb--md')!.click());
    const dialog = document.body.querySelector<HTMLElement>('.cz-iv')!;
    expect(dialog.querySelector('.cz-iv__img')?.getAttribute('src')).toBe('https://example.com/a.png');
    expect(dialog.querySelector('[aria-label="在文件管理器中显示"]')).toBeNull();
  });
});
