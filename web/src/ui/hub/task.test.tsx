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
