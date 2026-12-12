// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { BrowserCard } from '@cosyee/shared';
import { BrowserCardView } from './BrowserCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each(['ai', 'user', 'done'] as const)('浏览器卡片 %s 文案与动作', (state) => {
  const card: BrowserCard = {
    state, id: '1', sessionId: 's', at: 1, updatedAt: 1, profile: 'default', targetId: 't',
    title: '域名解析', url: 'https://example.com', by: 'ai', steps: ['确认记录', '保存'],
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  const actions = { onOpen: vi.fn(), onTakeOver: vi.fn(), onResume: vi.fn() };
  try {
    act(() => root.render(<BrowserCardView card={card} {...actions} />));
    expect(host.textContent).toContain({ ai: 'AI 操作中', user: '任务已暂停', done: '浏览器' }[state]);
    expect(host.textContent).toContain(card.title);
    if (state === 'user') expect(host.textContent).toContain('正在等待你处理确认记录保存');
    act(() => host.querySelector<HTMLButtonElement>('button[title]')!.click());
    expect(actions.onOpen).toHaveBeenCalledWith(card);
    if (state === 'done') return;
    const button = host.querySelector<HTMLButtonElement>('.cz-brcard__act')!;
    expect(button.textContent).toContain(state === 'ai' ? '接管' : '继续');
    act(() => button.click());
    expect(state === 'ai' ? actions.onTakeOver : actions.onResume).toHaveBeenCalledWith(card);
  } finally {
    act(() => root.unmount());
  }
});
