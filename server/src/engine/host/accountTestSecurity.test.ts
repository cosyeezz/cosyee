import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgyAccounts } from '../../accounts/agy.js';
import { CodeBuddyAccounts } from '../../accounts/codebuddy.js';
import { credFileIn } from '../../accounts/codebuddy-env.js';
import { CodexAccounts } from '../../accounts/codex.js';
import { DshAccounts } from '../../accounts/dsh.js';
import { DSH_ACCOUNT_META_FILE, DSH_CRED_FILE } from '../../accounts/dsh-status.js';
import { PiAccounts } from '../../accounts/pi.js';
import { StateStore } from '../../workspaces.js';
import { locateAgy, locateCodeBuddy, locateDsh } from './cliFiles.js';
import { createAgyHost } from '../adapters/agy/host.js';
import { createAgyAdapter } from '../adapters/agy/index.js';
import { ClaudeSession } from '../adapters/claude/session.js';
import { createCodeBuddyHost } from '../adapters/codebuddy/host.js';
import { createCodeBuddyAdapter } from '../adapters/codebuddy/index.js';
import { createCodexAdapter } from '../adapters/codex/index.js';
import { createDshHost } from '../adapters/dsh/host.js';
import { createDshAdapter } from '../adapters/dsh/index.js';
import { fault, type DriverContext, type DriverEvent, type DriverStart } from '../contract.js';
import { testDriverStart } from '../testing/specFixture.js';
import { testingAccount } from '../runtime/diagnostic.js';
import { accountReady } from '../runtime/ready.js';
import { createEngineRunnerFactory, runAccountTest } from './oneshotRunner.js';
import { createKit } from './oneshotTestKit.js';
import { piPlacement } from './piPlacement.js';

function makeTempStore(prefix: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const savedHome = process.env.COSYEE_HOME;
  const savedAgyDir = process.env.COSYEE_AGY_ACCOUNTS_DIR;
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  process.env.COSYEE_AGY_ACCOUNTS_DIR = path.join(tmp, 'agy-accounts');
  const store = new StateStore(path.join(tmp, 'state.json'));
  const cleanup = async () => {
    await store.idle().catch(() => {});
    store.closeAccounts();
    if (savedHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = savedHome;
    if (savedAgyDir === undefined) delete process.env.COSYEE_AGY_ACCOUNTS_DIR;
    else process.env.COSYEE_AGY_ACCOUNTS_DIR = savedAgyDir;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { tmp, store, cleanup };
}

function makeClaudeOneshotSession() {
  const events: DriverEvent[] = [];
  const stop = vi.fn(async () => {});
  const spec: DriverStart = testDriverStart('claude', {
    sessionId: 's1',
    account: { accountId: 'sub-1', home: process.cwd(), env: {} },
    cwd: process.cwd(),
    kind: 'oneshot',
    ephemeral: true,
    unattended: true,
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
  const internal = session as unknown as {
    cli: { stop: () => Promise<void> };
    turn: { id: string; interrupted: boolean };
    system: (msg: Record<string, unknown>) => void;
  };
  internal.cli = { stop };
  internal.turn = { id: 't1', interrupted: false };
  return { events, stop, pushSystem: (msg: Record<string, unknown>) => internal.system(msg) };
}

function writeAgyAuth(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'tok', refresh_token: 'ref' },
    auth_method: 'oauth',
    id_token_email: 'agy@example.com',
  }));
}

function writeCodexAuth(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-codex-test' }));
}

function writeCodeBuddyAuth(dir: string, uid = 'cb-uid-1') {
  const file = credFileIn(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    account: { uid, nickname: 'CB User', type: 'personal' },
    auth: { accessToken: 'tok-cb' },
  }));
}

function writeDshAuth(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, DSH_CRED_FILE), 'refs:\n  DEEPSEEK_API_KEY: "sk-dsh-test"\n');
  fs.writeFileSync(path.join(dir, DSH_ACCOUNT_META_FILE), JSON.stringify({ authMode: 'apiKey' }));
}

function writePiAuth(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
    openai: { type: 'api_key', key: 'sk-pi-test' },
  }));
}

