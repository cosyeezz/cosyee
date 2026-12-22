// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildClientToolDescs,
  getClientToolbox,
  hasClientToolbox,
  renderToolIconSvg,
  useClientToolbox,
  type ClientToolboxSyncOptions,
} from './clientToolbox';
import { TOOLBOX_TOOL_IDS, defaultToolboxLayout, type ToolboxToolId } from './prefs';
import { OPTIONAL_TOOLS, TOOL_DEFS, TOOL_DEF_BY_ID } from './registry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SVG_SHAPE_RE = /<(path|rect|circle|line|polyline|polygon|ellipse)\b/i;

function emptyActive(): Record<ToolboxToolId, boolean> {
  return Object.fromEntries(TOOLBOX_TOOL_IDS.map((id) => [id, false])) as Record<ToolboxToolId, boolean>;
}

describe('工具箱注册表（registry）', () => {
  it('12 个常驻工具与 TOOLBOX_TOOL_IDS 一一对应，两个可选工具仅按开关注册', () => {
    expect(TOOL_DEFS).toHaveLength(12);
    expect(TOOL_DEFS.map((t) => t.id)).toEqual([...TOOLBOX_TOOL_IDS]);
    expect(OPTIONAL_TOOLS.map(t => t.id)).toEqual(['usage', 'health']);
    expect(TOOL_DEF_BY_ID.size).toBe(14);
    expect(buildClientToolDescs(vi.fn(), ['health']).map(t => t.id)).toEqual([...TOOLBOX_TOOL_IDS, 'health']);
    for (const t of [...TOOL_DEFS, ...OPTIONAL_TOOLS]) {
      expect(t.name.length).toBeGreaterThan(0);
      expect(t.iconName.length).toBeGreaterThan(0);
      expect(TOOL_DEF_BY_ID.get(t.id)).toBe(t);
    }
  });
});

describe('客户端工具箱模式判定与数据构造', () => {
  afterEach(() => {
    delete window.__cosyeeToolbox;
  });

  it('无 __cosyeeToolbox 或版本低于 1 时判定为非客户端模式', () => {
    delete window.__cosyeeToolbox;
    expect(hasClientToolbox()).toBe(false);
    expect(getClientToolbox()).toBeNull();

    window.__cosyeeToolbox = { version: 0, register: vi.fn(), setState: vi.fn() };
    expect(hasClientToolbox()).toBe(false);

    window.__cosyeeToolbox = { version: 1, register: vi.fn(), setState: vi.fn() };
    expect(hasClientToolbox()).toBe(true);
    expect(getClientToolbox()).toBe(window.__cosyeeToolbox);
  });

  it('buildClientToolDescs 生成全部工具，icon 以 <svg 开头且含图形元素并缓存，defaultTopbar 与桌面默认一致', () => {
    const onSelect = vi.fn();
    let descs: CosyeeToolboxToolDesc[] = [];
    act(() => {
      descs = buildClientToolDescs(onSelect);
    });
    expect(descs).toHaveLength(TOOLBOX_TOOL_IDS.length);

    const expectedTopbar = new Set(defaultToolboxLayout(false).topbar);
    for (const d of descs) {
      expect(d.icon.trim().startsWith('<svg')).toBe(true);
      expect(d.icon.trim().endsWith('</svg>')).toBe(true);
      expect(SVG_SHAPE_RE.test(d.icon)).toBe(true);
      expect(d.defaultTopbar).toBe(expectedTopbar.has(d.id as ToolboxToolId));
    }

    // 结果缓存：同一图标名返回一致字符串
    expect(renderToolIconSvg(TOOL_DEF_BY_ID.get('vault')!.iconName)).toBe(descs.find((d) => d.id === 'vault')!.icon);

    // onSelect 调到对应 id
    descs.find((d) => d.id === 'checkin')!.onSelect();
    descs.find((d) => d.id === 'address')!.onSelect();
    descs.find((d) => d.id === 'tasks')!.onSelect();
    expect(onSelect).toHaveBeenNthCalledWith(1, 'checkin');
    expect(onSelect).toHaveBeenNthCalledWith(2, 'address');
    expect(onSelect).toHaveBeenNthCalledWith(3, 'tasks');
  });
});

