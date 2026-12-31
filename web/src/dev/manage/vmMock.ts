import { TOPOLOGY_ROUTES, VM_INSTANCES_ROUTE, type EngineVmStatus, type VmInstanceView, type VmPolicyView } from '@cosyee/shared';
import { topologyFetch } from '../topologyMock';

/** 虚拟机预览数据。所有请求都在页面内应答，不会碰到正在运行的服务。 */
export function vmMock(scene = '', client?: import('./mock').MockManageClient) {
  const running: EngineVmStatus = { kind: 'wsl2', state: 'running', version: '1.0.0', diskBytes: 2.1e9, memoryBytes: 6.4e8 };
  const vm = (id: string, name: string, status: EngineVmStatus, accounts: VmInstanceView['accounts'] = []): VmInstanceView =>
    ({ id, name, distro: `demo-${id}`, directories: [], status, manuallyStopped: false, uses: [], accounts });
  let rows = scene === 'empty' ? [] : [
    vm('vm-dev', '开发环境', running, [{ type: 'claude', accountId: 'acc-claude-vm', name: '工作副号' }, { type: 'claude', accountId: 'acc-claude-err', name: '节点超时号' }]),
    vm('vm-test', '测试环境', { kind: 'wsl2', state: 'stopped', version: '1.0.0', diskBytes: 1.6e9 }),
  ];
  let policy: VmPolicyView = { idleMinutes: 10, resident: true, activeUses: 0 };
  const cli: Record<string, unknown> = {
    claude: { state: 'current', version: '2.1.4' }, codex: { state: 'old', version: '0.71.0', latest: '0.73.0' }, agy: { state: 'current', version: '1.8.2' },
  };
  return (url: URL, init?: RequestInit): Response | Promise<Response> | undefined => {
    const { pathname: path, searchParams: query } = url;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === VM_INSTANCES_ROUTE) {
      if (init?.method !== 'POST') return Response.json(rows);
      const row = rows.find(item => item.id === body.id);
      if (body.action === 'create') rows = [...rows, vm(`vm-${Date.now()}`, body.name, { kind: 'wsl2', state: 'missing' })];
      else if (body.action === 'delete') rows = rows.filter(item => item !== row);
      else if (row) rows = rows.map(item => item !== row ? item : {
        ...row,
        ...(body.action === 'rename' && { name: body.name }),
        ...(body.action === 'directories' && { directories: body.directories }),
        ...(['start', 'install', 'update'].includes(body.action) && { status: running, manuallyStopped: false }),
        ...(['stop', 'sleep'].includes(body.action) && { status: { ...row.status, state: 'stopped' as const }, manuallyStopped: body.action === 'stop' }),
      });
      return Response.json({ ok: true });
    }
    if (path === '/api/vm-policy') {
      if (init?.method === 'PUT') policy = { ...policy, ...body };
      return Response.json(policy);
    }
    if (path === '/api/vm-cli') {
      const type = query.get('type')!;
      if (init?.method === 'POST') cli[type] = { state: 'current', version: '1.0.0' };
      return Response.json(cli[type] ?? { state: 'missing' });
    }
    if (path.startsWith(TOPOLOGY_ROUTES.view) || path === TOPOLOGY_ROUTES.vm) {
      const result = topologyFetch(path, init);
      if (!client || !result || path !== TOPOLOGY_ROUTES.view) return result;
      return result.then(async response => {
        if (!response.ok) return response;
        const view = await response.json() as import('@cosyee/shared').TopologyView;
        const { nodes, subscriptions } = await client.getEnvironment();
        for (const ns of view.namespaces) {
          if (ns.nodeId === 'tokyo') ns.nodeId = 'node-jp';
          if (ns.nodeId === 'us') ns.nodeId = 'node-us';
        }
        return Response.json({ ...view, nodes, subscriptions });
      });
    }
  };
}