describe('F1 账号测试失败原因白名单与脱敏（防泄漏 CLI 帧 / stderr / 异常原文）', () => {
  const detail = 'private-detail https://example.test/private /private/path';

  it.each([
    { status: 401, code: 'authentication_failed', expected: '上游拒绝请求（HTTP 401 authentication_failed）' },
    { status: 401, code: 'authentication_failed\nprivate-detail', expected: '上游拒绝请求（HTTP 401）' },
    { status: 403, code: 'arbitrary_private_code', expected: '上游拒绝请求（HTTP 403）' },
    { status: 400, code: { message: 'private-detail' }, expected: '上游拒绝请求（HTTP 400）' },
    { status: [401], code: 'authentication_failed', expected: null },
    { status: 401.5, code: 'authentication_failed', expected: null },
    { status: 999, code: 'private-detail', expected: null },
  ])('ClaudeSession api_retry 仅保留合法 HTTP 状态与已知错误码 %#', ({ status, code, expected }) => {
    const { events, stop, pushSystem } = makeClaudeOneshotSession();
    pushSystem({
      type: 'system',
      subtype: 'api_retry',
      error_status: status,
      error: code,
      message: detail,
      model: detail,
    });

    const end = events.find((e) => e.kind === 'turn.end');
    if (expected === null) {
      expect(end).toBeUndefined();
      expect(events.some((e) => e.kind === 'notice' && e.data.code === 'api_retry')).toBe(false);
      expect(stop).not.toHaveBeenCalled();
    } else {
      expect(end?.kind).toBe('turn.end');
      if (end?.kind === 'turn.end') {
        expect(end.data.error?.message).toBe(expected);
        expect(end.data.error?.detail).toEqual({ apiRetry: true });
      }
      expect(stop).toHaveBeenCalledTimes(1);
    }
    expect(JSON.stringify(events)).not.toMatch(/private-detail|example\.test|arbitrary_private_code/);
  });

  it.each([429, 503])('ClaudeSession + runAccountTest 等待 HTTP %i，超时只保留状态码且不泄漏详情', async (status) => {
    // 1. ClaudeSession api_retry 层
    const { events, stop, pushSystem } = makeClaudeOneshotSession();
    pushSystem({ type: 'system', subtype: 'api_retry', error_status: status, error: 'private-detail', message: detail });
    expect(stop).not.toHaveBeenCalled();
    expect(events).toEqual([
      { kind: 'notice', data: { level: 'warn', code: 'api_retry', message: `HTTP ${status}` } },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/private-detail|example\.test/);

    // 2. runAccountTest 返回层
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-f1-retry-'));
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'c1' }] }]);
    onTestFinished(async () => {
      await kit.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
    kit.plan('claude', 'c1', () => {
      kit.sessions.at(-1)?.emit({ kind: 'notice', data: { level: 'warn', code: 'api_retry', message: `HTTP ${status}` } });
    });

    const res = await runAccountTest(
      {
        namespaceOf: () => null,
        vmUse: { acquire: async () => ({ release() {} }) },
        factory: (accountId) => createEngineRunnerFactory({ registry: kit.registry, cwd, candidates: () => [accountId] }),
      },
      { type: 'claude', id: 'c1', prompt: 'OK', timeoutMs: 50 },
    );
    expect(res).toMatchObject({ ok: false, error: `上游重试超时（HTTP ${status}）` });
    expect(JSON.stringify(res)).not.toMatch(/private-detail|example\.test/);
  });

  it('runAccountTest 屏蔽伪造安全文案、CLI 帧原文、进程异常与敏感信息，仅放行白名单与固定归类文案', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-f1-mask-'));
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'c1' }] }]);
    onTestFinished(async () => {
      await kit.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
    const deps = {
      namespaceOf: () => null as null,
      vmUse: { acquire: async () => ({ release() {} }) },
      factory: (accountId: string) => createEngineRunnerFactory({ registry: kit.registry, cwd, candidates: () => [accountId] }),
    };

    // 1. 无 detail.apiRetry 的伪造安全文案（模拟 CLI result 冒充）：必须退回固定文案
    kit.plan('claude', 'c1', (ctx) => {
      ctx.fail('INTERNAL', '上游拒绝请求（HTTP 401 authentication_failed）');
    });
    const spoofed = await runAccountTest(deps, { type: 'claude', id: 'c1', prompt: 'OK', timeoutMs: 5000 });
    expect(spoofed).toMatchObject({ ok: false, error: '账号连通性测试失败' });

    // 2. 进程异常含 HTTP 401 + private-detail + URL + key：不得回显
    const procErr = await runAccountTest(
      {
        ...deps,
        factory: () => ({
          create: () => {
            throw new Error(`HTTP 401 authentication_failed ${detail} sk-secret-123`);
          },
        }),
      },
      { type: 'claude', id: 'c1', prompt: 'OK', timeoutMs: 5000 },
    );
    expect(procErr).toMatchObject({ ok: false, error: '账号连通性测试失败' });
    expect(JSON.stringify(procErr)).not.toMatch(/private-detail|example\.test|sk-secret/);

    // 3. AUTH_REQUIRED（非 apiRetry、非 setup）：固定为“登录已失效，请重新登录”
    kit.plan('claude', 'c1', (ctx) => {
      ctx.fail('AUTH_REQUIRED', `token expired ${detail}`);
    });
    const authRes = await runAccountTest(deps, { type: 'claude', id: 'c1', prompt: 'OK', timeoutMs: 5000 });
    expect(authRes).toMatchObject({ ok: false, error: '登录已失效，请重新登录' });
    expect(JSON.stringify(authRes)).not.toMatch(/private-detail|example\.test/);

    // 4. QUOTA_EXCEEDED：固定为“账号额度已用尽”
    kit.plan('claude', 'c1', (ctx) => {
      ctx.fail('QUOTA_EXCEEDED', `quota exceeded ${detail}`);
    });
    const quotaRes = await runAccountTest(deps, { type: 'claude', id: 'c1', prompt: 'OK', timeoutMs: 5000 });
    expect(quotaRes).toMatchObject({ ok: false, error: '账号额度已用尽' });
    expect(JSON.stringify(quotaRes)).not.toMatch(/private-detail|example\.test/);

    // 5. 带 detail.apiRetry 的合法 401 拒绝：放行
    const apiRetryRes = await runAccountTest(
      {
        ...deps,
        factory: () => ({
          create: () => {
            throw fault('AUTH_REQUIRED', '上游拒绝请求（HTTP 401 authentication_failed）', { detail: { apiRetry: true } });
          },
        }),
      },
      { type: 'claude', id: 'c1', prompt: 'OK', timeoutMs: 5000 },
    );
    expect(apiRetryRes).toMatchObject({ ok: false, error: '上游拒绝请求（HTTP 401 authentication_failed）' });

    // 6. 准备检查类 setup fault（例如未登录）：放行我们自己的文案
    const setupRes = await runAccountTest(
      {
        ...deps,
        factory: () => ({
          create: () => {
            throw fault('ACCOUNT_UNAVAILABLE', '这个账号还没登录，请登录后重发', { detail: { setup: { need: 'login', type: 'claude' } } });
          },
        }),
      },
      { type: 'claude', id: 'c1', prompt: 'OK', timeoutMs: 5000 },
    );
    expect(setupRes).toMatchObject({ ok: false, error: '这个账号还没登录，请登录后重发' });
  });
});

