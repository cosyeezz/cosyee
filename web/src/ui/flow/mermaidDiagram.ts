let sequence = 0;
let pending = Promise.resolve();

// strict 仍允许部分图形加载图片。先拒绝配置、资源和 HTML，避免在测量阶段发出请求。
function checkSource(text: string) {
  const source = text.replace(/<br\s*\/?>/gi, '');
  if (text.length > 50_000 || /^\s*---\s*$/m.test(source) || /%%\s*\{/.test(source)
    || /<\/?[a-z][\w:-]*(?:\s|\/?>)|!\[|(?:^|[\s;])click\s/i.test(source)
    || /@(?:import|font-face)|(?:url|image-set)\s*\(|\\|\/\*|#(?:x[\da-f]+|\d+);/i.test(source)
    || /@\s*\{|(?:https?|data|javascript|file|blob):|\/\/|(?:img|image|href|src)["']?\s*:/i.test(source)) {
    throw new Error('不支持的 Mermaid 图表内容');
  }
}

// 箭头和滤镜使用本图的 url(#id)，不能一并禁止。
const externalCss = /@import|(?:url|image-set)\s*\((?!\s*['"]?#)/i;

function svgUrl(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement;
  if (!(root instanceof SVGSVGElement) || doc.querySelector('parsererror, script, foreignObject, image, feImage, iframe, a, animate, set')) {
    throw new Error('无效的 Mermaid SVG');
  }
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (el.localName === 'style' && externalCss.test(el.textContent ?? '')) {
      throw new Error('不安全的 Mermaid 样式');
    }
    for (const attr of el.attributes) {
      if (/^on/i.test(attr.name) || externalCss.test(attr.value) || (attr.localName === 'href' && !attr.value.startsWith('#'))) {
        throw new Error('不安全的 Mermaid SVG');
      }
    }
  }

  // Mermaid 默认使用 width="100%" 和 max-width，独立图片需要明确的像素尺寸。
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (box?.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) {
    throw new Error('无效的 Mermaid 图表尺寸');
  }
  root.setAttribute('width', String(box[2]));
  root.setAttribute('height', String(box[3]));
  root.removeAttribute('style');
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(root));
}

async function render(text: string, dark: boolean): Promise<string> {
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    theme: dark ? 'dark' : 'default',
    themeVariables: { background: 'transparent' },
  });
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none';
  document.body.append(host);
  try {
    const { svg } = await mermaid.render('cz-mermaid-' + ++sequence, text, host);
    return svgUrl(svg);
  } finally {
    host.remove();
  }
}

export async function renderDiagram(text: string, dark: boolean): Promise<string> {
  checkSource(text);
  // initialize 修改全局主题，须与 render 一起排队，失败后仍可继续。
  const result = pending.then(() => render(text, dark));
  pending = result.then(() => {}, () => {});
  return result;
}
