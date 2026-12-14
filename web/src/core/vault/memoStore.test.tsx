import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VaultMemoClient } from './memoClient';
import { useVaultMemoStore } from './memoStore';
import type { VaultItemView } from './memoTypes';

vi.mock('../api', () => ({
  socket: {
    on: () => () => {},
    onReconnect: () => () => {},
  },
}));

function makeItem(id: string, title: string): VaultItemView {
  return {
    id,
    rev: 1,
    title,
    note: '',
    types: ['note'],
    tags: [],
    params: {},
    custom: {},
    ui: {},
    uses: 0,
    local: {},
    del: null,
    mergedInto: null,
    createdHlc: '0000000000001-0000-dev',
    updatedHlc: '0000000000001-0000-dev',
  };
}

function makeStubClient(items: VaultItemView[], overrides: Partial<VaultMemoClient> = {}): VaultMemoClient {
  return {
    listItems: vi.fn(async () => items),
    getItem: vi.fn(async (id) => items.find((item) => item.id === id) ?? items[0]),
    createItem: vi.fn(async () => items[0]),
    updateItem: vi.fn(async () => items[0]),
    recordUse: vi.fn(async () => {}),
    deleteItem: vi.fn(async () => {}),
    reveal: vi.fn(async () => 'secret'),
    history: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    listTypes: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({
      autoLock: { value: 15, unit: 'minute' as const },
      ai: { organize: { enabled: true, route: null }, search: { enabled: true, route: null } },
    })),
    saveSettings: vi.fn(async () => ({
      autoLock: { value: 15, unit: 'minute' as const },
      ai: { organize: { enabled: true, route: null }, search: { enabled: true, route: null } },
    })),
    unlockStatus: vi.fn(async () => ({ masterSet: true, unlocked: true })),
    unlock: vi.fn(async () => ({ token: 'tok', expiresAt: 1 })),
    lock: vi.fn(async () => {}),
    setMaster: vi.fn(async () => {}),
    resetMaster: vi.fn(async () => {}),
    organize: vi.fn(async () => {
      throw new Error('unused');
    }),
    commitDraft: vi.fn(async () => ({ id: 'x' })),
    aiSearch: vi.fn(async () => ({ ids: [], fallback: false })),
    replySecret: vi.fn(async () => {}),
    uploadPhoto: vi.fn(async () => ({ id: "att", mime: "image/png", size: 0 })),
    photoBlob: vi.fn(async () => new Blob()),
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useVaultMemoStore', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('calls client.aiSearch and reorders items by returned ids when aiSearch is enabled', async () => {
    const items = [makeItem('a', '第一条'), makeItem('b', '第二条'), makeItem('c', '第三条')];
    const aiSearch = vi.fn(async () => ({ ids: ['c', 'a'], fallback: true }));
    const listItems = vi.fn(async () => items);
    const client = makeStubClient(items, { listItems, aiSearch });

    let latest!: ReturnType<typeof useVaultMemoStore>;
    function Harness() {
      latest = useVaultMemoStore({ client, type: 'note' });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush();

    expect(latest.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(aiSearch).not.toHaveBeenCalled();

    await act(async () => {
      latest.setAiSearch(true);
      latest.setQuery('关键词');
    });
    await flush();

    expect(listItems).toHaveBeenLastCalledWith({ type: 'note', q: undefined });
    expect(aiSearch).toHaveBeenCalledWith({ q: '关键词', type: 'note' });
    expect(latest.items.map((item) => item.id)).toEqual(['c', 'a']);
    expect(latest.fallback).toBe(true);
  });
});
