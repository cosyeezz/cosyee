// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DesignCheckResult, DesignData, DesignOverview, DesignSpec } from '@cosyee/shared';
import specJson from '../../../../design/ui-spec.json';
import stoneJson from '../../../../design/designs/stone.json';
import { api } from '../../core/api';
import DesignSystemPanel from './DesignSystemPanel';
import { clearTryOn, TRYON_STYLE_ID } from './tokens';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALT_DESIGN: DesignData = {
  ...(JSON.parse(JSON.stringify(stoneJson)) as DesignData),
  id: 'mist',
  name: '冷雾',
  desc: '冷灰蓝、直角利落',
  palette: {
    dark: {
      ...(stoneJson.palette.dark as Record<string, string>),
      bg: '#15181c',
      accent: '#9db8e8',
    },
    light: {
      ...(stoneJson.palette.light as Record<string, string>),
      bg: '#f7f8fa',
      accent: '#2f5fb3',
    },
  },
};

const MOCK_OVERVIEW: DesignOverview = {
  root: 'F:/Cosyee',
  exists: true,
  activeId: 'stone',
  spec: specJson as unknown as DesignSpec,
  designs: [stoneJson as unknown as DesignData, ALT_DESIGN],
  tokensOut: 'web/src/styles/tokens.css',
};

const MOCK_CHECK: DesignCheckResult = {
  validate: {
    ok: true,
    spec: 'design/ui-spec.json',
    active: 'stone',
    errors: [],
    designs: [
      { id: 'stone', file: 'design/designs/stone.json', ok: true, errors: [], warnings: [], contrastFails: [] },
      { id: 'mist', file: 'design/designs/mist.json', ok: true, errors: [], warnings: [], contrastFails: [] },
    ],
  },
  lint: {
    total: 420,
    files: 5,
    byRule: { 'no-raw-color': 200 },
    byFile: { 'web/src/ui/sidebar/Sidebar.css': 420 },
    issues: [],
    baselineTotal: 548,
  },
};

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  clearTryOn();
  vi.spyOn(api, 'designOverview').mockResolvedValue(MOCK_OVERVIEW);
  vi.spyOn(api, 'designCheck').mockResolvedValue(MOCK_CHECK);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  clearTryOn();
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('DesignSystemPanel', () => {
  it('试穿插入 #cz-design-tryon style，点击还原后移除', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <DesignSystemPanel open onClose={() => {}} sessionId="s1" cwd="F:/Cosyee" />,
      );
    });
    await flush();

    const tryBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '试穿',
    );
    expect(tryBtn).toBeTruthy();

    await act(async () => {
      tryBtn!.click();
    });

    const styleEl = document.getElementById(TRYON_STYLE_ID);
    expect(styleEl).toBeTruthy();
    expect(styleEl!.textContent).toContain('#15181c');

    const restoreBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '还原',
    );
    expect(restoreBtn).toBeTruthy();

    await act(async () => {
      restoreBtn!.click();
    });

    expect(document.getElementById(TRYON_STYLE_ID)).toBeNull();
  });

  it('应用后保留试穿样式，点击撤回调用 designApply(prevId) 并移除试穿样式', async () => {
    const applySpy = vi
      .spyOn(api, 'designApply')
      .mockResolvedValueOnce({ activeId: 'mist', prevId: 'stone', files: [] })
      .mockResolvedValueOnce({ activeId: 'stone', prevId: 'mist', files: [] });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <DesignSystemPanel
          open
          onClose={() => {}}
          sessionId="s1"
          cwd="F:/Cosyee"
          initialView="editor"
        />,
      );
    });
    await flush();

    // 切换到「冷雾」
    const mistOpt = Array.from(document.querySelectorAll('.cz-ds-dopt')).find((el) =>
      el.textContent?.includes('冷雾'),
    ) as HTMLButtonElement | undefined;
    expect(mistOpt).toBeTruthy();
    await act(async () => {
      mistOpt!.click();
    });

    // 点顶栏「应用」打开确认 Popover
    const topApplyBtn = Array.from(document.querySelectorAll('.cz-ds-tools button')).find(
      (b) => b.textContent?.trim() === '应用',
    ) as HTMLButtonElement | undefined;
    expect(topApplyBtn).toBeTruthy();
    await act(async () => {
      topApplyBtn!.click();
    });

    // 点确认 Popover 里的「应用」
    const confirmApplyBtn = Array.from(document.querySelectorAll('.cz-ds-confirm button')).find(
      (b) => b.textContent?.trim() === '应用',
    ) as HTMLButtonElement | undefined;
    expect(confirmApplyBtn).toBeTruthy();
    await act(async () => {
      confirmApplyBtn!.click();
    });
    await flush();

    expect(applySpy).toHaveBeenNthCalledWith(1, 's1', 'mist', 'F:/Cosyee');
    expect(document.getElementById(TRYON_STYLE_ID)).toBeTruthy();

    // 点 Toast 里的「撤回」
    const undoBtn = Array.from(document.querySelectorAll('.ui-toast button')).find(
      (b) => b.textContent?.trim() === '撤回',
    ) as HTMLButtonElement | undefined;
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });
    await flush();

    expect(applySpy).toHaveBeenNthCalledWith(2, 's1', 'stone', 'F:/Cosyee');
    expect(document.getElementById(TRYON_STYLE_ID)).toBeNull();
  });
});
