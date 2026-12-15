import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import type { BrowserProfileStatus, KeepLoginCredentialCandidate, KeepLoginGroup, KeepLoginInput, KeepLoginItem, MailAccount, MailAccountInput, ScheduleRunRecord } from '@cosyee/shared';
import { Button, IconButton, Select, StatusDot, TextField } from '../kit';
import { errText, type LoginClient } from './loginClient';
import { GroupNameField, groupNameError, newGroupId, SiteTile } from './LoginList';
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
  migrateSiteKey,
  moveSite,
  nextInfo,
  notLoggedIn,
  OTHER_GROUP,
  siteKey,
  siteProfiles,
  urlLock,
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


function ProfileNote({ name, note, save }: {
  name: string;
  note: string;
  save: (note: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const cancel = () => { setDraft(null); setError(''); };
  if (draft === null) return (
    <Button className="cz-login-id__note" size="sm" variant="ghost" title={note || '添加备注'}
      aria-label={`编辑 ${name} 的备注`} onClick={() => setDraft(note)}>
      <span className="vh-ellip">{note || '添加备注'}</span>
      <Icon name="pencil" size={12} />
    </Button>
  );
  return (
    <form className="cz-login-ids__new" onSubmit={e => {
      e.preventDefault();
      if (saving) return;
      if (draft.trim() === note) return cancel();
      setSaving(true);
      void save(draft.trim()).then(cancel, e => setError(errText(e))).finally(() => setSaving(false));
    }}>
      <TextField autoFocus size="sm" aria-label={`${name} 的备注`} placeholder="本站备注" value={draft}
        maxLength={80} readOnly={saving} onChange={e => { setDraft(e.target.value); setError(''); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          if (!saving) cancel();
        }} />
      <Button size="sm" variant="primary" type="submit" loading={saving} disabled={saving}>保存</Button>
      <Button size="sm" variant="ghost" type="button" disabled={saving} onClick={cancel}>取消</Button>
      {error && <span className="cz-login-title-edit__err" role="alert">{error}</span>}
    </form>
  );
}

const NEW_GROUP = '__new__';

function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.toLowerCase() : null;
  } catch { return null; }
}
const bareHost = (h: string) => h.replace(/^www\./, '');

// ───── 标题：名称 + 网址编辑 ─────
function TitleEditor({ item, lock, onSave, onCancel }: {
  item: KeepLoginItem;
  lock: string | null;
  onSave: (name: string, url: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(displayName(item));
  const [url, setUrl] = useState(item.url);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const submit = () => {
    if (saving) return;
    setSaving(true);
    setError('');
    void onSave(name, url).then(onCancel, e => setError(errText(e))).finally(() => setSaving(false));
  };
  const keys = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
  };
  return (
    <form className="cz-login-title-edit" onSubmit={e => { e.preventDefault(); submit(); }}>
      <TextField autoFocus size="sm" aria-label="名称" placeholder={displayName({ ...item, alias: undefined })}
        value={name} readOnly={saving} maxLength={60} onChange={e => setName(e.target.value)} onKeyDown={keys} />
      <span title={lock ?? undefined}>
        <TextField size="sm" aria-label="网址" value={url} readOnly={saving} disabled={!!lock} spellCheck={false}
          onChange={e => setUrl(e.target.value)} onKeyDown={keys} />
      </span>
      <div className="cz-login-title-edit__acts">
        <Button size="sm" variant="primary" type="submit" loading={saving} disabled={saving}>保存</Button>
        <Button size="sm" variant="ghost" type="button" disabled={saving} onClick={onCancel}>取消</Button>
        {lock && !error && <span className="cz-login-title-edit__hint">{lock}</span>}
        {error && <span className="cz-login-title-edit__err" role="alert">{error}</span>}
      </div>
    </form>
  );
}

// ───── 状态行里的「分组」下拉 ─────
function GroupSelect({ item, groups, saveGroups }: {
  item: KeepLoginItem;
  groups: readonly KeepLoginGroup[];
  saveGroups: (next: KeepLoginGroup[]) => Promise<void>;
}) {
  const key = siteKey(item);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const cur = groups.find(g => g.sites.includes(key))?.id ?? OTHER_GROUP;
  if (creating) {
    return (
      <GroupNameField label="新分组名称" onCancel={() => setCreating(false)}
        onSubmit={async name => {
          const bad = groupNameError(groups, name);
          if (bad) throw new Error(bad);
          const id = newGroupId();
          await saveGroups(moveSite([...groups, { id, name, sites: [] }], key, id));
        }} />
    );
  }
  return (
    <span className="cz-login-detail__group">
      <Select size="sm" aria-label="分组" value={cur}
        options={[
          ...groups.map(g => ({ value: g.id, label: g.name })),
          { value: OTHER_GROUP, label: '其他' },
          ...(groups.length < 30 ? [{ value: NEW_GROUP, label: '新建分组…' }] : []),
        ]}
        onValueChange={v => {
          setError('');
          if (v === NEW_GROUP) return setCreating(true);
          if (v !== cur) void saveGroups(moveSite([...groups], key, v)).catch(e => setError(errText(e)));
        }} />
      {error && <span role="alert">{error}</span>}
    </span>
  );
}

function ProfileLogin({ options, suggested, busy, create, onLogin }: {
  options: { value: string; label: string }[];
  suggested: string;
  busy: boolean;
  create?: (name: string) => Promise<BrowserProfileStatus>;
  onLogin: (id: string) => void;
}) {
  const [name, setName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (name === null || !create) {
    const prompt = '用其他 Profile 登录';
    return (
      <Select size="sm" aria-label={prompt} placeholder={prompt} value="" disabled={busy}
        options={create ? [...options, { value: 'new', label: '新建 Profile' }] : options}
        onValueChange={value => {
          if (value === 'new') setName(suggested);
          else onLogin(value.slice('profile:'.length));
        }} />
    );
  }
  const submit = () => {
    if (saving || !name.trim()) return;
    setSaving(true);
    setError('');
    void create(name.trim()).then(p => { setName(null); onLogin(p.id); }, e => setError(errText(e))).finally(() => setSaving(false));
  };
  return (
    <form className="cz-login-ids__new" onSubmit={e => { e.preventDefault(); submit(); }}>
      <TextField autoFocus size="sm" aria-label="新浏览器身份名称" maxLength={32} placeholder="身份名称，例如：B站-小号" value={name} readOnly={saving}
        onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setName(null); } }} />
      <Button size="sm" variant="primary" type="submit" loading={saving} disabled={saving || !name.trim()}>创建并登录</Button>
      <Button size="sm" variant="ghost" type="button" disabled={saving} onClick={() => setName(null)}>取消</Button>
      {error && <span className="cz-login-title-edit__err" role="alert">{error}</span>}
    </form>
  );
}

