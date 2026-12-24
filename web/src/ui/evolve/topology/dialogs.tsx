import { useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import {
  topologyMemberKey,
  type EngineVmStatus, type TopologyChange, type TopologyImpact, type TopologyMemberInfo,
  type TopologyNamespace, type TopologyNode, type TopologySubscription, type TopologyView,
} from '@cosyee/shared';
import { uuid } from '../../../core/browser';
import { AppLogo, ProtoIcon } from './art';
import { groupKeyOf, groupLabelOf, nodePlaceText } from './layout';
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
    case 'stopped': return vm.version ? '已停止' : '安装未完成';
    case 'starting': return '启动中';
    case 'running': return '运行中';
    case 'fault': return '故障';
    default: return String(vm.state);
  }
}

export function vmUnavailable(vm: EngineVmStatus) {
  return vm.kind === 'none' || vm.state === 'unsupported';
}

export function vmUnavailableReason(vm: EngineVmStatus) {
  return vm.reason || '当前平台不支持 Linux 虚拟机';
}

export function vmCapsuleText(vm: EngineVmStatus) {
  if (vmUnavailable(vm)) return `Linux VM · 不可用：${vmUnavailableReason(vm)}`;
  const pct = (vm.state === 'installing' || vm.state === 'starting') && vm.progress != null
    ? ` ${Math.round(Math.max(0, Math.min(1, vm.progress)) * 100)}%`
    : '';
  return `Linux VM · ${vmStateLabel(vm)}${pct}`;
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

function formatTime(ts: number | undefined) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ts);
  }
}

export function nodeStatusText(node: TopologyNode) {
  switch (node.state) {
    case 'testing': return '测试中';
    case 'ok': return `可用${node.latencyMs != null ? ` · ${node.latencyMs} ms` : ''}`;
    case 'failed': return '故障';
    default: return '未测试';
  }
}

export function nodeSourceText(node: TopologyNode) {
  switch (node.source) {
    case 'subscription': return '订阅';
    case 'imported': return '旧内置导入';
    default: return '手动';
  }
}

export function nodeExitText(node: TopologyNode) {
  if (!node.exit) return '';
  return [node.exit.country, node.exit.city, node.exit.ip, node.exit.org].filter(Boolean).join(' · ');
}

