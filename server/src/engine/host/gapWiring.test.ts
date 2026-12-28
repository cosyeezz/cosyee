import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverContext, DriverProcess, EngineAdapter, EngineDriver } from '../contract.js';
import { fault } from '../contract.js';
import { REQUIRED_CAPS, type EngineModel } from '@cosyee/shared';
import { createCodexDriver } from '../adapters/codex/driver.js';
import { createAgyDriver } from '../adapters/agy/driver.js';
import { testSessionSpec } from '../testing/specFixture.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { GenericDelegateBackend } from './delegateBackend.js';
import { DualApplication } from './application.js';
import { createLocalDualRuntime } from './assemble.js';
import { openSession } from '../consumers/session.js';
import { createAppTools } from './appTools.js';
import { piPlacement } from './piPlacement.js';
import { StateStore } from '../../workspaces.js';
import { Accounts } from '../../accounts/index.js';
import { CodexAccounts } from '../../accounts/codex.js';
import { PiAccounts } from '../../accounts/pi.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cosyee-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('cosyee-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createFakeRpcProc(
  pid: number,
  onRequest: (msg: Record<string, any>, respond: (res: Record<string, any>) => void, failRpc: (code: number, message: string) => void) => void,
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new PassThrough(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
  let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited: DriverProcess['exited'] = new Promise(resolve => { resolveExit = resolve; });
  let closed = false;
  const exit = (code = 0) => {
    if (closed) return;
    closed = true;
    resolveExit({ code, signal: null });
  };
  const send = (obj: Record<string, any>) => {
    if (!closed) stdout.write(JSON.stringify(obj) + '\n');
  };
  let buf = '';
  stdin.on('data', chunk => {
    buf += chunk.toString();
    for (let idx; (idx = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id == null) continue;
      onRequest(
        msg,
        result => send({ jsonrpc: '2.0', id: msg.id, result }),
        (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } }),
      );
    }
  });
  return {
    proc: {
      child,
      pid,
      exited,
      async stop() { exit(0); await exited; },
    } satisfies DriverProcess,
    send,
    stderr,
    exit,
  };
}

