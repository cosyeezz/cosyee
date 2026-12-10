// 邮箱账号管理：已添加账号列表（编辑 / 删除）+ 添加 / 编辑表单（预设、应用密码、服务器、代理），保存前先测连接。
import { useEffect, useMemo, useState } from 'react';
import type { MailAccount, MailAccountInput, MailPreset } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, IconButton, Select, Switch, TextField, type SelectOption } from '../kit';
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
  onChanged: () => void;
}

export function MailAccounts({ client, accounts, presets, startAdding, onChanged }: MailAccountsProps) {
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

  // 预设晚于组件加载到达时，补上默认服务器
  useEffect(() => {
    if (editing === '' && !draft.host && presets.length) setDraft(emptyDraft(presets));
  }, [presets]); // eslint-disable-line react-hooks/exhaustive-deps

  const preset = presets.find((p) => p.id === draft.preset);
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

  const startAdd = () => {
    setEditing('');
    setDraft(emptyDraft(presets));
    setPresetTouched(false);
    setAdvanced(false);
    setResult(null);
  };

  const startEdit = (a: MailAccount) => {
    setEditing(a.id);
    setDraft(draftOf(a, presets));
    setPresetTouched(true);
    setAdvanced(false);
    setResult(null);
  };

  const input = (): MailAccountInput | string => {
    const email = draft.email.trim();
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) return '请填写正确的邮箱地址';
    if (editing === '' && !draft.password) return '请填写应用密码或授权码';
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
      password: draft.password || undefined,
      proxy,
    };
  };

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
                <div className="cz-mail-acct-row__name">{a.label || a.email}</div>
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
          <p className="cz-mail-accts__hint">密码只加密保存在这台电脑上；邮件按需读取，只读，不会代你发信。</p>
        </div>
      ) : (
        <form
          className="cz-mail-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run('save');
          }}
        >
          <div className="cz-mail-form__title">{editing ? '编辑邮箱' : '添加邮箱'}</div>
          {accounts.length === 0 && (
            <p className="cz-mail-accts__hint">密码只加密保存在这台电脑上；邮件按需读取，只读，不会代你发信。</p>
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
            {preset?.note && (
              <span className="ui-field__hint">
                {preset.note}
                {preset.helpUrl && (
                  <>
                    {' '}
                    <a className="ui-link" href={preset.helpUrl} target="_blank" rel="noreferrer">打开设置页</a>
                  </>
                )}
              </span>
            )}
          </div>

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

          {result && (
            <div className={result.ok ? 'cz-mail-ok' : 'cz-mail-err'} role={result.ok ? 'status' : 'alert'}>
              {result.text}
            </div>
          )}

          <div className="cz-mail-form__ops">
            {accounts.length > 0 && (
              <Button type="button" variant="ghost" onClick={() => setEditing(null)} disabled={!!busy}>取消</Button>
            )}
            <Button type="button" variant="neutral" loading={busy === 'test'} disabled={!!busy} onClick={() => void run('test')}>测试连接</Button>
            <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!!busy}>
              {busy === 'save' ? '正在连接…' : editing ? '保存' : '连接并添加'}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
