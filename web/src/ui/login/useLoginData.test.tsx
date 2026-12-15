// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KeepLoginItem } from '@cosyee/shared';
import type { LoginClient } from './loginClient';
import { useLoginData } from './useLoginData';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let data: ReturnType<typeof useLoginData>;
const items = [{ id: 'a', siteId: 'example.com', profile: 'default' }, { id: 'b', siteId: 'example.com', profile: 'Work' }] as KeepLoginItem[];

function mount(list: LoginClient['list']) {
  root = createRoot(document.createElement('div'));
  const saveGroups = vi.fn<LoginClient['saveGroups']>().mockImplementation(async groups => groups);
  const client = { list, groups: async () => [{ id: 'a', name: 'A', sites: [] }], saveGroups } as unknown as LoginClient;
  const consumeTarget = vi.fn();
  function Probe({ locked, generation, seq }: { locked: boolean; generation: number; seq?: number }) {
    data = useLoginData(client, {
      gate: { locked, generation }, consumeTarget,
      target: seq ? { tab: 'sessions', loginId: 'b', seq } : undefined,
    });
    return null;
  }
  const render = (locked: boolean, generation: number, seq?: number) =>
    act(async () => { root.render(<Probe locked={locked} generation={generation} seq={seq} />); });
  return { render, consumeTarget, saveGroups };
}

afterEach(() => act(() => root.unmount()));

describe('useLoginData', () => {
  it('在完整列表定位其他身份的条目，同一 id 的新 seq 再次跳转', async () => {
    const { render, consumeTarget } = mount(async () => items);
    await render(false, 0);
    expect(data.rows.accounts[0]?.items).toHaveLength(2);
    await render(false, 0, 1);
    expect(data.selected?.id).toBe('b');
    expect(consumeTarget).toHaveBeenCalledWith(1);
    await render(false, 0);
    act(() => data.setSelId('a'));
    expect(data.selected?.id).toBe('a');
    await render(false, 0, 2);
    expect(data.selected?.id).toBe('b');
    expect(consumeTarget).toHaveBeenCalledWith(2);
  });

  it('同站账号独立定位，分组乐观更新，失败回滚并抛错', async () => {
    const { render, saveGroups } = mount(async () => [...items].reverse());
    await render(false, 0);
    expect(data.rowOf(items[1]!)).toEqual([...items].reverse());
    const initial = data.siteGroups;
    expect(initial[0]?.name).toBe('A');
    let reject!: (error: Error) => void;
    saveGroups.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    let pending!: Promise<void>;
    act(() => { pending = data.saveGroups([]); });
    expect(data.siteGroups).toEqual([]);
    await act(async () => {
      reject(new Error('失败'));
      await expect(pending).rejects.toThrow('失败');
    });
    expect(data.siteGroups).toEqual(initial);
    await act(async () => data.saveGroups([]));
    expect(data.siteGroups).toEqual([]);
  });

  it('上锁清空列表和选中项，重新解锁后拒收旧请求', async () => {
    let finish!: (items: KeepLoginItem[]) => void;
    const pending = new Promise<KeepLoginItem[]>(resolve => { finish = resolve; });
    const list = vi.fn<LoginClient['list']>().mockResolvedValueOnce(items)
      .mockReturnValueOnce(pending).mockResolvedValue([]);
    const { render } = mount(list);
    await render(false, 0, 1);
    expect(data.selected?.id).toBe('b');
    act(() => data.load());
    await render(true, 1);
    expect(data.items).toBeNull();
    expect(data.selected).toBeUndefined();
    expect(data.siteGroups).toEqual([]);
    expect(data.profiles).toEqual([]);
    await render(false, 1);
    await act(async () => finish(items));
    expect(data.items).toEqual([]);
    expect(data.selected).toBeUndefined();
  });

  it('即使未渲染锁屏，generation 变化也先移除旧数据', async () => {
    const list = vi.fn<LoginClient['list']>().mockResolvedValueOnce(items).mockReturnValue(new Promise(() => {}));
    const { render } = mount(list);
    await render(false, 0);
    expect(data.items).toEqual(items);
    await render(false, 1);
    expect(data.items).toBeNull();
    expect(data.selected).toBeUndefined();
  });
});
