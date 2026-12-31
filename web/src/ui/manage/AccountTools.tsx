import { useEffect, useRef, useState } from 'react';
import './account-tools.css';
import { PageHead } from './shell';
import { AccountCatalog } from './AccountModelsDialog';
import { accountFacts } from './accountFacts';
import type { AccountActionName, AccountFamily, AccountKind, ApiModelMap, ManagedAccountView } from '@cosyee/shared';
import { Button, Dialog, Stack } from '../kit';
import { DialogError } from '../sidebar/accountDialogParts';
import { ModelMapTable } from '../sidebar/ModelMapTable';
import { PiModelsDialog } from '../sidebar/PiModelsDialog';
import type { ManageClient } from './client';

interface Props {
  client: ManageClient;
  kind: AccountKind;
  family: AccountFamily;
  account?: ManagedAccountView;
  close(): void;
  reload(): void;
}

export function AccountTools({ client, kind, family, account, close, reload }: Props) {
  const id = account?.id ?? '';
  const row = account && client.getAccountDisplayMeta?.(kind, id)?.row;
  const tag = row && 'apiTag' in row ? row.apiTag : null;
  const label = account?.label ?? '';
  const locked = useRef(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<AccountFamily | 'kirocli'>();
  const [pi, setPi] = useState(false);
  const [review, setReview] = useState<{ title: string; apply: () => Promise<unknown> }>();
  const [map, setMap] = useState<{ tag?: string; value: ApiModelMap; options?: string[]; members?: number }>();
  const [ownMap, setOwnMap] = useState<ApiModelMap | null>();
  const facts = account && accountFacts(account, row);
  const supports = (name: AccountActionName) => facts?.actions.some(a => a.name === name);
  const run = async (task: () => Promise<unknown>, finish = true) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true); setError(''); setMessage('');
    try {
      await task();
      if (finish) { reload(); close(); }
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败，请重试'); }
    finally { locked.current = false; setBusy(false); }
  };
  const source = row?.family === 'claude' ? row : undefined;
  const follows = source?.modelMap?.followsGroup || source?.api?.followsGroup;
  const current = ownMap !== undefined ? ownMap : follows ? null : source?.api?.models ?? source?.kiro?.models;
  const loadGroup = (tag: string) => run(async () => {
    const result = await client.groupModelMap(tag);
    setMap({ tag, value: result.models ?? {}, members: result.members, options: result.options });
  }, false);
  if (pi) return <PiModelsDialog id={id} title={label || id} onClose={() => setPi(false)} load={async body => {
    if (body.action === 'save') {
      await client.runAction(kind, id, 'manage-models', body.range === 'specified' ? { mode: 'list', models: body.models ?? [] } : { mode: 'auto' });
      reload();
      return { range: body.range ?? 'auto', models: body.models ?? [] };
    }
    const data = await client.runAction(kind, id, 'models-view', { preview: body.action === 'preview' }) as {
      range: 'auto' | 'specified'; models: string[];
    };
    return { range: data.range, models: data.models };
  }} />;
  if (map && account) return <MappingEditor client={client} account={account} initial={map}
    restore={map.tag ? '清除映射' : tag ? '跟随分组' : source?.modelMap?.autoUpdates ? '恢复自动' : '恢复默认'}
    close={() => setMap(undefined)} saved={models => {
      if (!map.tag) setOwnMap(models);
      setMap(undefined); setMessage('模型映射已更新'); setError(''); reload();
    }} />;
  if (account) return <>
    <PageHead title="模型与别名" meta={label || id} onBack={close} />
    <div className="cz-mc-body acct-tools">
      <Stack gap="3">
        <div className="acct-tools__actions">
          {kind === 'kiro' && <Button size="sm" onClick={() => setCatalog(catalog === 'kirocli' ? family : 'kirocli')}>
            {catalog === 'kirocli' ? '查看 Kiro 模型' : '查看 Kiro CLI 模型'}</Button>}
          {supports('manage-models') && supports('models-view') && <Button size="sm" onClick={() => setPi(true)}>管理模型</Button>}
          {supports('model-map') && <>
            <Button size="sm" onClick={() => setMap({ value: current ?? {} })}>账号模型映射</Button>
            {tag && <Button size="sm" disabled={busy} onClick={() => loadGroup(tag)}>组模型映射 · {tag}</Button>}
          </>}
        </div>
        {error && <DialogError>{error}</DialogError>}
        {message && <span role="status">{message}</span>}
        <AccountCatalog key={catalog ?? family} client={client} backend={catalog ?? family} account={id} />
      </Stack>
    </div>
  </>;
  return <Dialog title="清理账号" dismiss="form" onClose={close} busy={busy || !!review} className="acct-tools">
    <fieldset className="cz-mg-tools" disabled={busy || !!review}>
        <Button onClick={() => setReview({ title: `清理 ${family} 系列的重复账号？`, apply: async () => {
          const result = await client.dedupe(family);
          setMessage(`已移除 ${result.removed} 个，跳过 ${result.skipped} 个`); reload(); return 'stay';
        } })}>清理重复账号</Button>
        <b>已移除账号</b>
        {client.removed().filter(r => r.family === family).map(r => <Button key={r.id} onClick={() => setReview({
          title: `彻底清理「${r.label || r.id}」？本地数据删除后无法恢复。`, apply: () => {
            if (!client.removed().some(now => now.kind === r.kind && now.id === r.id && now.removedAt === r.removedAt)) throw new Error('移除记录已变化，请重新确认');
            return client.purge(r.kind, r.id);
          },
        })}>彻底清理 · {r.label || r.id}</Button>)}
    </fieldset>
    {message && <p role="status">{message}</p>}
    {error && <DialogError>{error}</DialogError>}
    {review && <Dialog title={review.title} alert dismiss="form" onClose={() => setReview(undefined)}>
      <Button data-autofocus onClick={() => setReview(undefined)}>取消</Button>
      <Button variant="danger" onClick={() => {
        setReview(undefined);
        void run(async () => { if (await review.apply() !== 'stay') { reload(); close(); } }, false);
      }}>确认</Button>
    </Dialog>}
  </Dialog>;
}