describe('块 8 补缺口：模型强刷、完整字段与旧响应防覆盖', () => {
  it('LocalEngine.models 强刷不复用在途普通加载，GenericDelegateBackend.models 保留完整档位元数据', async () => {
    const cwd = makeTmp('engine-models');
    const calls: boolean[] = [];
    let resolveSlow!: (list: EngineModel[]) => void;
    const slowPromise = new Promise<EngineModel[]>(r => { resolveSlow = r; });
    const freshModel: EngineModel = {
      id: 'gpt-5.4',
      label: 'GPT 5.4',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      effortDescriptions: { high: '深度推理', xhigh: '极限推理' },
      unsupportedEfforts: ['minimal'],
      isDefault: true,
    };
    const driver: EngineDriver = {
      probe: async () => ({ available: true, cliVersion: '1.0.0' }),
      models: async (_account, o) => {
        const isFresh = o?.fresh === true;
        calls.push(isFresh);
        if (!isFresh) return slowPromise;
        return [freshModel];
      },
      inventory: async () => ({ tools: [], mcp: [] }),
      start: async () => { throw fault('UNSUPPORTED', 'not used'); },
      release: async () => {},
      dispose: async () => {},
    };
    const adapter: EngineAdapter = {
      type: 'codex',
      label: 'Codex',
      icon: 'codex',
      history: 'runtime',
      capabilities: REQUIRED_CAPS.map(id => ({ id, version: 1 })),
      accounts: async () => [{
        ref: { machine: 'local', type: 'codex', accountId: 'acc1' },
        label: 'Account 1',
        state: 'ready',
        isDefault: true,
      }],
      defaultAccount: async () => 'acc1',
      site: async () => ({ home: cwd, env: {}, mounts: [] }),
      guestInstall: async () => ({ kind: 'npm', package: '@openai/codex', bin: 'codex', version: '0.179.0' }),
      createDriver: async () => driver,
    };
    const registry = createHostTestRegistry([adapter]);
    const engine = await registry.get('codex');
    const accounts = await engine.accounts();
    const descriptor = await engine.describe();
    const backend = new GenericDelegateBackend(registry, descriptor, accounts);

    // 发起普通加载（挂起），随后立即发起 refresh 强刷
    const normalReq = backend.models({ cwd, accountId: 'acc1', refresh: false });
    await new Promise(r => setTimeout(r, 15));
    const freshRes = await backend.models({ cwd, accountId: 'acc1', refresh: true });

    expect(calls).toEqual([false, true]);
    expect(freshRes.models).toEqual([{
      value: 'gpt-5.4',
      displayName: 'GPT 5.4',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      effortDescriptions: { high: '深度推理', xhigh: '极限推理' },
      unsupportedEfforts: ['minimal'],
      isDefault: true,
    }]);
    expect(freshRes.current).toEqual({ model: 'gpt-5.4', effort: 'high' });

    resolveSlow([{ id: 'old-model', label: 'Old', efforts: ['low'] }]);
    const normalRes = await normalReq;
    expect(normalRes.models[0]?.value).toBe('old-model');
    await registry.dispose();
  });

  it('CodexDriver 与 AgyDriver 模型 60 秒缓存支持 fresh 强刷，且慢的旧响应不覆盖新结果', async () => {
    const cwd = makeTmp('driver-models');
    // 1. CodexDriver
    let codexCount = 0;
    let releaseFirstCodex!: () => void;
    const firstCodexGate = new Promise<void>(r => { releaseFirstCodex = r; });
    const codexProcs: ReturnType<typeof createFakeRpcProc>[] = [];
    const codexCtx: DriverContext = {
      workDir: cwd,
      machine: 'local',
      platform: process.platform,
      cli: { command: 'fake-codex', version: '0.179.0' },
      log() {},
      host: { async call() { return null; }, async api() { throw Error(); }, async callTool() { throw Error(); } },
      async fetch() { throw Error(); },
      spawn: () => {
        const p = createFakeRpcProc(100 + codexProcs.length, async (msg, respond) => {
          if (msg.method === 'initialize') return respond({ userAgent: 'codex/0.179.0' });
          if (msg.method === 'model/list') {
            const turn = ++codexCount;
            if (turn === 1) await firstCodexGate;
            return respond({
              data: [{ model: `m-${turn}`, displayName: `Model ${turn}`, supportedReasoningEfforts: ['medium'], isDefault: true }],
              nextCursor: null,
            });
          }
          respond({});
        });
        codexProcs.push(p);
        return p.proc;
      },
    };
    const codexDriver = createCodexDriver(codexCtx);
    const acc = { accountId: 'c1', home: cwd, env: {} };
    const p1 = codexDriver.models(acc);
    await new Promise(r => setTimeout(r, 20));
    const p2 = codexDriver.models(acc, { fresh: true });
    expect((await p2).map(m => m.id)).toEqual(['m-2']);
    releaseFirstCodex();
    expect((await p1).map(m => m.id)).toEqual(['m-1']);
    // 缓存里保留的是新结果 m-2，不被迟到的 m-1 覆盖
    expect((await codexDriver.models(acc)).map(m => m.id)).toEqual(['m-2']);
    expect(codexCount).toBe(2);
    await codexDriver.dispose();

    // 2. AgyDriver
    let agyCount = 0;
    let releaseFirstAgy!: () => void;
    const firstAgyGate = new Promise<void>(r => { releaseFirstAgy = r; });
    const hostCalls: Array<{ op: string; payload: unknown }> = [];
    const agyCtx: DriverContext = {
      workDir: cwd,
      machine: 'local',
      platform: process.platform,
      cli: { command: 'fake-agy', version: '1.6.4' },
      log() {},
      host: {
        async call(op, payload) { hostCalls.push({ op, payload }); return null; },
        async api() { throw Error(); },
        async callTool() { throw Error(); },
      },
      async fetch() { throw Error(); },
      spawn: () => {
        const idx = ++agyCount;
        const p = createFakeRpcProc(500 + idx, async (msg, respond) => {
          if (msg.method === 'initialize') return respond({ protocolVersion: 1 });
          if (msg.method === 'session/new') {
            if (idx === 1) await firstAgyGate;
            return respond({
              sessionId: `s-${idx}`,
              models: { currentModelId: `agy-${idx}`, availableModels: [{ modelId: `agy-${idx}`, name: `Agy ${idx}` }] },
              modes: { availableModes: [{ id: 'auto' }] },
            });
          }
          respond({});
        });
        return p.proc;
      },
    };
    const agyDriver = createAgyDriver(agyCtx);
    const a1 = agyDriver.models(acc);
    await new Promise(r => setTimeout(r, 20));
    const a2 = agyDriver.models(acc, { fresh: true });
    expect((await a2).map(m => m.id)).toEqual(['agy-2']);
    releaseFirstAgy();
    expect((await a1).map(m => m.id)).toEqual(['agy-1']);
    expect((await agyDriver.models(acc)).map(m => m.id)).toEqual(['agy-2']);
    const agySess = await agyDriver.start({
      sessionId: 'agy-sess-1',
      account: acc,
      cwd,
      systemPrompt: '',
      spec: testSessionSpec('agy', 'delegate', { sessionId: 'agy-sess-1', unattended: false }),
      resources: { revision: 'r1', tools: {}, skills: [], mcp: [], cosyeeTools: [] },
    }, () => {});
    expect(hostCalls).toContainEqual({ op: 'procReady', payload: { pid: 503 } });
    await agySess.close();
    await agyDriver.dispose();
  });
});

