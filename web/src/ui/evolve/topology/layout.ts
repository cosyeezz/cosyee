import { DIRECT_NAMESPACE_ID, type TopologyMemberInfo, type TopologyNamespace, type TopologyNode, type TopologyView } from '@cosyee/shared';
import { placeKey, PLACES, type PlaceKey } from './art';

export interface LayoutMember {
  info: TopologyMemberInfo;
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
  variant: 'direct' | 'member';
}

export interface TypeGroup {
  key: string;
  label: string;
  sample: TopologyMemberInfo;
  members: TopologyMemberInfo[];
}

export interface LayoutType extends TypeGroup {
  x: number;
  y: number;
  w: number;
  height: number;
  cap: number;
  rows: LayoutMember[];
}

export interface LayoutGroup {
  ns: TopologyNamespace;
  n: number;
  ids: TopologyMemberInfo[];
  place: string;
  on: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  top: number;
  cy: number;
  merge: number;
  len: number;
  types: LayoutType[];
  rows: LayoutMember[];
}

export interface LayoutNode {
  /** 窄容器里同一节点会在每个分组各出现一次，用它区分 */
  uid: string;
  node: TopologyNode;
  x: number;
  y: number;
  w: number;
  h: number;
  cy: number;
  owners: number[];
  through: boolean;
  place?: PlaceKey;
  country: string;
  city: string;
  location: string;
}

export interface LayoutPath {
  id: string;
  d: string;
  active: boolean;
  color: LineColor;
}

export type LineColor = 'native' | 'proxy' | 'common';

export interface LayoutPin {
  x: number;
  y: number;
  r: number;
  on: boolean;
  color: LineColor;
}

export interface Layout {
  W: number;
  full: number;
  /** 窄容器：单列竖排，节点放进各自的分组 */
  small: boolean;
  mid: boolean;
  fw: number;
  /** 宿主机插图的位置和宽度 */
  hx: number;
  hy: number;
  hw: number;
  jx: number;
  jy: number;
  pad: number;
  head: number;
  titleH: number;
  innerPad: number;
  nativeH: number;
  proxyY: number;
  proxyH: number;
  aw: number;
  ax: number;
  ar: number;
  nsEnd: number;
  nodeX: number;
  nodeW: number;
  nodeH: number;
  direct: LayoutMember[];
  directCy: number;
  /** 本机框里引出线的那一行右侧；“直接连接”写在这条线上方，全都没选网络时不写 */
  directX: number;
  directText: boolean;
  nativeOn: boolean;
  nativeActive: number;
  nativeTotal: number;
  proxyActive: number;
  proxyTotal: number;
  vmOn: boolean;
  live: boolean;
  groups: LayoutGroup[];
  nodes: LayoutNode[];
  paths: LayoutPath[];
  pins: LayoutPin[];
}

export function groupKeyOf(info: TopologyMemberInfo) {
  return info.member.kind === 'account' ? `account:${info.member.type}` : 'browser';
}

export function groupLabelOf(info: TopologyMemberInfo) {
  return info.groupLabel || (info.member.kind === 'account' ? info.member.type : '浏览器');
}

/** 直连和没选网络的都画在本机框里：直连从本机网络出去，不经过节点 */
export function onNativeSide(info: TopologyMemberInfo) {
  return info.namespaceId === null || info.namespaceId === DIRECT_NAMESPACE_ID;
}

export function isBrowser(info: TopologyMemberInfo) {
  return info.member.kind === 'browser';
}

export function nodeLocation(node: TopologyNode, owners: TopologyNamespace[]) {
  const rawCountry = node.exit?.country?.trim() || owners.map(ns => ns.exit?.country?.trim()).find(Boolean) || '';
  const rawCity = node.exit?.city?.trim() || owners.map(ns => ns.exit?.city?.trim()).find(Boolean) || '';
  const key = placeKey(rawCountry);
  const country = key ? PLACES[key].country : (rawCountry || '未核验');
  const city = rawCity || '';
  const location = country + (city ? ` · ${city}` : '');
  return { key, country, city, location };
}

export function nodePlaceText(node: TopologyNode, namespaces: TopologyNamespace[]) {
  const owners = namespaces.filter(ns => ns.nodeId === node.id);
  return nodeLocation(node, owners).location;
}

export function engineTypes(view: TopologyView) {
  const out: TypeGroup[] = [];
  const seen = new Set<string>();
  for (const info of view.members) {
    if (info.member.kind !== 'account') continue;
    const key = groupKeyOf(info);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, label: groupLabelOf(info), sample: info, members: [] });
  }
  return out;
}

