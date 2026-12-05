// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Attachment } from '@cosyee/shared';
import { UserMessage, pasteName } from './UserMessage';
import { setFlowZoom } from './flowZoom';
import { api } from '../../core/api';
import { FilesContext } from '../files/FileContext';
import { BROWSER_OPEN_EVENT, type BrowserOpenDetail } from '../browser/links';
import { prepareUserMarkdown } from './userMarkdown';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function render(
  text: string,
  attachments: Attachment[] = [],
  onFork?: (stay: boolean) => void,
  peer?: { machine: string; title?: string },
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<UserMessage text={text} attachments={attachments} onFork={onFork} peer={peer} />));
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const att = (kind: Attachment['kind'], label: string, path: string): Attachment => ({ kind, label, path } as Attachment);

describe('UserMessage Markdown', () => {
  it('渲染标题 / 粗体 / 行内代码 / 列表', () => {
    const h = render('# 标题\n\n**粗** 和 `code`\n\n- 一\n- 二');
    expect(h.querySelector('h1')?.textContent).toBe('标题');
    expect(h.querySelector('strong')?.textContent).toBe('粗');
    expect(h.querySelector('p code')?.textContent).toBe('code');
    expect(h.querySelectorAll('li').length).toBe(2);
  });

  it('单个换行保留为换行', () => {
    const h = render('第一行\n第二行\n第三行');
    expect(h.querySelectorAll('p br').length).toBe(2);
    expect(h.querySelectorAll('p').length).toBe(1);
  });

  it('附件占位名渲染成 AttachmentTag，不变成链接', () => {
    const h = render('看 file1 和 img1', [att('file', 'file1', '/a/b.ts'), att('img', 'img1', '/a/c.png')]);
    const tags = h.querySelectorAll('.cz-flow__tag');
    expect(tags.length).toBe(2);
    expect(tags[0].getAttribute('title')).toBe('/a/b.ts');
    expect(tags[0].textContent).toBe('file1');
    expect(tags[1].className).toContain('cz-flow__tag--img');
    expect(h.querySelector('a')).toBeNull();
  });

  it('粗体里的附件也能还原；代码里的占位名保持原样', () => {
    const h = render('**file1** 与 `file1`', [att('file', 'file1', '/a/b.ts')]);
    expect(h.querySelectorAll('.cz-flow__tag').length).toBe(1);
    expect(h.querySelector('strong .cz-flow__tag')).not.toBeNull();
    expect(h.querySelector('code')?.textContent).toBe('file1');
  });

  it('引用块照常渲染在正文之前', () => {
    const h = render('> 被引用\n\n我的回复 **b**');
    expect(h.querySelector('.cz-flow__quote')?.textContent).toBe('被引用');
    expect(h.querySelector('strong')?.textContent).toBe('b');
    expect(h.querySelector('blockquote')).toBeNull();
  });

  it('多段引用：每段一个引用块，按顺序渲染在正文之前', () => {
    const h = render('> 甲\n\n> 乙\n> 乙2\n\n我的回复 **b**');
    const qs = [...h.querySelectorAll('.cz-flow__quote')];
    expect(qs.map((q) => q.textContent)).toEqual(['甲', '乙\n乙2']);
    expect(h.querySelector('strong')?.textContent).toBe('b');
    expect(h.querySelector('blockquote')).toBeNull();
    expect(h.querySelector('.cz-umd')?.textContent).toContain('我的回复');
  });

  it('每段引用后紧跟它自己的回复', () => {
    const h = render('> 用哪台设备？\n\n三者都有\n\n> 要不要配置？\n\n最好不配置');
    const parts = [...h.querySelectorAll('.cz-flow__qpart')];
    expect(parts.map((p) => [p.querySelector('.cz-flow__quote')?.textContent, p.querySelector('.cz-umd')?.textContent?.trim()]))
      .toEqual([['用哪台设备？', '三者都有'], ['要不要配置？', '最好不配置']]);
  });

  it('多段引用没有正文时不渲染空的 Markdown 容器', () => {
    const h = render('> 甲\n\n> 乙');
    expect(h.querySelectorAll('.cz-flow__quote')).toHaveLength(2);
    expect(h.querySelector('.cz-umd')).toBeNull();
  });

  it('没有引用时不渲染引用块', () => {
    expect(render('普通消息').querySelector('.cz-flow__quote')).toBeNull();
  });

  it('只有引用没有正文时不渲染空的 Markdown 容器', () => {
    const h = render('> 只有引用');
    expect(h.querySelector('.cz-flow__quote')).not.toBeNull();
    expect(h.querySelector('.cz-umd')).toBeNull();
  });

  it('原始 HTML 按字面显示，不丢内容', () => {
    const h = render('用 <div> 包起来');
    expect(h.textContent).toContain('<div>');
  });

  it('围栏代码块带复制按钮，内部换行与星号不被处理', () => {
    const h = render('```ts\nconst a = 1;\n**x**\n```');
    expect(h.querySelector('.cz-flow__code-lang')?.textContent).toBe('ts');
    expect(h.querySelector('pre')?.textContent).toContain('**x**');
    expect(h.querySelector('.cz-flow__code-pre strong')).toBeNull();
  });

  it('链接在新标签页打开', () => {
    const h = render('[站点](https://example.com)');
    const a = h.querySelector('a')!;
    expect(a.getAttribute('href')).toBe('https://example.com');
    expect(a.getAttribute('target')).toBe('_blank');
  });

  it('普通左键点链接和图片链接：交给内置浏览器面板打开（cosyee:browser-open 被收下），修饰键走 openExternal', () => {
    const urls: string[] = [];
    const ext = vi.fn().mockResolvedValue(undefined);
    window.__cosyeeOpenExternal = ext;
    const claim = (e: Event) => {
      urls.push((e as CustomEvent<BrowserOpenDetail>).detail.url);
      e.preventDefault();
    };
    // window 上看默认打开方式有没有被取消，看完取消掉，免得 jsdom 去导航
    let prevented: boolean[] = [];
    const spy = (e: Event) => {
      prevented.push(e.defaultPrevented);
      e.preventDefault();
    };
    window.addEventListener(BROWSER_OPEN_EVENT, claim);
    window.addEventListener('click', spy);
    try {
      const h = render('[站点](https://example.com) ![图](https://example.com/a.png)');
      for (const a of h.querySelectorAll('a')) {
        act(() => { a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
      }
      expect(urls).toEqual(['https://example.com', 'https://example.com/a.png']);
      expect(prevented).toEqual([true, true]);
      prevented = [];
      act(() => { h.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, shiftKey: true })); });
      expect(prevented).toEqual([true]);
      expect(urls).toHaveLength(2);
      expect(ext).toHaveBeenCalledWith('https://example.com');
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, claim);
      window.removeEventListener('click', spy);
      delete window.__cosyeeOpenExternal;
    }
  });

  it('行内代码为 http(s) URL 时渲染成可点链接包裹 <code>，围栏代码块不受影响', () => {
    const urls: string[] = [];
    const claim = (e: Event) => {
      urls.push((e as CustomEvent<BrowserOpenDetail>).detail.url);
      e.preventDefault();
    };
    window.addEventListener(BROWSER_OPEN_EVENT, claim);
    try {
      const h = render('看 `https://example.com/u` 和 `not-a-url`\n\n```\nhttps://example.com/block\n```');
      const links = Array.from(h.querySelectorAll('a'));
      expect(links).toHaveLength(1);
      const a = links[0]!;
      expect(a.getAttribute('href')).toBe('https://example.com/u');
      expect(a.querySelector('code')?.textContent).toBe('https://example.com/u');
      act(() => { a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
      expect(urls).toEqual(['https://example.com/u']);
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, claim);
    }
  });
});

