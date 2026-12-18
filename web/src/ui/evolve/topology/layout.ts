import type { TopologyMemberInfo, TopologyNamespace, TopologyNode, TopologyView } from '@cosyee/shared';
import { placeKey, PLACES, type PlaceKey } from './art';

export interface LayoutMember {
  info: TopologyMemberInfo;
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
  compact: boolean;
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
  color: string;
}

export interface LayoutPin {
  x: number;
  y: number;
  r: number;
  on: boolean;
  color: string;
}

export interface Layout {
  W: number;
  H: number;
  full: number;
  viewport: number;
  small: boolean;
  mini: boolean;
  mid: boolean;
  fw: number;
  hw: number;
  hx: number;
  jx: number;
  jy: number;
  pad: number;
  head: number;
  titleH: number;
  laneGap: number;
  nsGap: number;
  rowGap: number;
  innerPad: number;
  padBottom: number;
  nativeH: number;
  proxyY: number;
  rowH: number;
  nativeY: number;
  aw: number;
  ax: number;
  ar: number;
  nsEnd: number;
  nodeX: number;
  nodeR: number;
  nodeW: number;
  nodeH: number;
  bus: number;
  direct: LayoutMember[];
  directGap: number;
  directStackH: number;
  directCy: number;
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
  caption: string;
  destination: number;
}

export function groupKeyOf(info: TopologyMemberInfo) {
  return info.member.kind === 'account' ? `account:${info.member.type}` : 'browser';
}

