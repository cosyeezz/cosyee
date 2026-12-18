import { useEffect, useRef, useState, type DragEvent, type RefObject } from 'react';
import {
  topologyMemberKey, type TopologyChange, type TopologyMemberInfo, type TopologyNamespace,
  type TopologyNode, type TopologyView,
} from '@cosyee/shared';
import { BrandIcon, type BrandKind } from '../../icons/BrandIcon';
import { Icon } from '../../icons/Icon';
import { Button, Card, Dialog, IconButton, Row, Stack, StatusDot } from '../../kit';
import { exitText, nodeStatus, type Editor } from './Editors';
import host from './host.svg';

type Edit = (editor: Editor) => void;
type Preview = (change: TopologyChange) => void;
type Drag = { version: number } & ({ key: string } | { ns: string });
const brands = new Set<string>(['claude', 'api', 'kiro', 'agy', 'codex', 'codebuddy', 'dsh', 'pi'] satisfies BrandKind[]);
const states = { idle: '待启动', applying: '核验中', ok: '已连接', blocked: '已阻断', fault: '故障 · 已阻断' };

function memberGroups(view: TopologyView) {
  const groups = new Map<string | null, TopologyMemberInfo[]>();
  for (const info of view.members) {
    if (!groups.has(info.namespaceId)) groups.set(info.namespaceId, []);
    groups.get(info.namespaceId)!.push(info);
  }
  return groups;
}

function lanes(view: TopologyView) {
  const nodes = new Map(view.nodes.map(n => [n.id, n]));
  const groups = new Map<TopologyNode | TopologyNamespace, TopologyNamespace[]>();
  for (const ns of view.namespaces) {
    // 共用同一节点的 Namespace 并排汇入一个出口，未接线的单独保留端口。
    const key = (ns.nodeId && nodes.get(ns.nodeId)) || ns;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(ns);
  }
  return Array.from(groups, ([key, spaces]) => ({ node: 'protocol' in key ? key : undefined, spaces }));
}

interface Track { path: string; mode: 'proxy' | 'direct' | 'idle' | 'blocked' }

// 从排版后的端口取坐标，不在推送或动画帧中反复测量布局。
function trace(root: HTMLElement) {
  const bounds = root.getBoundingClientRect();
  const tracks: Track[] = [];
  const host = root.querySelector<HTMLElement>('.nt-host')!;
  const desktop = !!host.offsetWidth;
  function point(el: HTMLElement, side: 'right' | 'left' | 'top' | 'bottom') {
    const rect = el.getBoundingClientRect();
    const x = side === 'left' || side === 'right' ? rect[side] : rect.left + rect.width / 2;
    const y = side === 'top' || side === 'bottom' ? rect[side] : rect.top + rect.height / 2;
    return { x: x - bounds.left, y: y - bounds.top };
  }
  const end = point(host, 'left');
  const directRight = root.querySelector('.nt-direct')!.getBoundingClientRect().right - bounds.left;
  const bus = end.x - (end.x - directRight) / 2;
  const outputs: { x: number; y: number; mode: Track['mode'] }[] = [];
  for (const lane of root.querySelectorAll<HTMLElement>('.nt-lane')) {
    const node = lane.querySelector<HTMLElement>('.nt-node')!;
    const target = point(node, desktop ? 'left' : 'top');
    for (const gate of lane.querySelectorAll<HTMLElement>('.nt-space')) {
      const { x, y } = point(gate, desktop ? 'right' : 'bottom');
      const mid = (x + target.x) / 2;
      const path = desktop ? `M${x} ${y} C${mid} ${y} ${mid} ${target.y} ${target.x} ${target.y}`
        : `M${x} ${y} V${target.y}`;
      if (desktop || gate === node.previousElementSibling?.lastElementChild) {
        tracks.push({ path, mode: gate.dataset.mode as Track['mode'] });
      }
    }
    if (desktop && lane.dataset.mode !== 'blocked') {
      outputs.push({ ...point(node, 'right'), mode: lane.dataset.mode as Track['mode'] });
    }
  }
  if (desktop) {
    const direct = root.querySelector<HTMLElement>('.nt-members')!;
    outputs.unshift({ ...point(direct, 'right'), mode: direct.dataset.mode as Track['mode'] });
    for (const { x, y, mode } of outputs) {
      const r = Math.min(24, Math.abs(end.y - y), Math.max(0, bus - x));
      const turn = y + Math.sign(end.y - y) * r;
      tracks.push({ path: `M${x} ${y} H${bus - r} Q${bus} ${y} ${bus} ${turn} V${end.y}`, mode });
    }
    tracks.push({ path: `M${bus} ${end.y} H${end.x}`, mode: outputs.find(o => o.mode !== 'idle')?.mode ?? 'idle' });
  }
  return tracks;
}

