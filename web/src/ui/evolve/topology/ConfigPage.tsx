import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DIRECT_NAMESPACE_ID, topologyMemberKey,
  type TopologyChange, type TopologyMemberInfo, type TopologyNamespace, type TopologyNode, type TopologySubscription, type TopologyView,
} from '@cosyee/shared';
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
  IconButton, MeterBar, StatusDot, type StatusDotTone,
} from '../../kit';
import { Icon } from '../../icons/Icon';
import { BrandIcon, type BrandKind } from '../../icons/BrandIcon';
import { ProtoIcon } from './art';
import { AddNodeBox, AddNodeDialog } from './AddNodeDialog';
import { Latency, NodeFlag, NodePicker } from './NodePicker';
import { formatBytes, nodeUsage, vmStateLabel, vmUnavailable, type EditorSpec } from './dialogs';
import { plainText } from './topology';
import './config-page.css';

const BRANDS: Record<string, BrandKind> = {
  claude: 'claude', codex: 'codex', pi: 'pi', agy: 'agy', codebuddy: 'codebuddy', dsh: 'dsh', kiro: 'kiro', 'kiro-cli': 'kiro',
};

function Mark({ info }: { info: TopologyMemberInfo }) {
  const brand = info.member.kind === 'account' ? BRANDS[info.icon ?? ''] ?? BRANDS[info.member.type] : undefined;
  return <span className="ntc-mark">{brand ? <BrandIcon kind={brand} size={18} /> : <Icon name="globe" size={18} />}</span>;
}

