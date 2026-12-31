import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { vmAccountRoot } from './isolated.js';
import { createGuestDriver } from './guestTestDriver.js';
import { guestSessionRoot } from './guestSessions.js';
import { createHash } from 'node:crypto';
import { DshAccounts, type DshFetch } from './dsh.js';
import { DSH_CRED_FILE, hashDshApiKey, renderApiKeyCredentials, writeDshAccountMeta } from './dsh-status.js';

import { MAIN_ENGINES } from '@cosyee/shared';
import { bindDriver } from '../../../engine-host/host.js';
import { memoryLink, syntheticVm, waitFor } from '../vm/testkit.js';
import { createLocalDualRuntime } from '../engine/host/assemble.js';
import { createAppTools } from '../engine/host/appTools.js';
import { withSandboxIO } from '../vm/client.js';
import { connectSandbox } from '../engine/runtime/sandbox.js';
import { RuntimeGate } from '../engine/runtime/gate.js';
import { createResourceResolver } from '../engine/resources/application.js';
import { createRouteResolver } from './route.js';
import { FakeCli } from '../engine/adapters/acp/fake.js';
import { ToolBridge } from '../engine/adapters/acp/resources.js';
import { fault, type DriverStart, type EngineSession } from '../engine/contract.js';
import * as localCli from '../delegate/dsh.js';

function bind(acc: DshAccounts) {
  acc.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
}

async function fixture(baseUrl: string | null = null) {
  expect(MAIN_ENGINES.dsh.vm).toBe(true);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dsh-placement-'));
  const old = process.env.COSYEE_HOME;
  process.env.COSYEE_HOME = tmp;
  const store = new StateStore(path.join(tmp, 'state.json'));
  onTestFinished(async () => {
    await store.idle(); store.closeAccounts();
    if (old === undefined) delete process.env.COSYEE_HOME; else process.env.COSYEE_HOME = old;
    if (path.dirname(tmp) === os.tmpdir() && path.basename(tmp).startsWith('cosyee-')) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  const key = { family: 'dsh', id: 'guest001' } as const;
  const home = path.join(tmp, 'local001');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, DSH_CRED_FILE), renderApiKeyCredentials('fixture'));
  writeDshAccountMeta(home, { method: 'apiKey', baseUrl });
  store.accountDb.write([{ op: 'add', family: 'dsh', place: 'host', account: { id: 'local001', dir: home,
    label: 'host', createdAt: 1, identityHash: hashDshApiKey(baseUrl ? 'fixture@' + baseUrl : 'fixture') } }]);
  await store.accountDb.directoriesReady();
  const driver = createGuestDriver(store.accountDb);
  const publish = async () => {
    const tx = await driver.store.begin(key.id, 'dsh');
    await tx.commit({ label: 'vm', identityHash: createHash('sha256').update(baseUrl ?? '').digest('hex'),
      api: { kind: 'api', authType: 'apiKey', origin: baseUrl ?? undefined } });
  };
  await publish();
  const row = store.accountDb.get(key)!;
  expect(row).toMatchObject({ dir: null, guest: { generation: 1 } });
  const dir = guestSessionRoot(row.guest!);
  return { store, tmp, key, dir, publish };
}

const balance = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8' }] };
const sample = { loggedIn: true, balance };

it.each(['成功', '失败'])('客体重登使上一代迟到的%s失效', async result => {
  const { store, key, publish } = await fixture();
  const guestQuota = vi.fn(async () => {
    await publish();
    if (result === '失败') throw fault('INTERNAL', '断网');
    return sample;
  });
  const acc = new DshAccounts({ store, vmRunning: () => true, guestQuota });
  onTestFinished(() => acc.dispose());
  const refreshed = await acc.refreshSnapshot(key.id, 1, new AbortController().signal);
  expect(guestQuota).toHaveBeenCalledOnce();
  expect(store.accountDb.get(key)?.guest?.generation).toBe(2);
  expect(store.accountDb.get(key)?.observation?.quota.value).toBeFalsy();
  expect(refreshed).toBe(false);
});

