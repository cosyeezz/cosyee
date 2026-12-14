// 工具箱「Chrome 扩展」面板真实组件验收页（?dev=chromeext-panel）
// ?scene=fresh|stale|ok|remote|missing|novault 切换状态，?theme=dark|light 切换主题。
// 假 client 只改内存；安装 / 打开延迟 500ms 返回，便于看加载态。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { TabsExtStatus } from '@cosyee/shared';
import ChromeExtPanel, { type ChromeExtClient } from '../ui/chromeext/ChromeExtPanel';
import { makeTabsMock } from './tabsMock';

type Scene = 'fresh' | 'stale' | 'ok' | 'remote' | 'missing' | 'novault';
const SCENES: Scene[] = ['fresh', 'stale', 'ok', 'remote', 'missing', 'novault'];
const DIR = 'C:\\Users\\dane\\.cosyee\\chrome-extension';
const BUNDLED = { hash: 'a1b2c3d4e5f6', version: '0.1.0' };

function seed(scene: Scene): TabsExtStatus {
  const installed = { hash: scene === 'stale' ? '000000000000' : BUNDLED.hash, installedAt: Date.now() - 3600_000 };
  return {
    bundled: scene === 'missing' ? null : BUNDLED,
    installed: scene === 'fresh' || scene === 'missing' || scene === 'remote' ? null : installed,
    dir: scene === 'remote' ? '/home/dane/.cosyee/chrome-extension' : DIR,
    upToDate: scene === 'ok' || scene === 'novault',
    local: scene !== 'remote',
  };
}

function makeClient(scene: Scene): ChromeExtClient {
  let st = seed(scene);
  const later = <T,>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));
  const tabs = makeTabsMock(scene === 'fresh' ? 'empty' : 'list');
  return {
    status: () => later(structuredClone(st)),
    install: () => {
      st = { ...st, installed: { hash: BUNDLED.hash, installedAt: Date.now() }, upToDate: true };
      return later(structuredClone(st), 500);
    },
    open: () => {
      if (!st.installed) st = { ...st, installed: { hash: BUNDLED.hash, installedAt: Date.now() }, upToDate: true };
      return later(structuredClone(st), 500);
    },
    tabs: scene === 'novault'
      ? { ...tabs, profiles: () => Promise.reject(new Error('VAULT_DISABLED')), pairCode: () => Promise.reject(new Error('VAULT_DISABLED')) }
      : tabs,
  };
}

export default function ChromeExtPanelDevPage() {
  const params = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>(() => (SCENES.includes(params.get('scene') as Scene) ? (params.get('scene') as Scene) : 'fresh'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);

  return (
    <div style={{ padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {SCENES.map((s) => (
        <button key={s} type="button" aria-pressed={scene === s} onClick={() => setScene(s)}>{s}</button>
      ))}
      <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      <ChromeExtPanel key={scene} open onClose={() => undefined} client={client} />
    </div>
  );
}
