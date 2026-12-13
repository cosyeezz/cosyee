// 工具箱「登录态」：居中模态，左列表（每个账号一行：状态点 + 站点 · 账号 + 剩余时间 + 下次刷新）、右详情
// （三张数字卡、一键登录凭据、登录 cookie 表、刷新记录、操作）；≤600px 只显示一栏，选中进详情。
// 后台续期只读访问、不填密码；一键登录只在用户点按钮时走服务端分步登录器。排期是定时任务里的
// browser.keepLogin.refresh:<id>，暂停 / 立即刷新与定时任务面板是同一件事。
// 数据经 LoginClient 取（默认走 api.keepLogin*），收到 browser.login.changed 或断线重连时重新拉取；dev 预览页注入假 client。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  KeepLoginCredentialCandidate,
  KeepLoginInput,
  KeepLoginItem,
  KeepLoginLoginResult,
  ScheduleRunRecord,
} from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { defaultVaultMemoClient, isVaultLockedError, type VaultMemoClient } from '../../core/vault/memoClient';
import { Icon } from '../icons/Icon';
import { Button, Dialog, IconButton, SegmentedControl, Select, StatusDot, TextField } from '../kit';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { useMediaQuery } from '../layout/useMediaQuery';
import { formatDuration, formatUntil, formatWhen } from '../tasks/taskFormat';
import { UnlockDialog } from '../vault/memo/UnlockDialog';
import {
  activeCookie,
  displayName,
  expiresAt,
  lastInfo,
  leftText,
  leftTone,
  listSub,
  loginStatus,
  nextInfo,
  refreshJobId,
  sortItems,
  summarize,
} from './loginFormat';
import './LoginPanel.css';

export interface LoginClient {
  list(): Promise<KeepLoginItem[]>;
  upsert(input: KeepLoginInput): Promise<KeepLoginItem>;
  remove(id: string): Promise<unknown>;
  /** 立即刷新（只读访问一次） */
  check(id: string): Promise<KeepLoginItem>;
  /** 一键登录（服务端在可见标签里分步填入账号、密码、2FA） */
  login(id: string): Promise<KeepLoginLoginResult>;
  /** 可关联的保险箱凭据（只有标题、用户名和标记，不含任何密文） */
  candidates(id: string): Promise<KeepLoginCredentialCandidate[]>;
  /** 定时任务里这条账号的执行记录 */
  history(id: string): Promise<ScheduleRunRecord[]>;
  /** 保险箱解锁（锁定时一键登录 / 读凭据会先弹解锁框） */
  vault: Pick<VaultMemoClient, 'unlock'>;
  subscribe?(onChange: () => void): () => void;
}

const defaultClient: LoginClient = {
  list: async () => (await api.keepLoginList()).items ?? [],
  upsert: (i) => api.keepLoginUpsert(i),
  remove: (id) => api.keepLoginDelete(id),
  check: (id) => api.keepLoginCheck(id),
  login: (id) => api.keepLoginLogin(id),
  candidates: (id) => api.keepLoginCandidates(id),
  history: (id) => api.scheduleInternalHistory(refreshJobId(id)),
  vault: defaultVaultMemoClient,
  subscribe: (onChange) => {
    const off1 = socket.on((m) => { if (m.t === 'browser.login.changed' || m.t === 'schedule.changed') onChange(); });
    const off2 = socket.onReconnect(onChange);
    return () => { off1(); off2(); };
  },
};

export interface LoginPanelProps {
  open: boolean;
  onClose: () => void;
  /** 在内置浏览器里打开（按条目所属身份） */
  onOpenUrl?: (url: string, profile: string) => void;
  client?: LoginClient;
  /** 预览页用：初始选中 */
  initialId?: string;
}

const TRIGGERS = 'cosyee-titlebar, [data-toolbox-trigger], .cz-shell__expand';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const NONE = '__none__';

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

function shortHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

