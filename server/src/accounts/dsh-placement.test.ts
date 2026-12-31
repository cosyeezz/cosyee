import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { vmAccountRoot } from './isolated.js';
import { allocateStagingDir, hasStagingMarker, writeStagingMarker } from './loginStaging.js';
import { DshAccounts, type DshFetch } from './dsh.js';
import { DSH_CRED_FILE, computeDshIdentityHash, hashDshApiKey, renderAccountCredentials, renderApiKeyCredentials, writeDshAccountMeta } from './dsh-status.js';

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
  const dir = path.join(vmAccountRoot('dsh'), key.id);
  for (const place of ['host', 'vm'] as const) {
    const home = place === 'host' ? path.join(tmp, 'local001') : dir;
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, DSH_CRED_FILE), renderApiKeyCredentials('fixture'));
    writeDshAccountMeta(home, { method: 'apiKey', baseUrl });
    store.accountDb.write([{ op: 'add', family: 'dsh', place, ...(place === 'vm' && { vmId: 'legacy' }), account: { id: path.basename(home), dir: home, label: place, createdAt: 1,
      identityHash: hashDshApiKey(baseUrl ? 'fixture@' + baseUrl : 'fixture') } }]);
  }
  await store.accountDb.directoriesReady();
  return { store, tmp, key, dir };
}

it('启动只清理虚拟机根下遗留的登录暂存，保留进行中和已登记目录', async () => {
  const { store, tmp, dir } = await fixture();
  vi.stubEnv('COSYEE_DSH_ACCOUNTS_DIR', path.join(tmp, 'host'));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const stage = () => allocateStagingDir({ root: vmAccountRoot('dsh'), family: 'dsh', db: store.accountDb });
  const stale = stage(), active = stage();
  writeStagingMarker(dir, 'dsh');
  const acc = new DshAccounts({ store, resolveDsh: () => null, activeStagingDirs: () => new Set([active.dir]) });
  onTestFinished(() => acc.dispose());
  expect(hasStagingMarker(stale.dir)).toBe(true);
  acc.init();
  expect(fs.existsSync(stale.dir)).toBe(false);
  expect(hasStagingMarker(active.dir)).toBe(true);
  expect(hasStagingMarker(dir)).toBe(true);
  expect(fs.existsSync(path.join(dir, DSH_CRED_FILE))).toBe(true);
});

it('停机时即使隔离目录有凭据也不播种登录观测，启动后才写入', async () => {
  const { store, key } = await fixture();
  let running = false;
  const acc = new DshAccounts({ store, vmRunning: () => running });
  onTestFinished(() => acc.dispose());
  const observe = () => acc.observeLocalLogin(key.id, 1, new AbortController().signal);
  const revision = store.accountDb.revision;
  await observe();
  expect(store.accountDb.revision).toBe(revision);
  expect(store.accountDb.get(key)?.observation).toBeFalsy();
  running = true;
  await observe();
  expect(store.accountDb.get(key)?.observation?.login.status).toBe('loggedIn');
});

it.each(['成功', '失败'])('余额请求期间只换位置，迟到的%s不回写', async result => {
  const { store, key } = await fixture();
  const db = store.accountDb;
  db.write([{ op: 'patch', key: { family: 'dsh', id: 'local001' }, patch: { identityHash: hashDshApiKey('other') } }]);
  const before = db.get(key)!;
  const guest = vi.fn(async () => {
    db.setPlace(key, 'host');
    if (result === '失败') throw fault('INTERNAL', '断网');
    return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8' }] });
  });
  const acc = new DshAccounts({ store, vmRunning: () => true, vmFetch: guest });
  onTestFinished(() => acc.dispose());
  const refreshed = await acc.refreshSnapshot(key.id, before.generation, new AbortController().signal);
  expect(guest).toHaveBeenCalledOnce();
  expect(db.get(key)).toEqual({ ...before, place: 'host', vmId: undefined, directoryPlace: 'vm' });
  expect(db.placeOf(key)).toBeNull();
  expect(refreshed).toBe(false);
});

it('余额请求期间换用目标位置已有账号，旧账号的结果不能写回', async () => {
  const { store, key } = await fixture();
  const target = { family: 'dsh', id: 'local001' } as const;
  const writes = vi.spyOn(store.accountDb, 'write');
  onTestFinished(() => { writes.mockRestore(); });
  const acc = new DshAccounts({ store, vmRunning: () => true, vmFetch: async () => {
    store.accountDb.write([{ op: 'replaceMoved', from: key, to: target, at: Date.now() }]);
    return Response.json({ is_available: true, balance_infos: [] });
  } });
  onTestFinished(() => acc.dispose());
  expect(await acc.refreshSnapshot(key.id, 1, new AbortController().signal)).toBe(false);
  expect(store.accountDb.placeOf(key)).toBeUndefined();
  expect(writes.mock.calls.some(([changes]) => changes.some(c => c.op === 'observe'))).toBe(false);
  expect(store.accountDb.get(target)?.observation).toBeFalsy();
});

