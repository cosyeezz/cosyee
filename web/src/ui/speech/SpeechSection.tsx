// 上下文面板「语音」小节：服务（豆包 / 本机、API Key、云端状态）、朗读（音色、语速、试听）、识别（热词）。
// 结构与视觉照搬「视频」小节（复用 .cz-vset 卡片行），本文件只补语音特有的控件样式（SpeechSection.css）。
// 展开时拉一次 settings + status；改动行内即存，密钥绝不回显，只显示末 4 位。
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import {
  DEFAULT_SPEECH_VOICE,
  type SpeechProvider,
  type SpeechSettingsPatch,
  type SpeechSettingsView,
  type SpeechStatus,
} from '@cosyee/shared';
import { api } from '../../core/api';
import { speak } from '../../core/speech/player';
import { Fold } from '../context/Fold';
import '../video/VideoSection.css';
import './SpeechSection.css';

const PREVIEW_KEY = 'speech-settings-preview';
const PREVIEW_TEXT = '你好，这是 Cosyee 的朗读试听，GitHub 和 TypeScript 都能读对。';
const DEFAULT_VOICE_NAME = '爽快思思';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function foldExtra(settings: SpeechSettingsView | null, status: SpeechStatus | null): string | undefined {
  if (!settings) return undefined;
  if (settings.provider === 'local') return '本机';
  const cloud = status?.cloud ?? (settings.hasKey ? 'ok' : 'no-key');
  if (cloud === 'no-key') return '本机（未配置密钥）';
  if (cloud === 'error') return '豆包出错，已用本机';
  return `豆包 · ${settings.voice === DEFAULT_SPEECH_VOICE ? DEFAULT_VOICE_NAME : '自定义音色'}`;
}

function foldTone(settings: SpeechSettingsView | null, status: SpeechStatus | null): 'on' | 'warn' {
  if (!settings || settings.provider === 'local') return 'on';
  const cloud = status?.cloud ?? (settings.hasKey ? 'ok' : 'no-key');
  return cloud === 'ok' ? 'on' : 'warn';
}

export function SpeechSection() {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<SpeechSettingsView | null>(null);
  const [status, setStatus] = useState<SpeechStatus | null>(null);
  const [error, setError] = useState(false);

  const pullStatus = useCallback(() => {
    api.speechStatus().then(setStatus).catch(() => { /* 状态行保持上次结果 */ });
  }, []);
  const pull = useCallback(() => {
    api.speechSettings()
      .then((s) => { setSettings(s); setError(false); })
      .catch(() => setError(true));
    pullStatus();
  }, [pullStatus]);

  // 挂载时读一次，收起时也有摘要；每次展开再刷新
  useEffect(() => { pull(); }, [pull]);
  useEffect(() => {
    if (open) pull();
  }, [open, pull]);

  const save = useCallback((patch: SpeechSettingsPatch) => {
    const { apiKey: _omit, ...visible } = patch;
    // 乐观更新（不含密钥），失败则重新拉取
    setSettings((s) => (s ? { ...s, ...visible } : s));
    return api.setSpeechSettings(patch)
      .then((s) => { setSettings(s); pullStatus(); })
      .catch((e) => { pull(); throw e; });
  }, [pull, pullStatus]);
  const saveQuiet = useCallback((patch: SpeechSettingsPatch) => { save(patch).catch(() => { /* 已回滚 */ }); }, [save]);

  return (
    <Fold title="语音" icon="volume" hue={330} tone={foldTone(settings, status)} extra={foldExtra(settings, status)} open={open} onToggle={() => setOpen((v) => !v)}>
      {!settings ? (
        <p className="cz-vset__empty">{error ? '读取语音设置失败' : '读取中…'}</p>
      ) : (
        <div className="cz-vset cz-sset">
          <div className="cz-vset__group">
            <div className="cz-vset__sub"><span>服务</span></div>
            <div className="cz-vset__card">
              <ProviderRow value={settings.provider} onSave={(provider) => saveQuiet({ provider })} />
              <KeyRow hasKey={settings.hasKey} keyHint={settings.keyHint} onSave={(apiKey) => save({ apiKey })} />
              <CloudRow status={status} hasKey={settings.hasKey} />
            </div>
          </div>

          <div className="cz-vset__group">
            <div className="cz-vset__sub"><span>朗读</span></div>
            <div className="cz-vset__card">
              <VoiceRow value={settings.voice} onSave={(voice) => saveQuiet({ voice })} />
              <SpeedRow value={settings.speed} onSave={(speed) => saveQuiet({ speed })} />
              <PreviewRow onDone={pullStatus} />
            </div>
          </div>

          <div className="cz-vset__group">
            <div className="cz-vset__sub">
              <span>识别</span>
            </div>
            <div className="cz-vset__card">
              <HotwordsRow value={settings.hotwords} defaults={settings.defaultHotwords} onSave={(hotwords) => saveQuiet({ hotwords })} />
            </div>
          </div>
        </div>
      )}
    </Fold>
  );
}

