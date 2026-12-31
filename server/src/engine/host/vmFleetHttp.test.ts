import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOPOLOGY_ROUTES as routes, VM_INSTANCES_ROUTE, type VmInstanceView } from '@cosyee/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startServer } from '../../server.js';

const mocks = vi.hoisted(() => {
  function host() {
    let running = false;
    return {
      paths: {}, onState: () => () => {}, drain: vi.fn(async () => {}),
      status: async () => ({ kind: 'wsl2', state: running ? 'running' : 'stopped' }),
      ensure: vi.fn(async () => { running = true; }),
      stop: vi.fn(async () => { running = false; }),
    };
  }
  return { root: host(), other: host(), unregister: vi.fn(async () => {}) };
});
vi.mock('../../vm/vm.js', async original => ({ ...await original<typeof import('../../vm/vm.js')>(),
  createVmHost: () => mocks.root, unregisterVm: vi.fn() }));
vi.mock('../../vm/instances.js', async original => ({ ...await original<typeof import('../../vm/instances.js')>(),
  createInstanceHost: () => mocks.other, unregisterInstance: mocks.unregister }));

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cosyee-fleet-http-'));
  await writeFile(join(home, 'state.json'), JSON.stringify({ features: { placement: 'direct' } }));
  vi.stubEnv('COSYEE_HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'cosyee-engine-test-fleet');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
});

it('实例管理仅限界面；按稳定标识隔离拓扑和启停，删除后不回落到原实例', async () => {
  const srv = await startServer({ port: 0, stateFile: join(home, 'state.json') });
  const base = `http://127.0.0.1:${srv.port}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const list = async (): Promise<VmInstanceView[]> => {
    const response = await fetch(base + VM_INSTANCES_ROUTE);
    expect(response.status).toBe(200);
    return response.json();
  };
  const action = async (body: unknown) => {
    const response = await post(VM_INSTANCES_ROUTE, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  };
  const view = async (id: string) => {
    const response = await fetch(`${base}${routes.view}?vmId=${id}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    for (const method of ['GET', 'POST']) {
      const response = await fetch(base + VM_INSTANCES_ROUTE, { method,
        headers: { 'x-cosyee-agent-token': srv.agentToken },
        body: method === 'POST' ? JSON.stringify({ id: 'legacy', action: 'start' }) : undefined });
      expect(response.status).toBe(403);
    }
    expect(await list()).toMatchObject([{ id: 'legacy' }]);
    expect((await post(VM_INSTANCES_ROUTE, { action: 'start' })).status).toBe(400);
    await action({ id: '', action: 'create', name: '第二台' });
    const rows = await list();
    expect(rows).toHaveLength(2);
    const { id } = rows.find(row => row.name === '第二台')!;
    expect(id).not.toBe('legacy');
    const query = `?vmId=${id}`;
    const request = { version: 0, changes: [{ op: 'namespace.create', id: 'only-second', name: '第二台专用' }] };
    const preview = await post(routes.preview + query, request);
    expect(preview.status).toBe(200);
    const { token } = await preview.json();
    expect((await post(routes.apply + query, { ...request, token })).status).toBe(200);
    await action({ id, action: 'rename', name: '新名称' });
    expect(await list()).toContainEqual(expect.objectContaining({ id, name: '新名称' }));
    expect(await view(id)).toMatchObject({ version: 1, namespaces: [{ id: 'only-second' }] });
    expect(await view('legacy')).toMatchObject({ version: 0, namespaces: [] });
    expect(mocks.other.ensure).not.toHaveBeenCalled();
    await action({ id, action: 'start' });
    expect(mocks.other.ensure).toHaveBeenCalledOnce();
    expect(await view(id)).toMatchObject({ vm: { state: 'running' } });
    await action({ id, action: 'sleep' });
    expect((await list()).find(row => row.id === id)?.manuallyStopped).toBe(false);
    await action({ id, action: 'start' });
    const expected = { accounts: [], uses: [] };
    await action({ id, action: 'stop', force: true, expected });
    expect((await list()).find(row => row.id === id)?.manuallyStopped).toBe(true);
    expect(mocks.other.stop).toHaveBeenCalledTimes(2);
    await action({ id, action: 'delete', force: true, expected });
    expect(mocks.unregister).toHaveBeenCalledOnce();
    expect(mocks.unregister).toHaveBeenCalledWith(expect.objectContaining({ id }), home);
    expect(await list()).toMatchObject([{ id: 'legacy' }]);
    expect((await fetch(base + routes.view + query)).status).toBe(400);
    expect(mocks.root.ensure).not.toHaveBeenCalled();
    expect(mocks.root.stop).not.toHaveBeenCalled();
  } finally { await srv.stop(); }
});
