import { loginStatus } from '../login/loginFormat';
import { defaultClient as loginClient } from '../login/loginClient';
import { locateLogin } from '../login/RuleButton';
// 邮箱账号管理：按服务商分组折叠的账号列表（凭据快捷操作 + 保持登录状态点 + 更多菜单）
// + 添加 / 编辑表单（预设、接入指引、应用密码、服务器、网页登录凭据区），保存前先测连接。
// Outlook（authType oauth-ms）不填密码：设备码登录 → 显示验证网址和代码（可复制）→ 轮询登录任务 → 成功后自动添加。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KeepLoginItem,
  MailAccount,
  MailAccountInput,
  MailAuthType,
  MailOAuthStart,
  MailPreset,
  MailRevealField,
} from '@cosyee/shared';
import { copyText } from '../../core/browser';
import { formatTotpCode } from '../../core/twofa/totp';
import { Fold, useFoldOpen } from '../context/Fold';
import '../context/styles/section-fold.css';
import { Icon } from '../icons/Icon';
import { ServiceIcon } from '../icons/ServiceIcon';
import { mailboxHost } from '../icons/serviceNames';
import {
  Badge,
  Button,
  Dialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Select,
  Switch,
  TextField,
  type SelectOption,
} from '../kit';
import { SecretField } from '../kit/SecretField';
import { CountdownRing } from '../twofa/CountdownRing';
import { CopyButton } from './MailCopy';
import { presetForEmail } from './mailFormat';
import { groupMailAccounts, type MailAccountGroup } from './mailGroup';
import type { MailClient } from './mailClient';
import { BrowserProfilePicker, useBrowserProfiles } from '../browser/useBrowserProfiles';
import type { VaultGate } from '../vault/hub/useVaultGate';
import { useAccountOtp, type TwoFaCodeFetcher } from './useAccountOtp';
import { MailRoutingSection } from './routing/MailRoutingSection';
import { MailMark } from './routing/RoutingGlyphs';
import type { MailData } from './useMailData';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));


const SECURITY_HINT = '密码和凭据只加密保存在这台电脑；AI 读不到；邮件只读，不会代你发信。';

interface TwoFaOption {
  id: string;
  issuer: string;
  account: string;
}

interface Draft {
  preset: string;
  email: string;
  password: string;
  label: string;
  host: string;
  port: string;
  secure: boolean;
  webPassword: string;
  clearWebPassword: boolean;
  webLoginUrl: string;
  /** 网页登录用户名；留空 = 用邮箱地址 */
  webUsername: string;
  otpItemId: string;
  auxEmails: string[];
  recoveryEmail: string;
  recoveryCodes: string;
  clearRecoveryCodes: boolean;
  keepLogin: boolean;
  profile: string;
}

const authOf = (p: MailPreset | undefined): MailAuthType => p?.authType ?? 'password';
const OAUTH_POLL_MS = 2000;

type OAuthFlow =
  | { phase: 'starting' }
  | { phase: 'waiting'; start: MailOAuthStart; deadline: number }
  | { phase: 'saving' }
  | { phase: 'error'; message: string };

/** 指引里的链接：打开 + 复制 */
function GuideLink({ url }: { url: string }) {
  return (
    <span className="cz-mail-guide__link">
      <a className="ui-link cz-mail-guide__url" href={url} target="_blank" rel="noreferrer" title={url}>{url.replace(/^https?:\/\//, '')}</a>
      <CopyButton value={url} what="链接" iconOnly />
    </span>
  );
}

/** 保持登录状态点：正常 / 需登录 / 风控 / 未检查 */
function KeepLoginDot({ item }: { item?: KeepLoginItem }) {
  if (!item) return null;
  const { tone, label } = loginStatus(item, Date.now());
  return <span className={'cz-mail-kl-dot is-' + tone} title={item.reason} aria-label={label} />;
}

/** 主行「复制密码」按钮：按需调用 reveal，不预取 */
function CopyPasswordBtn({ onCopy }: { onCopy: () => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1500);
    return () => window.clearTimeout(t);
  }, [done]);
  const click = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    try {
      if (await onCopy()) setDone(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="sm" variant="neutral" disabled={busy} onClick={(e) => void click(e)} aria-label="复制网页密码">
      <Icon name={done ? 'check' : 'copy'} size={13} />
      {done ? '已复制' : '复制密码'}
    </Button>
  );
}

/** 主行关联 2FA 动态码胶囊：显示动态码 + 倒计时环，点击即复制 */
function AccountOtpPill({ otpItemId, fetcher }: { otpItemId: string; fetcher: TwoFaCodeFetcher }) {
  const { data } = useAccountOtp(otpItemId, fetcher);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1500);
    return () => window.clearTimeout(t);
  }, [done]);

  const copy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!data?.code) return;
    void copyText(data.code).then((ok) => { if (ok) setDone(true); });
  };

  return (
    <button
      type="button"
      className={`cz-mail-otp-trigger${done ? ' is-copied' : ''}`}
      onClick={copy}
      disabled={!data}
      title={done ? '已复制动态码' : '点击复制动态码'}
      aria-label={data ? `复制动态码 ${data.code}` : '正在加载动态码'}
    >
      <span className="cz-mail-otp-trigger__code">{done ? '已复制' : data ? formatTotpCode(data.code) : '------'}</span>
      {data && !done && <CountdownRing period={data.period} size={18} />}
    </button>
  );
}

