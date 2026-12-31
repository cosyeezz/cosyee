import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CodexAccounts } from '../../accounts/codex.js';
import { connectSandbox, type SandboxOptions } from '../runtime/sandbox.js';
import { piIdentity, readPiCredential } from '../../accounts/pi-status.js';
import { PiAccounts } from '../../accounts/pi.js';
import { supportsVm } from '@cosyee/shared';
import { vmAccountRoot } from '../../accounts/isolated.js';
import { allocateStagingDir } from '../../accounts/loginStaging.js';
import { writeResetProbeEnabled } from '../../accounts/reset-probe.js';
import { StateStore } from '../../workspaces.js';
import { piPlacement } from './piPlacement.js';
import { createLocalDualRuntime } from './assemble.js';
import { createAppTools } from './appTools.js';
import { RuntimeGate } from '../runtime/gate.js';
import { createResourceResolver } from '../resources/application.js';
import { createRouteResolver } from '../../accounts/route.js';
import { memoryLink, syntheticVm, waitFor } from '../../vm/testkit.js';
import { bindDriver } from '../../../../engine-host/host.js';
import { scriptedCli } from '../adapters/codex/common/conformance.js';
import { Bridge } from '../adapters/codex/common/resources.js';
import { fault, type DriverStart, type EngineSession } from '../contract.js';
import { FakeCli } from '../adapters/acp/fake.js';
import * as piCli from '../../delegate/pi.js';
import * as localCli from '../../delegate/codex.js';

function makeJwt(email: string, accountId: string, planType = 'plus'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    email, exp: 1,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: planType },
  })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function writeCodexChatgptAuth(dir: string, email: string, accountId: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
    tokens: { id_token: makeJwt(email, accountId), access_token: makeJwt(email, accountId), refresh_token: 'ref', account_id: accountId },
  }));
}

function writeCodexApiKeyAuth(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test-vm' }));
}

function writePiAuth(dir: string, provider = 'openai') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
    [provider]: { type: 'api_key', key: 'sk-pi-test' },
  }));
}

function bindQuotaRunner(acc: CodexAccounts) {
  acc.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
}

const guestPlace = { place: 'vm', vmId: 'vm-test', directoryPlace: 'vm' } as const;
const hostPlace = { place: 'host', directoryPlace: 'host' } as const;

function sandboxForVm(sandbox: SandboxOptions) {
  return (id: string) => id === guestPlace.vmId ? { sandbox } : {};
}

