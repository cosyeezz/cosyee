import type { DesignData, DesignSpec } from '@cosyee/shared';
import { designCss, type ThemeMode } from '../tokens';

const DESIGN_STYLE_ID = 'cz-board-design-vars';
const OVERLAY_STYLE_ID = 'cz-board-overlay-css';
const CLONED_ATTR = 'data-cz-board-cloned';

const OVERLAY_CSS = `
html, body {
  height: auto !important;
  min-height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
}
.cz-board-root {
  min-height: 120px;
  padding: var(--sp-3);
}
.cz-board-leaf {
  display: inline-flex;
  max-width: 100%;
}
.cz-board-leaf--field {
  flex: 1 1 160px;
  min-width: 140px;
}
.cz-board-leaf--field > * {
  width: 100%;
}
/* 让 Puck Slot 容器透明继承父级布局容器的 flex / grid 排列 */
.ui-stack > .cz-board-slot {
  display: flex;
  flex-direction: column;
  gap: inherit;
  align-items: inherit;
  width: 100%;
  min-width: 0;
}
.ui-row > .cz-board-slot {
  display: flex;
  flex-wrap: inherit;
  flex-direction: inherit;
  align-items: inherit;
  justify-content: inherit;
  gap: inherit;
  flex: 1 1 auto;
  min-width: 0;
}
.ui-row > .cz-board-slot > * {
  flex-shrink: 0;
}
.ui-row > .cz-board-slot > .cz-board-leaf--field,
.ui-row > .cz-board-slot > div:has(> .cz-board-leaf--field) {
  flex: 1 1 160px;
  min-width: 140px;
}
@media (max-width: 599px) {
  .ui-row--collapse > .cz-board-slot > .cz-board-leaf--field,
  .ui-row--collapse > .cz-board-slot > div:has(> .cz-board-leaf--field) {
    flex: none;
    width: 100%;
  }
}
.ui-row[data-board-overflow="more"] > .cz-board-slot {
  flex: 0 1 auto;
}
@media (max-width: 599px) {
  .ui-row[data-board-overflow="more"] > .cz-board-slot > :nth-child(n + 3) {
    display: none;
  }
}
.ui-grid > .cz-board-slot {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(var(--ui-grid-min, 220px), 1fr));
  gap: inherit;
  width: 100%;
  min-width: 0;
}
.ui-grid--fixed > .cz-board-slot {
  grid-template-columns: repeat(var(--ui-grid-cols, 2), minmax(var(--ui-grid-min, 220px), 1fr));
}
.ui-surface > .cz-board-slot,
.ui-card > .cz-board-slot,
.ui-scroll > .cz-board-slot,
.ui-split__side > .cz-board-slot,
.ui-split__main > .cz-board-slot {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  width: 100%;
  min-width: 0;
}
[data-puck-id] {
  position: relative;
  outline: 1px solid transparent;
  outline-offset: 2px;
  border-radius: var(--r-xs);
  transition: outline-color var(--dur-fast) var(--ease);
}
[data-puck-id].cz-board-is-hov {
  outline: 1px dashed color-mix(in srgb, var(--accent) 55%, transparent);
}
[data-puck-id].cz-board-is-sel {
  outline: 2px solid var(--accent);
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--accent) 14%, transparent);
}
[data-puck-id].cz-board-is-sel::before {
  content: attr(data-board-type);
  position: absolute;
  left: -2px;
  top: -20px;
  padding: 1px var(--sp-1);
  border-radius: var(--r-xs) var(--r-xs) 0 0;
  background: var(--accent);
  color: var(--on-accent);
  font-size: var(--fs-2xs);
  font-family: var(--font-mono);
  line-height: 1.5;
  pointer-events: none;
  z-index: 20;
}
[data-puck-id].cz-board-is-bad {
  outline: 2px solid var(--danger);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}
`;

function syncHeadStyles(targetDoc: Document): void {
  const head = targetDoc.head;
  if (!head) return;

  // Remove previously cloned nodes
  head.querySelectorAll(`[${CLONED_ATTR}]`).forEach((n) => n.remove());

  const anchor = head.querySelector(`#${DESIGN_STYLE_ID}`);
  const hostNodes = document.head.querySelectorAll('style, link[rel="stylesheet"]');
  hostNodes.forEach((node) => {
    // Skip runtime tryon style since we inject the exact active editor design below
    if (node.id === 'cz-design-tryon') return;
    const clone = node.cloneNode(true) as HTMLElement;
    clone.setAttribute(CLONED_ATTR, '1');
    if (anchor) head.insertBefore(clone, anchor);
    else head.appendChild(clone);
  });
}

export function attachIframeHeadSync(targetDoc: Document): () => void {
  syncHeadStyles(targetDoc);

  let overlay = targetDoc.getElementById(OVERLAY_STYLE_ID) as HTMLStyleElement | null;
  if (!overlay) {
    overlay = targetDoc.createElement('style');
    overlay.id = OVERLAY_STYLE_ID;
    overlay.textContent = OVERLAY_CSS;
    targetDoc.head.appendChild(overlay);
  }

  const obs = new MutationObserver(() => {
    syncHeadStyles(targetDoc);
  });
  obs.observe(document.head, { childList: true, subtree: true, characterData: true });
  return () => obs.disconnect();
}

export function applyIframeDesign(
  targetDoc: Document,
  spec: DesignSpec,
  design: DesignData | null,
  mode: ThemeMode,
): void {
  targetDoc.documentElement.dataset.theme = mode;
  let styleEl = targetDoc.getElementById(DESIGN_STYLE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = targetDoc.createElement('style');
    styleEl.id = DESIGN_STYLE_ID;
    targetDoc.head.appendChild(styleEl);
  } else if (styleEl.parentNode === targetDoc.head) {
    // Keep design vars after cloned stylesheets
    targetDoc.head.appendChild(styleEl);
  }
  styleEl.textContent = design ? designCss(spec, design) : '';
}

export function syncDocumentMarkers(
  doc: Document,
  selId: string | null,
  hovId: string | null,
  badIds: ReadonlySet<string>,
): void {
  doc
    .querySelectorAll('.cz-board-is-sel, .cz-board-is-hov, .cz-board-is-bad')
    .forEach((el) => el.classList.remove('cz-board-is-sel', 'cz-board-is-hov', 'cz-board-is-bad'));
  if (selId) {
    doc.querySelector(`[data-puck-id="${CSS.escape(selId)}"]`)?.classList.add('cz-board-is-sel');
  }
  if (hovId && hovId !== selId) {
    doc.querySelector(`[data-puck-id="${CSS.escape(hovId)}"]`)?.classList.add('cz-board-is-hov');
  }
  badIds.forEach((id) => {
    doc.querySelector(`[data-puck-id="${CSS.escape(id)}"]`)?.classList.add('cz-board-is-bad');
  });
}