it('余额请求期间移除账号，旧账号的结果不能写回', async () => {
  const { store, key } = await fixture();
  const acc = new DshAccounts({ store, vmRunning: () => true, guestQuota: async () => {
    store.accountDb.write([{ op: 'remove', key, at: Date.now() }]);
    return sample;
  } });
  onTestFinished(() => acc.dispose());
  expect(await acc.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(false);
  expect(store.accountDb.get(key)?.observation?.quota.value).toBeFalsy();
});

it('旧虚拟机即使有凭据也不能播种登录、探测或运行', async () => {
  const { store } = await fixture();
  const id = 'legacy01', key = { family: 'dsh', id } as const, dir = path.join(vmAccountRoot('dsh'), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, DSH_CRED_FILE), renderApiKeyCredentials('old'));
  store.accountDb.write([{ op: 'add', family: 'dsh', place: 'vm', vmId: 'legacy', directoryPlace: 'vm',
    account: { id, dir, label: 'old', createdAt: 2 } }]);
  const fetch = vi.fn<DshFetch>();
  const acc = new DshAccounts({ store, fetch, vmRunning: () => true });
  onTestFinished(() => acc.dispose());
  await acc.observeLocalLogin(id, 1, new AbortController().signal);
  expect(store.accountDb.get(key)?.observation).toBeFalsy();
  expect(acc.accountFor(id)).toBeNull();
  expect(await acc.probeDir(dir)).toEqual({ kind: 'error' });
  await expect(acc.testAccount(id)).rejects.toThrow('重新登录');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['loggedOut', 'relogin'])('虚拟机停机时不展示不再匹配的数据库余额：%s', async reason => {
  const { store, key, publish } = await fixture();
  let running = true;
  const acc = new DshAccounts({ store, guestQuota: async () => sample, vmRunning: () => running });
  onTestFinished(() => acc.dispose());
  expect(await acc.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(true);
  const quota = () => acc['listState'](acc['find'](key.id)!).quota;
  expect(quota()?.wallets[0].total).toBe(8);
  if (reason === 'relogin') await publish();
  else store.accountDb.write([{ op: 'observe', key, generation: 1, value: { at: Date.now()+1, login: { status: 'loggedOut' } } }]);
  running = false;
  expect(quota()).toBeNull();
});

it.each(['超时', '断网', '正文中断', '重启后断网'])('虚拟机运行中%s：列表失败保留余额，60 秒后才重试', async reason => {
  const { store, key } = await fixture();
  let now = Date.now()+100;
  const guestQuota = vi.fn(async () => sample);
  const deps = { store, now: () => now, resolveDsh: () => null, vmRunning: () => true, guestQuota };
  let acc = new DshAccounts(deps);
  onTestFinished(() => acc.dispose());
  expect(await acc.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(true);
  if (reason === '重启后断网') { acc.dispose(); acc = new DshAccounts(deps); }
  bind(acc);
  const refresh = vi.spyOn(acc, 'triggerRefresh');
  now += 90000;
  guestQuota.mockRejectedValueOnce(Error(reason));
  acc.list();
  await refresh.mock.results[0].value;
  expect(acc['listState'](acc['find'](key.id)!).quota?.wallets[0].total).toBe(8);
  now += 59999; acc.list();
  expect(guestQuota).toHaveBeenCalledTimes(2);
  now++; acc.list();
  await refresh.mock.results[1].value;
  expect(guestQuota).toHaveBeenCalledTimes(3);
  expect(store.accountDb.get(key)?.observation?.quota.status).toBe('ok');
});

it.each([true, false])('本机安装=%s：停机不探测、不启动、重启管理器保留余额', async installed => {
  const { store, key } = await fixture();
  let running = true;
  const guestQuota = vi.fn(async () => sample), fetch = vi.fn<DshFetch>();
  const deps = { store, resolveDsh: () => installed ? 'mock' : null, guestQuota, fetch, vmRunning: () => running };
  const acc = new DshAccounts(deps);
  onTestFinished(() => acc.dispose());
  expect(await acc.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(true);
  const old = store.accountDb.get(key)?.observation;
  running = false;
  await expect(acc.testAccount(key.id)).rejects.toThrow('虚拟机未运行');
  await expect(acc.refreshSnapshot(key.id, 1, new AbortController().signal)).rejects.toThrow('虚拟机未运行');
  const restarted = new DshAccounts(deps);
  onTestFinished(() => restarted.dispose());
  expect(restarted.list().list.map(a => a.id).sort()).toEqual(installed ? [key.id, 'local001'] : [key.id]);
  expect(restarted['listState'](restarted['find'](key.id)!).quota?.wallets[0].total).toBe(8);
  expect(store.accountDb.get(key)?.observation).toEqual(old);
  expect(guestQuota).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it('自定义接口不请求官方余额', async () => {
  const { store, key } = await fixture('https://custom.invalid');
  const fetch = vi.fn<DshFetch>(), guestQuota = vi.fn(async () => sample);
  const acc = new DshAccounts({ store, fetch, vmRunning: () => true, guestQuota });
  onTestFinished(() => acc.dispose());
  bind(acc);
  await acc.triggerRefresh(key.id);
  expect(acc.accountFor(key.id)?.guest).toEqual(store.accountDb.get(key)?.guest);
  expect(guestQuota).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['guest001', 'local001'])('列表与账本只读账号库，列表和轮末共用采集入口：%s', async id => {
  const { store } = await fixture();
  const key = { family: 'dsh', id } as const;
  const fetch = vi.fn(async () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8' }] }));
  const now = Date.now() + 100;
  const guestQuota = vi.fn(async () => sample);
  const acc = new DshAccounts({ store, resolveDsh: () => 'mock', vmRunning: () => true, guestQuota, fetch, now: () => now });
  onTestFinished(() => acc.dispose());
  const queued: string[] = [];
  acc.bindQuotaRunner(async (target, generation, manual, run) => {
    queued.push(target);
    expect([generation, manual]).toEqual([1, false]);
    return run(new AbortController().signal);
  });
  await acc.triggerRefresh(id);
  const list = () => acc['listState'](acc['find'](id)!).quota;
  expect(list()?.wallets[0].total).toBe(8);
  const quota = { available: true, fetchedAt: now + 10, wallets: [{ currency: 'CNY', total: 4, granted: 0, toppedUp: 4 }] };
  store.accountDb.write([{ op: 'observe', key, generation: 1, value: { at: now + 10, quota } }]);
  expect(list()).toEqual(quota);
  expect(store.accountDb.get(key)?.observation?.quota.value).toEqual(quota);
  expect(fetch).toHaveBeenCalledTimes(id === 'local001' ? 1 : 0);
  expect(guestQuota).toHaveBeenCalledTimes(id === 'guest001' ? 1 : 0);
  acc.refreshAfterRun(id);
  expect(queued).toEqual([id, id]);
});

it.each(['停机', '停机后立即开机', '连接断开后立即开机', '主动取消'])('虚拟机探测途中%s：不写失败，下一次列表立即重试', async reason => {
  const { store, key } = await fixture();
  let running = true;
  const controller = new AbortController();
  const guest = vi.fn(async () => sample);
  guest.mockImplementationOnce(async () => {
    if (reason === '主动取消') controller.abort();
    else running = false;
    if (reason.endsWith('后立即开机')) {
      running = true;
      throw fault(reason.startsWith('连接') ? 'TRANSPORT_LOST' : 'vm_not_running', '停机');
    }
    throw fault('CANCELLED', '中断');
  });
  const acc = new DshAccounts({ store, resolveDsh: () => null, vmRunning: () => running, guestQuota: guest });
  onTestFinished(() => acc.dispose());
  const before = store.accountDb.get(key)?.observation;
  expect(await acc.refreshSnapshot(key.id, 1, controller.signal)).toBe(false);
  expect(store.accountDb.get(key)?.observation).toEqual(before);
  running = true;
  bind(acc);
  const refresh = vi.spyOn(acc, 'triggerRefresh');
  acc.list();
  expect(guest).toHaveBeenCalledTimes(2);
  await refresh.mock.results[0].value;
  expect(store.accountDb.get(key)?.observation?.quota.status).toBe('ok');
});

it.each([[true, true], [true, false], [false, false]])('真实装配跨位置：主会话在虚拟机=%s，客体 Node 过旧=%s', async (parentVm, outdated) => {
  const { store, tmp, key, dir } = await fixture();
  const guard = await syntheticVm('dsh');
  const host = new FakeCli('dsh'), guest = new FakeCli('dsh');
  if (outdated) guest.version = 'v20.1.0';
  vi.spyOn(localCli, 'resolveDshInfo').mockReturnValue({ binJs: 'fake', rawPath: 'fake', installKind: 'npm' });
  vi.spyOn(localCli, 'resolveDshNodeDetailed').mockReturnValue({ node: 'fake-node', ok: true, error: null });
  vi.spyOn(localCli, 'readDshVersion').mockReturnValue('0.3.0-rc.3');
  vi.spyOn(ToolBridge.prototype, 'listen').mockResolvedValue();
  const ref = (vm: boolean) => ({ machine: 'local', type: 'dsh', accountId: vm ? key.id : 'local001' });
  let running = true, blocked = false, reads = 0;
  const bindings = { namespaceOf: (r: { accountId: string }) => r.accountId === key.id ? 'direct' : null,
    info: () => ({ mode: 'direct', placement: 'vm', state: blocked ? 'fault' : 'ok' } as const), onChange: () => () => {} };
  const starts: DriverStart[] = [];
  const acc = new DshAccounts({ store, resolveDsh: () => 'fake', vmRunning: () => running,
    guestQuota: async accountId => { expect(accountId).toBe(key.id); reads++; return sample; } });
  const runtime = createLocalDualRuntime({ database: path.join(tmp, 'test.db'), accounts: {} as never, codexAccounts: {} as never,
    dsh: { accounts: acc, install: guest.options.install }, installed: () => ({ available: true }),
    createAppTools: o => ({ ...createAppTools(o), resources: createResourceResolver(() => ({ configDir: tmp, policy: {}, definitions: [], prompt: () => '' })) }),
    routing: { machine: 'local', gate: new RuntimeGate(), bindings,
      route: createRouteResolver({ placeOf: r => r.accountId === key.id ? 'vm' : 'host', bindings }),
      sandbox: { connect: (...args) => withSandboxIO(connectSandbox, args[4]!)(...args), paths: { toGuest: () => '/project', toHost: () => tmp },
        vmUse: { async acquire(_, o) {
          if (!running && !o.start) throw fault('vm_not_running', '已停止');
          running = true;
          return { release() {} };
        } }, network: { async ensure() { if (blocked) throw fault('ENGINE_UNAVAILABLE', '出口断开'); return { netns: 'test' }; } },
        host: { async open(o) {
          expect(o.site.guestAccount).toMatchObject({ accountId: key.id });
          expect(o.site.mounts).toEqual([{ host: path.join(dir, 'sessions'), guest: '/home/self/.dsh/sessions', mode: 'rw', create: true }]);
          expect(o.startVm).toBe(false);
          const { a, b } = memoryLink();
          const driver = await guest.adapter.createDriver({ ...guest.ctx, cli: { command: 'guest-cli' } });
          // 只在模拟客体文件系统一端将挂载点映射回测试目录，启动环境仍是客体路径。
          const start = driver.start.bind(driver), models = driver.models.bind(driver);
          driver.models = (account, opts) => models({ ...account, home: dir }, opts);
          driver.start = (spec, emit) => {
            starts.push(spec);
            return start({ ...spec, account: { ...spec.account, home: dir } }, emit);
          };
          const dispose = await bindDriver(b, driver);
          b.handle('driver.init', async () => {});
          b.handle('driver.dispose', dispose);
          return { link: a, mount: async () => {}, close: async () => a.close() };
        } },
      },
    },
  });
  runtime.registry.options.spawnFor = () => host.ctx.spawn;
  onTestFinished(async () => {
    try { await runtime.dispose(); } finally { acc.dispose(); await guard.dispose(); vi.restoreAllMocks(); guest.cleanup(); host.cleanup(); }
  });
  const engine = await runtime.registry.get('dsh');
  const account = ref(true);
  if (outdated) {
    await expect(engine.models({ account })).rejects.toThrow(/Node/);
    expect(host.children).toHaveLength(0);
    expect(guard.hostIO).toEqual([]);
    return;
  }
  const models = await engine.models({ account });
  expect(models.map(m => m.id)).toContain('one');
  running = false;
  expect(await engine.models({ account, fresh: true })).toEqual(models);
  expect(running).toBe(false);
  running = true;
  const send = (s: EngineSession, messageId: string) => s.send({ messageId, content: [{ type: 'text', text: 'test' }] });
  const parent = await engine.open({ account: ref(parentVm), cwd: tmp, model: 'one' });
  await send(parent, 'parent');
  const child = await engine.open({ account: ref(!parentVm), cwd: tmp, model: 'one', kind: 'delegate', parent: { sessionId: parent.sessionId } });
  await send(child, 'child');
  await waitFor(() => guest.requests.length === 1 && host.requests.length === 1);
  const session = parentVm ? parent : child;
  expect(starts[0].cwd).toBe('/project');
  expect(starts[0].account.home).toBe('/home/self/.dsh');
  expect(starts[0].account.env).toEqual({ DSH_HOME: '/home/self/.dsh', DSH_AGENTS_HOME: '/home/self/.dsh/agents', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'danger-full-access' });
  await session.close({ drain: true });
  guest.scripts.push([{ kind: 'gate', id: 'hold' }]);
  await send(session, 'resume');
  await waitFor(() => guest.requests.length === 2);
  expect(starts[1].native).toBeTruthy();
  expect(await session.interrupt()).toBe(true);
  guest.gate('hold').release();
  await session.close({ drain: true });
  await send(session, 'after-idle');
  await waitFor(() => guest.requests.length === 3);
  await session.close({ drain: true });
  expect(starts).toHaveLength(3);
  bind(acc);
  await acc.triggerRefresh(key.id);
  expect(reads).toBe(1);
  expect(store.accountDb.get(key)?.observation?.quota.value).toMatchObject({ wallets: [{ total: 8 }] });
  blocked = true;
  await expect(engine.models({ account, fresh: true })).rejects.toThrow();
  expect(host.requests).toHaveLength(1);
  expect(guard.hostIO).toEqual([]);
});
