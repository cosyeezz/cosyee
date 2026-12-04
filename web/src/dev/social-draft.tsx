// 上下文面板「视频」→「社交」小节改版方向稿，只做稿，不接正式组件：
// http://127.0.0.1:5273/?dev=social-draft&theme=dark|light&browser=on|off
// browser=off 模拟浏览器未运行（登录态来自 Cookie 文件 / 缓存）。两种质感：A 稳重收束（沿用卡片列）；B 现代质感（状态头 + 色块行 + 状态胶囊）。
import { useLayoutEffect, useState, type CSSProperties } from 'react';
import { Icon } from '../ui/icons/Icon';
import './social-draft.css';

type Login = 'ok' | 'no' | 'unknown' | 'none';
interface Site {
  id: string;
  name: string;
  category: 'video' | 'community';
  login: Login;
  direct?: boolean;
  today?: number;
  limit?: number;
  /** 冷却剩余分钟 */
  cool?: number;
  hue: number;
  mark: string;
}

const SITES: Site[] = [
  { id: 'bilibili', name: 'B站', category: 'video', login: 'ok', direct: true, today: 3, limit: 20, hue: 230, mark: 'B' },
  { id: 'douyin', name: '抖音', category: 'video', login: 'no', direct: true, today: 0, limit: 20, hue: 330, mark: '抖' },
  { id: 'xiaohongshu', name: '小红书', category: 'video', login: 'ok', direct: true, today: 6, limit: 20, cool: 42, hue: 20, mark: '红' },
  { id: 'youtube', name: 'YouTube', category: 'video', login: 'ok', today: 20, limit: 20, hue: 30, mark: 'Y' },
  { id: 'tiktok', name: 'TikTok', category: 'video', login: 'unknown', today: 0, limit: 20, hue: 190, mark: 'T' },
  { id: 'x', name: 'X（Twitter）', category: 'community', login: 'ok', hue: 260, mark: 'X' },
  { id: 'linuxdo', name: 'linux.do', category: 'community', login: 'no', cool: 18, hue: 75, mark: 'L' },
  { id: 'wechat-mp', name: '微信公众号', category: 'community', login: 'none', hue: 150, mark: '公' },
];

const GROUPS = [
  { key: 'video', label: '视频' },
  { key: 'community', label: '社区与资讯' },
] as const;

const LOGIN_TEXT: Record<Login, string> = { ok: '已登录', no: '未登录', unknown: '未检测', none: '免登录' };
const BTN_TEXT: Record<Login, string> = { ok: '重新登录', no: '登录', unknown: '打开', none: '打开' };

