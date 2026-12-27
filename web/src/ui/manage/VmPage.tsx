// 虚拟机页：状态、启停安装控制与全部账号线路图。
import { useState, type CSSProperties } from 'react';
import type { ManagedAccountView } from '@cosyee/shared';
import { VmPolicyForm, formatBytes, vmStateLabel, vmUnavailable, vmUnavailableReason } from '../evolve/topology/dialogs';
import { Button, Dialog, StatusDot } from '../kit';
import type { ManageClient } from './client';
import { effectiveRoute, type MapAccountItem } from './logic';
import { VmCliInstall } from './VmCliInstall';
import { RouteMap } from './RouteMap';
import type {
  AccountDisplayMeta,
  ManageEnvironment,
  PageNotice,
  RunManageTask,
  SnapshotState,
} from './types';

export function VmPage({
  accounts,
  env,
  client,
  getMeta,
  notice,
  busyKeys,
  runTask,
  snapshotState = 'ready',
  snapshotError,
  onRetrySnapshot,
}: {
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
}) {
  const [stopping, setStopping] = useState(false);
  const { vm, nodes } = env;
  const locked = env.blocked || (env.readOnly ? '网络配置只读' : '');
  const visible = accounts.filter((a) => !a.movedTo);
  const inside = visible.filter((a) => effectiveRoute(a).place === 'vm').length;
  const off = vmUnavailable(vm);
  const host = env.hostName || '运行 Cosyee 的电脑';
  const busy = vm.state === 'installing' || vm.state === 'starting';
  const size = [
    vm.version && `版本 ${vm.version}`,
    vm.diskBytes != null && `磁盘 ${formatBytes(vm.diskBytes)}`,
    vm.memoryBytes != null && `内存 ${formatBytes(vm.memoryBytes)}`,
  ].filter(Boolean).join(' · ');
  const note = off
    ? vmUnavailableReason(vm)
    : vm.needs === 'restart'
      ? `请重启 ${host}（选“重启”，不要选“关机”），再回来点“继续安装”。`
      : vm.needs === 'wsl'
        ? `安装时 ${host} 上会弹出管理员确认，装完可能需要重启电脑。`
        : vm.state === 'fault'
          ? vm.reason ?? '虚拟机没有启动'
          : '';
  const install = vm.state === 'missing' || vm.state === 'fault' || (vm.state === 'stopped' && !vm.version);
  const pct = Math.round((vm.progress ?? 0) * 100);

  const mapItems: MapAccountItem[] = visible.map((a) => ({
    id: a.id,
    kind: a.kind,
    title: getMeta?.(a)?.title || a.label || a.id,
    route: effectiveRoute(a),
  }));

  return (
    <section className="cz-mg-page" role="tabpanel" aria-label="虚拟机">
      <div className="cz-am-main__head">
        <h3 className="cz-am-main__title">虚拟机</h3>
        <span className="cz-mg-vm__state">
          <StatusDot tone={vm.state === 'running' ? 'ok' : vm.state === 'fault' ? 'danger' : 'muted'} />
          {vmStateLabel(vm)}
        </span>
        {!off && !locked && (
          <div className="cz-am-head-acts">
            {vm.state === 'running' && (
              <Button size="sm" variant="ghost" onClick={() => setStopping(true)}>
                关闭虚拟机
              </Button>
            )}
            {vm.state === 'running' && client.openVm && (
              <Button
                size="sm"
                disabled={busyKeys.has('vm-open')}
                onClick={() => void runTask('vm-open', () => Promise.resolve(client.openVm?.()), { refresh: false })}
              >
                打开虚拟机内部
              </Button>
            )}
            {vm.state === 'stopped' && vm.version && (
              <Button
                size="sm"
                disabled={busyKeys.has('vm-start')}
                loading={busyKeys.has('vm-start')}
                onClick={() => void runTask('vm-start', () => client.vmAction('start'), {
                  pending: '正在启动虚拟机…',
                  success: '已启动虚拟机',
                  refresh: true,
                })}
              >
                启动虚拟机
              </Button>
            )}
            {install && (
              <Button
                size="sm"
                disabled={busyKeys.has('vm-install')}
                loading={busyKeys.has('vm-install')}
                onClick={() => void runTask('vm-install', () => client.vmAction('install'), {
                  pending: '正在安装虚拟机…',
                  success: '已开始安装虚拟机',
                  refresh: true,
                })}
              >
                {vm.state === 'fault'
                  ? '重试'
                  : vm.state === 'stopped' || vm.needs === 'restart'
                    ? '继续安装'
                    : '安装虚拟机'}
              </Button>
            )}
          </div>
        )}
      </div>
      {notice && (
        <div
          className={`cz-mg-notice${notice.tone === 'danger' ? ' is-bad' : ''}`}
          role={notice.tone === 'danger' ? 'alert' : 'status'}
        >
          {notice.text}
        </div>
      )}
      {snapshotState === 'loading' ? (
        <div className="cz-mg-state" role="status">正在读取虚拟机状态…</div>
      ) : snapshotState === 'error' ? (
        <div className="cz-mg-state is-bad" role="alert">
          <span>{snapshotError ?? '读取虚拟机状态失败'}</span>
          {onRetrySnapshot && (
            <Button size="sm" variant="primary" onClick={onRetrySnapshot}>
              重试
            </Button>
          )}
        </div>
      ) : (
      <div className="cz-mg-scroll">
        <div className="cz-mg-vm">
          <p>虚拟机里的账号各走各的网络，只能访问当前项目。</p>
          {note && (
            <p className={vm.state === 'fault' ? 'is-bad' : undefined} role="status">
              {note}
            </p>
          )}
          {busy && vm.progress != null && (
            <div className="cz-mg-progress">
              <div
                className="ui-progress"
                role="progressbar"
                aria-label="进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
              >
                <div className="ui-progress__bar" style={{ '--ui-progress-val': `${pct}%` } as CSSProperties} />
              </div>
              <span>{pct}%</span>
            </div>
          )}
          {locked ? <p role="alert">{locked}</p> : <VmPolicyForm service={client} />}
          {size && <p className="cz-mg-vm__meta">{size}</p>}
        </div>
        <VmCliInstall key={vm.state} client={client} locked={!!locked || off} />
        {mapItems.length > 0 && (
          <>
            <h4 className="cz-mg-sub">全部线路</h4>
            <RouteMap accounts={mapItems} nodes={nodes} />
          </>
        )}
      </div>
      )}
      {!locked && stopping && (
        <Dialog
          title="关闭虚拟机？"
          dismiss="form"
          alert
          onClose={() => setStopping(false)}
          footer={({ close, leave }) => (
            <>
              <Button data-autofocus onClick={close}>取消</Button>
              <Button
                variant="danger"
                onClick={() => leave(() => {
                  setStopping(false);
                  void runTask('vm-stop', () => client.vmAction('stop'), {
                    pending: '正在关闭虚拟机…',
                    success: '已关闭虚拟机',
                    refresh: true,
                  });
                })}
              >
                关闭虚拟机
              </Button>
            </>
          )}
        >
          <p className="cz-adlg__text">
            {inside ? `${inside} 个账号在虚拟机里，正在进行的会话会断开。` : '现在没有账号在用它。'}
          </p>
        </Dialog>
      )}
    </section>
  );
}
