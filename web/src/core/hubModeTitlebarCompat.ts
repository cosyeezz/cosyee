// 兼容旧版桌面客户端标题栏（client/src-tauri/src/titlebar.js）：
// 旧版没有「工作台 | 管家」切换控件，这里在 shadowRoot 的 .brand 之后幂等注入同样的分段控件。
// 样式与事件同新版：点击派发 window 的 cosyee:mode（detail { mode, x, y }），监听 cosyee:mode-state 同步高亮。
// 新版标题栏已原生带 #hubmode，此时什么都不做。
import { MODE_EVENT, MODE_STATE_EVENT, type AppMode, type ModeEventDetail } from './hubMode';

const STYLE_ID = '__cosyee_hubmode_compat_style';

/** 与 client/src-tauri/src/titlebar.js 里 .mode 一节逐字一致 */
export const HUBMODE_TITLEBAR_CSS = [
  '.mode{position:relative;display:flex;align-items:center;height:24px;margin-left:10px;padding:2px;border-radius:999px;',
  '  background:color-mix(in srgb,var(--_hover) 70%,transparent);border:1px solid var(--_line)}',
  '.mode[hidden]{display:none}',
  '.mode .pill{position:absolute;top:2px;bottom:2px;left:2px;width:calc(50% - 2px);border-radius:999px;background:var(--_g-fill);',
  '  border:1px solid var(--_g-edge);box-shadow:inset 0 1px 0 var(--_g-hi),0 1px 2px rgb(0 0 0/.12);',
  '  transition:transform .26s cubic-bezier(.2,.9,.25,1.1)}',
  '.mode[data-mode=hub] .pill{transform:translateX(100%)}',
  '.mode button{position:relative;z-index:1;height:100%;padding:0 10px;border-radius:999px;font-size:12px;color:var(--_fg3);',
  '  transition:color .16s}',
  '.mode button:hover{color:var(--_fg)}',
  '.mode button[aria-checked=true]{color:var(--_fg)}',
  '@media (prefers-reduced-motion:reduce){.mode .pill{transition:none}}',
].join('\n');

export function hubModeMarkup(mode: AppMode): string {
  const on = (m: AppMode) => (m === mode ? 'true' : 'false');
  return '<div class="mode" id="hubmode" role="radiogroup" aria-label="模式" data-mode="' + mode + '">'
    + '<span class="pill" aria-hidden="true"></span>'
    + '<button type="button" role="radio" data-m="work" aria-checked="' + on('work') + '">工作台</button>'
    + '<button type="button" role="radio" data-m="hub" aria-checked="' + on('hub') + '">管家</button>'
    + '</div>';
}

function paint(el: Element, mode: AppMode) {
  el.setAttribute('data-mode', mode);
  el.querySelectorAll('button[data-m]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.getAttribute('data-m') === mode));
  });
}

/** 若存在 <cosyee-titlebar> 且有 .brand 但没有 #hubmode，则在 .brand 之后注入切换控件。可重复调用。 */
export function ensureTitlebarModeSwitch(mode: AppMode, doc: Document = document): boolean {
  const sr = doc.querySelector('cosyee-titlebar')?.shadowRoot;
  if (!sr) return false;
  const existing = sr.getElementById('hubmode');
  if (existing) {
    if (existing.getAttribute('data-cosyee-injected') === '1') paint(existing, mode);
    return true;
  }
  const brand = sr.querySelector('.brand');
  if (!brand || !brand.parentNode) return false;

  if (!sr.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = HUBMODE_TITLEBAR_CSS;
    sr.appendChild(style);
  }
  const tpl = doc.createElement('template');
  tpl.innerHTML = hubModeMarkup(mode);
  const el = tpl.content.firstElementChild as HTMLElement;
  el.setAttribute('data-cosyee-injected', '1');
  el.addEventListener('click', (e) => {
    const b = (e.target as Element).closest('button[data-m]');
    if (!b) return;
    const next = b.getAttribute('data-m') as AppMode;
    if (next === el.getAttribute('data-mode')) return;
    const r = b.getBoundingClientRect();
    window.dispatchEvent(new CustomEvent<ModeEventDetail>(MODE_EVENT, {
      detail: { mode: next, x: r.left + r.width / 2, y: r.top + r.height / 2 },
    }));
  });
  brand.parentNode.insertBefore(el, brand.nextSibling);
  return true;
}

/** 持续监听标题栏挂载并执行兼容注入，同步高亮，返回清理函数 */
export function installHubModeTitlebarCompat(getMode: () => AppMode, doc: Document = document): () => void {
  const check = () => { if (doc.querySelector('cosyee-titlebar')) ensureTitlebarModeSwitch(getMode(), doc); };
  check();
  const mo = new MutationObserver(check);
  mo.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-cosyee-titlebar'], childList: true });
  if (doc.body) mo.observe(doc.body, { childList: true });
  const onState = (e: Event) => {
    const m = (e as CustomEvent<{ mode?: AppMode }>).detail?.mode;
    const el = doc.querySelector('cosyee-titlebar')?.shadowRoot?.getElementById('hubmode');
    if (m && el && el.getAttribute('data-cosyee-injected') === '1') paint(el, m);
  };
  window.addEventListener(MODE_STATE_EVENT, onState);
  window.addEventListener('cosyee:browser-ready', check);
  window.addEventListener('load', check);
  return () => {
    mo.disconnect();
    window.removeEventListener(MODE_STATE_EVENT, onState);
    window.removeEventListener('cosyee:browser-ready', check);
    window.removeEventListener('load', check);
  };
}
