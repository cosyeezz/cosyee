import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ACCOUNT_KINDS, type AccountKind, type ManagedAccountView, type VmInstanceView } from '@cosyee/shared';
import { VmPolicyForm, formatBytes, vmStateLabel, vmUnavailable, vmUnavailableReason } from '../evolve/topology/dialogs';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { Button, Dialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, SegmentedControl, StatusDot, Switch, TextField } from '../kit';
import { useDismiss } from '../sidebar/useDismiss';
import type { ManageClient } from './client';
import { ListDetail, ListItem, PageHead } from './shell';
import { VmCliInstall } from './VmCliInstall';
import { listVms, vmAction } from './vmApi';
import type { AccountDisplayMeta, ManageEnvironment, PageNotice, RunManageTask, SnapshotState, VmTarget } from './types';
import { vmServices } from './vmServices';
import './vm.css';

const NetworkTopology = lazy(() => import('../evolve/topology/NetworkTopology').then(m => ({ default: m.NetworkTopology })));
type Editor = { action: 'create' } | { action: 'stop' | 'delete'; instance: VmInstanceView };
const isKind = (type: string): type is AccountKind => (ACCOUNT_KINDS as readonly string[]).includes(type);
const moving = ({ status }: VmInstanceView) => status.state === 'starting' || status.state === 'installing';
function stateText({ status, manuallyStopped }: VmInstanceView) {
  return status.state === 'stopped' && status.version ? manuallyStopped ? '手动停止' : '休眠' : vmStateLabel(status);
}

function MachineName({ name, disabled, save }: { name: string; disabled: boolean; save(value: string): void }) {
  const [editing, edit] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const finish = (cancel: boolean, focus = true) => {
    const value = field.current?.value.trim();
    edit(false);
    if (focus) requestAnimationFrame(() => button.current?.focus());
    if (!cancel && value && value !== name) save(value);
  };
  useDismiss(editing, field, () => finish(true), { escOnly: true });
  return editing ? <TextField ref={field} aria-label="虚拟机名称" autoFocus defaultValue={name} onFocus={e => e.target.select()}
    onBlur={() => finish(false, false)} onKeyDown={e => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); finish(false); }
    }} /> : <button type="button" ref={button} className="vm-name" title={`${name} · 双击或按 F2 改名`} disabled={disabled}
    onDoubleClick={() => edit(true)} onKeyDown={e => {
      if (e.key === 'F2' || e.key === 'Enter') { e.preventDefault(); edit(true); }
    }}>{name}</button>;
}

