import { fileAccountSites } from './claudeAccounts.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgyQuota, DelegateBackendId, EngineModel, QuotaWindow } from '@cosyee/shared';
import { AgyAccounts } from '../../accounts/agy.js';
import { StateStore } from '../../workspaces.js';
import { AccountSites } from '../adapters/claude/accounts.js';
import { ClaudeSession } from '../adapters/claude/session.js';
import type { DriverContext, DriverEvent, DriverStart, EngineAdapter, EngineDriver } from '../contract.js';
import { testDriverStart } from '../testing/specFixture.js';
import { accountReady } from '../runtime/ready.js';
import { isTesting, testingAccount } from '../runtime/diagnostic.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { accountVmIO } from './virtualPlacement.js';
import { ACCOUNT_TEST_REPLY_MAX, createEngineRunnerFactory, runAccountTest } from './oneshotRunner.js';
import { createKit } from './oneshotTestKit.js';

const tempDirs: string[] = [];
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('runAccountTest 统一账号测试', () => {
  it('六家账号（claude/agy/codex/codebuddy/dsh/pi）本机测试均走新引擎并截断过长回复', async () => {
    const cwd = mkTempDir('cosyee-acct-test-');
    const families: DelegateBackendId[] = ['claude', 'agy', 'codex', 'codebuddy', 'dsh', 'pi'];
    const kit = createKit(families.map((type) => ({
      type,
      capabilities: ['effort'],
      accounts: [{ id: `${type}-1` }],
      models: [{ id: `${type}-picked`, label: `${type}-picked`, efforts: ['low'], defaultEffort: 'low', images: false, isDefault: true }],
    })));
    onTestFinished(() => kit.dispose());

    const longReply = 'X'.repeat(ACCOUNT_TEST_REPLY_MAX + 50);
    for (const type of families) {
      kit.plan(type, `${type}-1`, (ctx) => {
        ctx.settings(`${type}-picked`, 'low');
        ctx.assistant(longReply);
        ctx.ok(longReply);
      });
    }

    for (const type of families) {
      const res = await runAccountTest(
        {
          namespaceOf: () => null,
          vmUse: { acquire: async () => ({ release() {} }) },
          factory: (accountId) => createEngineRunnerFactory({
            registry: kit.registry,
            cwd,
            candidates: () => [accountId],
          }),
          models: async () => [{ id: `${type}-picked`, label: `${type}-picked` } as EngineModel],
        },
        {
          type,
          id: `${type}-1`,
          pickModel: (models) => ({ model: models[0]?.id ?? null, effort: 'low' }),
          prompt: 'Reply with OK only.',
          timeoutMs: 5000,
        },
      );
      expect(res.ok, `${type} failed: ${res.error}`).toBe(true);
      expect(res.model).toBe(`${type}-picked`);
      expect(res.reply?.length).toBe(ACCOUNT_TEST_REPLY_MAX);
    }

    expect(kit.starts.map((s) => s.type)).toEqual(families);
  });

  it('停用账号测试放行，但并发普通会话与测试后普通会话仍被拒绝（无缓存污染）', async () => {
    const cwd = mkTempDir('cosyee-acct-disabled-');
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'sub-1', state: 'disabled' }] }]);
    onTestFinished(() => kit.dispose());

    let releaseTest!: () => void;
    const testStarted = new Promise<void>((resolve) => {
      releaseTest = resolve;
    });
    let finishTest!: () => void;
    const holdTest = new Promise<void>((resolve) => {
      finishTest = resolve;
    });

    kit.plan('claude', 'sub-1', async (ctx) => {
      releaseTest();
      await holdTest;
      ctx.assistant('OK');
      ctx.ok('OK');
    });

    const sharedFactory = createEngineRunnerFactory({
      registry: kit.registry,
      cwd,
      candidates: () => ['sub-1'],
    });

    const testPromise = runAccountTest(
      {
        namespaceOf: () => null,
        vmUse: { acquire: async () => ({ release() {} }) },
        factory: () => sharedFactory,
      },
      {
        type: 'claude',
        id: 'sub-1',
        model: 'claude-sonnet-4-6',
        prompt: 'Reply with OK only.',
        timeoutMs: 5000,
      },
    );

    // 等停用账号的测试确实进入引擎会话
    await testStarted;

    // 1. 测试进行中：另一条异步链里的普通会话（直接 engine.open）仍被拒绝
    const engine = await kit.registry.get('claude');
    await expect(
      engine.open({
        account: { machine: 'local', type: 'claude', accountId: 'sub-1' },
        cwd,
        kind: 'chat',
      }),
    ).rejects.toThrow(/已停用/);

    // 2. 测试进行中：另一条异步链里的普通翻译（共享 factory）仍被拒绝
    const concurrentRunner = sharedFactory.create({ backend: 'claude', group: 'claude', model: 'claude-sonnet-4-6' });
    await expect(
      concurrentRunner.run({ text: 'hello', lang: 'zh', signal: new AbortController().signal, onDelta: () => {} }),
    ).rejects.toThrow(/已停用/);
    concurrentRunner.dispose();

    // 放行测试结束
    finishTest();
    const res = await testPromise;
    expect(res.ok).toBe(true);
    expect(res.reply).toBe('OK');

    // 3. 测试结束后：普通会话与共享 factory 翻译仍被拒绝（accountCache 未被污染）
    await expect(
      engine.open({
        account: { machine: 'local', type: 'claude', accountId: 'sub-1' },
        cwd,
        kind: 'chat',
      }),
    ).rejects.toThrow(/已停用/);

    const afterRunner = sharedFactory.create({ backend: 'claude', group: 'claude', model: 'claude-sonnet-4-6' });
    await expect(
      afterRunner.run({ text: 'hello', lang: 'zh', signal: new AbortController().signal, onDelta: () => {} }),
    ).rejects.toThrow(/已停用/);
    afterRunner.dispose();

    // 只有测试本身真正启动过 1 次会话
    expect(kit.starts).toHaveLength(1);
  });

  it('未登录停用账号与虚拟机停用账号均不放行', async () => {
    const cwd = mkTempDir('cosyee-acct-vm-disabled-');
    // 1. accountReady：auth-required 即使在 testingAccount 中也不放行；其他账号 id 也不放行
    await testingAccount({ type: 'claude', accountId: 'a1' }, async () => {
      expect(accountReady({ type: 'claude', accountId: 'a1' }, { state: 'disabled' })).toBeUndefined();
      expect(accountReady({ type: 'claude', accountId: 'a1' }, { state: 'auth-required' })?.error.message).toMatch(/还没登录/);
      expect(accountReady({ type: 'claude', accountId: 'a2' }, { state: 'disabled' })?.error.message).toMatch(/已停用/);
    });
    expect(isTesting('claude', 'a1')).toBe(false);

    // 2. 虚拟机停用账号（namespaceOf 返回非空字符串）不进入 testingAccount，保持拒绝
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'vm-1', state: 'disabled' }] }]);
    onTestFinished(() => kit.dispose());

    const res = await runAccountTest(
      {
        namespaceOf: () => 'ns-vm-1',
        vmUse: { acquire: async () => ({ release() {} }) },
        factory: (accountId) => createEngineRunnerFactory({ registry: kit.registry, cwd, candidates: () => [accountId] }),
      },
      {
        type: 'claude',
        id: 'vm-1',
        model: 'claude-sonnet-4-6',
        prompt: 'Reply with OK only.',
        timeoutMs: 5000,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/已停用/);
    expect(kit.starts).toHaveLength(0);
  });

  it('AccountSites.resolve 仅在测试中放行已登录的停用账号，未登录停用账号仍拒绝', async () => {
    const baseHome = mkTempDir('cosyee-claude-sites-');
    fs.mkdirSync(path.join(baseHome, 'd-logged'), { recursive: true });
    fs.mkdirSync(path.join(baseHome, 'd-unlogged'), { recursive: true });
    const sites = new AccountSites({ ...fileAccountSites(),
      machine: 'local',
      baseHome,
      accounts: {
        listAsync: async () => ({
          list: [
            { id: 'd-logged', label: '停用已登', active: false, loggedIn: true, disabled: true, isDefault: false, activeSessions: 0, createdAt: 1 },
            { id: 'd-unlogged', label: '停用未登', active: false, loggedIn: false, disabled: true, isDefault: false, activeSessions: 0, createdAt: 1 },
          ] as never,
        }),
        activeId: () => 'd-logged',
        subagentClaudeId: () => 'd-logged',
        dirFor: (id) => path.join(baseHome, id),
        sessionAccountState: (id) => ({ id, missing: false }),
      },
    });

    // 非测试链：两者均拒绝
    await expect(sites.resolve('d-logged')).rejects.toThrow(/不可用|已停用/);
    await expect(sites.resolve('d-unlogged')).rejects.toThrow(/不可用|已停用/);

    // 测试链：已登录的停用账号放行，未登录的停用账号仍拒绝
    await testingAccount({ type: 'claude', accountId: 'd-logged' }, async () => {
      const resolved = await sites.resolve('d-logged');
      expect(resolved.home).toBe(path.join(baseHome, 'd-logged'));
    });
    await testingAccount({ type: 'claude', accountId: 'd-unlogged' }, async () => {
      await expect(sites.resolve('d-unlogged')).rejects.toThrow(/不可用|还没登录/);
    });
  });

  it.each(['pi', 'codebuddy'] as const)('%s 手测装配允许启动已停止的虚拟机', async type => {
    const io = accountVmIO(undefined, () => { throw Error('不应探测'); });
    const acquire = vi.fn(async () => { throw Error('模拟启动失败'); });
    const signal = new AbortController().signal;
    const namespaceOf = vi.fn(() => 'direct');
    await io.manualTest({ namespaceOf, vmUse: { acquire }, factory: vi.fn() }, type,
      { account: { id: 'guest001' }, signal }, () => ({ model: null }));
    expect(namespaceOf).toHaveBeenCalledWith({ machine: 'local', type, accountId: 'guest001' });
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ kind: 'account-test' }), { start: true, signal });
  });

  it.each([true, false])('只有显式手测可启动虚拟机：startVm=%s', async manual => {
    const acquire = vi.fn(async () => { throw Error('unavailable'); });
    const factory = vi.fn();
    const result = await runAccountTest({ namespaceOf: () => 'direct', vmUse: { acquire }, factory }, {
      type: 'codex', id: 'guest001', prompt: 'test', timeoutMs: 5000, ...(manual && { startVm: true }),
    });
    expect(result.ok).toBe(false);
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ kind: 'account-test' }), expect.objectContaining({ start: manual }));
    expect(factory).not.toHaveBeenCalled();
  });

  it('hostBlocked（namespaceOf 返回空串）返回明确提示且 0 次本机启动', async () => {
    const factory = vi.fn();
    const res = await runAccountTest(
      {
        namespaceOf: () => '',
        blockedReason: () => '该账号未绑定虚拟机网络',
        vmUse: { acquire: async () => ({ release() {} }) },
        factory,
      },
      {
        type: 'codex',
        id: 'c1',
        model: 'gpt-5.4-mini',
        prompt: 'Reply with OK only.',
        timeoutMs: 5000,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe('该账号未绑定虚拟机网络');
    expect(factory).not.toHaveBeenCalled();
  });

  it('支持外部取消信号（cancel）与超时提示', async () => {
    const cwd = mkTempDir('cosyee-acct-cancel-');
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'c1' }] }]);
    onTestFinished(() => kit.dispose());

    // 取消：plan 挂起不回复
    kit.plan('claude', 'c1', () => {});
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const canceled = await runAccountTest(
      {
        namespaceOf: () => null,
        vmUse: { acquire: async () => ({ release() {} }) },
        factory: (accountId) => createEngineRunnerFactory({ registry: kit.registry, cwd, candidates: () => [accountId] }),
      },
      {
        type: 'claude',
        id: 'c1',
        prompt: 'Reply with OK only.',
        timeoutMs: 5000,
        signal: ac.signal,
        cancelError: '用户取消了测试',
      },
    );
    expect(canceled.ok).toBe(false);
    expect(canceled.error).toBe('用户取消了测试');

    // 超时
    kit.plan('claude', 'c1', () => {});
    const timedOut = await runAccountTest(
      {
        namespaceOf: () => null,
        vmUse: { acquire: async () => ({ release() {} }) },
        factory: (accountId) => createEngineRunnerFactory({ registry: kit.registry, cwd, candidates: () => [accountId] }),
      },
      {
        type: 'claude',
        id: 'c1',
        prompt: 'Reply with OK only.',
        timeoutMs: 40,
        timeoutError: '自定义超时文案',
      },
    );
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toBe('自定义超时文案');
  });
});

