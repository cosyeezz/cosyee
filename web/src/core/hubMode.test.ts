import { afterEach, describe, expect, it } from 'vitest';
import { MODE_EVENT, MODE_KEY, readMode, requestMode, saveMode } from './hubMode';
import { ensureTitlebarModeSwitch } from './hubModeTitlebarCompat';

afterEach(() => {
  localStorage.clear();
  document.querySelector('cosyee-titlebar')?.remove();
});

describe('hubMode', () => {
  it('默认 work，hub 存 cz-mode，切回 work 删键', () => {
    expect(readMode()).toBe('work');
    saveMode('hub');
    expect(localStorage.getItem(MODE_KEY)).toBe('hub');
    expect(readMode()).toBe('hub');
    saveMode('work');
    expect(localStorage.getItem(MODE_KEY)).toBeNull();
  });

  it('requestMode 派发 cosyee:mode 带 mode 与坐标', () => {
    let got: unknown;
    const on = (e: Event) => { got = (e as CustomEvent).detail; };
    window.addEventListener(MODE_EVENT, on);
    requestMode('hub', null);
    window.removeEventListener(MODE_EVENT, on);
    expect(got).toMatchObject({ mode: 'hub' });
  });
});

describe('hubModeTitlebarCompat', () => {
  it('旧标题栏缺控件时在 .brand 后幂等注入，点击派发事件', () => {
    const host = document.createElement('cosyee-titlebar');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<div class="bar"><span class="brand">Cosyee</span><div class="grow"></div></div>';
    document.body.appendChild(host);
    expect(ensureTitlebarModeSwitch('work')).toBe(true);
    expect(ensureTitlebarModeSwitch('hub')).toBe(true);
    expect(sr.querySelectorAll('#hubmode').length).toBe(1);
    expect(sr.querySelector('.brand')!.nextElementSibling!.id).toBe('hubmode');
    expect(sr.getElementById('hubmode')!.getAttribute('data-mode')).toBe('hub');
    let got: unknown;
    const on = (e: Event) => { got = (e as CustomEvent).detail; };
    window.addEventListener(MODE_EVENT, on);
    (sr.querySelector('button[data-m="work"]') as HTMLElement).click();
    window.removeEventListener(MODE_EVENT, on);
    expect(got).toMatchObject({ mode: 'work' });
  });
});
