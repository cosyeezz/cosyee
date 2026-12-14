// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { MailNotice, type MailNoticeClient } from '../mail/MailNotice';

it('锁定时显示新邮件计数，点击打开邮件标签且不定位旧邮件', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  let emit!: (m: ServerMsg) => void;
  const client: MailNoticeClient = {
    list: async () => [],
    read: vi.fn(),
    subscribe: listener => { emit = listener; return () => {}; },
  };
  const onOpen = vi.fn();
  try {
    await act(async () => root.render(<MailNotice suppressed={false} client={client} onOpen={onOpen} />));
    act(() => emit({ t: 'mail.notify', count: 3 }));
    const button = document.querySelector<HTMLButtonElement>('.cz-mnotice__main')!;
    expect(button.textContent).toBe('3 封新邮件');
    act(() => button.click());
    expect(onOpen).toHaveBeenCalledWith();
    expect(document.body.textContent).not.toContain('封新邮件');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