function nodeUsage(view: TopologyView) {
  const counts = new Map<string, number>();
  for (const info of view.members) {
    const id = info.namespaceId && view.namespaces.find(ns => ns.id === info.namespaceId)?.nodeId;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export function namespaceNodeText(view: TopologyView, ns: TopologyNamespace) {
  const node = ns.nodeId ? view.nodes.find(n => n.id === ns.nodeId) : undefined;
  if (!node) return '未接线';
  return nodePlaceText(node, view.namespaces);
}

export interface MenuChoice {
  key: string;
  label: string;
  desc: string;
  art: ReactNode;
  pressed?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface MenuSpec {
  title: string;
  choices: MenuChoice[];
}

export function MenuContent({ menu }: { menu: MenuSpec }) {
  return (
    <div className="choices">
      {menu.choices.map(choice => (
        <button
          type="button"
          className="choice"
          key={choice.key}
          aria-pressed={!!choice.pressed}
          disabled={choice.disabled}
          onClick={choice.onSelect}
        >
          {choice.art}
          <span><b>{choice.label}</b><span className="details">{choice.desc}</span></span>
          {choice.pressed ? <ProtoIcon name="check" /> : null}
        </button>
      ))}
    </div>
  );
}

export interface PickProps {
  view: TopologyView;
  ns: TopologyNamespace;
  groupKey: string;
  groupLabel: string;
  error?: string;
  onCancel: () => void;
  onSubmit: (changes: TopologyChange[], message: string) => void;
}

export function PickContent({ view, ns, groupKey, groupLabel, error, onCancel, onSubmit }: PickProps) {
  const rows = view.members
    .map((info, index) => ({ info, index }))
    .filter(row => groupKeyOf(row.info) === groupKey);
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
      if (info.locked) continue;
      const wanted = selected.has(index);
      if (wanted && info.namespaceId !== ns.id) {
        changes.push({ op: 'bind', member: info.member, namespaceId: ns.id });
      } else if (!wanted && info.namespaceId === ns.id) {
        changes.push({ op: 'bind', member: info.member, namespaceId: null });
      }
    }
    if (!changes.length) { onCancel(); return; }
    onSubmit(changes, `已更新 ${groupLabel} 账号`);
  };
  return (
    <form onSubmit={submit}>
      <div className="settings editor">
        <p>{ns.name}</p>
        {rows.length === 0 ? <p className="review-note">暂无可选择的成员。</p> : null}
        {rows.map(({ info, index }) => {
          const detail = info.namespaceId == null ? '未绑定'
            : info.namespaceId === ns.id ? '当前组'
              : `来自 ${namespaceName(view, info.namespaceId)}`;
          return (
            <label key={topologyMemberKey(info.member)}>
              <input
                type="checkbox"
                value={index}
                checked={selected.has(index)}
                disabled={!!info.locked}
                onChange={(e: ChangeEvent<HTMLInputElement>) => hold(index, e.target.checked)}
              />
              <span>
                {info.label}
                <span className="details">
                  {detail}{info.locked ? ` · 已锁定：${info.locked}` : ''}
                </span>
              </span>
            </label>
          );
        })}
        <div role="alert" id="err">{error || ''}</div>
      </div>
      <div className="settings-foot">
        <button type="button" className="quiet" data-close onClick={onCancel}>取消</button>
        <button className="action" type="submit">保存</button>
      </div>
    </form>
  );
}

export type EditorSpec =
  | { kind: 'namespace.create' }
  | { kind: 'namespace.rename'; ns: TopologyNamespace }
  | { kind: 'node.add' }
  | { kind: 'node.rename'; node: TopologyNode }
  | { kind: 'node.remove'; node: TopologyNode }
  | { kind: 'subscription.add' }
  | { kind: 'subscription.remove'; sub: TopologySubscription };

export function editorTitle(editor: EditorSpec) {
  switch (editor.kind) {
    case 'namespace.create': return '新增 Namespace';
    case 'namespace.rename': return '重命名 Namespace';
    case 'node.add': return '添加节点';
    case 'node.rename': return '重命名节点';
    case 'node.remove': return '删除节点';
    case 'subscription.add': return '添加订阅';
    case 'subscription.remove': return '删除订阅';
  }
}

export interface EditorProps {
  editor: EditorSpec;
  view: TopologyView;
  /** 配置页：按账号说明谁在用，不出现 Namespace */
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
  const secretRef = useRef<HTMLInputElement>(null);
  const secretRaw = useRef('');

  const owners = editor.kind === 'node.remove'
    ? view.namespaces.filter(ns => ns.nodeId === editor.node.id)
    : editor.kind === 'subscription.remove'
      ? view.namespaces.filter(ns => {
        const node = view.nodes.find(n => n.id === ns.nodeId);
        return node?.subscriptionId === editor.sub.id;
      })
      : [];

  const secretValue = () => {
    const current = secretRef.current;
    return secretRaw.current || current?.value.trim() || '';
  };
  const clearSecret = () => {
    secretRaw.current = '';
    if (secretRef.current) secretRef.current.value = '';
  };
  const onSecretPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData?.getData('text') ?? '';
    if (!/[\r\n]/.test(text)) return;
    e.preventDefault();
    secretRaw.current = text;
    if (secretRef.current) secretRef.current.value = '••••••••';
  };
  const onSecretKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (secretRaw.current && e.key.length === 1) {
      e.preventDefault();
      secretRaw.current = '';
      e.currentTarget.value = e.key;
    }
  };
  const secretInput = (label: string, id: string, placeholder: string) => (
    <input
      ref={secretRef}
      id={id}
      type="password"
      autoComplete="new-password"
      spellCheck={false}
      aria-label={label}
      placeholder={placeholder}
      onPaste={onSecretPaste}
      onKeyDown={onSecretKeyDown}
      onChange={() => {
        const current = secretRef.current;
        if (!current || current.value !== '••••••••') secretRaw.current = '';
      }}
    />
  );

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
    if (editor.kind === 'node.add') {
      const value = name.trim();
      const secret = secretValue();
      if (!secret) { setLocalError('请输入节点分享链接或 YAML'); return; }
      clearSecret();
      onSubmit({
        op: 'node.add', id: uuid(), uri: secret, ...(value ? { name: value } : {}),
      }, value ? `已添加节点 ${value}` : '已添加节点');
      return;
    }
    if (editor.kind === 'node.rename') {
      const value = name.trim();
      if (!value) { setLocalError('请输入名称'); return; }
      onSubmit({ op: 'node.rename', id: editor.node.id, name: value }, `已将节点改名为 ${value}`);
      return;
    }
    if (editor.kind === 'node.remove') {
      if (owners.length && !replaceWith) { setLocalError('请选择替换节点或明确断开'); return; }
      const change: TopologyChange = owners.length
        ? { op: 'node.remove', id: editor.node.id, replaceWith: replaceWith === '__null__' ? null : replaceWith }
        : { op: 'node.remove', id: editor.node.id };
      onSubmit(change, `已删除节点 ${editor.node.name}`);
      return;
    }
    if (editor.kind === 'subscription.add') {
      const value = name.trim();
      const secret = secretValue();
      if (!secret) { setLocalError('请输入订阅地址'); return; }
      clearSecret();
      onSubmit({
        op: 'subscription.add', id: uuid(), url: secret, ...(value ? { name: value } : {}),
      }, value ? `已添加订阅 ${value}` : '已添加订阅');
      return;
    }
    if (editor.kind === 'subscription.remove') {
      if (owners.length && !replaceWith) { setLocalError('请选择替换节点或明确断开'); return; }
      const change: TopologyChange = owners.length
        ? { op: 'subscription.remove', id: editor.sub.id, replaceWith: replaceWith === '__null__' ? null : replaceWith }
        : { op: 'subscription.remove', id: editor.sub.id };
      onSubmit(change, `已删除订阅 ${editor.sub.name}`);
    }
  };

  // 分组里没有账号时仍按分组列出，否则用户看不出是谁在用。
  const members = view.members.filter(info => owners.some(ns => ns.id === info.namespaceId)).map(info => info.label);
  const users = plain && members.length ? members : owners.map(ns => ns.name);
  const unit = plain && members.length ? '账号' : plain ? '分组' : ' Namespace ';
  const picker = { nodes: view.nodes, subscriptions: view.subscriptions, usage: nodeUsage(view), container };
  let okLabel = '保存';
  let body: ReactNode = null;
  if (editor.kind === 'namespace.create') {
    okLabel = '创建';
    body = (
      <>
        <h3>名称</h3>
        <input type="text" id="nsName" maxLength={32} aria-label="名称" placeholder="输入名称"
          value={name} onChange={e => setName(e.target.value)} />
        <h3>代理节点</h3>
        <NodePicker {...picker} label="代理节点" value={nodeId || undefined} placeholder="暂不连接" noneLabel="暂不连接"
          allowNone={!!nodeId} onPick={id => setNodeId(id ?? '')} />
      </>
    );
  } else if (editor.kind === 'namespace.rename') {
    okLabel = '保存';
    body = (
      <>
        <h3>名称</h3>
        <input type="text" id="nsName" maxLength={32} aria-label="名称" placeholder="输入名称"
          value={name} onChange={e => setName(e.target.value)} />
      </>
    );
  } else if (editor.kind === 'node.add') {
    okLabel = '添加';
    body = (
      <>
        <h3>名称（可选）</h3>
        <input type="text" id="nodeName" maxLength={64} aria-label="节点名称" placeholder="例如：东京节点"
          value={name} onChange={e => setName(e.target.value)} />
        <h3>分享链接或 Clash 节点 YAML</h3>
        {secretInput('节点分享链接或 YAML', 'nodeUri', '粘贴节点分享链接或一段 YAML（只写不读）')}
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
              noneLabel="断开并阻断网络" allowNone exclude={node => node.id === editor.node.id} onPick={id => setReplaceWith(id ?? '__null__')} />
          </>
        ) : <p>这个节点没有被使用，删除后不可恢复。</p>}
      </>
    );
  } else if (editor.kind === 'subscription.add') {
    okLabel = '添加';
    body = (
      <>
        <h3>名称（可选）</h3>
        <input type="text" id="subName" maxLength={64} aria-label="订阅名称" placeholder="例如：机场订阅"
          value={name} onChange={e => setName(e.target.value)} />
        <h3>订阅地址</h3>
        {secretInput('订阅地址', 'subUrl', '粘贴订阅地址（只写不读）')}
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
              noneLabel="断开并阻断网络" allowNone exclude={node => node.subscriptionId === editor.sub.id} onPick={id => setReplaceWith(id ?? '__null__')} />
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
        <button type="button" className="quiet" data-close onClick={onCancel}>取消</button>
        <button className="action" type="submit" disabled={busy}>{okLabel}</button>
      </div>
    </form>
  );
}

