import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './ui/kit/kit.css';
import './styles/motion.css';
import { App } from './App.tsx';
import { installSpotlight } from './ui/motion/spotlight';
import { getThemePackId, installTheme } from './core/theme';
import { installInputModality } from './core/inputModality';
import { Button, ErrorBoundary } from './ui/kit';

installTheme();
installInputModality();
installSpotlight();

/** 根部兜底：渲染抛错时显示提示和刷新按钮，不白屏 */
function RootCrash() {
  return (
    <div className="ui-crash" role="alert">
      <p className="ui-crash__title">界面出错了</p>
      <Button variant="primary" onClick={() => window.location.reload()}>
        刷新
      </Button>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary fallback={() => <RootCrash />}>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// 选过非默认主题包时，用本次打包的设计数据刷新缓存的 CSS
if (getThemePackId()) {
  void import('./ui/designSystem/themePacks').then((m) => m.refreshThemePack()).catch(() => {});
}
