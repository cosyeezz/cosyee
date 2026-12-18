import { useEffect, useState, useSyncExternalStore } from 'react';
import { topologyMemberKey, type TopologyChange, type TopologyView } from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import { Button, Dialog, IconButton, Row, Stack, StatusDot, Switch } from '../../kit';
import { bytes, EditorDialog, Manager, type Editor } from './Editors';
import { Routes } from './Routes';
import { namespaceName, TopologyModel } from './topology';
import './topology.css';

function ImpactDialog({ model, view }: { model: TopologyModel; view: TopologyView }) {
  const { review, busy, error } = model.snapshot();
  const { impact, conflict, title, invalid, destructive } = review!;
  const stops = impact?.sessions.some(s => s.effect === 'stop') || impact?.browsers.some(b => b.effect === 'stop');
  const accounts = new Map(view.members.map(info => [topologyMemberKey(info.member), info.label]));
  return <Dialog title="预览影响" className="nt-dialog" scrimClassName="nt-overlay" size="lg"
    dismiss="form" busy={!!busy} onClose={model.cancel} footer={d => <>
      <Button data-autofocus disabled={!!busy} onClick={d.close}>取消</Button>
      {impact ? <Button variant={stops || destructive ? 'danger' : 'primary'} loading={busy === 'apply'}
        disabled={!!impact.blocked || !!invalid || !!busy} onClick={model.confirm}>
        {stops ? '停止并应用' : '确认应用'}
      </Button> : !invalid && <Button loading={busy === 'preview'} onClick={model.replay}>重新预览</Button>}
    </>}>
    <strong>{title}</strong>
    {conflict && <div role="alert">{impact ? '影响范围已变化，请核对新预览并再次确认。' : '拓扑已更新，请按最新配置重新预览。'}</div>}
    {busy === 'preview' && <div role="status">正在检查受影响的会话和浏览器…</div>}
    {error && <div role="alert">{error}</div>}
    {invalid && <div role="alert">{invalid}</div>}
    {impact && <>
      {impact.blocked && <div role="alert">{impact.blocked}</div>}
      {impact.warnings.map((warning, i) => <div key={i} role="alert">{warning}</div>)}
      {!!impact.moves.length && <Stack gap="1">
        <strong>成员移动</strong>
        {impact.moves.map(move => <div key={topologyMemberKey(move.member)}>
          {move.label}{move.linked && '（共用登录态）'} · {namespaceName(view, move.from)} → {namespaceName(view, move.to)}
        </div>)}
      </Stack>}
      {!impact.sessions.length && !impact.browsers.length && <span className="nt-note">没有需要停止或重连的会话和浏览器。</span>}
      {(['stop', 'reconnect'] as const).map(effect => {
        const sessions = impact.sessions.filter(s => s.effect === effect);
        const browsers = impact.browsers.filter(b => b.effect === effect);
        if (!sessions.length && !browsers.length) return null;
        return <Stack key={effect} gap="1">
          <strong>{effect === 'stop' ? '将停止' : '短暂断网后自动重连'} · {sessions.length} 个会话、{browsers.length} 个浏览器</strong>
          {sessions.map(s => <div key={s.sessionId}>
            {s.title || s.sessionId} · {s.type} · {accounts.get(topologyMemberKey({ kind: 'account', type: s.type, accountId: s.accountId })) ?? s.accountId}
            {s.running && ' · 运行中'}
          </div>)}
          {browsers.map(b => <div key={b.profileId}>{b.label} · {b.tabs} 个页签</div>)}
        </Stack>;
      })}
    </>}
  </Dialog>;
}

const vmStates = {
  unsupported: '不支持', missing: '未安装', installing: '安装中', stopped: '已停止',
  starting: '启动中', running: '运行中', fault: '故障',
};

