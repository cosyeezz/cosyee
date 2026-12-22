// 全局设置里的“大结果截短”：开关和门槛（单位 k Token）。自己取数，服务端没有这个接口时不显示。
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon';
import { GhostButton, SettingRow, Switch } from '../panel';

const URL = '/api/tool-results/settings';
const MIN = 2_000, MAX = 100_000;
const TIP = '工具返回超过门槛时，全文存在本机，只把开头、结尾和错误行交给模型，需要时再按编号查。对所有会话生效。';

type Settings = { enabled: boolean; thresholdTokens: number };
const label = (tokens: number) => `${+(tokens / 1000).toFixed(1)}k`;

/** “3”“3k”“3.5”都按千计；不合法或越界返回 undefined */
export function parseThreshold(text: string): number | undefined {
  const match = /^(\d{1,3}(?:\.\d)?)k?$/i.exec(text.trim());
  const tokens = match ? Math.round(Number(match[1]) * 1000) : NaN;
  return tokens >= MIN && tokens <= MAX ? tokens : undefined;
}

async function request(init?: RequestInit): Promise<Settings> {
  const response = await fetch(URL, init);
  if (!response.ok) throw new Error(String(response.status));
  const value = await response.json() as Partial<Settings>;
  if (typeof value.enabled !== 'boolean' || typeof value.thresholdTokens !== 'number') throw new Error('格式不对');
  return { enabled: value.enabled, thresholdTokens: value.thresholdTokens };
}

export function ToolResultsRow() {
  const [value, setValue] = useState<Settings>();
  const [text, setText] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const editing = text !== undefined;

  useEffect(() => {
    alive.current = true;
    request().then(next => { if (alive.current) setValue(next); }, () => { /* 没有接口就不显示 */ });
    return () => { alive.current = false; };
  }, []);
  useEffect(() => { if (editing) input.current?.select(); }, [editing]);
  if (!value) return null;

  async function save(patch: Partial<Settings>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await request({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
      if (alive.current) { setValue(next); setText(undefined); }
    } catch {
      if (alive.current) setError('没有保存成功，请重试');
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  const commit = () => {
    const tokens = parseThreshold(text ?? '');
    if (tokens === undefined) return setError(`需在 ${MIN / 1000}–${MAX / 1000}k 之间`);
    if (tokens !== value.thresholdTokens) return void save({ thresholdTokens: tokens });
    setText(undefined);
  };

  return (
    <div className="cz-ctx__idle">
      <SettingRow className="cz-ctx__cw-row" labelClassName="cz-ctx__autocompact" label={<span title={TIP}>大结果截短</span>}>
        <span className="cz-ctx__idle-ctl">
          {editing ? (
            <span className="cz-ctx__cw-field">
              <span className="cz-ctx__cw-unit">≥</span>
              <input
                ref={input}
                className={`cz-ctx__cw-input${error ? ' is-invalid' : ''}`}
                aria-label="大结果截短门槛"
                aria-invalid={!!error || undefined}
                inputMode="decimal"
                value={text}
                onChange={e => { setText(e.target.value); setError(''); }}
                onKeyDown={e => {
                  if (e.key !== 'Enter' && e.key !== 'Escape') return;
                  e.preventDefault();
                  if (e.key === 'Enter') return commit();
                  setText(undefined);
                  setError('');
                }}
              />
              <span className="cz-ctx__cw-unit">k</span>
            </span>
          ) : (
            <GhostButton
              className="cz-ctx__link cz-ctx__idle-chip"
              title={TIP}
              disabled={busy || !value.enabled}
              onClick={() => { setText(String(+(value.thresholdTokens / 1000).toFixed(1))); setError(''); }}
            >
              <span>≥ {label(value.thresholdTokens)}</span>
              {value.enabled && <Icon name="pencil" size={12} />}
            </GhostButton>
          )}
          <Switch on={value.enabled} label="大结果截短" title={TIP} disabled={busy} onChange={() => void save({ enabled: !value.enabled })} />
        </span>
      </SettingRow>
      {error && <p className="cz-ctx__note is-error" role="alert">{error}</p>}
    </div>
  );
}
