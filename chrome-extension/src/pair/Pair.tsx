import { useEffect, useState, type FormEvent } from 'react';
import { TABS_CONTENT_LIMIT, TABS_DEFAULT_PORT, TABS_PAIR_CODE_LENGTH } from '@cosyee/shared';
import { send, type ConnectionState } from '../lib/messages';
import { Button, Icon, StatusDot, TextField } from '../ui/kit';
import { errorText } from '../ui/format';

interface Conn { state: ConnectionState; port: number; pages: boolean; minutes: number | null }

const STATE: Record<ConnectionState, { tone: 'ok' | 'warn' | 'muted'; text: string }> = {
  connected: { tone: 'ok', text: '已连接' },
  offline: { tone: 'warn', text: '已配对，但 Cosyee 未运行' },
  vaultDisabled: { tone: 'warn', text: '已配对，但 Cosyee 保险箱未启用' },
  unpaired: { tone: 'muted', text: '未配对' },
};

export function Pair() {
  const [conn, setConn] = useState<Conn | null>(null);
  const [email, setEmail] = useState<string | null | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [port, setPort] = useState(String(TABS_DEFAULT_PORT));
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = () => send({ type: 'connection' }).then(c => {
    setConn(c);
    setPort(String(c.port));
    if (c.state === 'unpaired') setEditing(true);
  });
  useEffect(() => {
    load().catch(e => setError(errorText(e)));
    send({ type: 'profile' }).then(p => setEmail(p.email), () => setEmail(null));
  }, []);

  const portNum = Number(port);
  const portOk = Number.isInteger(portNum) && portNum > 0 && portNum < 65536;
  const codeOk = new RegExp(`^\\d{${TABS_PAIR_CODE_LENGTH}}$`).test(code);
  const nameOk = !!email || !!name.trim();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!portOk || !codeOk || !nameOk) return;
    setBusy(true);
    setError(null);
    try {
      await send({ type: 'pair', port: portNum, code, name: name.trim() || undefined });
      setCode('');
      setEditing(false);
      setDone('配对成功。闲置标签会自动归档，点浏览器工具栏上的扩展图标查看。');
      await load();
    } catch (err) {
      setError(errorText(err, portNum));
    } finally {
      setBusy(false);
    }
  };

  const paired = !!conn && conn.state !== 'unpaired';
  const state = conn ? STATE[conn.state] : null;

  return (
    <div className="cx-pair">
      <header className="cx-pair__head">
        <h1>连接 Cosyee</h1>
        {state && (
          <span className="cx-pair__state"><StatusDot tone={state.tone} />{state.text}{paired && conn ? ` · 127.0.0.1:${conn.port}` : ''}</span>
        )}
      </header>

      <section className="cx-card" aria-labelledby="pair-title">
        <div className="cx-card__head">
          <h2 id="pair-title">配对</h2>
          {paired && !editing && <Button size="sm" variant="ghost" onClick={() => { setEditing(true); setDone(null); }}>重新配对</Button>}
        </div>
        {done && <p className="cx-card__ok" role="status"><Icon name="check" size={14} />{done}</p>}
        {editing ? (
          <form className="cx-form" onSubmit={submit}>
            <p className="cx-card__text">在 Cosyee 里打开 <b>保险箱 › 设置 › Chrome 扩展</b>，点「生成配对码」，把 6 位数字填到下面。配对码 10 分钟内有效，只能用一次。</p>
            <div className="cx-form__row">
              <label className="cx-field cx-field--code">
                <span className="cx-field__label">配对码</span>
                <TextField value={code} autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={TABS_PAIR_CODE_LENGTH}
                  placeholder="000000" className="cx-code" invalid={!!error && !codeOk}
                  onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, TABS_PAIR_CODE_LENGTH))} />
              </label>
              <label className="cx-field cx-field--port">
                <span className="cx-field__label">端口</span>
                <TextField value={port} inputMode="numeric" invalid={!portOk} className="cx-tall"
                  onChange={e => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))} />
              </label>
            </div>
            {email === null ? (
              <label className="cx-field">
                <span className="cx-field__label">这个 Chrome 用户的名称</span>
                <TextField value={name} maxLength={40} placeholder="例如：工作、个人" onChange={e => setName(e.target.value)} />
                <span className="cx-field__hint">这个 Chrome 没有登录 Google 账号，用名称在 Cosyee 里区分不同的 Chrome 用户。</span>
              </label>
            ) : email ? (
              <p className="cx-card__text cx-muted">将以 Chrome 账号 <b>{email}</b> 配对。同一账号重新配对会沿用原来的归档和共享设置。</p>
            ) : null}
            {error && <p className="cx-form__error" role="alert">{error}</p>}
            <div className="cx-form__actions">
              <Button type="submit" variant="primary" loading={busy} disabled={!portOk || !codeOk || !nameOk}>配对</Button>
              {paired && <Button type="button" variant="ghost" onClick={() => { setEditing(false); setError(null); }}>取消</Button>}
            </div>
          </form>
        ) : (
          <p className="cx-card__text">共享给其他 Chrome 用户、站点闲置天数和不读正文的站点，在 Cosyee 的 <b>保险箱 › 设置 › Chrome 扩展</b> 里修改。</p>
        )}
      </section>

      <section className="cx-card" aria-labelledby="pages-title">
        <div className="cx-card__head">
          <h2 id="pages-title">读取页面正文</h2>
          {conn && (conn.pages
            ? <span className="cx-pair__state"><StatusDot tone="ok" />已允许</span>
            : <Button size="sm" onClick={async () => { await send({ type: 'requestPages' }).catch(() => false); await load(); }}>允许读取</Button>)}
        </div>
        <p className="cx-card__text">
          允许后，归档时读取页面前 {TABS_CONTENT_LIMIT} 字交给本机 Cosyee 生成标签和摘要，正文不保存。保险箱里存了账号的站点和你排除的站点一律不读。不允许时只用标题和网址生成标签。
        </p>
        {conn?.pages && <p className="cx-card__text cx-muted">要收回权限，到 chrome://extensions 里本扩展的「详情 › 网站访问权限」修改。</p>}
      </section>

      {paired && conn && <DebugCard minutes={conn.minutes} onSaved={load} />}
    </div>
  );
}

