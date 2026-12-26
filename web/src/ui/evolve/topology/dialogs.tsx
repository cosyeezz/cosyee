import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import {
  DIRECT_NAMESPACE_ID, topologyMemberKey,
  type VmPolicyView, type EngineVmStatus, type TopologyChange, type TopologyImpact, type TopologyMemberInfo,
  type TopologyNamespace, type TopologyNode, type TopologySubscription, type TopologyView,
} from '@cosyee/shared';
import { uuid } from '../../../core/browser';
import { groupKeyOf, groupLabelOf, nodePlaceText } from './layout';
import { api, ApiError } from '../../../core/api';
import { Button, Switch, TextField } from '../../kit';
import { NodePicker } from './NodePicker';
import { namespaceName, plainText, type Review, type VmAction } from './topology';

export function namespaceStateLabel(ns: TopologyNamespace) {
  switch (ns.state) {
    case 'ok': return '正常';
    case 'applying': return '切换中';
    case 'blocked': return '已阻断';
    case 'fault': return '故障';
    default: return '空闲';
  }
}

export function namespaceStateText(ns: TopologyNamespace) {
  return namespaceStateLabel(ns) + (ns.reason ? ` · ${ns.reason}` : '');
}

export function vmStateLabel(vm: EngineVmStatus) {
  switch (vm.state) {
    case 'unsupported': return '不可用';
    case 'missing': return vm.needs === 'restart' ? '需要重启电脑' : '未安装';
    case 'installing': return '安装中';
    case 'stopped': return vm.version ? '已关闭' : '安装未完成';
    case 'starting': return '启动中';
    case 'running': return '运行中';
    case 'fault': return '启动失败';
    default: return String(vm.state);
  }
}

export function vmUnavailable(vm: EngineVmStatus) {
  return vm.kind === 'none' || vm.state === 'unsupported';
}

export function vmUnavailableReason(vm: EngineVmStatus) {
  return vm.reason || '当前平台不支持 Linux 虚拟机';
}

