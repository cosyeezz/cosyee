// @vitest-environment jsdom
import { afterEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import * as browser from '../../core/browser';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Markdown, clearMarkdownCache, getMarkdownCacheStats } from './Markdown';
import { BROWSER_OPEN_EVENT, type BrowserOpenDetail } from '../browser/links';
import { FilesContext, type FilesApi } from '../files/FileContext';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function makeFiles(): FilesApi & { open: ReturnType<typeof vi.fn> } {
  return { cwd: 'F:\\proj', open: vi.fn(), reveal: vi.fn(), terminal: vi.fn() };
}

function mount(text: string, files: FilesApi | null = makeFiles(), baseFile?: string, variant?: 'vault', onCopy?: (text: string) => void) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(
    <FilesContext.Provider value={files}>
      <Markdown text={text} baseFile={baseFile} variant={variant} onCopy={onCopy} />
    </FilesContext.Provider>,
  ));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.restoreAllMocks();
});

describe('Markdown 中日韩标点旁的强调', () => {
  it('加粗以中文标点结尾、后面紧跟正文时仍能闭合；删除线同理', () => {
    const el = mount('- **③ 发送前压缩要不要先执行清单。**走到这一步时缓存已经过期\n\n~~旧方案。~~改用新方案');
    expect(el.querySelector('strong')?.textContent).toBe('③ 发送前压缩要不要先执行清单。');
    expect(el.querySelector('del')?.textContent).toBe('旧方案。');
    expect(el.textContent).not.toContain('**');
  });

  it('英文强调规则不变', () => {
    const el = mount('a**b**c and **x.**y');
    expect(el.querySelectorAll('strong')).toHaveLength(1);
    expect(el.textContent).toContain('**x.**y');
  });
});

describe('Markdown 本地路径链接', () => {
  it('本地链接渲染成按钮（文件图标 + 文字，tooltip 是完整路径），点击通过 context 打开预览', () => {
    const files = makeFiles();
    const el = mount('看 [reducer](src/core/reducer.ts#L42)', files);
    const btn = el.querySelector<HTMLButtonElement>('button.cz-filelink');
    expect(btn).not.toBeNull();
    expect(btn!.querySelector('.icon-file')).not.toBeNull();
    expect(btn!.textContent).toBe('reducer');
    expect(btn!.title).toBe('F:\\proj\\src\\core\\reducer.ts:42');
    expect(el.querySelector('a')).toBeNull();
    act(() => btn!.click());
    expect(files.open).toHaveBeenCalledTimes(1);
    expect(files.open.mock.calls[0]![0]).toEqual({ path: 'F:\\proj\\src\\core\\reducer.ts', line: 42 });
    expect(files.open.mock.calls[0]![1]).toBe(btn);
  });

  it('Windows 绝对路径 href（F:\\x.md）不会被默认的 urlTransform 清空', () => {
    const files = makeFiles();
    const el = mount('[说明](F:\\x.md)', files);
    const btn = el.querySelector<HTMLButtonElement>('button.cz-filelink');
    expect(btn).not.toBeNull();
    act(() => btn!.click());
    expect(files.open.mock.calls[0]![0].path).toBe('F:\\x.md');
  });

  it('预览的 Markdown 里的相对链接按该文件所在目录解析', () => {
    const files = makeFiles();
    const el = mount('[b](./b.md)', files, 'F:\\proj\\docs\\a.md');
    expect(el.querySelector<HTMLButtonElement>('button.cz-filelink')!.title).toBe('F:\\proj\\docs\\b.md');
  });

  it('没有 FilesContext：本地链接是不可点击的纯文本，不渲染按钮', () => {
    const el = mount('[a](src/a.ts)', null);
    expect(el.querySelector('button')).toBeNull();
    expect(el.querySelector('a')).toBeNull();
    expect(el.querySelector('.cz-filelink.is-static')?.textContent).toBe('a');
  });

  it('远程链接仍是 <a target=_blank rel=noopener noreferrer>', () => {
    const el = mount('[文档](https://example.com/a?b=1) 和 [邮件](mailto:a@b.c)');
    const links = Array.from(el.querySelectorAll('a'));
    expect(links).toHaveLength(2);
    for (const a of links) {
      expect(a.getAttribute('target')).toBe('_blank');
      const rel = a.getAttribute('rel') ?? '';
      expect(rel).toContain('noopener');
      expect(rel).toContain('noreferrer');
    }
    expect(links[0]!.getAttribute('href')).toBe('https://example.com/a?b=1');
    expect(el.querySelector('button')).toBeNull();
  });

  it('javascript: 等其它协议退化成纯文本（不是链接也不是按钮）', () => {
    const el = mount('[点我](javascript:alert(1))');
    expect(el.querySelector('a')).toBeNull();
    expect(el.querySelector('button')).toBeNull();
    expect(el.textContent).toContain('点我');
  });
});

