import { useCallback, useEffect, useState } from 'react';
import type { BrowserProfileStatus, KeepLoginCredentialCandidate, KeepLoginInput, KeepLoginItem, MailAccount, MailAccountInput, ScheduleRunRecord } from '@cosyee/shared';
import { BrowserProfilePicker } from '../browser/useBrowserProfiles';
import { Button, IconButton, Select, StatusDot, TextField } from '../kit';
import { errText, type LoginClient } from './loginClient';
import { SiteTile } from './LoginList';
import type { VaultGate } from '../vault/hub/useVaultGate';
import { Icon } from '../icons/Icon';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { formatDuration, formatUntil, formatWhen } from '../tasks/taskFormat';
import {
  activeCookie,
  cooldownOf,
  displayName,
  expiresAt,
  isSocial,
  lastInfo,
  leftText,
  leftTone,
  loginStatus,
  nextInfo,
  notLoggedIn,
} from './loginFormat';

const NONE = '__none__';

function shortHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

// ───── 邮箱条目：网页登录账号密码直接存回邮箱账号（与「管理邮箱 → 网页登录」同一份） ─────
function MailCredentials({ item, client, withUnlock, logins, mailCand, onSave, onChanged }: {
  item: KeepLoginItem;
  client: LoginClient;
  withUnlock: VaultGate['withUnlock'];
  logins: KeepLoginCredentialCandidate[];
  mailCand: KeepLoginCredentialCandidate | null;
  onSave: (patch: Partial<KeepLoginInput>) => Promise<void>;
  onChanged: () => void;
}) {
  const [acc, setAcc] = useState<MailAccount | null | undefined>(undefined);
  const [user, setUser] = useState('');
  const [pwd, setPwd] = useState('');
  const [show, setShow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'danger' } | null>(null);
  const mailId = item.mailAccountId ?? '';

  const loadAcc = useCallback(() => {
    if (!mailId) { setAcc(null); return; }
    withUnlock(() => client.mailAccount(mailId))
      .then((a) => { setAcc(a); setUser(a?.webUsername || a?.email || ''); })
      .catch((e) => { setAcc(null); setNote({ text: errText(e), tone: 'danger' }); });
  }, [client, mailId, withUnlock]);
  useEffect(() => { setAcc(undefined); setPwd(''); setShow(false); setNote(null); loadAcc(); }, [loadAcc]);

  const viaVault = logins.find((c) => c.id === item.vaultItemId);
  const sourceSelect = logins.length > 0 && (
    <label className="cz-login-cred__row">
      <span className="cz-login-cred__k">登录凭据</span>
      <Select
        size="sm"
        aria-label="一键登录用的凭据"
        value={viaVault ? viaVault.id : NONE}
        options={[
          { value: NONE, label: '邮箱里保存的账号密码' },
          ...logins.map((c) => ({ value: c.id, label: c.username ? `隐私 · ${c.title} · ${c.username}` : `隐私 · ${c.title}` })),
        ]}
        onValueChange={(v) => void onSave({ vaultItemId: v === NONE ? '' : v })}
      />
    </label>
  );
  if (viaVault) {
    return (
      <div className="cz-login-cred">
        {sourceSelect}
        {!viaVault.hasPassword && <p className="cz-login-note is-warn">这个账号没存密码，一键登录只会填用户名。</p>}
      </div>
    );
  }
  if (acc === undefined) return <div className="ui-skeleton cz-login-cred__skel" />;
  if (!acc) return <p className="cz-login-note is-danger">找不到对应的邮箱账号{note ? `：${note.text}` : ''}</p>;

  const saved = acc.hasWebPassword;
  const userDirty = user.trim() !== (acc.webUsername || acc.email);
  const dirty = userDirty || pwd !== '';
  const submit = async (patch: Partial<MailAccountInput>, okText: string) => {
    setSaving(true);
    setNote(null);
    try {
      await withUnlock(() => client.mailUpdate(acc.id, patch));
      setPwd('');
      setShow(false);
      setNote({ text: okText, tone: 'ok' });
      loadAcc();
      onChanged();
    } catch (e) {
      setNote({ text: errText(e), tone: 'danger' });
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    const u = user.trim();
    const patch: Partial<MailAccountInput> = {};
    // 用户名等于邮箱地址或留空 = 用邮箱地址，不单独存
    if (userDirty) patch.webUsername = !u || u.toLowerCase() === acc.email.toLowerCase() ? null : u;
    if (pwd) patch.webPassword = pwd;
    void submit(patch, '已保存，加密存在邮箱账号里');
  };

  return (
    <form className="cz-login-cred" onSubmit={(e) => { e.preventDefault(); if (dirty && !saving) save(); }}>
      {sourceSelect}
      <label className="cz-login-cred__row">
        <span className="cz-login-cred__k">账号</span>
        <TextField
          size="sm"
          autoComplete="off"
          spellCheck={false}
          placeholder={acc.email}
          value={user}
          onChange={(e) => setUser(e.target.value)}
        />
      </label>
      <label className="cz-login-cred__row">
        <span className="cz-login-cred__k">密码</span>
        <TextField
          size="sm"
          type={show ? 'text' : 'password'}
          autoComplete="new-password"
          placeholder={saved ? '已保存，留空不改' : '网页登录密码（加密保存在本机）'}
          value={pwd}
          onChange={(e) => setPwd(e.target.value)}
          suffix={
            <IconButton
              size="sm"
              variant="ghost"
              aria-label={show ? '隐藏密码' : '显示密码'}
              title={show ? '隐藏密码' : '显示密码'}
              onClick={() => setShow((v) => !v)}
            >
              <Icon name={show ? 'eye-off' : 'eye'} size={13} />
            </IconButton>
          }
        />
      </label>
      <div className="cz-login-cred__row">
        <span />
        <div className="cz-login-cred__acts">
          <Button size="sm" variant="primary" type="submit" loading={saving} disabled={!dirty || saving}>保存</Button>
          {saved && (
            <Button size="sm" variant="ghost" disabled={saving} title="删除邮箱账号里保存的网页密码" onClick={() => void submit({ webPassword: null }, '已清除密码')}>
              清除密码
            </Button>
          )}
          {note && <span className={`cz-login-cred__note is-${note.tone}`} role={note.tone === 'danger' ? 'alert' : 'status'}>{note.text}</span>}
        </div>
      </div>
      {!saved && !pwd && <p className="cz-login-note is-warn">还没存密码，存好后才能一键登录。</p>}
      {mailCand === null && (
        <p className="cz-login-note is-warn">邮箱的登录页地址和这条记录的站点不一致，一键登录用不上邮箱里的密码。</p>
      )}
      <p className="cz-login-note">
        {acc.otpItemId ? <><Icon name="check" size={12} />2FA 用邮箱关联的验证码</> : '邮箱没关联 2FA；需要时在「管理邮箱 → 网页登录」里关联'}
      </p>
    </form>
  );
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

  const [revision, reload] = useState(0);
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
  }, [client, item.id, revision, withUnlock]);

  if (err) return <p className="cz-login-note is-danger">取不到隐私账号：{err}</p>;
  if (!list) return <div className="ui-skeleton cz-login-cred__skel" />;

  const logins = list.filter((c) => c.kind === 'login');
  const otps = list.filter((c) => c.kind === 'otp');
  const chosen = logins.find((c) => c.id === item.vaultItemId);
  if (item.source === 'mail') {
    return (
      <MailCredentials
        withUnlock={withUnlock}
        item={item}
        client={client}
        logins={logins}
        mailCand={list.find((c) => c.kind === 'mail') ?? null}
        onSave={onSave}
        onChanged={() => reload(n => n + 1)}
      />
    );
  }
  if (!logins.length) {
    return <p className="cz-login-note">隐私里没有 {item.siteLabel || item.expectHost} 的账号。在隐私「账号」里添加后可一键登录。</p>;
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
          aria-label="关联隐私账号"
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


function ProfileName({ id, name, rename }: { id: string; name: string; rename?: (id: string, name: string) => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const cancel = () => { setDraft(null); setError(''); };
  if (draft === null || !rename) return (
    <span className="cz-login-detail__host vh-login-name">
      <span className="vh-ellip" title={name}>{name}</span>
      {rename && <IconButton size="sm" aria-label="重命名身份" title="重命名身份" onClick={() => setDraft(name)}>
        <Icon name="pencil" size={12} />
      </IconButton>}
    </span>
  );
  return (
    <span className="vh-login-editor">
      <TextField autoFocus size="sm" aria-label="身份名称" value={draft} readOnly={saving}
        onChange={e => { setDraft(e.target.value); setError(''); }} onBlur={cancel}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key !== 'Escape' && e.key !== 'Enter') return;
          e.stopPropagation();
          e.preventDefault();
          if (e.key === 'Escape') return cancel();
          if (saving) return;
          setSaving(true);
          void rename(id, draft).then(cancel, e => setError(errText(e))).finally(() => setSaving(false));
        }} />
      {error && <span role="alert">{error}</span>}
    </span>
  );
}