function Wiring({ graph, motion, layout }: { graph: RefObject<HTMLDivElement>; motion: boolean; layout: string }) {
  const [tracks, setTracks] = useState<Track[]>([]);
  useEffect(() => {
    const root = graph.current;
    if (!root) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (graph.current === root) setTracks(trace(root));
      });
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(root);
    for (const el of root.querySelectorAll('.nt-space, .nt-node, .nt-host, .nt-direct, .nt-members, .nt-proxy')) observer?.observe(el);
    measure();
    return () => { observer?.disconnect(); cancelAnimationFrame(frame); };
  }, [graph, layout]);
  return <svg className="nt-lines" aria-hidden="true">
    {tracks.map(({ path, mode }, i) =>
      <g key={i} data-mode={mode}>
        <path d={path} />
        {motion && (mode === 'proxy' || mode === 'direct') &&
          <g className="nt-spark">
            <circle r="6" opacity=".28" /><circle r="3" />
            <animateMotion path={path} dur="2.4s" begin={(-i * .37) + 's'} repeatCount="indefinite" />
          </g>}
      </g>)}
  </svg>;
}

export function Routes({ view, edit, preview, motion }: {
  view: TopologyView;
  edit: Edit;
  preview: Preview;
  motion: boolean;
}) {
  const graph = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag>();
  const [over, setOver] = useState<string>();
  const [shared, setShared] = useState<string>();
  const groups = memberGroups(view);
  const paths = lanes(view);
  const direct = groups.get(null) ?? [];
  const live = (members: TopologyMemberInfo[]) => members.some(m => m.active > 0);
  const sharedNode = paths.find(p => p.node && p.node.id === shared);
  const mode = (ns: TopologyNamespace, node?: TopologyNode) => {
    if (!node || node.state === 'failed' || ns.state === 'fault' || ns.state === 'blocked' || view.vm.state === 'fault') return 'blocked';
    if (ns.state !== 'ok' || view.vm.state !== 'running') return 'idle';
    return live(groups.get(ns.id) ?? []) ? 'proxy' : 'idle';
  };

  function start(e: DragEvent, source: Drag) {
    drag.current = source;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-topology', 'move');
  }
  function reset() {
    drag.current = undefined;
    setOver(undefined);
  }
  function dropChange(target: 'node' | 'space', id: string | null): TopologyChange | undefined {
    const source = drag.current;
    if (!source || source.version !== view.version) return;
    if (target === 'space' && 'key' in source) {
      const info = view.members.find(m => topologyMemberKey(m.member) === source.key);
      if (info && !info.locked && info.namespaceId !== id) return { op: 'bind', member: info.member, namespaceId: id };
    }
    if (target === 'node' && 'ns' in source) {
      const ns = view.namespaces.find(n => n.id === source.ns);
      if (ns && ns.nodeId !== id) return { op: 'namespace.node', id: ns.id, nodeId: id };
    }
  }
  function destination(target: 'node' | 'space', id: string | null) {
    const key = target + ':' + (id ?? '');
    return {
      'data-over': over === key || undefined,
      onDragOver(e: DragEvent) {
        if (!dropChange(target, id)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (over !== key) setOver(key);
      },
      onDragLeave(e: DragEvent) {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setOver(undefined);
      },
      onDrop(e: DragEvent) {
        const change = dropChange(target, id);
        reset();
        if (!change) return;
        e.preventDefault();
        preview(change);
      },
    };
  }

  function members(list: TopologyMemberInfo[]) {
    return <div className="nt-members" data-mode={live(list) ? 'direct' : 'idle'}>
      {!list.length && <span className="nt-empty">拖入账号或浏览器身份</span>}
      {list.map(info => {
        const key = topologyMemberKey(info.member);
        const browser = info.member.kind === 'browser';
        return <Button key={key} className="nt-member" draggable={!info.locked} disabled={!!info.locked}
          aria-label={info.groupLabel + ' ' + info.label + (info.locked ? ' · ' + info.locked : '，切换 Namespace')}
          onDragStart={e => info.locked ? e.preventDefault() : start(e, { key, version: view.version })}
          onClick={() => edit({ op: 'bind', info })}>
          <span className="nt-mark">
            {info.icon && brands.has(info.icon) ? <BrandIcon kind={info.icon as BrandKind} size={20} /> :
              <Icon name={browser ? 'globe' : 'terminal'} size={20} />}
          </span>
          <span className="nt-identity">
            <strong>{info.label}</strong>
            <span>{info.groupLabel}{!!info.linked?.length && ' · 共用登录态'}</span>
            {info.locked && <span className="nt-error">{info.locked}</span>}
          </span>
          <span className="nt-activity"><StatusDot tone={info.active ? 'ok' : 'muted'} />
            {info.active ? info.active + (browser ? ' 页签' : ' 会话') : '空闲'}</span>
          <Icon name={info.locked ? 'lock' : 'chevron-down'} size={14} />
        </Button>;
      })}
    </div>;
  }

  const layout = JSON.stringify([view.version, live(direct), paths.map(p => p.spaces.map(n => [n.id, mode(n, p.node)]))]);
  return <div className="nt-graph" ref={graph} onDragEnd={reset}>
    <Stack gap="4">
      <Card className="nt-direct" {...destination('space', null)}>
        <Row className="nt-heading" gap="2">
          <Icon name="terminal" size={20} /><strong>原生直连</strong>
          <span className="nt-note">{direct.length} 个成员</span>
        </Row>
        {members(direct)}
      </Card>
      <Card className="nt-proxy">
        <Row className="nt-heading" gap="2">
          <Icon name="workflow" size={20} /><strong>代理模式</strong>
          <Button className="nt-push" variant="primary" onClick={() => edit({ op: 'namespace.create' })}>
            <Icon name="plus" />新增 Namespace
          </Button>
        </Row>
        {!paths.length && <div className="nt-empty">新增 Namespace 后，将成员拖入并选择出口节点。未接线时网络会阻断。</div>}
        <Stack>
          {paths.map(({ node, spaces }) => {
            const modes = spaces.map(ns => mode(ns, node));
            const output = modes.includes('proxy') ? 'proxy' : modes.includes('idle') ? 'idle' : 'blocked';
            const choose = () => spaces.length === 1 ? edit({ op: 'namespace.node', ns: spaces[0] }) : setShared(node!.id);
            return <div key={node ? 'node:' + node.id : 'free:' + spaces[0].id} className="nt-lane" data-mode={output}>
              <Stack gap="2">
                {spaces.map((ns, i) =>
                  <div className="nt-space" key={ns.id} data-mode={modes[i]} {...destination('space', ns.id)}>
                    <Row gap="1" className="nt-name">
                      <Icon name="branch" /><strong>{ns.name}</strong>
                      <IconButton aria-label={'改名 ' + ns.name} onClick={() => edit({ op: 'namespace.rename', ns })}><Icon name="pencil" /></IconButton>
                      <IconButton aria-label={'删除 ' + ns.name} onClick={() => preview({ op: 'namespace.remove', id: ns.id })}><Icon name="trash" /></IconButton>
                    </Row>
                    {members(groups.get(ns.id) ?? [])}
                    <Row gap="1" className="nt-note">
                      <StatusDot tone={modes[i] === 'blocked' ? 'danger' : ns.state === 'ok' ? 'ok' : 'muted'} />
                      <span>{modes[i] === 'blocked' && ns.state !== 'fault' ? '已阻断' : states[ns.state]}</span>
                      {ns.exit && <span>最近出口 · {exitText(ns.exit)}</span>}
                    </Row>
                    {ns.reason && <div className="nt-error">{ns.reason}</div>}
                    <IconButton className="nt-port" draggable aria-label={ns.name + ' 接线'} title="拖到其他节点或点击选择出口"
                      onDragStart={e => start(e, { ns: ns.id, version: view.version })}
                      onClick={() => edit({ op: 'namespace.node', ns })}><Icon name="plug" /></IconButton>
                  </div>)}
              </Stack>
              <Button className="nt-node" onClick={choose} {...destination('node', node?.id ?? null)}>
                <span className="nt-note"><Icon name="globe" />{node?.region || '代理节点'}</span>
                <strong>{node?.name ?? (spaces[0].nodeId ? '节点缺失' : '未接线')}</strong>
                {node && <span>{node.protocol} · {nodeStatus(node)}</span>}
                {node?.error && <span className="nt-error">{node.error}</span>}
                {node?.exit && <span>{node.exit.ip}</span>}
                <span className="nt-change">{node ? '更换节点' : '选择节点'} <Icon name="chevron-down" size={12} /></span>
              </Button>
            </div>;
          })}
        </Stack>
      </Card>
    </Stack>
    <div className="nt-host">
      <img src={host} alt="" draggable={false} />
      <strong>宿主机</strong>
      <span className="nt-note">{view.machine}</span>
    </div>
    <Wiring graph={graph} motion={motion} layout={layout} />
    {sharedNode && <Dialog className="nt-dialog" scrimClassName="nt-overlay" title="选择要改线的 Namespace" dismiss="outside" onClose={() => setShared(undefined)}>
      {sharedNode.spaces.map(ns => <Button key={ns.id} onClick={() => {
        setShared(undefined);
        edit({ op: 'namespace.node', ns });
      }}>{ns.name}</Button>)}
    </Dialog>}
  </div>;
}
