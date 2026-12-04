// @vitest-environment jsdom
// 额度用尽换号：switch 事件只作为进行中译文的提示，完成后不留在已保存的译文里。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TranslateEvent, TranslationMap } from '@cosyee/shared';
import { useTranslations, type TranslationItem } from './useTranslations';

const streams: Array<(ev: TranslateEvent) => void> = [];
vi.mock('../../../core/translateApi', () => ({
  streamTranslate: (_body: unknown, onEvent: (ev: TranslateEvent) => void) => {
    streams.push(onEvent);
    return new Promise<void>(() => {});
  },
  translateApi: { remove: async () => ({ ok: true }) },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  streams.length = 0;
});

const source = { msgId: 'm1', exact: 'Hello world' };

async function mount() {
  let saved: TranslationMap = {};
  const out: { items: TranslationItem[]; translate: (s: typeof source) => void } = { items: [], translate: () => {} };
  function Harness() {
    const r = useTranslations({
      sessionId: 's1',
      saved,
      patchSaved: (_sid, fn) => {
        saved = fn(saved);
        rerender();
      },
    });
    out.items = r.items;
    out.translate = r.translate;
    return null;
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const rerender = () => root!.render(<Harness />);
  await act(async () => rerender());
  return out;
}

describe('useTranslations 换号提示', () => {
  it('switch 事件写进进行中的 notice；完成后只剩已保存的译文', async () => {
    const h = await mount();
    await act(async () => h.translate(source));
    const emit = (ev: TranslateEvent) => act(async () => streams[0]!(ev));
    await emit({ type: 'start', lang: 'zh', model: 'flash' });
    await emit({ type: 'switch', message: '账号 A 额度已用尽，改用 B' });
    expect(h.items[0]!.pending).toMatchObject({ phase: 'loading', notice: '账号 A 额度已用尽，改用 B' });
    await emit({ type: 'delta', text: '你好' });
    expect(h.items[0]!.pending).toMatchObject({ phase: 'streaming', text: '你好', notice: '账号 A 额度已用尽，改用 B' });
    await emit({ type: 'done', entry: { id: 'e1', msgId: 'm1', exact: 'Hello world', lang: 'zh', text: '你好', at: 1 } });
    expect(h.items).toHaveLength(1);
    expect(h.items[0]!.pending).toBeUndefined();
    expect(h.items[0]!.entry).not.toHaveProperty('notice');
  });
});
