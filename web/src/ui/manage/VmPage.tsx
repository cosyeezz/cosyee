import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ManagedAccountView, VmInstanceView } from '@cosyee/shared';
import { VmPolicyForm, formatBytes, vmStateLabel, vmUnavailable, vmUnavailableReason } from '../evolve/topology/dialogs';
import { Button, Dialog, StatusDot, Switch, TextField } from '../kit';
import type { ManageClient } from './client';
import { VmCliInstall } from './VmCliInstall';
import { listVms, vmAction } from './vmApi';
import type { AccountDisplayMeta, ManageEnvironment, PageNotice, RunManageTask, SnapshotState, VmTarget } from './types';
import { vmServices } from './vmServices';
import './vm-instances.css';

const NetworkTopology = lazy(() => import('../evolve/topology/NetworkTopology').then(m => ({ default: m.NetworkTopology })));

type Editor = { action: 'create' } | { action: 'rename' | 'directories' | 'stop' | 'delete'; instance: VmInstanceView };
const moving = ({ status }: VmInstanceView) => status.state === 'starting' || status.state === 'installing';
function stateText({ status, manuallyStopped }: VmInstanceView) {
  return status.state === 'stopped' && status.version ? manuallyStopped ? '手动停止' : '休眠' : vmStateLabel(status);
}

export function VmPage({ env, client, notice, busyKeys, runTask }: {
  accounts: readonly ManagedAccountView[];
  env: ManageEnvironment;
  client: ManageClient;
  getMeta?: (a: ManagedAccountView) => AccountDisplayMeta | undefined;
  notice?: PageNotice | null;
  busyKeys: ReadonlySet<string>;
  runTask: RunManageTask;
  snapshotState?: SnapshotState;
  snapshotError?: string | null;
  onRetrySnapshot?: () => void;
  target?: VmTarget | null;
}) {
  const [instances, setInstances] = useState<VmInstanceView[]>();
  const [selected, select] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [editor, edit] = useState<Editor>();
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const token = ++sequence.current;
    try {
      const rows = await listVms();
      if (token !== sequence.current) return;
      setInstances(rows);
      setError('');
      return rows;
    } catch (e) {
      if (token === sequence.current) setError(e instanceof Error ? e.message : '读取虚拟机失败');
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => { sequence.current++; };
  }, [refresh]);
  const busy = busyKeys.has('vm-instance');
  useEffect(() => {
    if (error || (!busy && !instances?.some(moving))) return;
    const timer = window.setTimeout(refresh, 1500);
    return () => window.clearTimeout(timer);
  }, [busy, instances, error, refresh]);

  const current = instances?.find(row => row.id === selected) ?? instances?.[0];
  const vmId = current?.id;
  const service = useMemo(() => vmId ? vmServices(vmId) : undefined, [vmId]);
  const apply = (id: string, action: string, params?: Record<string, unknown>) => {
    void runTask('vm-instance', async () => {
      await vmAction(id, action, params);
      const rows = await refresh();
      if (action === 'create') select(rows?.find(row => row.name === params?.name)?.id);
    }, { pending: '正在处理虚拟机操作…', refresh: true });
  };
  async function confirm(instance: VmInstanceView, action: 'stop' | 'delete') {
    // 确认时重新读占用，不用打开页面时的旧名单。
    const row = (await refresh())?.find(item => item.id === instance.id);
    if (row) edit({ action, instance: row });
  }
  return (
    <section className="cz-mg-page" aria-label="虚拟机">
      <div className="cz-am-main__head">
        <h3 className="cz-am-main__title">虚拟机</h3>
        <div className="cz-am-head-acts">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void refresh(); setRevision(value => value + 1); }}>刷新</Button>
          <Button size="sm" disabled={busy || !instances} onClick={() => edit({ action: 'create' })}>新建虚拟机</Button>
        </div>
      </div>
      {notice && <div className={`cz-mg-notice${notice.tone === 'danger' ? ' is-bad' : ''}`} role={notice.tone === 'danger' ? 'alert' : 'status'}>{notice.text}</div>}
      {error && <div className="cz-mg-notice is-bad" role="alert">{error} <Button size="sm" onClick={() => void refresh()}>重试</Button></div>}
      {!instances && !error && <div className="cz-mg-state" role="status">正在读取虚拟机…</div>}
      {instances?.length === 0 && <div className="cz-mg-state">还没有虚拟机。新建后可安装运行环境。</div>}
      {instances && current && <div className="cz-mg-scroll" key={current.id}>
        <div className="cz-vms-scroll">
        <div className="cz-mg-vm">
          <div className="cz-vms-row" role="group" aria-label="选择虚拟机">
            {instances.map(row => <Button key={row.id} size="sm" variant={row === current ? 'neutral' : 'ghost'} aria-pressed={row === current} onClick={() => select(row.id)}>
              <StatusDot tone={row.status.state === 'running' ? 'ok' : row.status.state === 'fault' ? 'danger' : 'muted'} />
              <span className="cz-vms-name" title={row.name}>{row.name}</span>{stateText(row)}
            </Button>)}
          </div>
          <VmControls instance={current} host={env.hostName} disabled={busy || !!error} edit={edit}
            act={action => action === 'stop' || action === 'delete' ? void confirm(current, action) : apply(current.id, action)} />
        </div>
        <div className="cz-vms-network">
          <Suspense fallback={<span>正在加载拓扑图…</span>}>
            <NetworkTopology active key={`${revision}:${current.status.state}`} vmId={current.id} />
          </Suspense>
        </div>
        </div>
        {service && !vmUnavailable(current.status) && <>
          <div className="cz-mg-vm">
            {current.id === 'legacy' && current.status.state === 'running' && client.openVm && <Button size="sm" onClick={() => void runTask('vm-open', () => Promise.resolve(client.openVm?.()), { refresh: false })}>打开虚拟机内部</Button>}
            <VmPolicyForm key={current.id} service={service} />
          </div>
          <VmCliInstall key={`${current.id}:${current.status.state}`} client={service} locked={busy || !!error} />
        </>}
      </div>}
      {editor && <VmEditor editor={editor} close={() => edit(undefined)} apply={apply} />}
    </section>
  );
}