describe('F2 外层 testTimeoutMs 先到期时统一报超时（不误报测试已取消）', () => {
  function slowRunAccountTest(type: 'codex' | 'codebuddy' | 'dsh' | 'pi', id: string, signal: AbortSignal) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `cosyee-f2-${type}-`));
    const kit = createKit([{ type, accounts: [{ id }] }]);
    kit.plan(type, id, () => { /* 永不回复，等外层 signal 超时 */ });
    return runAccountTest(
      {
        namespaceOf: () => null,
        vmUse: { acquire: async () => ({ release() {} }) },
        factory: (accountId) => createEngineRunnerFactory({ registry: kit.registry, cwd, candidates: () => [accountId] }),
      },
      { type, id, prompt: 'OK', timeoutMs: 5000, signal },
    ).finally(async () => {
      await kit.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
  }

  it('CodexAccounts testTimeoutMs 先到期返回超时文案', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f2-codex-');
    const root = path.join(tmp, 'codex-accounts');
    const dir = path.join(root, 'abcd5001');
    writeCodexAuth(dir);
    store.accountDb.write([{ op: 'add', family: 'codex', account: { id: 'abcd5001', dir, label: 'c', createdAt: 1 } }]);
    const acc = new CodexAccounts({
      store,
      resolveCodex: () => ({ execPath: '/fake/codex', rawPath: '/fake/codex', installKind: 'standalone' }),
      accountsRoot: () => root,
      baseHome: () => path.join(tmp, 'default-codex'),
      testTimeoutMs: 40,
      runTest: ({ account, signal }) => slowRunAccountTest('codex', account.id, signal),
    });
    onTestFinished(async () => { acc.dispose(); await cleanup(); });

    const res = await acc.testAccount('abcd5001');
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^测试超时/);
    expect(res.error).not.toContain('取消');
  });

  it('CodeBuddyAccounts testTimeoutMs 先到期返回超时文案', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f2-cb-');
    const root = path.join(tmp, 'cb-accounts');
    const dir = path.join(root, 'abcd5002');
    writeCodeBuddyAuth(dir);
    store.accountDb.write([{ op: 'add', family: 'codebuddy', account: { id: 'abcd5002', dir, label: 'cb', createdAt: 1 } }]);
    const acc = new CodeBuddyAccounts({
      store,
      resolveCodeBuddy: () => '/fake/codebuddy',
      testTimeoutMs: 40,
      runTest: ({ account, signal }) => slowRunAccountTest('codebuddy', account.id, signal),
    });
    onTestFinished(async () => { acc.dispose(); await cleanup(); });

    const res = await acc.testAccount('abcd5002');
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^测试超时/);
    expect(res.error).not.toContain('取消');
  });

  it('DshAccounts testTimeoutMs 先到期返回超时文案', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f2-dsh-');
    const root = path.join(tmp, 'dsh-accounts');
    const dir = path.join(root, 'abcd5003');
    writeDshAuth(dir);
    store.accountDb.write([{ op: 'add', family: 'dsh', account: { id: 'abcd5003', dir, label: 'dsh', createdAt: 1 } }]);
    const acc = new DshAccounts({
      store,
      resolveDsh: () => '/fake/dsh',
      testTimeoutMs: 40,
      runTest: ({ account, signal }) => slowRunAccountTest('dsh', account.id, signal),
    });
    onTestFinished(async () => { acc.dispose(); await cleanup(); });

    const res = await acc.testAccount('abcd5003');
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^测试超时/);
    expect(res.error).not.toContain('取消');
  });

  it('PiAccounts testTimeoutMs 先到期返回超时文案', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f2-pi-');
    const root = path.join(tmp, 'pi-accounts');
    const dir = path.join(root, 'abcd5004');
    writePiAuth(dir);
    store.accountDb.write([{ op: 'add', family: 'pi', account: { id: 'abcd5004', dir, label: 'pi', provider: 'openai', authType: 'apiKey', createdAt: 1 } }]);
    const acc = new PiAccounts({
      store,
      resolvePi: () => ({ rawPath: '/fake/pi', cliJs: '/fake/pi.js', pkgRoot: null, installKind: 'npm' }),
      accountsRoot: () => root,
      testTimeoutMs: 40,
      runTest: ({ account, signal }) => slowRunAccountTest('pi', account.id, signal),
    });
    onTestFinished(async () => { acc.dispose(); await cleanup(); });

    const res = await acc.testAccount('abcd5004');
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^测试超时/);
    expect(res.error).not.toContain('取消');
  });
});