export function formatBytes(n: number | undefined | null) {
  if (n == null || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n;
  let unit = 'B';
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/** 每个节点有几个账号在用 */
export function nodeUsage(view: TopologyView) {
  const counts = new Map<string, number>();
  for (const info of view.members) {
    const id = info.namespaceId && view.namespaces.find(ns => ns.id === info.namespaceId)?.nodeId;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export function namespaceNodeText(view: TopologyView, ns: TopologyNamespace) {
  if (ns.kind === 'direct') return '用这台电脑的网络';
  const node = ns.nodeId ? view.nodes.find(n => n.id === ns.nodeId) : undefined;
  if (!node) return '没有节点';
  return nodePlaceText(node, view.namespaces);
}

export interface PickProps {
  view: TopologyView;
  ns: TopologyNamespace;
  /** 只列这一类；不传就列全部 */
  groupKey?: string;
  error?: string;
  onCancel: () => void;
  onSubmit: (changes: TopologyChange[], message: string) => void;
}

/** 不能放进节点分组的原因 */
const fixedReason = (info: TopologyMemberInfo) => info.locked ?? info.directOnly;

export function PickContent({ view, ns, groupKey, error, onCancel, onSubmit }: PickProps) {
  const rows = view.members
    .map((info, index) => ({ info, index }))
    .filter(row => !groupKey || groupKeyOf(row.info) === groupKey)
    .sort((a, b) => Number(!!fixedReason(a.info)) - Number(!!fixedReason(b.info)));
  const [selected, setSelected] = useState<Set<number>>(() => new Set(
    rows.filter(row => row.info.namespaceId === ns.id).map(row => row.index),
  ));
  const hold = (index: number, checked: boolean) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (checked) next.add(index); else next.delete(index);
      return next;
    });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const changes: TopologyChange[] = [];
    for (const { info, index } of rows) {
      if (fixedReason(info)) continue;
      const wanted = selected.has(index);
      if (wanted && info.namespaceId !== ns.id) {
        changes.push({ op: 'bind', member: info.member, namespaceId: ns.id });
      } else if (!wanted && info.namespaceId === ns.id) {
        changes.push({ op: 'bind', member: info.member, namespaceId: null });
      }
    }
    if (!changes.length) { onCancel(); return; }
    onSubmit(changes, `已更新 ${ns.name} 的账号`);
  };
  return (
    <form onSubmit={submit}>
      <div className="settings editor">
        <p className="review-note">勾选的账号会放进“{ns.name}”，从它的节点联网。</p>
        {rows.length === 0 ? <p className="review-note">没有可以选择的账号。</p> : null}
        {rows.map(({ info, index }) => {
          const fixed = fixedReason(info);
          const where = info.namespaceId === ns.id ? '在这个分组' : info.namespaceId === null ? '不在任何分组' : info.namespaceId === DIRECT_NAMESPACE_ID ? '现在是直连' : `在“${namespaceName(view, info.namespaceId)}”`;
          const detail = [!groupKey && groupLabelOf(info), fixed ? plainText(fixed) : where].filter(Boolean).join(' · ');
          return (
            <label key={topologyMemberKey(info.member)}>
              <input
                type="checkbox"
                value={index}
                checked={selected.has(index)}
                disabled={!!fixed}
                onChange={(e: ChangeEvent<HTMLInputElement>) => hold(index, e.target.checked)}
              />
              <span>
                {info.label}
                <span className="details">{detail}</span>
              </span>
            </label>
          );
        })}
        <div role="alert" id="err">{error || ''}</div>
      </div>
      <div className="settings-foot">
        <Button onClick={onCancel}>取消</Button>
        <Button variant="primary" type="submit">保存</Button>
      </div>
    </form>
  );
}

export type EditorSpec =
  | { kind: 'namespace.create' }
  | { kind: 'namespace.rename'; ns: TopologyNamespace }
  | { kind: 'node.rename'; node: TopologyNode }
  | { kind: 'node.remove'; node: TopologyNode }
  | { kind: 'subscription.remove'; sub: TopologySubscription };

export function editorTitle(editor: EditorSpec) {
  switch (editor.kind) {
    case 'namespace.create': return '新建分组';
    case 'namespace.rename': return '重命名分组';
    case 'node.rename': return '重命名节点';
    case 'node.remove': return '删除节点';
    case 'subscription.remove': return '删除订阅';
  }
}

export interface EditorProps {
  editor: EditorSpec;
  view: TopologyView;
  /** 配置页：按账号说明谁在用 */
  plain?: boolean;
  /** 所在的原生 dialog，节点选择框要弹在它里面 */
  container?: RefObject<HTMLElement | null>;
  error?: string;
  busy?: boolean;
  onCancel: () => void;
  onSubmit: (change: TopologyChange, message: string) => void;
}

export function EditorContent({ editor, view, plain, container, error, busy, onCancel, onSubmit }: EditorProps) {
  const initialName = editor.kind === 'namespace.rename' ? editor.ns.name
    : editor.kind === 'node.rename' ? editor.node.name : '';
  const [name, setName] = useState(initialName);
  const [nodeId, setNodeId] = useState('');
  const [replaceWith, setReplaceWith] = useState('');
  const [localError, setLocalError] = useState('');

  const owners = editor.kind === 'node.remove'
    ? view.namespaces.filter(ns => ns.nodeId === editor.node.id)
    : editor.kind === 'subscription.remove'
      ? view.namespaces.filter(ns => {
        const node = view.nodes.find(n => n.id === ns.nodeId);
        return node?.subscriptionId === editor.sub.id;
      })
      : [];

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setLocalError('');
    if (editor.kind === 'namespace.create') {
      const value = name.trim();
      if (!value) { setLocalError('请输入名称'); return; }
      if (view.namespaces.some(ns => ns.name.toLowerCase() === value.toLowerCase())) {
        setLocalError('名称已存在'); return;
      }
      onSubmit({ op: 'namespace.create', id: uuid(), name: value, nodeId: nodeId || null }, `已创建 ${value}`);
      return;
    }
    if (editor.kind === 'namespace.rename') {
      const value = name.trim();
      if (!value) { setLocalError('请输入名称'); return; }
      onSubmit({ op: 'namespace.rename', id: editor.ns.id, name: value }, `已将 ${editor.ns.name} 改名为 ${value}`);
      return;
    }
    if (editor.kind === 'node.rename') {
      const value = name.trim();
      if (!value) { setLocalError('请输入名称'); return; }
      onSubmit({ op: 'node.rename', id: editor.node.id, name: value }, `已将节点改名为 ${value}`);
      return;
    }
    if (editor.kind === 'node.remove') {
      if (owners.length && !replaceWith) { setLocalError('请选择替换节点，或选“不换，直接断网”'); return; }
      const change: TopologyChange = owners.length
        ? { op: 'node.remove', id: editor.node.id, replaceWith: replaceWith === '__null__' ? null : replaceWith }
        : { op: 'node.remove', id: editor.node.id };
      onSubmit(change, `已删除节点 ${editor.node.name}`);
      return;
    }
    if (editor.kind === 'subscription.remove') {
      if (owners.length && !replaceWith) { setLocalError('请选择替换节点，或选“不换，直接断网”'); return; }
      const change: TopologyChange = owners.length
        ? { op: 'subscription.remove', id: editor.sub.id, replaceWith: replaceWith === '__null__' ? null : replaceWith }
        : { op: 'subscription.remove', id: editor.sub.id };
      onSubmit(change, `已删除订阅 ${editor.sub.name}`);
    }
  };

  // 分组里没有账号时仍按分组列出，否则用户看不出是谁在用。
  const members = view.members.filter(info => owners.some(ns => ns.id === info.namespaceId)).map(info => info.label);
  const users = plain && members.length ? members : owners.map(ns => ns.name);
  const unit = plain && members.length ? '账号' : '分组';
  const picker = { nodes: view.nodes, subscriptions: view.subscriptions, usage: nodeUsage(view), container };
  let okLabel = '保存';
  let body: ReactNode = null;
  if (editor.kind === 'namespace.create') {
    okLabel = '创建';
    body = (
      <>
        <h3>名称</h3>
        <input type="text" id="nsName" maxLength={32} aria-label="名称" placeholder="例如：工作"
          value={name} onChange={e => setName(e.target.value)} />
        <h3>节点</h3>
        <NodePicker {...picker} label="节点" value={nodeId || undefined} placeholder="以后再选" noneLabel="以后再选"
          allowNone={!!nodeId} onPick={id => setNodeId(id ?? '')} />
      </>
    );
  } else if (editor.kind === 'namespace.rename') {
    okLabel = '保存';
    body = (
      <>
        <h3>名称</h3>
        <input type="text" id="nsName" maxLength={32} aria-label="名称" placeholder="例如：工作"
          value={name} onChange={e => setName(e.target.value)} />
      </>
    );
  } else if (editor.kind === 'node.rename') {
    okLabel = '保存';
    body = (
      <>
        <h3>名称</h3>
        <input type="text" id="nodeName" maxLength={64} aria-label="节点名称" placeholder="输入名称"
          value={name} onChange={e => setName(e.target.value)} />
      </>
    );
  } else if (editor.kind === 'node.remove') {
    okLabel = '删除';
    body = (
      <>
        <h3>节点</h3>
        <p>{editor.node.name}（{editor.node.protocol}）</p>
        {owners.length > 0 ? (
          <>
            <h3>仍有 {users.length} 个{unit}在使用</h3>
            <p>{users.join('、')}</p>
            <h3>替换节点</h3>
            <NodePicker {...picker} label="替换节点" value={replaceWith === '__null__' ? null : replaceWith || undefined}
              noneLabel="不换，直接断网" allowNone exclude={node => node.id === editor.node.id} onPick={id => setReplaceWith(id ?? '__null__')} />
          </>
        ) : <p>这个节点没有被使用，删除后不可恢复。</p>}
      </>
    );
  } else if (editor.kind === 'subscription.remove') {
    okLabel = '删除';
    body = (
      <>
        <h3>订阅</h3>
        <p>{editor.sub.name}（{editor.sub.nodeCount} 个节点）</p>
        {owners.length > 0 ? (
          <>
            <h3>仍有 {users.length} 个{unit}在使用其中的节点</h3>
            <p>{users.join('、')}</p>
            <h3>替换节点</h3>
            <NodePicker {...picker} label="替换节点" value={replaceWith === '__null__' ? null : replaceWith || undefined}
              noneLabel="不换，直接断网" allowNone exclude={node => node.subscriptionId === editor.sub.id} onPick={id => setReplaceWith(id ?? '__null__')} />
          </>
        ) : <p>这个订阅没有被使用，删除后不可恢复。</p>}
      </>
    );
  }

  return (
    <form onSubmit={submit}>
      <div className="settings editor">
        {body}
        <div role="alert" id="err">{localError || error || ''}</div>
      </div>
      <div className="settings-foot">
        <Button onClick={onCancel}>取消</Button>
        <Button variant={okLabel === '删除' ? 'danger' : 'primary'} type="submit" disabled={busy}>{okLabel}</Button>
      </div>
    </form>
  );
}