export function groupMembers(view: TopologyView, info: TopologyMemberInfo, nsId: string) {
  const key = groupKeyOf(info);
  const members = view.members.filter(m => groupKeyOf(m) === key);
  const derived = members.filter(m => m.namespaceId === nsId);
  return { key, label: groupLabelOf(info), sample: derived[0] ?? info, members };
}

const clamp = (min: number, v: number, max: number) => Math.max(min, Math.min(max, v));

/** 行高固定，图的高度只由内容决定；W、H 是画布可见区的尺寸，不看浏览器窗口。 */
export function buildLayout(
  view: TopologyView,
  W: number,
  H: number,
  localTypes: Record<string, string[]>,
  instance = false,
  upright = false,
): Layout {
  const stacked = instance && (upright || W < 620 || H > W);
  if (instance) W = Math.max(stacked ? 500 : 740, W);
  const small = !instance && W < 720;
  const mid = !small && (instance || W < 1024);
  const fw = stacked ? W - 32 : small ? W - 20 : Math.round(W * (instance ? .78 : mid ? .72 : .705));
  const pad = small ? 10 : Math.round(clamp(16, fw * .033, 34));
  const innerPad = instance ? 6 : small ? 8 : mid ? 10 : 15;
  const head = instance ? 36 : small ? 52 : 60;
  const titleH = instance ? 26 : small ? 44 : 48;
  const gap = instance ? 14 : small ? 12 : 22;
  const groupGap = instance ? 8 : small ? 12 : 16;
  const rowGap = instance ? 4 : 8;
  const compact = instance && view.members.length > 4;
  const directH = instance ? compact ? 36 : 56 : small ? 60 : mid ? 68 : 80;
  const memberH = instance ? compact ? 24 : 36 : small ? 48 : 54;
  const cap = instance ? 24 : 42;
  const nodeH = instance ? 68 : small ? 72 : mid ? 84 : 96;
  const nodeLabel = instance ? 18 : 28; // 节点卡上方“代理节点”小标题
  const wireH = 20; // 窄容器里分组到节点的竖线
  const hostText = 68; // 宿主机插图下方两行字

  const hw = stacked ? 80 : instance ? Math.round(W * .15) : small ? 96 : Math.round(clamp(120, W * .188, 260));
  const ax = pad + innerPad;
  const nsEnd = small ? fw - pad : 0;
  const aw = small ? nsEnd - innerPad - ax : Math.round(Math.min(412, fw * (mid ? .437 : .421)));
  const ar = ax + aw;
  const end = small ? nsEnd : ar + Math.round(clamp(24, fw * .079, 85));
  const nodeW = small ? aw : Math.round(fw * (instance ? .31 : .277));
  const nodeX = small ? ax : Math.round(fw - nodeW - fw * .076);
  const nodeR = nodeX + nodeW;

  const indexOf = new Map<TopologyMemberInfo, number>();
  view.members.forEach((info, index) => indexOf.set(info, index));

  const chosen = (info: TopologyMemberInfo) => Number(info.namespaceId === DIRECT_NAMESPACE_ID);
  const directInfo = view.members.filter(onNativeSide).sort((a, b) => chosen(b) - chosen(a));
  const lines = Math.max(1, directInfo.length);
  const nativeH = head + lines * directH + (lines - 1) * rowGap + (instance ? 10 : small ? pad : 23);
  const proxyY = nativeH + gap;
  const direct: LayoutMember[] = directInfo.map((info, k) => ({
    info,
    index: indexOf.get(info) ?? 0,
    x: ax,
    y: head + k * (directH + rowGap),
    w: aw,
    h: directH,
    variant: 'direct',
  }));
  const vmRunning = view.vm.kind !== 'none' && view.vm.state === 'running' && !(instance && view.blocked);
  const nativeActive = directInfo.filter(info => info.active > 0).length;
  // 没选网络的虚拟机账号不能画成已连通
  const directState = view.namespaces.find(ns => ns.kind === 'direct')?.state;
  const directOk = vmRunning && (directState === 'ok' || directState === 'applying');
  const nativeOn = instance ? directOk && directInfo.some(info => chosen(info) && info.active > 0)
    : view.readOnly ? nativeActive > 0
    : directInfo.some(info => chosen(info) && info.active > 0 && (info.directOnly || directOk));
  // 线从一个账号引出来：优先正在直连的，其次选了直连的，都没有就取中间一行
  const linked = direct.filter(row => (!instance && view.readOnly) || chosen(row.info));
  const busy = linked.filter(row => row.info.active > 0 && (view.readOnly || row.info.directOnly || directOk));
  const sources = busy.length ? busy : (linked.length || instance) ? linked : direct;
  const source = sources[Math.floor((sources.length - 1) / 2)];
  const directCy = instance && linked.length ? head + (linked.length * directH + (linked.length - 1) * rowGap) / 2
    : source ? source.y + directH / 2 : head + directH / 2;
  const directX = instance ? ar + 26 : source ? ar : fw;

  const nodeMap = new Map(view.nodes.map(node => [node.id, node]));
  const ordered = view.namespaces.map((ns, n) => {
    const ids = view.members.filter(info => info.namespaceId === ns.id);
    const place = ns.nodeId && nodeMap.has(ns.nodeId) ? ns.nodeId : '';
    return { ns, n, ids, place, on: false, x: pad, y: 0, w: end - pad, h: 0, top: 0, cy: 0, merge: 0, len: 0, types: [], rows: [] } as LayoutGroup;
  }).filter(z => z.ns.kind !== 'direct');
  const order = [...new Set(ordered.map(z => z.place).filter(Boolean)), ''];
  const groups = [...ordered].sort((a, b) => order.indexOf(a.place) - order.indexOf(b.place));
  for (const z of groups) {
    z.on = vmRunning && !!z.place && (z.ns.state === 'ok' || z.ns.state === 'applying');
  }

  const engineMap = new Map(engineTypes(view).map(item => [item.key, item]));
  let y = proxyY + head;
  for (const z of groups) {
    z.y = y;
    z.top = y + titleH;
    let cursor = z.top;
    const rows: LayoutMember[] = [];
    const map = new Map<string, TypeGroup>();
    for (const info of z.ids) {
      const key = groupKeyOf(info);
      let group = map.get(key);
      if (!group) {
        group = { key, label: groupLabelOf(info), sample: info, members: [] };
        map.set(key, group);
      }
      group.members.push(info);
    }
    for (const key of localTypes[z.ns.id] ?? []) {
      const meta = engineMap.get(key);
      if (meta && !map.has(key)) map.set(key, { key, label: meta.label, sample: meta.sample, members: [] });
    }
    const types: LayoutType[] = [];
    for (const group of map.values()) {
      // 宽度充足的单账号类型把原类型标题放在同行，仍保留类型卡片与独立端口。
      const inline = compact && aw >= 268 && group.members.length === 1;
      const indent = inline ? Math.round(aw * .34) : 0;
      const height = inline ? 32 : cap + Math.max(1, group.members.length) * memberH;
      const type: LayoutType = { ...group, x: ax, y: cursor, w: aw, height, cap: inline ? 0 : cap, rows: [] };
      group.members.forEach((info, j) => {
        const row: LayoutMember = {
          info,
          index: indexOf.get(info) ?? 0,
          x: ax + indent,
          y: cursor + type.cap + j * memberH,
          w: aw - indent,
          h: inline ? height : memberH,
          variant: 'member',
        };
        rows.push(row);
        type.rows.push(row);
      });
      types.push(type);
      cursor += height + rowGap;
    }
    z.types = types;
    z.rows = rows;
    z.len = types.length ? cursor - z.top - rowGap : small ? memberH : Math.max(memberH, nodeH - titleH + nodeLabel);
    z.h = titleH + z.len + innerPad + (small ? wireH + nodeH : 0);
    if (instance) z.h = Math.max(z.h, nodeH + nodeLabel);
    z.cy = instance && rows.length ? (rows[0].y + rows[rows.length - 1].y + rows[rows.length - 1].h) / 2 : small ? z.top + z.len + wireH + nodeH / 2
      : rows.length ? (rows[0].y + rows[rows.length - 1].y + memberH) / 2 : z.top + z.len / 2;
    if (instance) z.cy = clamp(z.y + nodeH / 2 + nodeLabel, z.cy, z.y + z.h - nodeH / 2);
    z.merge = z.ids.length > 1 ? Math.round(ar + (end - ar) * .62) : end;
    y += z.h + groupGap;
  }
  // 没有分组时留一块空位放说明
  const proxyEnd = groups.length ? y - groupGap + (instance ? 10 : small ? pad : 24) : proxyY + head + 96 + pad;
  const proxyH = proxyEnd - proxyY;
  const proxyTotal = groups.reduce((sum, z) => sum + z.ids.length, 0);
  const proxyActive = groups.reduce((sum, z) => sum + z.ids.filter(info => info.active > 0).length, 0);
  const connected = groups.filter(z => z.place);
  const used = order.filter(Boolean);
  const vmOn = connected.some(z => z.on);
  const live = nativeOn || vmOn;

  const paths: LayoutPath[] = [];
  const pins: LayoutPin[] = [];
  const edge = (id: string, d: string, active: boolean, color: LineColor = 'proxy') => paths.push({ id, d, active, color });
  const port = (x: number, y0: number, on: boolean, color: LineColor = 'proxy', junction = false) => {
    pins.push({ x, y: y0, r: instance ? junction ? 4 : 3 : junction ? 6 : 5, on, color });
  };
  const straight = (x0: number, y0: number, X: number) => `M${x0} ${y0}H${X}`;
  const bend = (x0: number, y0: number, X: number, Y: number, radius = 24) => {
    if (Math.abs(y0 - Y) < 1) return `M${x0} ${y0}H${X}`;
    const s = Math.sign(Y - y0);
    const r = Math.min(X - x0, Math.abs(y0 - Y), radius);
    return `M${x0} ${y0}H${X - r}Q${X} ${y0} ${X} ${y0 + r * s}V${Y}`;
  };
  const gather = (
    items: { id: string; y: number; on: boolean }[],
    x0: number,
    stop: number,
    cy: number,
    radius: number,
    color: LineColor = 'proxy',
  ) => {
    const taps = [...new Set([...items.map(a => a.y), cy])].sort((a, b) => a - b);
    for (const a of items) {
      if (a.y === cy) {
        edge(a.id, straight(x0, a.y, stop), a.on, color);
        continue;
      }
      const dir = Math.sign(cy - a.y);
      const next = taps[taps.indexOf(a.y) + dir] ?? cy;
      const r = Math.min(radius, stop - x0, Math.abs(next - a.y) / 2);
      edge(a.id, bend(x0, a.y, stop, a.y + dir * r, r), a.on, color);
      const beyond = items.filter(b => (a.y - b.y) * dir > 0);
      const farther = beyond.some(b => b.on);
      if (beyond.length) edge(a.id + '-pass', `M${stop} ${a.y}v${dir * r}`, farther, color);
      edge(a.id + '-bus', `M${stop} ${a.y + dir * r}V${next}`, a.on || farther, color);
    }
  };
  const nodes: LayoutNode[] = [];
  const addNode = (uid: string, id: string, cy: number, owners: number[], through: boolean) => {
    const node = nodeMap.get(id)!;
    const loc = nodeLocation(node, owners.map(n => view.namespaces[n]));
    nodes.push({
      uid, node, x: nodeX, y: cy - nodeH / 2, w: nodeW, h: nodeH, cy, owners, through,
      place: loc.key, country: loc.country, city: loc.city, location: loc.location,
    });
  };

  let full = proxyEnd;
  let hx = W - hw;
  let hy = 0;
  let jx = 0;
  let jy = 0;

  if (small) {
    // 右侧一条竖线把两个框汇到底部的宿主机
    jx = W - 7;
    hx = Math.round((fw - hw) / 2) - 52;
    hy = proxyEnd + gap;
    full = hy + Math.round(hw * .882) + 4;
    jy = hy + Math.round(hw * .5);
    const spineX = ax + Math.round(aw / 2);
    const railY = proxyY + head / 2;
    edge('native', bend(directX, directCy, jx, railY, 12), nativeOn, 'native');
    if (source) port(directX, directCy, nativeOn, 'native');
    port(fw, directCy, nativeOn, 'native');
    for (const z of connected) {
      const from = z.top + z.len;
      edge('namespace-' + z.n, `M${spineX} ${from}V${from + wireH}`, z.on);
      addNode(`${z.place}-${z.n}`, z.place, z.cy, [z.n], z.on);
    }
    if (connected.length) {
      edge('vm-host', straight(fw, railY, jx), vmOn);
      port(fw, railY, vmOn);
    }
    edge('common', `M${jx} ${railY}V${jy - 12}Q${jx} ${jy} ${jx - 12} ${jy}H${hx + hw + 112}`, live, 'common');
    return done();
  }

  const centers = used.map(k => {
    const same = connected.filter(z => z.place === k);
    return (same[0].cy + same[same.length - 1].cy) / 2;
  });
  // 两张节点卡片不能叠在一起
  for (let i = 1; i < centers.length; i++) centers[i] = Math.max(centers[i], centers[i - 1] + nodeH + nodeLabel + rowGap);
  const center = centers.length ? (centers[0] + centers[centers.length - 1]) / 2 : proxyY + head;
  const art = Math.round(hw * .882);
  const above = Math.round(hw * .602);
  jx = stacked ? W - 8 : Math.round((fw + hx) / 2);
  const wanted = Math.min(centers.length ? (directCy + center) / 2 : directCy, Math.max(H, 360) * .46);
  jy = Math.round(clamp(above + 8, wanted, Math.max(above + 8, full - (art - above) - hostText)));
  if (instance) jy = Math.round(linked.length && used.length ? (directCy + center) / 2 : used.length ? center : directCy);
  hy = jy - above;
  if (stacked) {
    hx = Math.round((fw - hw - 104) / 2);
    hy = proxyEnd + gap;
    jy = hy + Math.round(hw * .44);
    full = hy + Math.round(hw * .882) + 4;
  } else if (instance) {
    hy = clamp(0, hy, Math.max(0, full - art - hostText));
    jy = hy + above;
  }

  if (source || !instance) {
    edge('native', bend(directX, directCy, jx, stacked && used.length ? center : stacked ? jy - 16 : jy), nativeOn, 'native');
    if (source) port(directX, directCy, nativeOn, 'native');
    port(fw, directCy, nativeOn, 'native');
  }
  // 实例图把每个已选直连的账号接到同一条母线，未选出口的行不画线。
  if (instance) {
    const inputs = linked.map(row => ({ id: `direct-${row.index}`, y: row.y + row.h / 2, on: row.info.active > 0 && directOk }));
    inputs.forEach(input => port(ar, input.y, input.on, 'native'));
    gather(inputs, ar, directX, directCy, 12, 'native');
  }

  for (const z of groups) {
    for (const row of z.rows) port(ar, row.y + row.h / 2, row.info.active > 0 && z.on);
    gather(
      z.rows.map(row => ({ id: 'account-' + row.index, y: row.y + row.h / 2, on: row.info.active > 0 && z.on })),
      ar, z.merge, z.cy, 16,
    );
    port(end, z.cy, z.on, 'proxy', true);
  }
  const outputs: { id: string; y: number; on: boolean }[] = [];
  used.forEach((k, idx) => {
    const zs = groups.filter(z => z.place === k);
    const through = zs.some(z => z.on);
    const ty = centers[idx];
    const straightIn = zs.length === 1 && zs[0].cy === ty;
    const join = straightIn ? nodeX : Math.round(end + (nodeX - end) * .56);
    for (const z of zs) {
      if (z.merge < end) edge('group-' + z.n, straight(z.merge, z.cy, end), z.on);
    }
    gather(zs.map(z => ({ id: 'namespace-' + z.n, y: z.cy, on: z.on })), end, join, ty, 16);
    if (!straightIn) edge('shared-' + k, straight(join, ty, nodeX), through);
    if (zs.length > 1) port(join, ty, through);
    addNode(k, k, ty, zs.map(z => z.n), through);
    port(nodeX, ty, through);
    port(nodeR, ty, through);
    outputs.push({ id: 'node-' + k, y: ty, on: through });
  });
  if (used.length) {
    const merge = used.length === 1 ? fw : nodeR + 20;
    gather(outputs, nodeR, merge, center, 16);
    if (merge < fw) edge('vm-out', straight(merge, center, fw), vmOn);
    port(fw, center, vmOn, 'proxy', true);
    edge('vm-host', bend(fw, center, jx, stacked ? linked.length ? center : jy - 16 : jy), vmOn);
  }
  if (instance && !used.length && !linked.length) return done();
  if (stacked) {
    const join = linked.length && used.length;
    if (join) port(jx, center, live, 'common', true);
    edge('common', `M${jx} ${join ? center : jy - 16}V${jy - 16}Q${jx} ${jy} ${jx - 16} ${jy}H${hx + hw + 104}`, live, 'common');
    return done();
  }
  port(jx, jy, live, 'common', true);
  edge('common', straight(jx, jy, Math.round(hx + hw * .058)), live, 'common');
  return done();

  function done(): Layout {
    return {
      W, full, small, mid, fw, hx, hy, hw, jx, jy, pad, head, titleH, innerPad, nativeH, proxyY, proxyH,
      aw, ax, ar, nsEnd: end, nodeX, nodeW, nodeH, direct, directCy, directX, directText: linked.length > 0, nativeOn, nativeActive,
      nativeTotal: directInfo.length, proxyActive, proxyTotal, vmOn, live, groups, nodes, paths, pins,
    };
  }
}