describe('ClaudeSession api_retry 处理（仅限 oneshot）', () => {
  function makeSession(kind: 'oneshot' | 'chat') {
    const events: DriverEvent[] = [];
    const stop = vi.fn(async () => {});
    const spec: DriverStart = testDriverStart('claude', {
      sessionId: 's1',
      account: { accountId: 'sub-1', home: process.cwd(), env: {} },
      cwd: process.cwd(),
      kind,
      ephemeral: kind === 'oneshot',
      unattended: kind === 'oneshot',
      systemPrompt: '',
      resources: {
        tools: { disable: [] },
        skills: [],
        disabledSkills: [],
        mcp: [],
        cosyeeTools: [],
        revision: 'r1',
      },
    });
    const session = new ClaudeSession({} as DriverContext, spec, (e) => events.push(e));
    // 注入最小活跃 turn 与 stub cli，直接验证 system(api_retry) 分支
    const internal = session as unknown as {
      cli: { stop: () => Promise<void> };
      turn: { id: string; interrupted: boolean };
      system: (msg: Record<string, unknown>) => void;
    };
    internal.cli = { stop };
    internal.turn = { id: 't1', interrupted: false };
    return { events, stop, pushSystem: (msg: Record<string, unknown>) => internal.system(msg) };
  }

  it('oneshot 收到 401 api_retry 立即以“上游拒绝请求”失败并停止进程', () => {
    const { events, stop, pushSystem } = makeSession('oneshot');
    pushSystem({ type: 'system', subtype: 'api_retry', error_status: 401, error: 'authentication_failed' });

    const end = events.find((e) => e.kind === 'turn.end');
    expect(end?.kind).toBe('turn.end');
    if (end?.kind === 'turn.end') {
      expect(end.data.outcome).toBe('error');
      expect(end.data.error?.code).toBe('AUTH_REQUIRED');
      expect(end.data.error?.message).toBe('上游拒绝请求（HTTP 401 authentication_failed）');
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('oneshot 收到 429 api_retry 发 notice；超时后 runAccountTest 报“上游重试超时”', async () => {
    const { events, stop, pushSystem } = makeSession('oneshot');
    pushSystem({ type: 'system', subtype: 'api_retry', error_status: 429 });

    expect(events.some((e) => e.kind === 'notice' && e.data.code === 'api_retry' && e.data.message === 'HTTP 429')).toBe(true);
    expect(stop).not.toHaveBeenCalled();

    const cwd = mkTempDir('cosyee-retry-timeout-');
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'c1' }] }]);
    onTestFinished(() => kit.dispose());
    kit.plan('claude', 'c1', () => {
      kit.sessions.at(-1)?.emit({ kind: 'notice', data: { level: 'warn', code: 'api_retry', message: 'HTTP 429' } });
    });

    const res = await runAccountTest(
      {
        namespaceOf: () => null,
        vmUse: { acquire: async () => ({ release() {} }) },
        factory: (accountId) => createEngineRunnerFactory({ registry: kit.registry, cwd, candidates: () => [accountId] }),
      },
      {
        type: 'claude',
        id: 'c1',
        prompt: 'Reply with OK only.',
        timeoutMs: 60,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe('上游重试超时（HTTP 429）');
  });

  it('普通 chat 会话收到 401/429 api_retry 行为不变（不提前报错、不发 api_retry notice）', () => {
    const { events, stop, pushSystem } = makeSession('chat');
    pushSystem({ type: 'system', subtype: 'api_retry', error_status: 401, error: 'authentication_failed' });
    pushSystem({ type: 'system', subtype: 'api_retry', error_status: 429 });

    expect(events.some((e) => e.kind === 'turn.end')).toBe(false);
    expect(events.some((e) => e.kind === 'notice' && e.data.code === 'api_retry')).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('本机驱动额度取消与 Agy 测试后额度刷新', () => {
  it('LocalEngine.quota 透传取消信号给 driver.quota', async () => {
    const quotaCalls: Array<{ accountId: string; signal?: AbortSignal }> = [];
    const signal = new AbortController().signal;
    const driver: EngineDriver = {
      async probe() { return { available: true }; },
      async models() { return []; },
      async quota(a, o): Promise<QuotaWindow[] | null> {
        quotaCalls.push({ accountId: a.accountId, signal: o?.signal });
        return [{ id: 'gemini', label: 'Gemini', usedPercent: quotaCalls.length * 10 }];
      },
      async inventory() { return { tools: [], mcp: [] }; },
      async start() { throw new Error('unused'); },
      async release() {},
      async dispose() {},
    };
    const adapter: EngineAdapter = {
      type: 'agy',
      label: 'Antigravity',
      icon: 'agy',
      history: 'runtime',
      capabilities: [{ id: 'quota', version: 1 }],
      async accounts() {
        return [{ ref: { machine: 'local', type: 'agy', accountId: 'agy-1' }, label: 'agy-1', group: 'agy', isDefault: true, state: 'ready' }];
      },
      async defaultAccount() {
        return 'agy-1';
      },
      async site() {
        return { home: os.tmpdir(), env: {}, mounts: [] };
      },
      async guestInstall() { throw new Error('unused'); },
      async migrate({ native }) { return native; },
      async createDriver() { return driver; },
    };

    const registry = createHostTestRegistry([adapter]);
    onTestFinished(() => registry.dispose());

    const engine = await registry.get('agy');
    const ref = { machine: 'local', type: 'agy', accountId: 'agy-1' };
    const r1 = await engine.quota!(ref);
    const r2 = await engine.quota!(ref, { signal });

    expect(quotaCalls).toEqual([
      { accountId: 'agy-1', signal: undefined },
      { accountId: 'agy-1', signal },
    ]);
    expect(r1?.windows[0].usedPercent).toBe(10);
    expect(r2?.windows[0].usedPercent).toBe(20);
  });

  it('AgyAccounts.testAccount 成功后刷新额度，读取额度失败不影响测试成功', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-acct-'));
    const savedHome = process.env.COSYEE_HOME;
    const savedAgyDir = process.env.COSYEE_AGY_ACCOUNTS_DIR;
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    process.env.COSYEE_AGY_ACCOUNTS_DIR = path.join(tmp, 'agy-accounts');
    const store = new StateStore(path.join(tmp, 'state.json'));

    const freshQuota: AgyQuota = {
      groups: [{ name: 'Gemini', buckets: [{ window: '5h', percent: 75, severity: 'normal', resetsAt: null }] }],
      at: Date.now(),
    };
    const probeStatus = vi.fn()
      .mockResolvedValueOnce({ email: null, quota: freshQuota })
      .mockRejectedValueOnce(new Error('quota unavailable'));
    const runner = vi.fn((_id: string, _generation: number, _manual: boolean, run: (signal: AbortSignal) => Promise<boolean>) => run(new AbortController().signal));

    const agy = new AgyAccounts({
      store,
      runTest: async () => ({ ok: true, model: 'gemini-3-flash', ms: 12, reply: 'OK' }),
      probeStatus, livePids: () => [42], resolveAgy: () => '/fake/agy',
      spawnProbe: () => { throw new Error('无可用进程'); },
    });
    agy.bindQuotaRunner(runner);
    onTestFinished(async () => {
      agy.dispose();
      await agy.waitCleanups().catch(() => {});
      await store.idle().catch(() => {});
      store.closeAccounts();
      if (savedHome === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = savedHome;
      if (savedAgyDir === undefined) delete process.env.COSYEE_AGY_ACCOUNTS_DIR;
      else process.env.COSYEE_AGY_ACCOUNTS_DIR = savedAgyDir;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    const id = 'abcd1001';
    const dir = path.join(process.env.COSYEE_AGY_ACCOUNTS_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({
      token: { access_token: 'tok', refresh_token: 'ref' },
      auth_method: 'oauth',
      id_token_email: 'a@example.com',
    }));
    if (!store.accountDb.get({ family: 'agy', id })) {
      store.accountDb.write([{ op: 'add', family: 'agy', account: { id, label: 'Test Agy', dir, createdAt: 1 } }]);
    }

    await store.accountDb.directoriesReady();
    const r1 = await agy.testAccount(id);
    expect(r1.ok).toBe(true);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(probeStatus).toHaveBeenCalledTimes(1);
    expect(store.accountDb.get({ family: 'agy', id })?.observation?.quota.value).toMatchObject({ groups: [{ buckets: [{ percent: 75 }] }] });

    const r2 = await agy.testAccount(id);
    expect(r2.ok).toBe(true);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(probeStatus).toHaveBeenCalledTimes(2);
  });
});
