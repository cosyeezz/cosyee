// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { api } from '../../core/api';
import { ProfileMenu } from './ProfileMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('按身份列出打开页签，选择身份或精确切换页签', async () => {
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  const select = vi.fn(async () => {});
  const profiles = [
    { id: 'work', name: '工作', running: true, tabs: [
      { targetId: 'a', title: '项目看板', active: true }, { targetId: 'b', title: '设计文档', active: false },
    ] },
    { id: 'personal', name: '个人', running: false, tabs: [] },
  ];
  vi.spyOn(api, 'browserProfileTabs').mockResolvedValue({ profiles } as Awaited<ReturnType<typeof api.browserProfileTabs>>);
  try {
    await act(async () => root.render(<ProfileMenu onClose={vi.fn()} onSelect={select} />));
    expect(el.querySelectorAll('section')).toHaveLength(2);
    expect(el.querySelector('[aria-current=true]')?.textContent).toContain('项目看板');
    expect(el.querySelector('section:last-child .cz-profile-tab')).toBeNull();
    await act(async () => el.querySelector<HTMLButtonElement>('[title="设计文档"]')!.click());
    expect(select).toHaveBeenCalledWith('work', 'b');
  } finally {
    await act(async () => root.unmount());
    el.remove();
    vi.restoreAllMocks();
  }
});