function ProfilesCard({ item, items, now, profiles, profileLabel, saveNote, onCreateProfile, onSelect, onOpenUrl, onLoginWith, busy }: {
  item: KeepLoginItem;
  items: readonly KeepLoginItem[];
  now: number;
  profiles: readonly string[];
  profileLabel?: (id?: string | null) => string;
  saveNote: (id: string, note: string) => Promise<void>;
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
  onSelect?: (id: string) => void;
  onOpenUrl: (url: string, profile: string) => void;
  onLoginWith: (profile: string, existing?: KeepLoginItem) => void;
  busy: boolean;
}) {
  const { loggedIn, byProfile } = siteProfiles(item, items, now);
  const used = new Set(loggedIn.map(i => i.profile));
  const label = (id: string) => profileLabel?.(id) ?? id;
  const options = profiles.filter(id => !used.has(id)).map(id => {
    const note = byProfile.get(id)?.profileNote;
    return { value: 'profile:' + id, label: note ? `${label(id)} · ${note}` : label(id) };
  });
  const suggested = [item.siteLabel || shortHost(item.url).split('.')[0], '小号'].join('-');
  return (
    <div className="cz-login-ids">
      {loggedIn.length > 0 && <ul>
        {loggedIn.map(it => {
          const st = loginStatus(it, now);
          const cur = it.id === item.id;
          const name = label(it.profile);
          const left = leftText(it, now);
          return (
            <li key={it.id} className={`cz-login-id${cur ? ' is-cur' : ''}`}>
              {!cur && onSelect && (
                <button type="button" className="cz-login-id__hit" aria-label={`查看 ${name} 的登录态`} onClick={() => onSelect(it.id)} />
              )}
              <StatusDot tone={st.tone} />
              <span className="cz-login-id__name vh-ellip" title={name}>{name}</span>
              <ProfileNote name={name} note={it.profileNote ?? ''} save={note => saveNote(it.id, note)} />
              <span className={`cz-login-id__st is-${st.tone}`}>{st.label}</span>
              {left !== '—' && <span className={`cz-login-id__left is-${leftTone(it, now)}`}>{left}</span>}
              <Button size="sm" variant="ghost" className="cz-login-id__act"
                title={`用「${name}」在内置浏览器里打开`} onClick={() => onOpenUrl(it.url, it.profile)}>打开</Button>
            </li>
          );
        })}
      </ul>}
      <div className="cz-login-ids__more">
        <ProfileLogin options={options} suggested={suggested} busy={busy} create={onCreateProfile}
          onLogin={id => onLoginWith(id, byProfile.get(id))} />
      </div>
    </div>
  );
}

