import { useEffect, useState } from 'react';
import type { MainEngineId } from '@cosyee/shared';
import type { AccountModels, ModelEdit } from '../../core/accountModels';
import { effortLabel } from '../../core/effort';
import { Button, Dialog, TextField } from '../kit';
import { DialogError } from '../sidebar/accountDialogParts';
import type { ManageClient } from './client';

export function AccountModelsDialog({ client, backend, account, label, close }: {
  client: ManageClient; backend: MainEngineId; account: string; label: string; close(): void;
}) {
  const [data, setData] = useState<AccountModels>();
  const [busy, setBusy] = useState<'read' | ModelEdit['op'] | null>('read');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<{ id: string; alias: string }>();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  useEffect(() => {
    let active = true;
    client.accountModels(backend, account).then(result => {
      if (active) setData(result);
    }, e => { if (active) setError(e instanceof Error ? e.message : '无法读取模型目录'); })
      .finally(() => { if (active) setBusy(null); });
    return () => { active = false; };
  }, [client, backend, account]);
  const apply = async (edit: ModelEdit) => {
    if (busy) return;
    setBusy(edit.op); setError('');
    try {
      setData(await client.accountModels(backend, account, edit));
      setDraft(undefined);
    } catch (e) { setError(e instanceof Error ? e.message : '模型目录更新失败'); }
    finally { setBusy(null); }
  };
  const list = data?.list;
  const models = list?.models ?? [];
  const needle = query.trim().toLowerCase();
  const matches = needle ? models.filter(m => `${m.value} ${m.displayName}`.toLowerCase().includes(needle)) : models;
  return <Dialog title={`可用模型 · ${label}`} dismiss="form" onClose={close}>
    <div className="cz-mg-catalog">
      <div className="cz-mg-tools">
        <span role="status">{busy === 'read' ? '正在读取…' : list ? `${models.length} 个模型 · ${new Date(list.at).toLocaleString()} 更新` : '暂无模型目录'}</span>
        <Button size="sm" disabled={!!busy || !!draft} onClick={() => apply({ op: 'refresh' })}>{busy === 'refresh' ? '刷新中…' : '刷新模型'}</Button>
      </div>
      {error && <DialogError>{error}</DialogError>}
      {models.length > 10 && <TextField aria-label="筛选模型" placeholder="搜索模型 ID 或别名" value={query} disabled={!!draft}
        onChange={e => { setQuery(e.target.value); setLimit(30); }} />}
      {needle && !matches.length && <span>没有匹配的模型</span>}
      {matches.slice(0, limit).map(m => {
        const alias = data?.aliases[m.value] ?? (m.displayName === m.value ? '' : m.displayName);
        return <div key={m.value} className="cz-mg-catalog-row">
          <div title={m.value}><strong>{alias || m.value}</strong>{alias && alias !== m.value && <div>{m.value}</div>}
            <div>{m.efforts.length ? `强度：${m.efforts.map(e => effortLabel(e) + (e === m.defaultEffort ? '（默认）' : '')).join(' / ')}` : '不支持调整强度'}</div>
          </div>
          {draft?.id === m.value ? <form className="cz-mg-tools" onSubmit={e => {
            e.preventDefault(); void apply({ op: 'alias', modelId: m.value, alias: draft.alias.trim() });
          }}>
            <TextField autoFocus aria-label="模型别名" placeholder="留空显示完整 ID" disabled={!!busy} value={draft.alias}
              onChange={e => setDraft({ ...draft, alias: e.target.value })} />
            <Button size="sm" type="submit" disabled={!!busy}>保存</Button>
            <Button size="sm" disabled={!!busy} onClick={() => setDraft({ ...draft, alias: '' })}>清空</Button>
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setDraft(undefined)}>取消</Button>
          </form> : <Button size="sm" variant="ghost" disabled={!!busy || !!draft} onClick={() => setDraft({ id: m.value, alias })}>编辑别名</Button>}
        </div>;
      })}
      {matches.length > limit && <Button onClick={() => setLimit(limit + 30)}>显示更多</Button>}
    </div>
  </Dialog>;
}