export interface ManageProps {
  view: TopologyView;
  busy?: string;
  error?: string;
  onOpenEditor: (editor: EditorSpec) => void;
  onDeleteNode: (node: TopologyNode) => void;
  onDeleteSub: (sub: TopologySubscription) => void;
  onTestNode: (node: TopologyNode) => void;
  onSubmitChanges: (changes: TopologyChange[], message: string) => void;
  onOpenProxyMenu: (nsIndex: number, anchor: HTMLElement) => void;
  onClose: () => void;
}

const PAGE_SIZE = 20;

export function ManageContent({
  view, busy, error, onOpenEditor, onDeleteNode, onDeleteSub, onTestNode, onSubmitChanges,
  onOpenProxyMenu, onClose,
}: ManageProps) {
  const [nodeQuery, setNodeQuery] = useState('');
  const [nodePage, setNodePage] = useState(0);
  const [subQuery, setSubQuery] = useState('');
  const [subPage, setSubPage] = useState(0);
  const disabled = !!busy;
  const readOnly = !!view.readOnly;
  const vmReady = !readOnly || (view.vm.state !== 'missing' && !(view.vm.state === 'stopped' && !view.vm.version));

  const canUnbindOnly = (info: TopologyMemberInfo) => !!info.unbindOnly && info.namespaceId !== null;

  const bindMember = (info: TopologyMemberInfo, namespaceId: string | null) => {
    const allowUnbind = namespaceId === null && canUnbindOnly(info);
    if (disabled || (readOnly && !allowUnbind) || (!allowUnbind && info.locked) || info.namespaceId === namespaceId) return;
    const target = namespaceId === null ? '直连' : namespaceName(view, namespaceId);
    onSubmitChanges(
      [{ op: 'bind', member: info.member, namespaceId }],
      namespaceId === null ? `${info.label} 已改为直连` : `${info.label} 已移入 ${target}`,
    );
  };
  const setExit = (ns: TopologyNamespace, nodeId: string | null) => {
    if (disabled || readOnly || ns.nodeId === nodeId) return;
    const node = nodeId ? view.nodes.find(n => n.id === nodeId) : undefined;
    onSubmitChanges(
      [{ op: 'namespace.node', id: ns.id, nodeId }],
      node ? `${ns.name} 已连接 ${node.name}` : `${ns.name} 已断开节点`,
    );
  };

  const nq = nodeQuery.trim().toLowerCase();
  const filteredNodes = view.nodes.filter(node => !nq || [
    node.name, node.protocol, node.address, node.region, node.source, node.error,
    node.exit?.country, node.exit?.city, node.exit?.ip, node.exit?.org,
  ].some(value => value?.toLowerCase().includes(nq)));
  const nodePages = Math.max(1, Math.ceil(filteredNodes.length / PAGE_SIZE));
  const nPage = Math.min(nodePage, nodePages - 1);
  const pagedNodes = filteredNodes.slice(nPage * PAGE_SIZE, nPage * PAGE_SIZE + PAGE_SIZE);

  const sq = subQuery.trim().toLowerCase();
  const filteredSubs = view.subscriptions.filter(sub => !sq || [sub.name, sub.error]
    .some(value => value?.toLowerCase().includes(sq)));
  const subPages = Math.max(1, Math.ceil(filteredSubs.length / PAGE_SIZE));
  const sPage = Math.min(subPage, subPages - 1);
  const pagedSubs = filteredSubs.slice(sPage * PAGE_SIZE, sPage * PAGE_SIZE + PAGE_SIZE);

  const showImport = view.importable.nodes > 0 || view.importable.subscriptions > 0;
  const showNodeSearch = view.nodes.length > 8 || !!nodeQuery;
  const showSubSearch = view.subscriptions.length > 8 || !!subQuery;

  return (
    <>
      <div className="settings">
        <h3>账号归属</h3>
        {view.members.length === 0 ? <p className="review-note">还没有账号或浏览器。</p> : null}
        {view.members.map(info => (
          <div className="setting" key={topologyMemberKey(info.member)}>
            <span className="row">
              <AppLogo
                icon={info.icon}
                type={info.member.kind === 'account' ? info.member.type : undefined}
                groupLabel={info.groupLabel}
                title={info.label}
              />
              <span>
                <b>{info.label}</b>
                <span className="details">
                  {groupLabelOf(info)}{info.locked ? ` · 已锁定：${info.locked}` : ''}
                </span>
              </span>
            </span>
            <div className="seg" role="group" aria-label={`${info.label} 的 Namespace`}>
              <button
                type="button"
                aria-pressed={info.namespaceId === null}
                disabled={disabled || (canUnbindOnly(info) ? false : (readOnly || !!info.locked))}
                onClick={() => bindMember(info, null)}
              >{canUnbindOnly(info) ? '解除绑定' : '直连'}</button>
              {view.namespaces.map(ns => (
                <button
                  type="button"
                  key={ns.id}
                  aria-pressed={info.namespaceId === ns.id}
                  disabled={disabled || readOnly || !!info.locked}
                  onClick={() => bindMember(info, ns.id)}
                >{ns.name}</button>
              ))}
            </div>
          </div>
        ))}

        <hr />
        <h3>代理节点</h3>
        {view.namespaces.map((ns, n) => {
          const count = view.members.filter(info => info.namespaceId === ns.id).length;
          return (
            <div className="setting" key={ns.id}>
              <span>
                <b>{ns.name}</b>
                <span className="details">
                  {namespaceNodeText(view, ns)} · {count} 个成员 · {namespaceStateText(ns)}
                </span>
              </span>
              <div className="seg locations" role="group" aria-label={`${ns.name} 的代理出口`}>
                <button
                  type="button"
                  aria-pressed={ns.nodeId === null}
                  disabled={disabled || readOnly}
                  onClick={() => setExit(ns, null)}
                >无</button>
                {view.nodes.length <= 12
                  ? view.nodes.map(node => (
                    <button
                      type="button"
                      key={node.id}
                      aria-pressed={ns.nodeId === node.id}
                      disabled={disabled || readOnly}
                      onClick={() => setExit(ns, node.id)}
                    >{node.name}</button>
                  ))
                  : (
                    <button
                      type="button"
                      aria-pressed={ns.nodeId !== null}
                      disabled={disabled || readOnly}
                      onClick={e => onOpenProxyMenu(n, e.currentTarget)}
                    >选择…</button>
                  )}
              </div>
            </div>
          );
        })}

        <hr />
        <h3>节点</h3>
        <div className="setting">
          <span>
            <b>节点管理</b>
            <span className="details">共 {view.nodes.length} 个节点</span>
          </span>
          <div className="manage-actions">
            <button
              type="button"
              className="action"
              disabled={disabled}
              onClick={() => onOpenEditor({ kind: 'node.add' })}
            >添加节点</button>
          </div>
        </div>
        {showImport ? (
          <div className="setting">
            <span>
              <b>导入旧内置代理</b>
              <span className="details">
                发现 {view.importable.nodes} 个节点、{view.importable.subscriptions} 个订阅；只读导入，不改原文件
              </span>
            </span>
            <div className="manage-actions">
              <button
                type="button"
                className="quiet"
                aria-label="导入旧内置代理"
                disabled={disabled}
                onClick={() => onSubmitChanges([{ op: 'legacy.import' }], '已导入旧内置代理')}
              >导入</button>
            </div>
          </div>
        ) : null}
        {showNodeSearch ? (
          <input
            className="search"
            type="search"
            aria-label="搜索节点"
            placeholder="搜索节点"
            value={nodeQuery}
            onChange={e => { setNodeQuery(e.target.value); setNodePage(0); }}
          />
        ) : null}
        {pagedNodes.map(node => (
          <div className="setting" key={node.id}>
            <span>
              <b>{node.name}</b>
              <span className="details">
                {node.protocol} · {nodeStatusText(node)} · {nodeSourceText(node)}
                {node.address ? ` · ${node.address}` : ''}
                {node.region ? ` · ${node.region}` : ''}
              </span>
              {node.exit ? <span className="details">出口：{nodeExitText(node)}</span> : null}
              {node.checkedAt ? <span className="details">最近检查：{formatTime(node.checkedAt)}</span> : null}
              {node.error ? <span className="details err-text" role="alert">{node.error}</span> : null}
            </span>
            <div className="seg">
              <button
                type="button"
                disabled={disabled || !vmReady || node.state === 'testing'}
                title={vmReady ? undefined : '请先安装虚拟机'}
                onClick={() => onTestNode(node)}
              >{node.state === 'testing' ? '测速中' : '测速'}</button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onOpenEditor({ kind: 'node.rename', node })}
              >改名</button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onDeleteNode(node)}
              >删除</button>
            </div>
          </div>
        ))}
        {filteredNodes.length === 0 ? (
          <p className="review-note">{view.nodes.length ? '没有匹配的节点。' : '还没有节点。'}</p>
        ) : null}
        {nodePages > 1 ? (
          <div className="pager">
            <button type="button" disabled={nPage <= 0} onClick={() => setNodePage(nPage - 1)}>上一页</button>
            <span>第 {nPage + 1} / {nodePages} 页</span>
            <button type="button" disabled={nPage >= nodePages - 1} onClick={() => setNodePage(nPage + 1)}>下一页</button>
          </div>
        ) : null}

        <hr />
        <h3>订阅</h3>
        <div className="setting">
          <span>
            <b>订阅管理</b>
            <span className="details">共 {view.subscriptions.length} 个订阅</span>
          </span>
          <div className="manage-actions">
            <button
              type="button"
              className="action"
              disabled={disabled}
              onClick={() => onOpenEditor({ kind: 'subscription.add' })}
            >添加订阅</button>
          </div>
        </div>
        {showSubSearch ? (
          <input
            className="search"
            type="search"
            aria-label="搜索订阅"
            placeholder="搜索订阅"
            value={subQuery}
            onChange={e => { setSubQuery(e.target.value); setSubPage(0); }}
          />
        ) : null}
        {pagedSubs.map(sub => (
          <div className="setting" key={sub.id}>
            <span>
              <b>{sub.name}</b>
              <span className="details">
                {sub.nodeCount} 个节点
                {sub.usedBytes != null || sub.totalBytes != null
                  ? ` · ${formatBytes(sub.usedBytes)}${sub.totalBytes != null ? ` / ${formatBytes(sub.totalBytes)}` : ''}` : ''}
                {sub.updatedAt ? ` · 更新于 ${formatTime(sub.updatedAt)}` : ''}
                {sub.expiresAt ? ` · 到期 ${formatTime(sub.expiresAt)}` : ''}
              </span>
              {sub.error ? <span className="details err-text" role="alert">{sub.error}</span> : null}
            </span>
            <div className="seg">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onSubmitChanges([{ op: 'subscription.refresh', id: sub.id }], `已更新订阅 ${sub.name}`)}
              >更新</button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onDeleteSub(sub)}
              >删除</button>
            </div>
          </div>
        ))}
        {filteredSubs.length === 0 ? (
          <p className="review-note">{view.subscriptions.length ? '没有匹配的订阅。' : '还没有订阅。'}</p>
        ) : null}
        {subPages > 1 ? (
          <div className="pager">
            <button type="button" disabled={sPage <= 0} onClick={() => setSubPage(sPage - 1)}>上一页</button>
            <span>第 {sPage + 1} / {subPages} 页</span>
            <button type="button" disabled={sPage >= subPages - 1} onClick={() => setSubPage(sPage + 1)}>下一页</button>
          </div>
        ) : null}
        <div role="alert" id="err">{error || ''}</div>
      </div>
      <div className="settings-foot">
        <span />
        <button type="button" className="action" onClick={onClose}>完成</button>
      </div>
    </>
  );
}

