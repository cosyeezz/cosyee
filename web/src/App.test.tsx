import { Suspense } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('./app/MainApp', () => ({ MainApp: () => null }));

async function entry(development: boolean) {
  vi.stubEnv('DEV', development);
  vi.resetModules();
  const { App } = await import('./App');
  const { MainApp } = await import('./app/MainApp');
  return { App, MainApp };
}

afterEach(() => {
  vi.unstubAllEnvs();
  history.replaceState(null, '', '/');
});

it('生产环境忽略所有 dev 参数，包括未知页', async () => {
  const { App, MainApp } = await entry(false);
  for (const name of ['composer', 'flow', 'manage', 'missing']) {
    history.replaceState(null, '', `/?dev=${name}`);
    expect(App().type).toBe(MainApp);
  }
});

it('开发环境保留预览和未知页提示', async () => {
  const { App, MainApp } = await entry(true);
  expect(App().type).toBe(MainApp);
  for (const name of ['composer', 'flow', 'manage']) {
    history.replaceState(null, '', `/?dev=${name}`);
    expect(App().type).toBe(Suspense);
  }
  history.replaceState(null, '', '/?dev=missing');
  expect(App().type).toBe('div');
});

it('生产环境混入 dev 参数不影响独立窗口', async () => {
  const { App } = await entry(false);
  history.replaceState(null, '', '/?browser=1&dev=flow');
  expect(App().type).toBe(Suspense);
  history.replaceState(null, '', '/?panel=mail&dev=composer');
  expect(App().props.children.props.name).toBe('vault');
  expect(new URLSearchParams(location.search).get('tab')).toBe('mail');
});