export interface VmProps {
  vm: EngineVmStatus;
  /** 关掉虚拟机会断开的会话数 */
  sessions?: number;
  hostName?: string;
  readOnly?: boolean;
  busy?: string;
  error?: string;
  onAction: (action: VmAction) => void;
  onClose: () => void;
}

export function VmPolicyForm({ service = api }: { service?: Pick<typeof api, 'vmPolicy' | 'saveVmPolicy'> }) {
  const [policy, setPolicy] = useState<VmPolicyView>();
  const [minutes, setMinutes] = useState('');
  const [resident, setResident] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  function accept(data: VmPolicyView) {
    if (!Number.isInteger(data.activeUses) || !Number.isInteger(data.idleMinutes) || typeof data.resident !== 'boolean') {
      throw new Error('虚拟机策略数据无效');
    }
    setPolicy(data);
    setMinutes(String(data.idleMinutes));
    setResident(data.resident);
  }
  useEffect(() => {
    const controller = new AbortController();
    service.vmPolicy(controller.signal).then(data => {
      if (!controller.signal.aborted) accept(data);
    }).catch(e => {
      if (controller.signal.aborted) return;
      const reason = e instanceof ApiError ? e.data.error : undefined;
      setError(typeof reason === 'string' ? reason : '无法读取虚拟机策略');
    });
    return () => controller.abort();
  }, [attempt]);
  if (!policy) return <div className="setting">{error ? <>
    <span role="alert">{error}</span>
    <Button onClick={() => { setError(''); setAttempt(n => n + 1); }}>重试读取</Button>
  </> : '正在读取虚拟机策略…'}</div>;
  const idleMinutes = Number(minutes);
  const invalid = !Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 1440;
  const disabled = busy || invalid || (idleMinutes === policy.idleMinutes && resident === policy.resident);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    setBusy(true);
    setError('');
    try {
      accept(await service.saveVmPolicy({ idleMinutes, resident }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally { setBusy(false); }
  };
  return <form onSubmit={save}>
    <label className="setting"><span>空闲关闭（分钟）</span>
      <TextField type="number" required min={1} max={1440} invalid={invalid} disabled={busy} value={minutes} onChange={e => setMinutes(e.target.value)} />
    </label>
    <label className="setting"><span>后台常驻</span>
      <Switch checked={resident} disabled={busy} onCheckedChange={setResident} />
    </label>
    <div className="setting"><span>占用数：{policy.activeUses}</span><Button type="submit" disabled={disabled}>保存</Button></div>
    {(invalid || error) && <div className="setting" role="alert">{invalid ? '请输入 1 至 1440 的整数分钟数' : error}</div>}
  </form>;
}

export function VmContent({ vm, sessions = 0, hostName, readOnly, busy, error, onAction, onClose }: VmProps) {
  const unavailable = vmUnavailable(vm);
  const reason = vmUnavailableReason(vm);
  let action: { run: VmAction; label: string } | undefined;
  if (!unavailable) {
    if (vm.state === 'missing') action = vm.needs === 'restart' ? undefined : { run: 'install', label: '安装' };
    else if (vm.state === 'fault') action = { run: 'install', label: '重试' };
    else if (vm.state === 'stopped' && !vm.version) action = { run: 'install', label: '继续安装' };
    else if (readOnly) action = undefined;
    else if (vm.state === 'stopped') action = { run: 'start', label: '启动虚拟机' };
    else if (vm.state === 'running') action = { run: 'stop', label: '关闭虚拟机' };
  }
  const host = hostName || '运行 Cosyee 的电脑';
  const note = vm.needs === 'restart' ? `请重启 ${host}（选“重启”，不要选“关机”），再回到这里点“安装”。Cosyee 不会自动重启电脑。`
    : action?.run === 'install' ? `会在 ${host} 上下载并安装一个专用的 Linux 虚拟机，不影响已有的 WSL 系统，也不改变账号现在的联网方式。${
      vm.needs === 'wsl' ? `Windows 会在 ${host} 上弹出管理员确认，请到那台电脑上点“是”；装完可能需要重启电脑。` : ''}`
    : vm.state === 'installing' ? '可以关掉这个窗口，安装会继续。'
    : action?.run === 'stop' && sessions ? `关闭后，${sessions} 个正在用的会话会断开。`
    : readOnly ? `${vm.state === 'stopped' ? '已经装好。' : ''}虚拟机执行环境不可用，网络配置只读。请检查虚拟机状态后重启 Cosyee。` : '';
  const kindLabel = vm.kind === 'wsl2' ? 'WSL2' : vm.kind === 'macos' ? 'macOS 虚拟机' : '当前平台';
  const progress = vm.progress != null ? Math.round(Math.max(0, Math.min(1, vm.progress)) * 100) : null;
  return (
    <>
      <div className="settings">
        <div className="setting">
          <span>
            <b>{vmStateLabel(vm)}</b>
            <span className="details">
              {kindLabel}{vm.reason ? ` · ${vm.reason}` : unavailable ? ` · ${reason}` : ''}
            </span>
          </span>
        </div>
        {!readOnly && <VmPolicyForm />}
        {vm.version ? (
          <div className="setting">
            <span><b>版本</b><span className="details">{vm.version}</span></span>
          </div>
        ) : null}
        {vm.diskBytes != null || vm.memoryBytes != null ? (
          <div className="setting">
            <span>
              <b>资源</b>
              <span className="details">
                {vm.diskBytes != null ? `磁盘 ${formatBytes(vm.diskBytes)}` : ''}
                {vm.diskBytes != null && vm.memoryBytes != null ? ' · ' : ''}
                {vm.memoryBytes != null ? `内存 ${formatBytes(vm.memoryBytes)}` : ''}
              </span>
            </span>
          </div>
        ) : null}
        {progress != null && (vm.state === 'installing' || vm.state === 'starting') ? (
          <div className="setting">
            <span>
              <b>进度</b>
              <span className="details">{progress}%</span>
              <span className="vm-progress" aria-hidden="true"><i style={{ width: `${progress}%` }} /></span>
            </span>
          </div>
        ) : null}
        {note ? <p className="review-note">{note}</p> : null}
        <div role="alert" id="err">{error && error !== vm.reason ? error : ''}</div>
      </div>
      {action && (
        <div className="settings-foot">
          <div className="row">
            <Button onClick={onClose}>取消</Button>
            <Button variant={action.run === 'stop' ? 'danger' : 'primary'} disabled={!!busy} onClick={() => onAction(action.run)}>{action.label}</Button>
          </div>
        </div>
      )}
    </>
  );
}

function impactGroups<T>(items: T[], effect: (item: T) => 'stop' | 'reconnect') {
  const stop: T[] = [];
  const reconnect: T[] = [];
  for (const item of items) (effect(item) === 'stop' ? stop : reconnect).push(item);
  return { stop, reconnect };
}

export interface ReviewProps {
  view: TopologyView;
  review: Review;
  /** 配置页：移动写成从哪个节点换到哪个节点 */
  plain?: boolean;
  error?: string;
  flowMode: 'checking' | 'auto' | 'review' | 'replaying' | 'confirming';
  busy?: string;
  onCancel: () => void;
  onConfirm: () => void;
  onReplay: () => void;
}

export function ReviewContent({ view, review, plain, error, flowMode, busy, onCancel, onConfirm, onReplay }: ReviewProps) {
  const impact: Omit<TopologyImpact, 'token'> | undefined = review.impact;
  const blocked = impact?.blocked;
  const place = (id: string | null) => {
    if (!plain) return namespaceName(view, id);
    if (id === DIRECT_NAMESPACE_ID) return '直连';
    const nodeId = id && view.namespaces.find(ns => ns.id === id)?.nodeId;
    return id === null ? '没选网络' : view.nodes.find(n => n.id === nodeId)?.name ?? '新选的节点';
  };
  const pending = flowMode === 'replaying' || flowMode === 'confirming' || busy === 'preview' || busy === 'apply';
  const showReplay = !blocked && !review.invalid && (!!review.conflict || !impact || !!error);
  const showConfirm = !!impact && !blocked && !review.invalid;
  const moveList = impact?.moves ?? [];
  const sessions = impact?.sessions ?? [];
  const browsers = impact?.browsers ?? [];
  const sGroups = impactGroups(sessions, item => item.effect);
  const bGroups = impactGroups(browsers, item => item.effect);
  return (
    <>
      <div className="settings">
        {review.conflict ? (
          <div className="setting" role="alert">
            <span>
              <b>配置已更新</b>
              <span className="details">预览期间配置发生了变化，请重新预览后再确认。</span>
            </span>
          </div>
        ) : null}
        {pending ? (
          <p className="review-note" role="status">
            {flowMode === 'confirming' || busy === 'apply'
              ? '正在应用修改…'
              : flowMode === 'replaying' ? '正在重新检查受影响的会话和浏览器…' : '正在检查受影响的会话和浏览器…'}
          </p>
        ) : null}
        {review.invalid ? <div role="alert" id="err">{plainText(review.invalid)}</div> : null}
        {error ? <div role="alert" id="err">{error}</div> : null}
        {impact?.blocked ? (
          <div className="setting" role="alert">
            <span>
              <b>无法应用</b>
              <span className="details">{plainText(impact.blocked)}</span>
            </span>
          </div>
        ) : null}
        {impact?.warnings.map((warning, index) => (
          <div className="setting" role="alert" key={`warning-${index}`}>
            <span>
              <b>注意</b>
              <span className="details">{plainText(warning)}</span>
            </span>
          </div>
        ))}
        {moveList.length > 0 ? (
          <>
            <h3>{plain ? '会更换网络的账号' : '会移动的账号'}</h3>
            {moveList.map(move => (
              <div className="setting" key={topologyMemberKey(move.member)}>
                <span>
                  <b>{move.label}{move.linked ? '（共用登录，一起更换）' : ''}</b>
                  <span className="details">
                    {place(move.from)} → {place(move.to)}
                  </span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {sGroups.stop.length > 0 ? (
          <>
            <h3>将停止的会话</h3>
            {sGroups.stop.map(session => (
              <div className="setting" key={session.sessionId}>
                <span>
                  <b>{session.title || session.kind}</b>
                  <span className="details">
                    停止 · {session.type} · {session.running ? '运行中' : '未运行'}
                  </span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {sGroups.reconnect.length > 0 ? (
          <>
            <h3>将重连的会话</h3>
            {sGroups.reconnect.map(session => (
              <div className="setting" key={session.sessionId}>
                <span>
                  <b>{session.title || session.kind}</b>
                  <span className="details">
                    重连 · {session.type} · {session.running ? '运行中' : '未运行'}
                  </span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {bGroups.stop.length > 0 ? (
          <>
            <h3>将停止的浏览器</h3>
            {bGroups.stop.map(browser => (
              <div className="setting" key={browser.profileId}>
                <span>
                  <b>{browser.label}</b>
                  <span className="details">停止 · {browser.tabs} 个页签</span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {bGroups.reconnect.length > 0 ? (
          <>
            <h3>将重连的浏览器</h3>
            {bGroups.reconnect.map(browser => (
              <div className="setting" key={browser.profileId}>
                <span>
                  <b>{browser.label}</b>
                  <span className="details">重连 · {browser.tabs} 个页签</span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {impact && !impact.sessions.length && !impact.browsers.length ? (
          <p className="review-note">没有运行中的会话或浏览器需要中断。</p>
        ) : null}
      </div>
      <div className="settings-foot">
        <span>{review.destructive ? '此操作不可撤销' : ''}</span>
        <div className="row">
          <Button onClick={onCancel}>取消</Button>
          {showReplay ? (
            <Button disabled={pending} onClick={onReplay}>重新预览</Button>
          ) : null}
          {showConfirm ? (
            <Button variant={review.destructive ? 'danger' : 'primary'} disabled={pending} onClick={onConfirm}>确认应用</Button>
          ) : null}
        </div>
      </div>
    </>
  );
}
