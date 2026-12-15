import { defaultClient } from '../../login/loginClient';
import { RuleButton, locateLogin } from '../../login/RuleButton';
import { loginStatus } from '../../login/loginFormat';
import type { KeepLoginItem } from '@cosyee/shared';
import { api } from '../../../core/api';
import { useEffect, useState } from 'react';
import { useBrowserProfiles } from '../../browser/useBrowserProfiles';
import { Button, TextField } from '../../kit';

export function ProfileList({ onLogin = locateLogin }: { onLogin?: (id: string) => void }) {
  const { profiles, loaded, createProfile, renameProfile, reload } = useBrowserProfiles();
  const [edit, setEdit] = useState<{ id?: string; name: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [accounts, setAccounts] = useState<KeepLoginItem[]>([]);
  useEffect(() => {
    let seq = 0;
    const load = () => {
      const id = ++seq;
      void defaultClient.list().then(items => { if (id === seq) setAccounts(items); },
        () => { if (id === seq) setAccounts([]); });
    };
    load();
    const off = defaultClient.subscribe?.(load);
    return () => { ++seq; off?.(); };
  }, []);
  const [query, setQuery] = useState('');
  const [deleting, setDeleting] = useState('');
  const blocked = busy || !!edit || !!deleting;
  const visible = profiles.filter(p => p.name.toLowerCase().includes(query.trim().toLowerCase()));
  const manage = async (id: string, action: 'start' | 'stop' | 'delete') => {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (action === 'delete') await api.browserDeleteProfile(id);
      else if (action === 'stop') await api.browserStopProfile(id);
      else await api.browserTabNew(id);
      setDeleting('');
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试');
    } finally { setBusy(false); }
  };

  const save = async () => {
    const name = edit?.name.trim();
    if (!name || busy) return;
    setBusy(true);
    setError('');
    try {
      if (edit?.id) await renameProfile(edit.id, name);
      else await createProfile(name);
      setEdit(undefined);
    } catch {
      setError('身份保存失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const editor = edit && (
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <TextField autoFocus aria-label="身份名称" placeholder="输入身份名称" maxLength={32}
        disabled={busy} value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} />
      <Button size="sm" type="submit" disabled={busy || !edit.name.trim()}>保存</Button>
      <Button size="sm" type="button" variant="ghost" disabled={busy}
        onClick={() => { setEdit(undefined); setError(''); }}>取消</Button>

    </form>
  );

  return (
    <section className="vh-profiles" aria-label="浏览器身份">
      <div><strong>浏览器身份</strong>
        <Button size="sm" disabled={blocked || !loaded} onClick={() => { setQuery(''); setError(''); setEdit({ name: '' }); }}>＋ 新建身份</Button>
      </div>
      <div>
        <TextField type="search" aria-label="搜索浏览器身份" placeholder="搜索身份名称" disabled={blocked}
          value={query} onChange={e => setQuery(e.target.value)} />
        <Button size="sm" variant="ghost" disabled={blocked} onClick={reload}>刷新</Button>
      </div>
      {error && <div role="alert">{error}</div>}
      {loaded && !visible.length && <div>没有匹配的身份</div>}
      {!loaded && <div>正在读取浏览器身份…<Button size="sm" onClick={reload}>重试</Button></div>}
      {!edit?.id && editor}
      {loaded && visible.map(p => edit?.id === p.id ? <div key={p.id}>{editor}</div> : (
        <div key={p.id}>
          <strong>{p.name}</strong>
          <span>{p.running ? '运行中' : '已关闭'}</span>
          <div>
            {accounts.filter(i => i.profile === p.id).map(i => <div key={i.id}>
              <Button size="sm" variant="ghost" disabled={blocked} onClick={() => onLogin(i.id)}>
                {i.siteId} · {i.account} · {loginStatus(i, Date.now()).label}
              </Button>
              <RuleButton item={i} />
            </div>)}
          </div>
          {deleting === p.id ? (
            <div className="vh-delete-profile">
              <span>删除「{p.name}」会清除该身份的浏览器数据和本机映射，其他设备的绑定不变。删除后无法撤销。</span>
              <Button size="sm" disabled={busy} onClick={() => { setDeleting(''); setError(''); }}>取消</Button>
              <Button size="sm" disabled={busy} onClick={() => void manage(p.id, 'delete')}>确认删除</Button>
            </div>
          ) : <>
          <Button variant="ghost" size="sm" disabled={blocked}
            onClick={() => void manage(p.id, p.running ? 'stop' : 'start')}>{p.running ? '停止' : '启动'}</Button>
          <Button variant="ghost" size="sm" disabled={blocked} aria-label={'重命名' + p.name}
            onClick={() => setEdit({ id: p.id, name: p.name })}>重命名</Button>
          {p.id !== 'default' && <Button variant="ghost" size="sm" disabled={blocked} aria-label={'删除' + p.name}
            onClick={() => { setError(''); setDeleting(p.id); }}>删除</Button>}
          </>}
        </div>
      ))}
    </section>
  );
}
