import { useEffect, useState } from 'react';
import { DELEGATE_MAX_RUNS_LIMIT } from '@cosyee/shared';
import { accountFacts } from './accountFacts';
import type { AccountActionName, AccountDisplayGroup, AccountFamily, AccountKind, ApiModelMap, ManagedAccountView } from '@cosyee/shared';
import { Button, Dialog, TextField } from '../kit';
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
  const [label, setLabel] = useState(row?.label ?? account?.label ?? '');
  const [groupName, setGroupName] = useState('');
  const [apiTag, setApiTag] = useState(tag ?? '');
  const [max, setMax] = useState(String(account?.maxRuns ?? ''));
  const [groups, setGroups] = useState<AccountDisplayGroup[]>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [pi, setPi] = useState(false);
  const [review, setReview] = useState<{ title: string; apply: () => Promise<unknown> }>();
  const [map, setMap] = useState<{ tag?: string; value: ApiModelMap; options: string[]; members?: number }>();
  useEffect(() => {
    let active = true;
    void client.groups().then(list => {
      if (active) setGroups(list.filter(g => g.family === family));
    }, () => { if (active) setError('无法读取展示分组'); });
    return () => { active = false; };
  }, [client, family]);
  const facts = account && accountFacts(account, row);
  const supports = (name: AccountActionName) => facts?.actions.some(a => a.name === name);
  const run = async (task: () => Promise<unknown>, finish = true) => {
    if (busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      await task();
      if (finish) { reload(); close(); }
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败，请重试'); }
    finally { setBusy(false); }
  };
  const loadMap = (group?: string) => run(async () => {
    if (group) {
      const result = await client.groupModelMap(group);
      setMap({ tag: group, value: result.models ?? {}, members: result.members, options: result.options });
    } else {
      const result = await client.modelMap(kind, id);
      const own = row && ('api' in row || 'kiro' in row) && !row.modelMap?.followsGroup && !row.api?.followsGroup
        ? row.api?.models ?? row.kiro?.models : undefined;
      setMap({ value: own ?? {}, options: result.models });
    }
  }, false);
  const saveMap = (models: ApiModelMap | null) => {
    if (map?.tag) {
      const group = map.tag;
      setReview({ title: `修改「${group}」的共享映射？涉及 ${map.members} 个账号。`, apply: () => client.saveGroupModelMap(group, models) });
    } else void run(() => client.runAction(kind, id, 'model-map', { models }));
  };
  const probe = row && 'resetProbe' in row && row.resetProbe?.enabled;
  const name = groupName.trim();
  const title = account ? '账号设置' : '分组与清理';
  if (pi) return <PiModelsDialog id={id} title={label || id} onClose={close} load={async body => {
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
  return <Dialog title={title} dismiss="form" onClose={close}>
    <fieldset className="cz-mg-tools" disabled={busy || !!review}>
      {account ? <>
        {facts?.canRename && <>
          <TextField aria-label="备注" placeholder="备注" value={label} onChange={e => setLabel(e.target.value)} />
          <Button onClick={() => run(() => client.setLabel(kind, id, label.trim()))}>保存备注</Button>
        </>}
        <Button onClick={() => run(() => client.refresh(kind, id))}>刷新账号</Button>
        {!account.place && account.capabilities.places.map(place => <Button key={place} onClick={() => run(() => client.confirmInitialPlace(kind, id, place))}>
          位置设为{place === 'vm' ? '虚拟机' : '本机'}</Button>)}
        {facts?.quota && row && <Button onClick={() => run(() => client.setShown(kind, id, !row.showInQuota))}>
          {row.showInQuota ? '从额度面板隐藏' : '在额度面板显示'}</Button>}
        <TextField aria-label="并发上限" inputMode="numeric" placeholder="并发上限，留空使用默认值" value={max} onChange={e => setMax(e.target.value)} />
        <Button disabled={!!max && (!/^\d+$/.test(max) || +max < 1 || +max > DELEGATE_MAX_RUNS_LIMIT)} onClick={() => run(() => client.setMaxRuns(kind, id, max ? +max : null))}>保存并发上限</Button>
        {supports('reset-probe-enabled') && <Button onClick={() => run(() => client.runAction(kind, id, 'reset-probe-enabled', { enabled: !probe }))}>{probe ? '关闭' : '开启'}自动重置探测</Button>}
        {supports('api-tag') && <>
          <TextField aria-label="API 标签" placeholder="API 标签" value={apiTag} onChange={e => setApiTag(e.target.value)} />
          <Button onClick={() => run(() => client.runAction(kind, id, 'api-tag', { tag: apiTag.trim() || null }))}>保存 API 标签</Button>
        </>}
        {supports('create-main') && <Button onClick={() => setReview({ title: `创建主账号「${label.trim() || id}」？`, apply: async () => {
          await client.runAction(kind, id, 'create-main', label.trim() ? { label: label.trim() } : {});
          setMessage('已创建主账号'); reload(); return 'stay';
        } })}>按此备注创建主账号</Button>}
        {supports('manage-models') && supports('models-view') && <Button onClick={() => setPi(true)}>管理模型</Button>}
        {supports('model-map') && <>
          {row && ('api' in row || 'modelMap' in row) && (row.api?.followsGroup || row.modelMap?.followsGroup) && <span>跟随分组 · {tag}</span>}
          <Button onClick={() => loadMap()}>账号模型映射</Button>
          {tag && <Button onClick={() => loadMap(tag)}>组模型映射 · {tag}</Button>}
          {map && <>
            <b>{map.tag ? `共享映射 · ${map.tag}` : '账号模型映射'}</b>
            <ModelMapTable value={map.value} options={map.options} fetching={busy} hint={null}
              onChange={value => setMap({ ...map, value })} onFetch={() => run(async () => {
                const options = map.tag ? (await client.groupModelMap(map.tag)).options : supports('api-tag') ? (await client.previewApiModels({ id })).models : (await client.modelMap(kind, id)).models;
                setMap({ ...map, options });
              }, false)} />
            <Button onClick={() => saveMap(map.value)}>保存映射</Button>
            <Button onClick={() => saveMap(null)}>{map.tag ? '清除映射' : tag ? '跟随分组' : row && 'modelMap' in row && row.modelMap?.autoUpdates ? '恢复自动' : '恢复默认'}</Button>
          </>}
        </>}
        {groups && <label>展示分组 <select value={row?.displayGroupId ?? ''} onChange={e => {
          const next = e.target.value || null;
          void run(() => client.setDisplayGroup(kind, id, next));
        }}><option value="">未分组</option>{groups.map(g => <option key={g.groupId} value={g.groupId}>{g.name}</option>)}</select></label>}
      </> : <>
        <TextField aria-label="组名" placeholder="新组名" maxLength={64} value={groupName} onChange={e => setGroupName(e.target.value)} />
        <Button disabled={!name} onClick={() => run(() => client.changeGroup({ op: 'create', family, name }))}>新建展示分组</Button>
        {groups?.map(g => <div key={g.groupId}>{g.name}
          <Button disabled={!name} onClick={() => run(() => client.changeGroup({ op: 'rename', family, groupId: g.groupId, name }))}>改为新组名</Button>
          <Button onClick={() => setReview({ title: `删除分组「${g.name}」？账号将移到未分组。`, apply: () => client.changeGroup({ op: 'delete', family, groupId: g.groupId }) })}>删除分组</Button>
        </div>)}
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
      </>}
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
