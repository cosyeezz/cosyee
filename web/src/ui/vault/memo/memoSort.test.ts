import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VaultItemView } from '../../../core/vault/memoTypes';
import { sortItems, useFrozenOrder, useUsageRecorder } from './memoSort';

function item(id: string, uses = 0, lastUsedAt = 0, pinnedAt = 0): VaultItemView {
  return {
    id, uses, updatedHlc: id, ui: { lastUsedAt, pinnedAt },
    rev: 1, title: id, note: '', types: ['note'], tags: [], params: {}, custom: {},
    local: {}, del: null, mergedInto: null, createdHlc: id,
  };
}

const ids = (items: VaultItemView[]) => items.map(it => it.id);

function mount(render: () => void) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  function Probe() {
    render();
    return null;
  }
  const update = () => act(() => { root.render(createElement(Probe)); });
  update();
  return { update, unmount: () => act(() => root.unmount()) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('备忘排序和使用计数', () => {
  it('两种模式均按置顶时间优先，常用依次比较次数、使用时间、修改时间', () => {
    const items = [item('1', 0, 0, 2), item('2', 10, 0, 1), item('3', 6), item('4', 5, 2), item('5', 5, 1), item('6', 5, 1)];
    expect(ids(sortItems(items, 'frequent'))).toEqual(['1', '2', '3', '4', '6', '5']);
    expect(ids(sortItems(items, 'recent'))).toEqual(['1', '2', '6', '5', '4', '3']);
  });

  it('刷新保留位置和最新值，新条目排在置顶后，置顶和切页重新排序，AI 保留相关度', () => {
    let items = [item('1', 2), item('2', 1), item('3')];
    let key = 'note';
    let ranked = false;
    let shown: VaultItemView[] = [];
    const root = mount(() => { shown = useFrozenOrder(items, 'frequent', key, ranked); });
    items = [item('2', 5), item('1', 2), item('3')];
    root.update();
    expect(ids(shown)).toEqual(['1', '2', '3']);
    expect(shown[1].uses).toBe(5);
    items = [item('1', 2), item('2', 5), item('3', 0, 0, 1)];
    root.update();
    expect(ids(shown)).toEqual(['3', '2', '1']);
    items = [...items, item('4')];
    root.update();
    expect(ids(shown)).toEqual(['3', '4', '2', '1']);
    key = 'login';
    root.update();
    expect(ids(shown)).toEqual(['3', '2', '1', '4']);
    ranked = true;
    root.update();
    expect(ids(shown)).toEqual(['3', '1', '2', '4']);
    root.unmount();
  });

  it('按条目防抖 1.5 秒，达到 50、关闭或卸载立即发送', () => {
    vi.useFakeTimers();
    const client = { recordUse: vi.fn(async (_id: string, _delta: number) => {}) };
    let open = true;
    let record!: (id: string) => void;
    const root = mount(() => { record = useUsageRecorder(client, open); });
    record('a');
    vi.advanceTimersByTime(1000);
    record('a');
    vi.advanceTimersByTime(1499);
    expect(client.recordUse).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(client.recordUse).toHaveBeenCalledWith('a', 2);
    for (let i = 0; i < 50; i++) record('b');
    expect(client.recordUse).toHaveBeenCalledWith('b', 50);
    record('c');
    open = false;
    root.update();
    expect(client.recordUse).toHaveBeenCalledWith('c', 1);
    open = true;
    root.update();
    record('d');
    root.unmount();
    vi.runAllTimers();
    expect(client.recordUse.mock.calls).toEqual([['a', 2], ['b', 50], ['c', 1], ['d', 1]]);
  });
});
