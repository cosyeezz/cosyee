import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOPOLOGY_ROUTES, VM_INSTANCES_ROUTE, type VmInstanceView } from '@cosyee/shared';
import { expect, it, vi } from 'vitest';
import { StateStore } from '../../workspaces.js';
import { startServer } from '../../server.js';

const mocks = vi.hoisted(() => ({ unregister: vi.fn(), stop: vi.fn(), ensure: vi.fn() }));
vi.mock('../../vm/vm.js', async original => ({ ...await original<typeof import('../../vm/vm.js')>(),
  createVmHost: () => ({ status: async () => ({ kind: 'wsl2', state: 'stopped' }), paths: {},
    onState: () => () => {}, drain: async () => {}, ensure: mocks.ensure, stop: mocks.stop }), unregisterVm: mocks.unregister }));

it('强删整机先核对影响，清掉最后一个默认委派账号及隔离凭据，不动宿主目录', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cosyee-test-vm-delete-'));
  const stateFile = join(home, 'state.json');
  const id = 'testaccount01';
  const dir = join(home, 'engine-isolated', 'accounts', 'claude', id);
  const local = join(home, 'local-claude');
  const key = { family: 'claude' as const, id };
  vi.stubEnv('COSYEE_HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', local);
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'cosyee-engine-test-vm-delete');
  try {
    await mkdir(dir, { recursive: true });
    await mkdir(local);
    await writeFile(join(local, 'keep'), 'local');
    await writeFile(join(dir, 'credential'), 'synthetic');
    await writeFile(stateFile, '{}');
    const seed = new StateStore(stateFile);
    await seed.load();
    try {
      seed.accountDb.write([
        { op: 'add', family: key.family, account: { id, dir, label: '隔离测试', createdAt: 1 }, place: 'vm', vmId: 'legacy' },
        { op: 'active', ...key }, { op: 'delegate', group: 'claude', id },
      ]);
    } finally { seed.closeAccounts(); }
    const srv = await startServer({ port: 0, stateFile });
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const [vm] = await (await fetch(base + VM_INSTANCES_ROUTE)).json() as VmInstanceView[];
      expect(vm!.accounts).toEqual([{ accountId: id, type: 'claude', name: '隔离测试' }]);
      const change = { op: 'assign', member: { kind: 'account', accountId: id, type: 'claude' }, direct: true };
      expect((await post(TOPOLOGY_ROUTES.preview, { version: 0, changes: [change] })).status).toBe(403);
      const del = { id: 'legacy', action: 'delete' };
      expect((await post(TOPOLOGY_ROUTES.vm, { ...del, force: true, expected: { accounts: vm!.accounts, uses: vm!.uses } })).status).toBe(400);
      expect((await post(VM_INSTANCES_ROUTE, { ...del, force: true })).status).toBe(409);
      expect((await post(VM_INSTANCES_ROUTE, del)).status).toBe(409);
      expect((await post(VM_INSTANCES_ROUTE, { ...del, force: true, expected: { accounts: [], uses: [] } })).status).toBe(409);
      expect(mocks.stop).not.toHaveBeenCalled();
      expect(await readFile(join(dir, 'credential'), 'utf8')).toBe('synthetic');
      const response = await post(VM_INSTANCES_ROUTE, { ...del, force: true, expected: { accounts: vm!.accounts, uses: vm!.uses } });
      expect(await response.json()).toEqual({ ok: true });
      expect(mocks.unregister).toHaveBeenCalledOnce();
      expect(mocks.ensure).not.toHaveBeenCalled();
      expect(await (await fetch(base + VM_INSTANCES_ROUTE)).json()).toEqual([]);
      await expect(readFile(join(dir, 'credential'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(join(local, 'keep'), 'utf8')).toBe('local');
    } finally { await srv.stop(); }
    const reopened = new StateStore(stateFile);
    await reopened.load();
    try {
      expect(reopened.accountDb.get(key)).toBeUndefined();
      expect(reopened.accountDb.snapshot().delegateDefaults.claude).toBeUndefined();
    } finally { reopened.closeAccounts(); }
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
