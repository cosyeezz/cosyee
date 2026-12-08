// Cosyee 主题包：直接取仓库 design/ 里的规范与设计（每套设计含白天与黑夜配色），打进前端包，
// 每台机器装上就能选。默认主题包是 design/active.json 指向的那套，它已由 spec gen 写进 tokens.css；
// 选其他主题包时生成一份更高优先级的 CSS 变量，交给 core/theme 缓存并在首帧前注入。
import type { DesignData, DesignSpec } from '@cosyee/shared';
import specJson from '../../../../design/ui-spec.json';
import activeJson from '../../../../design/active.json';
import { getThemePackId, setThemePack } from '../../core/theme';
import { designCss } from './tokens';

const designModules = import.meta.glob<{ default: DesignData }>('../../../../design/designs/*.json', {
  eager: true,
});

export const THEME_PACK_SPEC = specJson as unknown as DesignSpec;
export const DEFAULT_THEME_PACK_ID: string = (activeJson as { id: string }).id;

/** 全部主题包，默认主题包排第一，其余按 id 排序 */
export const THEME_PACKS: readonly DesignData[] = Object.values(designModules)
  .map((m) => m.default)
  .sort((a, b) =>
    a.id === DEFAULT_THEME_PACK_ID ? -1 : b.id === DEFAULT_THEME_PACK_ID ? 1 : a.id.localeCompare(b.id),
  );

// 比 tokens.css 的 :root / :root[data-theme] 多一个 html 类型选择器，不依赖样式表先后顺序
const PACK_SELECTORS = {
  dark: 'html:root,\nhtml:root[data-theme="dark"]',
  light: 'html:root[data-theme="light"]',
} as const;

export function themePackCss(design: DesignData): string {
  return designCss(THEME_PACK_SPEC, design, PACK_SELECTORS, 'html:root');
}

/** 当前选中的主题包 id（未选过即默认主题包） */
export function currentThemePackId(): string {
  return getThemePackId() ?? DEFAULT_THEME_PACK_ID;
}

/** 选中主题包；默认主题包或找不到的 id 都回到 tokens.css */
export function selectThemePack(id: string): void {
  const design = THEME_PACKS.find((d) => d.id === id);
  if (!design || id === DEFAULT_THEME_PACK_ID) {
    setThemePack(null, null);
    return;
  }
  setThemePack(id, themePackCss(design));
}

/** 启动后用最新的设计数据刷新缓存的主题包 CSS（升级后配色有变也能跟上） */
export function refreshThemePack(): void {
  const id = getThemePackId();
  if (id) selectThemePack(id);
}