describe('块 8 补缺口：Codex 额度回写、账号探测、换代隔离与协议不兼容', () => {
  it('CodexDriver 上报运行帧限额、支持 account/rateLimits 探测（apiKey 返回 null）、识别并清除协议不兼容且隔离旧代迟到事件', async () => {
    const cwd = makeTmp('codex-callbacks');
    const observedRates: unknown[] = [];
    const incompatibleEvents: string[] = [];
    let authType: 'chatgpt' | 'apiKey' = 'chatgpt';
    let holdRates = false;
    let releaseRates: (() => void) | undefined;
    let failMethodNotFound = false;
    const procs: Array<{ id: number; fake: ReturnType<typeof createFakeRpcProc> }> = [];
    let poolRef: import('../adapters/codex/pool.js').CodexPool | undefined;

    const ctx: DriverContext = {
      workDir: cwd,
      machine: 'local',
      platform: process.platform,
      cli: { command: 'fake-codex', version: '0.179.0' },
      log() {},
      host: {
        async call(op, payload) {
          if (op === 'observeRateLimits') observedRates.push(payload);
          if (op === 'protocolIncompatible') incompatibleEvents.push((payload as { reason: string }).reason);
          return null;
        },
        async api() { throw Error(); },
        async callTool() { throw Error(); },
      },
      async fetch() { throw Error(); },
      spawn: () => {
        const id = procs.length + 1;
        const fake = createFakeRpcProc(1000 + id, (msg, respond, failRpc) => {
          if (msg.method === 'initialize') return respond({ userAgent: 'codex/0.179.0' });
          if (msg.method === 'thread/start') return respond({ thread: { id: 'th-gap-1' } });
          if (msg.method === 'thread/compact/start') {
            return failRpc(-32601, 'Method not found: thread/compact/start');
          }
          if (failMethodNotFound && msg.method === 'model/list') {
            return failRpc(-32601, 'Method not found: model/list');
          }
          if (msg.method === 'account/read') {
            return respond({
              account: authType === 'chatgpt'
                ? { type: 'chatgpt', email: 'u@example.test', planType: 'plus' }
                : { type: 'apiKey' },
              requiresOpenaiAuth: false,
            });
          }
          if (msg.method === 'account/rateLimits/read') {
            if (holdRates) { releaseRates = () => respond({}); return; }
            return respond({
              rateLimits: { planType: 'plus', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1800000000 } },
            });
          }
          if (msg.method === 'model/list') {
            return respond({ data: [{ model: 'gpt-5', displayName: 'GPT-5', supportedReasoningEfforts: ['high'], isDefault: true }], nextCursor: null });
          }
          respond({});
        });
        procs.push({ id, fake });
        return fake.proc;
      },
    };

    const driver = createCodexDriver(ctx, { onPool: p => { poolRef = p; } });
    const acc = { accountId: 'acc-1', home: cwd, env: {} };

    // 1. inspect account & rateLimits
    const info = await driver.inspect!(acc, 'account');
    expect(info).toEqual({
      account: { type: 'chatgpt', email: 'u@example.test', planType: 'plus' },
      requiresOpenaiAuth: false,
    });
    const rawLimits = await driver.inspect!(acc, 'rateLimits');
    expect(rawLimits).toMatchObject({ rateLimits: { planType: 'plus' } });

    // apiKey 账号查限额返回 null
    authType = 'apiKey';
    expect(await driver.inspect!(acc, 'rateLimits')).toBeNull();
    authType = 'chatgpt';

    // 2. 运行帧 account/rateLimits/updated 回写
    const firstProc = procs[0]!.fake;
    firstProc.send({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { planType: 'pro', primary: { usedPercent: 42, windowDurationMins: 300 } } },
    });
    await new Promise(r => setTimeout(r, 15));
    expect(observedRates).toHaveLength(1);
    expect(observedRates[0]).toMatchObject({ rateLimits: { planType: 'pro' } });

    // 推送与 inspect 都不能代替本次 RPC。
    expect((await driver.quota!(acc))?.[0].usedPercent).toBe(25);
    authType = 'apiKey';
    expect(await driver.quota!(acc)).toBeNull();
    authType = 'chatgpt';

    // 读取已在途，取消必须先于 RPC 回包完成。
    holdRates = true;
    const controller = new AbortController();
    const pending = driver.quota!(acc, { signal: controller.signal }).then(() => '返回', () => '中断');
    try {
      await vi.waitFor(() => expect(releaseRates).toBeDefined());
      controller.abort();
      expect(await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve('仍在等待')))])).toBe('中断');
    } finally {
      holdRates = false;
      releaseRates?.();
      await pending;
    }

    // 3. 账号换代（retire accountId）：旧常驻进程退役、新请求起新进程，旧进程迟到帧不再污染新代
    expect(poolRef!.residents('acc-1')).toBe(1);
    poolRef!.retire(undefined, { accountId: 'acc-1' });
    await driver.models(acc);
    expect(procs.length).toBe(2);

    // 4. 可选方法 thread/compact/start 返回 -32601 时压缩失败但不标记整个池协议不兼容
    const compactEvents: Array<{ kind: string; data?: any }> = [];
    const sess = await driver.start({
      cwd, sessionId: 'gap-compact', account: acc, systemPrompt: '',
      spec: testSessionSpec('codex', 'delegate', { sessionId: 'gap-compact', unattended: false }),
      resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] },
    }, e => compactEvents.push(e));
    await sess.compact!({});
    await new Promise(r => setTimeout(r, 20));
    expect(compactEvents.some(e => e.kind === 'compaction' && e.data?.phase === 'failed')).toBe(true);
    expect(poolRef!.protocolIncompatible()).toBeNull();
    expect(incompatibleEvents).toHaveLength(0);
    await sess.close();

    // 5. 核心方法协议不兼容（-32601）标记与清除
    failMethodNotFound = true;
    await expect(driver.models(acc, { fresh: true })).rejects.toThrow(/协议不兼容/);
    expect(poolRef!.protocolIncompatible()).toMatch(/Codex CLI 与委派所需的协议不兼容/);
    expect(incompatibleEvents.length).toBeGreaterThanOrEqual(1);

    poolRef!.clearIncompatible();
    expect(poolRef!.protocolIncompatible()).toBeNull();
    await driver.dispose();
  });
});

