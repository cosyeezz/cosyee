import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { topologyMemberKey, type TopologyMemberInfo } from '@cosyee/shared';
import { Button, Switch } from '../../kit';
import { TopologyModel, isDirect, plainText } from './topology';
import { AppLogo, CityArt, Computer, Flag, ProtoIcon } from './art';
import { buildLayout, groupLabelOf, isBrowser, type LayoutGroup, type LayoutMember, type LayoutNode } from './layout';
import { NetworkReview } from '../../manage/NetworkReview';
import { BrowserRoute } from './ConfigPage';
import './network-topology.css';

function safeId(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function memberProps(info: TopologyMemberInfo) {
  return {
    icon: info.icon,
    type: info.member.kind === 'account' ? info.member.type : undefined,
    groupLabel: info.groupLabel,
    title: info.label,
  };
}

function boxStyle(x: number, y: number, w?: number, h?: number): CSSProperties {
  return { left: x, top: y, width: w, height: h };
}

export function NetworkTopology({ active, focusMember, vmId }: { active: boolean; focusMember?: string; vmId?: string }) {
  const model = useMemo(() => new TopologyModel(vmId), [vmId]);
  const { view, error, busy, review } = useSyncExternalStore(model.subscribe, model.snapshot);
  const [picker, pick] = useState<{ key: string; anchor: HTMLElement }>();
  const browser = picker && view?.members.find(info => topologyMemberKey(info.member) === picker.key);
  const [activated, setActivated] = useState(active);
  useEffect(() => {
    if (active && !activated) setActivated(true);
  }, [active, activated]);
  useEffect(() => activated ? model.connect() : undefined, [activated, model]);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, upright: false });
  const [hoveredNode, setHoveredNode] = useState<string>();
  const measure = useCallback(() => {
    const canvas = canvasRef.current;
    const width = graphRef.current?.clientWidth;
    if (!canvas || !width) return;
    const height = vmId ? graphRef.current!.clientHeight : canvas.clientHeight;
    const upright = window.innerHeight > window.innerWidth;
    setSize(prev => (prev.width === width && prev.height === height && prev.upright === upright ? prev : { width, height, upright }));
  }, [vmId]);
  useLayoutEffect(() => {
    if (activated && active) measure();
  }, [activated, active, measure]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!activated || !canvas || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    if (vmId) window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [activated, measure, vmId]);
  const [motion, setMotion] = useState(() => !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches));
  const layout = useMemo(() => view && buildLayout(view, size.width || 1100, size.height || 700, {}, !!vmId, size.upright), [view, size, vmId]);
  const previewNode = vmId && hoveredNode ? layout?.nodes.find(item => item.uid === hoveredNode) : undefined;
  const fit = vmId && layout && size.width && size.height ? Math.min(1, size.width / layout.W, size.height / layout.full) : 1;
  const trailId = 'trail' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const small = !!layout?.small;

  const animated = useRef(new WeakMap<SVGPathElement, string>());
  useEffect(() => {
    const root = stageRef.current?.querySelector<SVGSVGElement>('.lineboard');
    if (!root) return;
    if (!motion) {
      root.querySelectorAll('.flow').forEach(el => el.remove());
      animated.current = new WeakMap();
      return;
    }
    root.querySelectorAll('g.inactive .flow').forEach(el => el.remove());
    const now = root.getCurrentTime?.() ?? 0;
    root.querySelectorAll<SVGPathElement>('g.active > .track').forEach((path, index) => {
      const d = path.getAttribute('d') ?? '';
      const edge = path.parentElement!;
      if (animated.current.get(path) === small + d && edge.querySelector('.flow')) return;
      edge.querySelectorAll('.flow').forEach(el => el.remove());
      const len = path.getTotalLength?.() ?? 0;
      if (!len) return;
      const seconds = Math.max(.62, len / (small ? 69 : 121));
      const count = Math.max(1, Math.round(len / (small ? 102 : 173)));
      for (let i = 0; i < count; i++) {
        const start = now - ((.21 + index * .371 + i / count) % 1) * seconds;
        const time = `begin="${start.toFixed(3)}s" dur="${seconds.toFixed(3)}s" repeatCount="indefinite"`;
        edge.insertAdjacentHTML('beforeend', `<g class="flow" opacity="0"><animateMotion rotate="auto" path="${d}" ${time}/><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.88;1" ${time}/><g transform="scale(${small ? .7 : 1})"><circle class="halo" r="7.5"/><circle class="spark" r="4.1"/><rect x="-15" y="-.9" width="14" height="1.8" rx=".9" fill="url(#${trailId})"/><circle class="core" r="2.55"/></g></g>`);
      }
      animated.current.set(path, small + d);
    });
  });

  const renderAccount = (member: LayoutMember) => {
    const { info } = member;
    const { label } = info;
    const locked = info.member.kind !== 'browser' || info.locked || view?.blocked || view?.readOnly;
    const key = topologyMemberKey(info.member);
    const direct = member.variant === 'direct';
    const unit = isBrowser(info) ? '页签' : '会话';
    const status = info.active > 0 ? '运行中' : '空闲';
    const sub = info.missing && info.locked ? plainText(info.locked) : !direct ? '' : !isDirect(info) ? '未选择出口' : groupLabelOf(info);
    const content = (
      <>
        {direct ? <AppLogo {...memberProps(info)} /> : <i className="led" />}
        <span className="who">
          <span className="mline"><span className="mname">{label}</span>{!locked && <ProtoIcon name="down" className="down" />}</span>
          {sub && <span className="sub">{sub}</span>}
        </span>
      </>
    );
    const shared = { 'data-member-key': key, title: sub ? `${label} · ${sub}` : label };
    return (
      <div
        key={key} data-account={key} style={boxStyle(member.x, member.y, member.w, member.h)}
        className={`account${direct ? '' : ' member'}${vmId && !direct && member.x !== layout?.ax ? ' inline-member' : ''}${info.active > 0 ? ' lit' : ''}${focusMember === key ? ' is-focused' : ''}`}
      >
        {locked ? <div className="identity" {...shared}>{content}</div> : (
          <button
            type="button" id={`move-${member.index}`} {...shared} aria-haspopup="dialog"
            className="identity" disabled={!!busy}
            aria-label={`${label}，选择线路`}
            onClick={e => pick({ key, anchor: e.currentTarget })}
          >{content}</button>
        )}
        <span className="status"><i className="led" />{status}</span>
        <span className="sessions" title={`${status}，${info.active} 个${unit}`}><b>{info.active}</b> {unit}</span>
      </div>
    );
  };

  const renderFrame = (native: boolean) => {
    if (!layout || !view) return null;
    const side = native ? 'native' : 'proxy';
    return (
      <section
        key={side} aria-label={native ? (vmId ? '虚拟机直连' : '本机') : '代理'}
        className={`frame ${side}`}
        style={boxStyle(0, native ? 0 : layout.proxyY, layout.fw, native ? layout.nativeH : layout.proxyH)}
      >
        <div className="heading">
          <ProtoIcon name={native ? 'terminal' : 'cube'} />
          <h2>{native ? (vmId ? '虚拟机直连' : '本机') : '代理'}</h2>
          <span className="stats">
            <ProtoIcon name="pulse" /><strong>{native ? layout.nativeActive : layout.proxyActive}</strong> / {native ? layout.nativeTotal : layout.proxyTotal} 运行中
          </span>
        </div>
      </section>
    );
  };

  const renderNode = (item: LayoutNode) => {
    const { node } = item;
    const owners = item.owners.map(n => view!.namespaces[n]);
    return (
      <Fragment key={`node:${item.uid}`}>
      {!layout!.small && <span className="eyebrow" style={boxStyle(item.x + item.w / 2, item.y - 9)}><ProtoIcon name="globe" />代理节点</span>}
      <div
        id={'node-' + safeId(item.uid)} data-node={node.id} className="node"
        onPointerEnter={vmId ? () => setHoveredNode(item.uid) : undefined}
        onPointerLeave={vmId ? () => setHoveredNode(undefined) : undefined}
        title={vmId ? undefined : `${node.name} · ${item.location} · ${node.protocol}`} aria-label={`${owners.map(ns => ns.name).join('、')}的节点 ${node.name}`}
        style={boxStyle(item.x, item.y, item.w, item.h)}
      >
        {item.place && <CityArt place={item.place} />}
        <span className="place">
          {item.place ? <Flag place={item.place} /> : <ProtoIcon name="globe" />}
          <span className="country">{item.location}</span>
        </span>
        <span className="subline">{node.name} · {node.protocol}</span>
      </div>
      </Fragment>
    );
  };

  const renderGroup = (z: LayoutGroup) => {
    if (!layout || !view) return null;
    const { ns } = z;
    return [
      <section
        key={`group:${ns.id}`} aria-label={`分组 ${ns.name}`} data-ns-id={ns.id}
        className="group"
        style={boxStyle(layout.pad, z.y, layout.nsEnd - layout.pad, z.h)}
      >
        <div className="ns-title">
          <ProtoIcon name="ns" />
          <span className="ns-label">
            <span className="ns-name" title={ns.name}>{ns.name}</span>
          </span>
        </div>
      </section>,
      ...z.types.map(type => (
        <div className={type.cap ? 'typebox' : 'typebox inline-type'} key={`type:${ns.id}:${type.key}`} style={boxStyle(type.x, type.y, type.w, type.height)}>
          <div className="typehead">
            <AppLogo {...memberProps(type.sample)} />
            <span className="tname">{type.label}</span>
          </div>
          {!type.members.length && <div className="blank" style={{ height: type.height - type.cap }}>还没选账号</div>}
        </div>
      )),
      ...z.rows.map(renderAccount),
      !z.types.length && <div key={`none:${ns.id}`} className="blank nt-slot is-text" style={boxStyle(layout.ax, z.top, layout.aw, z.len)}>还没有账号</div>,
      !z.place && <div key={ns.id + ':empty'} className="blank nt-slot is-text" style={boxStyle(layout.nodeX, z.cy - 24, layout.nodeW, 48)}>没有节点</div>,
    ];
  };
  if (!activated) return null;
  const root = 'nt-root nt-view' + (layout?.small ? ' is-small' : layout?.mid ? ' is-mid' : '');
  return <div className="ntc" data-vm-fit={vmId} hidden={!active}>
      <div className={root}>
        <div className="nt-canvas" ref={canvasRef}>
          <section
            id="graph" ref={graphRef} aria-label="账号从哪个节点联网"
          >
            {!view ? (
              error ? (
                <div className="graph-state" role="alert"><span>{error}</span><Button onClick={() => { void model.reload(); }}>重试</Button></div>
              ) : <div className="graph-state" role="status">正在加载…</div>
            ) : layout && (
              <div className="nt-stage" ref={stageRef} style={vmId ? { height: layout.full, width: layout.W, transform: `translate(-50%, -50%) scale(${fit})` } : { height: layout.full }}>
                {renderFrame(true)}
                {layout.direct.map(renderAccount)}
                {layout.directText && !layout.small && (
                  <span className={`label${layout.nativeOn ? '' : ' idle'}`} style={boxStyle((layout.ar + layout.fw) / 2, layout.directCy - 10)}>直接连接</span>
                )}
                {!layout.direct.length && <div className="blank nt-slot is-text" style={boxStyle(layout.ax, layout.head, layout.aw, layout.nativeH - layout.head - (layout.small ? layout.pad : 23))}>没有账号</div>}
                {renderFrame(false)}
                {layout.groups.map(renderGroup)}
                {!layout.groups.length && (
                  <div className="blank nt-slot is-text nt-first" style={boxStyle(layout.ax, layout.proxyY + layout.head, layout.fw - 2 * layout.ax, 96)}>
                    <span>{view.blocked ? plainText(view.blocked) : '还没有代理分组'}</span>
                  </div>
                )}
                {layout.nodes.map(renderNode)}
                <section className={vmId && layout.hy >= layout.proxyY + layout.proxyH ? 'host below' : 'host'} style={boxStyle(layout.hx, layout.hy, layout.hw)} aria-label="本地宿主机" title={view.hostName}>
                  <Computer active={layout.live} />
                  <div><h2>本地宿主机</h2><p><ProtoIcon name="globe" />共用出口</p></div>
                </section>
                <svg aria-hidden="true" className="lineboard" viewBox={`0 0 ${layout.W} ${layout.full}`}>
                  <defs><linearGradient id={trailId}><stop className="trail" stopOpacity="0" /><stop className="trail" offset="1" /></linearGradient></defs>
                  {layout.paths.map(path => (
                    <g key={path.id} data-edge={path.id} className={`${path.active ? 'active' : 'inactive'} is-${path.color}`}><path className="track" d={path.d} /></g>
                  ))}
                  {layout.pins.map((pin, index) => (
                    <g key={`pin:${index}`} className={`is-${pin.color}`} transform={`translate(${pin.x} ${pin.y})`}>
                      <circle className={`pin${pin.on ? ' on' : ''}`} r={pin.r} />
                      {pin.on && <circle className="pin-core" r={pin.r * .46} />}
                    </g>
                  ))}
                </svg>
              </div>
            )}
            {previewNode && layout && <span role="tooltip" className={`nt-node-preview${previewNode.cy < layout.full / 2 ? ' is-bottom' : ''}`}>
              {previewNode.node.name} · {previewNode.node.protocol}
            </span>}
          </section>
        </div>
        {view && error && !review && (
          <div className="graph-error" role="alert"><span>{error}</span><Button onClick={() => { void model.reload(); }}>重试</Button></div>
        )}
        {view && <footer className="foot">
          <span className="legend is-native"><i />直连</span>
          <span className="legend is-proxy"><i />代理</span>
          <span className="legend"><i />空闲</span>
          <label className="motion">电流动效<Switch size="sm" id="motion" aria-label="电流动效" checked={motion} onCheckedChange={setMotion} /></label>
        </footer>}
      </div>
      {picker && browser && view && <BrowserRoute view={view} model={model} info={browser} anchor={picker.anchor} close={() => pick(undefined)} />}
      {!picker && review && <NetworkReview model={model} />}
    </div>;
}