function DebugCard(p: { minutes: number | null; onSaved: () => Promise<unknown> }) {
  const [value, setValue] = useState(p.minutes ? String(p.minutes) : '');
  const [error, setError] = useState<string | null>(null);
  const save = async (minutes: number | null) => {
    setError(null);
    try {
      await send({ type: 'debug', minutes });
      if (minutes === null) setValue('');
      await p.onSaved();
    } catch (e) { setError(errorText(e)); }
  };
  const n = Number(value);
  return (
    <details className="cx-card cx-card--fold" open={!!p.minutes}>
      <summary><h2>调试</h2>{p.minutes ? <span className="cx-pair__state"><StatusDot tone="warn" />闲置 {p.minutes} 分钟即归档</span> : null}</summary>
      <p className="cx-card__text">临时把所有站点的闲置门槛改成几分钟，用来验证归档是否正常。只影响这台电脑上的这个 Chrome 用户；设为不归档的站点仍不归档。</p>
      <form className="cx-form__row" onSubmit={e => { e.preventDefault(); if (n > 0) save(n); }}>
        <label className="cx-field cx-field--port">
          <span className="cx-field__label">闲置分钟数</span>
          <TextField value={value} inputMode="numeric" placeholder="例如 1" onChange={e => setValue(e.target.value.replace(/\D/g, '').slice(0, 5))} />
        </label>
        <div className="cx-form__actions cx-form__actions--inline">
          <Button type="submit" size="sm" disabled={!(n > 0)}>应用</Button>
          {p.minutes ? <Button type="button" size="sm" variant="ghost" onClick={() => save(null)}>恢复正常</Button> : null}
        </div>
      </form>
      {error && <p className="cx-form__error" role="alert">{error}</p>}
    </details>
  );
}
