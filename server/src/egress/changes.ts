import { topologyMemberKey as key, type TopologyChange, type TopologyImpact, type TopologyMemberInfo } from '@cosyee/shared';
import { downloadSubscription, label, manualNode, parseNodes, subscriptionUrl, validId, type LegacySource } from './nodes.js';
import { check, memberOf, validate, type Configuration } from './store.js';

export interface Imports {
  legacy: Awaited<ReturnType<LegacySource['list']>>;
  fetch: typeof fetch;
}

function find<T extends { id: string }>(rows: T[], id: string): T {
  const row = rows.find(n => n.id === id);
  check(row, '指定的拓扑对象不存在');
  return row;
}

export async function plan(before: Configuration, changes: TopologyChange[], members: TopologyMemberInfo[], imports: Imports) {
  const next = structuredClone(before);
  next.version++;
  const requested = new Set<string>();
  const bindings = new Map(next.bindings.map(b => [key(b), b]));
  const catalog = new Map(members.map(m => [key(m.member), m]));
  let blocked: string | undefined;

  function remove(ids: Set<string>, replace?: string | null) {
    if (replace != null) {
      find(next.nodes, replace);
      check(!ids.has(replace), '替换节点也将被删除');
    }
    for (const n of next.namespaces) {
      if (!n.nodeId || !ids.has(n.nodeId)) continue;
      check(replace !== undefined, '请先指定替换节点或明确断开');
      n.nodeId = replace;
    }
    next.nodes = next.nodes.filter(n => !ids.has(n.id));
  }

  for (const change of changes) {
    check(change && typeof change === 'object');
    if (change.op !== 'bind' && change.op !== 'legacy.import') validId(change.id);
    switch (change.op) {
      case 'namespace.create':
        next.namespaces.push({ id: change.id, name: label(change.name), nodeId: change.nodeId ?? null });
        break;
      case 'namespace.rename':
        find(next.namespaces, change.id).name = label(change.name);
        break;
      case 'namespace.remove':
        find(next.namespaces, change.id);
        next.namespaces = next.namespaces.filter(n => n.id !== change.id);
        for (const [k, b] of bindings) if (b.namespaceId === change.id) bindings.delete(k);
        break;
      case 'namespace.node':
        find(next.namespaces, change.id).nodeId = change.nodeId;
        break;
      case 'bind': {
        const who = key(memberOf(change.member));
        const info = catalog.get(who);
        check(info, '账号或浏览器身份不存在');
        if (change.namespaceId !== null && info.missing) check(false, '账号或浏览器身份不存在');
        requested.add(who);
        if (change.namespaceId !== null) find(next.namespaces, change.namespaceId);
        for (const member of [info.member, ...info.linked ?? []]) {
          const k = key(member);
          if (change.namespaceId === null) bindings.delete(k);
          else {
            blocked ??= catalog.get(k)?.locked;
            bindings.set(k, { ...member, namespaceId: change.namespaceId });
          }
        }
        break;
      }
      case 'node.add':
        next.nodes.push(manualNode(change.id, change.uri, change.name));
        break;
      case 'node.rename':
        find(next.nodes, change.id).name = label(change.name);
        break;
      case 'node.remove':
        find(next.nodes, change.id);
        remove(new Set([change.id]), change.replaceWith);
        break;
      case 'subscription.add':
      case 'subscription.refresh': {
        const id = change.id;
        if (change.op === 'subscription.add') {
          check(!next.subscriptions.some(s => s.id === id), '订阅已存在');
          next.subscriptions.push({
            id, url: subscriptionUrl(change.url), name: change.name ? label(change.name) : '订阅', nodeCount: 0,
          });
        }
        const sub = find(next.subscriptions, id);
        check(sub.url, '粘贴导入的订阅无法刷新');
        const { body, ...meta } = await downloadSubscription(imports.fetch, sub.url);
        const nodes = parseNodes(id, body, sub.legacyId ? 'imported' : 'subscription', sub.url);
        const refreshed = new Map(nodes.map(n => [n.id, n]));
        const lost = new Set<string>();
        for (const old of next.nodes) {
          if (old.subscriptionId !== id) continue;
          const current = refreshed.get(old.id);
          if (current) current.name = old.name;
          else lost.add(old.id);
        }
        remove(lost, null);
        next.nodes = next.nodes.filter(n => n.subscriptionId !== id).concat(nodes);
        Object.assign(sub, meta, { updatedAt: Date.now() });
        break;
      }
      case 'subscription.remove':
        find(next.subscriptions, change.id);
        remove(new Set(next.nodes.filter(n => n.subscriptionId === change.id).map(n => n.id)), change.replaceWith);
        next.subscriptions = next.subscriptions.filter(n => n.id !== change.id);
        break;
      case 'legacy.import':
        for (const row of imports.legacy) {
          if (next.subscriptions.some(s => s.legacyId === row.subscription.id)) continue;
          next.subscriptions.push({ ...row.subscription });
          next.nodes.push(...row.nodes.map(n => ({ ...n })));
        }
        break;
      default:
        check(false, '未知的拓扑操作');
    }
  }

  const counts = new Map<string, number>();
  for (const node of next.nodes) {
    if (node.subscriptionId) counts.set(node.subscriptionId, (counts.get(node.subscriptionId) ?? 0) + 1);
  }
  for (const sub of next.subscriptions) sub.nodeCount = counts.get(sub.id) ?? 0;
  next.bindings = [...bindings.values()];
  validate(next);

  const moves: TopologyImpact['moves'] = [];
  const old = new Map(before.bindings.map(b => [key(b), b.namespaceId]));
  for (const k of new Set([...bindings.keys(), ...old.keys()])) {
    const from = old.get(k) ?? null;
    const to = bindings.get(k)?.namespaceId ?? null;
    if (from === to) continue;
    const info = catalog.get(k);
    check(info, '受影响的成员不可用，请刷新账号与浏览器列表');
    moves.push({ member: info.member, label: info.label, from, to, linked: !requested.has(k) && !!info.linked?.length });
  }
  for (const info of members) {
    const to = bindings.get(key(info.member))?.namespaceId;
    if (info.linked?.some(m => bindings.get(key(m))?.namespaceId !== to)) {
      blocked = '共用登录态的成员必须使用同一出口';
    }
  }
  return { next, moves, blocked };
}
