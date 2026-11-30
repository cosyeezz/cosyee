// 程序化滚动的行为：减少动效时瞬时跳转，否则平滑滚动。
// 与样式动效一致，只认应用内显式 data-motion="reduce"，不读系统设置。
export function scrollBehavior(): ScrollBehavior {
  if (typeof document === 'undefined') return 'auto';
  return document.documentElement.dataset.motion === 'reduce' ? 'auto' : 'smooth';
}