export function VmPage({ env, notice, busyKeys, runTask, target }: {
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
  const [selected, select] = useState(target?.vmId);
  const [detail, show] = useState(!!target);
  const [view, switchView] = useState<VmTarget['view']>(target?.view ?? 'overview');
  const [editor, edit] = useState<Editor>();
  const [error, setError] = useState('');
  const [revision, revise] = useState(0);
  const sequence = useRef(0);
  useEffect(() => {
    if (!target) return;
    select(target.vmId); switchView(target.view); show(true);
  }, [target]);
  const refresh = useCallback(async () => {
    const token = ++sequence.current;
    try {
      const rows = await listVms();
      if (token !== sequence.current) return;
      setInstances(rows); setError('');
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
    if (error || editor || (!busy && !instances?.some(moving))) return;
    const timer = window.setTimeout(refresh, 1500);
    return () => window.clearTimeout(timer);
  }, [busy, instances, error, editor, refresh]);
  const current = instances?.find(row => row.id === selected) ?? instances?.[0];
  const vmId = current?.id;
  const service = useMemo(() => vmId ? vmServices(vmId) : undefined, [vmId]);
  const apply = (id: string, action: string, params?: Record<string, unknown>) => {
    void runTask('vm-instance', async () => {
      await vmAction(id, action, params);
      if (action === 'terminal') return;
      const rows = await refresh();
      if (action === 'create') { select(rows?.find(row => row.name === params?.name)?.id); switchView('overview'); show(true); }
      if (action === 'delete') { select(undefined); show(false); }
    }, { refresh: action !== 'terminal' });
  };
  async function confirm(id: string, action: 'stop' | 'delete') {
    const row = (await refresh())?.find(item => item.id === id);
    if (row) edit({ action, instance: row });
  }
  const vm = current?.status;
  const member = target?.vmId === vmId ? target?.member : undefined;
  const disabled = busy || !!error;
  const message = <>
    {notice && <div className={`cz-mg-notice${notice.tone === 'danger' ? ' is-bad' : ''}`} role={notice.tone === 'danger' ? 'alert' : 'status'}>{notice.text}</div>}
    {error && <div className="cz-mg-notice is-bad" role="alert">{error} <Button size="sm" onClick={() => void refresh()}>重试</Button></div>}
  </>;
  return <section className="vm-page cz-mg-page" aria-label="虚拟机">
    <ListDetail label="虚拟机列表" showDetail={detail && !!current} list={<>
      <PageHead title="虚拟机" />
      {instances?.map(row => <ListItem key={row.id} selected={row === current} label={row.name} meta={stateText(row)}
        icon={<StatusDot tone={row.status.state === 'running' ? 'ok' : row.status.state === 'fault' ? 'danger' : 'muted'} />}
        onClick={() => { select(row.id); show(true); }} />)}
      {!current && <>{message}<p>{instances ? '还没有虚拟机' : !error && '正在读取…'}</p></>}
      <Button size="sm" disabled={busy || !instances} onClick={() => edit({ action: 'create' })}><Icon name="plus" size={14} />新建虚拟机</Button>
    </>} detail={current && vm && service && <div className="vm-detail" key={current.id}>
      <PageHead title={<MachineName name={current.name} disabled={disabled} save={name => apply(current.id, 'rename', { name })} />}
        meta={stateText(current)} onBack={() => show(false)}>
        <SegmentedControl<VmTarget['view']> size="sm" aria-label="虚拟机视图" items={[{ value: 'overview', label: '概览' }, { value: 'topology', label: '拓扑' }]} value={view} onChange={switchView} />
        <Actions instance={current} disabled={disabled} refresh={() => { void refresh(); revise(n => n + 1); }}
          act={action => action === 'stop' || action === 'delete' ? void confirm(current.id, action) : apply(current.id, action)} />
      </PageHead>
      {message}
      {view === 'topology' ? <div className="cz-mc-body vm-network">
        <Suspense fallback="正在加载拓扑图…"><NetworkTopology key={revision} active vmId={current.id}
          focusMember={member && `account:${member.engine}:${member.id}`} /></Suspense>
      </div> : <div className="cz-mc-body vm-overview">
        <dl>{Object.entries({ 版本: vm.version || '—', 磁盘: formatBytes(vm.diskBytes), 账号: current.accounts.length, 占用任务: current.uses.length }).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {vmUnavailable(vm) ? <p>{vmUnavailableReason(vm)}</p> : vm.needs === 'restart' ? <p>请重启{env.hostName || '运行 Cosyee 的电脑'}后继续安装。</p>
          : vm.needs === 'wsl' ? <p>安装时需要管理员确认，装完可能需要重启电脑。</p> : vm.reason && <p>{vm.reason}</p>}
        {moving(current) && vm.progress != null && <progress aria-label="进度" value={vm.progress} max={1} />}
        {!vmUnavailable(vm) && <>
          <VmCliInstall key={`${revision}:${vm.state}`} client={service} running={vm.state === 'running'} locked={disabled || moving(current)} />
          <h4>休眠策略</h4><VmPolicyForm service={service} />
        </>}
        <Directories key={JSON.stringify(current.directories)} initial={current.directories} disabled={disabled} save={directories => apply(current.id, 'directories', { directories })} />
      </div>}
    </div>} />
    {editor && <VmEditor editor={editor} close={() => edit(undefined)} apply={apply} />}
  </section>;
}

function Actions({ instance, disabled, refresh, act }: { instance: VmInstanceView; disabled: boolean; refresh(): void; act(action: string): void }) {
  const { status: vm } = instance;
  const ready = !moving(instance) && !vmUnavailable(vm);
  const install = vm.state === 'missing' || (vm.state === 'stopped' && !vm.version) || vm.state === 'fault';
  const running = vm.state === 'running';
  return <>
    {ready && <Button size="sm" disabled={disabled} onClick={() => act(install ? 'install' : running ? 'terminal' : 'start')}>
      <Icon name={install ? 'download' : running ? 'terminal' : 'play'} size={14} />{install ? vm.state === 'fault' ? '重试安装' : '安装' : running ? '打开终端' : '启动'}
    </Button>}
    <DropdownMenu><DropdownMenuTrigger asChild><IconButton aria-label="更多操作"><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={refresh}><Icon name="refresh" size={14} />刷新</DropdownMenuItem>
        {ready && !install && <DropdownMenuItem disabled={disabled} onSelect={() => act('update')}><Icon name="download" size={14} />更新虚拟机</DropdownMenuItem>}
        {running && <DropdownMenuItem disabled={disabled} onSelect={() => act('sleep')}><Icon name="moon" size={14} />休眠</DropdownMenuItem>}
        <DropdownMenuSeparator />
        {ready && ((!install && !instance.manuallyStopped) || vm.state === 'fault') && <DropdownMenuItem disabled={disabled} onSelect={() => act('stop')}><Icon name="stop" size={14} />停止</DropdownMenuItem>}
        <DropdownMenuItem className="vm-delete" disabled={disabled || moving(instance)} onSelect={() => act('delete')}><Icon name="trash" size={14} />删除</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </>;
}

function Directories({ initial, disabled, save }: { initial: VmInstanceView['directories']; disabled: boolean; save(rows: VmInstanceView['directories']): void }) {
  const [rows, setRows] = useState(initial);
  function patch(index: number, change: Partial<typeof rows[number]>) {
    setRows(rows.map((row, i) => i === index ? { ...row, ...change } : row));
  }
  return <>
    <h4>额外目录<Button size="sm" onClick={() => setRows([...rows, { host: '', guest: '', readOnly: true }])}><Icon name="plus" size={14} />添加目录</Button></h4>
    {rows.map((row, i) => <div key={i} className="vm-mapping">
      <TextField aria-label={`宿主路径 ${i + 1}`} placeholder="宿主路径" value={row.host} onChange={e => patch(i, { host: e.target.value })} />
      <TextField aria-label={`客体路径 ${i + 1}`} placeholder="客体路径" value={row.guest} onChange={e => patch(i, { guest: e.target.value })} />
      <Switch aria-label={`只读 ${i + 1}`} checked={row.readOnly} onCheckedChange={readOnly => patch(i, { readOnly })} />{row.readOnly ? '只读' : '读写'}
      <Button variant="ghost" size="sm" onClick={() => setRows(rows.filter((_, n) => i !== n))}>移除</Button>
    </div>)}
    {rows !== initial && JSON.stringify(rows) !== JSON.stringify(initial) && <Button size="sm" disabled={disabled || rows.some(row => !row.host.trim() || !row.guest.trim())}
      onClick={() => save(rows.map(row => ({ ...row, host: row.host.trim(), guest: row.guest.trim() })))}>保存目录</Button>}
  </>;
}

function VmEditor({ editor, close, apply }: { editor: Editor; close(): void; apply(id: string, action: string, params: Record<string, unknown>): void }) {
  const vm = editor.action === 'create' ? undefined : editor.instance;
  const [name, setName] = useState('');
  const deleting = editor.action === 'delete';
  const label = deleting ? '删除' : '停止';
  return <Dialog title={vm ? `${label}${vm.name}？` : '新建虚拟机'} dismiss={vm ? 'outside' : 'form'} alert={!!vm} onClose={close} footer={({ close: cancel, leave }) => <>
    <Button data-autofocus={!!vm || undefined} onClick={cancel}>取消</Button>
    <Button variant={vm ? 'danger' : 'primary'} disabled={!vm && !name.trim()} onClick={() => leave(() => {
      close();
      apply(vm?.id ?? '', editor.action, vm ? { force: true, expected: { accounts: vm.accounts, uses: vm.uses } } : { name: name.trim() });
    })}>{vm ? `确认${label}` : '新建'}</Button>
  </>}>
    <div className="vm-editor">
      {vm ? <>
        {vm.uses.length > 0 && <p>会中断 {vm.uses.length} 个正在进行的任务。</p>}
        {deleting ? <>
          {vm.accounts.length > 0 && <><p>以下 {vm.accounts.length} 个账号会一起删除：</p>
            <ul className="vm-doomed">{vm.accounts.map(a => <li key={`${a.type}:${a.accountId}`}>{isKind(a.type) && <BrandIcon kind={a.type} size={16} />}{a.name || a.accountId}</li>)}</ul></>}
          <strong>虚拟机里的登录信息和文件无法恢复。</strong></> : <p>停止后，任务不会自动唤醒它。</p>}
      </> : <TextField data-autofocus aria-label="虚拟机名称" placeholder="虚拟机名称" value={name} onChange={e => setName(e.target.value)} />}
    </div>
  </Dialog>;
}