function useParams() {
  const q = new URLSearchParams(location.search);
  useLayoutEffect(() => {
    const t = q.get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  return { running: q.get('browser') !== 'off' };
}

function tipOf(s: Site, running: boolean): string {
  if (s.login === 'none') return '这个站点不用登录';
  if (s.login === 'unknown') return '还没检测过：浏览器没开过这个站点';
  return running ? '上次检测 14:32' : '上次检测 14:32 · 浏览器未运行';
}

/** 用量细条（视频站点）或冷却胶囊；社区站点留空占位，按钮列仍对齐 */
function Usage({ s, cls }: { s: Site; cls: string }) {
  if (s.cool) {
    return (
      <span className={`${cls}__cool`} title="遇到风控，暂停中">
        <Icon name="history" size={11} />
        冷却 {s.cool} 分
      </span>
    );
  }
  if (s.category !== 'video') return <span className={`${cls}__use is-empty`} aria-hidden="true" />;
  const full = s.today! >= s.limit!;
  return (
    <span className={`${cls}__use${full ? ' is-full' : ''}`} title={`今日 ${s.today}/${s.limit}`}>
      <span className={`${cls}__bar`} aria-hidden="true">
        <span className={`${cls}__bar-fill`} style={{ transform: `scaleX(${Math.min(1, s.today! / s.limit!)})` }} />
      </span>
      <span className={`${cls}__count`}>{s.today}<span className={`${cls}__of`}>/{s.limit}</span></span>
    </span>
  );
}

function FoldHead({ extra }: { extra: string }) {
  return (
    <div className="sx-fold">
      <span className="sx-fold__ico"><Icon name="users" size={14} /></span>
      <span className="sx-fold__title">社交</span>
      <span className="sx-fold__extra">{extra}</span>
      <Icon name="chevron-down" size={12} />
    </div>
  );
}

/** 下面两组沿用现有内容，稿里只画静态样子 */
function Lower({ cls }: { cls: string }) {
  return (
    <>
      <div className={`${cls}__grp`}>
        <p className={`${cls}__label`}>视频下载</p>
        <div className={`${cls}__card`}>
          <div className={`${cls}__kv`}><span>代理</span><span className="sx-seg"><b>跟随系统</b><span>自定义</span></span></div>
          <div className={`${cls}__kv`}><span>时长上限</span><span className="sx-field">30<em>分钟</em></span></div>
          <div className={`${cls}__kv`}><span>每日上限</span><span className="sx-field">20<em>个 / 平台</em></span></div>
        </div>
      </div>
      <div className={`${cls}__grp`}>
        <p className={`${cls}__label`}>组件与缓存</p>
        <div className={`${cls}__card`}>
          <div className={`${cls}__kv`}><span>组件</span><span className="sx-comps"><i className="is-ok"><Icon name="check" size={11} />FFmpeg</i><i className="is-ok"><Icon name="check" size={11} />yt-dlp</i></span></div>
          <div className={`${cls}__kv`}><span>缓存</span><span className="sx-val">412 MB</span><button type="button" className="sx-btn">清空</button></div>
        </div>
      </div>
    </>
  );
}

/* ───────── A：稳重收束 ───────── */
function DraftA({ running }: { running: boolean }) {
  return (
    <section className="sx-panel sx-a">
      <FoldHead extra="2 个站点冷却中" />
      {GROUPS.map((g) => (
        <div key={g.key} className="sx-a__grp">
          <p className="sx-a__label">
            <span>{g.label}</span>
            {g.key === 'video' && <span className="sx-a__meta">今日用量</span>}
          </p>
          <ul className="sx-a__card sx-a__list">
            {SITES.filter((s) => s.category === g.key).map((s) => (
              <li key={s.id} className="sx-a__row">
                <span className="sx-a__name">
                  <span className="sx-a__name-text">{s.name}</span>
                  {s.direct && <span className="sx-a__route">直连</span>}
                  <span className={`sx-a__tag is-${s.login}`} title={tipOf(s, running)}>
                    <i aria-hidden="true" />
                    {LOGIN_TEXT[s.login]}
                  </span>
                </span>
                <Usage s={s} cls="sx-a" />
                <button type="button" className={`sx-btn${s.login === 'no' ? ' is-need' : s.login === 'ok' ? ' is-ghost' : ''}`}>
                  {BTN_TEXT[s.login]}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <p className="sx-a__foot">
        <Icon name="info" size={12} />
        <span>抖音 / 小红书 / B站 始终直连，不走代理。任一站点遇到风控都会自动暂停 60 分钟。</span>
      </p>
      <Lower cls="sx-a" />
    </section>
  );
}

/* ───────── B：现代质感 ───────── */
function DraftB({ running }: { running: boolean }) {
  const needLogin = SITES.filter((s) => s.login !== 'none');
  const ok = needLogin.filter((s) => s.login === 'ok').length;
  const no = needLogin.filter((s) => s.login === 'no').length;
  const unk = needLogin.length - ok - no;
  const cooling = SITES.filter((s) => s.cool).length;
  return (
    <section className="sx-panel sx-b">
      <FoldHead extra={`${ok}/${needLogin.length} 已登录`} />
      <div className="sx-b__head">
        <div className="sx-b__hero">
          <span className="sx-b__num">{ok}</span>
          <span className="sx-b__of">/ {needLogin.length} 个站点已登录</span>
        </div>
        <span className="sx-b__meter" aria-hidden="true">
          <i style={{ flexGrow: ok }} />
          <i className="is-no" style={{ flexGrow: no }} />
          <i className="is-unk" style={{ flexGrow: unk }} />
        </span>
        <p className="sx-b__sub">
          <span className={`sx-b__src${running ? ' is-live' : ''}`}><i aria-hidden="true" />{running ? '浏览器运行中' : '浏览器未运行'}</span>
          <span>14:32 检测</span>
          {cooling > 0 && <span className="sx-b__cooln">{cooling} 个冷却中</span>}
        </p>
      </div>
      {GROUPS.map((g) => (
        <div key={g.key} className="sx-b__grp">
          <p className="sx-b__label">{g.label}</p>
          <ul className="sx-b__list">
            {SITES.filter((s) => s.category === g.key).map((s) => (
              <li key={s.id} className={`sx-b__row cz-spot${s.cool ? ' is-cooling' : ''}`}>
                <span className="sx-b__tile" style={{ '--h': s.hue } as CSSProperties}>{s.mark}</span>
                <span className="sx-b__main">
                  <span className="sx-b__line">
                    <span className="sx-b__name">{s.name}</span>
                    {s.direct && <span className="sx-b__route" title="不走代理">直连</span>}
                  </span>
                  <Usage s={s} cls="sx-b" />
                </span>
                <span className={`sx-b__chip is-${s.login}`} title={tipOf(s, running)}>
                  {s.login !== 'none' && <i aria-hidden="true" />}
                  {LOGIN_TEXT[s.login]}
                </span>
                <button type="button" className={`sx-btn${s.login === 'no' ? ' is-need' : ' is-ghost'}`}>
                  {BTN_TEXT[s.login]}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <p className="sx-b__foot">抖音 / 小红书 / B站 直连不走代理 · 任一站点遇到风控暂停 60 分钟</p>
      <Lower cls="sx-b" />
    </section>
  );
}

export default function SocialDraft() {
  const { running } = useParams();
  const [w, setW] = useState(340);
  return (
    <div className="sx-page">
      <div className="sx-tools">
        宽度
        {[340, 290, 260].map((n) => (
          <button key={n} type="button" className={w === n ? 'is-on' : ''} onClick={() => setW(n)}>{n}</button>
        ))}
        <a href={`?dev=social-draft&theme=${document.documentElement.dataset.theme ?? 'dark'}&browser=${running ? 'off' : 'on'}`}>
          切换：浏览器{running ? '未运行' : '运行中'}
        </a>
      </div>
      <div className="sx-drafts" data-block="drafts">
        <div className="sx-col" data-block="a" style={{ width: w }}>
          <p className="sx-col__title">A · 稳重收束</p>
          <DraftA running={running} />
        </div>
        <div className="sx-col" data-block="b" style={{ width: w }}>
          <p className="sx-col__title">B · 现代质感</p>
          <DraftB running={running} />
        </div>
      </div>
    </div>
  );
}
