import {
  TOPOLOGY_ROUTES,
  DIRECT_NAMESPACE_ID,
  topologyMemberKey,
  type EngineVmStatus,
  type TopologyApply,

  type TopologyImpact,
  type TopologyMemberInfo,
  type TopologyNode,
  type TopologyRequest,
  type TopologyView,
} from '@cosyee/shared';

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const topologyCase = typeof location !== 'undefined'
  ? (new URLSearchParams(location.search).get('topo') ?? 'ok')
  : 'ok';

const topologyExit = {
  ip: '203.0.113.24',
  country: 'JP',
  city: '东京',
  org: 'Example Net',
  checkedAt: Date.now() - 90_000,
};

const directSpace = (): TopologyView['namespaces'][number] =>
  ({ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null, state: 'ok' });

function createInitialView(mode: string): TopologyView {
  const view: TopologyView = {
    machine: 'local',
    version: 3,
    vm: { kind: 'wsl2', state: 'running', version: '1.0.0', diskBytes: 2.1e9, memoryBytes: 6.4e8 },
    namespaces: [
      { id: 'work', name: '工作', nodeId: 'tokyo', state: 'ok', exit: topologyExit },
      { id: 'research', name: '海外资料检索与长期归档', nodeId: 'us', state: 'blocked', reason: '节点连接超时' },
      { id: 'spare', name: '备用', nodeId: null, state: 'idle' },
    ],
    nodes: [
      {
        id: 'tokyo', name: '东京 01', protocol: 'vless', address: 'tokyo.example.net:443',
        source: 'subscription', subscriptionId: 'sub', region: 'JP', state: 'ok',
        latencyMs: 86, exit: topologyExit, checkedAt: Date.now() - 90_000,
      },
      {
        id: 'us', name: '洛杉矶 03 · 家庭宽带', protocol: 'trojan', address: 'us.example.net:443',
        source: 'subscription', subscriptionId: 'sub', region: 'US', state: 'failed',
        latencyMs: null, checkedAt: Date.now() - 30_000, error: '连接超时',
      },
      {
        id: 'own', name: '自建', protocol: 'socks5', address: 'own.example.net:1080',
        source: 'manual', state: 'unknown',
      },
    ],
    subscriptions: [
      {
        id: 'sub', name: '示例订阅', nodeCount: 2,
        updatedAt: Date.now() - 3_600_000, usedBytes: 4.2e10, totalBytes: 2e11,
      },
    ],
    members: [
      {
        member: { kind: 'account', type: 'claude', accountId: 'demo-a' },
        label: '演示账号 A', groupLabel: 'Claude', icon: 'claude',
        namespaceId: null, active: 0,
      },
      {
        member: { kind: 'account', type: 'codex', accountId: 'demo-b' },
        label: '演示账号 B', groupLabel: 'Codex', icon: 'codex',
        namespaceId: 'work', active: 2,
      },
      {
        member: { kind: 'account', type: 'codex', accountId: 'demo-f' },
        label: '工作 Codex', groupLabel: 'Codex', icon: 'codex',
        namespaceId: 'research', active: 1,
      },
      {
        member: { kind: 'account', type: 'pi', accountId: 'demo-c' },
        label: '演示账号 C', groupLabel: 'Pi', icon: 'pi',
        namespaceId: 'work', active: 0,
      },
      {
        member: { kind: 'account', type: 'pi', accountId: 'demo-g' },
        label: '研究 Pi', groupLabel: 'Pi', icon: 'pi',
        namespaceId: 'research', active: 0,
      },
      {
        member: { kind: 'browser', profileId: 'default' },
        label: '默认浏览器', groupLabel: '内置浏览器',
        namespaceId: null, active: 1,
      },
      {
        member: { kind: 'account', type: 'agy', accountId: 'demo-d' },
        label: '演示账号 D', groupLabel: 'Agy', icon: 'agy',
        namespaceId: null, active: 0,
      },
    ],
    importable: { nodes: 0, subscriptions: 0 },
  };

  if (mode === 'direct' || mode === 'direct-bad') {
    const only = '还不能在虚拟机里运行，只能直连';
    view.namespaces.push(mode === 'direct-bad'
      ? { ...directSpace(), state: 'blocked', reason: '本机网络不通，已断网' } : directSpace());
    view.members = view.members.map((m) => (m.label === '演示账号 A' ? { ...m, namespaceId: DIRECT_NAMESPACE_ID, active: 1 } : m));
    view.members.push(
      {
        member: { kind: 'account', type: 'kirocli', accountId: 'demo-k' }, label: '演示账号 K',
        groupLabel: 'Kiro', icon: 'kiro', namespaceId: 'work', active: 0,
      },
      {
        member: { kind: 'account', type: 'codebuddy', accountId: 'demo-h' }, label: '演示账号 H',
        groupLabel: 'CodeBuddy', icon: 'codebuddy', namespaceId: DIRECT_NAMESPACE_ID, directOnly: only, active: 0,
      },
      {
        member: { kind: 'account', type: 'dsh', accountId: 'demo-i' }, label: '一个名称特别长的演示账号用来检查截断',
        groupLabel: 'DeepSeek Harness', icon: 'dsh', namespaceId: null, directOnly: only, active: 0,
      },
    );
  }

  if (mode === 'empty') {
    view.namespaces = [];
    view.nodes = [];
    view.subscriptions = [];
    view.members = view.members.map((m) => ({ ...m, namespaceId: null, active: 0 }));
  }

  if (mode === 'many') {
    const places = ['JP', 'US', 'SG', 'HK', 'DE', 'KR'];
    const names = ['东京', '洛杉矶', '新加坡', '香港', '法兰克福', '首尔'];
    const extra = Array.from({ length: 200 }, (_, i): TopologyNode => {
      const country = places[i % 6]!;
      const state = i % 9 === 4 ? 'failed' : i % 4 === 3 ? 'unknown' : 'ok';
      return {
        id: `many-${i}`,
        name: `${names[i % 6]} ${String(i + 1).padStart(3, '0')}${i % 17 === 5 ? ' · 家庭宽带 · 适合长时间会话 · 低倍率 · 备用线路' : ''}`,
        protocol: 'vless',
        address: `n${i}.example.net:443`,
        source: 'subscription',
        subscriptionId: i < 120 ? 'sub' : 'sub2',
        state,
        latencyMs: state === 'ok' ? 40 + ((i * 37) % 900) : null,
        ...(state === 'failed' ? { error: '连接超时' } : {}),
        ...(state === 'ok' ? { exit: { ip: '203.0.113.9', country, checkedAt: Date.now() } } : {}),
      };
    });
    const shared = [
      { kind: 'account' as const, type: 'pi' as const, accountId: 'demo-e' },
      { kind: 'account' as const, type: 'pi' as const, accountId: 'demo-c' },
    ];
    view.nodes.push(...extra);
    view.subscriptions.push({
      id: 'sub2',
      name: '备用机场名称比较长的订阅用来检查截断',
      nodeCount: 80,
      updatedAt: Date.now() - 3 * 86_400_000,
      error: '更新失败：订阅服务器返回 503',
    });
    const piIdx = view.members.findIndex((m) => m.member.kind === 'account' && m.member.accountId === 'demo-c');
    if (piIdx >= 0) {
      view.members[piIdx] = { ...view.members[piIdx]!, namespaceId: 'work', linked: [shared[0]] };
    }
    view.members.push({
      member: shared[0],
      label: '一个名称特别长的演示账号用来检查窄屏下的截断',
      groupLabel: 'Pi',
      icon: 'pi',
      namespaceId: 'work',
      linked: [shared[1]],
      active: 3,
    });
    view.importable = { nodes: 3, subscriptions: 1 };
  }

  // 只读配置下的虚拟机状态
  const nativeVmCases: Record<string, EngineVmStatus> = {
    missing: { kind: 'wsl2', state: 'missing' },
    nowsl: { kind: 'wsl2', state: 'missing', needs: 'wsl', reason: '需要先安装 Windows 的 WSL 组件' },
    restart: { kind: 'wsl2', state: 'missing', needs: 'restart', reason: 'WSL 组件已安装，需要重启电脑，重启后回到这里继续' },
    installing: { kind: 'wsl2', state: 'installing', progress: 0.42, reason: 'Ubuntu 下载中' },
    partial: { kind: 'wsl2', state: 'stopped', diskBytes: 1.2e9, reason: '上次安装没有完成' },
    fault: { kind: 'wsl2', state: 'fault', reason: '已取消管理员确认，WSL 组件没有安装' },
    native: { kind: 'wsl2', state: 'stopped', version: '1.0.0', diskBytes: 2.1e9 },
  };
  if (nativeVmCases[mode]) {
    view.readOnly = true;
    view.hostName = 'demo-pc';
    view.vm = nativeVmCases[mode]!;
    view.namespaces = [];
    view.members = view.members.map((m) => ({ ...m, namespaceId: null, locked: m.locked ?? '未启用虚拟机执行环境' }));
  }

  // 可写配置下的虚拟机状态
  const statusCases: Record<string, EngineVmStatus> = {
    'vm-running': { kind: 'wsl2', state: 'running', version: '1.0.0', diskBytes: 2.1e9, memoryBytes: 6.4e8 },
    'vm-stopped': { kind: 'wsl2', state: 'stopped', version: '1.0.0', diskBytes: 2.1e9 },
    'vm-starting': { kind: 'wsl2', state: 'starting', progress: 0.6 },
    'vm-installing': { kind: 'wsl2', state: 'installing', progress: 0.42, reason: 'Ubuntu 下载中' },
    'vm-fault': { kind: 'wsl2', state: 'fault', reason: 'WSL2 启动超时，请重试' },
    'vm-missing': { kind: 'wsl2', state: 'missing' },
  };
  if (statusCases[mode]) {
    view.vm = statusCases[mode]!;
  }

  return view;
}