// ───── 一键登录凭据 ─────
function Credentials({ item, client, withUnlock, onSave }: {
  item: KeepLoginItem;
  client: LoginClient;
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
  onSave: (patch: Partial<KeepLoginInput>) => Promise<void>;
}) {
  const [list, setList] = useState<KeepLoginCredentialCandidate[] | null>(null);
  const [locked, setLocked] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback((unlock: boolean) => {
    setErr(null);
    const run = () => client.candidates(item.id);
    (unlock ? withUnlock(run) : run())
      .then((l) => { setList(l); setLocked(false); })
      .catch((e) => { if (isVaultLockedError(e)) setLocked(true); else setErr(errText(e)); });
  }, [client, item.id, withUnlock]);
  useEffect(() => { setList(null); setLocked(false); load(false); }, [load]);

  if (item.source === 'mail') {
    return <p className="cz-login-note">用邮箱账号里保存的网页密码和 2FA 登录。</p>;
  }
  if (locked) {
    return (
      <p className="cz-login-note">
        保险箱已锁定，解锁后才能选择账号。
        <Button size="sm" variant="ghost" onClick={() => load(true)}><Icon name="lock" size={13} />解锁</Button>
      </p>
    );
  }
  if (err) return <p className="cz-login-note is-danger">取不到保险箱账号：{err}</p>;
  if (!list) return <div className="ui-skeleton cz-login-cred__skel" />;

  const logins = list.filter((c) => c.kind === 'login');
  const otps = list.filter((c) => c.kind === 'otp');
  const chosen = logins.find((c) => c.id === item.vaultItemId);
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

// ───── 添加账号 ─────
function AddDialog({ onSubmit, onClose }: { onSubmit: (input: KeepLoginInput) => Promise<void>; onClose: () => void }) {
  const [url, setUrl] = useState('');
  const [account, setAccount] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const valid = /^https?:\/\/\S+$/i.test(url.trim());
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onSubmit({ url: url.trim(), account: account.trim() || undefined, name: name.trim() || undefined });
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="添加账号"
      size="md"
      dismiss="form"
      busy={busy}
      onClose={onClose}
      scrimClassName="cz-login-dialog-scrim"
      footer={
        <>
          {err && <span className="cz-login-form__err" role="alert">{err}</span>}
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" size="sm" loading={busy} disabled={!valid} onClick={() => void submit()}>添加并检查</Button>
        </>
      }
    >
      <form className="cz-login-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">网址</span>
          <TextField data-autofocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mail.google.com/" inputMode="url" />
          <span className="cz-login-form__hint">登录后能直接看到的页面，例如收件箱、控制台首页。</span>
        </label>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">账号（可选）</span>
          <TextField value={account} onChange={(e) => setAccount(e.target.value)} placeholder="留空时从页面标题识别邮箱" />
        </label>
        <label className="ui-field cz-login-form__field">
          <span className="cz-login-form__label">名称（可选）</span>
          <TextField value={name} onChange={(e) => setName(e.target.value)} placeholder="默认用站点名" />
        </label>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export default function LoginPanel({ open, onClose, onOpenUrl, client = defaultClient, initialId }: LoginPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 140);
  const narrow = useMediaQuery('(max-width: 600px)');
  const now = useNow(1000);

  const [items, setItems] = useState<KeepLoginItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [profile, setProfile] = useState<string>('');
  const [selId, setSelId] = useState<string | null>(initialId ?? null);
  const [detailOpen, setDetailOpen] = useState(!!initialId);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; tone: 'ok' | 'danger' } | null>(null);
  const [stamp, setStamp] = useState(0);
  const [unlockAsk, setUnlockAsk] = useState<{ resolve: () => void; reject: (e: Error) => void } | null>(null);

  const modal = adding || !!unlockAsk;
  useFocusTrap(panelRef, open && !leaving && !modal);
  useDismiss(open && !leaving && !modal, panelRef, onClose, { ignore: TRIGGERS });

  const load = useCallback(() => {
    client.list()
      .then((l) => { setItems(l); setErr(null); setStamp((s) => s + 1); })
      .catch((e) => setErr(errText(e)));
  }, [client]);

  useEffect(() => {
    if (!open) return;
    load();
    return client.subscribe?.(load);
  }, [open, client, load]);

  const withUnlock = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (!isVaultLockedError(e)) throw e;
      await new Promise<void>((resolve, reject) => setUnlockAsk({ resolve, reject }));
      return fn();
    }
  }, []);

  const profiles = useMemo(() => [...new Set((items ?? []).map((i) => i.profile))].sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b))), [items]);
  const curProfile = profiles.includes(profile) ? profile : profiles[0] ?? 'default';
  const visible = useMemo(
    () => sortItems((items ?? []).filter((i) => profiles.length <= 1 || i.profile === curProfile), now),
    // 排序只在列表或身份变化时重算，倒计时每秒走不重排
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, curProfile, profiles.length],
  );
  const selected = visible.find((i) => i.id === selId) ?? null;

  useEffect(() => {
    if (!items) return;
    if (!selId || !visible.some((i) => i.id === selId)) setSelId(visible[0]?.id ?? null);
  }, [items, visible, selId]);
  useEffect(() => { setMsg(null); }, [selId]);

  const act = async (key: string, fn: () => Promise<unknown>, okText?: string) => {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      if (okText) setMsg({ text: okText, tone: 'ok' });
      load();
    } catch (e) {
      if (!(e instanceof Error && e.message === '已取消解锁')) setMsg({ text: errText(e), tone: 'danger' });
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

  if (!mounted) return null;

  const sum = summarize(items ?? [], now);
  const showList = !narrow || !detailOpen;
  const showDetail = !narrow || detailOpen;

  return createPortal(
    <div className={`cz-login-scrim${leaving ? ' is-leaving' : ''}`}>
      <div ref={panelRef} className={`cz-login${leaving ? ' is-leaving' : ''}`} role="dialog" aria-modal="true" aria-label="登录态" {...inertLeaving(leaving)}>
        <header className="cz-login-head">
          <span className="cz-login-head__ic"><Icon name="key" size={17} /></span>
          <div className="cz-login-head__info">
            <div className="cz-login-head__title">登录态</div>
            <div className="cz-login-head__sub">
              {items?.length ? (
                <>
                  <span>{sum.ok} 正常</span>
                  {sum.loggedOut > 0 && <span className="is-danger">{sum.loggedOut} 需登录</span>}
                  {sum.soon > 0 && <span className="is-warn">{sum.soon} 即将到期</span>}
                  {sum.risk > 0 && <span className="is-warn">{sum.risk} 风控退避</span>}
                </>
              ) : '内置浏览器里的账号，到期前 10 分钟自动续期'}
            </div>
          </div>
          {profiles.length > 1 && (
            <SegmentedControl
              size="sm"
              className="cz-login-head__profiles"
              aria-label="浏览器身份"
              value={curProfile}
              onChange={setProfile}
              items={profiles.map((p) => ({ value: p, label: p === 'default' ? '默认身份' : p }))}
            />
          )}
          <IconButton onClick={onClose} title="关闭" aria-label="关闭登录态"><Icon name="close" size={16} /></IconButton>
        </header>

        {err && !items ? (
          <div className="cz-login-body is-single">
            <div className="cz-login-empty">
              <p className="cz-login-empty__title">取不到登录态列表</p>
              <p className="cz-login-empty__desc">{err}</p>
              <Button onClick={load}><Icon name="refresh" size={14} />重试</Button>
            </div>
          </div>
        ) : items && !items.length ? (
          <div className="cz-login-body is-single">
            <div className="cz-login-empty">
              <span className="cz-login-empty__ic"><Icon name="key" size={22} /></span>
              <p className="cz-login-empty__title">还没有维护的账号</p>
              <p className="cz-login-empty__desc">添加一个登录后才能看到的网址，按登录 cookie 的到期时间自动续期；后台只打开页面看一眼，不会输入密码。邮箱账号开了「保持登录」会自动出现在这里。</p>
              <Button variant="primary" onClick={() => setAdding(true)}><Icon name="plus" size={14} />添加账号</Button>
            </div>
          </div>
        ) : (
          <div className="cz-login-body">
            {showList && (
              <aside className="cz-login-list">
                <div className="cz-login-list__top">
                  <Button size="sm" onClick={() => setAdding(true)}><Icon name="plus" size={13} />添加账号</Button>
                </div>
                <ul className="cz-login-list__items" aria-label="账号列表">
                  {!items && [0, 1, 2].map((i) => <li key={i} className="ui-skeleton cz-login-list__skel" />)}
                  {visible.map((it) => {
                    const st = loginStatus(it, now);
                    return (
                      <li key={it.id}>
                        <button
                          type="button"
                          className={`cz-login-item${it.id === selId ? ' is-selected' : ''}${!it.enabled ? ' is-off' : ''}`}
                          aria-current={it.id === selId || undefined}
                          onClick={() => { setSelId(it.id); if (narrow) setDetailOpen(true); }}
                        >
                          <StatusDot tone={st.tone} title={st.label} className={st.key === 'logged_out' ? 'cz-login-dot--pulse' : undefined} />
                          <span className="cz-login-item__main">
                            <span className="cz-login-item__name">{displayName(it)}</span>
                            <span className="cz-login-item__sub">
                              {listSub(it, now, (ts) => formatUntil(ts, now).replace('即将运行', '马上'))}
                            </span>
                          </span>
                          <span className={`cz-login-item__left is-${leftTone(it, now)}`}>{leftText(it, now)}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </aside>
            )}
            {showDetail && selected && (
              <Detail
                item={selected}
                now={now}
                narrow={narrow}
                busy={busy}
                msg={msg}
                stamp={stamp}
                client={client}
                withUnlock={withUnlock}
                onBack={() => setDetailOpen(false)}
                onOpenUrl={onOpenUrl}
                onLogin={() => void oneClickLogin(selected)}
                onCheck={() => void act('check', () => client.check(selected.id))}
                onToggle={() => void save(selected, { enabled: !selected.enabled })}
                onRemove={() => void act('del', () => client.remove(selected.id))}
                onSave={(patch) => save(selected, patch)}
              />
            )}
          </div>
        )}
      </div>
      {adding && (
        <AddDialog
          onClose={() => setAdding(false)}
          onSubmit={async (input) => {
            const saved = await client.upsert(input);
            setAdding(false);
            setSelId(saved.id);
            if (saved.profile) setProfile(saved.profile);
            if (narrow) setDetailOpen(true);
            load();
            void client.check(saved.id).then(load, load);
          }}
        />
      )}
      {unlockAsk && (
        <UnlockDialog
          client={client.vault}
          onUnlocked={() => { unlockAsk.resolve(); setUnlockAsk(null); }}
          onCancel={() => { unlockAsk.reject(new Error('已取消解锁')); setUnlockAsk(null); }}
        />
      )}
    </div>,
    document.body,
  );
}

interface DetailProps {
  item: KeepLoginItem;
  now: number;
  narrow: boolean;
  busy: string | null;
  msg: { text: string; tone: 'ok' | 'danger' } | null;
  stamp: number;
  client: LoginClient;
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
  onBack(): void;
  onOpenUrl?: (url: string, profile: string) => void;
  onLogin(): void;
  onCheck(): void;
  onToggle(): void;
  onRemove(): void;
  onSave(patch: Partial<KeepLoginInput>): Promise<void>;
}

function Detail({ item, now, narrow, busy, msg, stamp, client, withUnlock, onBack, onOpenUrl, onLogin, onCheck, onToggle, onRemove, onSave }: DetailProps) {
  const st = loginStatus(item, now);
  const nx = nextInfo(item, now);
  const last = lastInfo(item);
  const exp = expiresAt(item);
  const cookie = activeCookie(item);
  const backoff = item.backoffUntil && item.backoffUntil > now ? item.backoffUntil : null;
  const canLogin = item.source === 'mail' || !!item.vaultItemId;
  const blockTitle = backoff ? `风控退避到 ${formatWhen(backoff, now)}，期间不访问站点` : undefined;
  const cookies = [...(item.cookies ?? [])].sort((a, b) =>
    (a.name === cookie?.name ? -1 : b.name === cookie?.name ? 1 : 0) || (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));

  return (
    <section className="cz-login-detail" aria-label={displayName(item)}>
      <div className="cz-login-detail__head">
        {narrow && (
          <IconButton size="sm" aria-label="返回列表" title="返回" onClick={onBack}><Icon name="chevron-left" size={14} /></IconButton>
        )}
        <div className="cz-login-detail__titles">
          <h2 className="cz-login-detail__name">{displayName(item)}</h2>
          <span className={`cz-login-detail__state is-${st.tone}`}>
            <StatusDot tone={st.tone} />{st.label}
            <span className="cz-login-detail__host">{shortHost(item.url)}</span>
          </span>
        </div>
        <div className="cz-login-detail__acts">
          <Button
            size="sm"
            variant={st.key === 'logged_out' ? 'primary' : 'neutral'}
            loading={busy === 'login'}
            disabled={!canLogin || !!backoff || busy === 'login'}
            title={blockTitle ?? (canLogin ? '在浏览器里打开登录页，自动填入账号、密码和 2FA' : '先在下方关联保险箱账号')}
            onClick={onLogin}
          >
            <Icon name="key" size={13} />一键登录
          </Button>
          <Button size="sm" loading={busy === 'check'} disabled={!!backoff} title={blockTitle ?? '现在打开一次页面看登录是否还在'} onClick={onCheck}>
            <Icon name="refresh" size={13} />立即刷新
          </Button>
          {onOpenUrl && (
            <IconButton size="sm" variant="neutral" aria-label="在浏览器中打开" title="在浏览器中打开" onClick={() => onOpenUrl(item.url, item.profile)}>
              <Icon name="open-external" size={13} />
            </IconButton>
          )}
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

      <div className="cz-login-detail__scroll">
        <div className="cz-login-kpis">
          <div className={`cz-login-kpi is-main is-${leftTone(item, now)}`}>
            <span className="cz-login-kpi__l">剩余时间</span>
            <span className="cz-login-kpi__n">{leftText(item, now)}</span>
            <span className="cz-login-kpi__s">
              {exp != null ? `${formatWhen(exp, now)} 到期` : item.expiryKind === 'session' ? '关闭浏览器即失效，每天例行检查' : '还没检查过'}
            </span>
          </div>
          <div className={`cz-login-kpi${nx.late ? ' is-warn' : ''}`}>
            <span className="cz-login-kpi__l">下次自动刷新</span>
            <span className="cz-login-kpi__n">{nx.at != null ? formatWhen(nx.at, now) : '—'}</span>
            <span className="cz-login-kpi__s" title={nx.reason}>{nx.reason}</span>
          </div>
          <div className={`cz-login-kpi is-${last.tone}`}>
            <span className="cz-login-kpi__l">上次刷新</span>
            <span className="cz-login-kpi__n">{last.at != null ? formatWhen(last.at, now) : '—'}</span>
            <span className="cz-login-kpi__s" title={last.text}>{last.text}</span>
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
