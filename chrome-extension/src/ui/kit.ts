// 扩展页面复用网页的设计令牌与组件，保证与 Cosyee 网页同一套外观。
import '../../../web/src/styles/tokens.css';
import '../../../web/src/ui/kit/kit.css';
import './base.css';

export { Badge, Button, Chip, IconButton, Select, StatusDot, TextField, Toast } from '../../../web/src/ui/kit';
export { Icon } from '../../../web/src/ui/icons/Icon';
import { installInputModality } from '../../../web/src/core/inputModality';

/** 跟随系统深浅色，并只在键盘导航时显示焦点光晕。 */
export function applyTheme() {
  installInputModality();
  const media = matchMedia('(prefers-color-scheme: dark)');
  const set = () => { document.documentElement.dataset.theme = media.matches ? 'dark' : 'light'; };
  set();
  media.addEventListener('change', set);
}
