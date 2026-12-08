import { afterEach, describe, expect, it } from 'vitest';
import { getThemePackId, installTheme, PACK_STYLE_ID } from '../../core/theme';
import { DEFAULT_THEME_PACK_ID, selectThemePack, THEME_PACK_SPEC, THEME_PACKS } from './themePacks';
import { applyTryOn, clearTryOn } from './tokens';

const packStyle = () => document.getElementById(PACK_STYLE_ID) as HTMLStyleElement | null;
const other = () => THEME_PACKS.find((d) => d.id !== DEFAULT_THEME_PACK_ID)!;

afterEach(() => {
  clearTryOn();
  selectThemePack(DEFAULT_THEME_PACK_ID);
  localStorage.clear();
});

describe('Cosyee 主题包', () => {
  it('默认主题包排第一，每套都有白天与黑夜配色', () => {
    expect(THEME_PACKS[0]?.id).toBe(DEFAULT_THEME_PACK_ID);
    expect(THEME_PACKS.length).toBeGreaterThan(1);
    for (const d of THEME_PACKS) {
      expect(d.palette?.dark?.bg).toBeTruthy();
      expect(d.palette?.light?.bg).toBeTruthy();
    }
  });

  it('选非默认主题包注入高优先级变量并缓存，选回默认即移除', () => {
    const d = other();
    selectThemePack(d.id);
    expect(getThemePackId()).toBe(d.id);
    const css = packStyle()?.textContent ?? '';
    expect(css).toContain('html:root[data-theme="light"]');
    expect(css).toContain(`--bg: ${d.palette!.light.bg};`);
    expect(localStorage.getItem('cz-theme-pack')).toBe(d.id);

    selectThemePack(DEFAULT_THEME_PACK_ID);
    expect(getThemePackId()).toBeNull();
    expect(packStyle()).toBeNull();
    expect(localStorage.getItem('cz-theme-pack')).toBeNull();
  });

  it('刷新后从缓存恢复主题包', () => {
    const d = other();
    selectThemePack(d.id);
    packStyle()?.remove();
    installTheme();
    expect(getThemePackId()).toBe(d.id);
    expect(packStyle()?.textContent).toContain('html:root');
  });

  it('试穿期间暂停主题包，结束后恢复', () => {
    selectThemePack(other().id);
    expect(applyTryOn(THEME_PACK_SPEC, THEME_PACKS[0]!)).toBe(true);
    expect(packStyle()?.media).toBe('not all');
    clearTryOn();
    expect(packStyle()?.media).toBe('');
  });
});
