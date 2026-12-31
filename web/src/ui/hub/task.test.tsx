// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blockLevels } from './BlockList';
import { DeliverPanel } from './DeliverPanel';
import { HubShell } from './HubShell';
import { IntentPanel } from './IntentPanel';
import { MatchPanel } from './MatchPanel';
import { sortItems, type DeliverEntry, type HubItem, type IntentEntry, type MatchEntry, type TaskBlock, type Workspace } from './types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = (node: ReactNode) => act(() => root.render(node));
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const button = (name: string) => {
  const el = [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === name || b.textContent?.trim() === name);
  if (!el) throw new Error(`找不到按钮：${name}`);
  return el;
};
const click = (name: string) => act(() => { button(name).click(); });
const type = (label: string, text: string) => act(() => {
  const el = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

const item = (id: number, state: HubItem['state'], updatedAt: number): HubItem => ({ id, title: `任务${id}`, machine: '本机', project: 'shop', state, meta: '', updatedAt });
const items = [item(1, 'done', 9), item(2, 'running', 1), item(3, 'attention', 1), item(4, 'running', 5)];
const workspaces: Workspace[] = [
  { id: 'shop', name: '商城', path: '', description: '后台', aliases: [], disabled: false, lastUsed: '' },
  { id: 'old', name: '旧商城', path: '', description: '留档', aliases: [], disabled: true, lastUsed: '' },
];
const match: MatchEntry = { kind: 'match', key: 'k', text: 'x', confidence: 95, seconds: 5, itemId: 2, workspaceId: 'shop' };
const intent: IntentEntry = { kind: 'intent', key: 'i', itemId: 2, goal: '目标', effects: ['影响'], seconds: 5 };
const deliver: DeliverEntry = { kind: 'deliver', key: 'd', itemId: 2, summary: '好了', alsoPushed: [], unverified: [], choices: [] };

describe('倒计时', () => {
  it('到点只派发一次', () => {
    const onAction = vi.fn();
    show(<MatchPanel entry={match} items={items} workspaces={workspaces} onAction={onAction} />);
    tick(4800);
    expect(onAction).not.toHaveBeenCalled();
    tick(5000);
    expect(onAction.mock.calls).toEqual([[{ type: 'match', key: 'k', op: 'confirm' }]]);
  });

  it('暂停后不触发，继续后从原处接着数', () => {
    const onAction = vi.fn();
    show(<MatchPanel entry={match} items={items} workspaces={workspaces} onAction={onAction} />);
    tick(3000);
    click('暂停');
    tick(60_000);
    expect(onAction).not.toHaveBeenCalled();
    click('继续');
    tick(1500);
    expect(onAction).not.toHaveBeenCalled();
    tick(1000);
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('正在改理解时不会自动开始', () => {
    const onAction = vi.fn();
    show(<IntentPanel entry={intent} onAction={onAction} />);
    click('改一下');
    tick(60_000);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('交付', () => {
  it('未接入合并器时保留交付内容和放弃确认，禁用两种合并', () => {
    const onAction = vi.fn();
    show(<DeliverPanel allowPush entry={{ ...deliver, mergeAvailable: false }} onOpen={() => {}} onAction={onAction} />);
    expect(host.textContent).toContain(deliver.summary);
    expect(host.textContent).toContain('未接入合并器');
    for (const name of ['合并', '合并并提交']) {
      expect(button(name).disabled).toBe(true);
      click(name);
    }
    click('放弃');
    expect(onAction).not.toHaveBeenCalled();
    click('确认放弃');
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ op: 'abandon', key: deliver.key }));
  });

  it('放弃要再确认一次，且可以反悔', () => {
    const onAction = vi.fn();
    show(<DeliverPanel entry={deliver} onOpen={() => {}} onAction={onAction} />);
    click('放弃');
    expect(onAction).not.toHaveBeenCalled();
    click('不放弃');
    click('放弃');
    click('确认放弃');
    expect(onAction).toHaveBeenCalledWith({ type: 'deliver', key: 'd', op: 'abandon', text: undefined });
  });
});

describe('发给谁', () => {
  const send = (text: string) => { type('交代一件事', text); click('发送'); };

  it('自动匹配、回复任务、新建任务各传出对应目标，发完回到自动匹配', () => {
    const onSend = vi.fn();
    show(<HubShell showModeSwitch={false} items={items} workspaces={workspaces} onSend={onSend} />);
    send('一');
    click('发给谁');
    expect(document.body.textContent).not.toContain('旧商城');
    act(() => { [...document.querySelectorAll<HTMLElement>('.cz-hub-pick__row')].find((r) => r.textContent?.includes('#3'))!.click(); });
    send('二');
    click('发给谁');
    act(() => { [...document.querySelectorAll<HTMLElement>('.cz-hub-pick__row')].find((r) => r.textContent?.includes('商城'))!.click(); });
    send('三');
    send('四');
    expect(onSend.mock.calls).toEqual([
      ['一', { kind: 'auto' }],
      ['二', { kind: 'task', itemId: 3 }],
      ['三', { kind: 'new', workspaceId: 'shop' }],
      ['四', { kind: 'auto' }],
    ]);
  });

  it('没接入前台时不能发送，也不显示发给谁', () => {
    show(<HubShell showModeSwitch={false} />);
    expect(document.querySelector('[aria-label="发给谁"]')).toBeNull();
    expect(document.querySelector('textarea')!.disabled).toBe(true);
  });
});

describe('真实管家入口', () => {
  it('不自动处理卡片，不开放推送；决定与合并都携带原卡 key', () => {
    const onAction = vi.fn();
    show(<HubShell live showModeSwitch={false} items={items} flow={[match, intent, deliver, {
      kind: 'decide', key: 'decision', itemId: 2, question: '怎么处理？',
      options: [{ id: 'keep', label: '保留', effect: '不改' }],
    }]} onAction={onAction} />);
    tick(60_000);
    expect(onAction).not.toHaveBeenCalled();
    expect(host.textContent).not.toMatch(/自动开始|立即确定|合并并提交/);
    click('确认意图');
    click('保留不改');
    click('合并');
    expect(onAction.mock.calls).toEqual([
      [{ type: 'intent', key: 'i', op: 'confirm' }],
      [{ type: 'decide', key: 'decision', optionId: 'keep' }],
      [{ type: 'deliver', key: 'd', op: 'merge' }],
    ]);
  });

  it('路由仅展示授权交集，服务端回选后手动确认，冻结不可改选', () => {
    const onAction = vi.fn();
    const route = { kind: 'route', key: 'v1', text: '修正库存', signal: 'supplement', taskIds: [1, 2, 3], workspaceIds: ['shop', 'old'] } as const;
    const selected = { kind: 'task', itemId: 2 } as const;
    const renderRoute = (key: string, frozen = false, revoked = false) => show(<HubShell live showModeSwitch={false}
      items={items.map(i => ({ ...i, canReply: i.id !== 3 && !revoked }))} workspaces={workspaces} onAction={onAction}
      flow={[{ ...route, key, taskIds: [...route.taskIds], workspaceIds: [...route.workspaceIds], frozen, selected: key === 'v1' ? undefined : selected }]} />);
    renderRoute('v1');
    expect(document.body.textContent).not.toMatch(/任务[134]|旧商城/);
    button('新建任务 · 商城');
    click('补充 #2 任务2');
    tick(60000);
    expect(document.body.textContent).not.toContain('确认补充');
    expect(onAction.mock.calls).toEqual([[{ type: 'route', key: 'v1', op: 'pick', target: selected }]]);
    renderRoute('v2');
    tick(60000);
    expect(onAction).toHaveBeenCalledTimes(1);
    click('确认补充');
    expect(onAction).toHaveBeenLastCalledWith({ type: 'route', key: 'v2', op: 'confirm' });
    renderRoute('v3', true);
    expect(document.body.textContent).not.toContain('商城');
    click('重试确认');
    expect(onAction).toHaveBeenLastCalledWith({ type: 'route', key: 'v3', op: 'confirm' });
    renderRoute('v3', true, true);
    expect(button('重试确认').disabled).toBe(true);
    expect(document.body.textContent).not.toContain('任务2');
  });

  it('没有可用工作空间时保留独立问答', () => {
    show(<HubShell live showModeSwitch={false} workspaces={[workspaces[1]]} onSend={vi.fn()} />);
    expect(button('发给谁').textContent).toContain('问答');
  });

  it('新建失败保留原文和工作空间，受理后才回自动识别', async () => {
    const onSend = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    show(<HubShell live showModeSwitch={false} workspaces={workspaces} onSend={onSend} />);
    click('发给谁');
    expect(document.body.textContent).not.toContain('管理工作空间');
    act(() => { [...document.querySelectorAll<HTMLElement>('.cz-hub-pick__row')].find(r => r.textContent?.includes('商城'))!.click(); });
    type('交代一件事', ' 原文 ');
    await act(async () => { button('发送').click(); });
    expect(host.querySelector('textarea')!.value).toBe(' 原文 ');
    expect(button('发给谁').textContent).toContain('商城');
    await act(async () => { button('发送').click(); });
    expect(onSend.mock.calls[1]).toEqual([' 原文 ', { kind: 'new', workspaceId: 'shop' }]);
    expect(host.querySelector('textarea')!.value).toBe('');
    expect(button('发给谁').textContent).toContain('自动识别');
  });

  it('已选工作空间被禁用时明确标记不可用，保留原文且不改投问答', () => {
    const onSend = vi.fn();
    const shell = (disabled: boolean) => <HubShell live showModeSwitch={false} onSend={onSend}
      workspaces={[{ ...workspaces[0], disabled }]} />;
    show(shell(false));
    click('发给谁');
    act(() => { document.querySelectorAll<HTMLButtonElement>('.cz-hub-pick__row')[1].click(); });
    type('交代一件事', ' 原文 ');
    show(shell(true));
    expect(button('发给谁').textContent).toContain('目标不可用');
    expect(button('发送').disabled).toBe(true);
    expect(host.querySelector('textarea')!.value).toBe(' 原文 ');
    expect(onSend).not.toHaveBeenCalled();
  });

  const activeItem = (id: number): HubItem => ({ ...item(id, 'running', 1), canReply: true });
  const drawerInput = () => host.querySelector<HTMLInputElement>('aside .cz-hub-reply input')!;
  const editDrawer = (text: string) => act(() => {
    const field = drawerInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });

  it('详情消失只读保留草稿，切换事项不串稿；恢复后仅清受理项，切换身份清空', async () => {
    const onReply = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const shell = (view: number, seq: number, rows: HubItem[], identity = 'a') => <HubShell key={identity} live
      showModeSwitch={false} items={rows} onReply={onReply} openRequest={{ view, seq }} />;
    const both = [activeItem(1), activeItem(2)];
    show(shell(1, 1, both));
    click('回复这件事');
    editDrawer(' 第一份 ');
    show(shell(1, 1, [activeItem(2)]));
    expect(host.querySelector('aside [role="alert"]')?.textContent).toContain('#1 暂不可用');
    expect(drawerInput().value).toBe(' 第一份 ');
    expect(drawerInput().readOnly).toBe(true);
    const submit = () => host.querySelector<HTMLButtonElement>('aside button[aria-label="发送"]')!;
    expect(submit().disabled).toBe(true);
    act(() => { drawerInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onReply).not.toHaveBeenCalled();
    show(shell(2, 2, both));
    click('回复这件事');
    expect(drawerInput().value).toBe('');
    editDrawer('第二份');
    show(shell(1, 3, both));
    expect(drawerInput().readOnly).toBe(false);
    await act(async () => { submit().click(); });
    expect(drawerInput().value).toBe(' 第一份 ');
    await act(async () => { submit().click(); });
    expect(onReply.mock.calls).toEqual([[1, ' 第一份 '], [1, ' 第一份 ']]);
    show(shell(2, 4, both));
    expect(drawerInput().value).toBe('第二份');
    show(shell(1, 5, both));
    expect(drawerInput()).toBeNull();
    show(shell(2, 6, both, 'b'));
    click('回复这件事');
    expect(drawerInput().value).toBe('');
  });

  it('旧报告与 task 详情互换及关闭重开时保留同事项草稿', () => {
    const onReply = vi.fn();
    const shell = (row: HubItem, seq = 1) => <HubShell live showModeSwitch={false} items={[row]}
      onReply={onReply} openRequest={{ view: 1, seq }} />;
    const row = activeItem(1);
    show(shell(row));
    click('回复这件事');
    editDrawer('原草稿');
    show(shell({ ...row, task: { stage: 'build', blocks: [], members: [], modules: [], edges: [], revisions: [], messages: [], log: [] } }));
    expect(drawerInput().value).toBe('原草稿');
    editDrawer('修改后');
    show(shell(row));
    expect(drawerInput().value).toBe('修改后');
    act(() => { host.querySelector<HTMLElement>('.cz-hub-scrim')!.click(); });
    expect(drawerInput()).toBeNull();
    show(shell(row, 2));
    expect(drawerInput().value).toBe('修改后');
    expect(onReply).not.toHaveBeenCalled();
  });

  it('迁移回复全选删除后保留原输入节点，受理或离开后不残留空框', () => {
    const onReply = vi.fn();
    const row = activeItem(1);
    const task: HubItem = { ...row, task: { stage: 'build', blocks: [], members: [], modules: [], edges: [], revisions: [], messages: [], log: [] } };
    const open = (first: HubItem, view: number, seq: number) => show(<HubShell live showModeSwitch={false}
      items={[first, { ...task, id: 2 }]} onReply={onReply} openRequest={{ view, seq }} />);
    open(row, 1, 1);
    click('回复这件事');
    editDrawer('待替换');
    open(task, 1, 1);
    const field = drawerInput();
    field.select();
    editDrawer('');
    expect(drawerInput()).toBe(field);
    expect(field.value).toBe('');
    const submit = () => host.querySelector<HTMLButtonElement>('aside button[aria-label="发送"]')!;
    expect(submit().disabled).toBe(true);
    editDrawer('改写');
    expect(drawerInput()).toBe(field);
    act(() => { submit().click(); });
    expect(onReply.mock.calls).toEqual([[1, '改写']]);
    expect(drawerInput()).toBeNull();
    open(row, 1, 2);
    click('回复这件事');
    editDrawer('准备删除');
    open(task, 1, 2);
    editDrawer('');
    expect(drawerInput().value).toBe('');
    open(task, 2, 3);
    expect(drawerInput()).toBeNull();
    open(task, 1, 4);
    expect(drawerInput()).toBeNull();
  });

  const locked = [
    { ...item(1, 'running', 1), canReply: false, meta: '已批准，等待合并' },
    { ...item(2, 'done', 2), canReply: false, meta: '已合并' },
    { ...item(3, 'done', 3), canReply: false, meta: '已放弃' },
  ];

  it('已合并、已放弃和等待合并任务可查阅，不出现在补充目标和抽屉回复入口', () => {
    const onSend = vi.fn();
    const all = [...locked, { ...item(4, 'running', 4), canReply: true }];
    const shell = (view: 'list' | number, seq: number) => <HubShell live showModeSwitch={false} items={all}
      onSend={onSend} onReply={vi.fn()} openRequest={{ view, seq }} />;
    show(shell('list', 1));
    for (const it of locked) {
      expect(host.textContent).toContain(it.title);
      expect(host.querySelector(`[aria-label="回复 #${it.id}"]`)).toBeNull();
    }
    expect(button('回复 #4').disabled).toBe(false);
    for (const it of locked) {
      show(shell(it.id, it.id + 1));
      expect(button('回复这件事').disabled).toBe(true);
    }
    click('任务');
    click('发给谁');
    const menu = document.querySelector('.cz-hub-pick')!;
    for (const it of locked) expect(menu.textContent).not.toContain(it.title);
    expect(menu.textContent).toContain('任务4');
  });

  it('选中后任务转入等待合并，主输入和已展开抽屉均不能继续发送', () => {
    const onSend = vi.fn();
    const onReply = vi.fn();
    const shell = (it: HubItem, view: 'list' | number, seq: number) => <HubShell live showModeSwitch={false}
      items={[it]} onSend={onSend} onReply={onReply} openRequest={{ view, seq }} />;
    const active = { ...item(1, 'running', 1), canReply: true };
    show(shell(active, 'list', 1));
    click('回复 #1');
    type('交代一件事', '保留草稿');
    show(shell(active, 1, 2));
    click('回复这件事');
    const field = host.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '抽屉草稿');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    show(shell(locked[0], 1, 2));
    expect(button('发给谁').textContent).toContain('目标不可用');
    expect(host.querySelector('textarea')!.value).toBe('保留草稿');
    expect(field.value).toBe('抽屉草稿');
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="发送"]')];
    expect(buttons).toHaveLength(2);
    expect(buttons.every(b => b.disabled)).toBe(true);
    act(() => {
      for (const el of [field, host.querySelector('textarea')!]) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      }
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(onReply).not.toHaveBeenCalled();
  });

  it.each([undefined, false] as const)('卡内返工失败不丢原文，mergeAvailable=%s', async mergeAvailable => {
    const onAction = vi.fn().mockResolvedValue(false);
    show(<HubShell live showModeSwitch={false} flow={[{ ...deliver, mergeAvailable }]} onAction={onAction} />);
    click('继续修改');
    const field = host.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '补证据');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { button('发送').click(); });
    expect(field.value).toBe('补证据');
    expect(onAction).toHaveBeenCalledWith({ type: 'deliver', key: 'd', op: 'revise', text: '补证据' });
  });
});

describe('排序', () => {
  it('等你回复 > 进行中 > 完成，组内新的在前', () => {
    expect(sortItems(items).map((i) => i.id)).toEqual([3, 4, 2, 1]);
  });

  it('块按依赖分步，循环依赖不会死循环', () => {
    const b = (id: string, deps: string[]): TaskBlock => ({ id, title: id, state: 'waiting', deps, files: [] });
    expect(blockLevels([b('c', ['a']), b('a', []), b('b', [])]).map((l) => l.map((x) => x.id))).toEqual([['a', 'b'], ['c']]);
    expect(blockLevels([b('a', ['b']), b('b', ['a'])]).flat()).toHaveLength(2);
  });
});