let stateView: TopologyView = createInitialView(topologyCase);
let tokenSeq = 1;
let policy = { idleMinutes: 10, resident: false };
let vmTimer: ReturnType<typeof setTimeout> | undefined;

function memberWithLinked(view: TopologyView, member: TopologyMemberInfo): TopologyMemberInfo[] {
  const result = [member];
  for (const linked of member.linked ?? []) {
    const key = topologyMemberKey(linked);
    const hit = view.members.find((m) => topologyMemberKey(m.member) === key);
    if (hit && !result.includes(hit)) result.push(hit);
  }
  return result;
}

function buildImpact(view: TopologyView, req: TopologyRequest): TopologyImpact {
  const moves: TopologyImpact['moves'] = [];
  const sessions: TopologyImpact['sessions'] = [];
  const browsers: TopologyImpact['browsers'] = [];
  const warnings: string[] = [];
  const movedKeys = new Set<string>();

  const recordMove = (info: TopologyMemberInfo, to: string | null, linked: boolean) => {
    const key = topologyMemberKey(info.member);
    if (movedKeys.has(key) || info.namespaceId === to) return;
    movedKeys.add(key);
    moves.push({ member: info.member, label: info.label, from: info.namespaceId, to, ...(linked ? { linked: true } : {}) });
    if (info.active > 0) {
      if (info.member.kind === 'account') {
        for (let i = 0; i < info.active; i++) {
          sessions.push({
            effect: 'stop',
            sessionId: `sim-${info.member.accountId}-${i + 1}`,
            title: `${info.label} 会话 ${i + 1}`,
            kind: 'cli',
            type: info.member.type,
            accountId: info.member.accountId,
            running: true,
          });
        }
      } else {
        browsers.push({
          effect: 'stop',
          profileId: info.member.profileId,
          label: info.label,
          tabs: info.active,
        });
      }
    }
  };

  for (const change of req.changes) {
    if (change.op === 'bind') {
      const key = topologyMemberKey(change.member);
      const info = view.members.find((m) => topologyMemberKey(m.member) === key);
      if (info) {
        const group = memberWithLinked(view, info);
        group.forEach((m, idx) => recordMove(m, change.namespaceId, idx > 0));
      }
    } else if (change.op === 'assign') {
      const key = topologyMemberKey(change.member);
      const info = view.members.find((m) => topologyMemberKey(m.member) === key);
      if (info) {
        const targetNs = change.direct ? DIRECT_NAMESPACE_ID : change.nodeId === null
          ? null
          : (view.namespaces.find((ns) => ns.nodeId === change.nodeId)?.id ?? `auto-${change.nodeId}`);
        const group = memberWithLinked(view, info);
        group.forEach((m, idx) => recordMove(m, targetNs, idx > 0));
      }
    } else if (change.op === 'namespace.remove') {
      for (const m of view.members) {
        if (m.namespaceId === change.id) recordMove(m, null, false);
      }
    } else if (change.op === 'namespace.node' && change.nodeId === null) {
      warnings.push('断开节点后，该分组内的成员将立即断网');
    }
  }

  return {
    token: `mock-token-${tokenSeq++}`,
    sessions,
    browsers,
    moves,
    warnings,
  };
}