function VmControls({ instance, host = '运行 Cosyee 的电脑', disabled, edit, act }: {
  instance: VmInstanceView; host?: string; disabled: boolean; edit: (editor: Editor) => void; act: (action: string) => void;
}) {
  const { status: vm, uses, accounts, directories, manuallyStopped } = instance;
  const off = vmUnavailable(vm);
  const install = vm.state === 'missing' || (vm.state === 'stopped' && !vm.version) || vm.state === 'fault';
  const note = off ? vmUnavailableReason(vm) : vm.needs === 'restart' ? `请重启 ${host}，再回来继续安装。`
    : vm.needs === 'wsl' ? `安装时 ${host} 上会弹出管理员确认，装完可能需要重启电脑。`
    : vm.state === 'fault' ? vm.reason : vm.state === 'stopped' && vm.version ? manuallyStopped ? '已手动停止，任务不会自动启动它。' : '新任务会自动唤醒这台虚拟机。' : '';
  const details = [instance.distro, vm.version && `版本 ${vm.version}`, vm.diskBytes != null && `磁盘 ${formatBytes(vm.diskBytes)}`,
    vm.memoryBytes != null && `内存 ${formatBytes(vm.memoryBytes)}`, `${accounts.length} 个账号`, `${uses.length} 项占用`];
  return <>
    <p className="cz-mg-vm__meta">{details.filter(Boolean).join(' · ')}</p>
    {note && <p className={vm.state === 'fault' ? 'is-bad' : undefined} role="status">{note}</p>}
    {moving(instance) && vm.progress != null && <div className="cz-mg-progress"><progress aria-label="进度" value={vm.progress} max={1} />{Math.round(vm.progress * 100)}%</div>}
    <div className="cz-vms-row">
      {!off && !moving(instance) && <>
        {install ? <Button size="sm" disabled={disabled} onClick={() => act('install')}>{vm.state === 'fault' ? '重试安装' : vm.state === 'stopped' || vm.needs === 'restart' ? '继续安装' : '安装虚拟机'}</Button>
          : vm.state === 'running' ? <Button size="sm" disabled={disabled} onClick={() => act('sleep')}>休眠</Button>
          : <Button size="sm" disabled={disabled} onClick={() => act('start')}>启动虚拟机</Button>}
        {(!install && !manuallyStopped || vm.state === 'fault') && <Button size="sm" disabled={disabled} onClick={() => act('stop')}>停止</Button>}
        {!install && <Button size="sm" disabled={disabled} onClick={() => act('update')}>更新</Button>}
      </>}
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => edit({ action: 'rename', instance })}>重命名</Button>
      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => edit({ action: 'directories', instance })}>额外目录 ({directories.length})</Button>
      <Button size="sm" variant="ghost" disabled={disabled || moving(instance)} onClick={() => act('delete')}>删除</Button>
    </div>
  </>;
}