it('直接探测有官方密钥的虚拟机目录，缺少客体请求时不调用本机网络', async () => {
  const { store, dir } = await fixture();
  const fetch = vi.fn<DshFetch>(async () => Response.json({ balance_infos: [] }));
  const acc = new DshAccounts({ store, fetch });
  onTestFinished(() => acc.dispose());
  const result = await acc.probeDir(dir);
  expect(fetch.mock.calls.length).toBe(0);
  expect(result).toEqual({ kind: 'error' });
});

it.each(['guest001', 'local001'])('列表与账本只读账号库，列表和轮末共用采集入口：%s', async id => {
  const { store } = await fixture();
  const key = { family: 'dsh', id } as const;
  const fetch = vi.fn(async () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8' }] }));
  const acc = new DshAccounts({ store, resolveDsh: () => 'mock', vmRunning: () => true, vmFetch: fetch, fetch, now: () => 100 });
  onTestFinished(() => acc.dispose());
  const queued: string[] = [];
  acc.bindQuotaRunner(async (target, generation, manual, run) => {
    queued.push(target);
    expect([generation, manual]).toEqual([1, false]);
    return run(new AbortController().signal);
  });
  await acc.triggerRefresh(id);
  const list = () => acc['listState'](store.state.dshAccounts.list.find(a => a.id === id)!).quota;
  expect(list()?.wallets[0].total).toBe(8);
  const quota = { available: true, fetchedAt: 110, wallets: [{ currency: 'CNY', total: 4, granted: 0, toppedUp: 4 }] };
  store.accountDb.write([{ op: 'observe', key, generation: 1, value: { at: 110, quota } }]);
  expect(list()).toEqual(quota);
  expect(store.accountDb.get(key)?.observation?.quota.value).toEqual(quota);
  expect(fetch).toHaveBeenCalledTimes(1);
  acc.refreshAfterRun(id);
  expect(queued).toEqual([id, id]);
});

it.each(['loggedOut', 'changedDir'])('虚拟机停机时不展示不再匹配的数据库余额：%s', async reason => {
  const { store, key, dir } = await fixture();
  const quota = { available: true, fetchedAt: 10, wallets: [{ currency: 'CNY', total: 8, granted: 0, toppedUp: 8 }] };
  store.accountDb.write([{ op: 'observe', key, generation: 1, value: { at: 10, login: { status: 'loggedIn' }, quota } }]);
  const acc = new DshAccounts({ store, resolveDsh: () => null, vmRunning: () => false });
  onTestFinished(() => acc.dispose());
  const entry = () => acc.list({ probe: false }).list.find(a => a.id === key.id)!;
  expect(entry()).not.toHaveProperty('quota');
  expect(acc['walletState'](dir, store.accountDb.get(key)).quota?.wallets[0].total).toBe(8);
  const visible = () => {
    const row = store.accountDb.get(key)!;
    const current = store.state.dshAccounts.list.find(a => a.id === key.id)!;
    return row.dir === current.dir && acc.walletVisible(row, current.dir);
  };
  expect(visible()).toBe(true);
  if (reason === 'loggedOut') {
    store.accountDb.write([{ op: 'observe', key, generation: 1, value: { at: 11, login: { status: 'loggedOut' } } }]);
  } else {
    // 模拟管理器拿到的目录与余额所在数据库行不一致，两边均有有效凭据。
    const next = path.join(vmAccountRoot('dsh'), 'guest002');
    fs.mkdirSync(next);
    fs.copyFileSync(path.join(dir, DSH_CRED_FILE), path.join(next, DSH_CRED_FILE));
    store.state.dshAccounts.list.find(a => a.id === key.id)!.dir = next;
  }
  expect(store.accountDb.get(key)?.observation?.quota.value).toMatchObject({ fetchedAt: 10 });
  expect(acc.loggedIn(key.id)).toBe(true);
  expect(acc['listState'](store.state.dshAccounts.list.find(a => a.id === key.id)!).quota).toBeNull();
  expect(visible()).toBe(false);
});

it.each(['超时', '断网', '正文中断', '网页身份断网', '网页钱包断网', '重启后断网'])('虚拟机运行中%s：列表失败保留余额，60 秒后才重试', async reason => {
  const { store, key, dir } = await fixture();
  const web = reason.startsWith('网页');
  if (web) {
    fs.writeFileSync(path.join(dir, DSH_CRED_FILE), renderAccountCredentials('fixture', 'device'));
    writeDshAccountMeta(dir, { method: 'account', baseUrl: null });
    const identityHash = computeDshIdentityHash({ authMode: 'account', userId: 'one' })!;
    store.accountDb.write([{ op: 'patch', key, patch: { identityHash } }]);
  }
  let now = 100_000, failed = false;
  const guest = vi.fn(async (_id: string, url: string) => {
    const profile = url.endsWith('/current');
    if (failed && (!web || profile === (reason === '网页身份断网'))) {
      if (reason === '正文中断') return new Response(new ReadableStream({ start(c) { c.error(fault('INTERNAL', '断流')); } }));
      throw fault(reason === '超时' ? 'CANCELLED' : 'INTERNAL', reason);
    }
    if (web) return Response.json({ code: 0, data: { biz_data: profile ? { id: 'one' } : { normal_wallets: [{ currency: 'CNY', balance: failed ? '99' : '8' }] } } });
    return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8' }] });
  });
  const deps = { store, now: () => now, resolveDsh: () => null, vmRunning: () => true, vmFetch: guest };
  let acc = new DshAccounts(deps);
  bind(acc);
  onTestFinished(() => acc.dispose());
  await acc.triggerRefresh(key.id);
  if (reason === '重启后断网') {
    acc.dispose();
    acc = new DshAccounts(deps);
    bind(acc);
  }
  const refresh = vi.spyOn(acc, 'triggerRefresh');
  const list = () => {
    acc.list();
    return acc['walletState'](dir, store.accountDb.get(key)).quota;
  };
  const quota = () => store.accountDb.get(key)!.observation!.quota;
  const old = quota();
  expect(old.status).toBe('ok');
  guest.mockClear();
  failed = true;
  now += 90_000;
  list();
  await refresh.mock.results.at(-1)!.value;
  expect(quota()).toMatchObject({ status: 'failed', checkedAt: now, fetchedAt: old.fetchedAt, value: old.value });
  failed = false;
  expect(list()?.wallets[0].total).toBe(8);
  now += 59_999;
  expect(list()?.wallets[0].total).toBe(8);
  expect(guest).toHaveBeenCalledTimes(web ? 2 : 1);
  now++;
  list();
  await refresh.mock.results.at(-1)!.value;
  expect(guest).toHaveBeenCalledTimes(web ? 4 : 2);
  expect(quota()).toMatchObject({ status: 'ok', fetchedAt: now });
});

it.each(['停机', '停机后立即开机', '连接断开后立即开机', '主动取消'])('虚拟机探测途中%s：不写失败，下一次列表立即重试', async reason => {
  const { store, key } = await fixture();
  let running = true;
  const controller = new AbortController();
  const guest = vi.fn(async () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8' }] }));
  guest.mockImplementationOnce(async () => {
    if (reason === '主动取消') controller.abort();
    else running = false;
    if (reason.endsWith('后立即开机')) {
      running = true;
      throw fault(reason.startsWith('连接') ? 'TRANSPORT_LOST' : 'vm_not_running', '停机');
    }
    throw fault('CANCELLED', '中断');
  });
  const acc = new DshAccounts({ store, resolveDsh: () => null, vmRunning: () => running, vmFetch: guest });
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

it('网页账号身份与钱包共用客体读取，宿主没有命令行或网络请求', async () => {
  const { store, key, dir } = await fixture();
  fs.writeFileSync(path.join(dir, DSH_CRED_FILE), renderAccountCredentials('fixture', 'device'));
  writeDshAccountMeta(dir, { method: 'account', baseUrl: null });
  const identityHash = computeDshIdentityHash({ authMode: 'account', userId: 'one' })!;
  store.accountDb.write([{ op: 'patch', key, patch: { identityHash } }]);
  const resolveDsh = vi.fn(() => null), fetch = vi.fn<DshFetch>();
  const calls: string[] = [];
  const acc = new DshAccounts({ store, resolveDsh, fetch, vmRunning: () => true, vmFetch: async (id, url) => {
    expect(id).toBe(key.id);
    calls.push(new URL(url).pathname);
    return Response.json({ code: 0, data: { biz_data: url.endsWith('/current') ? { id: 'one' } : { normal_wallets: [{ currency: 'CNY', balance: '12' }] } } });
  } });
  onTestFinished(() => acc.dispose());
  await acc.triggerRefresh(key.id);
  expect(calls).toEqual([]);
  bind(acc);
  await acc.triggerRefresh(key.id);
  expect(calls.sort()).toEqual(['/api/v0/users/get_user_summary', '/auth-api/v0/users/current']);
  expect(store.accountDb.get(key)?.observation?.quota.value).toMatchObject({ wallets: [{ total: 12 }] });
  expect(resolveDsh).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false])('本机安装=%s：跨位置同身份分别展示，停机不写失败，主动测试可启动', async installed => {
  const { store, key } = await fixture();
  let running = true;
  const guest = vi.fn(async () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8' }] }));
  const host = vi.fn(async (): Promise<Response> => { throw Error('禁止本机请求'); });
  const runTest = vi.fn(async () => ({ ok: true, model: 'base', ms: 1 }));
  const resolveDsh = vi.fn(() => installed ? 'fake' : null);
  const acc = new DshAccounts({ store, resolveDsh, fetch: host, runTest, vmRunning: () => running,
    hostBlocked: () => '禁止本机请求', vmFetch: guest });
  onTestFinished(() => acc.dispose());
  expect(acc.list({ probe: false }).list.map(a => a.id)).toEqual(installed ? ['local001', key.id] : [key.id]);
  expect(acc.activeId()).toBe(installed ? 'local001' : key.id);
  expect(await acc.dedupe()).toEqual({ removed: 0, skipped: 0 });
  resolveDsh.mockClear();
  const refresh = () => acc.refreshSnapshot(key.id, 1, new AbortController().signal);
  expect(await refresh()).toBe(true);
  const old = store.accountDb.get(key)?.observation;
  running = false;
  expect(await refresh()).toBe(false);
  expect(guest).toHaveBeenCalledOnce();
  expect(await acc.testAccount(key.id)).toMatchObject({ ok: true });
  expect(runTest).toHaveBeenCalledWith(expect.objectContaining({ startVm: true }));
  expect(resolveDsh).not.toHaveBeenCalled();
  const stored = store.state.dshAccounts.list.find(a => a.id === key.id)!;
  expect(acc['listState'](stored).quota?.wallets[0].total).toBe(8);
  const restarted = new DshAccounts({ store, fetch: host, resolveDsh, vmRunning: () => false });
  onTestFinished(() => restarted.dispose());
  expect(restarted.walletVisible(store.accountDb.get(key)!, store.accountDb.get(key)!.dir!)).toBe(true);
  expect(restarted['listState'](stored).quota?.wallets[0].total).toBe(8);
  running = true;
  const beforeProbe = store.accountDb.get(key)?.observation;
  guest.mockImplementationOnce(async () => { throw fault('vm_not_running', '未就绪'); });
  expect(await refresh()).toBe(false);
  expect(store.accountDb.get(key)?.observation).toEqual(beforeProbe);
  guest.mockImplementationOnce(async () => { running = false; throw Error('停机'); });
  expect(await refresh()).toBe(false);
  expect(store.accountDb.get(key)?.observation?.quota).toEqual(old?.quota);
  expect(host).not.toHaveBeenCalled();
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
    vmFetch: (accountId, url, init) => runtime.registry.placement.vmFetch({ ...ref(true), accountId }, url, init) });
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
          expect(o.site.mounts).toEqual([{ host: dir, guest: '/home/engine/.dsh', mode: 'rw', create: false }]);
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
          b.handle('vm.fetch', async raw => {
            const { id, url } = raw as { id: string; url: string };
            expect(new URL(url).pathname).toBe('/user/balance');
            reads++;
            const io = await b.openStream('vm.' + id + '.response');
            io.resume();
            io.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '7' }] }));
            return { status: 200, headers: [], body: true };
          });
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
  expect(starts[0].account.home).toBe('/home/engine/.dsh');
  expect(starts[0].account.env).toEqual({ DSH_HOME: '/home/engine/.dsh', DSH_AGENTS_HOME: '/home/engine/.dsh/agents', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'danger-full-access' });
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
  expect(store.accountDb.get(key)?.observation?.quota.value).toMatchObject({ wallets: [{ total: 7 }] });
  blocked = true;
  await expect(engine.models({ account, fresh: true })).rejects.toThrow();
  expect(host.requests).toHaveLength(1);
  expect(guard.hostIO).toEqual([]);
});

it('自定义接口不请求官方余额', async () => {
  const { store, key, dir } = await fixture('https://custom.invalid');
  const fetch = vi.fn<DshFetch>();
  const acc = new DshAccounts({ store, fetch, vmRunning: () => true, vmFetch: (_, url, init) => fetch(url, init) });
  onTestFinished(() => acc.dispose());
  bind(acc);
  await acc.triggerRefresh(key.id);
  expect(acc.accountFor(key.id)).not.toBeNull();
  writeDshAccountMeta(dir, { method: 'apiKey', baseUrl: null });
  expect(acc.accountFor(key.id)).toBeNull();
  await acc.triggerRefresh(key.id);
  expect(fetch).not.toHaveBeenCalled();
});