const discardGuard = { text: '放弃未保存的修改？', discard: '放弃修改', keep: '继续编辑' };

function MappingEditor({ client, account, initial, restore, close, saved }: {
  client: ManageClient;
  account: ManagedAccountView;
  initial: { tag?: string; value: ApiModelMap; members?: number; options?: string[] };
  restore: string;
  close(): void;
  saved(models: ApiModelMap | null): void;
}) {
  const { kind, id, place } = account;
  const { tag } = initial;
  const manual = !tag && kind === 'api' && place === 'vm';
  const [value, setValue] = useState(initial.value);
  const [options, setOptions] = useState(initial.options ?? []);
  const [fetching, setFetching] = useState(false);
  const [hint, setHint] = useState<string | null>(manual ? '虚拟机账号请手动填写模型。' : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [review, setReview] = useState<ApiModelMap | null>();
  const locked = useRef(false);
  const [pendingExtra, setPendingExtra] = useState(false);
  const dirty = pendingExtra || JSON.stringify(value) !== JSON.stringify(initial.value);
  // 候选只是辅助，加载期间也允许编辑；结果不得覆盖已输入的映射。
  useEffect(() => {
    if (manual || initial.options) return;
    let active = true;
    setFetching(true);
    void client.modelMap(kind, id).then(result => {
      if (active) setOptions(result.models);
    }, () => { if (active) setHint('无法获取模型列表，可手动填写。'); })
      .finally(() => { if (active) setFetching(false); });
    return () => { active = false; };
  }, [client, id, kind, manual, initial.options]);
  const fetchOptions = async () => {
    setFetching(true);
    try {
      const next = tag ? (await client.groupModelMap(tag)).options : kind === 'api'
        ? (await client.previewApiModels({ id })).models : (await client.modelMap(kind, id)).models;
      setOptions(next); setHint(`已获取 ${next.length} 个模型`);
    } catch { setHint('无法获取模型列表，可手动填写。'); }
    finally { setFetching(false); }
  };
  const save = async (models: ApiModelMap | null) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true); setError(''); setReview(undefined);
    try {
      if (tag) await client.saveGroupModelMap(tag, models);
      else await client.runAction(kind, id, 'model-map', { models });
      saved(models);
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败，请重试'); }
    finally { locked.current = false; setBusy(false); }
  };
  const submit = (models: ApiModelMap | null) => tag ? setReview(models) : void save(models);
  return <Dialog title={tag ? `共享映射 · ${tag}` : '账号模型映射'} size="xl" dismiss="form" onClose={close}
    className="acct-tools" scrimClassName="acct-tools-layer" busy={busy || review !== undefined} guard={dirty ? discardGuard : null}
    footer={d => <>
      {error && <DialogError>{error}</DialogError>}
      <Button disabled={busy} onClick={() => submit(null)}>{restore}</Button>
      <Button disabled={busy} onClick={d.close}>取消</Button>
      <Button variant="primary" disabled={busy || !dirty || pendingExtra} onClick={() => submit(value)}>保存映射</Button>
    </>}>
    <fieldset className="acct-tools__form" disabled={busy || review !== undefined}>
      <ModelMapTable value={value} onChange={setValue} options={options} fetching={fetching} hint={hint}
        manualOnly={manual} onFetch={fetchOptions} onPendingExtra={setPendingExtra} />
      {pendingExtra && <span role="status">请先添加模型，或清空待添加的模型名。</span>}
    </fieldset>
    {review !== undefined && <Dialog title={`修改「${tag}」的共享映射？涉及 ${initial.members} 个账号。`} alert dismiss="form"
      className="acct-tools" onClose={() => setReview(undefined)} footer={<>
        <Button data-autofocus onClick={() => setReview(undefined)}>取消</Button>
        <Button variant="danger" onClick={() => save(review)}>确认</Button>
      </>}><span>{review === null ? '清除映射' : '保存映射'}</span></Dialog>}
  </Dialog>;
}