describe('UserMessage 气泡左侧的复制 / 分支', () => {
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  const btns = (h: HTMLElement) => [...h.querySelectorAll<HTMLButtonElement>('.cz-flow__acts .cz-flow__icon-btn')];
  afterEach(() => { vi.restoreAllMocks(); });

  it('不传 onFork 时只有复制按钮；传了则分支在复制之前', () => {
    expect(btns(render('你好')).map((b) => b.getAttribute('aria-label'))).toEqual(['复制原文']);
    expect(btns(render('你好', [], () => {})).map((b) => b.getAttribute('aria-label')))
      .toEqual(['从这条消息之前分支', '复制原文']);
  });

  it('复制的是占位名还原后的原文（@"绝对路径"），复制后短暂提示已复制', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const h = render('改 file1', [att('file', 'file1', 'C:\\a b\\c.ts')]);
    const copy = btns(h)[0]!;
    click(copy);
    await act(async () => { await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith('改 @"C:\\a b\\c.ts"');
    expect(copy.getAttribute('title')).toBe('已复制');
  });

  it('分支按钮弹出两种去向，选中后带上 stay', () => {
    const onFork = vi.fn();
    const h = render('你好', [], onFork);
    const rows = () => [...document.querySelectorAll('.cz-menu__row')];
    click(btns(h)[0]!);
    expect(rows().map((r) => r.querySelector('.cz-menu__label')?.textContent)).toEqual(['分支并切过去', '分支，留在当前会话']);
    click(rows()[1]!);
    expect(onFork).toHaveBeenCalledWith(true);
    expect(rows()).toHaveLength(0); // 选完菜单关闭

    click(btns(h)[0]!);
    click(rows()[0]!);
    expect(onFork).toHaveBeenLastCalledWith(false);
  });
});

describe('prepareUserMarkdown', () => {
  it('段落内换行补硬换行，空行 / 代码块内不补', () => {
    expect(prepareUserMarkdown('a\nb\n\nc', [])).toBe('a  \nb\n\nc');
    expect(prepareUserMarkdown('```\na\nb\n```', [])).toBe('```\na\nb\n```');
  });
  it('已有硬换行的行不重复补', () => {
    expect(prepareUserMarkdown('a  \nb', [])).toBe('a  \nb');
  });
});

describe('UserMessage 附件标签预览（与输入框标签同一个浮窗）', () => {
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('点击标签弹出预览（显示路径），再点关闭；Esc 也能关', () => {
    const h = render('看 file1', [att('file', 'file1', '/a/b.ts')]);
    const tag = h.querySelector('.cz-flow__tag')!;
    click(tag);
    expect(document.querySelector('.cz-preview__path')?.textContent).toBe('/a/b.ts');
    click(tag);
    expect(document.querySelector('.cz-preview')).toBeNull();
    click(tag);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.querySelector('.cz-preview')).toBeNull();
  });

  it('有会话上下文时按文件预览接口取大小；图片显示缩略图', async () => {
    const spy = vi.spyOn(api, 'filePreview').mockResolvedValue({
      name: 'c.png', path: '/w/c.png', size: 2048, mtime: 0, kind: 'image', mimeType: 'image/png',
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(
      <FilesContext.Provider value={{ cwd: '/w', session: 's1', open: () => {} }}>
        <UserMessage text="img1" attachments={[att('img', 'img1', '/w/c.png')]} />
      </FilesContext.Provider>,
    ));
    click(host.querySelector('.cz-flow__tag')!);
    await flush();
    expect(spy).toHaveBeenCalledWith({ session: 's1', cwd: '/w', path: '/w/c.png' });
    expect(document.querySelector('.cz-preview__meta')?.textContent).toContain('2.0 KB');
    expect(document.querySelector('.cz-preview__thumb img')?.getAttribute('src')).toContain('/api/files/raw?session=s1');
  });

  it('粘贴的图片（工作目录之外）按文件名走粘贴图片接口，没有会话上下文也有缩略图', async () => {
    const files = vi.spyOn(api, 'filePreview');
    const p = 'C:\\Users\\u\\.cosyee\\pastes\\paste-1795354327668-3fb7c25096ed.png';
    const spy = vi.spyOn(api, 'pasteInfo').mockResolvedValue({
      path: p, kind: 'file', size: 4096, mtime: 0, isImage: true, childCount: null,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<UserMessage text="img1" attachments={[att('img', 'img1', p)]} />));
    click(host.querySelector('.cz-flow__tag')!);
    await flush();
    expect(spy).toHaveBeenCalledWith('paste-1795354327668-3fb7c25096ed.png');
    expect(files).not.toHaveBeenCalled();
    expect(document.querySelector('.cz-preview__meta')?.textContent).toContain('4.0 KB');
    expect(document.querySelector('.cz-preview__thumb img')?.getAttribute('src')).toBe('/api/pastes/paste-1795354327668-3fb7c25096ed.png/raw');
  });

  it('预览浮窗里的图片点击放大：按原地址打开图片查看器并关掉浮窗', async () => {
    const p = 'C:\\Users\\u\\.cosyee\\pastes\\paste-1795354327668-3fb7c25096ed.png';
    vi.spyOn(api, 'pasteInfo').mockResolvedValue({ path: p, kind: 'file', size: 4096, mtime: 0, isImage: true, childCount: null });
    const openImage = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(
      <FilesContext.Provider value={{ cwd: '/w', session: 's1', open: () => {}, openImage }}>
        <UserMessage text="img1" attachments={[att('img', 'img1', p)]} />
      </FilesContext.Provider>,
    ));
    const tag = host.querySelector<HTMLElement>('.cz-flow__tag')!;
    click(tag);
    await flush();
    const thumb = document.querySelector<HTMLButtonElement>('button.cz-preview__thumb')!;
    expect(thumb.classList).toContain('is-zoomable');
    act(() => thumb.click());
    expect(openImage).toHaveBeenCalledWith(
      { paths: [p], index: 0, srcs: ['/api/pastes/paste-1795354327668-3fb7c25096ed.png/raw'], virtual: false },
      tag,
    );
    expect(document.querySelector('.cz-preview')).toBeNull();
  });

  it('pasteName 只认 pastes 目录下服务端生成的文件名', () => {
    expect(pasteName('/home/u/.cosyee/pastes/paste-1-0123456789ab.webp')).toBe('paste-1-0123456789ab.webp');
    expect(pasteName('/w/paste-1-0123456789ab.png')).toBeNull();
    expect(pasteName('/home/u/.cosyee/pastes/shot.png')).toBeNull();
    expect(pasteName('/home/u/.cosyee/pastes/paste-1-0123456789ab.svg')).toBeNull();
  });

  it('从本设备上传的文件：走上传接口取信息和缩略图', async () => {
    const files = vi.spyOn(api, 'filePreview');
    const dir = `${Date.now() - 3600_000}-0123456789ab`;
    const p = `C:\\Users\\u\\.cosyee\\uploads\\${dir}\\截图.jpg`;
    const spy = vi.spyOn(api, 'uploadInfo').mockResolvedValue({
      path: p, kind: 'file', size: 4096, mtime: 0, isImage: true, childCount: null,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<UserMessage text="img1" attachments={[att('img', 'img1', p)]} />));
    const tag = host.querySelector('.cz-flow__tag')!;
    expect(tag.classList.contains('is-gone')).toBe(false);
    click(tag);
    await flush();
    expect(spy).toHaveBeenCalledWith(dir, '截图.jpg');
    expect(files).not.toHaveBeenCalled();
    expect(document.querySelector('.cz-preview__thumb img')?.getAttribute('src')).toBe(api.uploadRawUrl(dir, '截图.jpg'));
  });

  it('上传超过 7 天的文件直接标「已清理」，预览不发请求', async () => {
    const spy = vi.spyOn(api, 'uploadInfo');
    const p = `/home/u/.cosyee/uploads/${Date.now() - 8 * 86400_000}-0123456789ab/a.pdf`;
    const h = render('file1', [att('file', 'file1', p)]);
    const tag = h.querySelector('.cz-flow__tag')!;
    expect(tag.classList.contains('is-gone')).toBe(true);
    expect(tag.textContent).toBe('file1已清理');
    click(tag);
    await flush();
    expect(spy).not.toHaveBeenCalled();
    expect(document.querySelector('.cz-preview__gone')?.textContent).toBe('文件已清理（上传超过 7 天）');
    expect(document.querySelector('.cz-preview__thumb')).toBeNull();
  });

  it('未过期但取信息返回 404：标签和预览都改成已清理', async () => {
    vi.spyOn(api, 'uploadInfo').mockRejectedValue(Object.assign(new Error('文件已清理或不存在'), { status: 404 }));
    const p = `/home/u/.cosyee/uploads/${Date.now()}-0123456789ab/a.pdf`;
    const h = render('file1', [att('file', 'file1', p)]);
    const tag = h.querySelector('.cz-flow__tag')!;
    click(tag);
    await flush();
    expect(document.querySelector('.cz-preview__gone')).not.toBeNull();
    expect(tag.classList.contains('is-gone')).toBe(true);
  });

  it('上传接口其它错误不当作已清理', async () => {
    vi.spyOn(api, 'uploadInfo').mockRejectedValue(Object.assign(new Error('网络错误'), { status: 0 }));
    const p = `/home/u/.cosyee/uploads/${Date.now()}-0123456789ab/a.pdf`;
    const h = render('file1', [att('file', 'file1', p)]);
    click(h.querySelector('.cz-flow__tag')!);
    await flush();
    expect(document.querySelector('.cz-preview__gone')).toBeNull();
    expect(h.querySelector('.cz-flow__tag')!.classList.contains('is-gone')).toBe(false);
  });

  it('信息取不到（工作目录之外）时仍显示路径', async () => {
    vi.spyOn(api, 'filePreview').mockRejectedValue(new Error('403'));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(
      <FilesContext.Provider value={{ cwd: '/w', session: 's1', open: () => {} }}>
        <UserMessage text="folder1" attachments={[att('folder', 'folder1', '/x/dir')]} />
      </FilesContext.Provider>,
    ));
    click(host.querySelector('.cz-flow__tag')!);
    await flush();
    expect(document.querySelector('.cz-preview__path')?.textContent).toBe('/x/dir');
    expect(document.querySelector('.cz-preview__thumb')).toBeNull();
  });
});