/** 点链接，返回默认打开方式有没有被取消（在 window 上看，和桌面客户端 opener 插件的位置一样）；看完取消掉，免得 jsdom 去导航 */
function clickLink(a: Element, init: MouseEventInit = {}): boolean {
  let prevented = false;
  const spy = (e: Event) => {
    prevented = e.defaultPrevented;
    e.preventDefault();
  };
  window.addEventListener('click', spy);
  try {
    act(() => {
      a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
    });
  } finally {
    window.removeEventListener('click', spy);
  }
  return prevented;
}

/** 模拟 MainApp 收下 cosyee:browser-open 事件；返回收到的地址 */
function claimBrowserOpen(): { urls: string[]; stop: () => void } {
  const urls: string[] = [];
  const on = (e: Event) => {
    urls.push((e as CustomEvent<BrowserOpenDetail>).detail.url);
    e.preventDefault();
  };
  window.addEventListener(BROWSER_OPEN_EVENT, on);
  return { urls, stop: () => window.removeEventListener(BROWSER_OPEN_EVENT, on) };
}

describe('Markdown 远程链接默认在内置浏览器打开', () => {
  let claim: ReturnType<typeof claimBrowserOpen> | null = null;
  afterEach(() => {
    claim?.stop();
    claim = null;
    delete window.__cosyeeOpenExternal;
    vi.restoreAllMocks();
  });

  it('普通左键点 http(s) 链接：交给面板打开，链接默认的打开方式被取消', () => {
    claim = claimBrowserOpen();
    const el = mount('[文档](https://example.com/a?b=1) 和 [内网](http://grafana.example.com/d/1)');
    const [a, b] = Array.from(el.querySelectorAll('a'));
    expect(clickLink(a!)).toBe(true);
    expect(clickLink(b!)).toBe(true);
    expect(claim.urls).toEqual(['https://example.com/a?b=1', 'http://grafana.example.com/d/1']);
  });

  it('按住修饰键或中键点 http(s) 链接：取消默认行为并走 openExternal；mailto 保持默认打开方式', () => {
    claim = claimBrowserOpen();
    const ext = vi.fn().mockResolvedValue(undefined);
    window.__cosyeeOpenExternal = ext;
    const el = mount('[文档](https://example.com/) 和 [邮件](mailto:a@b.c)');
    const [web, mail] = Array.from(el.querySelectorAll('a'));
    for (const mod of ['shiftKey', 'metaKey', 'ctrlKey', 'altKey'] as const) {
      expect(clickLink(web!, { [mod]: true })).toBe(true);
    }
    // 中键 auxclick
    let auxPrevented = false;
    const auxSpy = (e: Event) => { auxPrevented = e.defaultPrevented; };
    window.addEventListener('auxclick', auxSpy);
    try {
      act(() => {
        web!.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
      });
    } finally {
      window.removeEventListener('auxclick', auxSpy);
    }
    expect(auxPrevented).toBe(true);
    expect(ext).toHaveBeenCalledTimes(5);
    expect(ext).toHaveBeenCalledWith('https://example.com/');

    expect(clickLink(mail!)).toBe(false);
    expect(claim.urls).toEqual([]);
  });

  it('没有面板收下事件时（不在主界面里）走 openExternal 兜底', () => {
    const ext = vi.fn().mockResolvedValue(undefined);
    window.__cosyeeOpenExternal = ext;
    const el = mount('[文档](https://example.com/)');
    expect(clickLink(el.querySelector('a')!)).toBe(true);
    expect(ext).toHaveBeenCalledWith('https://example.com/');
  });
});