describe('F3 五家真实 host/placement 工厂：停用已登录仅测试链放行，停用未登录始终拒绝', () => {
  it('Agy（createAgyHost + createAgyAdapter）', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f3-agy-');
    const agyDir = process.env.COSYEE_AGY_ACCOUNTS_DIR!;
    const loggedDir = path.join(agyDir, 'abcd6001');
    const unloggedDir = path.join(agyDir, 'abcd6002');
    writeAgyAuth(loggedDir);
    fs.mkdirSync(unloggedDir, { recursive: true });
    store.accountDb.write([
      { op: 'add', family: 'agy', account: { id: 'abcd6001', dir: loggedDir, label: 'logged', createdAt: 1 } },
      { op: 'add', family: 'agy', account: { id: 'abcd6002', dir: unloggedDir, label: 'unlogged', createdAt: 2 } },
    ]);
    store.setAccountDisabled('agy', 'abcd6001', true);
    store.setAccountDisabled('agy', 'abcd6002', true);

    const agy = new AgyAccounts({ store });
    onTestFinished(async () => { agy.dispose(); await agy.waitCleanups().catch(() => {}); await cleanup(); });
    const adapter = createAgyAdapter(createAgyHost({ locate: locateAgy, machine: 'local', accounts: agy }));

    await expect(adapter.site('abcd6001', 'host')).rejects.toThrow();
    await testingAccount({ type: 'agy', accountId: 'abcd6001' }, async () => {
      const s = await adapter.site('abcd6001', 'host');
      expect(s.home).toBe(path.resolve(loggedDir));
    });
    await expect(adapter.site('abcd6002', 'host')).rejects.toThrow();
    await testingAccount({ type: 'agy', accountId: 'abcd6002' }, async () => {
      await expect(adapter.site('abcd6002', 'host')).rejects.toThrow();
    });
  });

  it('Codex（CodexAccounts + createCodexAdapter）', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f3-codex-');
    const root = path.join(tmp, 'codex-accounts');
    const loggedDir = path.join(root, 'abcd6003');
    const unloggedDir = path.join(root, 'abcd6004');
    writeCodexAuth(loggedDir);
    fs.mkdirSync(unloggedDir, { recursive: true });
    store.accountDb.write([
      { op: 'add', family: 'codex', account: { id: 'abcd6003', dir: loggedDir, label: 'logged', createdAt: 1 } },
      { op: 'add', family: 'codex', account: { id: 'abcd6004', dir: unloggedDir, label: 'unlogged', createdAt: 2 } },
    ]);
    store.setAccountDisabled('codex', 'abcd6003', true);
    store.setAccountDisabled('codex', 'abcd6004', true);

    const codex = new CodexAccounts({
      store,
      accountsRoot: () => root,
      baseHome: () => path.join(tmp, 'default-codex'),
      resolveCodex: () => ({ execPath: '/fake/codex', rawPath: '/fake/codex', installKind: 'standalone' }),
    });
    onTestFinished(async () => { codex.dispose(); await cleanup(); });
    const adapter = createCodexAdapter({
      machine: 'local',
      accounts: { list: () => codex.list({ probe: false }), accountFor: (id) => codex.accountFor(id) },
    });

    // 停用由启动前检查拦；目录仍可取到，停用账号的会话才能迁走、历史才能读
    expect((await adapter.site('abcd6003', 'host')).home).toBe(path.resolve(loggedDir));
    const state = (await adapter.accounts()).find(a => a.ref.accountId === 'abcd6003');
    expect(() => { const bad = accountReady({ type: 'codex', accountId: 'abcd6003' }, state); if (bad) throw bad; }).toThrow(/已停用/);
    expect((await adapter.site('abcd6004', 'host')).home).toBe(path.resolve(unloggedDir));
    await testingAccount({ type: 'codex', accountId: 'abcd6003' }, async () => {
      const s = await adapter.site('abcd6003', 'host');
      expect(s.home).toBe(path.resolve(loggedDir));
    });
    await testingAccount({ type: 'codex', accountId: 'abcd6004' }, async () => {
      await expect(adapter.site('abcd6004', 'host')).rejects.toThrow(/还没登录/);
    });
  });

  it('CodeBuddy（createCodeBuddyHost + createCodeBuddyAdapter）', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f3-cb-');
    const root = path.join(tmp, 'cb-accounts');
    const loggedDir = path.join(root, 'abcd6005');
    const unloggedDir = path.join(root, 'abcd6006');
    writeCodeBuddyAuth(loggedDir, 'uid-6005');
    fs.mkdirSync(unloggedDir, { recursive: true });
    store.accountDb.write([
      { op: 'add', family: 'codebuddy', account: { id: 'abcd6005', dir: loggedDir, label: 'logged', createdAt: 1 } },
      { op: 'add', family: 'codebuddy', account: { id: 'abcd6006', dir: unloggedDir, label: 'unlogged', createdAt: 2 } },
    ]);
    store.setAccountDisabled('codebuddy', 'abcd6005', true);
    store.setAccountDisabled('codebuddy', 'abcd6006', true);

    const cb = new CodeBuddyAccounts({
      store,
      resolveCodeBuddy: () => '/fake/codebuddy',
    });
    onTestFinished(async () => { cb.dispose(); await cleanup(); });
    const adapter = createCodeBuddyAdapter(createCodeBuddyHost({ locate: locateCodeBuddy, machine: 'local', accounts: cb }));

    await expect(adapter.site('abcd6005', 'host')).rejects.toThrow(/已停用/);
    await testingAccount({ type: 'codebuddy', accountId: 'abcd6005' }, async () => {
      const s = await adapter.site('abcd6005', 'host');
      expect(s.home).toBe(loggedDir);
    });
    await expect(adapter.site('abcd6006', 'host')).rejects.toThrow(/已停用/);
    await testingAccount({ type: 'codebuddy', accountId: 'abcd6006' }, async () => {
      await expect(adapter.site('abcd6006', 'host')).rejects.toThrow();
    });
  });

  it('DSH（createDshHost + createDshAdapter）', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f3-dsh-');
    const root = path.join(tmp, 'dsh-accounts');
    const loggedDir = path.join(root, 'abcd6007');
    const unloggedDir = path.join(root, 'abcd6008');
    writeDshAuth(loggedDir);
    fs.mkdirSync(unloggedDir, { recursive: true });
    store.accountDb.write([
      { op: 'add', family: 'dsh', account: { id: 'abcd6007', dir: loggedDir, label: 'logged', createdAt: 1 } },
      { op: 'add', family: 'dsh', account: { id: 'abcd6008', dir: unloggedDir, label: 'unlogged', createdAt: 2 } },
    ]);
    store.setAccountDisabled('dsh', 'abcd6007', true);
    store.setAccountDisabled('dsh', 'abcd6008', true);

    const dsh = new DshAccounts({
      store,
      resolveDsh: () => '/fake/dsh',
    });
    onTestFinished(async () => { dsh.dispose(); await cleanup(); });
    const adapter = createDshAdapter(createDshHost({ locate: locateDsh, machine: 'local', accounts: dsh }));

    await expect(adapter.site('abcd6007', 'host')).rejects.toThrow(/已停用/);
    await testingAccount({ type: 'dsh', accountId: 'abcd6007' }, async () => {
      const s = await adapter.site('abcd6007', 'host');
      expect(s.home).toBe(loggedDir);
    });
    await expect(adapter.site('abcd6008', 'host')).rejects.toThrow(/已停用/);
    await testingAccount({ type: 'dsh', accountId: 'abcd6008' }, async () => {
      await expect(adapter.site('abcd6008', 'host')).rejects.toThrow();
    });
  });

  it('Pi（piPlacement）', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-f3-pi-');
    const root = path.join(tmp, 'pi-accounts');
    const loggedDir = path.join(root, 'abcd6009');
    const unloggedDir = path.join(root, 'abcd600a');
    writePiAuth(loggedDir);
    fs.mkdirSync(unloggedDir, { recursive: true });
    store.accountDb.write([
      { op: 'add', family: 'pi', account: { id: 'abcd6009', dir: loggedDir, label: 'logged', provider: 'openai', authType: 'apiKey', createdAt: 1 } },
      { op: 'add', family: 'pi', account: { id: 'abcd600a', dir: unloggedDir, label: 'unlogged', provider: 'openai', authType: 'apiKey', createdAt: 2 } },
    ]);
    store.setAccountDisabled('pi', 'abcd6009', true);
    store.setAccountDisabled('pi', 'abcd600a', true);

    const pi = new PiAccounts({
      store,
      accountsRoot: () => root,
      resolvePi: () => ({ rawPath: '/fake/pi', cliJs: '/fake/pi.js', pkgRoot: null, installKind: 'npm' }),
    });
    onTestFinished(async () => { pi.dispose(); await cleanup(); });
    const placed = piPlacement('local', () => pi, async () => { throw new Error('unused'); });

    await expect(placed.piAdapter.site('abcd6009', 'host')).rejects.toThrow();
    await testingAccount({ type: 'pi', accountId: 'abcd6009' }, async () => {
      const s = await placed.piAdapter.site('abcd6009', 'host');
      expect(s.home).toBe(loggedDir);
    });
    await expect(placed.piAdapter.site('abcd600a', 'host')).rejects.toThrow();
    await testingAccount({ type: 'pi', accountId: 'abcd600a' }, async () => {
      await expect(placed.piAdapter.site('abcd600a', 'host')).rejects.toThrow();
    });
  });
});
