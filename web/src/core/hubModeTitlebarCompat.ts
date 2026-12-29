// 已安装的桌面外壳可能自带旧切换器；仅移除该节点，不再注入或订阅模式事件。
export function installHubModeTitlebarCompat(doc: Document = document): () => void {
  let root: ShadowRoot | null = null;
  const remove = () => root?.getElementById('hubmode')?.remove();
  const inner = new MutationObserver(remove);
  const check = () => {
    const next = doc.querySelector('cosyee-titlebar')?.shadowRoot ?? null;
    if (next === root) return;
    inner.disconnect();
    root = next;
    remove();
    if (root) inner.observe(root, { childList: true, subtree: true });
  };
  const outer = new MutationObserver(check);
  outer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-cosyee-titlebar'], childList: true });
  if (doc.body) outer.observe(doc.body, { childList: true });
  window.addEventListener('cosyee:browser-ready', check);
  window.addEventListener('load', check);
  check();
  return () => {
    outer.disconnect();
    inner.disconnect();
    window.removeEventListener('cosyee:browser-ready', check);
    window.removeEventListener('load', check);
  };
}
