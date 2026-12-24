import { randomUUID } from 'node:crypto';
import { DIRECT_NAMESPACE_ID, topologyMemberKey as key, type TopologyMember, type TopologyChange, type TopologyImpact, type TopologyMemberInfo } from '@cosyee/shared';
import { downloadSubscription, label, manualNode, parseNodes, subscriptionUrl, validId, type LegacySource } from './nodes.js';
import { check, memberOf, validate, type Configuration } from './store.js';

export interface Imports {
  legacy: Awaited<ReturnType<LegacySource['list']>>;
  fetch: typeof fetch;
}

/** 按账号选节点时自动建的分组；搬空后自动删除，用户手工建的不删。 */
const AUTO = 'auto-';
const automatic = (id: string) => id.startsWith(AUTO) || id === DIRECT_NAMESPACE_ID;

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

  function direct() {
    if (!next.namespaces.some(n => n.id === DIRECT_NAMESPACE_ID)) {
      next.namespaces.push({ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null });
    }
    return DIRECT_NAMESPACE_ID;
  }

  /** 共用登录态的成员一起走；namespaceId 为 null 是解除绑定，已删除的账号也允许。 */
  function move(target: TopologyMember, to: string | null | ((info: TopologyMemberInfo) => string)) {
    const who = key(memberOf(target));
    const info = catalog.get(who);
    check(info && (to === null || !info.missing), '账号或浏览器身份不存在');
    requested.add(who);
    const namespaceId = typeof to === 'function' ? to(info) : to;
    if (namespaceId !== null) find(next.namespaces, namespaceId);
    for (const member of [info.member, ...info.linked ?? []]) {
      const k = key(member);
      if (namespaceId === null) bindings.delete(k);
      else {
        const other = catalog.get(k);
        blocked ??= other?.locked ?? (namespaceId === DIRECT_NAMESPACE_ID ? undefined : other?.directOnly);
        bindings.set(k, { ...member, namespaceId });
      }
    }
  }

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
    if (change.op !== 'bind' && change.op !== 'assign' && change.op !== 'legacy.import') validId(change.id);
    if (change.op.startsWith('namespace.')) {
      check((change as { id: string }).id !== DIRECT_NAMESPACE_ID, '直连是内置出口，不能修改');
    }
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
      case 'bind':
        move(change.member, change.namespaceId === DIRECT_NAMESPACE_ID ? direct() : change.namespaceId);
        break;
      case 'assign': {
        if (change.direct !== undefined) {
          check(change.direct === true && change.nodeId === undefined, '指定的出口无效');
          move(change.member, direct());
          break;
        }
        const { nodeId } = change;
        check(nodeId === null || typeof nodeId === 'string', '指定的节点无效');
        if (nodeId === null) {
          move(change.member, null);
          break;
        }
        const node = find(next.nodes, nodeId);
        move(change.member, info => {
          const now = bindings.get(key(info.member))?.namespaceId;
          const same = next.namespaces.filter(n => n.nodeId === nodeId);
          const target = same.find(n => n.id === now) ?? same[0];
          if (target) return target.id;
          const id = AUTO + randomUUID();
          next.namespaces.push({ id, name: node.name, nodeId });
          return id;
        });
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

  // 只清这次搬空的自动分组，原本就空着的不动。
  const occupied = new Set([...bindings.values()].map(b => b.namespaceId));
  const vacated = new Set(before.bindings.map(b => b.namespaceId).filter(id => automatic(id) && !occupied.has(id)));
  next.namespaces = next.namespaces.filter(n => !vacated.has(n.id));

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
