// 阶段 D 由主会话接线。阶段 C 各 subagent 不要修改本文件。
// 调试自己的组件：新建 web/src/dev/<名字>.tsx（默认导出一个组件），打开 http://127.0.0.1:5173/?dev=<名字>
import { lazy, Suspense } from 'react';
import { MainApp } from './app/MainApp';
import { isPopoutPage } from './ui/browser/popout';
import { mailWindowRedirect, panelWindowPage } from './ui/popout/popout';
import { lazyRetry } from './core/lazyRetry';

const BrowserWindowApp = lazyRetry(() => import('./ui/browser/BrowserWindowApp').then((m) => ({ default: m.BrowserWindowApp })), 'browser-window-app');
const PanelWindowApp = lazyRetry(() => import('./ui/popout/PanelWindowApp').then((m) => ({ default: m.PanelWindowApp })), 'panel-window-app');
const devPages = import.meta.glob<{ default: React.ComponentType }>(['./dev/*.tsx', '!./dev/manage.tsx']);

function loadDevPage(dev: string): (() => Promise<{ default: React.ComponentType }>) | undefined {
  if (import.meta.env.DEV && dev === 'manage') {
    return () => import('./dev/manage.tsx');
  }
  return devPages[`./dev/${dev}.tsx`];
}

export function App() {
  // 内置浏览器的独立窗口（桌面端「在独立窗口中打开」）
  if (isPopoutPage()) {
    return (
      <Suspense fallback={null}>
        <BrowserWindowApp />
      </Suspense>
    );
  }
  // 通用面板独立窗口（桌面端 /?panel=<name>，按 ui/popout/registry.ts 路由）
  const redirect = mailWindowRedirect(location.search);
  if (redirect) history.replaceState(history.state, '', redirect);
  const panelName = panelWindowPage();
  if (panelName) {
    return (
      <Suspense fallback={null}>
        <PanelWindowApp name={panelName} />
      </Suspense>
    );
  }
  const dev = new URLSearchParams(location.search).get('dev');
  if (dev) {
    const loader = loadDevPage(dev);
    if (!loader) {
      const avail = [...Object.keys(devPages), ...(import.meta.env.DEV ? ['./dev/manage.tsx'] : [])];
      return <div style={{ padding: 24 }}>没有 dev 页：{dev}（可用：{avail.join(', ')}）</div>;
    }
    const Page = lazy(loader);
    return (
      <Suspense fallback={null}>
        <Page />
      </Suspense>
    );
  }
  return <MainApp />;
}