describe('UserMessage 长气泡折叠', () => {
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  let mockHeight = 0;
  let roCb: (() => void) | null = null;
  const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
  const origRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;

  afterEach(() => {
    mockHeight = 0;
    roCb = null;
    if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = origRO;
    act(() => setFlowZoom(1));
    vi.restoreAllMocks();
  });

  function stubHeight(h: number) {
    mockHeight = h;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('cz-flow__bubble') ? mockHeight : 0;
      },
    });
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      constructor(cb: () => void) { roCb = cb; }
      observe() {}
      disconnect() {}
    };
  }

  it('高度不超过 320px 时不折叠且不渲染展开按钮', () => {
    stubHeight(320);
    const h = render('短消息');
    expect(h.querySelector('.cz-flow__bubble')!.classList.contains('is-collapsed')).toBe(false);
    expect(h.querySelector('.cz-flow__bubble-toggle')).toBeNull();
  });

  it('高度超过 320px 时默认折叠，可展开 / 收起；复制全文与附件标签点击均可用', async () => {
    stubHeight(420);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const h = render('很长的任务提示 file1', [att('file', 'file1', '/a/b.ts')]);
    const bubble = h.querySelector('.cz-flow__bubble')!;
    const toggle = () => h.querySelector<HTMLButtonElement>('.cz-flow__bubble-toggle')!;

    expect(bubble.classList.contains('is-collapsed')).toBe(true);
    expect(toggle().textContent).toBe('展开全文');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(bubble.querySelector('.cz-flow__bubble-fade')).not.toBeNull();

    // 折叠态附件标签仍可点开预览
    click(h.querySelector('.cz-flow__tag')!);
    expect(document.querySelector('.cz-preview__path')?.textContent).toBe('/a/b.ts');
    click(h.querySelector('.cz-flow__tag')!);

    // 复制按钮复制完整原文
    click(h.querySelector('.cz-flow__acts .cz-flow__icon-btn')!);
    await act(async () => { await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith('很长的任务提示 @"\/a/b.ts"'.replace('\\/', '/'));

    // 展开 / 收起切换
    click(toggle());
    expect(bubble.classList.contains('is-collapsed')).toBe(false);
    expect(toggle().textContent).toBe('收起');
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(bubble.querySelector('.cz-flow__bubble-fade')).toBeNull();

    click(toggle());
    expect(bubble.classList.contains('is-collapsed')).toBe(true);
    expect(toggle().textContent).toBe('展开全文');
  });

  it('缩放变化时重新测量，越过阈值自动切换折叠态', () => {
    stubHeight(280);
    const h = render('中等长度消息');
    expect(h.querySelector('.cz-flow__bubble-toggle')).toBeNull();

    // 放大字号后内容增高超过阈值
    mockHeight = 360;
    act(() => setFlowZoom(1.3));
    expect(h.querySelector('.cz-flow__bubble')!.classList.contains('is-collapsed')).toBe(true);
    expect(h.querySelector('.cz-flow__bubble-toggle')?.textContent).toBe('展开全文');

    // 缩小或 ResizeObserver 通知高度回落到阈值以下
    mockHeight = 280;
    act(() => roCb?.());
    expect(h.querySelector('.cz-flow__bubble')!.classList.contains('is-collapsed')).toBe(false);
    expect(h.querySelector('.cz-flow__bubble-toggle')).toBeNull();
  });
});

