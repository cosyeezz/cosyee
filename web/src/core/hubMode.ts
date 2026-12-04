// 工作台 / 管家 模式：存在 localStorage，刷新、重开都保持；
// 桌面客户端切换服务器时，标题栏外壳脚本（client/src-tauri/src/titlebar.js）会把这个键原样带到新服务器。
export const MODE_KEY = 'cz-mode';

export type AppMode = 'work' | 'hub';

/** 标题栏 / 顶栏切换控件 → MainApp：detail { mode, x, y }，x/y 是被点分段中心的视口坐标（圆形揭幕的圆心） */
export const MODE_EVENT = 'cosyee:mode';
/** MainApp → 标题栏：detail { mode }，同步高亮 */
export const MODE_STATE_EVENT = 'cosyee:mode-state';

export interface ModeEventDetail {
  mode: AppMode;
  x?: number;
  y?: number;
}

export function readMode(): AppMode {
  try {
    return localStorage.getItem(MODE_KEY) === 'hub' ? 'hub' : 'work';
  } catch {
    return 'work';
  }
}

export function saveMode(m: AppMode) {
  try {
    if (m === 'hub') localStorage.setItem(MODE_KEY, 'hub');
    else localStorage.removeItem(MODE_KEY);
  } catch { /* 存不下就只在本次生效 */ }
}

/** 由分段控件里被点的元素算出圆形揭幕的圆心；取不到就用屏幕上沿中点 */
export function centerOf(el: Element | null | undefined): { x: number; y: number } {
  const r = el?.getBoundingClientRect();
  return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: innerWidth / 2, y: 0 };
}

/** 派发切换请求（浏览器顶栏的控件用；桌面标题栏在 titlebar.js 里自己派发同名事件） */
export function requestMode(mode: AppMode, from?: Element | null) {
  const { x, y } = centerOf(from);
  window.dispatchEvent(new CustomEvent<ModeEventDetail>(MODE_EVENT, { detail: { mode, x, y } }));
}
