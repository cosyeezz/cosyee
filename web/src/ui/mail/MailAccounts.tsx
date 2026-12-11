// 邮箱账号管理：已添加账号列表（编辑 / 删除 / 重新登录）+ 添加 / 编辑表单（预设、接入指引、应用密码、服务器、代理），保存前先测连接。
// Outlook（authType oauth-ms）不填密码：设备码登录 → 显示验证网址和代码（可复制）→ 轮询登录任务 → 成功后自动添加。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MailAccount, MailAccountInput, MailAuthType, MailOAuthStart, MailPreset } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Badge, Button, IconButton, Select, Switch, TextField, type SelectOption } from '../kit';
import { CopyButton } from './MailCopy';
import { presetForEmail } from './mailFormat';
import type { MailClient } from './MailPanel';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type ProxyMode = 'auto' | 'none' | 'custom';
const PROXY_OPTIONS: SelectOption<ProxyMode>[] = [
  { value: 'auto', label: '自动（环境变量 / 系统代理）' },
  { value: 'none', label: '直连' },
  { value: 'custom', label: '自定义代理' },
];

interface Draft {
  preset: string;
  email: string;
  password: string;
  label: string;
  host: string;
  port: string;
  secure: boolean;
  proxyMode: ProxyMode;
  proxyUrl: string;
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
    proxyMode: 'auto',
    proxyUrl: '',
  };
};

const draftOf = (a: MailAccount, presets: readonly MailPreset[]): Draft => {
  const p = presets.find((x) => x.host === a.host && x.id !== 'custom');
  const proxyMode: ProxyMode = a.proxy === 'auto' || a.proxy === 'none' ? a.proxy : 'custom';
  return {
    preset: p?.id ?? 'custom',
    email: a.email,
    password: '',
    label: a.label,
    host: a.host,
    port: String(a.port),
    secure: a.secure,
    proxyMode,
    proxyUrl: proxyMode === 'custom' ? a.proxy : '',
  };
};

export interface MailAccountsProps {
  client: MailClient;
  accounts: MailAccount[];
  presets: MailPreset[];
  /** 打开时直接进入添加表单（没有账号时） */
  startAdding: boolean;
  /** 打开时直接重新登录这个账号（微软登录失效） */
  reauthId?: string | null;
  onChanged: () => void;
}

export function MailAccounts({ client, accounts, presets, startAdding, reauthId, onChanged }: MailAccountsProps) {
  /** null = 不在编辑；'' = 新增；其他 = 编辑该账号 */
  const [editing, setEditing] = useState<string | null>(startAdding || accounts.length === 0 ? '' : null);
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(presets));
  const [presetTouched, setPresetTouched] = useState(false);
  const [advanced, setAdvanced] = useState(false);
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
  // 登录流程开始（尤其是从账号行点「重新登录」）时，把设备码块滚进视野
  const flowPhase = flow?.phase;
  useEffect(() => {
    if (flowPhase) flowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [flowPhase]);
  const [now, setNow] = useState(() => Date.now());

  // 预设晚于组件加载到达时，补上默认服务器
  useEffect(() => {
    if (editing === '' && !draft.host && presets.length) setDraft(emptyDraft(presets));
  }, [presets]); // eslint-disable-line react-hooks/exhaustive-deps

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
    setDraft((d) => ({ ...d, preset: id, ...(p && p.id !== 'custom' ? { host: p.host, port: String(p.port), secure: p.secure } : {}) }));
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
    setAdvanced(false);
    setResult(null);
  };

  const startEdit = (a: MailAccount) => {
    cancelFlow();
    setEditing(a.id);
    setDraft(draftOf(a, presets));
    setPresetTouched(true);
    setAdvanced(false);
    setResult(null);
  };

  const input = (): MailAccountInput | string => {
    const email = draft.email.trim();
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) return '请填写正确的邮箱地址';
    if (editing === '' && !isOAuth && !draft.password) return '请填写应用密码或授权码';
    const host = draft.host.trim();
    if (!host) return '请填写 IMAP 服务器';
    const port = Number(draft.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return '端口应为 1–65535 的整数';
    const proxy = draft.proxyMode === 'custom' ? draft.proxyUrl.trim() : draft.proxyMode;
    if (draft.proxyMode === 'custom' && !/^(https?|socks[45]?h?):\/\//i.test(proxy)) return '代理地址应以 http:// 或 socks5:// 开头';
    return {
      email,
      label: draft.label.trim(),
      host,
      port,
      secure: draft.secure,
      user: email,
      password: isOAuth ? undefined : draft.password || undefined,
      proxy,
      ...(isOAuth ? { authType: 'oauth-ms' as const } : {}),
    };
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
      const start = await client.oauthStart({ email: acct?.email ?? base!.email, accountId, proxy: acct?.proxy ?? base!.proxy });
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

  return (
    <div className="cz-mail-accts">
      {accounts.length > 0 && (
        <ul className="cz-mail-accts__list" aria-label="已添加的邮箱">
          {accounts.map((a) => (
            <li key={a.id} className={`cz-mail-acct-row${editing === a.id ? ' is-editing' : ''}`} style={{ '--acct': a.color } as React.CSSProperties}>
              <span className="cz-mail-acct__dot" aria-hidden="true" />
              <div className="cz-mail-acct-row__info">
                <div className="cz-mail-acct-row__name">
                  <span className="cz-mail-acct-row__label">{a.label || a.email}</span>
                  {a.authType === 'oauth-ms' && <Badge variant="neutral">微软登录</Badge>}
                  {a.needsReauth && <Badge variant="warn">登录已失效</Badge>}
                </div>
                <div className="cz-mail-acct-row__sub">
                  {a.label ? `${a.email} · ` : ''}{a.host}{a.proxy === 'none' ? ' · 直连' : a.proxy === 'auto' ? '' : ' · 自定义代理'}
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
                  <IconButton size="sm" onClick={() => startEdit(a)} title="编辑" aria-label={`编辑 ${a.email}`}><Icon name="pencil" size={14} /></IconButton>
                  <IconButton size="sm" onClick={() => { setConfirmDel(a.id); setDelErr(null); }} title="删除" aria-label={`删除 ${a.email}`}><Icon name="trash" size={14} /></IconButton>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {editing === null ? (
        <div className="cz-mail-accts__add">
          <Button variant="neutral" onClick={startAdd}><Icon name="plus" size={14} />添加邮箱</Button>
          <p className="cz-mail-accts__hint">密码和登录凭据只加密保存在这台电脑上；邮件只读，不会代你发信。</p>
        </div>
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
            <p className="cz-mail-accts__hint">密码和登录凭据只加密保存在这台电脑上；邮件只读，不会代你发信。</p>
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

          {!isCustom && (
            <button type="button" className="cz-mail-form__more" aria-expanded={showAdvanced} onClick={() => setAdvanced((v) => !v)}>
              <Icon name="chevron-right" size={12} />
              服务器与代理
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
              <div className="ui-field">
                <span className="ui-field__label">代理</span>
                <Select value={draft.proxyMode} options={PROXY_OPTIONS} aria-label="代理" onValueChange={(v) => set('proxyMode', v)} />
                {draft.proxyMode === 'custom' && (
                  <TextField placeholder="socks5://127.0.0.1:7890" value={draft.proxyUrl} onChange={(e) => set('proxyUrl', e.target.value)} />
                )}
              </div>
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
    </div>
  );
}