describe('块 8 补缺口：DualApplication.opened 与 LocalDualRuntime 账号生命周期接口', () => {
  it('opened 不触发懒加载；stop/reset/retire 与 codex 协议不兼容清除协同工作', async () => {
    const tmp = makeTmp('dual-runtime');
    vi.stubEnv('COSYEE_HOME', tmp);
    const store = new StateStore(path.join(tmp, 'state.json'));
    const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    accounts.init();
    const codexAccounts = new CodexAccounts({ store, resolveCodex: () => null });
    codexAccounts.init();

    let initCalls = 0;
    const protocolChanges: Array<string | null> = [];
    const dual = new DualApplication(() => {
      initCalls++;
      return {
        accounts,
        codexAccounts,
        database: path.join(tmp, 'engine.sqlite'),
        onCodexProtocolChange: reason => protocolChanges.push(reason),
      };
    });

    // opened 在未打开时为 undefined 且不触发 options()
    expect(dual.opened).toBeUndefined();
    expect(initCalls).toBe(0);

    const runtime = dual.open();
    expect(dual.opened).toBe(runtime);
    expect(initCalls).toBe(1);

    expect(runtime.running('codex', 'default')).toBe(0);
    expect(runtime.busy('codex', 'default')).toBe(0);
    expect(runtime.pids('codex', 'default')).toEqual([]);
    expect(runtime.stop('codex', 'default')).toBe(true);
    runtime.reset('codex', 'default');
    runtime.retire('codex');
    expect(runtime.codexProtocolIncompatible()).toBeNull();
    runtime.clearCodexIncompatible();
    expect(protocolChanges).toEqual([]);

    await dual.dispose();
    expect(dual.opened).toBeUndefined();
    accounts.dispose();
    codexAccounts.dispose();
    store.closeAccounts();
  });

  it('createLocalDualRuntime().stopAll(type, force)：忙时非强制拦截、强制关闭并换代、空闲关闭并换代', async () => {
    const tmp = makeTmp('stop-all');
    vi.stubEnv('COSYEE_HOME', tmp);
    const store = new StateStore(path.join(tmp, 'state.json'));
    const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    accounts.init();
    const codexAccounts = new CodexAccounts({ store, resolveCodex: () => null });
    codexAccounts.init();
    let closedCount = 0;
    let promptRunning = false;
    let releasePrompt: (() => void) | null = null;
    let driverCreates = 0;
    let driverDisposes = 0;

    const fakeAdapter: EngineAdapter = {
      type: 'kirocli',
      label: 'Kiro Test',
      icon: '',
      history: 'runtime',
      capabilities: REQUIRED_CAPS.map(id => ({ id, version: 1 })),
      accounts: async () => [{ ref: { machine: 'local', type: 'kirocli', accountId: 'a1' }, label: 'A1', state: 'ready', isDefault: true }],
      defaultAccount: async () => 'a1',
      site: async () => ({ home: path.join(tmp, 'home'), env: {}, unset: [], mounts: [] }),
      guestInstall: async () => ({ kind: 'npm', package: 'fake', bin: 'fake', version: '1.0' }),
      createDriver: async (): Promise<EngineDriver> => {
        driverCreates++;
        return {
          probe: async () => ({ available: true, version: '1.0' }),
          models: async () => [{ id: 'auto', label: 'Auto', isDefault: true, efforts: [] }],
          inventory: async () => ({ tools: [], mcp: [] }),
          release: async () => {},
          start: async (_spec, emit) => {
            let ended = false;
            return {
              native: null,
              prompt: async (turn) => {
                promptRunning = true;
                emit({ kind: 'turn.start', data: { turnId: turn.turnId, startedBy: 'message', messageIds: turn.messages.map(m => m.messageId), startedAt: Date.now() } });
                void new Promise<void>(r => { releasePrompt = r; }).then(() => {
                  promptRunning = false;
                  if (!ended) emit({ kind: 'turn.end', data: { outcome: 'ok', text: 'done' } });
                });
              },
              interrupt: async () => { releasePrompt?.(); },
              configure: async () => ({}),
              reply: async () => ({ ok: true }),
              inventory: async () => ({ tools: [], mcp: [] }),
              close: async () => {
                if (ended) return;
                ended = true;
                closedCount++;
                releasePrompt?.();
                emit({ kind: 'exit', data: { reason: 'closed' } });
              },
            };
          },
          dispose: async () => { driverDisposes++; },
        };
      },
    };

    const runtime = createLocalDualRuntime({
      accounts,
      codexAccounts,
      createAppTools,
      database: path.join(tmp, 'engine.sqlite'),
    });
    runtime.registry.register(fakeAdapter);

    // 1. 有任务在跑且不 force -> { stopped: false, running: 1 } 且会话不受影响
    const b1 = await openSession(runtime.registry, {
      type: 'kirocli',
      accountId: 'a1',
      cwd: tmp,
      resources: {},
    }, 'delegate');
    const sendPromise = b1.session.send({ messageId: 'm1', content: [{ type: 'text', text: 'work' }] });
    await vi.waitFor(() => expect(promptRunning).toBe(true));
    expect(runtime.stopAll('kirocli', false)).toEqual({ stopped: false, running: 1 });
    expect(closedCount).toBe(0);
    expect(runtime.running('kirocli')).toBe(1);

    // 2. force -> 会话关闭，返回 { stopped: true, running: 1 }
    expect(runtime.stopAll('kirocli', true)).toEqual({ stopped: true, running: 1 });
    await sendPromise.catch(() => {});
    await vi.waitFor(() => expect(closedCount).toBe(1));
    await vi.waitFor(() => expect(runtime.running('kirocli')).toBe(0));
    await vi.waitFor(() => expect(driverDisposes).toBeGreaterThanOrEqual(1));

    // 3. 空闲会话 -> 非 force 也能关闭并触发换代（后续打开重新创建驱动）
    const createsBeforeIdle = driverCreates;
    const disposesBeforeIdle = driverDisposes;
    const b2 = await openSession(runtime.registry, {
      type: 'kirocli',
      accountId: 'a1',
      cwd: tmp,
      resources: {},
    }, 'delegate');
    await b2.session.warm();
    expect(runtime.running('kirocli')).toBe(1);
    expect(runtime.busy('kirocli')).toBe(0);
    expect(runtime.stopAll('kirocli', false)).toEqual({ stopped: true, running: 0 });
    await vi.waitFor(() => expect(closedCount).toBe(2));
    await vi.waitFor(() => expect(runtime.running('kirocli')).toBe(0));
    await vi.waitFor(() => expect(driverDisposes).toBeGreaterThan(disposesBeforeIdle));
    const b3 = await openSession(runtime.registry, {
      type: 'kirocli',
      accountId: 'a1',
      cwd: tmp,
      resources: {},
    }, 'delegate');
    await b3.session.warm();
    expect(driverCreates).toBeGreaterThan(createsBeforeIdle);
    await b3.session.close();
    await runtime.dispose();
    accounts.dispose();
    codexAccounts.dispose();
    store.closeAccounts();
  });
});