function applyChanges(view: TopologyView, changes: import('../ui/evolve/topology/topology').TopologyChange[]): TopologyView {
  let namespaces = view.namespaces.map((ns) => ({ ...ns }));
  let nodes = view.nodes.map((n) => ({ ...n }));
  let subscriptions = view.subscriptions.map((s) => ({ ...s }));
  let members = view.members.map((m) => ({ ...m }));

  const moveMember = (memberKey: string, toNsId: string | null) => {
    const target = members.find((m) => topologyMemberKey(m.member) === memberKey);
    if (!target) return;
    if (toNsId === DIRECT_NAMESPACE_ID && !namespaces.some((item) => item.id === toNsId)) namespaces.push(directSpace());
    const keys = new Set([memberKey, ...(target.linked ?? []).map(topologyMemberKey)]);
    members = members.map((m) => (keys.has(topologyMemberKey(m.member)) ? { ...m, namespaceId: toNsId } : m));
  };

  for (const change of changes) {
    switch (change.op) {
      case 'bind':
        moveMember(topologyMemberKey(change.member), change.namespaceId);
        break;
      case 'assign': {
        if (change.direct) {
          moveMember(topologyMemberKey(change.member), DIRECT_NAMESPACE_ID);
        } else if (change.nodeId === null) {
          moveMember(topologyMemberKey(change.member), null);
        } else {
          let ns = namespaces.find((item) => item.nodeId === change.nodeId);
          if (!ns) {
            const node = nodes.find((n) => n.id === change.nodeId);
            ns = {
              id: `auto-${change.nodeId}`,
              name: node?.name ?? change.nodeId,
              nodeId: change.nodeId,
              state: node?.state === 'failed' ? 'blocked' : 'ok',
              ...(node?.exit ? { exit: node.exit } : {}),
            };
            namespaces.push(ns);
          }
          moveMember(topologyMemberKey(change.member), ns.id);
        }
        break;
      }
      case 'namespace.create':
        namespaces.push({
          id: change.id,
          name: change.name,
          nodeId: change.nodeId ?? null,
          state: change.nodeId ? 'ok' : 'idle',
        });
        break;
      case 'namespace.rename':
        namespaces = namespaces.map((ns) => (ns.id === change.id ? { ...ns, name: change.name } : ns));
        break;
      case 'namespace.remove':
        namespaces = namespaces.filter((ns) => ns.id !== change.id);
        members = members.map((m) => (m.namespaceId === change.id ? { ...m, namespaceId: null } : m));
        break;
      case 'namespace.node': {
        const node = change.nodeId ? nodes.find((n) => n.id === change.nodeId) : undefined;
        namespaces = namespaces.map((ns) => (ns.id === change.id
          ? {
            ...ns,
            nodeId: change.nodeId,
            state: !change.nodeId ? 'idle' : node?.state === 'failed' ? 'blocked' : 'ok',
            reason: !change.nodeId ? undefined : node?.error,
            exit: node?.exit,
          }
          : ns));
        break;
      }
      case 'node.add':
        nodes.push({
          id: change.id,
          name: change.name?.trim() || `节点 ${nodes.length + 1}`,
          protocol: 'vless',
          address: `added-${nodes.length + 1}.example.net:443`,
          source: 'manual',
          state: 'unknown',
        });
        break;
      case 'node.rename':
        nodes = nodes.map((n) => (n.id === change.id ? { ...n, name: change.name } : n));
        break;
      case 'node.remove':
        nodes = nodes.filter((n) => n.id !== change.id);
        namespaces = namespaces.map((ns) => (ns.nodeId === change.id
          ? { ...ns, nodeId: change.replaceWith ?? null, state: change.replaceWith ? 'ok' : 'blocked' }
          : ns));
        break;
      case 'subscription.remove': {
        const removedIds = new Set(nodes.filter((n) => n.subscriptionId === change.id).map((n) => n.id));
        subscriptions = subscriptions.filter((s) => s.id !== change.id);
        nodes = nodes.filter((n) => n.subscriptionId !== change.id);
        namespaces = namespaces.map((ns) => (ns.nodeId && removedIds.has(ns.nodeId)
          ? { ...ns, nodeId: change.replaceWith ?? null, state: change.replaceWith ? 'ok' : 'blocked' }
          : ns));
        break;
      }
      case 'subscription.add':
      case 'subscription.refresh':
      case 'legacy.import':
        break;
    }
  }

  return {
    ...view,
    version: view.version + 1,
    namespaces: namespaces.filter((ns) => ns.kind !== 'direct' || members.some((m) => m.namespaceId === ns.id)),
    nodes,
    subscriptions,
    members,
  };
}