describe('Markdown 行内代码 URL', () => {
  let claim: ReturnType<typeof claimBrowserOpen> | null = null;
  afterEach(() => {
    claim?.stop();
    claim = null;
    delete window.__cosyeeOpenExternal;
    vi.restoreAllMocks();
  });

  it('整段为 http(s) URL 的行内代码渲染成可点链接包裹 <code>，含空格的不变链接', () => {
    claim = claimBrowserOpen();
    const el = mount('访问 `https://example.com/docs?a=1` 或 `https://example.com foo`');
    const links = Array.from(el.querySelectorAll('a'));
    expect(links).toHaveLength(1);
    const a = links[0]!;
    expect(a.getAttribute('href')).toBe('https://example.com/docs?a=1');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.querySelector('code')?.textContent).toBe('https://example.com/docs?a=1');

    expect(clickLink(a)).toBe(true);
    expect(claim.urls).toEqual(['https://example.com/docs?a=1']);
  });

  it('围栏代码块里的网址渲染成链接，去掉引号和句末标点，复制仍是原文', () => {
    claim = claimBrowserOpen();
    const src = 'http://127.0.0.1:5273/?dev=toolbox-draft&theme=dark\ncurl "https://example.com/a?b=1".';
    const el = mount('```text\n' + src + '\n```\n\n```bash\ncurl "https://example.com/sh"\n```');
    const hrefs = Array.from(el.querySelectorAll('.cz-flow__code-pre a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['http://127.0.0.1:5273/?dev=toolbox-draft&theme=dark', 'https://example.com/a?b=1', 'https://example.com/sh']);
    expect(el.querySelector('.cz-flow__code-pre')?.textContent).toBe(src + '\n');

    expect(clickLink(el.querySelector('.cz-flow__code-pre a')!)).toBe(true);
    expect(claim.urls).toEqual(['http://127.0.0.1:5273/?dev=toolbox-draft&theme=dark']);
  });
});

describe('Markdown 行内代码路径', () => {
  afterEach(() => window.getSelection()?.removeAllRanges());

  it('行内代码是路径：tooltip 是解析后的完整路径（带行号），点击通过 context 打开预览', () => {
    const files = makeFiles();
    const el = mount('改了 `./src/a.ts:12` 这里', files);
    const code = el.querySelector('code')!;
    expect(code.title).toBe('F:\\proj\\src\\a.ts:12');
    expect(code.textContent).toBe('./src/a.ts:12');
    expect(code.getAttribute('role')).toBe('button');
    // 仍是 <code>（跟着正文换行、文字可选），不换成 <button>
    expect(el.querySelector('button')).toBeNull();
    act(() => code.click());
    expect(files.open).toHaveBeenCalledTimes(1);
    expect(files.open.mock.calls[0]![0]).toEqual({ path: 'F:\\proj\\src\\a.ts', line: 12 });
    expect(files.open.mock.calls[0]![1]).toBe(code);
  });

  it('`~/` 路径原样交给服务端展开；Enter / 空格也能打开', () => {
    const files = makeFiles();
    const el = mount('改 `~/.cosyee/kiro-rs/service/config.json` 里的 `adminApiKey`。', files);
    const [path, key] = Array.from(el.querySelectorAll('code'));
    expect(key!.hasAttribute('role')).toBe(false);
    for (const k of ['Enter', ' ']) {
      act(() => {
        path!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      });
    }
    expect(files.open.mock.calls.map((c) => c[0])).toEqual([
      { path: '~/.cosyee/kiro-rs/service/config.json' },
      { path: '~/.cosyee/kiro-rs/service/config.json' },
    ]);
  });

  it('在路径里拖选了文字时点击不打开（方便复制）', () => {
    const files = makeFiles();
    const code = mount('看 `/etc/xray/config.json`', files).querySelector('code')!;
    const range = document.createRange();
    range.selectNodeContents(code);
    window.getSelection()!.addRange(range);
    act(() => code.click());
    expect(files.open).not.toHaveBeenCalled();
  });

  it('斜杠命令、带选项的命令行不当路径', () => {
    const el = mount('用 `/compact`，或运行 `./run.sh --watch`、`/usr/local/bin/xray -test`');
    for (const code of Array.from(el.querySelectorAll('code'))) {
      expect(code.hasAttribute('role')).toBe(false);
      expect(code.hasAttribute('title')).toBe(false);
    }
  });

  it('没有 FilesContext：只有 tooltip，不可点击', () => {
    const code = mount('改了 `./src/a.ts`', null).querySelector('code')!;
    expect(code.title).toBe('./src/a.ts');
    expect(code.hasAttribute('role')).toBe(false);
    expect(code.hasAttribute('tabindex')).toBe(false);
  });

  it('不像路径的行内代码没有 tooltip、不可点击', () => {
    const el = mount('调用 `foo()` 即可');
    expect(el.querySelector('code')!.hasAttribute('title')).toBe(false);
    expect(el.querySelector('code')!.hasAttribute('role')).toBe(false);
  });

  it('围栏代码块不受影响（没有 tooltip、仍有复制按钮）', () => {
    const el = mount('```ts\nconst a = "src/a.ts";\n```');
    expect(el.querySelector('.cz-flow__code-copy')).not.toBeNull();
    expect(el.querySelector('pre code')!.hasAttribute('title')).toBe(false);
  });
});

describe('代码块运行按钮', () => {
  const runBtn = (el: HTMLElement) =>
    [...el.querySelectorAll<HTMLButtonElement>('button.cz-flow__code-copy')].find((b) => b.textContent === '运行' || b.textContent === '停止');

  it('shell 类语言显示「运行」，其它语言 / 没有 exec / 预览里的 .md 不显示', () => {
    const exec = vi.fn();
    const files = { ...makeFiles(), platform: 'win32', exec };
    expect(runBtn(mount('```powershell\nstart ms-settings:\n```', files))).toBeDefined();
    act(() => root?.unmount());
    expect(runBtn(mount('```python\nprint(1)\n```', files))).toBeUndefined();
    act(() => root?.unmount());
    expect(runBtn(mount('```powershell\nls\n```', makeFiles()))).toBeUndefined();
    act(() => root?.unmount());
    expect(runBtn(mount('```powershell\nls\n```', files, 'F:\\proj\\README.md'))).toBeUndefined();
    act(() => root?.unmount());
    expect(runBtn(mount('```cmd\ndir\n```', { ...files, platform: 'linux' }))).toBeUndefined();
  });

  it('没标语言但内容像命令时也显示「运行」，用平台默认 shell；普通文本不显示', async () => {
    const exec = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1 }));
    const files = { ...makeFiles(), platform: 'darwin', exec };
    const el = mount('```\npython3 -m http.server 8000\n```', files);
    expect(el.querySelector('.cz-flow__code-lang')?.textContent).toBe('text');
    expect(runBtn(el)!.title).toContain('Bash');
    await act(async () => runBtn(el)!.click());
    expect(exec).toHaveBeenCalledWith('bash', 'python3 -m http.server 8000', expect.any(Function), expect.any(AbortSignal));
    act(() => root?.unmount());
    expect(runBtn(mount('```\nHello world\n```', files))).toBeUndefined();
  });

  it('点「运行」调用 exec，结果显示在代码块下方，可收起', async () => {
    const exec = vi.fn(async (_l: string, _c: string, onOutput: (s: 'stdout' | 'stderr', d: string) => void) => {
      onOutput('stdout', 'hel');
      onOutput('stdout', 'lo\n');
      onOutput('stderr', 'warn!');
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 42 };
    });
    const el = mount('```powershell\nstart ms-settings:easeofaccess-visualeffects\n```', { ...makeFiles(), platform: 'win32', exec });
    const btn = runBtn(el)!;
    expect(btn.title).toContain('F:\\proj');
    expect(btn.title).toContain('PowerShell');
    await act(async () => btn.click());
    expect(exec).toHaveBeenCalledWith('powershell', 'start ms-settings:easeofaccess-visualeffects', expect.any(Function), expect.any(AbortSignal));
    expect(el.querySelector('.cz-flow__run-out')?.textContent).toBe('hello\nwarn!');
    expect(el.querySelector('.cz-flow__run-errtext')?.textContent).toBe('warn!');
    expect(el.querySelector('.cz-flow__run-status')?.textContent).toBe('退出码 0');
    act(() => el.querySelector<HTMLButtonElement>('[aria-label="收起运行结果"]')!.click());
    expect(el.querySelector('.cz-flow__run')).toBeNull();
  });

  it('运行中按钮变「停止」，点了中止请求并显示「已停止」', async () => {
    let signal: AbortSignal | undefined;
    let emit: ((s: 'stdout' | 'stderr', d: string) => void) | undefined;
    const exec = vi.fn((_l: string, _c: string, onOutput: (s: 'stdout' | 'stderr', d: string) => void, s: AbortSignal) => {
      signal = s;
      emit = onOutput;
      return new Promise<never>((_, reject) => s.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    const el = mount('```bash\nsleep 100\n```', { ...makeFiles(), platform: 'linux', exec });
    await act(async () => runBtn(el)!.click());
    expect(runBtn(el)!.textContent).toBe('停止');
    expect(el.querySelector('.cz-flow__run-status')?.textContent).toBe('运行中…');
    act(() => emit!('stdout', 'Serving HTTP on :: port 8000\n'));
    expect(el.querySelector('.cz-flow__run-out')?.textContent).toContain('Serving HTTP');
    await act(async () => runBtn(el)!.click());
    expect(signal?.aborted).toBe(true);
    expect(runBtn(el)!.textContent).toBe('运行');
    expect(el.querySelector('.cz-flow__run-status')?.textContent).toBe('已停止');
    expect(el.querySelector('.cz-flow__run-out')?.textContent).toContain('Serving HTTP');
  });

  it('代码块卸载时中止运行', async () => {
    let signal: AbortSignal | undefined;
    const exec = vi.fn((_l: string, _c: string, _o: unknown, s: AbortSignal) => {
      signal = s;
      return new Promise<never>((_, reject) => s.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    const el = mount('```bash\nsleep 100\n```', { ...makeFiles(), platform: 'linux', exec });
    await act(async () => runBtn(el)!.click());
    act(() => root?.unmount());
    expect(signal?.aborted).toBe(true);
  });
});

describe('Markdown 模块级 LRU 解析缓存', () => {
  const unmount = () => {
    act(() => root?.unmount());
    host?.remove();
    root = host = null;
  };

  it('重挂载相同内容时命中缓存，不同 baseFile 模式独立缓存', () => {
    clearMarkdownCache();
    const md = '# 标题\n\n一段正文与 `inline` 和 **粗体**。\n\n```ts\nconst x = 1;\n```';
    const el1 = mount(md);
    const html1 = el1.innerHTML;
    expect(getMarkdownCacheStats()).toMatchObject({ size: 1, hits: 0, misses: 1 });

    // 卸载后重新挂载（模拟切换会话回来）：直接命中缓存
    unmount();

    const el2 = mount(md);
    expect(el2.innerHTML).toBe(html1);
    expect(getMarkdownCacheStats()).toMatchObject({ size: 1, hits: 1, misses: 1 });

    // 传入 baseFile（预览模式 remarkPlugins 不同）：走独立缓存键
    unmount();

    mount(md, makeFiles(), 'F:\\proj\\README.md');
    expect(getMarkdownCacheStats()).toMatchObject({ size: 2, hits: 1, misses: 2 });
  });
});

describe('备忘 Markdown', () => {
  const url = 'vless://00000000-0000-4000-8000-000000000000@203.0.113.10:443?security=reality&fp=chrome#kr-direct';
  const source = url + '\n\n`ssh seoul` [说明](https://example.org/)';

  it('会话和文件预览完整显示代理地址，不调用外部协议', () => {
    for (const base of [undefined, '/tmp/test.md']) {
      const el = mount(source, null, base);
      expect(el.querySelector('.cz-md-proxy')?.textContent).toBe(url);
      expect(el.querySelector('a[href^="vless:"]')).toBeNull();
    }
  });

  it('保留中文片段，跳过代码和已有链接中的文本', () => {
    const raw = 'hy2://abcdefghi#首尔';
    const el = mount(raw + ' `ss://example` [tuic://example](https://example.org)', null, undefined, 'vault');
    expect(el.querySelectorAll('.cz-md-proxy')).toHaveLength(1);
    expect(el.querySelector('.cz-md-proxy')?.textContent).toBe(raw);
  });

  it('备忘点击代理地址复制按钮、代码和链接复制完整值，不触发行点击', async () => {
    const copy = vi.spyOn(browser, 'copyText').mockResolvedValue(true);
    const onCopy = vi.fn();
    const el = mount(source, null, undefined, 'vault', onCopy);
    const click = vi.fn();
    document.body.addEventListener('click', click);
    onTestFinished(() => document.body.removeEventListener('click', click));
    const chip = el.querySelector('button')!;
    expect(chip.parentElement?.textContent).toBe(url);
    expect(el.querySelector('a')?.getAttribute('href')).toBe('https://example.org/');
    for (const button of el.querySelectorAll('button')) await act(async () => button.click());
    expect(copy.mock.calls).toEqual([[url], ['ssh seoul'], ['https://example.org/']]);
    expect(onCopy.mock.calls).toEqual(copy.mock.calls);
    expect(chip.getAttribute('aria-label')).toBe('已复制');
    expect(chip.parentElement?.textContent).toBe(url);
    expect(click).not.toHaveBeenCalled();
  });

  it('单回车软换行在 vault 模式下渲染为 <br>，包括紧邻邮箱与链接的行', () => {
    const el = mount('cosyeex@outlook.com\njlkjlkjlkasdafsd\npacket.bit6q@icloud.com----secret', null, undefined, 'vault');
    expect(el.querySelectorAll('p br')).toHaveLength(2);
  });
});