describe('块 8 补缺口：Pi 压缩兜底设置写入与认证状态回写', () => {
  it('piPlacement 在模型读取后写回 settings.json 压缩设置、启动前复用缓存，并正确回写 noteAuthError/noteAuthOk', async () => {
    const tmp = makeTmp('pi-gap');
    const root = path.join(tmp, 'pi-accounts');
    vi.stubEnv('COSYEE_HOME', tmp);
    vi.stubEnv('COSYEE_PI_ACCOUNTS_DIR', root);
    const store = new StateStore(path.join(tmp, 'state.json'));
    const piAccounts = new PiAccounts({
      store,
      resolvePi: () => ({ rawPath: 'fake-pi', cliJs: '/fake/pi.js', pkgRoot: null, installKind: 'npm' }),
    });
    piAccounts.init();
    // 写入一个已登录的 API Key 账号
    const { loginFacade } = await import('../../accounts/managerLoginTestHelper.js');
    const login = loginFacade('pi', piAccounts, store.accountDb);
    try {
      await login.add({ method: 'apiKey', provider: 'anthropic', apiKey: 'sk-ant-test-key-123456', label: 'Pi 测试' });
    } finally { await login.facade.dispose(); }
    const acc = piAccounts.list().list[0]!;
    expect(acc.loggedIn).toBe(true);
    const accDir = piAccounts.accountFor(acc.id)!.dir;

    const placed = piPlacement('local', () => piAccounts, async () => ({
      kind: 'npm', package: '@earendil-works/pi-coding-agent', bin: 'pi', version: '1.11.0',
    }));

    const ctx = { accountId: acc.id };
    const prep1 = await placed.piAdapter.hostCall!('prepare', {}, ctx) as { ticket: number };
    expect(typeof prep1?.ticket).toBe('number');

    // noteModels 按上下文窗口写入 settings.json 的 compaction.modelOverrides
    await placed.piAdapter.hostCall!('noteModels', {
      ticket: prep1.ticket,
      models: [{ provider: 'anthropic', id: 'claude-sonnet-4-5', contextWindow: 200000 }],
    }, ctx);
    const settingsFile = path.join(accDir, 'settings.json');
    expect(fs.existsSync(settingsFile)).toBe(true);
    const settings1 = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(settings1.compaction?.enabled).toBe(true);
    expect(settings1.compaction?.modelOverrides?.['anthropic/claude-sonnet-4-5']?.reserveTokens).toBeGreaterThan(0);

    // 迟到的旧 ticket 不会覆盖新结果
    await placed.piAdapter.hostCall!('noteModels', {
      ticket: prep1.ticket - 1,
      models: [{ provider: 'anthropic', id: 'claude-sonnet-4-5', contextWindow: 0 }],
    }, ctx);
    const settingsAfterStale = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(settingsAfterStale.compaction?.modelOverrides?.['anthropic/claude-sonnet-4-5']?.reserveTokens)
      .toBe(settings1.compaction.modelOverrides['anthropic/claude-sonnet-4-5'].reserveTokens);

    // 删掉 settings.json 后，下次 prepare 在启动进程前用缓存的模型列表自动补回
    fs.unlinkSync(settingsFile);
    await placed.piAdapter.hostCall!('prepare', {}, ctx);
    expect(fs.existsSync(settingsFile)).toBe(true);

    // noteAuth 认证失败标为未登录，认证成功后恢复已登录
    await placed.piAdapter.hostCall!('noteAuth', { ok: false, message: '401 Unauthorized: invalid api key' }, ctx);
    expect(piAccounts.loggedIn(acc.id)).toBe(false);
    await placed.piAdapter.hostCall!('noteAuth', { ok: true }, ctx);
    expect(piAccounts.loggedIn(acc.id)).toBe(true);

    // createLocalDualRuntime 正常注册 piAdapter
    const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    accounts.init();
    const codexAccounts = new CodexAccounts({ store, resolveCodex: () => null });
    codexAccounts.init();
    const runtime = createLocalDualRuntime({
      accounts,
      codexAccounts,
      createAppTools,
      piAdapter: placed.piAdapter,
      database: path.join(tmp, 'dual.sqlite'),
    });
    await runtime.dispose();
    piAccounts.dispose();
    accounts.dispose();
    codexAccounts.dispose();
    store.closeAccounts();
  });
});
