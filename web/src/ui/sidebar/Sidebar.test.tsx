// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useCallback, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DeletedSession, SessionSummary } from '@cosyee/shared';
import { ConfirmActionButton, CONFIRM_DELAY_MS } from './ActionButtons';
import * as formatTime from './formatTime';
import { SearchRow } from './SearchRow';
import { SessionRow } from './SessionRow';
import { Sidebar, type SidebarProps } from './Sidebar';
import * as sidebarUtil from './sidebarUtil';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
  return host;
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.useRealTimers();
});

const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const dblclick = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
const byLabel = (label: string) => document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const typeInto = (input: HTMLInputElement, value: string) => {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('ConfirmActionButton', () => {
  const setup = (extra: { disabled?: boolean } = {}) => {
    const onConfirm = vi.fn();
    mount(<ConfirmActionButton icon="trash" label="删除" confirmText="删除此会话？" onConfirm={onConfirm} {...extra} />);
    return onConfirm;
  };

  it('单击：延迟 250ms 后弹出确认气泡，点「删除」才执行', () => {
    const onConfirm = setup();
    click(byLabel('删除')!);
    expect(document.querySelector('.cz-sidebar__confirm')).toBeNull();
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const pop = document.querySelector('.cz-sidebar__confirm');
    expect(pop).not.toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    click([...pop!.querySelectorAll('button')].find((b) => b.textContent === '删除')!);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.cz-sidebar__confirm')).toBeNull();
  });

  it('双击：取消单击的延迟动作，直接执行，不弹气泡', () => {
    const onConfirm = setup();
    const btn = byLabel('删除')!;
    click(btn);
    click(btn);
    dblclick(btn);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.cz-sidebar__confirm')).toBeNull();
  });

  it('点「取消」不执行', () => {
    const onConfirm = setup();
    click(byLabel('删除')!);
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const cancel = [...document.querySelectorAll('.cz-sidebar__confirm button')].find((b) => b.textContent === '取消')!;
    click(cancel);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(document.querySelector('.cz-sidebar__confirm')).toBeNull();
  });

  it('disabled 时按钮不可点', () => {
    setup({ disabled: true });
    expect((byLabel('删除') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('SearchRow', () => {
  function Host() {
    const [v, setV] = useState('');
    return <SearchRow value={v} onChange={setV} />;
  }

  it('点击变成输入框；为空失焦时还原；Esc 清空并还原', () => {
    mount(<Host />);
    expect(document.querySelector('input')).toBeNull();
    click(byLabel('搜索')!);
    const input = document.querySelector('input') as HTMLInputElement;
    expect(input).not.toBeNull();
    // React 的 onBlur 监听 focusout
    act(() => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(document.querySelector('input')).toBeNull();

    click(byLabel('搜索')!);
    const input2 = document.querySelector('input') as HTMLInputElement;
    typeInto(input2, 'abc');
    act(() => { input2.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(document.querySelector('input')).not.toBeNull(); // 有内容时失焦不还原
    act(() => { input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.querySelector('input')).toBeNull();
  });
});

const s = (id: string, title: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  phase: 'idle',
  id, cwd: 'F:\\Cosyee', title, lastActiveAt: Date.now(), dot: null, pinned: null, ...over,
});

function props(over: Partial<SidebarProps> = {}): SidebarProps {
  return {
    workspaces: [{ path: 'F:\\Cosyee', name: 'Cosyee' }, { path: 'D:\\axiom', name: 'axiom' }],
    sessions: [s('a', 'Alpha'), s('b', 'Beta')],
    pinned: [],
    deleted: [],
    currentSessionId: null,
    account: null,
    onNewSession: vi.fn(), onCollapse: vi.fn(),
    onSelectSession: vi.fn(), onTogglePin: vi.fn(), onDeleteSession: vi.fn(),
    onRestoreSession: vi.fn(), onPurgeSession: vi.fn(),
    onDeleteSessions: vi.fn(), onRestoreSessions: vi.fn(), onPurgeSessions: vi.fn(),
    ...over,
  };
}

const listTitles = () =>
  [...document.querySelectorAll('.cz-sidebar__list .cz-sidebar__row-title')].map((e) => e.textContent);

describe('Sidebar', () => {
  it('没有置顶时不显示「置顶」区', () => {
    mount(<Sidebar {...props()} />);
    expect(document.querySelector('.cz-sidebar__pinned')).toBeNull();
  });

  it('置顶的会话不在工作空间列表里重复出现，并显示所属工作空间名', () => {
    const pinned = [s('b', 'Beta', { pinned: 'manual' }), s('z', 'Zed', { cwd: 'D:\\axiom', pinned: 'auto' })];
    mount(<Sidebar {...props({ pinned })} />);
    const section = document.querySelector('.cz-sidebar__pinned')!;
    expect(section).not.toBeNull();
    expect(section.querySelectorAll('[role="listitem"]').length).toBe(2);
    expect(section.textContent).toContain('axiom');
    expect(listTitles()).toEqual(['Alpha']);
  });

  it('搜索按标题过滤（不区分大小写），同时过滤置顶区', () => {
    const pinned = [s('z', 'Zed Pinned', { cwd: 'D:\\axiom', pinned: 'manual' })];
    mount(<Sidebar {...props({ pinned })} />);
    click(byLabel('搜索')!);
    typeInto(document.querySelector('input') as HTMLInputElement, 'ALPHA');
    expect(listTitles()).toEqual(['Alpha']);
    expect(document.querySelector('.cz-sidebar__pinned')).toBeNull();
  });

  it('列表、置顶与搜索结果行共用会话头像，不再渲染旧状态点或非 Claude 类型胶囊', () => {
    const pinned = [s('p', 'Pinned', { engine: 'pi', dot: 'running', pinned: 'manual' })];
    const sessions = [
      s('a', 'Alpha', { engine: 'agy', dot: 'unread' }),
      s('b', 'Beta', { config: { model: 'x', effort: 'high', engine: 'codex' }, dot: 'error' }),
    ];
    mount(<Sidebar {...props({ pinned, sessions })} />);
    const avatars = () => [...document.querySelectorAll<HTMLSpanElement>('.cz-sidebar__row .ui-session-avatar')];
    expect(avatars().map((a) => [a.getAttribute('data-engine'), a.getAttribute('data-state')])).toEqual([
      ['pi', 'running'],
      ['agy', 'unread'],
      ['codex', 'error'],
    ]);
    expect(document.querySelector('.cz-sidebar__dot, .cz-sidebar__dot-slot, .cz-sidebar__engine')).toBeNull();
    // 搜索结果行复用同一头像与状态
    click(byLabel('搜索')!);
    typeInto(document.querySelector('input') as HTMLInputElement, 'alpha');
    const searched = avatars();
    expect(searched).toHaveLength(1);
    expect(searched[0]!.getAttribute('data-engine')).toBe('agy');
    expect(searched[0]!.getAttribute('data-state')).toBe('unread');
  });

  it('接续会话：原会话收在它下面，「⋯」左边的展开按钮展开 / 收起；选中收起的原会话时自动展开', () => {
    const sessions = [
      s('c', 'Exec', { origin: { sessionId: 'b', kind: 'handoff' } }),
      s('a', 'Original'),
      s('b', 'Handoff', { origin: { sessionId: 'a', kind: 'handoff' } }),
    ];
    mount(<Sidebar {...props({ sessions })} />);
    expect(listTitles()).toEqual(['Exec']);
    const toggle = byLabel('展开原会话（2）')!;
    expect(toggle.nextElementSibling?.getAttribute('aria-label')).toBe('更多操作');
    click(toggle);
    expect(listTitles()).toEqual(['Exec', 'Handoff', 'Original']);
    expect(document.querySelectorAll('.cz-sidebar__origins .cz-sidebar__row.is-nested').length).toBe(2);
    click(byLabel('收起原会话')!);
    expect(listTitles()).toEqual(['Exec']);
    // 搜索时平铺
    click(byLabel('搜索')!);
    typeInto(document.querySelector('input') as HTMLInputElement, 'original');
    expect(listTitles()).toEqual(['Original']);
  });

  it('接续会话在置顶区（新会话执行 / 交给新会话后自动置顶）：原会话从工作空间列表收到置顶行下面，组头删除不带它', () => {
    const onDeleteSessions = vi.fn();
    const exec = s('n', 'New', { pinned: 'auto', origin: { sessionId: 'o', kind: 'handoff' } });
    const sessions = [exec, s('o', 'Old'), s('a', 'Alpha', { origin: { sessionId: 'o', kind: 'send' } })];
    mount(<Sidebar {...props({ sessions, pinned: [exec], onDeleteSessions })} />);
    const pinnedTitles = () =>
      [...document.querySelectorAll('.cz-sidebar__pinned .cz-sidebar__row-title')].map((e) => e.textContent);
    expect(listTitles()).toEqual(['Alpha']);
    expect(pinnedTitles()).toEqual(['New']);
    click(byLabel('展开原会话（1）')!);
    expect(pinnedTitles()).toEqual(['New', 'Old']);
    expect(document.querySelector('.cz-sidebar__pinned .cz-sidebar__origins .cz-sidebar__row.is-nested')).not.toBeNull();
    click(document.querySelector('.cz-sidebar__group [aria-label="删除此工作空间的全部会话"]')!);
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const dlg = document.querySelector('[role="alertdialog"]')!;
    click([...dlg.querySelectorAll('button')].find((b) => b.textContent === '删除 1 个会话')!);
    expect(onDeleteSessions).toHaveBeenCalledWith('F:\\Cosyee', ['a'], ['o']);
  });

  it('当前会话是收起的原会话时，接续会话自动展开', () => {
    const sessions = [s('b', 'New', { origin: { sessionId: 'a', kind: 'handoff' } }), s('a', 'Old')];
    mount(<Sidebar {...props({ sessions, currentSessionId: 'a' })} />);
    expect(listTitles()).toEqual(['New', 'Old']);
    expect(document.querySelector('.cz-sidebar__row.is-nested.is-active')).not.toBeNull();
  });

  it('同一个原会话的两处行都选中，胶囊跟随第一处，删除确认显示关联数量', () => {
    const origin = { sessionId: 'a', kind: 'send' as const };
    mount(<Sidebar {...props({
      sessions: [s('b', 'First', { origin }), s('c', 'Second', { origin }), s('a', 'Original')],
      currentSessionId: 'a',
    })} />);
    expect(listTitles()).toEqual(['First', 'Original', 'Second']);
    click(byLabel('展开原会话（1）')!);
    const active = [...document.querySelectorAll('.cz-sidebar__row.is-nested.is-active')];
    expect(active).toHaveLength(2);
    expect(active[0].hasAttribute('data-capsule-target')).toBe(true);
    expect(active[1].hasAttribute('data-capsule-target')).toBe(false);

    const root = document.querySelector('.cz-sidebar__group-body > .cz-sidebar__row')!;
    click(root.querySelector('[aria-label="更多操作"]')!);
    click([...document.querySelectorAll('.cz-menu__row')].find((item) => item.textContent?.includes('删除会话'))!);
    expect(document.querySelector('.cz-menu')?.textContent).toContain('将连同 1 个关联会话一起删除');
  });

  it('删除确认等待服务端统计未加载的来源', async () => {
    let finish!: (result: { related: number }) => void;
    const onPreviewDelete = vi.fn(() => new Promise<{ related: number }>((resolve) => { finish = resolve; }));
    const onDeleteSession = vi.fn();
    mount(<Sidebar {...props({ sessions: [s('a', 'Alpha')], onPreviewDelete, onDeleteSession })} />);
    click(byLabel('更多操作')!);
    const menuRow = (label: string) =>
      [...document.querySelectorAll('.cz-menu__row')].find((item) => item.textContent?.includes(label))!;
    click(menuRow('删除会话'));
    expect(menuRow('确认删除').getAttribute('aria-disabled')).toBe('true');
    expect(onPreviewDelete).toHaveBeenCalledWith('F:\\Cosyee', ['a'], undefined, true);
    await act(async () => { finish({ related: 2 }); });
    expect(menuRow('确认删除').textContent).toContain('将连同 2 个关联会话一起删除');
    click(menuRow('确认删除'));
    expect(onDeleteSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  it('会话列表按工作空间分组：每个工作空间一组，组头显示名字', () => {
    const sessions = [s('a', 'Alpha'), s('z', 'Zed', { cwd: 'D:\\axiom' })];
    mount(<Sidebar {...props({ sessions })} />);
    const groups = [...document.querySelectorAll('.cz-sidebar__group')];
    expect(groups.map((g) => g.querySelector('.cz-sidebar__group-name')!.textContent)).toEqual(['Cosyee', 'axiom', '跨机协作', '自我优化']);
    expect(groups.map((g) => [...g.querySelectorAll('.cz-sidebar__row-title')].map((e) => e.textContent))).toEqual([['Alpha'], ['Zed'], [], []]);
  });

  it('点组头折叠 / 展开该组；搜索时所有有匹配的组都展开，没有匹配的组隐藏', () => {
    const sessions = [s('a', 'Alpha'), s('z', 'Zed', { cwd: 'D:\\axiom' })];
    mount(<Sidebar {...props({ sessions })} />);
    click(document.querySelector('.cz-sidebar__group-head')!);
    expect(listTitles()).toEqual(['Zed']);
    click(document.querySelector('.cz-sidebar__group-head')!);
    expect(listTitles()).toEqual(['Alpha', 'Zed']);

    click(document.querySelector('.cz-sidebar__group-head')!); // 先折叠 Cosyee
    click(byLabel('搜索')!);
    typeInto(document.querySelector('input') as HTMLInputElement, 'alpha');
    expect(listTitles()).toEqual(['Alpha']);
    expect(document.querySelectorAll('.cz-sidebar__group').length).toBe(1);
  });

  it('跨机会话全部归入「跨机协作」一组排在所有工作空间之后，行副标题显示来源机器，组头无删除按钮', () => {
    const sessions = [
      s('local-a', 'Alpha', { cwd: 'F:\\Cosyee', lastActiveAt: 500 }),
      s('p1-a', '子任务 A', {
        cwd: 'C:\\collab',
        lastActiveAt: 400,
        peer: { machine: 'macbook', sessionId: 's-1', title: '重构路由' },
      }),
      s('p3', '子任务 D', {
        cwd: 'C:\\collab',
        lastActiveAt: 200,
        peer: { machine: 'linux-box', sessionId: 's-1', title: '跑回归' },
      }),
      s('local-z', 'Zed', { cwd: 'D:\\axiom', lastActiveAt: 150 }),
    ];
    mount(<Sidebar {...props({ sessions, collabDir: 'C:\\collab' })} />);

    const groups = [...document.querySelectorAll('.cz-sidebar__group')];
    expect(groups.map((g) => g.querySelector('.cz-sidebar__group-name')!.textContent)).toEqual(['Cosyee', 'axiom', '跨机协作', '自我优化']);
    expect(
      groups.map((g) => [...g.querySelectorAll('.cz-sidebar__row-title')].map((e) => e.textContent)),
    ).toEqual([['Alpha'], ['Zed'], ['子任务 A', '子任务 D'], []]);
    const collab = groups[2]!;
    expect(collab.querySelector('.cz-sidebar__group-head')!.getAttribute('title')).toBe('C:\\collab');
    expect([...collab.querySelectorAll('.cz-sidebar__row-sub')].map((e) => e.textContent)).toEqual(['macbook', 'linux-box']);

    // 跨机组头无删除按钮，普通工作空间组保留
    const bar = collab.querySelector('.cz-sidebar__group-bar')!;
    expect(bar.querySelector('.cz-sidebar__actions')).toBeNull();
    expect(bar.classList.contains('has-actions')).toBe(false);
    expect(groups[0]!.querySelector('[aria-label="删除此工作空间的全部会话"]')).not.toBeNull();
  });

  it('没有跨机会话和阶段会话时「跨机协作」「自我优化」也常驻显示空组头，不建 Skill 子组；搜索无匹配时整组隐藏', () => {
    mount(<Sidebar {...props({ sessions: [s('a', 'Alpha')], collabDir: 'C:\collab' })} />);
    const names = () => [...document.querySelectorAll('.cz-sidebar__group-name')].map((n) => n.textContent);
    expect(names()).toEqual(['Cosyee', 'axiom', '跨机协作', '自我优化']);
    expect(document.querySelector('section[aria-label="自我优化"] [role="group"]')).toBeNull();
    expect(document.querySelector('section[aria-label="自我优化"] .cz-sidebar__tree')).toBeNull();
  });

  const stage = (id: string, title: string, target: string, stg: 'struct' | 'effect', at: number, cwd = 'C:\\evo\\' + id) =>
    s(id, title, { hidden: true, lastActiveAt: at, cwd, skillOpt: { target, stage: stg } });
  const evolveSec = () => document.querySelector('section[aria-label="自我优化"]')!;
  const subHeads = () => [...evolveSec().querySelectorAll('.cz-sidebar__sub-head .cz-sidebar__group-name')].map((n) => n.textContent);
  const subHead = (name: string) =>
    [...evolveSec().querySelectorAll<HTMLButtonElement>('.cz-sidebar__sub-head')].find((b) => b.querySelector('.cz-sidebar__group-name')!.textContent === name)!;

  it('自我优化组逐层显示 Skill > skill 名 > 阶段 > 会话，每层套一层缩进线容器，各层最新的在上；默认整组与各子组都折叠', () => {
    mount(<Sidebar {...props({ sessions: [
      stage('a1', '/cosyee:evolve x', 'skill:cosyee:browser', 'struct', 10),
      stage('b1', '讨论', 'skill:user:foo', 'effect', 30),
    ] })} />);
    const head = evolveSec().querySelector<HTMLButtonElement>('.cz-sidebar__group-head')!;
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(subHeads()).toEqual([]);
    click(head);
    expect(subHeads()).toEqual(['Skill']);
    click(subHead('Skill'));
    expect(subHeads()).toEqual(['Skill', 'foo', 'browser']);
    click(subHead('foo'));
    click(subHead('browser'));
    expect(subHeads()).toEqual(['Skill', 'foo', '效果评估', 'browser', '结构检查']);
    click(subHead('结构检查'));
    // 会话行在四层缩进线容器里：Skill 外一层、skill 名、阶段、会话列表
    const row = evolveSec().querySelector('[role="group"][aria-label="结构检查"] .cz-sidebar__row')!;
    let depth = 0;
    for (let el: Element | null = row; el && el !== evolveSec(); el = el.parentElement) if (el.classList.contains('cz-sidebar__tree')) depth++;
    expect(depth).toBe(4);
    expect(row.querySelector('.cz-sidebar__row-title')!.textContent).toBe('结构检查');
    click(subHead('browser'));
    expect(subHeads()).toEqual(['Skill', 'foo', '效果评估', 'browser']);
  });

  it('自我优化整组和每层子组都能删除本组会话：按目录分批调用，执行中的跳过', () => {
    const onDeleteSessions = vi.fn();
    mount(<Sidebar {...props({ onDeleteSessions, sessions: [
      stage('a1', 'x', 'skill:cosyee:browser', 'struct', 10, 'C:\\evo\\browser'),
      stage('a2', 'y', 'skill:cosyee:browser', 'effect', 20, 'C:\\evo\\browser'),
      stage('b1', 'z', 'skill:cosyee:hello', 'struct', 30, 'C:\\evo\\hello'),
      { ...stage('b2', 'w', 'skill:cosyee:hello', 'effect', 40, 'C:\\evo\\hello'), running: true },
    ] })} />);
    const confirm = (btn: Element) => {
      click(btn);
      act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
      const dlg = document.querySelector('[role="alertdialog"]')!;
      click(dlg.querySelector('.ui-btn--danger')!);
    };
    confirm(evolveSec().querySelector('.cz-sidebar__group-bar [aria-label="删除此分组的全部会话"]')!);
    expect(onDeleteSessions.mock.calls).toEqual([['C:\\evo\\hello', ['b1']], ['C:\\evo\\browser', ['a2', 'a1']]]);
    onDeleteSessions.mockClear();
    click(evolveSec().querySelector('.cz-sidebar__group-head')!);
    click(subHead('Skill'));
    confirm(subHead('browser').parentElement!.querySelector('[aria-label="删除此分组的全部会话"]')!);
    expect(onDeleteSessions.mock.calls).toEqual([['C:\\evo\\browser', ['a2', 'a1']]]);
  });

  it('从 Skill 面板打开阶段会话：只展开自我优化到它所在阶段并选中，其余分组折叠；回到普通会话恢复原来的折叠', () => {
    const sessions = [
      s('a', 'Alpha'),
      stage('h1', '/cosyee:evolve hello', 'skill:cosyee:hello', 'struct', 30),
      stage('e1', 'e', 'skill:cosyee:evolve', 'effect', 20),
    ];
    const el = (p: Partial<SidebarProps>) => <Sidebar {...props({ sessions, currentSessionId: 'a', ...p })} />;
    mount(el({}));
    expect(listTitles()).toEqual(['Alpha']);
    act(() => root!.render(el({ currentSessionId: 'h1', evolveFocusId: 'h1' })));
    expect(subHeads()).toEqual(['Skill', 'hello', '结构检查', 'evolve']);
    expect(listTitles()).toEqual(['结构检查']);
    expect(evolveSec().querySelector('.cz-sidebar__row.is-active .cz-sidebar__row-title')!.textContent).toBe('结构检查');
    const newBtn = document.querySelector<HTMLButtonElement>('.cz-sidebar__nav--new')!;
    expect(newBtn.disabled).toBe(true);
    act(() => root!.render(el({ currentSessionId: 'a', evolveFocusId: null })));
    expect(listTitles()).toEqual(['Alpha']);
    expect(subHeads()).toEqual([]);
    expect(newBtn.disabled).toBe(false);
  });

  it('当前会话是阶段会话时新建会话按钮置灰', () => {
    mount(<Sidebar {...props({ sessions: [stage('h1', 'x', 'skill:cosyee:hello', 'struct', 1)], currentSessionId: 'h1' })} />);
    expect(document.querySelector<HTMLButtonElement>('.cz-sidebar__nav--new')!.disabled).toBe(true);
  });

  it('跨机组可折叠、搜索时自动展开；置顶的跨机会话只出现在置顶区，副标题同样显示来源机器', () => {
    const pinnedPeer = s('p-pin', '置顶协同', {
      cwd: 'C:\\collab',
      pinned: 'manual',
      peer: { machine: 'macbook', sessionId: 's-1', title: '重构路由' },
    });
    const sessions = [
      pinnedPeer,
      s('p1', '路由检查', {
        cwd: 'C:\\collab',
        peer: { machine: 'macbook', sessionId: 's-1', title: '重构路由' },
      }),
      s('local', 'Alpha', { cwd: 'F:\\Cosyee' }),
    ];
    mount(<Sidebar {...props({ sessions, pinned: [pinnedPeer] })} />);

    const pinnedBox = document.querySelector('.cz-sidebar__pinned')!;
    expect(pinnedBox.textContent).toContain('置顶协同');
    expect(pinnedBox.querySelector('.cz-sidebar__row-sub')!.textContent).toBe('macbook');
    expect(listTitles()).toEqual(['Alpha', '路由检查']);

    // 折叠跨机组
    click(document.querySelector('section[aria-label="跨机协作"] .cz-sidebar__group-head')!);
    expect(listTitles()).toEqual(['Alpha']);

    // 搜索匹配跨机组内会话时自动展开，并隐藏不匹配的普通组
    click(byLabel('搜索')!);
    typeInto(document.querySelector('input') as HTMLInputElement, '路由');
    expect(listTitles()).toEqual(['路由检查']);
    expect(document.querySelectorAll('.cz-sidebar__group').length).toBe(1);
  });

  it('侧栏里不再有工作空间选择器', () => {
    mount(<Sidebar {...props()} />);
    expect(document.querySelector('.cz-sidebar__ws')).toBeNull();
  });

  it('运行中的会话：操作菜单里的删除禁用', () => {
    mount(<Sidebar {...props({ sessions: [s('a', 'Alpha', { dot: 'attention', running: true })] })} />);
    click(document.querySelector('.cz-sidebar__list [role="listitem"] [aria-label="更多操作"]')!);
    const del = [...document.querySelectorAll<HTMLElement>('.cz-menu__row')].find((r) => r.textContent?.includes('删除会话'))!;
    expect(del.getAttribute('aria-disabled')).toBe('true');
    // 组里只有执行中的会话：组头的「删除全部」也禁用
    expect((byLabel('删除此工作空间的全部会话') as HTMLButtonElement).disabled).toBe(true);
  });

  it('组头「删除全部会话」：气泡确认后只删这一组显示的、不在执行中的会话；双击不能跳过确认', () => {
    const onDeleteSessions = vi.fn();
    const sessions = [
      s('a', 'Alpha'), s('b', 'Beta', { pinned: 'manual' }), s('r', 'Run', { dot: 'running', running: true }),
      s('z', 'Zed', { cwd: 'D:\\axiom' }),
    ];
    mount(<Sidebar {...props({ sessions, pinned: [sessions[1]!], onDeleteSessions })} />);
    const btn = document.querySelector('.cz-sidebar__group [aria-label="删除此工作空间的全部会话"]')!;
    click(btn);
    click(btn);
    dblclick(btn);
    expect(onDeleteSessions).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const dlg = document.querySelector('[role="alertdialog"]')!;
    expect(dlg.textContent).toContain('删除「Cosyee」的全部 1 个会话？');
    expect(dlg.textContent).toContain('1 个正在执行的会话会跳过');
    expect(dlg.textContent).toContain('置顶的会话不受影响');
    click([...dlg.querySelectorAll('button')].find((b) => b.textContent === '删除 1 个会话')!);
    expect(onDeleteSessions).toHaveBeenCalledWith('F:\\Cosyee', ['a']);
  });

  it('搜索时组头的删除只针对匹配的会话', () => {
    const onDeleteSessions = vi.fn();
    mount(<Sidebar {...props({ sessions: [s('a', 'Alpha'), s('b', 'Beta')], onDeleteSessions })} />);
    click(byLabel('搜索')!);
    typeInto(document.querySelector('input') as HTMLInputElement, 'beta');
    click(byLabel('删除此工作空间中匹配的会话')!);
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const dlg = document.querySelector('[role="alertdialog"]')!;
    expect(dlg.textContent).toContain('中匹配的 1 个会话');
    click([...dlg.querySelectorAll('button')].find((b) => b.textContent === '删除 1 个会话')!);
    expect(onDeleteSessions).toHaveBeenCalledWith('F:\\Cosyee', ['b']);
  });

  it('已删除标题行：全部恢复 / 全部永久删除；展开搜索后只作用于匹配的；没有已删除时不显示', () => {
    const onRestoreSessions = vi.fn();
    const onPurgeSessions = vi.fn();
    const deleted: DeletedSession[] = [
      { id: 'd1', cwd: 'D:\\axiom', title: '旧会话', deletedAt: 2 },
      { id: 'd2', cwd: 'F:\\Cosyee', title: '另一个', deletedAt: 1 },
    ];
    mount(<Sidebar {...props({ deleted, onRestoreSessions, onPurgeSessions })} />);
    click(byLabel('全部恢复')!);
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const restorePop = document.querySelector('.cz-sidebar__confirm')!;
    expect(restorePop.querySelector('.ui-btn--danger')).toBeNull(); // 恢复不是危险操作
    click([...restorePop.querySelectorAll('button')].find((b) => b.textContent === '全部恢复')!);
    expect(onRestoreSessions).toHaveBeenCalledWith(['d1', 'd2']);

    click(document.querySelector('.cz-sidebar__deleted-head')!);
    click(byLabel('搜索已删除的会话')!);
    typeInto(document.querySelector('.cz-sidebar__deleted input') as HTMLInputElement, '另一');
    click(byLabel('永久删除匹配的会话')!);
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const purgeDlg = document.querySelector('[role="alertdialog"]')!;
    expect(purgeDlg.textContent).toContain('永久删除匹配的 1 个会话？');
    click([...purgeDlg.querySelectorAll('button')].find((b) => b.textContent === '永久删除 1 个会话')!);
    expect(onPurgeSessions).toHaveBeenCalledWith(['d2']);

    // 收起时清空搜索词：再次作用于全部
    click(document.querySelector('.cz-sidebar__deleted-head')!);
    expect(byLabel('全部永久删除')).not.toBeNull();
  });

  it('回收站共用来源链，展开显示两份原会话，搜索平铺，永久删除确认显示连带数量', () => {
    const cwd = 'F:\\Cosyee';
    const origin = { sessionId: 'a', kind: 'send' as const };
    const deleted = [
      { id: 'b', title: 'First', cwd, origin, deletedAt: 3 },
      { id: 'c', title: 'Second', cwd, origin, deletedAt: 2 },
      { id: 'a', title: 'Original', cwd, deletedAt: 1 },
    ];
    const onPurgeSession = vi.fn();
    mount(<Sidebar {...props({ deleted, onPurgeSession })} />);
    click(document.querySelector('.cz-sidebar__deleted-head')!);
    const titles = () => [...document.querySelectorAll('.cz-sidebar__deleted-list .cz-sidebar__row-title')].map((e) => e.textContent);
    expect(titles()).toEqual(['First', 'Second']);
    for (const toggle of document.querySelectorAll('.cz-sidebar__deleted [aria-label="展开原会话（1）"]')) click(toggle);
    expect(titles()).toEqual(['First', 'Original', 'Second', 'Original']);

    click(document.querySelector('.cz-sidebar__deleted-list [aria-label="永久删除"]')!);
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 1); });
    const purgePop = document.querySelector('.cz-sidebar__confirm')!;
    expect(purgePop.textContent).toContain('将连同 1 个关联会话一起删除');
    expect(purgePop.textContent).toContain('无法恢复');
    click([...purgePop.querySelectorAll('button')].find((b) => b.textContent === '永久删除')!);
    expect(onPurgeSession).toHaveBeenCalledWith('b');

    click(byLabel('搜索已删除的会话')!);
    typeInto(document.querySelector('.cz-sidebar__deleted input') as HTMLInputElement, 'original');
    expect(titles()).toEqual(['Original']);
    expect(document.querySelector('.cz-sidebar__deleted .cz-sidebar__origins')).toBeNull();
  });

  it('没有已删除的会话时标题行不出现批量按钮', () => {
    mount(<Sidebar {...props()} />);
    expect(byLabel('全部恢复')).toBeNull();
    expect(byLabel('全部永久删除')).toBeNull();
  });

  it('已删除区默认折叠，显示数量，点开后列出带工作空间名的行', () => {
    const deleted: DeletedSession[] = [{ id: 'd1', cwd: 'D:\\axiom', title: '旧会话', deletedAt: 1 }];
    mount(<Sidebar {...props({ deleted })} />);
    expect(document.querySelector('.cz-sidebar__deleted-head')!.textContent).toContain('已删除 (1)');
    expect(document.querySelector('.cz-sidebar__deleted-list')).toBeNull();
    click(document.querySelector('.cz-sidebar__deleted-head')!);
    const list = document.querySelector('.cz-sidebar__deleted-list')!;
    expect(list.textContent).toContain('旧会话');
    expect(list.textContent).toContain('axiom');
  });

  it('会话列表数据不变时，无关状态变化不会触发 Sidebar 或 SessionRow 重渲染', () => {
    const rowFormatSpy = vi.spyOn(formatTime, 'formatLastActive');
    const displayTitleSpy = vi.spyOn(sidebarUtil, 'displayTitle');
    const workspaces = [{ path: 'F:\\Cosyee', name: 'Cosyee' }];
    const sessions = [s('a', 'Alpha'), s('b', 'Beta'), s('c', 'Gamma')];
    const pinned: SessionSummary[] = [];
    const deleted: DeletedSession[] = [];
    const selected: string[] = [];

    function Host() {
      const [unrelated, setUnrelated] = useState(0);
      const [currentId, setCurrentId] = useState<string | null>('a');
      const actionsRef = useRef({ select: (id: string) => { selected.push(id); setCurrentId(id); } });
      actionsRef.current = { select: (id: string) => { selected.push(id); setCurrentId(id); } };
      const noop = useCallback(() => {}, []);
      const onSelect = useCallback((id: string) => actionsRef.current.select(id), []);
      const onSession = useCallback((_s: SessionSummary) => {}, []);
      const onId = useCallback((_id: string) => {}, []);
      const onDeleteMany = useCallback((_cwd: string, _ids: string[]) => {}, []);
      const onIds = useCallback((_ids: string[]) => {}, []);

      return (
        <div>
          <button type="button" data-testid="bump" onClick={() => setUnrelated((n) => n + 1)}>
            {unrelated}
          </button>
          <Sidebar
            workspaces={workspaces}
            sessions={sessions}
            pinned={pinned}
            deleted={deleted}
            currentSessionId={currentId}
            account={null}
            onNewSession={noop}
            onCollapse={noop}
            onSelectSession={onSelect}
            onTogglePin={onSession}
            onDeleteSession={onSession}
            onRestoreSession={onId}
            onPurgeSession={onId}
            onDeleteSessions={onDeleteMany}
            onRestoreSessions={onIds}
            onPurgeSessions={onIds}
          />
        </div>
      );
    }

    try {
      mount(<Host />);
      // 首次挂载：3 条 SessionRow 各渲染一次
      expect(rowFormatSpy).toHaveBeenCalledTimes(3);
      expect(displayTitleSpy).toHaveBeenCalledTimes(3);

      // 多次触发与侧栏无关的状态变化（模拟 WS 消息流式更新）：Sidebar 与所有 SessionRow 均不重渲染
      const bump = document.querySelector('[data-testid="bump"]')!;
      click(bump);
      click(bump);
      click(bump);
      expect(bump.textContent).toBe('3');
      expect(rowFormatSpy).toHaveBeenCalledTimes(3);
      expect(displayTitleSpy).toHaveBeenCalledTimes(3);

      // 切到会话 b：只重渲染状态变化的 a 与 b 两行，未变化的 Gamma 行不重渲染
      displayTitleSpy.mockClear();
      rowFormatSpy.mockClear();
      const betaBtn = [...document.querySelectorAll('.cz-sidebar__row-main')].find((b) => b.textContent?.includes('Beta'))!;
      click(betaBtn);
      expect(selected).toEqual(['b']);
      expect(displayTitleSpy.mock.calls.map(([title]) => title)).not.toContain('Gamma');
      expect(displayTitleSpy.mock.calls.map(([title]) => title)).toContain('Alpha');
      expect(displayTitleSpy.mock.calls.map(([title]) => title)).toContain('Beta');

      // 单独验证 SessionRow 本身被 React.memo 包裹
      expect((SessionRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
      expect((Sidebar as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    } finally {
      rowFormatSpy.mockRestore();
      displayTitleSpy.mockRestore();
    }
  });

  it('相对时间按低频 tick 定时更新，且页面隐藏时暂停、恢复可见后立即更新', () => {
    let hidden = false;
    const prevDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      vi.setSystemTime(new Date(2026, 11, 2, 23, 59, 30));
      const ts = new Date(2026, 11, 2, 23, 50, 0).getTime();

      mount(<Sidebar {...props({ sessions: [s('a', 'Alpha', { lastActiveAt: ts })] })} />);
      const timeText = () => document.querySelector('.cz-sidebar__row-time')!.textContent;
      expect(timeText()).toBe('23:50');

      // 页面隐藏期间跨午夜：不更新
      hidden = true;
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(timeText()).toBe('23:50');

      // 恢复可见：立即补跑一次，时间变为「昨天」
      hidden = false;
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(timeText()).toBe('昨天');
    } finally {
      if (prevDesc) Object.defineProperty(document, 'hidden', prevDesc);
      else Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    }
  });

  it('隐藏会话（hidden: true）不出现在工作空间列表与置顶区', () => {
    mount(
      <Sidebar
        {...props({
          sessions: [
            s('visible-1', '普通会话'),
            s('hidden-stage', 'Skill 阶段会话', { hidden: true }),
          ],
          pinned: [
            s('pin-visible', '置顶会话', { pinned: 'manual' }),
            s('pin-hidden', '隐藏置顶', { pinned: 'auto', hidden: true }),
          ],
        })}
      />,
    );
    const titles = [...document.querySelectorAll('.cz-sidebar__row-title')].map((el) => el.textContent);
    expect(titles).toContain('普通会话');
    expect(titles).toContain('置顶会话');
    expect(titles).not.toContain('Skill 阶段会话');
    expect(titles).not.toContain('隐藏置顶');
  });

  it('跨机与互动标记：标题前并排（跨机在前）、小字去掉 ⇄、createdBy 显示来源机器、置顶区同样显示，协作目录会话归入跨机协作组不重复', () => {
    const collabDir = 'C:\\collab';
    mount(
      <Sidebar
        {...props({
          collabDir,
          sessions: [
            s('both', '跨机又互动', { cwd: collabDir, createdBy: 'mac-mini', talk: true }),
            s('peer-only', '跨机委派', { cwd: 'F:\\Cosyee', peer: { machine: 'linux-box', sessionId: 'r1', title: '源' } }),
            s('talk-only', '本机互动', { cwd: 'F:\\Cosyee', talk: true }),
            s('collab-plain', '协作目录普通会话', { cwd: collabDir }),
          ],
          pinned: [
            s('pin-both', '置顶跨机互动', { cwd: 'F:\\Cosyee', pinned: 'manual', createdBy: 'mac-mini', talk: true }),
          ],
        })}
      />,
    );

    const rowOf = (title: string) =>
      [...document.querySelectorAll('.cz-sidebar__row')].find(
        (r) => r.querySelector('.cz-sidebar__row-title')?.textContent === title,
      )!;

    // 1. 两种标记都有时并排且跨机在前
    const bothMarks = [...rowOf('跨机又互动').querySelectorAll('.cz-sidebar__mark')].map((el) => el.getAttribute('aria-label'));
    expect(bothMarks).toEqual(['跨机会话', '互动会话']);
    // 小字只显示机器名，不带 ⇄
    expect(rowOf('跨机又互动').querySelector('.cz-sidebar__row-sub')?.textContent).toBe('mac-mini');
    expect(rowOf('跨机委派').querySelector('.cz-sidebar__row-sub')?.textContent).toBe('linux-box');

    // 2. 只有互动标记
    const talkMarks = [...rowOf('本机互动').querySelectorAll('.cz-sidebar__mark')].map((el) => el.getAttribute('aria-label'));
    expect(talkMarks).toEqual(['互动会话']);

    // 3. 置顶区同样显示两种标记
    const pinMarks = [...rowOf('置顶跨机互动').querySelectorAll('.cz-sidebar__mark')].map((el) => el.getAttribute('aria-label'));
    expect(pinMarks).toEqual(['跨机会话', '互动会话']);

    // 4. 协作目录会话与 peer 会话全部进入「跨机协作」组，不重复出现在工作空间组
    const collabSec = document.querySelector('section[aria-label="跨机协作"]')!;
    const collabTitles = [...collabSec.querySelectorAll('.cz-sidebar__row-title')].map((e) => e.textContent);
    expect(collabTitles).toEqual(['跨机又互动', '跨机委派', '协作目录普通会话']);
    const wsSec = document.querySelector('section[aria-label="Cosyee"]')!;
    const wsTitles = [...wsSec.querySelectorAll('.cz-sidebar__row-title')].map((e) => e.textContent);
    expect(wsTitles).toEqual(['本机互动']);
  });
});
