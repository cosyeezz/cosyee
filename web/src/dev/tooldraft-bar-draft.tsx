// 上下文面板「待生效修改」提示条的两个方向静态稿（只做稿，不接正式组件）：
// http://127.0.0.1:5273/?dev=tooldraft-bar-draft&theme=dark|light&w=300
// 底图是真实面板（iframe 加载 ?dev=panel），提示条、折叠头徽标与芯片标记由本页注入。
// A「原位警示条」：仍在面板底部、压缩设置上方；改成 warn 色提示条，带图标、标题计数，和压缩设置拉开
// B「浮起卡片」：脱离底部设置区，悬浮在内容上方，带阴影与圆角
// 两版共用：工具折叠头显示「2 项未生效」黄色徽标；改过的工具芯片带黄点；按钮文案写后果
import { useLayoutEffect, useRef } from 'react';
import css from './tooldraft-bar-draft.css?inline';

type Variant = 'a' | 'b';

const sp = new URLSearchParams(location.search);
const THEME = sp.get('theme') === 'light' ? 'light' : 'dark';
const W = Number(sp.get('w')) || 300;
const H = Number(sp.get('h')) || 760;

const WARN_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 1.8 15 14H1L8 1.8Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.2v3.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.8" r=".9" fill="currentColor"/></svg>';

function barHtml(v: Variant): string {
  return `
<div class="tdb tdb--${v}" role="alert" aria-label="待生效的工具与子代理设置">
  <div class="tdb__head">
    <span class="tdb__icon">${WARN_ICON}</span>
    <span class="tdb__title"><b class="tdb__n">2</b> 项工具修改未生效</span>
  </div>
  <p class="tdb__hint">仅新会话：已开的会话不变。立即生效：马上拦截调用，下次压缩后释放占用。</p>
  <div class="tdb__acts">
    <button type="button" class="tdb__btn">仅新会话</button>
    <button type="button" class="tdb__btn is-primary">所有会话立即生效</button>
    <button type="button" class="tdb__btn is-quiet">放弃修改</button>
  </div>
</div>`;
}

function inject(doc: Document, v: Variant): boolean {
  const root = doc.querySelector<HTMLElement>('.cz-ctx');
  const foot = doc.querySelector<HTMLElement>('.cz-ctx__foot');
  const tools = doc.querySelector<HTMLElement>('[data-block="tools"]');
  if (!root || !foot || !tools) return false;

  const style = doc.createElement('style');
  style.textContent = css;
  doc.head.appendChild(style);

  // 展开工具节，标出两个改过的芯片
  const fold = tools.querySelector<HTMLButtonElement>(':scope > .cz-ctx__fold');
  if (fold?.getAttribute('aria-expanded') === 'false') fold.click();

  // 折叠头徽标（复用现有 fold-extra.is-warn 样式）
  const line = tools.querySelector('.cz-ctx__fold-label');
  if (line && !tools.querySelector('.tdb-pill')) {
    const pill = doc.createElement('span');
    pill.className = 'cz-ctx__fold-extra is-warn tdb-pill';
    pill.innerHTML = '<span class="cz-ctx__fold-pip" aria-hidden="true"></span><span class="cz-ctx__fold-text">2 项未生效</span>';
    line.insertAdjacentElement('afterend', pill);
  }

  const holder = doc.createElement('div');
  holder.innerHTML = barHtml(v);
  const bar = holder.firstElementChild as HTMLElement;
  if (v === 'a') {
    foot.insertAdjacentElement('beforebegin', bar);
  } else {
    root.style.position = 'relative';
    root.appendChild(bar);
    const body = doc.querySelector<HTMLElement>('.cz-ctx__body');
    const place = () => {
      bar.style.bottom = `${foot.offsetHeight + 8}px`;
      if (body) body.style.paddingBottom = `${bar.offsetHeight + 16}px`;
    };
    place();
  }

  // 芯片在展开后才渲染，稍等再标
  const mark = () => {
    const chips = tools.querySelectorAll<HTMLElement>('.cz-ctx__tchip');
    if (chips.length < 4) return false;
    chips[1].classList.add('tdb-changed');
    chips[3].classList.add('tdb-changed');
    tools.scrollIntoView({ block: 'start' });
    return true;
  };
  let n = 0;
  const t = setInterval(() => { if (mark() || ++n > 40) clearInterval(t); }, 50);
  return true;
}

function Frame({ v, label }: { v: Variant; label: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    const f = ref.current;
    if (!f) return;
    let tries = 0;
    const onLoad = () => {
      const tick = setInterval(() => {
        const doc = f.contentDocument;
        if ((doc && inject(doc, v)) || ++tries > 100) clearInterval(tick);
      }, 50);
    };
    f.addEventListener('load', onLoad);
    return () => f.removeEventListener('load', onLoad);
  }, [v]);
  return (
    <figure className="tdb-fig" data-block={`draft-${v}`}>
      <figcaption>{label}</figcaption>
      <iframe
        ref={ref}
        title={label}
        src={`/?dev=panel&theme=${THEME}&w=${W}`}
        style={{ width: W + 2, height: H, border: 0, display: 'block' }}
      />
    </figure>
  );
}

export default function TooldraftBarDraft() {
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = THEME;
  }, []);
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--text)', padding: 24, display: 'flex', gap: 32, flexWrap: 'wrap', alignItems: 'flex-start' }}>
      <style>{`.tdb-fig{margin:0}.tdb-fig figcaption{font-size:13px;color:var(--text-2);margin-bottom:8px}`}</style>
      <Frame v="a" label="A 原位警示条" />
      <Frame v="b" label="B 浮起卡片" />
    </div>
  );
}