export function LoginDetail({ item, now, stamp, client, withUnlock, load, onOpenUrl, profiles = [], profileLabel, onCreateProfile, onLocate,
  row = [], items = [], siteGroups = [], saveGroups, onSelect }: {
  item: KeepLoginItem;
  now: number;
  stamp: number;
  client: LoginClient;
  withUnlock: VaultGate['withUnlock'];
  load: () => void;
  onOpenUrl: (url: string, profile: string) => void;
  profiles?: readonly string[];
  profileLabel?: (id?: string | null) => string;
  onCreateProfile?: (name: string) => Promise<BrowserProfileStatus>;
  onLocate?: (item: KeepLoginItem) => void;
  /** 同站点同账号在各身份下的条目（含当前条目） */
  row?: readonly KeepLoginItem[];
  items?: readonly KeepLoginItem[];
  siteGroups?: readonly KeepLoginGroup[];
  saveGroups?: (next: KeepLoginGroup[]) => Promise<void>;
  onSelect?: (id: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; tone: 'ok' | 'danger' } | null>(null);
  const [editing, setEditing] = useState(false);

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
  const lock = urlLock(item);
  const sameRow = row.length ? row : [item];

  // 名称写到同一行的全部身份条目；网址只改可编辑的条目，撞上同身份已有的登录态就拦下
  const saveTitle = async (rawName: string, rawUrl: string) => {
    const name = rawName.trim();
    const auto = displayName({ ...item, alias: undefined });
    const alias = name && name !== auto ? name : '';
    const url = rawUrl.trim();
    const urlChanged = !lock && url !== item.url;
    const host = urlChanged ? hostOf(url) : null;
    if (urlChanged && !host) throw new Error('网址要以 http:// 或 https:// 开头');
    const movers = urlChanged ? sameRow.filter(it => !urlLock(it)) : [];
    for (const it of movers) {
      const clash = items.find(o => !movers.includes(o) && o.profile === it.profile
        && bareHost(o.expectHost) === bareHost(host!) && (o.account ?? '').toLowerCase() === (it.account ?? '').toLowerCase());
      if (clash) throw new Error(`「${profileLabel?.(it.profile) ?? it.profile}」下已经有 ${displayName(clash)} 的登录态`);
    }
    await withUnlock(async () => {
      for (const it of sameRow) {
        const move = movers.includes(it);
        const renameHost = move && !alias && it.name === it.expectHost;
        if ((it.alias ?? '') === alias && !move) continue;
        await client.upsert({
          id: it.id, url: move ? url : it.url, profile: it.profile, alias,
          ...(renameHost ? { name: host! } : {}),
        });
      }
    });
    if (urlChanged && saveGroups) {
      const oldKey = siteKey(item);
      const newKey = 'host:' + host;
      const g = siteGroups.find(x => x.sites.includes(oldKey));
      if (g && !siteGroups.some(x => x.sites.includes(newKey))) {
        const stillUsed = items.some(o => !movers.includes(o) && siteKey(o) === oldKey);
        await saveGroups(stillUsed ? moveSite([...siteGroups], newKey, g.id) : migrateSiteKey([...siteGroups], oldKey, newKey));
      }
    }
    load();
  };

  // 优先打开已有记录，避免重写另一账号的信息。
  const loginWith = (profile: string, existing?: KeepLoginItem) => void act('id', async () => {
    if (existing) {
      onOpenUrl(existing.url, profile);
      onLocate?.(existing);
      return;
    }
    if (isSocial(item)) {
      const list = await client.list();
      const hit = list.find(i => i.id === `social_${profile}_${item.platform}`)
        ?? list.find(i => isSocial(i) && i.platform === item.platform && i.profile === profile);
      onOpenUrl(hit?.url ?? item.url, profile);
      if (hit) onLocate?.(hit);
      return;
    }
    const saved = await withUnlock(() => client.upsert({
      url: item.url, profile, account: item.account, name: item.name, ...(item.alias ? { alias: item.alias } : {}),
    }));
    onOpenUrl(saved.url, profile);
    onLocate?.(saved);
  });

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
      <div className={`vh-dhead${editing ? ' is-editing' : ''}`}>
        <SiteTile item={item} size="lg" />
        <div className="vh-dhead__text">
          {editing ? (
            <TitleEditor item={item} lock={lock} onSave={saveTitle} onCancel={() => setEditing(false)} />
          ) : (
            <h2 className="cz-login-title">
              <span>{displayName(item)}</span>
              <IconButton size="sm" variant="ghost" aria-label="编辑名称和网址" title="编辑名称和网址" onClick={() => setEditing(true)}>
                <Icon name="pencil" size={13} />
              </IconButton>
            </h2>
          )}
          <span className={`cz-login-detail__state is-${st.tone}`}>
            <StatusDot tone={st.tone} />{st.label}
            <span className="cz-login-detail__host">{shortHost(item.url)}</span>
            {saveGroups && <GroupSelect key={siteKey(item)} item={item} groups={siteGroups} saveGroups={saveGroups} />}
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

        <h3 className="cz-login-detail__h">浏览器身份</h3>
        <ProfilesCard item={item} items={items} now={now} profiles={profiles} profileLabel={profileLabel}
          saveNote={async (id, note) => { await withUnlock(() => client.saveProfileNote(id, note)); load(); }}
          onCreateProfile={onCreateProfile} onSelect={onSelect} onOpenUrl={onOpenUrl} onLoginWith={loginWith} busy={busy === 'id'} />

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