function VmEditor({ editor, close, apply }: { editor: Editor; close: () => void; apply: (id: string, action: string, params: Record<string, unknown>) => void }) {
  const { action } = editor;
  const vm = editor.action === 'create' ? undefined : editor.instance;
  const [name, setName] = useState(vm?.name ?? '');
  const [rows, setRows] = useState(vm?.directories ?? []);
  const deleting = action === 'delete';
  const danger = deleting || action === 'stop';
  const mapping = action === 'directories';
  const label = deleting ? '删除' : '停止';
  const title = action === 'create' ? '新建虚拟机' : action === 'rename' ? '重命名虚拟机' : `${mapping ? '额外目录 · ' : label}${vm?.name}${danger ? '？' : ''}`;
  const invalid = mapping ? rows.some(row => !row.host.trim() || !row.guest.trim()) : !danger && !name.trim();
  function patch(index: number, change: Partial<typeof rows[number]>) {
    setRows(rows.map((row, i) => i === index ? { ...row, ...change } : row));
  }
  return <Dialog className="cz-vms-editor" title={title} dismiss="form" alert={danger} onClose={close} footer={({ close: cancel, leave }) => {
    const submit = (force: boolean) => leave(() => {
      close();
      const params = danger ? { force, expected: { accounts: vm?.accounts, uses: vm?.uses } }
        : mapping ? { directories: rows.map(row => ({ ...row, host: row.host.trim(), guest: row.guest.trim() })) }
        : { name: name.trim() };
      apply(vm?.id ?? '', action, params);
    });
    return <>
      <Button data-autofocus={danger || undefined} onClick={cancel}>取消</Button>
      {danger && <Button variant="danger" onClick={() => submit(true)}>强制{label}</Button>}
      <Button variant={danger ? 'neutral' : 'primary'} disabled={invalid} onClick={() => submit(false)}>{danger ? label : action === 'create' ? '新建' : '保存'}</Button>
    </>;
  }}>
    <div className="cz-mg-vm">
      {danger && vm ? <>
        <p>占用任务：{vm.uses.map(use => `${use.kind} · ${use.id}`).join('、') || '无'}</p>
        <p>关联账号：{vm.accounts.map(a => `${a.type} · ${a.name ? `${a.name}（${a.accountId}）` : a.accountId}`).join('、') || '无'}</p>
        <p>{deleting ? '有任务或关联账号时不能直接删除。' : '有任务占用时不能直接停止。'}强制{label}会中断这台虚拟机上的任务。</p>
        {deleting ? <p><strong>虚拟机及其数据删除后无法恢复。强制删除还会一并删除关联账号及其隔离凭据。</strong></p> : <p>停止后，任务不会自动唤醒它。</p>}
      </> : mapping ? <>
        <p>仅授权这台虚拟机访问指定目录。移除后，新任务不再获得该映射。</p>
        {rows.map((row, i) => <div key={i} className="cz-vms-mapping">
          <TextField aria-label={`宿主路径 ${i + 1}`} placeholder="宿主路径，如 F:\project" value={row.host} onChange={e => patch(i, { host: e.target.value })} />
          <TextField aria-label={`客体路径 ${i + 1}`} placeholder="客体路径，如 /work" value={row.guest} onChange={e => patch(i, { guest: e.target.value })} />
          <div className="cz-vms-row"><Switch aria-label={`只读 ${i + 1}`} checked={row.readOnly} onCheckedChange={readOnly => patch(i, { readOnly })} />{row.readOnly ? '只读' : '读写'}
            <Button variant="ghost" size="sm" onClick={() => setRows(rows.filter((_, n) => i !== n))}>移除</Button>
          </div>
        </div>)}
        <Button size="sm" onClick={() => setRows([...rows, { host: '', guest: '', readOnly: true }])}>添加目录</Button>
      </> : <TextField data-autofocus aria-label="虚拟机名称" placeholder="虚拟机名称" value={name} onChange={e => setName(e.target.value)} />}
    </div>
  </Dialog>;
}
