// 服务器下拉行尾图标：几套开源图标库候选对比（只做稿）
// http://127.0.0.1:5273/?dev=server-menu-icons&theme=dark|light
import { useLayoutEffect } from 'react';
import { ICON_SETS } from './server-menu-icons-data';
import './server-menu-draft.css';

type SetId = keyof typeof ICON_SETS;

function Svg({ set, name, size }: { set: SetId; name: string; size: number }) {
  const ic = (ICON_SETS[set].icons as Record<string, { vb: string; fill: string; stroke: string; sw: string; inner: string }>)[name];
  if (!ic) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox={ic.vb}
      fill={ic.fill}
      stroke={ic.stroke}
      strokeWidth={ic.sw || undefined}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ display: 'block', flex: 'none' }}
      // 图标数据来自 npm 包（Tabler / Phosphor / Material Symbols / Lucide），生成时只保留了基本图形元素
      dangerouslySetInnerHTML={{ __html: ic.inner }}
    />
  );
}

interface Combo { remote: string; android: string; send: string; more: string }
const PLAN: { set: SetId; main: Combo; alts: Partial<Record<keyof Combo, string[]>> }[] = [
  { set: 'tabler', main: { remote: 'device-desktop', android: 'brand-android', send: 'send', more: 'dots' }, alts: { remote: ['device-desktop-share', 'screen-share', 'device-imac'], send: ['file-arrow-right', 'file-export'] } },
  { set: 'phosphor', main: { remote: 'monitor', android: 'android-logo', send: 'paper-plane-tilt', more: 'dots-three' }, alts: { remote: ['screencast', 'desktop', 'monitor-arrow-up'], send: ['paper-plane-right', 'file-arrow-up'] } },
  { set: 'material', main: { remote: 'desktop_windows', android: 'android', send: 'send', more: 'more_horiz' }, alts: { remote: ['screen_share', 'connected_tv', 'cast'], send: ['upload_file'] } },
];

const ROWS: { lead: string; name: string; feats: (keyof Combo)[] }[] = [
  { lead: '直连', name: 'mac-mini', feats: ['remote', 'android', 'send', 'more'] },
  { lead: '中继', name: 'office-pc', feats: ['remote', 'send', 'more'] },
  { lead: '直连', name: 'nas', feats: ['remote', 'more'] },
];

const LABEL: Record<keyof Combo, string> = { remote: '远程连接', android: '安卓', send: '发文件', more: '更多' };

export default function ServerMenuIcons() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  return (
    <div className="smd-dev">
      <h1 className="smd-dev__title">行尾图标 · 开源图标库候选</h1>
      <p className="smd-dev__sub">每套左边是放进下拉行里的 16px 实际效果，右边是 40px 放大和备选。</p>
      <div className="smi-sets">
        {PLAN.map((p) => (
          <section key={p.set} className="smi-set" data-set={p.set}>
            <div className="smd-dev__cap">{ICON_SETS[p.set].label}</div>
            <div className="smi-body">
              <div className="smd-pop smi-pop">
                {ROWS.map((r) => (
                  <div key={r.name} className="smd-row">
                    <span className="smd-row__main">
                      <span className="smd-lead">{r.lead}</span>
                      <span className="smd-row__name">{r.name}</span>
                    </span>
                    <span className="smd-row__acts">
                      {r.feats.map((f) => (
                        <span key={f} className="smd-ib" title={LABEL[f]}>
                          <Svg set={p.set} name={p.main[f]} size={16} />
                        </span>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
              <div className="smi-grid">
                {(Object.keys(p.main) as (keyof Combo)[]).map((k) => (
                  <div key={k} className="smi-col">
                    <span className="smi-k">{LABEL[k]}</span>
                    {[p.main[k], ...(p.alts[k] ?? [])].map((n, i) => (
                      <figure key={n} className={`smi-cell${i === 0 ? ' is-main' : ''}`}>
                        <span className="smi-big"><Svg set={p.set} name={n} size={40} /></span>
                        <figcaption>{n}</figcaption>
                      </figure>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
