import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { TOPOLOGY_ROUTES, type TopologyView } from '@cosyee/shared';
import { socket } from '../../core/api';
import { Fold, useFoldOpen, type FoldTone } from '../context/Fold';
import { Button, Dialog, Switch, Text } from '../kit';
import { TopologyModel, vmSessions } from '../evolve/topology/topology';
import './NetworkSection.css';

export interface NetworkSectionProps {
  onOpen: () => void;
}

type SupportState = 'pending' | 'yes' | 'no';
type PendingTarget = 'start' | 'stop' | null;

function vmUnavailable(view: TopologyView): boolean {
  return view.vm.kind === 'none' || view.vm.state === 'unsupported';
}

function progressPct(progress?: number): string {
  if (progress == null || !Number.isFinite(progress)) return '';
  return ` ${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
}

function statusInfo(
  view: TopologyView | undefined,
  error: string | undefined,
  pendingTarget: PendingTarget,
  busy: string | undefined,
): { text: string | undefined; tone: FoldTone } {
  if (!view) {
    return error ? { text: '读取失败', tone: 'warn' } : { text: undefined, tone: 'off' };
  }
  const { vm } = view;
  if (vmUnavailable(view)) return { text: '不可用', tone: 'off' };
  if (vm.state === 'missing' && vm.needs === 'restart') return { text: '需要重启电脑', tone: 'warn' };
  if (vm.state === 'installing') return { text: `安装中${progressPct(vm.progress)}`, tone: 'warn' };
  if (vm.state === 'stopped' && !vm.version) return { text: '安装未完成', tone: 'warn' };
  if (view.readOnly) return { text: '网络只读', tone: 'off' };
  if (pendingTarget === 'stop' && busy === 'vm') return { text: '正在关闭', tone: 'warn' };
  if (vm.state === 'running') return { text: '运行中', tone: 'on' };
  if (vm.state === 'starting' || (pendingTarget === 'start' && busy === 'vm')) return { text: '启动中', tone: 'warn' };
  if (vm.state === 'fault') return { text: '启动失败', tone: 'warn' };
  if (vm.state === 'missing') return { text: '未安装', tone: 'off' };
  return { text: '已关闭', tone: 'off' };
}

export function NetworkSection({ onOpen }: NetworkSectionProps) {
  const [open, toggle] = useFoldOpen('network');
  const [support, setSupport] = useState<SupportState>('pending');
  const [model] = useState(() => new TopologyModel());
  const snapshot = useSyncExternalStore(model.subscribe, model.snapshot);
  const [pendingTarget, setPendingTarget] = useState<PendingTarget>(null);
  const [confirmStop, setConfirmStop] = useState(false);

  const id = useId();
  const openBtnRef = useRef<HTMLButtonElement>(null);
  const lastControlRef = useRef<Element | null>(null);

  useEffect(() => {
    let controller: AbortController | null = null;
    const probe = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      fetch(TOPOLOGY_ROUTES.view, { method: 'GET', signal, cache: 'no-store' })
        .then((res) => res.status !== 404, () => true)
        .then((available) => {
          if (!signal.aborted) setSupport(available ? 'yes' : 'no');
        });
    };
    probe();
    const offReconnect = socket.onReconnect(probe);
    return () => {
      offReconnect();
      controller?.abort();
    };
  }, []);

  useEffect(() => {
    if (support !== 'yes') return;
    return model.connect();
  }, [support, model]);

  const { view, busy, error } = snapshot;

  // 操作结束或状态已收敛时清掉本地目标值
  useEffect(() => {
    if (!pendingTarget) return;
    if (pendingTarget === 'stop' && busy !== 'vm') {
      setPendingTarget(null);
      return;
    }
    if (
      pendingTarget === 'start' &&
      busy !== 'vm' &&
      view?.vm.state !== 'starting' &&
      view?.vm.state !== 'installing'
    ) {
      setPendingTarget(null);
    }
  }, [pendingTarget, busy, view?.vm.state]);

  // 开关或重试按钮因状态切换而消失时，把焦点交给常驻的“打开”按钮
  useEffect(() => {
    const last = lastControlRef.current;
    if (!last || last.isConnected || document.activeElement !== document.body) return;
    lastControlRef.current = null;
    openBtnRef.current?.focus({ preventScroll: true });
  });

  const runStop = useCallback(() => {
    setPendingTarget('stop');
    void model.run({ action: 'stop' });
  }, [model]);

  const runStart = useCallback(() => {
    setPendingTarget('start');
    void model.run({ action: 'start' });
  }, [model]);

  if (support !== 'yes') return null;

  const { text: statusText, tone } = statusInfo(view, error, pendingTarget, busy);
  const activeSessions = view ? vmSessions(view) : 0;

  const isVmMode = !!view && !view.readOnly;
  const vm = view?.vm;
  const showSwitch = isVmMode && !!vm && !vmUnavailable(view) && (
    vm.state === 'running' ||
    vm.state === 'starting' ||
    vm.state === 'installing' ||
    (vm.state === 'stopped' && !!vm.version)
  );
  const switchBusy = busy === 'vm' || vm?.state === 'starting' || vm?.state === 'installing';
  const switchChecked = pendingTarget === 'start'
    ? true
    : pendingTarget === 'stop'
      ? false
      : vm?.state === 'running' || vm?.state === 'starting';

  const handleCheckedChange = (next: boolean) => {
    if (switchBusy || !view) return;
    if (next) {
      runStart();
      return;
    }
    if (activeSessions > 0) {
      setConfirmStop(true);
      return;
    }
    runStop();
  };

  const readOnlyNote = (): string => {
    if (!view) return '';
    if (view.blocked) return `网络配置只读：${view.blocked}。处理后请重启 Cosyee。`;
    if (vmUnavailable(view)) return view.vm.reason || '当前平台不支持 Linux 虚拟机。';
    if (view.vm.state === 'missing' && view.vm.needs === 'restart') {
      return 'WSL 组件已安装，重启电脑后即可继续。';
    }
    if (view.vm.state === 'installing') {
      return view.vm.reason ? `正在安装虚拟机：${view.vm.reason}` : '正在安装虚拟机。';
    }
    if (view.vm.state === 'stopped' && !view.vm.version) {
      return view.vm.reason || '上次虚拟机安装未完成，可打开继续安装。';
    }
    return '虚拟机执行环境不可用，网络配置只读。请检查虚拟机状态后重启 Cosyee。';
  };

  return (
    <Fold
      title="虚拟机与网络"
      icon="globe"
      open={open}
      onToggle={toggle}
      tone={tone}
      extra={statusText}
    >
      <div
        className="cz-netsec"
        onFocusCapture={(e) => {
          const el = e.target instanceof Element ? e.target : null;
          if (el?.matches('[role="switch"], [data-netsec-retry]')) {
            lastControlRef.current = el;
          } else {
            lastControlRef.current = null;
          }
        }}
      >
        {!view && !error && (
          <Text variant="caption" tone="muted">正在读取状态…</Text>
        )}

        {!view && error && (
          <Text variant="caption" className="cz-netsec__error" role="alert">{error}</Text>
        )}

        {view && view.readOnly && (
          <Text variant="caption" tone="muted">{readOnlyNote()}</Text>
        )}

        {isVmMode && vm && vmUnavailable(view) && (
          <Text variant="caption" tone="muted">{vm.reason || '当前平台不支持 Linux 虚拟机。'}</Text>
        )}

        {isVmMode && vm && vm.state === 'missing' && (
          <Text variant="caption" tone="muted">
            {vm.needs === 'restart'
              ? 'WSL 组件已安装，重启电脑后即可继续。'
              : '尚未安装 Linux 虚拟机，请打开窗口完成安装。'}
          </Text>
        )}

        {isVmMode && vm && vm.state === 'stopped' && !vm.version && (
          <Text variant="caption" tone="muted">
            {vm.reason || '上次虚拟机安装未完成，请打开继续安装。'}
          </Text>
        )}

        {isVmMode && vm && vm.state === 'fault' && (
          <Text variant="caption" className="cz-netsec__error" role="alert">
            {vm.reason || '虚拟机启动失败'}
          </Text>
        )}

        {showSwitch && (
          <div className="cz-netsec__row">
            <div className="cz-netsec__text">
              <span id={`${id}-vm`} className="cz-netsec__label">虚拟机</span>
              <Text id={`${id}-vm-hint`} variant="caption" tone="muted">下次启动会保持现在的状态</Text>
            </div>
            <Switch
              size="sm"
              aria-labelledby={`${id}-vm`}
              aria-describedby={`${id}-vm-hint`}
              checked={switchChecked}
              aria-disabled={switchBusy || undefined}
              onCheckedChange={handleCheckedChange}
            />
          </div>
        )}

        {view && error && (
          <Text variant="caption" className="cz-netsec__error" role="alert">{error}</Text>
        )}

        <div className="cz-netsec__acts">
          {!view && error && (
            <Button size="sm" data-netsec-retry onClick={() => void model.reload()}>重试</Button>
          )}
          {isVmMode && vm?.state === 'fault' && (
            <Button
              size="sm"
              data-netsec-retry
              aria-disabled={busy === 'vm' || undefined}
              onClick={() => { if (busy !== 'vm') void model.run({ action: 'install' }); }}
            >
              重试
            </Button>
          )}
          <Button ref={openBtnRef} size="sm" aria-haspopup="dialog" onClick={onOpen}>打开</Button>
        </div>
      </div>

      {confirmStop && (
        <Dialog
          title="关闭虚拟机"
          size="sm"
          dismiss="outside"
          alert
          onClose={() => setConfirmStop(false)}
          footer={(d) => (
            <>
              <Button data-autofocus onClick={() => d.close()}>取消</Button>
              <Button
                variant="danger"
                onClick={() => d.leave(() => {
                  setConfirmStop(false);
                  runStop();
                })}
              >
                关闭虚拟机
              </Button>
            </>
          )}
        >
          <Text variant="body">有 {activeSessions} 个会话会断开，确认要关闭虚拟机吗？</Text>
        </Dialog>
      )}
    </Fold>
  );
}
