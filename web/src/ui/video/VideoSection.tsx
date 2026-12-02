// 上下文面板「视频」小节：代理、时长上限、每平台每日上限、各平台状态（冷却 / 今日用量 / 登录）、组件就绪、视频缓存。
// 展开时拉 /api/video/status，展开期间每 5 秒刷新（冷却倒计时与今日用量会变）。
import { useCallback, useEffect, useState } from 'react';
import type { VideoPlatform, VideoPlatformStatus, VideoSettings, VideoStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { Fold } from '../context/Fold';
import { Icon } from '../icons/Icon';
import './VideoSection.css';

const PLATFORM_NAME: Record<VideoPlatform, string> = {
  youtube: 'YouTube', tiktok: 'TikTok', douyin: '抖音', xiaohongshu: '小红书', bilibili: 'B站', generic: '其他链接',
};
const DOMESTIC = new Set<VideoPlatform>(['douyin', 'xiaohongshu', 'bilibili']);

/** 登录用的内置浏览器 profile：视频解析用的是默认 profile 的登录状态 */
const LOGIN_PROFILE = 'default';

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

export function VideoSection() {
  const [open, setOpen] = useState(false);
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

  const cooling = status?.platforms.filter((p) => p.cooldownUntil && p.cooldownUntil > now).length ?? 0;
  const extra = !status ? undefined : cooling ? `${cooling} 个平台冷却中` : status.cacheBytes ? `缓存 ${formatBytes(status.cacheBytes)}` : undefined;

  return (
    <Fold title="视频" icon="video" hue={30} tone={cooling ? 'warn' : 'on'} extra={extra} open={open} onToggle={() => setOpen((v) => !v)}>
      {!status ? (
        <p className="cz-vset__empty">{error ? '读取视频设置失败' : '读取中…'}</p>
      ) : (
        <div className="cz-vset">
          <div className="cz-vset__group">
            <div className="cz-vset__sub"><span>下载设置</span></div>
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
                hint="每个平台每天最多解析的链接数"
                onSave={(dailyLimit) => save({ dailyLimit })}
              />
            </div>
          </div>

          <div className="cz-vset__group">
            <div className="cz-vset__sub">
              <span>平台</span>
              <span className="cz-vset__sub-meta">今日用量</span>
            </div>
            <div className="cz-vset__card">
              <ul className="cz-vset__platforms">
                {status.platforms.filter((p) => p.platform !== 'generic').map((p) => (
                  <PlatformRow key={p.platform} p={p} now={now} />
                ))}
              </ul>
              <p className="cz-vset__foot">
                <Icon name="info" size={12} />
                <span>抖音 / 小红书 / B站 始终直连，不走代理。遇到平台风控会自动暂停该平台 60 分钟。</span>
              </p>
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

function Ready({ ok, name }: { ok: boolean; name: string }) {
  return (
    <span className={`cz-vset__comp${ok ? ' is-ok' : ''}`} title={ok ? `${name} 已就绪` : `${name} 未安装，首次用到时自动下载`}>
      <Icon name={ok ? 'check' : 'alert'} size={12} />
      {name}
      {ok ? <span className="cz-vset__sr">已就绪</span> : <span className="cz-vset__comp-state">未安装</span>}
    </span>
  );
}

function PlatformRow({ p, now }: { p: VideoPlatformStatus; now: number }) {
  const cooling = p.cooldownUntil !== null && p.cooldownUntil > now;
  const [opening, setOpening] = useState(false);
  const login = () => {
    setOpening(true);
    api.browserOpen(LOGIN_PROFILE, p.homeUrl).catch(() => { /* 浏览器面板会给出错误 */ }).finally(() => setOpening(false));
  };
  const loginText = p.loggedIn === true ? '已登录' : p.loggedIn === false ? '未登录' : null;
  const ratio = p.limit > 0 ? Math.min(1, p.today / p.limit) : 0;
  const full = p.limit > 0 && p.today >= p.limit;
  return (
    <li className={`cz-vset__platform${cooling ? ' is-cooling' : ''}${full ? ' is-full' : ''}`}>
      <span className="cz-vset__pname">
        <span className="cz-vset__pname-text">{PLATFORM_NAME[p.platform]}</span>
        {DOMESTIC.has(p.platform) && <span className="cz-vset__route" title="不走代理">直连</span>}
        {loginText && <span className={`cz-vset__tag${p.loggedIn ? ' is-ok' : ' is-no'}`}>{loginText}</span>}
      </span>
      {cooling ? (
        <span className="cz-vset__cool" title={p.cooldownReason ?? '平台风控，暂停中'}>
          <Icon name="history" size={11} />
          冷却 {formatLeft(p.cooldownUntil! - now)}
        </span>
      ) : (
        <span className="cz-vset__usage" title={`今日 ${p.today}/${p.limit}`}>
          <span className="cz-vset__bar" aria-hidden="true">
            <span className="cz-vset__bar-fill" style={{ transform: `scaleX(${ratio})` }} />
          </span>
          <span className="cz-vset__today">今日 </span>
          <span className="cz-vset__count">{p.today}<span className="cz-vset__count-of">/{p.limit}</span></span>
        </span>
      )}
      <button
        type="button"
        className={`cz-vset__btn${p.loggedIn === false ? ' is-need' : p.loggedIn ? ' is-ghost' : ''}`}
        onClick={login}
        disabled={opening}
        title="在内置浏览器打开这个站点，手动登录后视频解析会用上登录状态"
      >
        {opening ? '打开中…' : p.loggedIn ? '重新登录' : '登录'}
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