export function groupLabelOf(info: TopologyMemberInfo) {
  return info.groupLabel || (info.member.kind === 'account' ? info.member.type : '浏览器');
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

export function buildLayout(
  view: TopologyView,
  W: number,
  H: number,
  viewport: number,
  localTypes: Record<string, string[]>,
): Layout {
  const small = viewport < 720;
  const mini = viewport <= 540;
  const mid = viewport < 1024;
  const fw = Math.round(W * (mini ? .734 : small ? .736 : mid ? .72 : .705));
  const hw = Math.round(W * (mini ? .168 : .188));
  const hx = W - hw;
  const jx = Math.round((fw + hx) * .5);
  const jy = Math.round(H * .46);
  const pad = mini ? 9 : small ? 14 : Math.round(clamp(16, fw * .033, 34));
  const head = mini ? 44 : small ? 48 : Math.round(clamp(50, H * .086, 70));
  const titleH = small ? 72 : Math.round(clamp(39, H * .065, 50));
  const laneGap = mini ? 14 : Math.round(clamp(16, H * .032, 27));
  const nsGap = mini ? 12 : Math.round(clamp(13, H * .024, 21));
  const rowGap = mini ? 8 : Math.round(clamp(9, H * .016, 14));
  const innerPad = mini ? 8 : small ? 10 : Math.round(clamp(12, fw * .018, 19));
  const padBottom = mini ? 12 : Math.round(clamp(16, H * .035, 30));
  const baseNativeH = Math.round(H * .239);
  const rowH = Math.max(28, Math.min(82, baseNativeH - head - 12));
  const aw = mini ? Math.round(fw * .458) : small ? Math.round(fw * .46) : Math.round(Math.min(412, fw * (mid ? .437 : .421)));
  const ax = pad + innerPad;
  const ar = ax + aw;
  const nsEnd = ar + Math.round(clamp(mini ? 16 : 24, fw * (mini ? .06 : .079), 85));
  const nodeW = Math.round(fw * (mini ? .225 : small ? .238 : .277));
  const nodeX = fw - nodeW - Math.round(fw * (mini ? .073 : mid ? .066 : .076));
  const nodeR = nodeX + nodeW;
  const nodeH = mini ? 84 : Math.round(clamp(76, rowH * 1.18, 111));
  const bus = fw;

  const indexOf = new Map<TopologyMemberInfo, number>();
  view.members.forEach((info, index) => indexOf.set(info, index));

  const directInfo = view.members.filter(info => info.namespaceId === null);
  const directGap = Math.min(8, rowGap);
  const directStackH = directInfo.length * rowH + Math.max(0, directInfo.length - 1) * directGap;
  const nativeH = directInfo.length > 1
    ? Math.max(baseNativeH, head + padBottom + directStackH)
    : baseNativeH;
  const proxyY = nativeH + laneGap;
  const nativeY = Math.round(head + (nativeH - head - padBottom - (directInfo.length > 1 ? directStackH : rowH)) / 2);
  const directCy = directInfo.length > 0 && directInfo.length > 1
    ? nativeY + directStackH / 2
    : nativeY + rowH / 2;
  const direct: LayoutMember[] = directInfo.map((info, k) => ({
    info,
    index: indexOf.get(info) ?? 0,
    x: ax,
    y: nativeY + k * (rowH + directGap),
    w: aw,
    h: rowH,
    compact: mini || viewport <= 750,
    variant: 'direct',
  }));
  const nativeActive = directInfo.filter(info => info.active > 0).length;
  const nativeOn = nativeActive > 0;

  const nodeMap = new Map(view.nodes.map(node => [node.id, node]));
  const ordered = view.namespaces.map((ns, n) => {
    const ids = view.members.filter(info => info.namespaceId === ns.id);
    const place = ns.nodeId && nodeMap.has(ns.nodeId) ? ns.nodeId : '';
    return { ns, n, ids, place, on: false, x: pad, y: 0, w: nsEnd - pad, h: 0, top: 0, cy: 0, merge: 0, len: 0, types: [], rows: [] } as LayoutGroup;
  });
  const order = [...new Set(ordered.map(z => z.place).filter(Boolean)), ''];
  const groups = [...ordered].sort((a, b) => order.indexOf(a.place) - order.indexOf(b.place));
  for (const z of groups) {
    z.on = !!z.place && (z.ns.state === 'ok' || z.ns.state === 'applying');
  }

  const engine = engineTypes(view);
  const engineMap = new Map(engine.map(item => [item.key, item]));
  const proxyRow = small ? 48 : Math.round(clamp(46, H * .079, 62));
  const cap = viewport < 420 ? 70 : small ? 46 : 42;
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
    const typeList: TypeGroup[] = [...map.values()];
    for (const key of localTypes[z.ns.id] ?? []) {
      if (map.has(key)) continue;
      const meta = engineMap.get(key);
      if (meta) {
        typeList.push({ key, label: meta.label, sample: meta.sample, members: [] });
        map.set(key, typeList[typeList.length - 1]);
      }
    }
    const types: LayoutType[] = [];
    for (const group of typeList) {
      const height = cap + Math.max(1, group.members.length) * proxyRow;
      const type: LayoutType = {
        ...group,
        x: ax,
        y: cursor,
        w: aw,
        height,
        cap,
        rows: [],
      };
      group.members.forEach((info, j) => {
        const row: LayoutMember = {
          info,
          index: indexOf.get(info) ?? 0,
          x: ax,
          y: cursor + cap + j * proxyRow,
          w: aw,
          h: proxyRow,
          compact: viewport < 900,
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
    z.len = types.length ? cursor - z.top - rowGap : 64;
    z.h = titleH + z.len + innerPad;
    z.cy = rows.length ? (rows[0].y + rows[rows.length - 1].y + proxyRow) / 2 : z.top + z.len / 2;
    z.merge = z.ids.length > 1 ? Math.round(ar + (nsEnd - ar) * .62) : nsEnd;
    y += z.h + nsGap;
  }
  const full = Math.max(H, y - nsGap + padBottom);
  const proxyTotal = groups.reduce((sum, z) => sum + z.ids.length, 0);
  const proxyActive = groups.reduce((sum, z) => sum + z.ids.filter(info => info.active > 0).length, 0);
  const connected = groups.filter(z => z.place);
  const used = order.filter(Boolean);
  const centers = used.map(k => {
    const same = connected.filter(z => z.place === k);
    return (same[0].cy + same[same.length - 1].cy) / 2;
  });
  const center = centers.length ? (centers[0] + centers[centers.length - 1]) / 2 : proxyY + head;
  const vmOn = view.vm.kind !== 'none' && view.vm.state !== 'unsupported' &&
    (view.vm.state === 'running' || view.vm.state === 'installing' || view.vm.state === 'starting') &&
    connected.some(z => z.on);
  const live = nativeOn || vmOn;

  const paths: LayoutPath[] = [];
  const pins: LayoutPin[] = [];
  const edge = (id: string, d: string, active: boolean, color = 'violet') => paths.push({ id, d, active, color });
  const port = (x0: number, y0: number, on: boolean, color = 'violet', junction = false) => {
    const r = (mini ? 3.4 : mid ? 4 : 5) * (junction ? 1.18 : 1);
    pins.push({ x: x0, y: y0, r, on, color });
  };
  const straight = (x0: number, y0: number, X: number) => `M${x0} ${y0}H${X}`;
  const bend = (x0: number, y0: number, X: number, Y: number, radius = 32) => {
    if (y0 === Y) return `M${x0} ${y0}H${X}`;
    const s = Math.sign(Y - y0);
    const r = Math.min(X - x0, Math.abs(y0 - Y), radius);
    return `M${x0} ${y0}H${X - r}Q${X} ${y0} ${X} ${y0 + r * s}V${Y}`;
  };
  const gather = (
    items: { id: string; y: number; on: boolean }[],
    x0: number,
    end: number,
    cy: number,
    radius: number,
  ) => {
    const taps = [...new Set([...items.map(a => a.y), cy])].sort((a, b) => a - b);
    for (const a of items) {
      if (a.y === cy) {
        edge(a.id, straight(x0, a.y, end), a.on);
        continue;
      }
      const dir = Math.sign(cy - a.y);
      const next = taps[taps.indexOf(a.y) + dir] ?? cy;
      const r = Math.min(radius, end - x0, Math.abs(next - a.y) / 2);
      edge(a.id, bend(x0, a.y, end, a.y + dir * r, r), a.on);
      const farther = items.some(b => (a.y - b.y) * dir > 0 && b.on);
      if (farther) edge(a.id + '-pass', `M${end} ${a.y}v${dir * r}`, true);
      edge(a.id + '-bus', `M${end} ${a.y + dir * r}V${next}`, a.on || farther);
    }
  };

  edge('native', straight(ar, directCy, fw), nativeOn, 'blue');
  edge('native-host', bend(fw, directCy, jx, jy), nativeOn, 'blue');
  port(ar, directCy, nativeOn, 'blue');
  port(fw, directCy, nativeOn, 'blue');

  for (const z of groups) {
    for (const row of z.rows) {
      const my = row.y + row.h / 2;
      port(ar, my, row.info.active > 0);
    }
    gather(
      z.rows.map(row => ({ id: 'account-' + row.index, y: row.y + row.h / 2, on: row.info.active > 0 })),
      ar,
      z.merge,
      z.cy,
      20,
    );
  }
  for (const z of groups) port(nsEnd, z.cy, z.on, 'violet', !mini);

  const vmMerge = used.length === 1 ? bus : Math.round(nodeR + (bus - nodeR) * .64);
  const outputs: { id: string; y: number; on: boolean }[] = [];
  const nodes: LayoutNode[] = [];
  used.forEach((k, idx) => {
    const zs = groups.filter(z => z.place === k);
    const through = zs.some(z => z.on);
    const ty = centers[idx];
    const join = zs.length > 1 ? nsEnd + (nodeX - nsEnd) * .56 : nodeX;
    for (const z of zs) {
      if (z.merge < nsEnd) edge('group-' + z.n, straight(z.merge, z.cy, nsEnd), z.on);
    }
    gather(zs.map(z => ({ id: 'namespace-' + z.n, y: z.cy, on: z.on })), nsEnd, join, ty, (join - nsEnd) * .6);
    if (zs.length > 1) {
      edge('shared-' + k, straight(join, ty, nodeX), through);
      port(join, ty, through);
    }
    const node = nodeMap.get(k)!;
    const owners = zs.map(z => z.n);
    const loc = nodeLocation(node, owners.map(n => view.namespaces[n]));
    const item: LayoutNode = {
      node,
      x: nodeX,
      y: ty - nodeH / 2,
      w: nodeW,
      h: nodeH,
      cy: ty,
      owners,
      through,
      place: loc.key,
      country: loc.country,
      city: loc.city,
      location: loc.location,
    };
    nodes.push(item);
    port(nodeX, ty, through);
    port(nodeR, ty, through);
    outputs.push({ id: 'node-' + k, y: ty, on: through });
  });
  gather(outputs, nodeR, vmMerge, center, Math.min(30, (vmMerge - nodeR) * .68));
  if (used.length) {
    port(bus, center, vmOn, 'violet', true);
    edge('vm-host', bend(vmMerge, center, jx, jy, Math.min(32, (jx - bus) * .81)), vmOn);
  }
  port(jx, jy, live, 'wire', true);
  const destination = hx + hw * .058;
  edge('common', straight(jx, jy, destination), live, 'wire');

  return {
    W, H, full, viewport, small, mini, mid, fw, hw, hx, jx, jy, pad, head, titleH, laneGap, nsGap,
    rowGap, innerPad, padBottom, nativeH, proxyY, rowH, nativeY, aw, ax, ar, nsEnd, nodeX, nodeR,
    nodeW, nodeH, bus, direct, directGap, directStackH, directCy, nativeOn, nativeActive, nativeTotal: directInfo.length,
    proxyActive, proxyTotal, vmOn, live, groups, nodes, paths, pins,
    caption: mini ? '代理' : '代理节点', destination,
  };
}