function ago(at?: number) {
  if (!at) return '';
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

export function vmStatus(view: TopologyView): { tone: StatusDotTone; text: string; busy: boolean } {
  const { vm } = view;
  const busy = vm.state === 'installing' || vm.state === 'starting';
  const pct = busy && vm.progress != null ? ` ${Math.round(Math.max(0, Math.min(1, vm.progress)) * 100)}%` : '';
  const tone = vm.state === 'running' ? 'ok' : vm.state === 'fault' ? 'danger' : busy || vm.needs === 'restart' ? 'warn' : 'muted';
  return { tone, busy, text: `虚拟机${vmStateLabel(vm)}${pct}` };
}

type RowState = { tone: StatusDotTone; text: string; sub?: string; busy?: boolean };

/** 一个分组和它的节点现在通不通 */
function lineOf(view: TopologyView, space: TopologyNamespace | undefined, node?: TopologyNode, used = true): RowState {
  if (!node && !used) return { tone: 'muted', text: '没有节点', sub: '选好节点才能联网' };
  if (!node) return { tone: 'danger', text: '没有节点', sub: '已断网，请重新选择' };
  if (view.vm.state !== 'running') return { tone: 'muted', text: '虚拟机未运行', sub: '启动后才能联网' };
  if (space?.state === 'applying') return { tone: 'warn', text: '正在切换', busy: true };
  if (space?.state === 'blocked' || space?.state === 'fault') {
    return { tone: 'danger', text: '已断网', sub: space.reason ? plainText(space.reason) : '节点连不上' };
  }
  const exit = space?.exit ?? node.exit;
  if (node.state === 'testing') return { tone: 'warn', text: '测速中', busy: true };
  if (node.state === 'failed') return { tone: 'danger', text: '节点不通', sub: node.error && plainText(node.error) };
  if (node.state === 'ok') return { tone: 'ok', text: '节点正常', sub: exit?.city ? `${exit.city}出口` : undefined };
  return { tone: 'muted', text: '节点未测速' };
}

/** 直连走这台电脑的网络；只能直连的账号在本机运行，与虚拟机无关 */
function directLine(view: TopologyView, info: TopologyMemberInfo): RowState {
  if (info.directOnly) return { tone: 'ok', text: '直连', sub: '在本机运行' };
  if (view.vm.state !== 'running') return { tone: 'muted', text: '虚拟机未运行', sub: '启动后才能联网' };
  const space = view.namespaces.find(n => n.id === DIRECT_NAMESPACE_ID);
  if (space?.state === 'applying') return { tone: 'warn', text: '正在切换', busy: true };
  if (space?.state === 'blocked' || space?.state === 'fault') {
    return { tone: 'danger', text: '已断网', sub: space.reason ? plainText(space.reason) : '本机网络不通' };
  }
  return { tone: space?.state === 'ok' ? 'ok' : 'muted', text: '直连', sub: '用这台电脑的网络' };
}

/** 账号当前的联网状态。只说节点本身的情况，不承诺账号可用。 */
function statusOf(view: TopologyView, info: TopologyMemberInfo, node?: TopologyNode): RowState {
  if (info.unsupported) return { tone: 'muted', text: '暂不支持', sub: plainText(info.unsupported) };
  if (info.missing) return { tone: 'danger', text: '账号已删除', sub: '可在“更多”里清除网络设置' };
  if (view.blocked) return { tone: 'danger', text: '不能联网', sub: '原因见上方' };
  if (view.readOnly) {
    return info.namespaceId === null ? { tone: 'muted', text: '走本机网络' }
      : { tone: 'warn', text: '网络设置未生效', sub: '可在“更多”里清除网络设置' };
  }
  if (info.locked) return { tone: 'muted', text: '不能更换', sub: plainText(info.locked) };
  if (info.namespaceId === null) return { tone: 'muted', text: '还没选网络', sub: info.directOnly ?? '选好才能联网' };
  if (info.namespaceId === DIRECT_NAMESPACE_ID) return directLine(view, info);
  return lineOf(view, view.namespaces.find(n => n.id === info.namespaceId), node);
}

export interface ConfigPageProps {
  linesOnly?: boolean;
  view?: TopologyView;
  /** 滚到这个账号并把焦点放进它的网络选择框 */
  focusMember?: string;
  busy?: string;
  /** 正在测速和排队的节点 */
  testing?: ReadonlySet<string>;
  error?: string;
  onSubmit: (changes: TopologyChange[], message: string) => void;
  onTest: (nodeIds: string[]) => void;
  onStopTest: () => void;
  onRename: (editor: EditorSpec) => void;
  onPick: (ns: TopologyNamespace) => void;
  onDeleteGroup: (ns: TopologyNamespace) => void;
  onDeleteNode: (node: TopologyNode) => void;
  onDeleteSub: (sub: TopologySubscription) => void;
  onOpenVm: (anchor: HTMLElement) => void;
  onReload: () => void;
}

export function ConfigPage(props: ConfigPageProps) {
  const { view, focusMember, busy, error, onSubmit, onRename, onPick, onDeleteGroup, onOpenVm, onReload } = props;
  // 记下打开时的数量，节点真的加进来才关窗；失败时内容还在，可以改了再试。
  const [adding, setAdding] = useState<number | null>(null);
  const total = view ? view.nodes.length + view.subscriptions.length : 0;
  useEffect(() => {
    if (adding !== null && total > adding) setAdding(null);
  }, [adding, total]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const located = useRef<string>();
  useEffect(() => {
    if (!view || !focusMember || located.current === focusMember) return;
    const rows = bodyRef.current?.querySelectorAll<HTMLElement>('[data-member]') ?? [];
    const row = [...rows].find(el => el.dataset.member === focusMember);
    if (!row) return;
    located.current = focusMember;
    row.scrollIntoView?.({ block: 'center' });
    row.querySelector<HTMLElement>('.ntc-select')?.focus({ preventScroll: true });
  }, [view, focusMember]);
  const nodeOf = useMemo(() => {
    const byId = new Map(view?.nodes.map(n => [n.id, n]));
    const bySpace = new Map(view?.namespaces.map(n => [n.id, n.nodeId ? byId.get(n.nodeId) : undefined]));
    return (info: TopologyMemberInfo) => (info.namespaceId ? bySpace.get(info.namespaceId) : undefined);
  }, [view]);
  const usage = useMemo(() => (view ? nodeUsage(view) : new Map<string, number>()), [view]);

  if (!view) {
    return error ? (
      <div className="ntc-body"><div className="ntc-note is-bad" role="alert"><p>{error}</p><Button onClick={onReload}>重试</Button></div></div>
    ) : (
      <div className="ntc-body" aria-busy="true" aria-label="正在加载">
        <section className="ntc-sec">
          <header className="ntc-sec__head"><h2>账号</h2></header>
          <div className="ntc-panel ntc-ghost">
            {[0, 1, 2, 3].map(i => (
              <div className="ntc-ghost__row" key={i}><span className="ui-skeleton ui-skeleton--circle" /><span className="ui-skeleton" /><span className="ui-skeleton" /></div>
            ))}
          </div>
        </section>
      </div>
    );
  }

  const names = new Map(view.members.map(m => [topologyMemberKey(m.member), m.label]));
  const pick = (info: TopologyMemberInfo, nodeId: string | null) => {
    const node = nodeId === null ? undefined : view.nodes.find(n => n.id === nodeId);
    if (nodeId === null ? info.namespaceId === null : nodeOf(info)?.id === nodeId) return;
    onSubmit([{ op: 'assign', member: info.member, nodeId }],
      node ? `${info.label}已换到${node.name}` : `已清除${info.label}的网络设置`);
  };
  const pickDirect = (info: TopologyMemberInfo) => {
    if (info.namespaceId !== DIRECT_NAMESPACE_ID) onSubmit([{ op: 'assign', member: info.member, direct: true }], `${info.label}已改为直连`);
  };
  // 直连是内置出口，不是可以改名、换节点的分组
  const groups = view.namespaces.filter(ns => ns.kind !== 'direct');
  const add = (changes: TopologyChange[]) => onSubmit(changes, '已添加');
  const accounts = view.members.filter(m => m.member.kind === 'account');
  // 能选节点的排前面，还不支持的放最后；同类保持服务端顺序。
  const sorted = [...accounts.filter(m => !m.unsupported), ...accounts.filter(m => m.unsupported)];
  const browsers = view.members.filter(m => m.member.kind === 'browser');
  const { nodes: oldNodes, subscriptions: oldSubs } = view.importable;
  const importRow = (oldNodes > 0 || oldSubs > 0) && (
    <div className="ntc-note">
      <p>旧的内置代理里有 {oldNodes} 个节点、{oldSubs} 个订阅，可以直接导入，原来的设置不变。</p>
      <Button disabled={!!busy} onClick={() => onSubmit([{ op: 'legacy.import' }], '已导入旧内置代理')}>导入</Button>
    </div>
  );
  const row = (info: TopologyMemberInfo) => {
    const node = nodeOf(info);
    const state = statusOf(view, info, node);
    const linked = (info.linked ?? []).map(m => names.get(topologyMemberKey(m))).filter(Boolean);
    const fixed = !!info.locked && !info.unbindOnly;
    const canClear = !view.blocked && info.namespaceId !== null && (!fixed || !!info.missing);
    const disabled = !!busy || !!view.readOnly || !!info.locked || !!info.missing;
    const count = info.active > 0 ? `${info.active} 个${info.member.kind === 'browser' ? '页签' : '会话'}` : '';
    const type = [info.member.kind === 'account' && info.groupLabel, count].filter(Boolean).join(' · ');
    return (
      <li key={topologyMemberKey(info.member)} className={`ntc-row${info.unsupported ? ' is-off' : ''}${topologyMemberKey(info.member) === focusMember && info.namespaceId === null ? ' is-target' : ''}`} data-member={topologyMemberKey(info.member)}>
        <Mark info={info} />
        <div className="ntc-row__who">
          <span className="ntc-row__name">{info.label}</span>
          {type && <span className="ntc-row__type">{type}</span>}
        </div>
        {!info.unsupported && (
          <div className="ntc-row__node">
            <NodePicker
              nodes={view.nodes} subscriptions={view.subscriptions} value={node?.id} usage={usage} label={`“${info.label}”的网络`}
              placeholder={info.directOnly ? '选择直连' : '选择节点或直连'} noneLabel="清除网络设置"
              direct={{ active: info.namespaceId === DIRECT_NAMESPACE_ID, only: info.directOnly, onPick: () => pickDirect(info) }}
              disabled={disabled} disabledReason={view.blocked ? '现在不能选网络' : view.readOnly ? '网络配置只读' : info.locked && plainText(info.locked)}
              allowNone={canClear} linkedHint={linked.length ? `与“${linked.join('”“')}”共用登录，会一起切换` : undefined}
              onPick={id => pick(info, id)} onAdd={() => setAdding(total)}
            />
          </div>
        )}
        <div className="ntc-row__state">
          <span className="ntc-row__st"><StatusDot tone={state.tone} className={state.busy ? 'is-busy' : ''} />{state.text}</span>
          {state.sub && <span className="ntc-row__sub">{state.sub}</span>}
        </div>
        <div className="ntc-row__more">
          {canClear && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><IconButton aria-label={`${info.label}的更多操作`}><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!!busy} onSelect={() => pick(info, null)}><Icon name="close" size={14} />清除网络设置</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </li>
    );
  };
  const groupRow = (ns: TopologyNamespace) => {
    const node = view.nodes.find(n => n.id === ns.nodeId);
    const inside = view.members.filter(m => m.namespaceId === ns.id).map(m => m.label);
    const state: RowState = view.blocked ? { tone: 'danger', text: '不能联网', sub: '原因见上方' } : view.readOnly ? { tone: 'muted', text: '不生效', sub: '网络配置只读' } : lineOf(view, ns, node, inside.length > 0);
    return (
      <li key={ns.id} className="ntc-row" data-group={ns.id}>
        <span className="ntc-mark"><ProtoIcon name="cube" /></span>
        <div className="ntc-row__who">
          <span className="ntc-row__name">{ns.name}</span>
          <span className="ntc-row__type ntc-row__inside" title={inside.join('、')}>{inside.length ? inside.join('、') : '还没有账号'}</span>
        </div>
        <div className="ntc-row__node">
          <NodePicker
            nodes={view.nodes} subscriptions={view.subscriptions} value={node?.id} usage={usage} label={`分组“${ns.name}”的节点`}
            disabled={!!busy || !!view.readOnly} disabledReason={view.blocked ? '现在不能选节点' : view.readOnly ? '网络配置只读' : undefined} allowNone={!!node}
            onPick={id => {
              if (id === ns.nodeId) return;
              const next = view.nodes.find(n => n.id === id);
              onSubmit([{ op: 'namespace.node', id: ns.id, nodeId: id }], next ? `${ns.name} 已换到 ${next.name}` : `${ns.name} 不再使用节点`);
            }}
            onAdd={() => setAdding(total)}
          />
        </div>
        <div className="ntc-row__state">
          <span className="ntc-row__st"><StatusDot tone={state.tone} className={state.busy ? 'is-busy' : ''} />{state.text}</span>
          {state.sub && <span className="ntc-row__sub">{state.sub}</span>}
        </div>
        <div className="ntc-row__more">
          <DropdownMenu>
            <DropdownMenuTrigger asChild><IconButton aria-label={`分组 ${ns.name} 的更多操作`}><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {!props.linesOnly && <DropdownMenuItem disabled={!!busy || !!view.readOnly} onSelect={() => onPick(ns)}><Icon name="check" size={14} />选择账号</DropdownMenuItem>}
              <DropdownMenuItem disabled={!!busy} onSelect={() => onRename({ kind: 'namespace.rename', ns })}><Icon name="pencil" size={14} />改名</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="ntc-danger" disabled={!!busy} onSelect={() => onDeleteGroup(ns)}><Icon name="trash" size={14} />删除分组</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </li>
    );
  };
  const needsVm = !vmUnavailable(view.vm) && view.vm.state === 'missing' && view.vm.needs !== 'restart';

  return (
    <div className="ntc-body" ref={bodyRef}>
      {error && <div className="ntc-note is-bad" role="alert"><p>{error}</p><Button onClick={onReload}>重试</Button></div>}
      {view.blocked && <div className="ntc-note is-bad" role="status"><p>网络配置只读：{plainText(view.blocked)}。处理后请重启 Cosyee，恢复虚拟机账号联网。</p></div>}
      {view.readOnly && !view.blocked && (
        <div className="ntc-note">
          <p>虚拟机执行环境不可用，网络配置只读。请检查虚拟机状态后重启 Cosyee。</p>
          {needsVm && !props.linesOnly && <Button onClick={e => onOpenVm(e.currentTarget)}>安装虚拟机</Button>}
        </div>
      )}
      {total === 0 && !view.blocked && (
        <section className="ntc-first">
          <h2>先添加一个节点</h2>
          <p>{props.linesOnly ? '添加节点后，在账号管理中选择出口。' : '有了节点，就能给每个账号单独选出口。不用节点的账号可以在下面选直连。'}</p>
          <AddNodeBox submitLabel="添加节点" busy={!!busy} onSubmit={add} />
        </section>
      )}
      {total === 0 && importRow}
      {!props.linesOnly && <section className="ntc-sec" aria-labelledby="ntc-accounts">
        <header className="ntc-sec__head"><h2 id="ntc-accounts">账号</h2><span className="ntc-sec__count">{accounts.length}</span></header>
        {accounts.length ? <ul className="ntc-panel ntc-list">{sorted.map(row)}</ul> : <div className="ntc-note"><p>还没有账号，请先添加账号。</p></div>}
      </section>}
      {!props.linesOnly && browsers.length > 0 && (
        <section className="ntc-sec" aria-labelledby="ntc-browser">
          <header className="ntc-sec__head"><h2 id="ntc-browser">AI 浏览器</h2></header>
          <ul className="ntc-panel ntc-list">{browsers.map(row)}</ul>
        </section>
      )}
      {(groups.length > 0 || (total > 0 && !view.readOnly)) && (
        <section className="ntc-sec" aria-labelledby="ntc-groups">
          <header className="ntc-sec__head">
            <h2 id="ntc-groups">分组</h2><span className="ntc-sec__count">{groups.length}</span>
            <span className="ntc-gap" />
            <Button disabled={!!busy} onClick={() => onRename({ kind: 'namespace.create' })}><Icon name="plus" size={14} />新建分组</Button>
          </header>
          {groups.length
            ? <ul className="ntc-panel ntc-list">{groups.map(groupRow)}</ul>
            : <div className="ntc-note"><p>还没有分组。放在同一个分组的账号共用一个节点，可以一起更换。</p></div>}
        </section>
      )}
      {total > 0 && <NodeSection {...props} view={view} usersOf={id => view.members.filter(m => nodeOf(m)?.id === id)} onAdd={() => setAdding(total)} />}
      {total > 0 && importRow}
      {adding !== null && <AddNodeDialog busy={!!busy} onSubmit={add} onClose={() => setAdding(null)} />}
    </div>
  );
}

function NodeSection({ view, busy, testing, usersOf, onAdd, onSubmit, onTest, onStopTest, onRename, onDeleteNode, onDeleteSub }: ConfigPageProps & {
  view: TopologyView; usersOf: (nodeId: string) => TopologyMemberInfo[]; onAdd: () => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const ready = !view.readOnly || (view.vm.state !== 'missing' && !(view.vm.state === 'stopped' && !view.vm.version));
  const why = ready ? undefined : '请先安装虚拟机';
  const known = new Set(view.subscriptions.map(s => s.id));
  const own = view.nodes.filter(n => !n.subscriptionId || !known.has(n.subscriptionId));

  const nodeRow = (node: TopologyNode, users: TopologyMemberInfo[]) => {
    const running = !!testing?.has(node.id);
    return (
      <li className="ntc-node" key={node.id} data-node-row={node.id}>
        <NodeFlag node={node} />
        <span className="ntc-node__name" title={node.name}>
          {node.name}
          {node.state === 'failed' && node.error && !running && <span className="ntc-node__why" title={node.error}>{plainText(node.error)}</span>}
        </span>
        <span className="ntc-node__users">
          {users.length > 0 && <>
            <span className="ntc-stack" aria-hidden="true">{users.slice(0, 3).map(u => <Mark key={topologyMemberKey(u.member)} info={u} />)}</span>
            <span>{users.length} 个在用</span>
          </>}
        </span>
        <Latency node={node} testing={running} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild><IconButton aria-label={`${node.name}的更多操作`}><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!ready || running} onSelect={() => onTest([node.id])}><Icon name="pulse" size={14} />{why ?? '测速'}</DropdownMenuItem>
            <DropdownMenuItem disabled={!!busy} onSelect={() => onRename({ kind: 'node.rename', node })}><Icon name="pencil" size={14} />改名</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="ntc-danger" disabled={!!busy} onSelect={() => onDeleteNode(node)}><Icon name="trash" size={14} />删除节点</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
    );
  };

  return (
    <section className="ntc-sec" aria-labelledby="ntc-nodes">
      <header className="ntc-sec__head">
        <h2 id="ntc-nodes">节点</h2><span className="ntc-sec__count">{view.nodes.length}</span>
        <span className="ntc-gap" />
        {testing?.size
          ? <Button variant="ghost" onClick={onStopTest}><Icon name="stop" size={14} />停止，还剩 {testing.size} 个</Button>
          : <Button variant="ghost" disabled={!ready || !view.nodes.length} title={why} onClick={() => onTest(view.nodes.map(n => n.id))}><Icon name="pulse" size={14} />全部测速</Button>}
        <Button disabled={!!busy} onClick={onAdd}><Icon name="plus" size={14} />添加节点</Button>
      </header>
      <div className="ntc-panel">
        {view.subscriptions.map(sub => {
          const items = view.nodes.filter(n => n.subscriptionId === sub.id).map(node => ({ node, users: usersOf(node.id) }));
          const used = items.filter(item => item.users.length);
          const all = open.has(sub.id) || items.length <= 5;
          const rest = items.length - used.length;
          const pct = sub.totalBytes ? Math.min(100, (sub.usedBytes ?? 0) / sub.totalBytes * 100) : 0;
          return (
            <div className="ntc-sub" key={sub.id}>
              <header className="ntc-sub__head">
                <span className="ntc-sub__name">{sub.name}</span>
                <span className="ntc-sub__meta">{sub.updatedAt ? `更新于 ${ago(sub.updatedAt)}` : `${items.length} 个节点`}</span>
                <span className="ntc-gap" />
                {!!sub.totalBytes && (
                  <span className="ntc-sub__quota">
                    <MeterBar className="ntc-sub__bar" ariaLabel={`已用 ${formatBytes(sub.usedBytes ?? 0)}，共 ${formatBytes(sub.totalBytes)}`} segments={[{ key: 'used', pct, color: 'var(--text-3)' }]} />
                    {formatBytes(sub.usedBytes ?? 0)} / {formatBytes(sub.totalBytes)}
                  </span>
                )}
                <IconButton aria-label={`更新${sub.name}`} title="更新订阅" disabled={!!busy} onClick={() => onSubmit([{ op: 'subscription.refresh', id: sub.id }], `已更新订阅 ${sub.name}`)}><Icon name="refresh" size={14} /></IconButton>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><IconButton aria-label={`${sub.name}的更多操作`}><Icon name="more" size={16} /></IconButton></DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem disabled={!ready || !items.length} onSelect={() => onTest(items.map(item => item.node.id))}><Icon name="pulse" size={14} />{why ?? '测速这个订阅'}</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className="ntc-danger" disabled={!!busy} onSelect={() => onDeleteSub(sub)}><Icon name="trash" size={14} />删除订阅</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </header>
              {sub.error && <p className="ntc-sub__error" role="alert">{plainText(sub.error)}</p>}
              <ul className="ntc-list ntc-list--nodes">{(all ? items : used).map(item => nodeRow(item.node, item.users))}</ul>
              {items.length > 5 && rest > 0 && (
                <button type="button" className="ntc-fold" aria-expanded={all} onClick={() => setOpen(before => {
                  const next = new Set(before);
                  if (!next.delete(sub.id)) next.add(sub.id);
                  return next;
                })}>
                  <Icon name={all ? 'chevron-up' : 'chevron-down'} size={14} />{all ? '只看在用的' : used.length ? `显示其余 ${rest} 个` : `显示 ${rest} 个节点`}
                </button>
              )}
            </div>
          );
        })}
        {own.length > 0 && (
          <div className="ntc-sub">
            <header className="ntc-sub__head"><span className="ntc-sub__name">手动添加</span></header>
            <ul className="ntc-list ntc-list--nodes">{own.map(node => nodeRow(node, usersOf(node.id)))}</ul>
          </div>
        )}
      </div>
    </section>
  );
}