export function LoginDetail({ item, now, stamp, client, withUnlock, load, onOpenUrl, profiles = [], profileLabel, renameProfile, onCreateProfile, onLocate }: {
  item: KeepLoginItem;
  now: number;
  stamp: number;
  client: LoginClient;
  withUnlock: VaultGate['withUnlock'];
  load: () => void;
  onOpenUrl: (url: string, profile: string) => void;
  profiles?: readonly BrowserProfileStatus[];
  renameProfile?: (id: string, name: string) => Promise<void>;
  profileLabel?: (id?: string | null) => string;
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
  onLocate?: (item: KeepLoginItem) => void;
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
  const changeProfile = (nextProfile: string) => {
    if (!nextProfile || nextProfile === item.profile) return;
    if (item.source === 'mail' && item.mailAccountId) {
      void act('save', async () => {
        await withUnlock(() => client.mailUpdate(item.mailAccountId!, { profile: nextProfile }));
        onLocate?.({ ...item, profile: nextProfile });
      });
      return;
    }
    void act('save', async () => {
      const saved = await withUnlock(() => client.upsert({ id: item.id, url: item.url, profile: nextProfile }));
      onLocate?.(saved);
    });
  };
  const st = loginStatus(item, now);
  const nx = nextInfo(item, now);
  const last = lastInfo(item);
  const exp = expiresAt(item);
  const cookie = activeCookie(item);
  const backoff = item.backoffUntil && item.backoffUntil > now ? item.backoffUntil : null;
  const cooldown = cooldownOf(item, now);
  const social = isSocial(item);
  const needLogin = notLoggedIn(item);
  const canLogin = item.source === 'mail' || !!item.vaultItemId;
  const blockTitle = backoff ? `风控退避到 ${formatWhen(backoff, now)}，期间不访问站点`
    : cooldown ? `站点冷却到 ${formatWhen(cooldown, now)}，期间不访问站点` : undefined;
  const blocked = !!backoff || !!cooldown;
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
            <ProfileName key={item.profile} id={item.profile} name={profileLabel?.(item.profile) ?? item.profile} rename={renameProfile} />
          </span>
        </div>
        <div className="vh-dhead__actions">
          {needLogin ? (
            <Button
              size="sm"
              variant="primary"
              title={`在内置浏览器里打开 ${item.siteLabel || item.name}，登录后自动续期`}
              onClick={() => onOpenUrl(item.url, item.profile)}
            >
              <Icon name="open-external" size={13} />登录
            </Button>
          ) : (
            <Button
              size="sm"
              variant={st.key === 'logged_out' ? 'primary' : 'neutral'}
              loading={busy === 'login'}
              disabled={!canLogin || blocked || busy === 'login'}
              title={blockTitle ?? (canLogin ? '在浏览器里打开登录页，自动填入账号、密码和 2FA' : '先在下方关联隐私账号')}
              onClick={onLogin}
            >
              <Icon name="key" size={13} />一键登录
            </Button>
          )}
          <Button size="sm" loading={busy === 'check'} disabled={blocked || needLogin} title={blockTitle ?? (needLogin ? '没登录，不访问站点' : '现在打开一次页面看登录是否还在')} onClick={onCheck}>
            <Icon name="refresh" size={13} />立即刷新
          </Button>
          {!needLogin && (
            <IconButton size="sm" variant="neutral" aria-label="在浏览器中打开" title="在浏览器中打开" onClick={() => onOpenUrl(item.url, item.profile)}>
              <Icon name="open-external" size={13} />
            </IconButton>
          )}
          <IconButton size="sm" variant="neutral" aria-label={item.enabled ? '暂停自动续期' : '恢复自动续期'} title={item.enabled ? '暂停自动续期' : '恢复自动续期'} disabled={busy === 'save'} onClick={onToggle}>
            <Icon name={item.enabled ? 'pause' : 'play'} size={13} />
          </IconButton>
          {!social && (
            <ConfirmActionButton
              icon="trash"
              label="删除"
              confirmText={`不再维护「${displayName(item)}」？`}
              note={item.source === 'mail' ? '邮箱账号关掉「保持登录」才不会再同步回来；浏览器里的登录不受影响' : '只删除这条记录，浏览器里的登录不受影响'}
              requireConfirm
              onConfirm={onRemove}
            />
          )}
        </div>
      </div>
      {msg && <p className={`cz-login-detail__msg is-${msg.tone}`} role={msg.tone === 'danger' ? 'alert' : 'status'}>{msg.text}</p>}

      <div className="vh-login-content">
        {needLogin && (
          <p className="cz-login-banner">还没在内置浏览器里登录{item.siteLabel || item.name}。没登录时不会访问这个站点；登录后按登录 cookie 的到期时间自动续期。</p>
        )}
        {cooldown && (
          <p className="cz-login-banner is-warn">站点冷却中，{formatUntil(cooldown, now).replace('即将运行', '马上')}恢复；期间续期和视频解析都不访问这个站点。</p>
        )}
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

        {!social && (
          <>
            <h3 className="cz-login-detail__h">浏览器身份</h3>
            <div className="cz-login-cred">
              <div className="cz-login-cred__row">
                <span className="cz-login-cred__k">所属身份</span>
                <BrowserProfilePicker
                  value={item.profile}
                  onChange={changeProfile}
                  profiles={profiles}
                  onCreateProfile={onCreateProfile}
                  disabled={busy === 'save'}
                  suggestedName={[item.siteLabel || shortHost(item.url).split('.')[0], item.account?.split('@')[0]].filter(Boolean).join('-')}
                />
              </div>
            </div>
          </>
        )}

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
