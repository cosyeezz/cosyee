import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { DIRECT_NAMESPACE_ID, type AccountRef } from '@cosyee/shared';
import { emptyFields } from '../accounts/account-migration.js';
import { AccountDatabase } from '../accounts/database.js';
import { RuntimePlacement } from '../engine/runtime/placement.js';
import { VM_SETTING } from '../engine/host/processPlacement.js';
import { openVmFleet } from '../engine/host/vmFleet.js';
import { VmRegistry, createInstanceHost, unregisterInstance } from '../vm/instances.js';
import { copyCachedAssets, registeredBasePath } from '../vm/wslTestSupport.js';
import { TopologyStore } from './store.js';
import type { VmHost } from '../engine/contract.js';
import { vmGateways } from './gateway.js';
import { runLab } from './fleetLab.js';
import { measureLatency } from './fleetLatency.js';

// 只在测试装配中将网关外侧放入独立的客体实验网络。不得更改 WSL 共享路由或接入公网探针。
vi.mock('./gateway.js', async importOriginal => {
  const real = await importOriginal<typeof import('./gateway.js')>();
  return { ...real, vmGateways: vi.fn(real.vmGateways) };
});

test.runIf(process.platform === 'win32' && process.env.COSYEE_TEST_FLEET === '1')(
  '真实测试发行版 A/B：SQLite 位置、同名线路、客体 TUN 与故障拒绝', async () => {
    const lab = await VmRegistry.createTestHome();
    const registry = await VmRegistry.open(lab.home);
    const db = new AccountDatabase({ file: join(lab.home, 'accounts.db'), legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null } });
    const rows = await Promise.all(['A', 'B'].map(name => registry.create(name)));
    const refs: AccountRef[] = [];
    const key = (ref: AccountRef) => ({ family: 'claude' as const, id: ref.accountId });
    const gateways = new Map<VmHost, ReturnType<typeof vmGateways>>();
    const real = await vi.importActual<typeof import('./gateway.js')>('./gateway.js');
    vi.mocked(vmGateways).mockImplementation((vm, lifecycle) => {
      const driver = real.vmGateways(vm, lifecycle);
      gateways.set(vm, driver);
      return driver;
    });
    try {
      for (const row of rows) {
        expect(row.distro).toBe(`cosyee-engine-test-${row.id}`);
        expect(registeredBasePath(row.distro)).toBe('');
        const home = registry.homeFor(row.id);
        const disk = join(home, row.distro);
        await mkdir(disk, { recursive: true });
        expect(copyCachedAssets(disk)).toBe(true);
        const lines = row.name === 'A' ? [1, 2] : [1];
        const bindings = [0, ...lines].map(i => {
          const accountId = `${row.name.toLowerCase()}vm${i}`;
          const ref = { machine: 'local', type: 'claude', accountId };
          refs.push(ref);
          db.write([{ op: 'add', family: 'claude', place: 'vm', vmId: row.id, directoryPlace: 'vm', account: { id: accountId, label: accountId,
            dir: join(lab.home, 'engine-isolated', accountId), createdAt: 1 } }]);
          expect(db.vmIdOf(key(ref))).toBe(row.id);
          return { kind: 'account' as const, type: ref.type, accountId, namespaceId: i ? `line${i}` : DIRECT_NAMESPACE_ID };
        });
        await new TopologyStore(home).write({ version: 1, subscriptions: [], bindings,
          nodes: lines.map(i => ({ id: `node${i}`, name: `出口${i}`, source: 'manual',
            proxy: { type: 'socks5', server: '127.0.0.1', port: 1080 + i, username: row.name, password: 'lab-' + i } })),
          namespaces: [{ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null },
            ...lines.map(i => ({ id: `line${i}`, name: `线路${i}`, nodeId: `node${i}` }))] });
      }
      const open = () => openVmFleet(lab.home, VM_SETTING, {
        places: { placeOf: ref => db.placeOf(key(ref)), vmIdOf: ref => db.vmIdOf(key(ref)) },
        accounts: async () => refs.filter(ref => db.get(key(ref))).map(ref => ({ ref, label: ref.accountId, groupLabel: ref.type, state: 'unknown', isDefault: false })),
      });
      const placement = await open();
      try {
        const runtime = new RuntimePlacement(placement.routing, () => { throw Error('no CLI'); }, () => { throw Error('no CLI'); });
        const machines = rows.map(row => {
          const unit = placement.fleet!.forVm(row.id);
          return { row, unit, driver: gateways.get(unit.vm)! };
        });
        const installs = await Promise.allSettled(machines.map(async ({ row, unit }) => {
          const off = unit.vm.onState(s => console.info(row.name, s.state, s.reason ?? ''));
          try {
            await unit.topology.lifecycle.start();
            const probe = await unit.vm.exec(['bash', '-ec', 'ip -4 route show default | cut -d" " -f1; node -v; test -z "${WSLENV-}${HTTP_PROXY-}${HTTPS_PROXY-}${ALL_PROXY-}${http_proxy-}${https_proxy-}${all_proxy-}"']);
            expect(probe.code, probe.stderr).toBe(0);
            console.info(row.name, 'ready', probe.stdout.trim());
          } finally { off(); }
        }));
        for (const result of installs) if (result.status === 'rejected') console.error('install', String(result.reason));
        expect(installs.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
        await runLab(machines, runtime, refs, randomUUID());
        const a = machines[0]!;
        const { netns } = await a.unit.topology.network.ensure(DIRECT_NAMESPACE_ID);
        await measureLatency(a.unit.vm, netns);
        const fleet = placement.fleet!;
        await fleet.action({ action: 'rename', id: a.row.id, name: 'renamed-A' });
        expect(fleet.forAccount(refs[0]!)).toBe(a.unit);
        await fleet.action({ action: 'stop', id: a.row.id });
        expect((await a.unit.vm.status()).state).toBe('stopped');
        expect((await machines[1]!.unit.vm.status()).state).toBe('running');
        await machines[1]!.unit.topology.lifecycle.sleep();
      } finally { await placement.close(); }
      const reopened = await open();
      try {
        const fleet = reopened.fleet!;
        const list = await fleet.list();
        for (const [index, row] of rows.entries()) {
          const view = list.find(x => x.id === row.id)!;
          expect(view.name).toBe(index ? 'B' : 'renamed-A');
          expect(view.manuallyStopped).toBe(!index);
          const { vm, topology } = fleet.forVm(row.id);
          await expect(topology.lifecycle.acquire({ kind: 'background', id: 'read' }, { start: false })).rejects.toThrow();
          expect((await vm.status()).state).toBe('stopped');
        }
        console.info('reopened: A manually stopped, B sleeping, no background wake');
      } finally { await reopened.close(); }
    } catch (error) {
      console.error('fleet stage:', error);
      throw error;
    } finally {
      db.close();
      const errors: unknown[] = [];
      for (const row of rows) try {
        await createInstanceHost(row, lab.home).stop();
        await unregisterInstance(row, lab.home);
        expect(registeredBasePath(row.distro)).toBe('');
        await registry.remove(row.id);
        console.info(row.name, 'unregistered');
      } catch (error) { console.error('cleanup', row.name, error); errors.push(error); }
      if (errors.length) { lab.release(); throw new AggregateError(errors, `测试磁盘保留：${lab.home}`); }
      const clean = await VmRegistry.open(lab.home);
      expect(clean.list()).toEqual([]);
      const replacement = await clean.create('B');
      expect(rows.some(r => r.id === replacement.id)).toBe(false);
      expect(registeredBasePath(replacement.distro)).toBe('');
      await clean.remove(replacement.id);
      expect((await VmRegistry.open(lab.home)).list()).toEqual([]);
      lab.release();
      await rm(lab.home, { recursive: true, maxRetries: 5 });
    }
  }, 1200000);
