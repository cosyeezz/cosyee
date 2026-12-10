// 上下文面板「全局设置」组的「确认倒计时」：意图确认卡与计划卡在无人回应时多久自动放行。
// 0 = 不倒计时（一直等）；否则 10–1800 秒。输入框有字时倒计时暂停（见 MainApp 的 prompt.hold）。
import { useEffect, useState } from 'react';
import { DEFAULT_PROMPT_COUNTDOWN, type PromptCountdownSettings } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { Fold, useFoldOpen } from './Fold';
import '../video/VideoSection.css';

const fmt = (s: number) => (s === 0 ? '不自动' : s % 60 === 0 ? `${s / 60} 分钟` : `${s} 秒`);

export function PromptCountdownSection() {
  const [open, toggleOpen] = useFoldOpen('promptCountdown');
  const [value, setValue] = useState<PromptCountdownSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.promptCountdown().then(
      (v) => { if (alive) setValue(v); },
      (e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); },
    );
    const off = socket.on((m) => { if (m.t === 'promptCountdown') setValue(m.value); });
    return () => { alive = false; off(); };
  }, []);

  const save = (patch: Partial<PromptCountdownSettings>) => {
    setError(null);
    api.setPromptCountdown(patch).then(setValue, (e) => setError(e instanceof Error ? e.message : String(e)));
  };

  const v = value ?? DEFAULT_PROMPT_COUNTDOWN;
  return (
    <Fold
      title="确认倒计时"
      icon="hourglass"
      tone={v.intentSeconds || v.planSeconds ? 'on' : 'off'}
      extra={value ? `${fmt(v.intentSeconds)} · ${fmt(v.planSeconds)}` : undefined}
      open={open}
      onToggle={toggleOpen}
    >
      <div className="cz-vset">
        <div className="cz-vset__card">
          <SecondsRow
            label="意图确认"
            value={v.intentSeconds}
            hint="意图确认卡无人回应时，到点按模型的理解继续"
            onSave={(intentSeconds) => save({ intentSeconds })}
          />
          <SecondsRow
            label="计划批准"
            value={v.planSeconds}
            hint="计划卡无人回应时，到点自动批准并执行"
            onSave={(planSeconds) => save({ planSeconds })}
          />
        </div>
        <p className="cz-vset__sites-foot">0 = 一直等；在输入框打字时暂停计时</p>
        {error && <p className="cz-vset__sites-foot" role="alert">保存失败：{error}</p>}
      </div>
    </Fold>
  );
}

function SecondsRow({ label, value, hint, onSave }: { label: string; value: number; hint: string; onSave: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text.trim());
    if (!Number.isInteger(n) || (n !== 0 && (n < 10 || n > 1800))) { setInvalid(true); return; }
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
          aria-label={`${label}倒计时秒数`}
          aria-invalid={invalid || undefined}
          title={invalid ? '填 0，或 10–1800 之间的整数' : hint}
          onChange={(e) => { setText(e.target.value.replace(/[^\d]/g, '')); setInvalid(false); }}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
        />
        <span className="cz-vset__unit">秒</span>
      </label>
    </div>
  );
}
