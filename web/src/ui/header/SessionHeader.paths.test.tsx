// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SessionHeader } from './SessionHeader';
import { FilesContext, type FilesApi } from '../files/FileContext';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CWD = 'F:\\Cosyee\\some dir\\workspace';

let root: Root | null = null;
let host: HTMLElement | null = null;
let writeText: ReturnType<typeof vi.fn>;

function mount(files: FilesApi | null) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <FilesContext.Provider value={files}>
        <SessionHeader title="标题" cwd={CWD} branch={null} onRename={() => {}} />
      </FilesContext.Provider>,
    ),
  );
  return host;
}

beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

describe('SessionHeader 工作目录的路径操作', () => {
  it('有 FilesContext：复制 / 在文件管理器中显示 / 在此处打开终端，各是带 aria-label 的 button', () => {
    const files: FilesApi = { cwd: CWD, open: vi.fn(), reveal: vi.fn(), terminal: vi.fn() };
    const el = mount(files);
    const row = el.querySelector('.cz-header__meta.cz-pathact-host')!;
    const buttons = Array.from(row.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['复制工作目录', '在文件管理器中显示', '在此处打开终端']);
    for (const b of buttons) expect(b.tabIndex).toBe(0);

    act(() => buttons[1]!.click());
    expect(files.reveal).toHaveBeenCalledWith(CWD);
    act(() => buttons[2]!.click());
    expect(files.terminal).toHaveBeenCalledWith(CWD);
    expect(files.reveal).toHaveBeenCalledTimes(1);
    expect(files.terminal).toHaveBeenCalledTimes(1);
  });

  it('账号标记：单独指定显示「名字 · 固定」，切换中显示「切换中 → 目标」，跟随全局不显示', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const render = (account: { label: string; pin?: 'pin' | 'once' | null; switching?: string | null }) =>
      act(() => root!.render(<SessionHeader title="标题" cwd={CWD} branch={null} onRename={() => {}} account={account} />));
    render({ label: '乙', pin: 'pin' });
    expect(host.querySelector('.cz-header__acct')!.textContent).toBe('乙固定');
    render({ label: '乙', pin: 'pin', switching: '甲' });
    expect(host.querySelector('.cz-header__acct-text')!.textContent).toBe('切换中 → 甲');
    render({ label: '乙' });
    expect(host.querySelector('.cz-header__acct')).toBeNull();
  });

  it('复制仍复制完整工作目录', async () => {
    const el = mount({ cwd: CWD, open: vi.fn(), reveal: vi.fn(), terminal: vi.fn() });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('.cz-header__copy')!.click();
    });
    expect(writeText).toHaveBeenCalledWith(CWD);
  });

  it('没有 FilesContext：只有复制按钮，不出现「显示 / 终端」（点了没反应的按钮不渲染）', () => {
    const el = mount(null);
    expect(el.querySelectorAll('.cz-header__copy')).toHaveLength(1);
    expect(el.querySelector('[aria-label="在文件管理器中显示"]')).toBeNull();
    expect(el.querySelector('[aria-label="在此处打开终端"]')).toBeNull();
  });

  it('工作目录块的 tooltip 带完整路径和「点击复制」提示，块里显示路径文字', () => {
    const el = mount(null);
    const chip = el.querySelector<HTMLButtonElement>('.cz-header__meta.cz-pathact-host .cz-header__copy')!;
    expect(chip.getAttribute('title')).toBe(`${CWD}
点击复制`);
    expect(chip.querySelector('.cz-header__meta-text')!.textContent).toBe(CWD);
    // 前导图标槽：平时的文件夹图标和悬停时的复制图标叠在一起
    expect(chip.querySelector('.cz-copyslot .icon-folder')).not.toBeNull();
    expect(chip.querySelector('.cz-copyslot .icon-copy')).not.toBeNull();
  });
});
