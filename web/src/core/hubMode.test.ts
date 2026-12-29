// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useHubMode } from './hubMode';
import { installHubModeTitlebarCompat } from './hubModeTitlebarCompat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.querySelector('cosyee-titlebar')?.remove();
  localStorage.removeItem('cz-mode');
});

it.each([null, 'work', 'hub', 'debug'])('旧偏好 %s 不生效，调试不跨身份、不持久化', pref => {
  if (pref) localStorage.setItem('cz-mode', pref);
  const root = createRoot(document.createElement('div'));
  let current!: ReturnType<typeof useHubMode>;
  function Probe({ identity }: { identity?: string }) {
    current = useHubMode(identity);
    return null;
  }
  const show = (identity?: string) => act(() => { root.render(createElement(Probe, { identity })); });
  try {
    show();
    expect(current.enterDebug).toBeUndefined();
    show('a');
    expect(current.mode).toBe('hub');
    act(() => current.enterDebug!());
    expect(current.mode).toBe('work');
    show('b');
    expect(current.mode).toBe('hub');
    show('a');
    expect(current.mode).toBe('hub');
    act(() => current.enterDebug!());
    act(() => current.exitDebug());
    expect(current.mode).toBe('hub');
    expect(localStorage.getItem('cz-mode')).toBe(pref);
  } finally { act(() => root.unmount()); }
});

it('旧标题栏和重挂的标题栏只删切换器，卸载后不再监听', async () => {
  const attach = () => {
    const host = document.createElement('cosyee-titlebar');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<span class="brand"></span><div id="hubmode"></div><button id="m"></button>';
    document.body.append(host);
    return shadow;
  };
  const first = attach();
  const stop = installHubModeTitlebarCompat();
  try {
    expect(first.getElementById('hubmode')).toBeNull();
    expect(first.getElementById('m')).not.toBeNull();
    first.host.remove();
    const next = attach();
    await Promise.resolve();
    expect(next.getElementById('hubmode')).toBeNull();
    const stale = document.createElement('div');
    stale.id = 'hubmode';
    next.append(stale);
    await Promise.resolve();
    expect(stale.isConnected).toBe(false);
    stop();
    next.append(stale);
    await Promise.resolve();
    expect(stale.isConnected).toBe(true);
  } finally { stop(); }
});
