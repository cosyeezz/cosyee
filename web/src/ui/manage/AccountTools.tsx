import { useEffect, useRef, useState } from 'react';
import './account-tools.css';
import { DELEGATE_MAX_RUNS_LIMIT } from '@cosyee/shared';
import { AccountModelsDialog } from './AccountModelsDialog';
import { accountFacts } from './accountFacts';
import type { AccountActionName, AccountDisplayGroup, AccountFamily, AccountKind, ApiModelMap, ManagedAccountView } from '@cosyee/shared';
import { Button, Dialog, Select, Stack, Switch, TextField } from '../kit';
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
  // 固定打开时的基线，刷新和推送不覆盖编辑中的字段；逐项写成功后才推进对应基线。
  const [saved, setSaved] = useState(() => ({
    label: (row?.label ?? account?.label ?? '').trim(), apiTag: tag ?? '', max: account?.maxRuns ?? null,
    group: row?.displayGroupId ?? '', shown: !!row?.showInQuota,
    probe: !!(row && 'resetProbe' in row && row.resetProbe?.enabled),
  }));
  const [label, setLabel] = useState(saved.label);
  const [groupName, setGroupName] = useState('');
  const [apiTag, setApiTag] = useState(saved.apiTag);
  const [max, setMax] = useState(String(saved.max ?? ''));
  const [group, setGroup] = useState(saved.group);
  const [shown, setShown] = useState(saved.shown);
  const [probe, setProbe] = useState(saved.probe);
  const locked = useRef(false);
  const [groupError, setGroupError] = useState(false);
  const [groups, setGroups] = useState<AccountDisplayGroup[]>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<AccountFamily | 'kirocli'>();
  const [pi, setPi] = useState(false);
  const [review, setReview] = useState<{ title: string; apply: () => Promise<unknown> }>();
  const [map, setMap] = useState<{ tag?: string; value: ApiModelMap; options?: string[]; members?: number }>();
  const [ownMap, setOwnMap] = useState<ApiModelMap | null>();
  useEffect(() => {
    let active = true;
    void client.groups().then(list => {
      if (active) setGroups(list.filter(g => g.family === family));
    }, () => { if (active) setGroupError(true); });
    return () => { active = false; };
  }, [client, family]);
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
  const invalid = !!max && (!/^\d+$/.test(max) || +max < 1 || +max > DELEGATE_MAX_RUNS_LIMIT);
  const draft = { label: label.trim(), apiTag: apiTag.trim(), max: max ? +max : null, group, shown, probe };
  const invalidTag = draft.apiTag !== saved.apiTag && !!draft.apiTag && !/^[a-z0-9_-]{1,16}$/i.test(draft.apiTag);
  const writes: { key: keyof typeof saved; title: string; apply: () => Promise<unknown> }[] = [
    { key: 'label', title: '备注', apply: () => client.setLabel(kind, id, draft.label) },
    { key: 'apiTag', title: 'API 标签', apply: () => client.runAction(kind, id, 'api-tag', { tag: draft.apiTag || null }) },
    { key: 'max', title: '并发上限', apply: () => client.setMaxRuns(kind, id, draft.max) },
    { key: 'probe', title: '自动重置探测', apply: () => client.runAction(kind, id, 'reset-probe-enabled', { enabled: probe }) },
    { key: 'group', title: '展示分组', apply: () => client.setDisplayGroup(kind, id, group || null) },
    { key: 'shown', title: '额度面板', apply: () => client.setShown(kind, id, shown) },
  ];
  const changes = writes.filter(({ key }) => saved[key] !== draft[key]);
  const save = () => run(async () => {
    for (const [index, change] of changes.entries()) {
      const { key } = change;
      try { await change.apply(); }
      catch (e) {
        if (index) reload();
        throw new Error(`${index ? `已保存 ${index} 项。` : ''}${change.title}保存失败：${e instanceof Error ? e.message : '请重试'}`);
      }
      setSaved(prev => ({ ...prev, [key]: draft[key] }));
    }
  });
  const source = row?.family === 'claude' ? row : undefined;
  const follows = source?.modelMap?.followsGroup || source?.api?.followsGroup;
  const current = ownMap !== undefined ? ownMap : follows ? null : source?.api?.models ?? source?.kiro?.models;
  const loadGroup = (tag: string) => run(async () => {
    const result = await client.groupModelMap(tag);
    setMap({ tag, value: result.models ?? {}, members: result.members, options: result.options });
  }, false);
  const name = groupName.trim();
  const title = account ? '账号设置' : '分组与清理';
  if (catalog) return <AccountModelsDialog key={`${catalog}:${id}`} client={client} backend={catalog} account={id}
    label={`${catalog} · ${account?.label || id}`} close={() => setCatalog(undefined)} />;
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
  return <Dialog title={title} dismiss="form" onClose={close} busy={busy || !!review} size="lg"
    className="acct-tools" scrimClassName="acct-tools-layer" guard={account && changes.length ? discardGuard : null}
    footer={account ? d => <>
      {error && <DialogError>{error}</DialogError>}
      {message && <span role="status">{message}</span>}
      <Button disabled={busy} onClick={d.close}>取消</Button>
      <Button variant="primary" disabled={busy || invalid || invalidTag || !changes.length} onClick={save}>保存修改</Button>
    </> : undefined}>
    <fieldset className={account ? 'acct-tools__form' : 'cz-mg-tools'} disabled={busy || !!review}>
      {account ? <Stack gap="4">
        <Stack gap="2">
          <b>基础信息</b>
          {facts?.canRename ? <label>备注<TextField aria-label="备注" placeholder="未填写" value={label} onChange={e => setLabel(e.target.value)} /></label>
            : <span>{account.label || id}</span>}
          {supports('api-tag') && <label>API 标签<TextField aria-label="API 标签" invalid={invalidTag} placeholder="留空移除标签" value={apiTag} onChange={e => setApiTag(e.target.value)} /></label>}
          {invalidTag && <DialogError>标签限 1–16 位字母、数字、下划线或短横线。</DialogError>}
        </Stack>
        <Stack gap="2">
          <b>运行</b>
          <label>并发上限<TextField aria-label="并发上限" inputMode="numeric" invalid={invalid} placeholder="留空使用默认值" value={max} onChange={e => setMax(e.target.value)} /></label>
          {invalid && <DialogError>请输入 1 至 {DELEGATE_MAX_RUNS_LIMIT} 的整数，或留空。</DialogError>}
          {supports('reset-probe-enabled') && <label>自动重置探测<Switch checked={probe} onCheckedChange={setProbe} aria-label="自动重置探测" /></label>}
          {!account.place && <span>请在账号列表选择运行位置和出口。</span>}
        </Stack>
        <Stack gap="2">
          <b>展示</b>
          {groupError ? <DialogError>无法读取展示分组</DialogError> : <label>展示分组
            <Select aria-label="展示分组" disabled={!groups || busy} value={group ? `g:${group}` : 'none'}
              options={[{ value: 'none', label: '未分组' }, ...(groups ?? []).map(g => ({ value: `g:${g.groupId}`, label: g.name }))]}
              onValueChange={value => setGroup(value === 'none' ? '' : value.slice(2))} />
          </label>}
          {facts?.quota && row && <label>在额度面板显示<Switch checked={shown} onCheckedChange={setShown} aria-label="在额度面板显示" /></label>}
        </Stack>
        <Stack gap="2">
          <b>账号维护 <small>单独生效</small></b>
          <div className="acct-tools__actions">
            <Button onClick={() => run(async () => {
              await client.refresh(kind, id); reload(); setMessage('账号已刷新');
            }, false)}>刷新账号</Button>
            {supports('create-main') && <Button onClick={() => setReview({ title: `创建主账号「${label.trim() || id}」？`, apply: async () => {
              await client.runAction(kind, id, 'create-main', label.trim() ? { label: label.trim() } : {});
              setMessage('已创建主账号'); reload(); return 'stay';
            } })}>按此备注创建主账号</Button>}
            <Button onClick={() => setCatalog(family)}>可用模型与别名</Button>
            {kind === 'kiro' && <Button onClick={() => setCatalog('kirocli')}>Kiro CLI 模型与别名</Button>}
            {supports('manage-models') && supports('models-view') && <Button onClick={() => setPi(true)}>管理模型</Button>}
            {supports('model-map') && <>
              <Button onClick={() => setMap({ value: current ?? {} })}>账号模型映射</Button>
              {tag && <Button onClick={() => loadGroup(tag)}>组模型映射 · {tag}</Button>}
            </>}
          </div>
          {supports('model-map') && tag && current === null && <span>跟随分组 · {tag}</span>}
        </Stack>
      </Stack> : <>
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
    {!account && groupError && <DialogError>无法读取展示分组</DialogError>}
    {!account && message && <p role="status">{message}</p>}
    {!account && error && <DialogError>{error}</DialogError>}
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
