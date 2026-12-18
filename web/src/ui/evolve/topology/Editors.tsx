import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  topologyMemberKey, type TopologyChange, type TopologyExit, type TopologyMemberInfo,
  type TopologyNamespace, type TopologyNode, type TopologySubscription, type TopologyView,
} from '@cosyee/shared';
import { uuid } from '../../../core/browser';
import { Icon } from '../../icons/Icon';
import { Button, Dialog, IconButton, Row, SegmentedControl, Stack, StatusDot, TextField } from '../../kit';
import { namespaceName, type TopologyModel } from './topology';

export type Editor =
  | { op: 'namespace.create' | 'node.add' | 'subscription.add' }
  | { op: 'namespace.rename' | 'namespace.node'; ns: TopologyNamespace }
  | { op: 'node.rename' | 'node.remove'; node: TopologyNode }
  | { op: 'subscription.remove'; subscription: TopologySubscription }
  | { op: 'bind'; info: TopologyMemberInfo };

type Preview = (change: TopologyChange) => void;

export function bytes(n: number) {
  if (n < 1024) return n + ' B';
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + ' MB';
  return (n / 1024 ** 3).toFixed(2) + ' GB';
}

export function exitText(exit: TopologyExit) {
  return [exit.ip, exit.country, exit.city, exit.org].filter(Boolean).join(' · ');
}

export function nodeStatus(node: TopologyNode) {
  const state = { unknown: '未测试', testing: '测试中', ok: '可用', failed: '故障' }[node.state];
  return node.state === 'ok' && node.latencyMs != null ? node.latencyMs + ' ms' : state;
}

// 订阅可能含大量节点。筛选与翻页共用同一份视图，切换时不发额外请求。
function Catalog<T extends { id: string; name: string }>({ items, render, hint }: {
  items: T[];
  render: (item: T) => ReactNode;
  hint: string;
}) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const term = query.trim().toLowerCase();
  const matches = useMemo(() => term ? items.filter(n => n.name.toLowerCase().includes(term)) : items, [items, term]);
  const size = 20;
  const pages = Math.ceil(matches.length / size);
  const current = Math.max(0, Math.min(page, pages - 1));
  return <Stack gap="2">
    {(items.length > 8 || query) && <TextField type="search" aria-label="按名称筛选" placeholder="按名称筛选" value={query}
      onChange={e => { setQuery(e.target.value); setPage(0); }} />}
    {!matches.length && <span className="nt-note">{term ? '没有匹配项' : hint}</span>}
    {matches.slice(current * size, (current + 1) * size).map(item =>
      <div key={item.id} className="nt-entry">{render(item)}</div>)}
    {pages > 1 && <Row justify="center">
      <Button disabled={!current} onClick={() => setPage(current - 1)}>上一页</Button>
      {current + 1} / {pages}
      <Button disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>下一页</Button>
    </Row>}
  </Stack>;
}

function NodeChoice({ nodes, selected, select }: {
  nodes: TopologyNode[];
  selected?: string | null;
  select: (id: string | null) => void;
}) {
  return <Stack gap="1">
    <Button className="nt-choice" aria-pressed={selected === null} onClick={() => select(null)}>
      未接线 · 阻断网络 {selected === null && <Icon name="check" />}
    </Button>
    <Catalog items={nodes} hint="暂无其他节点" render={node =>
      <Button className="nt-choice" aria-pressed={node.id === selected} onClick={() => select(node.id)}>
        <span>{node.name} · {node.protocol} · {nodeStatus(node)}</span>
        {node.id === selected && <Icon name="check" />}
      </Button>} />
  </Stack>;
}

const titles = {
  'namespace.create': '新增 Namespace', 'namespace.rename': '修改 Namespace 名称',
  'namespace.node': '选择出口节点', bind: '移动成员', 'node.add': '添加节点',
  'node.rename': '修改节点名称', 'node.remove': '删除节点',
  'subscription.add': '添加订阅', 'subscription.remove': '删除订阅',
};