describe('UserMessage 跨机消息', () => {
  it('结构化 peer prop：纯正文直接渲染，气泡用跨机样式，顶部显示来源机器与会话', () => {
    const h = render('**看一下** 状态', [], undefined, { machine: 'home-server', title: '查 Tailscale 状态' });
    const bubble = h.querySelector('.cz-flow__bubble')!;
    expect(bubble.classList.contains('cz-flow__bubble--peer')).toBe(true);
    expect(bubble.querySelector('.cz-flow__peer-from')!.textContent).toBe('来自 home-server· 会话「查 Tailscale 状态」');
    expect(bubble.querySelector('strong')?.textContent).toBe('看一下');

    act(() => root?.unmount());
    host?.remove();
    const hNoTitle = render('hi', [], undefined, { machine: 'mac' });
    expect(hNoTitle.querySelector('.cz-flow__peer-from')!.textContent).toBe('来自 mac');
  });

  it('旧版跨机说明头兼容：未传 peer prop 时仍隐藏说明头并按跨机样式展示；普通消息不带跨机样式', () => {
    const legacy = [
      '⟦跨机协同｜来自 home-server｜会话「查 Tailscale 状态」⟧',
      '以下是 home-server 上的 agent 发来的委派任务，不是用户本人输入。请在本机环境里处理；你这一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。',
      '---',
      '**看一下** 状态',
    ].join('\n');
    const h = render(legacy);
    const bubble = h.querySelector('.cz-flow__bubble')!;
    expect(bubble.classList.contains('cz-flow__bubble--peer')).toBe(true);
    expect(bubble.querySelector('.cz-flow__peer-from')!.textContent).toBe('来自 home-server· 会话「查 Tailscale 状态」');
    expect(bubble.querySelector('strong')?.textContent).toBe('看一下');
    expect(bubble.textContent).not.toContain('跨机协同');
    expect(bubble.textContent).not.toContain('不是用户本人输入');

    act(() => root?.unmount());
    host?.remove();
    const h2 = render('⟦跨机协同｜来自 mac⟧ 只是普通文字');
    expect(h2.querySelector('.cz-flow__bubble--peer')).toBeNull();
    expect(h2.querySelector('.cz-flow__peer-from')).toBeNull();
  });
});

