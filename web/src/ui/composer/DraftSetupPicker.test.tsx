// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DraftSetupPicker } from './DraftSetupPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('DraftSetupPicker', () => {
  it('收起态只显示主代理名称而不展示工作空间名，展开面板仍可切换工作空间', () => {
    const onSelectWorkspace = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() =>
      root!.render(
        <DraftSetupPicker
          engine="agy"
          onEngineChange={vi.fn()}
          workspace={{
            workspaces: [
              { path: 'F:\\Cosyee', name: 'Cosyee' },
              { path: 'F:\\Other', name: 'Other' },
            ],
            currentWorkspace: 'F:\\Cosyee',
            onSelectWorkspace,
            onMoveToTop: vi.fn(),
            onRemove: vi.fn(),
            onOpenFolder: vi.fn(),
          }}
        />,
      ),
    );
    const btn = host.querySelector('.cz-draft-setup__btn')!;
    expect(btn.textContent).toBe('Agy');
    expect(btn.textContent).not.toContain('Cosyee');

    act(() => (btn as HTMLElement).click());
    const menu = host.querySelector('.cz-draft-setup__menu')!;
    expect(menu.textContent).toContain('工作空间');
    expect(menu.textContent).toContain('Cosyee');
    expect(menu.textContent).toContain('Other');
  });
});