export function EditorDialog({ edit, view, preview, close }: {
  edit: Editor;
  view: TopologyView;
  preview: Preview;
  close: () => void;
}) {
  const form = useId();
  const [version] = useState(view.version);
  const [name, setName] = useState('ns' in edit ? edit.ns.name : 'node' in edit ? edit.node.name : '');
  const secret = useRef<HTMLInputElement>(null);
  const yaml = useRef('');
  const [selected, select] = useState<string | null | undefined>(
    edit.op === 'namespace.node' ? edit.ns.nodeId : edit.op === 'namespace.create' ? null : undefined,
  );
  const adding = edit.op === 'node.add' || edit.op === 'subscription.add';
  const naming = adding || edit.op === 'namespace.create' || edit.op === 'namespace.rename' || edit.op === 'node.rename';
  const removing = edit.op === 'node.remove' || edit.op === 'subscription.remove';
  const excluded = new Set<string>();
  if (edit.op === 'node.remove') excluded.add(edit.node.id);
  if (edit.op === 'subscription.remove') {
    for (const node of view.nodes) if (node.subscriptionId === edit.subscription.id) excluded.add(node.id);
  }
  const owners = removing ? view.namespaces.filter(n => n.nodeId && excluded.has(n.nodeId)) : [];
  const member = edit.op === 'bind' ? view.members.find(m => topologyMemberKey(m.member) === topologyMemberKey(edit.info.member)) : undefined;
  const invalid = view.version !== version ? '拓扑已更新，请关闭后重新选择。' :
    edit.op === 'bind' && (!member || member.locked) ? member?.locked ?? '成员已移除' : undefined;
  const needsNode = edit.op === 'namespace.node' || edit.op === 'namespace.create' || owners.length > 0;
  const disabled = !!invalid || (naming && !adding && !name.trim()) ||
    (needsNode && selected === undefined) || (edit.op === 'namespace.node' && selected === edit.ns.nodeId);

  function submit() {
    if (disabled) return;
    const label = name.trim();
    const input = yaml.current || secret.current?.value.trim();
    if (adding && !input) return;
    const replace = owners.length ? { replaceWith: selected } : {};
    switch (edit.op) {
      case 'node.add': preview({ op: edit.op, id: uuid(), uri: input!, name: label || undefined }); break;
      case 'subscription.add': preview({ op: edit.op, id: uuid(), url: input!, name: label || undefined }); break;
      case 'namespace.create': preview({ op: edit.op, id: uuid(), name: label, nodeId: selected }); break;
      case 'namespace.rename': preview({ op: edit.op, id: edit.ns.id, name: label }); break;
      case 'node.rename': preview({ op: edit.op, id: edit.node.id, name: label }); break;
      case 'namespace.node': preview({ op: edit.op, id: edit.ns.id, nodeId: selected! }); break;
      case 'node.remove': preview({ op: edit.op, id: edit.node.id, ...replace }); break;
      case 'subscription.remove': preview({ op: edit.op, id: edit.subscription.id, ...replace }); break;
    }
    yaml.current = '';
    if (secret.current) secret.current.value = '';
  }

  return <Dialog className="nt-dialog" scrimClassName="nt-overlay" title={titles[edit.op]} onClose={close} dismiss="form"
    footer={d => <>
      <Button onClick={d.close}>取消</Button>
      {edit.op !== 'bind' && <Button variant="primary" type="submit" form={form} disabled={disabled}>预览影响</Button>}
    </>}>
    {invalid && <div role="alert">{invalid}</div>}
    {edit.op === 'bind' ? member && <Stack gap="2">
      <strong>{member.groupLabel} · {member.label}</strong>
      <span className="nt-note">当前位置 · {namespaceName(view, member.namespaceId)}</span>
      {!!member.linked?.length && <span>将同步移动共用登录态的 {member.linked.length} 个成员</span>}
      <Button disabled={!!invalid || member.namespaceId === null} onClick={() => preview({ op: 'bind', member: member.member, namespaceId: null })}>移出并直连</Button>
      <Catalog items={view.namespaces} hint="请先新增 Namespace" render={ns =>
        <Button className="nt-choice" disabled={!!invalid || member.namespaceId === ns.id}
          onClick={() => preview({ op: 'bind', member: member.member, namespaceId: ns.id })}>
          移入 {ns.name}{!ns.nodeId || ns.state === 'blocked' || ns.state === 'fault' ? ' · 网络阻断' : ''}
        </Button>} />
    </Stack> :
    <form id={form} autoComplete="off" onSubmit={e => { e.preventDefault(); submit(); }}>
      <Stack>
        {naming && <label className="ui-field">名称{adding && '（可选）'}
          <TextField data-autofocus={!adding || undefined} value={name} onChange={e => setName(e.target.value)} required={!adding} />
        </label>}
        {adding && <label className="ui-field">
          {edit.op === 'node.add' ? '分享链接或 Clash 节点 YAML' : '订阅地址'}
          <TextField ref={secret} type="password" autoComplete="new-password" spellCheck={false} data-autofocus required
            onChange={e => { yaml.current = ''; e.target.setCustomValidity(e.target.value.trim() ? '' : '请输入有效内容'); }}
            onPaste={e => {
              // 单行密码框默认吞掉换行。多行 YAML 只保留在内存里，输入框中放掩码。
              const value = e.clipboardData.getData('text/plain').trim();
              if (edit.op !== 'node.add' || !/[\r\n]/.test(value)) return;
              e.preventDefault();
              yaml.current = value;
              e.currentTarget.value = '••••••••';
              e.currentTarget.setCustomValidity('');
              e.currentTarget.select();
            }} />
          <span className="ui-field__hint">仅用于本次提交，之后无法查看。</span>
        </label>}
        {edit.op === 'node.remove' && <strong>{edit.node.name}</strong>}
        {edit.op === 'subscription.remove' && <strong>{edit.subscription.name} 及其全部节点</strong>}
        {!!owners.length && <div>正在使用 · {owners.map(n => n.name).join('、')}。请选择替换节点或明确断开。</div>}
        {needsNode && <>
          {!removing && <strong>{edit.op === 'namespace.node' && edit.ns.name + ' · '}出口节点</strong>}
          <NodeChoice nodes={excluded.size ? view.nodes.filter(n => !excluded.has(n.id)) : view.nodes}
            selected={selected} select={select} />
        </>}
      </Stack>
    </form>}
  </Dialog>;
}