export interface VmProps {
  vm: EngineVmStatus;
  hostName?: string;
  readOnly?: boolean;
  busy?: string;
  error?: string;
  onAction: (action: VmAction) => void;
  onClose: () => void;
}

export function VmContent({ vm, hostName, readOnly, busy, error, onAction, onClose }: VmProps) {
  const unavailable = vmUnavailable(vm);
  const reason = vmUnavailableReason(vm);
  // 本机模式不常驻虚拟机：只能安装和重试，不能启停。
  let action: { run: VmAction; label: string } | undefined;
  if (!unavailable) {
    if (vm.state === 'missing') action = vm.needs === 'restart' ? undefined : { run: 'install', label: '安装' };
    else if (vm.state === 'fault') action = { run: 'install', label: '重试' };
    else if (vm.state === 'stopped' && !vm.version) action = { run: 'install', label: '继续安装' };
    else if (readOnly) action = undefined;
    else if (vm.state === 'stopped') action = { run: 'start', label: '启动' };
    else if (vm.state === 'running') action = { run: 'stop', label: '停止' };
  }
  const host = hostName || '运行 Cosyee 的电脑';
  const note = vm.needs === 'restart' ? `请重启 ${host}（选“重启”，不要选“关机”），再回到这里点“安装”。Cosyee 不会自动重启电脑。`
    : action?.run === 'install' ? `会在 ${host} 上下载并安装一个专用的 Linux 虚拟机，不影响已有的 WSL 系统，也不改变账号现在的联网方式。${
      vm.needs === 'wsl' ? `Windows 会在 ${host} 上弹出管理员确认，请到那台电脑上点“是”；装完可能需要重启电脑。` : ''}`
    : vm.state === 'installing' ? '可以关掉这个窗口，安装会继续。'
    : readOnly && vm.state === 'stopped' ? '已经装好。本机模式只在测速时临时启动它。' : '';
  const kindLabel = vm.kind === 'wsl2' ? 'WSL2' : vm.kind === 'macos' ? 'macOS 虚拟机' : '当前平台';
  const progress = vm.progress != null ? Math.round(Math.max(0, Math.min(1, vm.progress)) * 100) : null;
  return (
    <>
      <div className="settings">
        <h3>虚拟机状态</h3>
        <div className="setting">
          <span>
            <b>{vmStateLabel(vm)}</b>
            <span className="details">
              {kindLabel}{vm.reason ? ` · ${vm.reason}` : unavailable ? ` · ${reason}` : ''}
            </span>
          </span>
        </div>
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
      <div className="settings-foot">
        <span />
        <div className="row">
          <button type="button" className="quiet" data-close onClick={onClose}>关闭</button>
          {action ? (
            <button
              type="button"
              className="action"
              disabled={!!busy}
              onClick={() => onAction(action.run)}
            >{action.label}</button>
          ) : null}
        </div>
      </div>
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
  /** 配置页：不出现 Namespace，只说账号和节点 */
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
  const say = (text: string) => (plain ? plainText(text) : text);
  const place = (id: string | null) => {
    if (!plain) return namespaceName(view, id);
    const nodeId = id && view.namespaces.find(ns => ns.id === id)?.nodeId;
    return id === null ? '不使用节点' : view.nodes.find(n => n.id === nodeId)?.name ?? '新选的节点';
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
        {review.invalid ? <div role="alert" id="err">{say(review.invalid)}</div> : null}
        {error ? <div role="alert" id="err">{error}</div> : null}
        {impact?.blocked ? (
          <div className="setting" role="alert">
            <span>
              <b>无法应用</b>
              <span className="details">{say(impact.blocked)}</span>
            </span>
          </div>
        ) : null}
        {impact?.warnings.map((warning, index) => (
          <div className="setting" role="alert" key={`warning-${index}`}>
            <span>
              <b>注意</b>
              <span className="details">{say(warning)}</span>
            </span>
          </div>
        ))}
        {moveList.length > 0 ? (
          <>
            <h3>{plain ? '会更换节点的账号' : '成员移动'}</h3>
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
          <button type="button" className="quiet" data-close onClick={onCancel}>取消</button>
          {showReplay ? (
            <button type="button" className="quiet" disabled={pending} onClick={onReplay}>重新预览</button>
          ) : null}
          {showConfirm ? (
            <button type="button" className="action" disabled={pending} onClick={onConfirm}>确认应用</button>
          ) : null}
        </div>
      </div>
    </>
  );
}
