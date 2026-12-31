import { LINES_ROUTES, type LineNode, type LinesApply, type LinesView, type LineUse } from '@cosyee/shared';
import { PLACES } from '../../ui/evolve/topology/art';

export function linesMock(scene = '', publish?: (view: LinesView) => void) {
  const now = Date.now();
  const day = 86400000;
  const usedBy: LineUse[] = [{ vmId: 'vm1', vmName: '开发环境', label: '工作账号', member: { kind: 'account', type: 'claude', accountId: 'a1' } }];
  const node = (id: string, name: string, region?: string): LineNode => ({ id, name, region, source: 'manual', state: 'ok', protocol: 'trojan', latencyMs: 36, usedBy: [] });
  const view: LinesView = {
    version: 1, readOnly: scene === 'readonly', nodes: [
      { ...node('1', '香港 · 中环', 'HK'), usedBy, latencyMs: 18 },
      { ...node('node-jp', '东京 · 02', 'JP'), protocol: 'ss', latencyMs: 55 },
      { ...node('node-sg', '新加坡 · 01', 'SG'), stale: true, usedBy, protocol: 'vmess', latencyMs: 72 },
      { ...node('4', '法兰克福', 'DE'), latencyMs: 192, expiresAt: now + 4 * day },
      { ...node('node-us', '洛杉矶', 'US'), latencyMs: 141, protocol: 'hysteria2' },
      { ...node('6', '备用节点'), state: 'unknown' },
    ], subscriptions: [{ id: 'asia', name: '亚太专线', nodeCount: 3, expiresAt: now + 12 * day, usedBy }],
  };
  for (const n of view.nodes.slice(0, 3)) Object.assign(n, { source: 'subscription', subscriptionId: 'asia', expiresAt: view.subscriptions[0].expiresAt });
  if (scene === 'flags' || scene === 'empty') {
    view.subscriptions = [];
    view.nodes = scene === 'empty' ? [] : Object.entries(PLACES).map(([id, p]) => node(id, p.country, id.toUpperCase()));
  }
  publish?.(view);
  let conflict = scene === 'conflict';
  return (path: string, init?: RequestInit) => {
    if (path === LINES_ROUTES.view) return Response.json(view);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (path === LINES_ROUTES.test) {
      const n = view.nodes.find(n => n.id === body.nodeId)!;
      Object.assign(n, { state: 'ok', latencyMs: 42, exit: { country: 'GB', ip: '192.0.2.1', checkedAt: Date.now() } });
      publish?.(view);
      return Response.json(n);
    }
    if (conflict || body.version !== view.version) {
      conflict = false;
      view.version++;
      return Response.json({ error: { code: 'CONFLICT', message: '版本已变更' }, view }, { status: 409 });
    }
    if (path === LINES_ROUTES.preview) return Response.json({ token: 'preview', sessions: [], moves: [], warnings: [], browsers: [] });
    for (const change of (body as LinesApply).changes) {
      if (change.op === 'legacy.import') continue;
      const { id } = change;
      switch (change.op) {
        case 'node.add': view.nodes.push(node(id, '东京 · 新节点', 'JP')); break;
        case 'node.rename': view.nodes.find(n => n.id === id)!.name = change.name; break;
        case 'node.remove': view.nodes = view.nodes.filter(n => n.id !== id); break;
        case 'subscription.add':
          view.subscriptions.push({ id, name: '新订阅', nodeCount: 1, usedBy: [] });
          view.nodes.push({ ...node(`${id}-1`, '首尔', 'KR'), source: 'subscription', subscriptionId: id });
          break;
        case 'subscription.refresh': view.nodes.forEach(n => { if (n.subscriptionId === id) n.stale = false; }); break;
        case 'subscription.remove':
          view.subscriptions = view.subscriptions.filter(s => s.id !== id);
          view.nodes = view.nodes.filter(n => n.subscriptionId !== id);
      }
    }
    view.version++;
    publish?.(view);
    return Response.json(view);
  };
}
