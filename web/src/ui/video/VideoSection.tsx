// 上下文面板「社交」小节（fold key 仍是 'video'）：登录状态头、各站点（视频 / 社区与资讯：登录 / 冷却 / 今日用量）、
// 视频下载设置、组件与缓存。只看默认身份（视频解析用的就是它）。
// 展开时拉 /api/video/status，展开期间每 5 秒刷新（冷却倒计时、今日用量、登录态会变）。
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import type { SocialPlatform, SocialSiteStatus, VideoSettings, VideoStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { Fold, useFoldOpen } from '../context/Fold';
import { Icon } from '../icons/Icon';
import './VideoSection.css';

/** 始终直连（不走代理）的平台 */
const DOMESTIC = new Set<SocialPlatform>(['douyin', 'xiaohongshu', 'bilibili']);
/** 站点色块：低彩度同明度，只换色相 */
const TILE: Record<SocialPlatform, { mark: string; hue: number }> = {
  bilibili: { mark: 'B', hue: 230 },
  douyin: { mark: '抖', hue: 330 },
  xiaohongshu: { mark: '红', hue: 20 },
  youtube: { mark: 'Y', hue: 30 },
  tiktok: { mark: 'T', hue: 190 },
  x: { mark: 'X', hue: 260 },
  linuxdo: { mark: 'L', hue: 75 },
  'wechat-mp': { mark: '公', hue: 150 },
};
const GROUPS = [
  { key: 'video', label: '视频' },
  { key: 'community', label: '社区与资讯' },
] as const;

/** 登录用的内置浏览器 profile：视频解析用的是默认 profile 的登录状态 */
const LOGIN_PROFILE = 'default';

type LoginKind = 'ok' | 'no' | 'unknown' | 'none';
const LOGIN_TEXT: Record<LoginKind, string> = { ok: '已登录', no: '未登录', unknown: '未检测', none: '免登录' };
const BTN_TEXT: Record<LoginKind, string> = { ok: '重新登录', no: '登录', unknown: '打开', none: '打开' };

function loginKind(s: SocialSiteStatus): LoginKind {
  if (s.login === 'none') return 'none';
  return s.loggedIn === true ? 'ok' : s.loggedIn === false ? 'no' : 'unknown';
}

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function formatLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m} 分 ${String(s % 60).padStart(2, '0')} 秒` : `${s} 秒`;
}

function hhmm(t: number): string {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 登录标签的悬停说明：上次检测时间；不是浏览器在线读到的结果时注明浏览器未运行 */
function loginTip(s: SocialSiteStatus, kind: LoginKind): string {
  if (kind === 'none') return '这个站点不用登录';
  if (!s.checkedAt) return '还没检测过登录状态';
  const at = `上次检测 ${hhmm(s.checkedAt)}`;
  if (s.source === 'cache') return `${at} · 浏览器未运行，显示上次结果`;
  if (s.source === 'file') return `${at} · 浏览器未运行`;
  return at;
}

export function VideoSection() {
  const [open, toggleOpen] = useFoldOpen('video');
  const [status, setStatus] = useState<VideoStatus | null>(null);
  const [error, setError] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const pull = useCallback(() => {
    api.videoStatus()
      .then((s) => { setStatus(s); setError(false); setNow(Date.now()); })
      .catch(() => setError(true));
  }, []);

  // 挂载时读一次状态，收起时也有摘要；展开后再轮询
  useEffect(() => { pull(); }, [pull]);
  useEffect(() => {
    if (!open) return;
    pull();
    const id = window.setInterval(pull, 5000);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { window.clearInterval(id); window.clearInterval(tick); };
  }, [open, pull]);

  const save = useCallback((patch: Partial<VideoSettings>) => {
    api.setVideoSettings(patch)
      .then((settings) => setStatus((s) => (s ? { ...s, settings } : s)))
      .catch(() => pull());
  }, [pull]);

  const sites = status?.sites ?? [];
  const cooling = sites.filter((p) => p.cooldownUntil && p.cooldownUntil > now).length;
  const needLogin = sites.filter((s) => s.login === 'cookie');
  const loggedIn = needLogin.filter((s) => s.loggedIn === true).length;
  const extra = !status ? undefined : cooling ? `${cooling} 个站点冷却中` : needLogin.length ? `${loggedIn}/${needLogin.length} 已登录` : undefined;

  return (
    <Fold title="社交" icon="users" tone={cooling ? 'warn' : 'on'} extra={extra} open={open} onToggle={toggleOpen}>
      {!status ? (
        <p className="cz-vset__empty">{error ? '读取社交站点状态失败' : '读取中…'}</p>
      ) : (
        <div className="cz-vset">
          <LoginHead sites={needLogin} cooling={cooling} />

          {GROUPS.map((g) => (
            <div key={g.key} className="cz-vset__group">
              <div className="cz-vset__sub"><span>{g.label}</span></div>
              <ul className="cz-vset__sites">
                {sites.filter((s) => s.category === g.key).map((s) => (
                  <SiteRow key={s.platform} s={s} now={now} />
                ))}
              </ul>
            </div>
          ))}
          <p className="cz-vset__sites-foot">抖音 / 小红书 / B站 直连不走代理 · 任一站点遇到风控暂停 60 分钟</p>

          <div className="cz-vset__group">
            <div className="cz-vset__sub"><span>视频下载</span></div>
            <div className="cz-vset__card">
              <ProxyRow value={status.settings.proxy} onSave={(proxy) => save({ proxy })} />
              <NumberRow
                label="时长上限"
                unit="分钟"
                value={status.settings.maxMinutes}
                min={1}
                max={180}
                hint="超过这个时长的视频不下载"
                onSave={(maxMinutes) => save({ maxMinutes })}
              />
              <NumberRow
                label="每日上限"
                unit="个 / 平台"
                value={status.settings.dailyLimit}
                min={1}
                max={100}
                hint="每个视频平台每天最多解析的链接数"
                onSave={(dailyLimit) => save({ dailyLimit })}
              />
            </div>
          </div>

          <div className="cz-vset__group">
            <div className="cz-vset__sub"><span>组件与缓存</span></div>
            <div className="cz-vset__card">
              <div className="cz-vset__row">
                <span className="cz-vset__label">组件</span>
                <span className="cz-vset__comps">
                  <Ready ok={status.components.ffmpeg} name="FFmpeg" />
                  <Ready ok={status.components.ytdlp} name="yt-dlp" />
                </span>
              </div>
              <CacheRow bytes={status.cacheBytes} onCleared={pull} />
            </div>
          </div>
        </div>
      )}
    </Fold>
  );
}

/** 登录状态头：大数字 + 三段细条（已登录 / 未登录 / 未检测）+ 来源、检测时间、冷却数 */
function LoginHead({ sites, cooling }: { sites: SocialSiteStatus[]; cooling: number }) {
  if (!sites.length) return null;
  const ok = sites.filter((s) => s.loggedIn === true).length;
  const no = sites.filter((s) => s.loggedIn === false).length;
  const unk = sites.length - ok - no;
  const source = sites[0].source ?? 'none';
  const checkedAt = sites[0].checkedAt ?? null;
  const live = source === 'cdp';
  return (
    <div className="cz-vset__head">
      <div className="cz-vset__hero">
        <span className="cz-vset__num">{ok}</span>
        <span className="cz-vset__of">/ {sites.length} 个站点已登录</span>
      </div>
      <span className="cz-vset__meter" aria-hidden="true">
        {ok > 0 && <i style={{ flexGrow: ok }} />}
        {no > 0 && <i className="is-no" style={{ flexGrow: no }} />}
        {unk > 0 && <i className="is-unk" style={{ flexGrow: unk }} />}
      </span>
      <p className="cz-vset__head-sub">
        <span className={`cz-vset__src${live ? ' is-live' : ''}`}>
          <i aria-hidden="true" />
          {live ? '浏览器运行中' : '浏览器未运行'}
        </span>
        {checkedAt ? <span>{hhmm(checkedAt)} 检测{source === 'cache' ? '（上次结果）' : ''}</span> : <span>还没检测过</span>}
        {cooling > 0 && <span className="cz-vset__head-cool">{cooling} 个冷却中</span>}
      </p>
    </div>
  );
}

function Ready({ ok, name }: { ok: boolean; name: string }) {
  return (
    <span className={`cz-vset__comp${ok ? ' is-ok' : ''}`} title={ok ? `${name} 已就绪` : `${name} 未安装，首次用到时自动下载`}>
      <Icon name={ok ? 'check' : 'alert'} size={12} />
      {name}
      {ok ? <span className="cz-vset__sr">已就绪</span> : <span className="cz-vset__comp-state">未安装</span>}
    </span>
  );
}

function SiteRow({ s, now }: { s: SocialSiteStatus; now: number }) {
  const cooling = s.cooldownUntil !== null && s.cooldownUntil > now;
  const [opening, setOpening] = useState(false);
  const open = () => {
    setOpening(true);
    api.browserOpen(LOGIN_PROFILE, s.homeUrl).catch(() => { /* 浏览器面板会给出错误 */ }).finally(() => setOpening(false));
  };
  const kind = loginKind(s);
  const tile = TILE[s.platform];
  const isVideo = s.category === 'video' && s.limit !== undefined && s.today !== undefined;
  const ratio = isVideo && s.limit! > 0 ? Math.min(1, s.today! / s.limit!) : 0;
  const full = isVideo && s.limit! > 0 && s.today! >= s.limit!;
  return (
    <li className={`cz-vset__site cz-spot${cooling ? ' is-cooling' : ''}${full ? ' is-full' : ''}`}>
      <span className="cz-vset__tile" style={{ '--h': tile.hue } as CSSProperties} aria-hidden="true">{tile.mark}</span>
      <span className="cz-vset__site-main">
        <span className="cz-vset__site-line">
          <span className="cz-vset__site-name">{s.name}</span>
          {DOMESTIC.has(s.platform) && <span className="cz-vset__route" title="不走代理">直连</span>}
        </span>
        {cooling ? (
          <span className="cz-vset__cool" title={s.cooldownReason ?? '遇到风控，暂停中'}>
            <Icon name="history" size={11} />
            冷却 {formatLeft(s.cooldownUntil! - now)}
          </span>
        ) : isVideo ? (
          <span className="cz-vset__usage" title={`今日 ${s.today}/${s.limit}`}>
            <span className="cz-vset__bar" aria-hidden="true">
              <span className="cz-vset__bar-fill" style={{ transform: `scaleX(${ratio})` }} />
            </span>
            <span className="cz-vset__count"><span className="cz-vset__sr">今日 </span>{s.today}<span className="cz-vset__count-of">/{s.limit}</span></span>
          </span>
        ) : null}
      </span>
      <span className={`cz-vset__login is-${kind}`} title={loginTip(s, kind)}>
        {kind !== 'none' && <i aria-hidden="true" />}
        <span className="cz-vset__login-text">{LOGIN_TEXT[kind]}</span>
      </span>
      <button
        type="button"
        className={`cz-vset__btn${kind === 'no' ? ' is-need' : ' is-ghost'}`}
        onClick={open}
        disabled={opening}
        title={kind === 'none' ? '在内置浏览器打开这个站点' : '在内置浏览器打开这个站点，手动登录后检索和视频解析都会用上登录状态'}
      >
        {opening ? '打开中…' : BTN_TEXT[kind]}
      </button>
    </li>
  );
}

function ProxyRow({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [text, setText] = useState(value === 'system' ? '' : value);
  const [mode, setMode] = useState<'system' | 'custom'>(value === 'system' ? 'system' : 'custom');
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setMode(value === 'system' ? 'system' : 'custom');
    if (value !== 'system') setText(value);
  }, [value]);
  const commit = () => {
    const v = text.trim();
    if (!v) return;
    if (!/^(https?|socks5h?):\/\/\S+$/i.test(v)) { setInvalid(true); return; }
    setInvalid(false);
    if (v !== value) onSave(v);
  };
  return (
    <div className="cz-vset__block">
      <div className="cz-vset__row">
        <span className="cz-vset__label">代理</span>
        <span className="cz-vset__seg" role="radiogroup" aria-label="代理">
          <button
            type="button" role="radio" aria-checked={mode === 'system'} className={mode === 'system' ? 'is-on' : ''}
            onClick={() => { setMode('system'); setInvalid(false); if (value !== 'system') onSave('system'); }}
          >
            跟随系统
          </button>
          <button
            type="button" role="radio" aria-checked={mode === 'custom'} className={mode === 'custom' ? 'is-on' : ''}
            onClick={() => setMode('custom')}
          >
            自定义
          </button>
          <span className={`cz-vset__seg-thumb${mode === 'custom' ? ' is-right' : ''}`} aria-hidden="true" />
        </span>
      </div>
      {mode === 'custom' && (
        <div className="cz-vset__proxy">
          <input
            className={`cz-vset__input${invalid ? ' is-invalid' : ''}`}
            placeholder="http://127.0.0.1:7890"
            value={text}
            spellCheck={false}
            aria-label="代理地址"
            aria-invalid={invalid || undefined}
            onChange={(e) => { setText(e.target.value); setInvalid(false); }}
            onBlur={commit}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
          />
          {invalid && <p className="cz-vset__note is-error">支持 http:// https:// socks5:// 开头的地址</p>}
        </div>
      )}
    </div>
  );
}

function NumberRow({ label, unit, value, min, max, hint, onSave }: {
  label: string; unit: string; value: number; min: number; max: number; hint: string; onSave: (v: number) => void;
}) {
  const [text, setText] = useState(String(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text.trim());
    if (!Number.isInteger(n) || n < min || n > max) { setInvalid(true); return; }
    setInvalid(false);
    if (n !== value) onSave(n);
  };
  return (
    <div className="cz-vset__row" title={hint}>
      <span className="cz-vset__label">{label}</span>
      <label className={`cz-vset__field${invalid ? ' is-invalid' : ''}`}>
        <input
          className="cz-vset__field-input"
          inputMode="numeric"
          value={text}
          aria-label={label}
          aria-invalid={invalid || undefined}
          title={invalid ? `需在 ${min}–${max} 之间` : hint}
          onChange={(e) => { setText(e.target.value.replace(/[^\d]/g, '')); setInvalid(false); }}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
        />
        <span className="cz-vset__unit">{unit}</span>
      </label>
    </div>
  );
}

function CacheRow({ bytes, onCleared }: { bytes: number; onCleared: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(false), 3000);
    return () => window.clearTimeout(t);
  }, [confirm]);
  const clear = () => {
    if (!confirm) { setConfirm(true); return; }
    setConfirm(false);
    setBusy(true);
    api.clearVideoCache().catch(() => { /* 刷新后看结果 */ }).finally(() => { setBusy(false); onCleared(); });
  };
  return (
    <div className="cz-vset__row">
      <span className="cz-vset__label">缓存</span>
      <span className="cz-vset__val" title="保留 7 天，总量超过 5 GB 时先删最久没用的">{formatBytes(bytes)}</span>
      <button type="button" className={`cz-vset__btn${confirm ? ' is-danger' : ''}`} onClick={clear} disabled={busy || (!bytes && !confirm)}>
        {busy ? '清理中…' : confirm ? '确认清空' : '清空'}
      </button>
    </div>
  );
}
