import { useEffect, useState } from 'react';
import type { KeepLoginCredentialCandidate, KeepLoginInput, KeepLoginItem, ScheduleRunRecord } from '@cosyee/shared';
import { Button, IconButton, Select, StatusDot } from '../kit';
import { errText, type LoginClient } from './loginClient';
import { SiteTile } from './LoginList';
import type { VaultGate } from '../vault/hub/useVaultGate';
import { Icon } from '../icons/Icon';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { formatDuration, formatWhen } from '../tasks/taskFormat';
import {
  activeCookie,
  displayName,
  expiresAt,
  lastInfo,
  leftText,
  leftTone,
  loginStatus,
  nextInfo,
} from './loginFormat';

const NONE = '__none__';

function shortHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

// ───── 一键登录凭据 ─────
function Credentials({ item, client, withUnlock, onSave }: {
  item: KeepLoginItem;
  client: LoginClient;
  withUnlock: VaultGate['withUnlock'];
  onSave: (patch: Partial<KeepLoginInput>) => Promise<void>;
}) {
  const [list, setList] = useState<KeepLoginCredentialCandidate[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setErr(null);
    void withUnlock(() => {
      if (!active) throw new DOMException('已离开登录态详情', 'AbortError');
      return client.candidates(item.id);
    })
      .then(result => { if (active) setList(result); })
      .catch(e => { if (active) setErr(errText(e)); });
    return () => { active = false; };
  }, [client, item.id, withUnlock]);

  if (err) return <p className="cz-login-note is-danger">取不到保险箱账号：{err}</p>;
  if (!list) return <div className="ui-skeleton cz-login-cred__skel" />;

  const logins = list.filter((c) => c.kind === 'login');
  const otps = list.filter((c) => c.kind === 'otp');
  const chosen = logins.find((c) => c.id === item.vaultItemId);
  if (item.source === 'mail') {
    return <p className="cz-login-note">用邮箱账号里保存的网页密码和 2FA 登录。</p>;
  }
  if (!logins.length) {
    return <p className="cz-login-note">保险箱里没有 {item.siteLabel || item.expectHost} 的账号。在保险箱「账号」里添加后可一键登录。</p>;
  }
  const loginOpts = [
    { value: NONE, label: '不关联' },
    ...logins.map((c) => ({ value: c.id, label: c.username ? `${c.title} · ${c.username}` : c.title })),
  ];
  const otpOpts = [{ value: NONE, label: '不填 2FA' }, ...otps.map((c) => ({ value: c.id, label: c.username ? `${c.title} · ${c.username}` : c.title }))];
  return (
    <div className="cz-login-cred">
      <label className="cz-login-cred__row">
        <span className="cz-login-cred__k">账号密码</span>
        <Select
          size="sm"
          aria-label="关联保险箱账号"
          value={item.vaultItemId ?? NONE}
          options={loginOpts}
          onValueChange={(v) => void onSave({ vaultItemId: v === NONE ? '' : v })}
        />
      </label>
      {chosen && !chosen.hasPassword && <p className="cz-login-note is-warn">这个账号没存密码，一键登录只会填用户名。</p>}
      {chosen && (
        chosen.hasOtp ? (
          <p className="cz-login-note"><Icon name="check" size={12} />2FA 用这个账号自带的验证码</p>
        ) : (
          <label className="cz-login-cred__row">
            <span className="cz-login-cred__k">2FA</span>
            <Select
              size="sm"
              aria-label="关联 2FA"
              value={item.otpItemId ?? NONE}
              options={otpOpts}
              onValueChange={(v) => void onSave({ otpItemId: v === NONE ? '' : v })}
            />
          </label>
        )
      )}
    </div>
  );
}

