import type { KeepLoginItem } from '@cosyee/shared';
import { loginStatus } from '../../login/loginFormat';
import { useLayoutEffect, useRef, useState } from 'react';
import type { VaultItemView } from '../../../core/vault/memoTypes';
import { copySecretWithClear } from '../../../core/vault/memoStore';
import { BrowserProfilePicker, useBrowserProfiles } from '../../browser/useBrowserProfiles';
import { openInPanel } from '../../browser/links';
import { Button, DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, IconButton, StatusDot, SortableList, TextField } from '../../kit';
import { Icon } from '../../icons/Icon';
import { startAccountAuth } from '../../sidebar/authProfile';
import { useAccountGroup, type AccountRow } from './useAccountGroup';
import './AccountGroup.css';

const providers = [
  ['codex','OpenAI · Codex'], ['login','Claude'], ['agy','Antigravity'], ['kiro','Kiro'],
  ['codebuddy','CodeBuddy'], ['dsh','DSH'], ['pi','Pi'],
] as const;

function website(input: string) {
  try {
    const url = new URL(input.includes('://') ? input : 'https://' + input);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* 编辑时显示校验提示 */ }
  return '';
}

function siteHost(url: string) {
  const href = website(url.trim());
  return href ? new URL(href).hostname.replace(/^www\./, '') : '';
}

function matchLogin(row: AccountRow, rows: AccountRow[], groupUrl: string, groupId: string, records: readonly KeepLoginItem[]) {
  const host = siteHost(row.url || groupUrl);
  if (!host || !row.profile || !records.length) return;
  const account = row.account.trim().toLowerCase();
  const candidates = records.filter(k => k.profile === row.profile &&
    (!k.vaultItemId || k.vaultItemId === groupId) &&
    k.expectHost.toLowerCase().replace(/^www\./, '') === host);
  const exact = candidates.filter(k => account && k.account?.trim().toLowerCase() === account);
  if (exact.length) {
    const linked = exact.filter(k => k.vaultItemId === groupId);
    if (linked.length) return linked.length === 1 ? linked[0] : undefined;
    return exact.length === 1 ? exact[0] : undefined;
  }
  if (candidates.length !== 1 || candidates[0].account?.trim()) return;
  if (rows.some(r => r.id !== row.id && r.profile === row.profile && siteHost(r.url || groupUrl) === host)) return;
  return candidates[0];
}

type Props = { keepLoginItems?: readonly KeepLoginItem[]; options?: Parameters<typeof useAccountGroup>[1]; item: VaultItemView; toast: (msg: string) => void; used: () => void };