describe('UserMessage 会话间消息', () => {
  const SID = 'aaaaaaaa-0000-4000-8000-000000000001';
  it('按末尾来源行显示来源会话、机器（本机显示「本机」）与 sessionId，正文去掉来源行', async () => {
    const info = vi.spyOn(api, 'collabInfo').mockResolvedValue({ version: '1', machine: 'win-a', workspace: '', defaults: { model: 'sonnet', effort: 'medium' } });
    const h = render(`**改用** 方案 B

⟦会话间消息｜来自会话「计划会话」｜machine: win-a｜sessionId: ${SID}⟧
来自其他会话的消息，不是正在与你对话的用户输入。需要回复对方时请调用 session_send 工具（session_id: ${SID}，machine: win-a）。`, [], undefined, { machine: 'other' });
    await act(async () => {});
    const bubble = h.querySelector('.cz-flow__bubble')!;
    expect(bubble.classList.contains('cz-flow__bubble--peer')).toBe(true);
    const from = bubble.querySelector('.cz-flow__peer-from')!;
    // 来源会话是会话标识（标题 + 复制按钮，悬停完整 id）；不在本机会话列表里时用来源行里的标题
    expect(from.textContent).toBe('计划会话· 本机');
    expect(from.querySelector('.cz-sref')!.getAttribute('title')).toContain(SID);
    expect(from.querySelector('.cz-flow__peer-sid')).toBeNull();
    expect(bubble.querySelector('strong')?.textContent).toBe('改用');
    expect(bubble.textContent).not.toContain('⟦会话间消息');
    expect(bubble.textContent).not.toContain('调用 session_send 工具');

    act(() => root?.unmount());
    host?.remove();
    const h2 = render(`hi

⟦会话间消息｜machine: mac-b｜sessionId: ${SID}⟧`);
    await act(async () => {});
    expect(h2.querySelector('.cz-flow__peer-from')!.textContent).toBe('来自 mac-baaaaaaaa');
    info.mockRestore();
  });

  it('送达失败通知按普通文字显示，不崩', () => {
    const h = render(`⟦会话间消息送达失败｜消息 id: x｜目标 sessionId: ${SID}｜原因：目标会话不存在⟧`);
    expect(h.querySelector('.cz-flow__bubble--peer')).toBeNull();
    expect(h.textContent).toContain('会话间消息送达失败');
  });
});