// ───── 刷新记录 ─────
function History({ id, client, stamp }: { id: string; client: LoginClient; stamp: number }) {
  const [list, setList] = useState<ScheduleRunRecord[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    client.history(id).then((h) => alive && (setList(h), setErr(null))).catch((e) => alive && setErr(errText(e)));
    return () => { alive = false; };
  }, [id, client, stamp]);
  if (err) return <p className="cz-login-note">取不到刷新记录：{err}</p>;
  if (!list) return <div className="ui-skeleton cz-login-cred__skel" />;
  if (!list.length) return <p className="cz-login-note">本次启动后还没刷新过</p>;
  return (
    <ol className="cz-login-hist">
      {[...list].reverse().slice(0, 20).map((r, i) => (
        <li key={`${r.startedAt}-${i}`}>
          <StatusDot tone={r.status === 'ok' ? 'ok' : r.status === 'skipped' ? 'muted' : 'danger'} />
          <span className="cz-login-hist__when">{formatWhen(r.startedAt)}</span>
          <span className="cz-login-hist__dur">{formatDuration(r.endedAt - r.startedAt)}</span>
          {r.error && <span className="cz-login-hist__err" title={r.error}>{r.error}</span>}
        </li>
      ))}
    </ol>
  );
}


export function LoginDetail({ item, now, stamp, client, withUnlock, load, onOpenUrl }: {
  item: KeepLoginItem;
  now: number;
  stamp: number;
  client: LoginClient;
  withUnlock: VaultGate['withUnlock'];
  load: () => void;
  onOpenUrl: (url: string, profile: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; tone: 'ok' | 'danger' } | null>(null);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      load();
    } catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError')) setMsg({ text: errText(e), tone: 'danger' });
    } finally {
      setBusy(null);
    }
  };

  const save = (it: KeepLoginItem, patch: Partial<KeepLoginInput>) =>
    act('save', () => client.upsert({ id: it.id, url: it.url, profile: it.profile, ...patch }));

  const oneClickLogin = (it: KeepLoginItem) => act('login', async () => {
    const r = await withUnlock(() => client.login(it.id));
    if (!r.ok) throw new Error(r.message);
    setMsg({ text: r.message || '已登录', tone: 'ok' });
  });

  const onLogin = () => void oneClickLogin(item);
  const onCheck = () => void act('check', () => client.check(item.id));
  const onToggle = () => void save(item, { enabled: !item.enabled });
  const onRemove = () => void act('del', () => client.remove(item.id));
  const onSave = (patch: Partial<KeepLoginInput>) => save(item, patch);
  const st = loginStatus(item, now);
  const nx = nextInfo(item, now);
  const last = lastInfo(item);
  const exp = expiresAt(item);
  const cookie = activeCookie(item);
  const backoff = item.backoffUntil && item.backoffUntil > now ? item.backoffUntil : null;
  const canLogin = item.source === 'mail' || !!item.vaultItemId;
  const blockTitle = backoff ? `风控退避到 ${formatWhen(backoff, now)}，期间不访问站点` : undefined;
  const blocked = !!backoff;
  const cookies = [...(item.cookies ?? [])].sort((a, b) =>
    (a.name === cookie?.name ? -1 : b.name === cookie?.name ? 1 : 0) || (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));

  return (
    <section className="vh-dscroll" aria-label={displayName(item)}>
      <div className="vh-dhead">
        <SiteTile item={item} size="lg" />
        <div className="vh-dhead__text">
          <h2>{displayName(item)}</h2>
          <span className={`cz-login-detail__state is-${st.tone}`}>
            <StatusDot tone={st.tone} />{st.label}
            <span className="cz-login-detail__host">{shortHost(item.url)}</span>
          </span>
        </div>
        <div className="vh-dhead__actions">
            <Button
              size="sm"
              variant={st.key === 'logged_out' ? 'primary' : 'neutral'}
              loading={busy === 'login'}
              disabled={!canLogin || blocked || busy === 'login'}
              title={blockTitle ?? (canLogin ? '在浏览器里打开登录页，自动填入账号、密码和 2FA' : '先在下方关联保险箱账号')}
              onClick={onLogin}
            >
              <Icon name="key" size={13} />一键登录
            </Button>
          <Button size="sm" loading={busy === 'check'} disabled={blocked} title={blockTitle ?? '现在打开一次页面看登录是否还在'} onClick={onCheck}>
            <Icon name="refresh" size={13} />立即刷新
          </Button>
            <IconButton size="sm" variant="neutral" aria-label="在浏览器中打开" title="在浏览器中打开" onClick={() => onOpenUrl(item.url, item.profile)}>
              <Icon name="open-external" size={13} />
            </IconButton>
          <IconButton size="sm" variant="neutral" aria-label={item.enabled ? '暂停自动续期' : '恢复自动续期'} title={item.enabled ? '暂停自动续期' : '恢复自动续期'} disabled={busy === 'save'} onClick={onToggle}>
            <Icon name={item.enabled ? 'pause' : 'play'} size={13} />
          </IconButton>
            <ConfirmActionButton
              icon="trash"
              label="删除"
              confirmText={`不再维护「${displayName(item)}」？`}
              note={item.source === 'mail' ? '邮箱账号关掉「保持登录」才不会再同步回来；浏览器里的登录不受影响' : '只删除这条记录，浏览器里的登录不受影响'}
              requireConfirm
              onConfirm={onRemove}
            />
        </div>
      </div>
      {msg && <p className={`cz-login-detail__msg is-${msg.tone}`} role={msg.tone === 'danger' ? 'alert' : 'status'}>{msg.text}</p>}

      <div className="vh-login-content">
        <div className="vh-stats">
          <div className={`vh-stat is-main is-${leftTone(item, now)}`}>
            <span className="vh-stat__label">剩余时间</span>
            <b>{leftText(item, now)}</b>
            <span className="vh-stat__sub">
              {exp != null ? `${formatWhen(exp, now)} 到期` : item.expiryKind === 'session' ? '关闭浏览器即失效，每天例行检查' : '还没检查过'}
            </span>
          </div>
          <div className={`vh-stat${nx.late ? ' is-warn' : ''}`}>
            <span className="vh-stat__label">下次自动刷新</span>
            <b>{nx.at != null ? formatWhen(nx.at, now) : '—'}</b>
            <span className="vh-stat__sub" title={nx.reason}>{nx.reason}</span>
          </div>
          <div className={`vh-stat is-${last.tone}`}>
            <span className="vh-stat__label">上次刷新</span>
            <b>{last.at != null ? formatWhen(last.at, now) : '—'}</b>
            <span className="vh-stat__sub" title={last.text}>{last.text}</span>
          </div>
        </div>

        <h3 className="cz-login-detail__h">一键登录凭据</h3>
        <Credentials item={item} client={client} withUnlock={withUnlock} onSave={onSave} />

        <h3 className="cz-login-detail__h">
          登录 cookie
          {cookie && <span className="cz-login-detail__hint">按 {cookie.name} 判断到期{cookie.pinned ? '（手动指定）' : '（自动识别）'}</span>}
        </h3>
        {cookies.length ? (
          <ul className="cz-login-cookies">
            {cookies.map((c) => {
              const active = c.name === cookie?.name;
              return (
                <li key={`${c.domain}|${c.name}`} className={`cz-login-cookie${active ? ' is-active' : ''}`}>
                  <span className="cz-login-cookie__name" title={c.name}>{c.name}</span>
                  <span className="cz-login-cookie__dom" title={c.domain}>{c.domain}</span>
                  <span className="cz-login-cookie__exp">{c.expiresAt ? formatWhen(c.expiresAt, now) : '会话'}</span>
                  <span className="cz-login-cookie__act">
                    {active && cookie?.pinned ? (
                      <Button size="sm" variant="ghost" disabled={busy === 'save'} onClick={() => void onSave({ loginCookie: '' })}>恢复自动</Button>
                    ) : active ? (
                      <span className="cz-login-cookie__tag">自动识别</span>
                    ) : (
                      <Button size="sm" variant="ghost" disabled={busy === 'save'} onClick={() => void onSave({ loginCookie: c.name })}>设为登录 cookie</Button>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="cz-login-note">还没检查过，刷新一次后列出这个站点的 cookie（只记名称和到期时间）。</p>
        )}
        {cookie?.pinned && cookies.length > 0 && !cookies.some((c) => c.name === cookie.name) && (
          <p className="cz-login-note is-warn">
            指定的 {cookie.name} 这次没找到，暂按会话型例行检查。
            <Button size="sm" variant="ghost" disabled={busy === 'save'} onClick={() => void onSave({ loginCookie: '' })}>恢复自动</Button>
          </p>
        )}

        <h3 className="cz-login-detail__h">刷新记录</h3>
        <History id={item.id} client={client} stamp={stamp} />
      </div>
    </section>
  );
}