export function Manager({ model, view, close, edit, preview }: {
  model: TopologyModel;
  view: TopologyView;
  close: () => void;
  edit: (editor: Editor) => void;
  preview: Preview;
}) {
  const [tab, setTab] = useState<'nodes' | 'subs'>('nodes');
  const { busy, error } = model.snapshot();
  const { importable } = view;
  const sources = new Map(view.subscriptions.map(s => [s.id, s.name]));
  return <Dialog className="nt-dialog" scrimClassName="nt-overlay" title="节点与订阅" size="lg" dismiss="outside" onClose={close}>
    <Row justify="between" gap="2">
      <SegmentedControl value={tab} onChange={setTab} items={[
        { value: 'nodes', label: '节点 ' + view.nodes.length },
        { value: 'subs', label: '订阅 ' + view.subscriptions.length },
      ]} />
      <Button variant="primary" disabled={!!busy} onClick={() => edit({ op: tab === 'nodes' ? 'node.add' : 'subscription.add' })}>
        {tab === 'nodes' ? '添加节点' : '添加订阅'}
      </Button>
    </Row>
    {(importable.nodes > 0 || importable.subscriptions > 0) &&
      <Button className="nt-choice" disabled={!!busy} onClick={() => preview({ op: 'legacy.import' })}>
        <Icon name="download" />导入旧代理 · {importable.nodes} 个节点、{importable.subscriptions} 个订阅
      </Button>}
    {error && <div role="alert">{error}</div>}
    {tab === 'nodes' ?
      <Catalog key="nodes" items={view.nodes} hint="尚未添加节点" render={node => <Row gap="2">
        <div className="nt-detail">
          <strong><StatusDot tone={node.state === 'failed' ? 'danger' : node.state === 'ok' ? 'ok' : 'muted'} /> {node.name}</strong> · {nodeStatus(node)}
          <div className="nt-note">{[node.protocol, node.region, node.address,
            node.source === 'subscription' ? sources.get(node.subscriptionId!) ?? '订阅' : node.source === 'manual' ? '手动' : '导入'].filter(Boolean).join(' · ')}</div>
          {node.exit && <div className="nt-note">最近出口 · {exitText(node.exit)}</div>}
          {node.error && <div className="nt-error">{node.error}</div>}
        </div>
        <Button size="sm" disabled={!!busy || node.state === 'testing'} onClick={() => model.run({ nodeId: node.id })}>测试出口</Button>
        <IconButton aria-label={'改名 ' + node.name} disabled={!!busy} onClick={() => edit({ op: 'node.rename', node })}><Icon name="pencil" /></IconButton>
        <IconButton aria-label={'删除 ' + node.name} disabled={!!busy} onClick={() => edit({ op: 'node.remove', node })}><Icon name="trash" /></IconButton>
      </Row>} /> :
      <Catalog key="subs" items={view.subscriptions} hint="尚未添加订阅" render={sub => <Row gap="2">
        <div className="nt-detail">
          <strong>{sub.name}</strong> · {sub.nodeCount} 个节点
          <div className="nt-note">{[
            sub.usedBytes != null && '已用 ' + bytes(sub.usedBytes),
            sub.totalBytes != null && '共 ' + bytes(sub.totalBytes),
            sub.updatedAt && '更新于 ' + new Date(sub.updatedAt).toLocaleString(),
            sub.expiresAt && '到期 ' + new Date(sub.expiresAt).toLocaleDateString(),
          ].filter(Boolean).join(' · ')}</div>
          {sub.error && <div className="nt-error">{sub.error}</div>}
        </div>
        <Button size="sm" disabled={!!busy} onClick={() => preview({ op: 'subscription.refresh', id: sub.id })}>更新订阅</Button>
        <IconButton aria-label={'删除 ' + sub.name} disabled={!!busy} onClick={() => edit({ op: 'subscription.remove', subscription: sub })}><Icon name="trash" /></IconButton>
      </Row>} />}
  </Dialog>;
}