describe('useClientToolbox hook', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete window.__cosyeeToolbox;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('非客户端模式返回 false', () => {
    let result: boolean | null = null;
    function Harness(props: ClientToolboxSyncOptions) {
      result = useClientToolbox(props);
      return null;
    }
    act(() => {
      root.render(
        createElement(Harness, {
          initialLayout: defaultToolboxLayout(false),
          onSelectTool: vi.fn(),
          active: emptyActive(),
          checkinDot: false,
          speechDot: false,
        }),
      );
    });
    expect(result).toBe(false);
  });

  it('推迟到生命周期外 register 全部工具，register 前不发 setState，register 后补发并同步状态且无 React 警告', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const register = vi.fn();
    const setState = vi.fn();
    window.__cosyeeToolbox = { version: 1, register, setState };

    const customLayout = {
      topbar: ['android', 'twofa', 'mail'] as ToolboxToolId[],
      menu: [...TOOLBOX_TOOL_IDS],
    };
    const onSelectV1 = vi.fn();
    const onSelectV2 = vi.fn();
    let enabled: boolean | null = null;

    function Harness(props: ClientToolboxSyncOptions) {
      enabled = useClientToolbox(props);
      return null;
    }

    // 挂载时已有工具打开与提示点：register 尚未触发，也不应发 setState
    act(() => {
      root.render(
        createElement(Harness, {
          initialLayout: customLayout,
          onSelectTool: onSelectV1,
          active: { ...emptyActive(), browser: true },
          checkinDot: true,
          speechDot: false,
        }),
      );
    });

    expect(enabled).toBe(true);
    expect(register).not.toHaveBeenCalled();
    expect(setState).not.toHaveBeenCalled();

    // 推进宏任务计时器：触发 1 次 register，并补发当前已打开工具与提示点的 setState
    act(() => {
      vi.runOnlyPendingTimers();
    });

    expect(register).toHaveBeenCalledTimes(1);
    const [registeredTools, opts] = register.mock.calls[0] as [
      CosyeeToolboxToolDesc[],
      { initialLayout?: { topbar: string[]; menu: string[] } },
    ];
    expect(registeredTools).toHaveLength(TOOLBOX_TOOL_IDS.length);
    for (const t of registeredTools) {
      expect(t.icon.startsWith('<svg')).toBe(true);
      expect(SVG_SHAPE_RE.test(t.icon)).toBe(true);
    }
    expect(opts).toEqual({ initialLayout: { ...customLayout, topbar: ['android', 'vault'] } });

    expect(setState).toHaveBeenCalledWith('browser', { active: true });
    expect(setState).toHaveBeenCalledWith('checkin', { active: false, dot: 'warn' });
    expect(setState).toHaveBeenCalledTimes(2);

    setState.mockClear();

    // 更新状态与回调：不重复 register，onSelect 走最新回调，同步增量 setState
    act(() => {
      root.render(
        createElement(Harness, {
          initialLayout: customLayout,
          onSelectTool: onSelectV2,
          active: { ...emptyActive(), twofa: true, browser: true },
          checkinDot: true,
          speechDot: true,
        }),
      );
    });

    expect(register).toHaveBeenCalledTimes(1);
    registeredTools.find((t) => t.id === 'vault')!.onSelect();
    expect(onSelectV1).not.toHaveBeenCalled();
    expect(onSelectV2).toHaveBeenCalledWith('vault');

    expect(setState).toHaveBeenCalledWith('vault', { active: true });
    expect(setState).toHaveBeenCalledWith('speech', { active: false, dot: 'warn' });
    expect(setState).toHaveBeenCalledTimes(2);

    setState.mockClear();

    // 关闭状态与清除提示点
    act(() => {
      root.render(
        createElement(Harness, {
          initialLayout: customLayout,
          onSelectTool: onSelectV2,
          active: emptyActive(),
          checkinDot: false,
          speechDot: false,
        }),
      );
    });

    expect(setState).toHaveBeenCalledWith('vault', { active: false });
    expect(setState).toHaveBeenCalledWith('browser', { active: false });
    expect(setState).toHaveBeenCalledWith('checkin', { active: false, dot: null });
    expect(setState).toHaveBeenCalledWith('speech', { active: false, dot: null });
    expect(setState).toHaveBeenCalledTimes(4);

    expect(errorSpy).not.toHaveBeenCalled();
  });
});
