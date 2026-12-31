import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { bindDriver } from '../../../../engine-host/host.js';
import { isolatedAccountsRoot } from '../../accounts/isolated.js';
import { GuestStore, type GuestRequest } from '../../accounts/guestStore.js';
import { CodeBuddyAccounts } from '../../accounts/codebuddy.js';
import { credFileIn } from '../../accounts/codebuddy-env.js';
import { StateStore } from '../../workspaces.js';
import { memoryLink, syntheticVm, waitFor } from '../../vm/testkit.js';
import * as localCli from '../../delegate/codebuddy.js';
import { FakeCli } from '../adapters/acp/fake.js';
import { withSandboxIO } from '../../vm/client.js';
import { connectSandbox } from '../runtime/sandbox.js';
import { RuntimeGate } from '../runtime/gate.js';
import { createResourceResolver } from '../resources/application.js';
import { fault, type EngineSession, type GuestInstall } from '../contract.js';
import { createLocalDualRuntime } from './assemble.js';
import { createAppTools } from './appTools.js';

it.each([[false, false], [true, false], [true, true]])('CodeBuddy 主会话在虚拟机=%s，跨位置委派，版本不符=%s', async (parentVm, mismatch) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-buddy-wire-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  const guard = await syntheticVm('codebuddy');
  const store = new StateStore(path.join(tmp, 'state.json'));
  const guest = new FakeCli('codebuddy'), host = new FakeCli('codebuddy');
  const dir = path.join(isolatedAccountsRoot('codebuddy'), 'guest001');
  const ref = (vm: boolean) => ({ machine: 'local', type: 'codebuddy', accountId: vm ? 'guest001' : 'local001' });
  for (const vm of [true, false]) {
    if (vm) {
      const repository = new GuestStore(store.accountDb, 'legacy', (async () => ({ ok: true, result: { generation: 1, state: 'committed', txId: 'test' } })) as GuestRequest);
      await (await repository.begin(ref(true).accountId, 'codebuddy')).commit({ label: 'VM', identityHash: 'b'.repeat(64) });
      continue;
    }
    const home = host.home;
    const file = credFileIn(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ account: { uid: 'test' }, auth: { accessToken: 'fake' } }));
    store.accountDb.write([{ op: 'add', family: 'codebuddy', place: vm ? 'vm' : 'host', vmId: vm ? 'legacy' : undefined, directoryPlace: vm ? 'vm' : 'host',
      account: { id: ref(vm).accountId, dir: home, label: '', createdAt: 1 } }]);
  }
  vi.spyOn(localCli, 'resolveCodeBuddyInfo').mockReturnValue({ execPath: 'fake-host', rawPath: 'fake-host', installKind: 'npm' });
  const acc = new CodeBuddyAccounts({ store, resolveCodeBuddy: () => 'fake-host', localCredFile: () => path.join(tmp, 'missing') });
  let running = true, blocked = false, leases = 0;
  const methods: string[] = [];
  guest.intercept = m => { methods.push(m.method); return false; };
  const runtime = createLocalDualRuntime({ database: path.join(tmp, 'test.db'), accounts: {} as never, codexAccounts: {} as never,
    createAppTools: o => ({ ...createAppTools(o), resources: createResourceResolver(() => ({ configDir: tmp, policy: {}, definitions: [], prompt: () => '' })) }),
    codebuddy: { accounts: acc, install: async () => ({ kind: 'npm', package: '@tencent-ai/codebuddy-code', bin: 'codebuddy', version: '2.191.3' }) },
    installed: () => ({ available: true }),
    routing: { machine: 'local', gate: new RuntimeGate(),
      bindings: { namespaceOf: () => null, onChange: () => () => {}, info: () => ({ mode: 'direct', placement: 'vm', state: blocked ? 'fault' : 'ok' }) },
      route: { routeOf: r => r.accountId === 'guest001' ? { place: 'vm', via: 'direct' } : { place: 'host' }, onChange: () => () => {} },
      sandbox: { paths: { toGuest: () => '/project', toHost: () => tmp }, skillApi: () => 'http://127.0.0.1:23456',
        connect: withSandboxIO(connectSandbox, { acquire: async () => { throw new Error('缺少运行租约'); } }),
        vmUse: { async acquire(_, o) {
          if (!running && !o.start) throw fault('vm_not_running', '已停止');
          running = true; leases++;
          return { release() { leases--; } };
        } }, network: { async ensure() { return { netns: 'test' }; } },
        host: { async open(o) {
          expect(o.skillPort).toBeUndefined();
          expect(o.site.isolatedRoot).toBeUndefined();
          expect(o.site.guestAccount).toEqual({ engine: 'codebuddy', accountId: 'guest001' });
          if (!guest.requests.length) expect(o.startVm).toBe(false);
          expect(o.site.mounts).toEqual([{ host: path.join(dir, '.codebuddy/projects'), guest: '/home/self/.codebuddy/projects', mode: 'rw', create: true }]);
          const { a, b } = memoryLink();
          const driver = await guest.adapter.createDriver({ ...guest.ctx, platform: 'linux', cli: { command: 'guest-cli', version: '2.191.3' } });
          const dispose = await bindDriver(b, driver);
          b.handle('driver.init', async raw => {
            if ((raw as { install: GuestInstall }).install.version !== (mismatch ? '1' : '2.191.3')) throw fault('CONFLICT', '驱动与安装信息不一致');
          });
          b.handle('vm.fetch', async () => ({ status: 204, headers: [], body: false }));
          b.handle('driver.dispose', dispose);
          return { link: a, mount: async () => {}, close: async () => a.close() };
        } },
      },
    },
  });
  runtime.registry.options.spawnFor = () => host.ctx.spawn;
  onTestFinished(async () => {
    try { await runtime.dispose(); } finally {
      acc.dispose(); await guard.dispose(); vi.restoreAllMocks(); vi.unstubAllEnvs();
      guest.cleanup(); host.cleanup(); await store.idle(); store.closeAccounts();
      if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-')) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const engine = await runtime.registry.get('codebuddy');
  const account = ref(true);
  if (mismatch) {
    await expect(engine.models({ account })).rejects.toThrow('安装信息不一致');
    expect(host.children).toHaveLength(0);
    expect(leases).toBe(0);
    return;
  }
  if (parentVm) {
    const site = await engine.adapter.site(account.accountId, 'sandbox');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    const resolveSite = vi.spyOn(engine.adapter, 'site').mockResolvedValueOnce({ ...site, isolatedRoot: outside });
    await expect(runtime.open({ engine: 'codebuddy', accountId: account.accountId, onNativeId() {},
      init: { sessionId: 'bad-root', cwd: tmp, config: { model: 'one' }, isNew: true,
        account: { id: account.accountId, dir: outside } } as never,
    })).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
    expect(resolveSite).toHaveBeenCalledWith(account.accountId, 'sandbox');
    resolveSite.mockRestore();
    expect(guest.children).toHaveLength(0);
    expect(host.children).toHaveLength(0);
  }
  const io = runtime.registry.placement;
  const url = 'https://example.invalid/status';
  await expect(io.vmFetch(ref(false), url)).rejects.toThrow();
  expect((await io.vmFetch(account, url)).status).toBe(204);
  expect(leases).toBe(0);
  const models = await engine.models({ account });
  expect(models.map(m => m.id)).toContain('one');
  running = false;
  expect(await engine.models({ account, fresh: true })).toEqual(models);
  await expect(io.vmFetch(account, url)).rejects.toMatchObject({ code: 'vm_not_running' });
  await expect(io.vmProbe(account, 'codebuddy', ['--acp'])).rejects.toMatchObject({ code: 'vm_not_running' });
  expect(leases).toBe(0);
  expect(running).toBe(false);
  running = true;
  const send = (s: EngineSession, messageId: string) => s.send({ messageId, content: [{ type: 'text', text: 'test' }] });
  const parent = await engine.open({ account: ref(parentVm), cwd: tmp, model: 'one' });
  await send(parent, 'first');
  const child = await engine.open({ account: ref(!parentVm), cwd: tmp, model: 'one', kind: 'delegate', parent: { sessionId: parent.sessionId } });
  await send(child, 'child');
  await waitFor(() => guest.requests.length === 1 && host.requests.length === 1);
  const session = parentVm ? parent : child;
  await session.close({ drain: true });
  guest.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await send(session, 'resume');
  await waitFor(() => guest.requests.length === 2);
  expect(methods.some(m => ['session/load', 'session/resume'].includes(m))).toBe(true);
  expect(await session.interrupt()).toBe(true);
  guest.gate('hold').release();
  await session.close({ drain: true });
  await runtime.registry.placement.releaseAccount(account);
  await send(session, 'after-idle');
  await waitFor(() => guest.requests.length === 3);
  await session.close({ drain: true });
  blocked = true;
  await expect(engine.models({ account, fresh: true })).rejects.toThrow();
  expect(guest.children.every(p => p.command === 'guest-cli')).toBe(true);
  expect(host.requests).toHaveLength(1);
  expect(guard.hostIO).toEqual([]);
  expect(leases).toBe(0);
});