export function topologyFetch(url: string, init?: RequestInit): Promise<Response> | undefined {
  if (url === '/api/vm-policy') {
    if (init?.method === 'PUT') policy = JSON.parse(String(init.body));
    return Promise.resolve(Response.json({ ...policy, activeUses: 0 }));
  }
  if (!url.includes('/api/engine/topology') && !url.includes('/api/engine/vm')) return undefined;
  return handleTopologyFetch(url, init);
}

async function handleTopologyFetch(url: string, init?: RequestInit): Promise<Response> {
  if (topologyCase === 'loading') return new Promise<Response>(() => {});
  if (topologyCase === '404') {
    return json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
  }
  if (topologyCase === 'err') {
    return json({ error: { code: 'INTERNAL', message: '服务暂不可用', retryable: true } }, 503);
  }

  if (url.includes(TOPOLOGY_ROUTES.preview) && init?.method === 'POST') {
    const req = JSON.parse(String(init.body ?? '{}')) as TopologyRequest;
    if (req.changes.some((c) => c.op.startsWith('namespace.') && 'id' in c && c.id === DIRECT_NAMESPACE_ID)) {
      return json({ error: { code: 'INVALID', message: '直连是内置出口，不能修改' } }, 400);
    }
    return json(buildImpact(stateView, req));
  }

  if (url.includes(TOPOLOGY_ROUTES.apply) && init?.method === 'POST') {
    const req = JSON.parse(String(init.body ?? '{}')) as TopologyApply;
    stateView = applyChanges(stateView, req.changes);
    return json(stateView);
  }

  if (url.includes(TOPOLOGY_ROUTES.test) && init?.method === 'POST') {
    const { nodeId } = JSON.parse(String(init.body ?? '{}')) as { nodeId: string };
    await wait(600);
    const latencyMs = 45 + Math.floor(Math.random() * 240);
    const updated = stateView.nodes.find((n) => n.id === nodeId);
    if (!updated) return json({ error: { code: 'NOT_FOUND', message: '节点不存在' } }, 404);
    const nextNode: TopologyNode = {
      ...updated,
      state: 'ok',
      latencyMs,
      error: undefined,
      checkedAt: Date.now(),
      exit: updated.exit ?? { ip: '203.0.113.55', country: updated.region ?? 'JP', checkedAt: Date.now() },
    };
    stateView = {
      ...stateView,
      nodes: stateView.nodes.map((n) => (n.id === nodeId ? nextNode : n)),
    };
    return json(nextNode);
  }

  if (url.includes(TOPOLOGY_ROUTES.vm) && init?.method === 'POST') {
    const { action } = JSON.parse(String(init.body ?? '{}')) as { action: 'install' | 'start' | 'stop' };
    if (vmTimer) {
      clearTimeout(vmTimer);
      vmTimer = undefined;
    }
    if (action === 'stop') {
      await wait(1000);
      const stopped: EngineVmStatus = {
        kind: 'wsl2',
        state: 'stopped',
        version: '1.0.0',
        diskBytes: 2.1e9,
      };
      stateView = { ...stateView, vm: stopped };
      return json(stopped);
    }
    const starting: EngineVmStatus = {
      kind: 'wsl2',
      state: 'starting',
      progress: 0.35,
    };
    stateView = { ...stateView, vm: starting };
    vmTimer = setTimeout(() => {
      vmTimer = undefined;
      stateView = {
        ...stateView,
        vm: { kind: 'wsl2', state: 'running', version: '1.0.0', diskBytes: 2.1e9, memoryBytes: 6.4e8 },
      };
    }, 1200);
    return json(starting);
  }

  return json(stateView);
}