/** 服务商分组折叠块：每组独立展开状态，默认展开 */
function AccountGroupFold({
  group,
  children,
}: {
  group: MailAccountGroup;
  children: React.ReactNode;
}) {
  const [open, toggle] = useFoldOpen(`mail-group:${group.id}`, true);
  return (
    <Fold
      title={`${group.name} · ${group.accounts.length}`}
      open={open}
      onToggle={toggle}
      className="cz-mail-group"
    >
      <ul className="cz-mail-accts__list" aria-label={group.name}>
        {children}
      </ul>
    </Fold>
  );
}

/** 可搜索的 2FA 关联选择器 */
function TwoFaPicker({
  value,
  entries,
  loading,
  onChange,
}: {
  value: string;
  entries: TwoFaOption[];
  loading: boolean;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const selected = entries.find((e) => e.id === value);
  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    if (!kw) return entries;
    return entries.filter((e) => `${e.issuer} ${e.account}`.toLowerCase().includes(kw));
  }, [entries, q]);

  const label = selected
    ? `${selected.issuer}${selected.account ? ` (${selected.account})` : ''}`
    : value
      ? `已关联 (${value})`
      : '';

  return (
    <div className="cz-mail-2fa-pick" ref={wrapRef}>
      <div className="cz-mail-2fa-pick__row">
        <button
          type="button"
          className="ui-select-btn cz-mail-2fa-pick__btn"
          aria-expanded={open}
          aria-haspopup="listbox"
          onClick={() => setOpen((v) => !v)}
        >
          <span className={label ? 'cz-mail-2fa-pick__val' : 'cz-mail-2fa-pick__ph'}>
            {label || (loading ? '正在加载 2FA 条目…' : '选择关联的 2FA 条目（可选）')}
          </span>
          <Icon name="chevron-down" size={12} />
        </button>
        {value && (
          <IconButton
            size="sm"
            onClick={() => { onChange(''); setOpen(false); }}
            title="清除关联 2FA"
            aria-label="清除关联 2FA"
          >
            <Icon name="close" size={13} />
          </IconButton>
        )}
      </div>
      {open && (
        <div className="cz-mail-2fa-pick__pop" role="listbox" aria-label="2FA 条目列表">
          <div className="cz-mail-2fa-pick__search">
            <TextField
              size="sm"
              placeholder="搜索服务名或账号…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              autoFocus
            />
          </div>
          <div className="cz-mail-2fa-pick__list">
            {filtered.length === 0 ? (
              <div className="cz-mail-2fa-pick__empty">{entries.length === 0 ? '暂无 2FA 条目' : '无匹配条目'}</div>
            ) : (
              filtered.map((e) => {
                const active = e.id === value;
                return (
                  <button
                    key={e.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`cz-mail-2fa-pick__opt${active ? ' is-active' : ''}`}
                    onClick={() => {
                      onChange(e.id);
                      setOpen(false);
                      setQ('');
                    }}
                  >
                    <span className="cz-mail-2fa-pick__issuer">{e.issuer || '未命名'}</span>
                    {e.account && <span className="cz-mail-2fa-pick__acct">{e.account}</span>}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const emptyDraft = (presets: readonly MailPreset[]): Draft => {
  const p = presets.find((x) => x.id === 'gmail') ?? presets[0];
  return {
    preset: p?.id ?? 'custom',
    email: '',
    password: '',
    label: '',
    host: p?.host ?? '',
    port: String(p?.port ?? 993),
    secure: p?.secure ?? true,
    webPassword: '',
    clearWebPassword: false,
    webLoginUrl: p?.webLoginUrl ?? '',
    webUsername: '',
    otpItemId: '',
    auxEmails: [],
    recoveryEmail: '',
    recoveryCodes: '',
    clearRecoveryCodes: false,
    keepLogin: false,
    profile: 'default',
  };
};

const draftOf = (a: MailAccount, presets: readonly MailPreset[]): Draft => {
  const host = a.host.trim().toLowerCase();
  const p = presets.find((x) => x.id !== 'custom' && x.host.trim().toLowerCase() === host)
    ?? (a.authType === 'oauth-ms' ? presets.find((x) => x.id === 'outlook') : undefined);
  return {
    preset: p?.id ?? 'custom',
    email: a.email,
    password: '',
    label: a.label,
    host: a.host,
    port: String(a.port),
    secure: a.secure,
    webPassword: '',
    clearWebPassword: false,
    webLoginUrl: a.webLoginUrl ?? p?.webLoginUrl ?? '',
    webUsername: a.webUsername ?? '',
    otpItemId: a.otpItemId ?? '',
    auxEmails: a.auxEmails ? [...a.auxEmails] : [],
    recoveryEmail: a.recoveryEmail ?? '',
    recoveryCodes: '',
    clearRecoveryCodes: false,
    keepLogin: Boolean(a.keepLogin),
    profile: a.profile || 'default',
  };
};

export interface MailAccountsProps {
  client: MailClient;
  withUnlock: VaultGate['withUnlock'];
  accounts: MailAccount[];
  presets: MailPreset[];
  /** 打开时直接进入添加表单（没有账号时） */
  startAdding: boolean;
  /** 打开时直接重新登录这个账号（微软登录失效） */
  reauthId?: string | null;
  onChanged: () => void;
  /** 传给域名邮箱别名卡：反查接收邮箱并跳转收件箱 */
  data: Pick<MailData, 'accounts' | 'navigate' | 'pickAcct'>;
}

export function MailAccounts({ client, withUnlock, accounts, presets, startAdding, reauthId, onChanged, data }: MailAccountsProps) {
  /** null = 不在编辑；'' = 新增；其他 = 编辑该账号 */
  const [editing, setEditing] = useState<string | null>(startAdding || accounts.length === 0 ? '' : null);
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(presets));
  const [presetTouched, setPresetTouched] = useState(false);
  const [urlTouched, setUrlTouched] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [webLoginOpen, setWebLoginOpen] = useState(false);
  const [showWebPwd, setShowWebPwd] = useState(false);
  const [auxInput, setAuxInput] = useState('');
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [delBusy, setDelBusy] = useState(false);
  const [delErr, setDelErr] = useState<string | null>(null);
  const [flow, setFlow] = useState<OAuthFlow | null>(null);
  /** 正在为哪个账号做微软登录：'' = 新增，其他 = 重新登录该账号 */
  const flowFor = useRef<string>('');
  const flowSeq = useRef(0);
  const flowRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());

  // 凭据查看弹窗 & 填入浏览器反馈
  const [revealTarget, setRevealTarget] = useState<{ account: MailAccount; field: MailRevealField } | null>(null);
  const [actionMsg, setActionMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const actionTimer = useRef<number>(0);

  // 旧邮箱没有稳定行关联，仅展示唯一匹配的账号。
  const loginRequest = useRef(0);
  const [keepLoginItems, setKeepLoginItems] = useState<KeepLoginItem[]>([]);
  // 2FA 条目列表（表单关联选择器用）
  const [twoFaEntries, setTwoFaEntries] = useState<TwoFaOption[]>([]);
  const [twoFaLoading, setTwoFaLoading] = useState(false);
  const { profiles: browserProfiles, createProfile, profileLabel } = useBrowserProfiles();

  const flashAction = useCallback((ok: boolean, text: string) => {
    setActionMsg({ ok, text });
    window.clearTimeout(actionTimer.current);
    actionTimer.current = window.setTimeout(() => setActionMsg(null), 3500);
  }, []);

  useEffect(() => () => window.clearTimeout(actionTimer.current), []);

  // 加载保持登录状态并订阅 browser.login.changed
  const loadKeepLogin = useCallback(async () => {
    const request = ++loginRequest.current;
    try {
      const r = await client.keepLoginList();
      if (request === loginRequest.current) setKeepLoginItems(r.items ?? []);
    } catch {
      if (request === loginRequest.current) setKeepLoginItems([]);
    }
  }, [client]);

  useEffect(() => {
    void loadKeepLogin();
    let locked = false;
    const off = client.subscribe((m) => {
      if (m.t === 'vault.lock') {
        locked = m.state === 'locked';
        loginRequest.current++;
        setKeepLoginItems([]);
        if (!locked) void loadKeepLogin();
      } else if (!locked && (m.t === 'browser.login.changed' || m.t === 'browser.login')) {
        void loadKeepLogin();
      }
    });
    return () => { loginRequest.current++; off(); };
  }, [client, loadKeepLogin]);

  const loginFor = (a: MailAccount) => {
    const matches = keepLoginItems.filter(i => i.account === a.email && i.url === a.webLoginUrl);
    return matches.length === 1 ? matches[0] : undefined;
  };

  // 展开「网页登录」表单时按需加载 2FA 列表
  useEffect(() => {
    if (editing === null || !webLoginOpen) return;
    let cancelled = false;
    setTwoFaLoading(true);
    void client.twoFaEntries().then(
      (list) => { if (!cancelled) setTwoFaEntries(list); },
      () => { if (!cancelled) setTwoFaEntries([]); },
    ).finally(() => {
      if (!cancelled) setTwoFaLoading(false);
    });
    return () => { cancelled = true; };
  }, [client, editing, webLoginOpen]);

  // 登录流程开始（尤其是从账号行点「重新登录」）时，把设备码块滚进视野
  const flowPhase = flow?.phase;
  useEffect(() => {
    if (flowPhase) flowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [flowPhase]);

  // 预设晚于组件加载到达时，补上默认服务器与登录页
  useEffect(() => {
    if (editing === '' && !draft.host && presets.length) setDraft(emptyDraft(presets));
  }, [presets]); // eslint-disable-line react-hooks/exhaustive-deps

  const groups = useMemo(() => groupMailAccounts(accounts, presets), [accounts, presets]);
  const preset = presets.find((p) => p.id === draft.preset);
  const editingAcct = editing ? accounts.find((a) => a.id === editing) : undefined;
  const isOAuth = editingAcct ? editingAcct.authType === 'oauth-ms' : authOf(preset) === 'oauth-ms';
  const isCustom = draft.preset === 'custom';
  const showAdvanced = advanced || isCustom;
  const presetOptions = useMemo<SelectOption[]>(() => presets.map((p) => ({ value: p.id, label: p.name })), [presets]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => {
    setDraft((d) => ({ ...d, [k]: v }));
    setResult(null);
  };

  const applyPreset = (id: string) => {
    const p = presets.find((x) => x.id === id);
    setDraft((d) => ({
      ...d,
      preset: id,
      ...(p && p.id !== 'custom' ? { host: p.host, port: String(p.port), secure: p.secure } : {}),
      ...(!urlTouched ? { webLoginUrl: p?.webLoginUrl ?? '' } : {}),
    }));
    setResult(null);
  };

  const onEmail = (email: string) => {
    setDraft((d) => {
      const next = { ...d, email };
      if (!presetTouched && editing === '') {
        const p = presetForEmail(email, presets);
        if (p && p.id !== d.preset) {
          next.preset = p.id;
          if (p.id !== 'custom') Object.assign(next, { host: p.host, port: String(p.port), secure: p.secure });
          if (!urlTouched) next.webLoginUrl = p.webLoginUrl ?? '';
        }
      }
      return next;
    });
    setResult(null);
  };

  const cancelFlow = () => {
    flowSeq.current++;
    setFlow(null);
  };

  const startAdd = () => {
    cancelFlow();
    setEditing('');
    setDraft(emptyDraft(presets));
    setPresetTouched(false);
    setUrlTouched(false);
    setAdvanced(false);
    setWebLoginOpen(false);
    setShowWebPwd(false);
    setAuxInput('');
    setResult(null);
  };

  const startEdit = (a: MailAccount) => {
    cancelFlow();
    setEditing(a.id);
    setDraft(draftOf(a, presets));
    setPresetTouched(true);
    setUrlTouched(Boolean(a.webLoginUrl));
    setAdvanced(false);
    setWebLoginOpen(Boolean(a.hasWebPassword || a.hasRecoveryCodes || a.otpItemId || a.keepLogin || (a.profile && a.profile !== 'default') || a.auxEmails?.length || a.recoveryEmail));
    setShowWebPwd(false);
    setAuxInput('');
    setResult(null);
  };

  const addAuxEmail = () => {
    const v = auxInput.trim();
    if (!v) return;
    if (!draft.auxEmails.includes(v)) {
      set('auxEmails', [...draft.auxEmails, v]);
    }
    setAuxInput('');
  };

  const removeAuxEmail = (email: string) => {
    set('auxEmails', draft.auxEmails.filter((x) => x !== email));
  };

  const input = (): MailAccountInput | string => {
    const email = draft.email.trim();
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) return '请填写正确的邮箱地址';
    if (editing === '' && !isOAuth && !draft.password) return '请填写应用密码或授权码';
    const host = draft.host.trim();
    if (!host) return '请填写 IMAP 服务器';
    const port = Number(draft.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return '端口应为 1–65535 的整数';
    const webLoginUrl = draft.webLoginUrl.trim();
    const webUsername = draft.webUsername.trim();
    const pendingAux = auxInput.trim();
    const auxEmails = pendingAux && !draft.auxEmails.includes(pendingAux)
      ? [...draft.auxEmails, pendingAux]
      : draft.auxEmails;
    const recoveryEmail = draft.recoveryEmail.trim();
    const out: MailAccountInput = {
      email,
      label: draft.label.trim(),
      host,
      port,
      secure: draft.secure,
      user: email,
      password: isOAuth ? undefined : draft.password || undefined,
      ...(isOAuth ? { authType: 'oauth-ms' as const } : {}),
      webLoginUrl: webLoginUrl || undefined,
      webUsername: webUsername && webUsername.toLowerCase() !== email.toLowerCase() ? webUsername : (editing ? null : undefined),
      otpItemId: draft.otpItemId ? draft.otpItemId : (editing ? null : undefined),
      auxEmails: auxEmails.length > 0 || editing ? auxEmails : undefined,
      recoveryEmail: recoveryEmail || (editing ? '' : undefined),
      keepLogin: Boolean(webLoginUrl) && draft.keepLogin,
      profile: draft.profile || 'default',
    };
    if (draft.clearWebPassword) out.webPassword = null;
    else if (draft.webPassword) out.webPassword = draft.webPassword;
    if (draft.clearRecoveryCodes) out.recoveryCodes = null;
    else if (draft.recoveryCodes) out.recoveryCodes = draft.recoveryCodes;
    return out;
  };

  /** 微软设备码登录；accountId 有值时为重新登录已有账号 */
  const startOAuth = async (accountId?: string) => {
    const seq = ++flowSeq.current;
    const acct = accountId ? accounts.find((a) => a.id === accountId) : undefined;
    let base: MailAccountInput | null = null;
    if (!acct) {
      const v = input();
      if (typeof v === 'string') {
        setResult({ ok: false, text: v });
        return;
      }
      base = v;
    }
    flowFor.current = accountId ?? '';
    setResult(null);
    setFlow({ phase: 'starting' });
    try {
      const start = await client.oauthStart({ email: acct?.email ?? base!.email, accountId });
      if (seq !== flowSeq.current) return;
      setFlow({ phase: 'waiting', start, deadline: Date.now() + start.expiresIn * 1000 });
      for (;;) {
        await new Promise((r) => window.setTimeout(r, OAUTH_POLL_MS));
        if (seq !== flowSeq.current) return;
        const job = await client.oauthJob(start.jobId);
        if (seq !== flowSeq.current) return;
        if (job.status === 'pending') continue;
        if (job.status === 'error') {
          setFlow({ phase: 'error', message: job.message || '登录失败' });
          return;
        }
        if (!acct && base) {
          setFlow({ phase: 'saving' });
          await client.add({ ...base, authType: 'oauth-ms', oauthJobId: start.jobId });
          if (seq !== flowSeq.current) return;
        }
        setFlow(null);
        setEditing(null);
        onChanged();
        return;
      }
    } catch (e) {
      if (seq === flowSeq.current) setFlow({ phase: 'error', message: errText(e) });
    }
  };

  // 父组件要求重新登录某账号：直接开始
  useEffect(() => {
    if (!reauthId) return;
    const a = accounts.find((x) => x.id === reauthId);
    if (!a) return;
    setEditing(a.id);
    setDraft(draftOf(a, presets));
    setPresetTouched(true);
    void startOAuth(a.id);
  }, [reauthId]); // eslint-disable-line react-hooks/exhaustive-deps

  // 卸载时停止轮询
  useEffect(() => () => void flowSeq.current++, []);

  // 等待登录时每秒刷新剩余时间
  useEffect(() => {
    if (flow?.phase !== 'waiting') return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [flow?.phase]);

  const run = async (kind: 'test' | 'save') => {
    const v = input();
    if (typeof v === 'string') {
      setResult({ ok: false, text: v });
      return;
    }
    setBusy(kind);
    setResult(null);
    try {
      if (kind === 'test') {
        const r = await client.test(editing ? { ...v, id: editing } : v);
        setResult(r.ok ? { ok: true, text: '连接成功' } : { ok: false, text: r.message || '连接失败' });
      } else {
        if (editing) await client.update(editing, v);
        else await client.add(v);
        setEditing(null);
        onChanged();
      }
    } catch (e) {
      setResult({ ok: false, text: errText(e) });
    } finally {
      setBusy(null);
    }
  };

  const remove = async (id: string) => {
    setDelBusy(true);
    setDelErr(null);
    try {
      await client.remove(id);
      setConfirmDel(null);
      if (editing === id) setEditing(null);
      onChanged();
    } catch (e) {
      setDelErr(errText(e));
    } finally {
      setDelBusy(false);
    }
  };

  const handleCopyPassword = async (a: MailAccount): Promise<boolean> => {
    try {
      const { value } = await withUnlock(() => client.reveal(a.id, 'webPassword'));
      return await copyText(value);
    } catch (e) {
      flashAction(false, errText(e));
      return false;
    }
  };

  const handleOpenLogin = async (item: KeepLoginItem) => {
    if (!item.profile || item.conflict) return locateLogin(item.id);
    try {
      const target = await loginClient.action(item.id, 'open', { revision: item.revision });
      if (target.profile !== item.profile || target.url !== item.url) throw new Error('绑定已变化，请重新核对');
      await client.openLoginPage(target.url, target.profile);
    } catch (e) {
      flashAction(false, errText(e));
    }
  };

  const renderRow = (a: MailAccount) => {
    const keepItem = loginFor(a);
    const hasCredMenu = a.hasWebPassword || Boolean(a.webLoginUrl) || Boolean(a.otpItemId) || a.hasRecoveryCodes;

    return (
      <li
        key={a.id}
        className={`cz-mail-acct-row${editing === a.id ? ' is-editing' : ''}`}
        style={{ '--acct': a.color } as React.CSSProperties}
      >
        <span className="cz-mail-acct__mark" aria-hidden="true">
          <ServiceIcon host={mailboxHost(a.email)} fallback="mail" size={18} />
          <i className="cz-mail-acct__color" />
        </span>
        <div className="cz-mail-acct-row__info">
          <div className="cz-mail-acct-row__name">
            <span className="cz-mail-acct-row__label">{a.label || a.email}</span>
            {(a.keepLogin || keepItem) && <KeepLoginDot item={keepItem} />}
            {a.authType === 'oauth-ms' && <Badge variant="neutral">微软登录</Badge>}
            {a.needsReauth && <Badge variant="warn">登录已失效</Badge>}
          </div>
          <div className="cz-mail-acct-row__sub">
            {a.label ? `${a.email} · ` : ''}{a.host}{a.profile && a.profile !== 'default' ? ` · ${profileLabel(a.profile)}` : ''}
          </div>
          {confirmDel === a.id && delErr && <div className="cz-mail-err">{delErr}</div>}
        </div>

        {confirmDel === a.id ? (
          <div className="cz-mail-acct-row__ops">
            <Button size="sm" variant="ghost" onClick={() => setConfirmDel(null)} disabled={delBusy}>取消</Button>
            <Button size="sm" variant="danger" loading={delBusy} onClick={() => void remove(a.id)}>删除账号</Button>
          </div>
        ) : (
          <div className="cz-mail-acct-row__ops">
            {a.needsReauth && (
              <Button size="sm" variant="neutral" onClick={() => { startEdit(a); void startOAuth(a.id); }}>重新登录</Button>
            )}
            {a.hasWebPassword && <CopyPasswordBtn onCopy={() => handleCopyPassword(a)} />}
            {a.otpItemId && <AccountOtpPill otpItemId={a.otpItemId} fetcher={client.twoFaCode} />}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton size="sm" title="更多操作" aria-label={`${a.email} 更多操作`}>
                  <Icon name="more" size={14} />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {a.hasWebPassword && (
                  <DropdownMenuItem onSelect={() => setRevealTarget({ account: a, field: 'webPassword' })}>
                    <Icon name="eye" size={13} />查看密码
                  </DropdownMenuItem>
                )}
                {keepItem && (
                  <DropdownMenuItem onSelect={() => void handleOpenLogin(keepItem)}>
                    <Icon name="globe" size={13} />打开登录页
                  </DropdownMenuItem>
                )}

                {a.hasRecoveryCodes && (
                  <DropdownMenuItem onSelect={() => setRevealTarget({ account: a, field: 'recoveryCodes' })}>
                    <Icon name="lock" size={13} />查看 / 复制恢复码
                  </DropdownMenuItem>
                )}
                {hasCredMenu && <DropdownMenuSeparator />}
                <DropdownMenuItem onSelect={() => startEdit(a)}>
                  <Icon name="pencil" size={13} />编辑
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { setConfirmDel(a.id); setDelErr(null); }}>
                  <Icon name="trash" size={13} />删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="cz-mail-accts">
      {actionMsg && (
        <div className={actionMsg.ok ? 'cz-mail-ok' : 'cz-mail-err'} role={actionMsg.ok ? 'status' : 'alert'}>
          {actionMsg.text}
        </div>
      )}

      <section className="ui-surface cz-mail-accts__section" aria-labelledby="cz-mail-accts-title">
        <header className="cz-mail-panel-head">
          <span className="cz-mail-panel-head__mark" aria-hidden="true"><MailMark size={20} /></span>
          <div className="cz-mail-panel-head__main">
            <div className="cz-mail-panel-head__title-row">
              <h2 id="cz-mail-accts-title" className="cz-mail-panel-head__title">邮箱账户</h2>
              {accounts.length > 0 && <Badge variant="neutral">{accounts.length} 个账户</Badge>}
            </div>
            <p className="cz-mail-panel-head__desc">通过 IMAP 或微软账号收取邮件，可按服务商折叠管理。</p>
          </div>
          {editing === null && (
            <div className="cz-mail-panel-head__ops">
              <Button variant="neutral" onClick={startAdd}><Icon name="plus" size={14} />添加邮箱</Button>
            </div>
          )}
        </header>

        {groups.length > 0 && (
          <div className="cz-mail-groups" aria-label="已添加的邮箱">
            {groups.map((g) => (
              <AccountGroupFold key={g.id} group={g}>
                {g.accounts.map(renderRow)}
              </AccountGroupFold>
            ))}
          </div>
        )}

        {editing === null ? (
          <p className="cz-mail-accts__hint">{SECURITY_HINT}</p>
        ) : (
          <form
            className="cz-mail-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (isOAuth && !editing) void startOAuth();
              else void run('save');
            }}
          >
          <div className="cz-mail-form__title">{editing ? '编辑邮箱' : '添加邮箱'}</div>
          {accounts.length === 0 && (
            <p className="cz-mail-accts__hint">{SECURITY_HINT}</p>
          )}

          <label className="ui-field">
            <span className="ui-field__label">邮箱地址</span>
            <TextField
              type="email"
              autoComplete="off"
              placeholder="name@gmail.com"
              value={draft.email}
              onChange={(e) => onEmail(e.target.value)}
              autoFocus={editing === ''}
            />
          </label>

          <div className="ui-field">
            <span className="ui-field__label">邮箱服务</span>
            <Select
              value={draft.preset}
              options={presetOptions}
              aria-label="邮箱服务"
              onValueChange={(v) => {
                setPresetTouched(true);
                applyPreset(v);
              }}
            />
          </div>

          {preset?.guide?.length ? (
            <div className="cz-mail-guide" aria-label={`${preset.name} 接入步骤`}>
              <div className="cz-mail-guide__title">接入步骤</div>
              <ol className="cz-mail-guide__steps">
                {preset.guide.map((g, i) => (
                  <li key={i} className="cz-mail-guide__step">
                    <span className="cz-mail-guide__n" aria-hidden="true">{i + 1}</span>
                    <span className="cz-mail-guide__body">
                      <span className="cz-mail-guide__text">{g.text}</span>
                      {g.url && <GuideLink url={g.url} />}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          ) : preset?.note ? (
            <p className="cz-mail-accts__hint">{preset.note}</p>
          ) : null}

          {!isOAuth && (
            <label className="ui-field">
              <span className="ui-field__label">{draft.preset === 'gmail' ? '应用密码' : '密码 / 授权码'}</span>
              <TextField
                type="password"
                autoComplete="new-password"
                placeholder={editing ? '留空表示不修改' : draft.preset === 'gmail' ? '16 位应用密码，不是登录密码' : '应用密码或授权码'}
                value={draft.password}
                onChange={(e) => set('password', e.target.value)}
              />
            </label>
          )}

          <label className="ui-field">
            <span className="ui-field__label">显示名称</span>
            <TextField placeholder="可选，例如「工作」" value={draft.label} onChange={(e) => set('label', e.target.value)} />
          </label>

          {/* 折叠区：网页登录（凭据保管 + 2FA 关联 + 保持登录） */}
          <button
            type="button"
            className="cz-mail-form__more"
            aria-expanded={webLoginOpen}
            onClick={() => setWebLoginOpen((v) => !v)}
          >
            <Icon name="chevron-right" size={12} />
            网页登录
          </button>

          {webLoginOpen && (
            <div className="cz-mail-form__adv">
              <label className="ui-field">
                <span className="ui-field__label">登录用户名</span>
                <TextField
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={draft.email.trim() ? `留空用 ${draft.email.trim()}` : '留空用邮箱地址'}
                  value={draft.webUsername}
                  onChange={(e) => set('webUsername', e.target.value)}
                />
              </label>

              <div className="ui-field">
                <div className="cz-mail-field-head">
                  <span className="ui-field__label">登录密码</span>
                  {editingAcct?.hasWebPassword && (
                    <button
                      type="button"
                      className="cz-mail-clear-link"
                      onClick={() => {
                        set('clearWebPassword', !draft.clearWebPassword);
                        if (!draft.clearWebPassword) set('webPassword', '');
                      }}
                    >
                      {draft.clearWebPassword ? '撤销清除' : '清除'}
                    </button>
                  )}
                </div>
                <div className="cz-mail-pwd-wrap">
                  <TextField
                    type={showWebPwd ? 'text' : 'password'}
                    autoComplete="new-password"
                    disabled={draft.clearWebPassword}
                    placeholder={
                      draft.clearWebPassword
                        ? '保存后将清除已保存的密码'
                        : editingAcct?.hasWebPassword
                          ? '已保存，留空不改'
                          : '网页版登录密码（加密保存在本机）'
                    }
                    value={draft.webPassword}
                    onChange={(e) => set('webPassword', e.target.value)}
                  />
                  <IconButton
                    size="sm"
                    className="cz-mail-pwd-eye"
                    onClick={() => setShowWebPwd((v) => !v)}
                    disabled={draft.clearWebPassword}
                    title={showWebPwd ? '隐藏密码' : '显示密码'}
                    aria-label={showWebPwd ? '隐藏密码' : '显示密码'}
                  >
                    <Icon name={showWebPwd ? 'eye-off' : 'eye'} size={14} />
                  </IconButton>
                </div>
              </div>

              <label className="ui-field">
                <span className="ui-field__label">登录页地址</span>
                <TextField
                  type="url"
                  placeholder="https://mail.google.com/"
                  value={draft.webLoginUrl}
                  onChange={(e) => {
                    setUrlTouched(true);
                    set('webLoginUrl', e.target.value);
                  }}
                />
              </label>

              <div className="ui-field">
                <span className="ui-field__label">关联 2FA</span>
                <TwoFaPicker
                  value={draft.otpItemId}
                  entries={twoFaEntries}
                  loading={twoFaLoading}
                  onChange={(id) => set('otpItemId', id)}
                />
              </div>

              <div className="ui-field">
                <span className="ui-field__label">辅助邮箱</span>
                {draft.auxEmails.length > 0 && (
                  <div className="cz-mail-aux-list">
                    {draft.auxEmails.map((em) => (
                      <span key={em} className="cz-mail-aux-item">
                        <span>{em}</span>
                        <button type="button" onClick={() => removeAuxEmail(em)} aria-label={`移除 ${em}`}>
                          <Icon name="close" size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="cz-mail-aux-add">
                  <TextField
                    type="email"
                    placeholder="输入辅助邮箱后点添加"
                    value={auxInput}
                    onChange={(e) => setAuxInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addAuxEmail();
                      }
                    }}
                  />
                  <Button type="button" size="sm" variant="neutral" onClick={addAuxEmail} disabled={!auxInput.trim()}>
                    添加
                  </Button>
                </div>
              </div>

              <label className="ui-field">
                <span className="ui-field__label">恢复邮箱</span>
                <TextField
                  type="email"
                  placeholder="可选，用于找回账号"
                  value={draft.recoveryEmail}
                  onChange={(e) => set('recoveryEmail', e.target.value)}
                />
              </label>

              <div className="ui-field">
                <div className="cz-mail-field-head">
                  <span className="ui-field__label">恢复码</span>
                  {editingAcct?.hasRecoveryCodes && (
                    <button
                      type="button"
                      className="cz-mail-clear-link"
                      onClick={() => {
                        set('clearRecoveryCodes', !draft.clearRecoveryCodes);
                        if (!draft.clearRecoveryCodes) set('recoveryCodes', '');
                      }}
                    >
                      {draft.clearRecoveryCodes ? '撤销清除' : '清除'}
                    </button>
                  )}
                </div>
                <textarea
                  className="ui-textarea cz-mail-recovery-ta"
                  rows={3}
                  disabled={draft.clearRecoveryCodes}
                  placeholder={
                    draft.clearRecoveryCodes
                      ? '保存后将清除已保存的恢复码'
                      : editingAcct?.hasRecoveryCodes
                        ? '已保存，留空不改'
                        : '每行一个备份恢复码（加密保存在本机）'
                  }
                  value={draft.recoveryCodes}
                  onChange={(e) => set('recoveryCodes', e.target.value)}
                />
              </div>

              <div className="ui-field">
                <span className="ui-field__label">浏览器身份</span>
                <BrowserProfilePicker
                  value={draft.profile}
                  onChange={(v) => set('profile', v || 'default')}
                  profiles={browserProfiles}
                  onCreateProfile={createProfile}
                  suggestedName={[draft.preset !== 'custom' ? draft.preset : 'mail', draft.label.trim() || draft.email.split('@')[0]].filter(Boolean).join('-')}
                />
              </div>

              <span>请在内置浏览器的登录态页管理绑定和检查计划。</span>
            </div>
          )}

          {!isCustom && (
            <button type="button" className="cz-mail-form__more" aria-expanded={showAdvanced} onClick={() => setAdvanced((v) => !v)}>
              <Icon name="chevron-right" size={12} />
              服务器
            </button>
          )}

          {showAdvanced && (
            <div className="cz-mail-form__adv">
              <div className="cz-mail-form__row">
                <label className="ui-field cz-mail-form__host">
                  <span className="ui-field__label">IMAP 服务器</span>
                  <TextField placeholder="imap.example.com" value={draft.host} onChange={(e) => set('host', e.target.value)} />
                </label>
                <label className="ui-field cz-mail-form__port">
                  <span className="ui-field__label">端口</span>
                  <TextField inputMode="numeric" value={draft.port} onChange={(e) => set('port', e.target.value.replace(/\D/g, ''))} />
                </label>
              </div>
              <label className="cz-mail-form__switch">
                <span>SSL/TLS 加密连接</span>
                <Switch size="sm" checked={draft.secure} onCheckedChange={(v) => set('secure', v)} aria-label="SSL/TLS 加密连接" />
              </label>
            </div>
          )}

          {isOAuth && flow && (
            <div ref={flowRef} className="cz-mail-oauth" role="status" aria-live="polite">
              {flow.phase === 'starting' && <div className="cz-mail-oauth__state">正在向微软申请登录代码…</div>}
              {flow.phase === 'saving' && <div className="cz-mail-oauth__state">登录成功，正在添加邮箱…</div>}
              {flow.phase === 'error' && (
                <div className="cz-mail-err" role="alert">{flow.message}</div>
              )}
              {flow.phase === 'waiting' && (
                <>
                  <div className="cz-mail-oauth__row">
                    <span className="cz-mail-oauth__k">1. 打开</span>
                    <GuideLink url={flow.start.verificationUri} />
                  </div>
                  <div className="cz-mail-oauth__row">
                    <span className="cz-mail-oauth__k">2. 输入代码</span>
                    <span className="cz-mail-oauth__code">{flow.start.userCode}</span>
                    <CopyButton value={flow.start.userCode} what="登录代码" />
                  </div>
                  <div className="cz-mail-oauth__state">
                    <span className="cz-mail-spin" aria-hidden="true"><Icon name="refresh" size={13} /></span>
                    等你在浏览器里登录并同意授权…
                    {flow.deadline > now && <span className="cz-mail-oauth__left">（{Math.ceil((flow.deadline - now) / 60000)} 分钟内有效）</span>}
                  </div>
                </>
              )}
            </div>
          )}

          {result && (
            <div className={result.ok ? 'cz-mail-ok' : 'cz-mail-err'} role={result.ok ? 'status' : 'alert'}>
              {result.text}
            </div>
          )}

          <div className="cz-mail-form__ops">
            {accounts.length > 0 && (
              <Button type="button" variant="ghost" onClick={() => { cancelFlow(); setEditing(null); }} disabled={!!busy}>取消</Button>
            )}
            {isOAuth ? (
              <>
                {editing && (
                  <Button type="submit" variant="neutral" loading={busy === 'save'} disabled={!!busy || !!flow}>保存</Button>
                )}
                {flow && flow.phase !== 'error' ? (
                  <Button type="button" variant="ghost" onClick={cancelFlow}>停止登录</Button>
                ) : (
                  <Button type="button" variant="primary" onClick={() => void startOAuth(editing || undefined)}>
                    <Icon name="key" size={14} />
                    {flow?.phase === 'error' ? '重新登录' : editing ? '重新用微软账号登录' : '用微软账号登录'}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button type="button" variant="neutral" loading={busy === 'test'} disabled={!!busy} onClick={() => void run('test')}>测试连接</Button>
                <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!!busy}>
                  {busy === 'save' ? '正在连接…' : editing ? '保存' : '连接并添加'}
                </Button>
              </>
            )}
          </div>
          </form>
        )}
      </section>

      {revealTarget && (
        <Dialog
          title={revealTarget.field === 'webPassword' ? '网页登录密码' : '恢复码'}
          size="sm"
          dismiss="outside"
          onClose={() => setRevealTarget(null)}
        >
          <div className="cz-mail-reveal-dlg">
            <div className="cz-mail-reveal-dlg__acct">{revealTarget.account.label || revealTarget.account.email}</div>
            <SecretField
              autoReveal
              multiline={revealTarget.field === 'recoveryCodes'}
              what={revealTarget.field === 'webPassword' ? '网页密码' : '恢复码'}
              onReveal={() => withUnlock(() => client.reveal(revealTarget.account.id, revealTarget.field)).then((r) => r.value)}
            />
            <p className="cz-mail-accts__hint">明文显示 30 秒后自动收起。</p>
          </div>
        </Dialog>
      )}

      <MailRoutingSection data={data} client={client} />
    </div>
  );
}