function ProviderRow({ value, onSave }: { value: SpeechProvider; onSave: (v: SpeechProvider) => void }) {
  const opts: { id: SpeechProvider; label: string }[] = [{ id: 'doubao', label: '豆包' }, { id: 'local', label: '本机' }];
  return (
    <div className="cz-vset__row">
      <span className="cz-vset__label">服务</span>
      <span className="cz-vset__seg" role="radiogroup" aria-label="语音服务">
        {opts.map((o) => (
          <button
            key={o.id}
            type="button" role="radio" aria-checked={value === o.id} className={value === o.id ? 'is-on' : ''}
            onClick={() => { if (value !== o.id) onSave(o.id); }}
          >
            {o.label}
          </button>
        ))}
        <span className={`cz-vset__seg-thumb${value === 'local' ? ' is-right' : ''}`} aria-hidden="true" />
      </span>
    </div>
  );
}

function KeyRow({ hasKey, keyHint, onSave }: { hasKey: boolean; keyHint: string; onSave: (key: string) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const showInput = editing || !hasKey;

  const begin = () => {
    setEditing(true);
    setErr('');
    window.setTimeout(() => input.current?.focus(), 0);
  };
  const cancel = () => { setEditing(false); setText(''); setErr(''); };
  const commit = () => {
    const v = text.trim();
    if (!v) { if (hasKey) cancel(); return; }
    setBusy(true);
    setErr('');
    onSave(v)
      .then(() => { setText(''); setEditing(false); })
      .catch((e) => setErr(errText(e) || '保存失败'))
      .finally(() => setBusy(false));
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape' && hasKey) { e.preventDefault(); cancel(); }
  };

  return (
    <div className="cz-vset__block">
      <div className="cz-vset__row">
        <span className="cz-vset__label">API Key</span>
        {hasKey && !editing && (
          <span className="cz-sset__key" title={`已配置，末 4 位 ${keyHint}`}>
            已配置 <span className="cz-sset__key-hint">····{keyHint}</span>
          </span>
        )}
        {!hasKey && <span className="cz-sset__key is-none">未配置</span>}
        {hasKey && (
          <button type="button" className="cz-vset__btn is-ghost" onClick={editing ? cancel : begin}>
            {editing ? '取消' : '更换'}
          </button>
        )}
      </div>
      {showInput && (
        <div className="cz-vset__proxy">
          <div className="cz-sset__keyedit">
            <input
              ref={input}
              className={`cz-vset__input cz-sset__ellipsis${err ? ' is-invalid' : ''}`}
              type="password"
              value={text}
              maxLength={1000}
              placeholder={hasKey ? `留空则不修改（当前 …${keyHint}）` : '粘贴豆包语音 API Key'}
              autoComplete="new-password"
              spellCheck={false}
              aria-label="API Key"
              aria-invalid={!!err || undefined}
              onChange={(e) => { setText(e.target.value); setErr(''); }}
              onKeyDown={onKey}
            />
            <button type="button" className="cz-vset__btn is-need" onClick={commit} disabled={busy || !text.trim()}>
              {busy ? '保存中…' : '保存'}
            </button>
          </div>
          {err && <p className="cz-vset__note is-error">{err}</p>}
        </div>
      )}
    </div>
  );
}

function CloudRow({ status, hasKey }: { status: SpeechStatus | null; hasKey: boolean }) {
  const cloud = status?.cloud ?? (hasKey ? null : 'no-key');
  if (!cloud) return <p className="cz-sset__cloud"><span className="cz-sset__dot" aria-hidden="true" />读取云端状态…</p>;
  if (cloud === 'ok') return <p className="cz-sset__cloud is-ok"><span className="cz-sset__dot" aria-hidden="true" />云端正常</p>;
  if (cloud === 'no-key') return <p className="cz-sset__cloud"><span className="cz-sset__dot" aria-hidden="true" />未配置密钥，使用本机模型</p>;
  const msg = status?.cloudError || '云端请求失败，已用本机模型';
  return (
    <p className="cz-sset__cloud is-error" title={msg}>
      <span className="cz-sset__dot" aria-hidden="true" />
      <span className="cz-sset__cloud-text">{msg}</span>
    </p>
  );
}

function VoiceRow({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [custom, setCustom] = useState(value !== DEFAULT_SPEECH_VOICE);
  const [text, setText] = useState(value === DEFAULT_SPEECH_VOICE ? '' : value);
  useEffect(() => {
    if (value !== DEFAULT_SPEECH_VOICE) { setCustom(true); setText(value); }
  }, [value]);
  const commit = () => {
    const v = text.trim();
    if (v && v !== value) onSave(v);
  };
  return (
    <div className="cz-vset__block">
      <div className="cz-vset__row">
        <span className="cz-vset__label">音色</span>
        <span className="cz-sset__select">
          <select
            aria-label="音色"
            value={custom ? 'custom' : 'default'}
            onChange={(e) => {
              if (e.target.value === 'custom') { setCustom(true); return; }
              setCustom(false);
              if (value !== DEFAULT_SPEECH_VOICE) onSave(DEFAULT_SPEECH_VOICE);
            }}
          >
            <option value="default">{DEFAULT_VOICE_NAME}（默认）</option>
            <option value="custom">自定义…</option>
          </select>
        </span>
      </div>
      {custom && (
        <div className="cz-vset__proxy">
          <input
            className="cz-vset__input cz-sset__ellipsis"
            placeholder="speaker ID，如 zh_male_…_bigtts"
            value={text}
            spellCheck={false}
            aria-label="自定义音色 speaker ID"
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
          />
        </div>
      )}
    </div>
  );
}

function SpeedRow({ value, onSave }: { value: number; onSave: (v: number) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const commit = () => { if (Math.abs(v - value) > 1e-6) onSave(v); };
  const pct = ((v - 0.5) / 1.5) * 100;
  return (
    <div className="cz-vset__row">
      <span className="cz-vset__label">语速</span>
      <span className="cz-sset__speed">
        <input
          type="range"
          className="cz-sset__range"
          min={0.5}
          max={2}
          step={0.1}
          value={v}
          aria-label="语速"
          aria-valuetext={`${v.toFixed(1)} 倍`}
          style={{ '--cz-sset-pct': `${pct}%` } as CSSProperties}
          onChange={(e) => setV(Math.round(Number(e.target.value) * 10) / 10)}
          onPointerUp={commit}
          onKeyUp={commit}
          onBlur={commit}
        />
        <span className="cz-sset__speed-val">{v.toFixed(1)}×</span>
      </span>
    </div>
  );
}

function PreviewRow({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const run = () => {
    setBusy(true);
    setErr('');
    // speak 必须在点击手势里同步调用，音频元素才能解锁
    speak(PREVIEW_KEY, PREVIEW_TEXT);
    api.speechTest()
      .then((r) => { if (!r.ok) setErr(r.error || '试听失败'); })
      .catch((e) => setErr(errText(e) || '试听失败'))
      .finally(() => { setBusy(false); onDone(); });
  };
  return (
    <div className="cz-vset__block">
      <div className="cz-vset__row">
        <span className="cz-vset__label cz-sset__hint">用当前音色和语速读一句</span>
        <button type="button" className={`cz-vset__btn${busy ? ' is-busy' : ''}`} onClick={run} disabled={busy} aria-busy={busy || undefined}>
          {busy ? <><span className="cz-sset__spin" aria-hidden="true" />试听</> : '试听'}
        </button>
      </div>
      {err && <p className="cz-vset__note is-error cz-sset__err" title={err}>{err}</p>}
    </div>
  );
}

function normHotwords(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const w = line.trim();
    if (w && !out.includes(w)) out.push(w);
  }
  return out;
}

function HotwordsRow({ value, defaults, onSave }: { value: string[]; defaults: string[]; onSave: (v: string[]) => void }) {
  const [text, setText] = useState(value.join('\n'));
  const joined = value.join('\n');
  useEffect(() => setText(joined), [joined]);
  const commit = () => {
    const next = normHotwords(text);
    setText(next.join('\n'));
    if (next.join('\n') !== joined) onSave(next);
  };
  const builtin = defaults.join('，');
  return (
    <div className="cz-sset__hot">
      <div className="cz-sset__hot-head">
        <span className="cz-vset__label">热词</span>
        <span className="cz-sset__hot-meta">每行一个</span>
      </div>
      <textarea
        className="cz-vset__input cz-sset__textarea"
        rows={3}
        value={text}
        spellCheck={false}
        placeholder={'Cosyee\n项目里的专有名词'}
        aria-label="识别热词，每行一个"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
      />
      {builtin && (
        <p className="cz-sset__builtin" title={`内置：${builtin}`}>
          内置：{builtin}
        </p>
      )}
    </div>
  );
}