export function AccountGroup({ item, toast, used, options, keepLoginItems = [] }: Props) {
  const group = useAccountGroup(item, options);
  const browser = useBrowserProfiles();
  const [expanded, setExpanded] = useState<{ group: string; row: string }>();
  const activeId = expanded?.group === item.id ? expanded?.row : undefined;
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [draft, edit] = useState<AccountRow>();
  const [authorizing, setAuthorizing] = useState('');
  const [remove, setRemove] = useState('');
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const valid = (id: string) => browser.profiles.some(p => p.id === id);
  const [prompt, setPrompt] = useState<'website' | 'profile' | 'otp' | 'password' | 'account'>();
  const form = useRef<HTMLFieldSetElement>(null);
  const needsSite = prompt === 'website' && draft && !website(draft.url.trim() || group.url);
  const needsProfile = (prompt === 'website' || prompt === 'profile') && draft && !valid(draft.profile);
  useLayoutEffect(() => {
    if (!prompt) return;
    const field = form.current?.querySelector<HTMLElement>('.cz-missing input, .cz-missing .ui-select');
    field?.focus();
    field?.scrollIntoView?.({ block: 'nearest' });
  }, [prompt]);
  const close = () => { setPrompt(undefined); setShown({}); edit(undefined); setRemove(''); };
  const editing = !!draft || !!remove;
  const rowsById = new Map(group.rows.map(r => [r.id, r]));
  const orderedRows = pendingOrder && pendingOrder.length === group.rows.length
    ? pendingOrder.map(id => rowsById.get(id)).filter((r): r is AccountRow => !!r)
    : group.rows;
  const displayRows = orderedRows.length === group.rows.length ? orderedRows : group.rows;
  const reorder = async (ids: string[]) => {
    if (editing || group.busy) return;
    const next = ids.map(id => rowsById.get(id)).filter((r): r is AccountRow => !!r);
    if (next.length !== group.rows.length) return;
    setPendingOrder(ids);
    try {
      await group.save(next, group.url);
    } catch {
      toast('排序保存失败，请重试');
    } finally {
      setPendingOrder(null);
    }
  };
  const save = async () => {
    if (group.busy) return;
    const input = (draft?.url ?? '').trim();
    const url = input ? website(input) : '';
    if (input && !url) return toast('请填写有效的 HTTP 或 HTTPS 网址');
    let rows = group.rows;
    if (draft) {
      if (!draft.account.trim()) return toast('请填写账号');
      if (draft.profile && !valid(draft.profile)) return toast('请重新选择浏览器身份');
      if (draft.fields.some(f => !f.key.trim() || !f.value)) return toast('请填写字段名称和内容');
      const row = { ...draft, url, alias: draft.alias.trim(), account: draft.account.trim() };
      rows = rows.some(r => r.id === row.id) ? rows.map(r => r.id === row.id ? row : r) : [...rows, row];
    } else if (remove) rows = rows.filter(r => r.id !== remove);
    try {
      await group.save(rows, group.url);
      close();
    } catch { toast('保存失败，已保留编辑内容'); }
  };
  const copy = async (row: AccountRow, value: string, label: string, mode?: 'otp' | 'password') => {
    if (mode === 'otp' ? !row.hasOtp : mode === 'password' ? !row.hasPassword : !value) {
      setPrompt(mode ?? 'account');
      edit(row);
      return;
    }
    try {
      const ok = mode === 'otp' ? await group.copyOtp(row)
        : mode === 'password' ? await group.copyPassword(row) : await copySecretWithClear(value);
      if (ok) {
        used();
        toast(label + '已复制');
        return;
      }
    } catch { /* 不在提示中回显敏感值 */ }
    toast(mode === 'otp' ? '请检查动态码配置或剪贴板权限' : '复制失败');
  };
  const open = (row: AccountRow, auth = false) => {
    const href = website(row.url || group.url);
    if ((!auth && !href) || !valid(row.profile)) {
      setPrompt(auth ? 'profile' : 'website');
      edit(row);
      return;
    }
    if (auth) return setAuthorizing(row.id);
    if (!openInPanel(href, row.profile)) toast('内置浏览器暂不可用');
  };
  const rowStatus = (row: AccountRow) => {
    const record = valid(row.profile) && matchLogin(row, group.rows, group.url, item.id, keepLoginItems);
    const status = record ? loginStatus(record, Date.now()) : undefined;
    return <span className="cz-group-status">
      <StatusDot tone={status?.tone ?? 'muted'} />
      {status?.label ?? '未确认'} · {row.account || '未填写账号'}
    </span>;
  };
  return <section className="cz-group" aria-label="账号条目">
    <div className="cz-group-line">
      <Button size="sm" disabled={editing || group.busy} onClick={() => edit({
        id: crypto.randomUUID(), alias: '', account: '', password: '', otp: '', url: '', profile: '', fields: [],
      })}>＋ 新增条目</Button>
    </div>
    {group.error && <span role="alert">{group.error}</span>}
    {editing && <fieldset ref={form} disabled={group.busy}>
      {remove && <strong>确认删除「{group.rows.find(r => r.id === remove)?.alias || group.rows.find(r => r.id === remove)?.account}」？</strong>}
      {draft && <>
        {([['alias','别名'],['account','账号'],['password','密码'],['otp','动态码密钥'],['url','网站']] as const).map(([key, label]) => {
          const missing = key === 'url' ? needsSite : key === prompt && !draft[key].trim();
          return <div className={missing ? 'cz-group-field cz-missing' : 'cz-group-field'} key={key}><span>{label}</span><TextField invalid={!!missing} aria-label={label} value={draft[key]} autoComplete="off"
            type={(key === 'password' || key === 'otp') && !shown[key] ? 'password' : 'text'}
            suffix={key === 'password' || key === 'otp' ? (
              <IconButton type="button" size="sm" aria-label={(shown[key] ? '隐藏' : '显示') + label}
                onMouseDown={e => e.preventDefault()}
                onClick={() => setShown(prev => ({ ...prev, [key]: !prev[key] }))}>
                <Icon name={shown[key] ? 'eye-off' : 'eye'} size={16} />
              </IconButton>
            ) : undefined}
            placeholder={key === 'url' ? group.url || '留空继承组网站'
              : (key === 'password' && draft.hasPassword) || (key === 'otp' && draft.hasOtp) ? '已保存，留空不修改' : undefined}
            onChange={e => edit({ ...draft, [key]: e.target.value })} />
            {missing && <small role="alert">{key === 'url' ? '请填写有效的网站地址' : '请填写' + label}</small>}
          </div>;
        })}
        <div className={needsProfile ? 'cz-missing' : undefined}>
          <BrowserProfilePicker profiles={browser.profiles} value={draft.profile} allowEmpty emptyLabel="选择浏览器身份"
            suggestedName={draft.alias || draft.account} onCreateProfile={browser.createProfile}
            onChange={profile => edit({ ...draft, profile })} />
          {needsProfile && <small role="alert">请选择浏览器身份</small>}
        </div>
        {draft.fields.map((field,i) => <div className="cz-group-line" key={i}>
          {(['key','value'] as const).map(k => <TextField key={k} value={field[k]} autoComplete="off"
            type={k === 'value' ? 'password' : 'text'} aria-label={k === 'key' ? '字段名' : '字段内容'}
            placeholder={k === 'key' ? '字段名' : '字段内容'}
            onChange={e => edit({ ...draft, fields: draft.fields.map((f,j) => i === j ? { ...f, [k]: e.target.value } : f) })} />)}
          <Button size="sm" variant="ghost" onClick={() => edit({ ...draft, fields: draft.fields.filter((_,j) => i !== j) })}>移除</Button>
        </div>)}
        <Button size="sm" variant="ghost" onClick={() => edit({ ...draft, fields: [...draft.fields, { key: '', value: '' }] })}>＋ 添加字段</Button>
      </>}
      <div className="cz-group-line">
        <Button size="sm" variant="ghost" onClick={close}>取消</Button>
        <Button size="sm" variant="primary" onClick={() => void save()}>{remove ? '确认删除' : '保存'}</Button>
      </div>
    </fieldset>}
    {displayRows.length > 0 && <SortableList
      className="cz-group-list"
      label="账号条目"
      disabled={editing || group.busy}
      onReorder={ids => void reorder(ids)}
      items={displayRows.map((row, index) => ({
        id: row.id,
        summary: <>
          <div className="cz-group-line">
            <div className="cz-group-info"><button type="button" className="cz-group-name" disabled={editing}
              aria-expanded={activeId === row.id}
              onClick={() => setExpanded(activeId === row.id ? undefined : { group: item.id, row: row.id })}>
              {row.alias || '账号' + (index + 1)}</button>
              {rowStatus(row)}
            </div>
            <div className="cz-group-line">
              <Button size="sm" disabled={editing} onClick={() => void copy(row,row.account,'账号')}>账号</Button>
              <Button size="sm" disabled={editing} onClick={() => void copy(row,'','密码','password')}>密码</Button>
              <Button size="sm" disabled={editing} onClick={() => void copy(row,'','动态码','otp')}>动态码</Button>
              <Button size="sm" disabled={editing} title={(row.url || group.url || '设置网站') + ' · ' + (row.profile ? browser.profileLabel(row.profile) : '未绑定')} onClick={() => open(row)}>访问页面</Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild><IconButton size="sm" disabled={editing} aria-label="条目操作"><Icon name="more" size={15} /></IconButton></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => open(row,true)}>授权到 AI 账号</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => edit(row)}>编辑条目</DropdownMenuItem>
                  <DropdownMenuItem className="cz-vault-menu-danger" onSelect={() => setRemove(row.id)}>删除条目</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          {authorizing === row.id && !editing && <div className="cz-group-line" role="group" aria-label="选择授权服务商">
            {providers.map(([kind, label]) => <Button size="sm" key={kind} onClick={() => {
              setAuthorizing('');
              if (!valid(row.profile)) return toast('请重新选择浏览器身份');
              startAccountAuth(row.profile, kind);
            }}>{label}</Button>)}
            <Button size="sm" variant="ghost" onClick={() => setAuthorizing('')}>取消</Button>
          </div>}
          {activeId === row.id && <div className="cz-group-details">
            <div>访问页面　{row.url || group.url || '未设置'}</div>
            <div>浏览器身份　{row.profile ? browser.profileLabel(row.profile) : '未绑定身份'}</div>
            {!!row.fields.length && <div className="cz-group-line">{row.fields.map((f,i) =>
              <Button size="sm" key={i} onClick={() => void copy(row,f.value,f.key)}>{f.key}</Button>)}</div>}
          </div>}
        </>,
      }))}
    />}
  </section>;
}
