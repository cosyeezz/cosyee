import { useState } from 'react';
import { useBrowserProfiles } from '../../browser/useBrowserProfiles';
import { Button, TextField } from '../../kit';

export function ProfileList() {
  const { profiles, loaded, createProfile, renameProfile, reload } = useBrowserProfiles();
  const [edit, setEdit] = useState<{ id?: string; name: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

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
      {error && <span role="alert">{error}</span>}
    </form>
  );

  return (
    <section className="vh-profiles" aria-label="浏览器身份">
      <div><strong>浏览器身份</strong>
        <Button size="sm" disabled={!!edit || !loaded} onClick={() => setEdit({ name: '' })}>＋ 新建身份</Button>
      </div>
      {!loaded && <div>正在读取浏览器身份…<Button size="sm" onClick={reload}>重试</Button></div>}
      {!edit?.id && editor}
      {loaded && profiles.map(p => edit?.id === p.id ? <div key={p.id}>{editor}</div> : (
        <div key={p.id}>
          <strong>{p.name}</strong>
          <span>{p.running ? '运行中' : '已关闭'}</span>
          <Button variant="ghost" size="sm" disabled={!!edit} aria-label={'重命名' + p.name}
            onClick={() => setEdit({ id: p.id, name: p.name })}>重命名</Button>
        </div>
      ))}
    </section>
  );
}