function Machine({ view, model }: { view: TopologyView; model: TopologyModel }) {
  const [confirm, setConfirm] = useState<'install' | 'start'>();
  const { vm } = view;
  const { busy } = model.snapshot();
  const unavailable = vm.kind === 'none';
  const action = unavailable ? undefined :
    vm.state === 'missing' ? 'install' : vm.state === 'stopped' || vm.state === 'fault' ? 'start' : undefined;
  const label = action === 'install' ? '安装虚拟机' : '启动虚拟机';
  const percent = vm.progress == null ? undefined : Math.round(vm.progress * 100);
  const state = unavailable ? '不可用' : vmStates[vm.state];
  const reason = unavailable ? vm.reason || '当前平台不支持 Linux 虚拟机。' : vm.reason;
  const details = [
    vm.kind === 'wsl2' ? 'WSL2' : vm.kind === 'macos' ? 'macOS' : '',
    vm.version, vm.diskBytes != null && '磁盘 ' + bytes(vm.diskBytes),
    vm.memoryBytes != null && '内存 ' + bytes(vm.memoryBytes),
  ].filter(Boolean);
  useEffect(() => { setConfirm(undefined); }, [vm.kind, vm.state]);
  return <div className="nt-vm">
    <Row gap="2">
      <StatusDot tone={unavailable ? 'muted' : vm.state === 'running' ? 'ok' : vm.state === 'fault' ? 'danger' : 'muted'} />
      <strong>Linux VM · {state}</strong>
      {action && <Button disabled={!!busy} onClick={() => setConfirm(action)}>{label}</Button>}
      <span className="nt-note">{details.join(' · ')}</span>
      <span className="nt-mobile">{view.machine}</span>
    </Row>
    {!unavailable && (vm.state === 'installing' || vm.state === 'starting') &&
      <Row gap="2" wrap={false}>
        <div className={'ui-progress' + (percent == null ? ' ui-progress--indeterminate' : '')}
          role="progressbar" aria-label="虚拟机进度" aria-valuenow={percent}>
          <div className="ui-progress__bar" style={{ width: percent == null ? undefined : percent + '%' }} />
        </div>
        {percent != null && <span>{percent}%</span>}
      </Row>}
    {reason && <div className="nt-error">{reason}</div>}
    {confirm && action === confirm && <Dialog className="nt-dialog" scrimClassName="nt-overlay"
      title={label} dismiss="form" onClose={() => setConfirm(undefined)} footer={d => <>
        <Button onClick={d.close}>取消</Button>
        <Button disabled={!!busy} variant="primary" onClick={() => {
          setConfirm(undefined);
          void model.run({ action });
        }}>{label}</Button>
      </>}>
      <span>{action === 'install' ? '将在宿主机安装独立的 Linux 虚拟机，需要下载文件并占用磁盘空间。' :
        '将启动 Linux 虚拟机并恢复代理运行环境。'}账号与浏览器的出口配置保持不变。</span>
    </Dialog>}
  </div>;
}

function TopologyPage() {
  const [model] = useState(() => new TopologyModel());
  const [editor, setEditor] = useState<Editor | 'manager'>();
  const [motion, setMotion] = useState(true);
  const { view, error, review, busy } = useSyncExternalStore(model.subscribe, model.snapshot);
  useEffect(model.connect, [model]);

  const close = () => { setEditor(undefined); model.cancel(); };
  const preview = (change: TopologyChange) => {
    if (busy) return;
    setEditor(undefined);
    void model.preview(change);
  };

  return <section className="nt-root" aria-label="网络拓扑">
    {!view ? error ? <Row role="alert">{error}<Button onClick={model.reload}>重试</Button></Row> :
      <span role="status">正在加载网络拓扑…</span> :
      <Stack gap="3">
        <Row gap="2" className="nt-toolbar">
          <Machine view={view} model={model} />
          <IconButton aria-label="刷新拓扑" disabled={!!busy} onClick={model.reload}><Icon name="refresh" /></IconButton>
          <Button disabled={!!busy} onClick={() => setEditor('manager')}><Icon name="settings" />节点与订阅</Button>
        </Row>
        {error && !editor && !review && <div role="alert">{error}</div>}
        {busy === 'vm' && <div role="status">正在请求虚拟机服务…</div>}
        <Routes view={view} motion={motion} edit={setEditor} preview={preview} />
        <Row gap="3" className="nt-legend">
          <span><i data-mode="direct" />原生直连</span>
          <span><i data-mode="proxy" />代理转发</span>
          <span><i data-mode="idle" />空闲</span>
          <span><i data-mode="blocked" />阻断</span>
          <span className="nt-hint">点击或拖动成员切换 Namespace，拖动端口或点击节点改线</span>
          <label className="nt-push">电流动效<Switch size="sm" checked={motion} onCheckedChange={setMotion} aria-label="电流动效" /></label>
        </Row>
        {editor === 'manager' ? <Manager view={view} model={model} preview={preview} edit={setEditor} close={close} /> :
          editor && <EditorDialog edit={editor} view={view} preview={preview} close={close} />}
        {review && <ImpactDialog model={model} view={view} />}
      </Stack>}
  </section>;
}

// 页签隐藏时释放订阅、在途请求和未确认的输入，重新打开时读取当前机器的完整视图。
export function NetworkTopology({ active }: { active: boolean }) {
  return active ? <TopologyPage /> : null;
}
