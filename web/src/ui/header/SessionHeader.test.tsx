// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SessionHeader } from './SessionHeader';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CWD = 'F:\\Cosyee\\some\\very\\long\\workspace\\directory';
const BRANCH = 'feature/copy-buttons';

let root: Root | null = null;
let host: HTMLElement | null = null;
let writeText: ReturnType<typeof vi.fn>;

function mount(branch: string | null = BRANCH) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<SessionHeader title="标题" cwd={CWD} branch={branch} onRename={() => {}} />));
  const copies = () => Array.from(host!.querySelectorAll<HTMLButtonElement>('.cz-header__copy'));
  return {
    copies,
    cwdBtn: () => copies()[copies().length - 1]!,
    branchBtn: () => copies()[0]!,
    click: async (b: HTMLButtonElement) => {
      await act(async () => {
        b.click();
      });
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.useRealTimers();
});

describe('SessionHeader 复制按钮', () => {
  it('工作目录行和分支行各有一个复制按钮，带 aria-label，是可聚焦的 button', () => {
    const v = mount();
    expect(v.copies()).toHaveLength(2);
    expect(v.cwdBtn().getAttribute('aria-label')).toBe('复制工作目录');
    expect(v.branchBtn().getAttribute('aria-label')).toBe('复制分支名');
    for (const b of v.copies()) {
      expect(b.tagName).toBe('BUTTON');
      expect(b.tabIndex).toBe(0);
      expect(b.querySelector('.icon-copy')).not.toBeNull();
    }
  });

  it('非 git 仓库（branch 为 null）：只有工作目录的复制按钮', () => {
    const v = mount(null);
    expect(v.copies()).toHaveLength(1);
    expect(v.cwdBtn().getAttribute('aria-label')).toBe('复制工作目录');
  });

  it('点击复制完整的工作目录，显示对勾约 1.5 秒后恢复', async () => {
    const v = mount();
    await v.click(v.cwdBtn());
    expect(writeText).toHaveBeenCalledWith(CWD);
    expect(v.cwdBtn().classList.contains('is-copied')).toBe(true);
    expect(v.cwdBtn().querySelector('.icon-check')).not.toBeNull();
    expect(v.cwdBtn().getAttribute('aria-label')).toBe('已复制');
    // 另一行不受影响
    expect(v.branchBtn().classList.contains('is-copied')).toBe(false);

    act(() => void vi.advanceTimersByTime(1400));
    expect(v.cwdBtn().classList.contains('is-copied')).toBe(true);
    act(() => void vi.advanceTimersByTime(200));
    expect(v.cwdBtn().classList.contains('is-copied')).toBe(false);
    expect(v.cwdBtn().querySelector('.icon-copy')).not.toBeNull();
    expect(v.cwdBtn().getAttribute('aria-label')).toBe('复制工作目录');
  });

  it('点击复制完整的分支名', async () => {
    const v = mount();
    await v.click(v.branchBtn());
    expect(writeText).toHaveBeenCalledWith(BRANCH);
    expect(v.branchBtn().classList.contains('is-copied')).toBe(true);
  });

  it('剪贴板不可用（写入失败）：静默，不显示对勾', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    const v = mount();
    await v.click(v.cwdBtn());
    expect(v.cwdBtn().classList.contains('is-copied')).toBe(false);
    expect(v.cwdBtn().querySelector('.icon-copy')).not.toBeNull();
  });
});

describe('SessionHeader 交给新会话', () => {
  it('传了 onHandoff 才显示按钮，点击回调', async () => {
    const onHandoff = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<SessionHeader title="标题" cwd={CWD} branch={BRANCH} onRename={() => {}} />));
    expect(host.querySelector('.cz-header__handoff')).toBeNull();
    act(() => root!.render(<SessionHeader title="标题" cwd={CWD} branch={BRANCH} onRename={() => {}} onHandoff={onHandoff} />));
    const b = host.querySelector<HTMLButtonElement>('.cz-header__handoff')!;
    expect(b.textContent).toBe('交给新会话');
    await act(async () => b.click());
    expect(onHandoff).toHaveBeenCalledTimes(1);
  });
});

describe('SessionHeader 窄屏标题行', () => {
  it('长标题与等待、账号共存，改名时保留人物和整行布局，结束等待后按账号切换状态恢复', () => {
    mount();
    const row = host!.querySelector('.cz-header__title-row')!;
    const render = (waiting: boolean, switching?: string) => act(() => root!.render(
      <SessionHeader title={'长标题'.repeat(30)} cwd={CWD} branch={BRANCH} onRename={vi.fn()}
        waiting={waiting ? { delegates: 2, awaited: 1, queued: 3 } : null}
        account={{ label: '当前账号', switching, onOpen: vi.fn() }} />,
    ));
    render(true);
    const portrait = row.querySelector('.ui-session-portrait');
    const waiting = row.querySelector<HTMLElement>('[role="status"]')!;
    expect(waiting.title).toBe('等待后台 · 2 个委派 · 1 个子代理 · 排队 3 条');
    expect(waiting.textContent).toBe(waiting.title);
    expect(row.querySelector('.cz-header__acct-text')!.textContent).toBe('当前账号');
    expect(row.classList.contains('has-extras')).toBe(true);

    act(() => row.querySelector<HTMLButtonElement>('.cz-header__title')!.click());
    expect(row.classList.contains('has-extras')).toBe(true);
    expect(row.querySelector('.ui-session-portrait')).toBe(portrait);
    expect(document.activeElement).toBe(row.querySelector('.cz-header__input'));
    expect(row.nextElementSibling?.classList.contains('cz-header__metas')).toBe(true);
    act(() => row.querySelector<HTMLInputElement>('.cz-header__input')!.blur());
    render(false, '目标账号');
    expect(row.classList.contains('has-extras')).toBe(true);
    expect(row.querySelector('.cz-header__acct-short')!.textContent).toBe('切换中');
    render(false);
    expect(row.classList.contains('has-extras')).toBe(false);
  });
});

describe('SessionHeader 返回入口', () => {
  it('传了 back 才显示返回按钮，点击回调；不传不显示', async () => {
    const onClick = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<SessionHeader title="标题" cwd={CWD} branch={BRANCH} onRename={() => {}} />));
    expect(host.querySelector('.cz-header__back')).toBeNull();
    act(() => root!.render(<SessionHeader title="阶段对话" cwd={CWD} branch={BRANCH} onRename={() => {}} back={{ label: '自我优化', onClick }} />));
    const b = host.querySelector<HTMLButtonElement>('.cz-header__back')!;
    expect(b.textContent).toBe('自我优化');
    expect(b.getAttribute('aria-label')).toBe('返回自我优化');
    const portrait = host.querySelector<HTMLImageElement>('.cz-header__title-row > .ui-session-portrait')!;
    expect(b.nextElementSibling).toBe(portrait);
    expect(portrait.nextElementSibling).toBe(host.querySelector('.cz-header__title'));
    expect(portrait.getAttribute('src')).toContain('portraits/claude/idle.svg');
    await act(async () => b.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