function makeTempStore(prefix: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const savedHome = process.env.COSYEE_HOME;
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  const store = new StateStore(path.join(tmp, 'state.json'));
  const cleanup = async () => {
    await store.idle().catch(() => {});
    store.closeAccounts();
    if (savedHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = savedHome;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { tmp, store, cleanup };
}

describe('在虚拟机里恢复 Codex / Pi', () => {
  it.each([false, true])('本机安装=%s：按位置发现、选默认、停机不刷新、开机恢复', async installed => {
    const { store, tmp, cleanup } = makeTempStore('cosyee-codex-placement-');
    const key = { family: 'codex', id: 'guest001' } as const;
    const dir = path.join(vmAccountRoot('codex'), key.id);
    const local = path.join(tmp, 'host0001');
    writeCodexChatgptAuth(dir, 'same@invalid.test', 'one');
    writeCodexChatgptAuth(local, 'same@invalid.test', 'one');
    store.accountDb.write([
      { op: 'add', family: key.family, ...hostPlace, account: { id: 'host0001', dir: local, label: 'host', createdAt: 1 } },
      { op: 'add', family: key.family, ...guestPlace, account: { id: key.id, dir, label: 'vm', createdAt: 2 } },
      { op: 'active', family: key.family, id: key.id },
    ]);
    await store.accountDb.directoriesReady();
    let running = true, skew = 0;
    const resolveCodex = vi.fn(() => installed ? { execPath: 'host-only' } as never : null);
    const readRateLimits = vi.fn(async (_o: { account: { id: string } }) => ({ rateLimits: { primary: { usedPercent: 35 } } }));
    const guestReads = () => readRateLimits.mock.calls.filter(([o]) => o.account.id === key.id).length;
    const runTest = vi.fn(async (_o: { startVm?: boolean; account: { id: string } }) => ({ ok: true, model: 'base', ms: 1 }));
    const acc = new CodexAccounts({ store, baseHome: () => path.join(tmp, 'default'), resolveCodex,
      isVmAccount: id => id === key.id, vmRunning: () => running, now: () => Date.now() + skew, readRateLimits, runTest });
    onTestFinished(async () => { acc.dispose(); await cleanup(); });
    acc.init();
    acc.list();
    await acc.waitForProbes();
    expect(readRateLimits).not.toHaveBeenCalled();
    expect(runTest).not.toHaveBeenCalled();
    bindQuotaRunner(acc);
    expect(acc.activeId()).toBe(key.id);
    expect(acc.activeLoggedIn()).toBe(true);
    expect(acc.list({ probe: false }).list.map(a => a.id)).toEqual(installed ? ['host0001', key.id] : [key.id]);
    expect(await acc.dedupe()).toEqual({ removed: 0, skipped: 0 });
    resolveCodex.mockClear();
    const signal = new AbortController().signal;
    expect(await acc.refreshSnapshot(key.id, 1, signal)).toBe(true);
    const old = store.accountDb.get(key)?.observation;
    running = false;
    // 缓存已过期，停机时仍不读。
    skew += 2 * 3600_000;
    expect(await acc.refreshSnapshot(key.id, store.accountDb.get(key)!.generation, signal)).toBe(false);
    expect(resolveCodex).not.toHaveBeenCalled();
    acc.list(); // 列表本身要看本机装没装
    resolveCodex.mockClear();
    await acc.observeLocalLogin(key.id, store.accountDb.get(key)!.generation, signal);
    expect(guestReads()).toBe(1);
    expect(runTest).not.toHaveBeenCalled();
    expect(store.accountDb.get(key)?.observation).toEqual(old);
    acc.setResetProbe(key.id, true);
    await new Promise(resolve => setImmediate(resolve));
    expect(runTest).not.toHaveBeenCalled();
    expect(guestReads()).toBe(1);
    acc.setResetProbe(key.id, false);
    expect((await acc.testAccount(key.id)).ok).toBe(true);
    expect(guestReads()).toBe(1); // 测试允许申请开机，但客体仍停机时补采不发 RPC。
    // 界面“测试连接”对订阅账号走手动探测，停机时也由用户这一下申请启动。
    expect(acc.runResetProbe(key.id).state).toBe('sending');
    await waitFor(() => runTest.mock.calls.length === 2);
    for (const [o] of runTest.mock.calls) expect(o).toMatchObject({ startVm: true });
    acc.setResetProbe(key.id, false);
    await new Promise(resolve => setImmediate(resolve));
    expect(guestReads()).toBe(1);
    expect(resolveCodex).not.toHaveBeenCalled();
    // 开机后列表照常触发过期账号的后台采集，本机没装命令行也一样。
    running = true;
    skew += 2 * 3600_000;
    acc.list();
    await waitFor(() => guestReads() === 2);
    await acc.switchTo('host0001');
    expect(acc.activeId()).toBe(installed ? 'host0001' : key.id);
    await acc.remove('host0001');
    expect(acc.activeId()).toBe(key.id);
  });

  it('本机没装：重启后显示已存额度、清理残留登录目录、恢复自动探测；读取中途停机不留记录', async () => {
    const { store, tmp, cleanup } = makeTempStore('cosyee-codex-restart-');
    const key = { family: 'codex', id: 'guest001' } as const;
    const dir = path.join(vmAccountRoot('codex'), key.id);
    writeCodexChatgptAuth(dir, 'same@invalid.test', 'one');
    store.accountDb.write([
      { op: 'add', family: key.family, ...guestPlace, account: { id: key.id, dir, label: 'vm', createdAt: 1 } },
      { op: 'active', family: key.family, id: key.id },
    ]);
    await store.accountDb.directoriesReady();
    let running = true, skew = 0;
    const timers: (() => void)[] = [];
    const resolveCodex = vi.fn(() => null);
    const readAccount = vi.fn(async (_o: { signal?: AbortSignal }) => ({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true }));
    const readRateLimits = vi.fn(async (_o: { signal?: AbortSignal }): Promise<unknown> => ({ rateLimits: { primary: { usedPercent: 35 } } }));
    const runTest = vi.fn(async (_o: { startVm?: boolean }) => ({ ok: true, model: 'base', ms: 1 }));
    const create = () => new CodexAccounts({ store, baseHome: () => path.join(tmp, 'default'), resolveCodex,
      isVmAccount: id => id === key.id, vmRunning: () => running, now: () => Date.now() + skew, readAccount, readRateLimits, runTest,
      setTimer: fn => timers.push(fn), clearTimer: () => {} });
    let acc = create();
    onTestFinished(async () => { acc.dispose(); await cleanup(); });
    acc.init();
    bindQuotaRunner(acc);
    const signal = new AbortController().signal;
    expect(await acc.refreshSnapshot(key.id, 1, signal)).toBe(true);
    const old = store.accountDb.get(key)?.observation;

    vi.useFakeTimers();
    try {
      readAccount.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 15_000));
        return { account: { type: 'chatgpt' }, requiresOpenaiAuth: true };
      });
      readRateLimits.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 5_001));
        return { rateLimits: { primary: { usedPercent: 90 } } };
      });
      skew += 1000;
      const work = acc.refreshSnapshot(key.id, store.accountDb.get(key)!.generation, signal);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(readRateLimits).toHaveBeenCalledTimes(2);
      const deadline = readRateLimits.mock.calls.at(-1)![0].signal!;
      expect(deadline).toBe(readAccount.mock.calls.at(-1)![0].signal);
      expect(deadline.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(deadline.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await work).toBe(false);
      expect(store.accountDb.get(key)?.observation).toEqual(old);
    } finally { vi.useRealTimers(); }

    // 客体没给结果，或读到一半停机，都不算一次采集。
    skew += 3600_000;
    readRateLimits.mockResolvedValueOnce(null);
    expect(await acc.refreshSnapshot(key.id, store.accountDb.get(key)!.generation, signal)).toBe(false);
    readRateLimits.mockImplementationOnce(async () => { running = false; throw Error('已停止'); });
    expect(await acc.refreshSnapshot(key.id, store.accountDb.get(key)!.generation, signal)).toBe(false);
    expect(store.accountDb.get(key)?.observation).toEqual(old);
    acc.dispose();

    running = true;
    writeResetProbeEnabled(dir, true);
    const left = allocateStagingDir({ root: vmAccountRoot('codex'), family: 'codex', db: store.accountDb });
    acc = create();
    expect(acc['observedQuota'](acc.list({ probe: false }).list[0].id)).toEqual(old?.quota.value);
    resolveCodex.mockClear();
    readRateLimits.mockClear();
    acc.init();
    expect(fs.existsSync(left.dir)).toBe(false);
    expect(fs.existsSync(dir)).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(readRateLimits).not.toHaveBeenCalled();
    expect(runTest).not.toHaveBeenCalled();
    expect(timers).toHaveLength(0);
    bindQuotaRunner(acc);
    await waitFor(() => timers.length === 1);
    expect(runTest).toHaveBeenCalledOnce();
    expect(runTest.mock.calls[0][0]).not.toHaveProperty('startVm');
    const reads = readRateLimits.mock.calls.length;
    timers[0](); // 一分钟后的复核
    await waitFor(() => timers.length === 2);
    expect(readRateLimits).toHaveBeenCalledTimes(reads + 1);
    expect(resolveCodex).not.toHaveBeenCalled();
  });

  it.each([[false, false], [true, false], [true, true]])('真实装配、内存链路：主会话在虚拟机=%s，委派走另一位置，客体过旧=%s', async (parentVm, outdated) => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-codex-wire-');
    const guard = await syntheticVm('codex');
    const guest = await scriptedCli('codex', path.join(tmp, 'guest'));
    const host = await scriptedCli('codex', path.join(tmp, 'host'));
    const dir = path.join(vmAccountRoot('codex'), 'guest001');
    writeCodexChatgptAuth(dir, 'guest@invalid.test', 'one');
    writeCodexChatgptAuth(host.home, 'local@invalid.test', 'two');
    const vm = (id: string) => id === 'guest001';
    const key = (guest: boolean) => ({ machine: 'local', type: 'codex', accountId: guest ? 'guest001' : 'local001' });
    store.accountDb.write([
      { op: 'add', family: 'codex', ...hostPlace, account: { id: 'local001', dir: host.home, label: 'local', createdAt: 1 } },
      { op: 'add', family: 'codex', ...guestPlace, account: { id: 'guest001', dir, label: 'guest', createdAt: 2 } },
    ]);
    await store.accountDb.directoriesReady();
    const info = { execPath: 'fake-host', rawPath: 'fake-host', installKind: 'npm' } as const;
    vi.spyOn(localCli, 'resolveCodexInfo').mockReturnValue(info);
    vi.spyOn(localCli, 'readCodexVersion').mockResolvedValue('0.177.1');
    vi.spyOn(Bridge.prototype, 'listen').mockResolvedValue();
    let running = true, blocked = false;
    const starts: DriverStart[] = [];
    const unexpected = (): never => { throw Error('禁止真实请求'); };
    const bindings = { namespaceOf: (r: { accountId: string }) => vm(r.accountId) ? 'direct' : null,
      info: () => ({ mode: 'direct', placement: 'vm', state: blocked ? 'fault' : 'ok' } as const), onChange: () => () => {} };
    const acc = new CodexAccounts({ store, resolveCodex: () => info, baseHome: () => path.join(tmp, 'default'), isVmAccount: vm,
      vmRunning: () => running, readRateLimits: o => runtime.codexRateLimits(o.account.id, o.signal) });
    let hold = false;
    const waiting: AbortSignal[] = [];
    const spawn = vi.fn(guest.spawn);
    const codexGuest = { kind: 'npm', package: '@openai/codex', bin: 'codex', version: '0.177.1' } as const;
    const runtime = createLocalDualRuntime({ database: path.join(tmp, 'test.db'), accounts: {} as never, codexAccounts: acc,
      createAppTools: o => ({ ...createAppTools(o), resources: createResourceResolver(() => ({ configDir: tmp, policy: {}, definitions: [], prompt: () => '' })) }),
      codexGuest,
      installed: () => ({ available: true }),
      routing: { machine: 'local', gate: new RuntimeGate(), bindings,
        route: createRouteResolver({ placeOf: r => vm(r.accountId) ? 'vm' : 'host',
          vmIdOf: r => store.accountDb.vmIdOf({ family: 'codex', id: r.accountId }), bindings }),
        forVm: sandboxForVm({ guestInstall: async () => codexGuest, paths: { toGuest: () => '/project', toHost: () => tmp },
          vmUse: { async acquire(_, o) {
            if (!running && !o.start) throw fault('vm_not_running', '已停止');
            running = true;
            return { release() {} };
          } }, network: { async ensure() { if (blocked) throw fault('ENGINE_UNAVAILABLE', '出口断开'); return { netns: 'test' }; } },
          host: { async open(o) {
            expect(o.site.mounts).toEqual([{ host: dir, guest: '/home/engine/.codex-accounts/guest001', mode: 'rw' }]);
            const { a, b } = memoryLink();
            const driver = await guest.adapter.createDriver({ machine: 'local', platform: 'linux', workDir: '/work',
              host: { api: unexpected, call: async () => null as never, callTool: unexpected }, log() {}, spawn,
              cli: { command: 'guest-cli', version: outdated ? '0.100.0' : '0.177.1' }, fetch: unexpected });
            const start = driver.start.bind(driver);
            driver.start = (spec, emit) => { starts.push(spec); return start(spec, emit); };
            const pause = (signal?: AbortSignal) => new Promise<null>(resolve => {
              if (!signal) throw Error('客体未收到取消信号');
              waiting.push(signal);
              signal.addEventListener('abort', () => resolve(null), { once: true });
            });
            const inspect = driver.inspect!.bind(driver), quota = driver.quota!.bind(driver);
            driver.inspect = (a, op, signal) => hold ? pause(signal) : inspect(a, op, signal);
            driver.quota = (a, opts) => hold ? pause(opts?.signal) : quota(a, opts);
            const dispose = await bindDriver(b, driver);
            b.handle('driver.init', async () => {});
            b.handle('driver.dispose', dispose);
            return { link: a, mount: async () => {}, close: async () => a.close() };
          } },
        }),
      },
    });
    runtime.registry.options.spawnFor = () => host.spawn;
    onTestFinished(async () => {
      try { await runtime.dispose(); } finally {
        acc.dispose(); await guard.dispose(); vi.restoreAllMocks(); await cleanup();
      }
    });
    const engine = await runtime.registry.get('codex');
    const account = key(true);
    if (outdated) {
      await expect(engine.models({ account })).rejects.toThrow('版本过低');
      expect(runtime.codexProtocolIncompatible()).toBeNull();
      expect(host.wire).toHaveLength(0);
      expect(guard.hostIO).toEqual([]);
      return;
    }
    const models = await engine.models({ account });
    expect(models.map(m => m.id)).toContain('base');
    const quota = await engine.quota(account);
    expect(quota).toBeTruthy();
    expect(await acc.refreshSnapshot(account.accountId, 1, new AbortController().signal)).toBe(true);
    expect(guest.wire.some(r => r.method === 'account/rateLimits/read')).toBe(true);
    hold = true;
    const cancel = new AbortController();
    const pending = Promise.allSettled([engine.quota(account, { signal: cancel.signal }),
      runtime.codexRateLimits(account.accountId, cancel.signal)]);
    try { await waitFor(() => waiting.length === 2); }
    finally { cancel.abort(); }
    expect(waiting.every(s => s.aborted)).toBe(true);
    await pending;
    hold = false;
    running = false;
    expect(await engine.models({ account, fresh: true })).toEqual(models);
    expect(await engine.quota(account)).toBeNull();
    expect(await runtime.codexRateLimits(account.accountId)).toBeNull();
    expect(running).toBe(false);
    expect(host.wire).toHaveLength(0);
    const send = (s: EngineSession, messageId: string) => s.send({ messageId, content: [{ type: 'text', text: 'test' }] });
    const parent = await engine.open({ account: key(parentVm), cwd: tmp, model: 'base' });
    await send(parent, 'first');
    const child = await engine.open({ account: key(!parentVm), cwd: tmp, model: 'base', kind: 'delegate', parent: { sessionId: parent.sessionId } });
    await send(child, 'child');
    await waitFor(() => guest.requests.length === 1 && host.requests.length === 1);
    const session = parentVm ? parent : child;
    expect(starts[0].cwd).toBe('/project');
    expect(starts[0].account.home).toBe('/home/engine/.codex-accounts/guest001');
    for (const [command, , opts] of spawn.mock.calls) {
      expect(command).toBe('guest-cli');
      expect(opts?.env?.CODEX_HOME).toBe(starts[0].account.home);
      for (const k of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY']) expect(opts?.env?.[k]).toBeUndefined();
    }
    await session.close({ drain: true });
    guest.scripts.push([{ kind: 'gate', id: 'hold' }]);
    await send(session, 'resume');
    await waitFor(() => guest.requests.length === 2);
    expect(guest.wire.some(r => r.method === 'thread/resume')).toBe(true);
    expect(await session.interrupt()).toBe(true);
    await session.close({ drain: true });
    await send(session, 'after-idle');
    await waitFor(() => guest.requests.length === 3);
    await session.close({ drain: true });
    expect(starts).toHaveLength(3);
    blocked = true;
    await expect(engine.models({ account, fresh: true })).rejects.toThrow();
    expect(host.requests).toHaveLength(1);
    expect(guard.hostIO).toEqual([]);
  });

  it('虚拟机 Codex 订阅账号在本机未装 CLI 时可自动采集额度与手动测试，API Key 额度保持 null', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-vm-codex-');
    const root = path.join(tmp, 'codex-accounts');
    const baseHome = path.join(tmp, 'default-codex');
    const readRateLimits = vi.fn(async () => ({
      rateLimits: { limitId: 'codex', primary: { usedPercent: 35 } },
    }));
    const runTest = vi.fn(async () => ({ ok: true, model: 'gpt-5.4-mini', ms: 10, reply: 'OK' }));
    const acc = new CodexAccounts({
      store,
      resolveCodex: () => null,
      baseHome: () => baseHome,
      accountsRoot: () => root,
      hostBlocked: () => '这个账号在虚拟机里运行，不能从本机联网',
      isVmAccount: (id) => id === 'abcd2001' || id === 'abcd2002',
      vmRunning: () => true,
      readRateLimits,
      runTest,
    });
    onTestFinished(async () => {
      acc.dispose();
      await cleanup();
    });

    const subDir = path.join(vmAccountRoot('codex'), 'abcd2001');
    const apiDir = path.join(vmAccountRoot('codex'), 'abcd2002');
    writeCodexChatgptAuth(subDir, 'vm@example.com', 'acct-vm');
    writeCodexApiKeyAuth(apiDir);
    store.accountDb.write([
      { op: 'add', family: 'codex', ...guestPlace, account: { id: 'abcd2001', dir: subDir, label: 'VM Sub', createdAt: 1 } },
      { op: 'add', family: 'codex', ...guestPlace, account: { id: 'abcd2002', dir: apiDir, label: 'VM Api', createdAt: 2 } },
    ]);

    await store.accountDb.directoriesReady();
    const signal = new AbortController().signal;
    // 订阅账号：自动采集 + 手动测试均通过
    expect(acc.supportsSnapshotRefresh('abcd2001')).toBe(true);
    expect(await acc.refreshSnapshot('abcd2001', 1, signal)).toBe(true);
    const subQuota = store.accountDb.get({ family: 'codex', id: 'abcd2001' })?.observation?.quota.value;
    const g0 = subQuota && 'groups' in subQuota ? subQuota.groups[0] : undefined;
    expect(g0 && 'primary' in g0 ? g0.primary?.usedPercent : undefined).toBe(35);
    const subTest = await acc.testAccount('abcd2001');
    expect(subTest.ok).toBe(true);
    expect(subTest.reply).toBe('OK');

    // API Key 账号：不采集额度（仍为 null），但测试通过
    expect(acc.supportsSnapshotRefresh('abcd2002')).toBe(false);
    expect(await acc.refreshSnapshot('abcd2002', 1, signal)).toBe(false);
    expect(store.accountDb.get({ family: 'codex', id: 'abcd2002' })?.observation?.quota.value ?? null).toBeNull();
    const apiTest = await acc.testAccount('abcd2002');
    expect(apiTest.ok).toBe(true);
  });

  it('虚拟机 Pi 账号在本机未装 Pi 时可通过 testAccount，本机绑节点账号仍拒绝', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-vm-pi-');
    const root = path.join(tmp, 'pi-accounts');
    const runTest = vi.fn(async () => ({ ok: true, model: 'gpt-4o-mini', ms: 8, reply: 'OK' }));
    const pi = new PiAccounts({
      store,
      resolvePi: () => null,
      accountsRoot: () => root,
      hostBlocked: () => '这个账号选了节点',
      isVmAccount: (id) => id === 'abcd3001',
      runTest,
    });
    onTestFinished(async () => {
      pi.dispose();
      await cleanup();
    });

    const vmDir = path.join(vmAccountRoot('pi'), 'abcd3001');
    const hostDir = path.join(root, 'abcd3002');
    writePiAuth(vmDir);
    writePiAuth(hostDir);
    store.accountDb.write([
      { op: 'add', family: 'pi', ...guestPlace, account: { id: 'abcd3001', dir: vmDir, label: 'VM Pi', provider: 'openai', authType: 'apiKey', createdAt: 1 } },
      { op: 'add', family: 'pi', ...hostPlace, account: { id: 'abcd3002', dir: hostDir, label: 'Host Pi', provider: 'openai', authType: 'apiKey', createdAt: 2 } },
    ]);

    await store.accountDb.directoriesReady();
    // 虚拟机 Pi 放行
    const ok = await pi.testAccount('abcd3001');
    expect(ok.ok).toBe(true);
    expect(runTest).toHaveBeenCalledTimes(1);

    // 本机绑节点 Pi 仍拒绝
    await expect(pi.testAccount('abcd3002')).rejects.toMatchObject({ status: 409, message: '这个账号选了节点' });
    expect(runTest).toHaveBeenCalledTimes(1);
  });

  it('piPlacement 在本机未装 Pi 时保留虚拟机账号，仍过滤本机账号', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-vm-pi-place-');
    const root = path.join(tmp, 'pi-accounts');
    const pi = new PiAccounts({
      store,
      resolvePi: () => null,
      accountsRoot: () => root,
      isVmAccount: (id) => id === 'abcd4001',
    });
    onTestFinished(async () => {
      pi.dispose();
      await cleanup();
    });

    const vmDir = path.join(vmAccountRoot('pi'), 'abcd4001');
    const hostDir = path.join(root, 'abcd4002');
    writePiAuth(vmDir);
    writePiAuth(hostDir);
    store.accountDb.write([
      { op: 'add', family: 'pi', ...guestPlace, account: { id: 'abcd4001', dir: vmDir, label: 'VM Pi', provider: 'openai', authType: 'apiKey', createdAt: 1 } },
      { op: 'add', family: 'pi', ...hostPlace, account: { id: 'abcd4002', dir: hostDir, label: 'Host Pi', provider: 'openai', authType: 'apiKey', createdAt: 2 } },
    ]);

    await store.accountDb.directoriesReady();
    store.accountDb.write([{ op: 'active', family: 'pi', id: 'abcd4002' }]);
    expect(pi.activeId()).toBe('abcd4001');
    expect(pi.list().installed).toBe(false);
    const placed = piPlacement(
      'local',
      () => pi,
      async () => { throw new Error('unused'); },
      undefined,
      (id) => id === 'abcd4001',
    );

    const accounts = await placed.piAdapter.accounts();
    expect(accounts.map((a) => a.ref.accountId)).toEqual(['abcd4001']);
    expect(placed.piLaunch('abcd4001')).toBeUndefined();
    store.accountDb.write([{ op: 'patch', key: { family: 'pi', id: 'abcd4001' }, patch: { disabled: true } }]);
    expect(pi.activeId()).toBeNull();
  });

  it.each([[false, false], [true, false], [true, true]])('Pi 主会话在虚拟机=%s，委派在另一位置，客体版本不匹配=%s', async (parentVm, mismatch) => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-pi-wire-');
    const guest = new FakeCli('pi'), host = new FakeCli('pi');
    const vm = (id: string) => id === 'guest001';
    const ref = (remote: boolean) => ({ machine: 'local', type: 'pi', accountId: remote ? 'guest001' : 'local001' });
    const info = { rawPath: 'fake-host', cliJs: null, pkgRoot: null, installKind: 'npm' } as const;
    const acc = new PiAccounts({ store, resolvePi: () => info, isVmAccount: vm });
    const dir = path.join(vmAccountRoot('pi'), 'guest001');
    const local = path.join(tmp, 'home', 'pi-accounts', 'local001');
    onTestFinished(async () => { acc.dispose(); vi.restoreAllMocks(); guest.cleanup(); host.cleanup(); await cleanup(); });
    vi.spyOn(piCli, 'resolvePiInfo').mockReturnValue(info);
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('不应走宿主网络'));
    for (const remote of [false, true]) {
      const home = remote ? dir : local;
      writePiAuth(home, 'test');
      store.accountDb.write([{ op: 'add', family: 'pi', ...(remote ? guestPlace : hostPlace), account: {
        id: ref(remote).accountId, dir: home, label: 'test', provider: 'test', authType: 'apiKey', createdAt: remote ? 2 : 1,
        identityHash: piIdentity('test', readPiCredential(home, 'test')).identity!,
      } }]);
    }
    await store.accountDb.directoriesReady();
    const installed = async () => ({ kind: 'npm' as const, package: '@earendil-works/pi-coding-agent', version: '1.11.0', bin: 'pi' });
    expect(acc.list().list.map(a => a.id).sort()).toEqual(['guest001', 'local001']);
    const placed = piPlacement('local', () => acc, installed, undefined, vm);
    const bindings = { namespaceOf: (r: { accountId: string }) => vm(r.accountId) ? 'direct' : null,
      info: () => ({ mode: 'direct', placement: 'vm', state: 'ok' } as const), onChange: () => () => {} };
    const starts: DriverStart[] = [];
    const sessionDirs = new Map<string, string>();
    let running = true, leases = 0, moved = false, moveOnAcquire = false, requests = 0;
    const runtime = createLocalDualRuntime({ database: path.join(tmp, 'test.db'), accounts: {} as never, codexAccounts: {} as never, ...placed,
      createAppTools: o => ({ ...createAppTools(o), resources: createResourceResolver(() => ({ configDir: tmp, policy: {}, definitions: [], prompt: () => '' })) }),
      installed: () => ({ available: true }),
      routing: { machine: 'local', gate: new RuntimeGate(), bindings,
        route: createRouteResolver({ placeOf: r => !moved && vm(r.accountId) ? 'vm' : 'host',
          vmIdOf: r => store.accountDb.vmIdOf({ family: 'pi', id: r.accountId }), bindings }),
        forVm: sandboxForVm({ guestInstall: installed, paths: { toGuest: () => '/project', toHost: () => tmp },
          vmUse: { async acquire(_, o) {
            if (moveOnAcquire) moved = true;
            if (!running && !o.start) throw fault('vm_not_running', '已停止');
            running = true; leases++; return { release() { leases--; } };
          } }, network: { async ensure() { return { netns: 'test' }; } },
          async connect(...args) {
            return { ...await connectSandbox(...args), fetch: async () => {
              expect(leases).toBeGreaterThan(0);
              requests++;
              return new Response('guest');
            } };
          },
          host: { async open(o) {
            expect(o.site.mounts).toMatchObject([{ host: dir, guest: '/home/engine/.pi/agent', mode: 'rw' }]);
            const { a, b } = memoryLink();
            const driver = await guest.adapter.createDriver({ ...guest.ctx, cli: { command: 'guest-cli' },
              spawn(command, args, opts) {
                const at = args.indexOf('--session');
                if (args.includes('--session-dir') && opts?.cwd === '/project') {
                  const spec = starts.at(-1)!;
                  const sessions = args[args.indexOf('--session-dir') + 1];
                  sessionDirs.set(spec.sessionId, sessions);
                  if (spec.spec.persistence === 'ephemeral') expect(sessions).toBe(path.dirname(args[args.indexOf('-e') + 1]));
                  else expect(sessions).toBe(path.join(dir, 'sessions'));
                }
                if (at >= 0 && opts?.cwd === '/project') {
                  const file = args[at + 1];
                  expect(path.dirname(file)).toBe(sessionDirs.get(starts.at(-1)!.sessionId));
                  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ type: 'session', cwd: opts.cwd }) + '\n');
                }
                return guest.ctx.spawn(command, args, opts);
              },
              host: { ...guest.ctx.host, call: (op, payload) => placed.piAdapter.hostCall!(op, payload, { accountId: 'guest001' }) } });
            const start = driver.start.bind(driver);
            driver.start = (spec, emit) => {
              starts.push(spec);
              // 只在假客体边界模拟挂载，绝不在本机创建客体绝对路径。
              return start({ ...spec, account: { ...spec.account, home: dir } }, emit);
            };
            const dispose = await bindDriver(b, driver);
            b.handle('driver.init', async raw => {
              if ((raw as { install: { version: string } }).install.version !== (mismatch ? '0' : '1.11.0')) throw fault('CONFLICT', '安装信息不一致');
            });
            b.handle('driver.dispose', dispose);
            return { link: a, mount: async () => {}, close: async () => a.close() };
          } },
        }),
      },
    });
    runtime.registry.options.spawnFor = () => host.ctx.spawn;
    try {
      const engine = await runtime.registry.get('pi');
      const account = ref(true);
      if (mismatch) {
        await expect(engine.models({ account })).rejects.toThrow('安装信息不一致');
        expect(guest.children).toHaveLength(0);
        expect(host.children).toHaveLength(0);
        return;
      }
      const models = await engine.models({ account });
      expect(models.length).toBeGreaterThan(0);
      const read = () => runtime.registry.placement.vmFetch(account, 'https://example.invalid/models');
      const response = await read();
      expect(leases).toBe(1);
      expect(await response.text()).toBe('guest');
      expect(leases).toBe(0);
      const cancelled = await read();
      expect(leases).toBe(1);
      await cancelled.body!.cancel();
      expect(leases).toBe(0);
      moveOnAcquire = true;
      await expect(read()).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      moveOnAcquire = moved = false;
      expect(requests).toBe(2);
      expect(leases).toBe(0);
      expect(host.children).toHaveLength(0);
      running = false;
      expect(await engine.models({ account, fresh: true })).toEqual(models);
      await expect(read()).rejects.toMatchObject({ code: 'vm_not_running' });
      expect(running).toBe(false);
      running = true;
      const send = (s: EngineSession, messageId: string) => s.send({ messageId, content: [{ type: 'text', text: 'test' }] });
      const parent = await engine.open({ account: ref(parentVm), cwd: tmp, model: models[0].id });
      await send(parent, 'first');
      const child = await engine.open({ account: ref(!parentVm), cwd: tmp, model: models[0].id, kind: 'delegate', parent: { sessionId: parent.sessionId } });
      await send(child, 'child');
      await waitFor(() => guest.requests.length === 1 && host.requests.length === 1);
      const session = parentVm ? parent : child;
      expect(starts[0]).toMatchObject({ cwd: '/project', account: { home: '/home/engine/.pi/agent', env: { PI_CODING_AGENT_DIR: '/home/engine/.pi/agent' } } });
      await session.close({ drain: true });
      guest.scripts.push([{ kind: 'gate', id: 'hold' }]);
      await send(session, 'resume');
      await waitFor(() => guest.requests.length === 2);
      expect(await session.interrupt()).toBe(true);
      guest.gate('hold').release();
      await session.close({ drain: true });
      await send(session, 'after-idle');
      await waitFor(() => guest.requests.length === 3);
      await session.close({ drain: true });
      expect(starts).toHaveLength(3);
      const native = { kind: 'file' as const, id: session.sessionId + '.jsonl' };
      expect(starts[2].native).toEqual(native);
      const file = path.join(dir, 'sessions', native.id);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ type: 'session', cwd: '/project' });
      fs.appendFileSync(file, JSON.stringify({ type: 'compaction', timestamp: new Date().toISOString() }) + '\n');
      expect(await placed.piAdapter.compactedAfter!({ accountId: account.accountId, native, cwd: tmp, since: 0 })).toBe(true);
      const once = await engine.open({ account, cwd: tmp, model: models[0].id, kind: 'oneshot', ephemeral: true, unattended: true });
      await send(once, 'once');
      await waitFor(() => guest.requests.length === 4);
      await once.close({ drain: true });
      expect(starts.at(-1)?.spec.persistence).toBe('ephemeral');
      expect(sessionDirs.get(session.sessionId)).toBe(path.join(dir, 'sessions'));
      expect(sessionDirs.get(once.sessionId)).toBeTruthy();
      expect(sessionDirs.get(once.sessionId)).not.toBe(path.join(dir, 'sessions'));
      expect(fs.existsSync(path.join(dir, 'sessions', once.sessionId + '.jsonl'))).toBe(false);
      expect(host.requests).toHaveLength(1);
      expect(request).not.toHaveBeenCalled();
    } finally { await runtime.dispose(); expect(leases).toBe(0); }
  });

  it('生产路由开放 Codex 和 Pi', () => {
    expect(supportsVm('codex')).toBe(true);
    expect(supportsVm('pi')).toBe(true);
  });
});
