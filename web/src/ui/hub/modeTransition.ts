// 模式切换动画（View Transitions）：
//   进管家：旧画面迎面穿过、新画面从景深浮出，叠层上播「穿越 + 点亮」入场（entryFx.ts）；
//   回工作台：新画面从切换按钮中心圆形揭幕，旧画面后退虚化。
// 减少动效（data-motion="reduce"）或浏览器不支持时直接切。样式见 modeTransition.css。
import { flushSync } from 'react-dom';
import { reducedMotion } from '../motion/reduced';
import type { AppMode } from '../../core/hubMode';
import { playHubEntry } from './entryFx';
import './modeTransition.css';

type VtDoc = Document & { startViewTransition?: (cb: () => void) => { finished: Promise<unknown> } };

let stopEntry: (() => void) | null = null;

/** apply 里只放 setState；这里负责 flushSync，让新画面在回调返回前就绪 */
export function runModeTransition(next: AppMode, apply: () => void, at?: { x?: number; y?: number }) {
  stopEntry?.();
  stopEntry = null;
  const doc = document as VtDoc;
  if (!doc.startViewTransition || reducedMotion()) {
    apply();
    return;
  }
  const root = document.documentElement;
  const x = at?.x ?? innerWidth / 2;
  const y = at?.y ?? 0;
  const far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  root.style.setProperty('--cz-vt-x', `${x}px`);
  root.style.setProperty('--cz-vt-y', `${y}px`);
  root.style.setProperty('--cz-vt-r', `${far}px`);
  root.dataset.czVt = next;
  const done = () => { delete root.dataset.czVt; };
  try {
    doc.startViewTransition(() => {
      flushSync(apply);
      if (next !== 'hub') return;
      const stage = document.querySelector<HTMLElement>('.cz-hub');
      if (stage) stopEntry = playHubEntry(stage);
    }).finished.then(done, done);
  } catch {
    done();
    apply();
  }
}
