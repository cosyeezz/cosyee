import { fileAccountSites } from '../engine/host/claudeAccounts.js';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { isolatedAccountsRoot } from '../accounts/isolated.js';
import { AccountSites } from '../engine/adapters/claude/accounts.js';
import { EngineFault, fault } from '../engine/contract.js';
import { createEngineRunnerFactory, runAccountTest } from '../engine/host/oneshotRunner.js';
import { vmStartAllowed } from '../vm/startScope.js';
import { syntheticVm } from '../vm/testkit.js';
import { createKit } from '../engine/host/oneshotTestKit.js';
import { runAuxiliaryText } from './auxiliaryText.js';
import { NoTranslateAccountError, StaleTranslateAccountError } from './engine.js';
import { createEngineTextFactory } from './engineText.js';

describe.each(['claude', 'agy', 'kirocli'] as const)('%s 一次性虚拟机链路', backend => {
  it.each([true, false])('本机未装也选客体，客体缺失=%s', async missingCli => {
    const f = await syntheticVm(backend, { missingCli });
    onTestFinished(() => f.dispose());
    const cliInstalled = vi.fn(() => false);
    const factory = createEngineTextFactory({ registry: () => f.registry, cwd: tmpdir(), candidates: () => ['a'],
      cliInstalled, executionGeneration: () => 1, accountKind: () => undefined });
    const runner = factory.create({ backend, group: backend, model: 'one', effort: null });
    try {
      if (missingCli) await expect(runner.ready).rejects.toMatchObject({ code: 'VM_CLI_REQUIRED' });
      else await runner.ready;
      expect(f.starts).toHaveLength(missingCli ? 0 : 1);
      expect(cliInstalled).not.toHaveBeenCalled();
      expect(f.hostIO).toEqual([]);
      await expect(f.registry.options.fetch!('https://example.invalid')).rejects.toThrow('误用本机网络');
      expect(() => f.registry.options.spawn!('fake', [], { cwd: tmpdir() })).toThrow('误用本机进程');
      expect(() => connect(1, '127.0.0.1')).toThrow('误用本机连接');
      expect(() => spawn('synthetic-only')).toThrow('误用本机进程');
      expect(f.hostIO).toEqual(['fetch', 'spawn', 'connect', 'spawn']);
    } finally { runner.dispose(); }
  });
});

it.each([[false, false, 'host'], [true, false, 'guest'], [false, true, 'guest']] as const)(
  '客体首选：已运行=%s，主动=%s，选择 %s；查询与会话共用许可', async (running, startVm, expected) => {
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'guest' }, { id: 'host' }] }]);
    onTestFinished(() => kit.dispose());
    const engine = await kit.registry.get('claude');
    const models = vi.fn(engine.models.bind(engine));
    const open: typeof engine.open = opts => {
      expect(vmStartAllowed()).toBe(startVm);
      return engine.open(opts);
    };
    vi.spyOn(kit.registry, 'get').mockResolvedValue(new Proxy(engine, {
      get: (target, key) => key === 'models' ? models : key === 'open' ? open : Reflect.get(target, key),
    }));
    const factory = createEngineTextFactory({ registry: () => kit.registry, cwd: tmpdir(), candidates: () => ['guest', 'host'],
      backgroundAvailable: (_backend, id) => running || id === 'host', cliInstalled: () => true,
      executionGeneration: () => 1, accountKind: () => 'subscription' });
    const runner = factory.create({ backend: 'claude', group: 'claude', model: 'small', effort: 'low' }, startVm ? { startVm } : undefined);
    try {
      expect(runner.accountId).toBe(expected);
      await runner.ready;
      expect(models).toHaveBeenCalledWith(expect.objectContaining({ startVm, account: expect.objectContaining({ accountId: expected }) }));
      expect(kit.starts).toHaveLength(1);
    } finally { runner.dispose(); }
  });

// 独立列出旧四入口的对外字段和错误文案，不从被测工厂推导期望值。
const cases = [
  ['claude', 'Claude', true, 'claude', '未安装 Claude CLI'],
  ['codex', 'Codex', false, 'codex', '没有安装 Codex CLI'],
  ['pi', 'Pi', true, 'pi', '未安装 Pi'],
  ['agy', 'Antigravity', false, 'agy', '没有安装 Antigravity CLI'],
  ['codebuddy', 'CodeBuddy', false, 'codebuddy', '没有安装 CodeBuddy CLI'],
  ['dsh', 'DeepSeek', false, 'dsh', '没有安装 DeepSeek CLI'],
  ['kirocli', 'Kiro CLI', false, 'claude', '没有安装 Kiro CLI CLI'],
] as const;

describe.each(cases)('%s 文本工厂', (backend, label, oneShot, family, missingCli) => {
  const route = { backend, group: backend, model: 'small', effort: null };
  const input = () => ({ lang: 'en' as const, text: '问题', signal: new AbortController().signal, onDelta() {} });
  function setup() {
    const kit = createKit([{ type: backend, accounts: [{ id: 'first' }, { id: 'target' }] }]);
    onTestFinished(() => kit.dispose());
    const state = { ready: true, installed: true, generation: 7 };
    const candidates = vi.fn(() => ['first', 'target']);
    const factory = createEngineTextFactory({ registry: () => state.ready ? kit.registry : undefined,
      cwd: tmpdir(), candidates, cliInstalled: () => state.installed,
      executionGeneration: (b, id) => b === backend && id === 'target' ? state.generation : undefined,
      accountKind: (b, id) => b === backend && id === 'target' ? 'api' : 'subscription',
    }, 'target');
    return { kit, state, factory, candidates };
  }

  it('先取注册中心和账号，固定账号被排除不换号，选中本机后才检查 CLI', async () => {
    const { kit, state, factory, candidates } = setup();
    state.ready = false;
    expect(() => factory.create(route)).toThrow('文本引擎尚未就绪');
    state.ready = true;
    state.installed = false;
    const create = () => factory.create(route, { exclude: ['target'] });
    expect(create).toThrow(NoTranslateAccountError);
    expect(candidates).toHaveBeenCalledOnce();
    const runner = factory.create(route);
    await expect(runner.ready).rejects.toThrow(new Error(missingCli));
    runner.dispose();
    state.installed = true;
    expect(create).toThrow(NoTranslateAccountError);
    expect(create).toThrow(new NoTranslateAccountError(`没有可用的 ${label} 账号（未登录或已停用）`));
    expect(kit.starts).toHaveLength(0);
  });

  it('对齐待命字段，按实际模型和选定账号上报用量，复用槽不串上下文', async () => {
    const { kit, factory } = setup();
    kit.plan(backend, 'target', ctx => {
      ctx.usage({ requestId: 'usage', model: 'large', input: 5, output: 2 });
      ctx.assistant('正文'); ctx.ok('正文');
    });
    const runner = factory.create(route, { rawMessage: true, systemPrompt: '系统' });
    try {
      expect(runner).toMatchObject({ oneShot, accountId: 'target', accountFamily: family, accountGeneration: 7 });
      await runner.ready;
      expect(runner.modelLabel).toBeUndefined();
      const onUsage = vi.fn();
      expect(await runner.run({ ...input(), onUsage })).toEqual({ text: '正文', model: 'large' });
      expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ input: 5, output: 2 }),
        { backend, account: 'target', accountKind: 'api' });
      if (oneShot) await expect(runner.run(input())).rejects.toThrow('翻译进程只能用一次');
      else {
        expect(await runner.run({ ...input(), text: '第二问' })).toEqual({ text: 'ok' });
        expect(new Set(kit.prompts.map(p => p.sessionId)).size).toBe(2);
        expect(kit.prompts[1]?.content).toEqual([{ type: 'text', text: '第二问' }]);
      }
      expect(kit.prompts.map(p => p.accountId)).toEqual(oneShot ? ['target'] : ['target', 'target']);
    } finally { runner.dispose(); }
  });

  it('CLI 未报告模型时不以请求模型冒充实际模型', async () => {
    const { factory } = setup();
    const runner = factory.create(route);
    try { expect(await runner.run(input())).toEqual({ text: 'ok' }); }
    finally { runner.dispose(); }
  });

  it('通用工厂未开启实际模型选项时保留请求模型兜底和单次销毁', async () => {
    const { kit } = setup();
    const runner = createEngineRunnerFactory({ registry: kit.registry, cwd: tmpdir(), candidates: () => ['target'] }).create(route);
    try {
      expect(runner.oneShot).toBe(true);
      expect(runner.modelLabel).toBe('small');
      expect(await runner.run(input())).toEqual({ text: 'ok', model: 'small' });
      expect(kit.counts.close).toBe(1);
    } finally { runner.dispose(); }
  });

  it('预热后代次变化，旧槽拒绝投递', async () => {
    const { kit, state, factory } = setup();
    const runner = factory.create(route);
    try {
      await runner.ready;
      state.generation++;
      expect(runner.accountCurrent?.()).toBe(false);
      await expect(runner.run(input())).rejects.toBeInstanceOf(StaleTranslateAccountError);
      expect(kit.prompts).toHaveLength(0);
    } finally { runner.dispose(); }
  });

  it.each(['取消', '超时'])('%s 后不再投递', async reason => {
    const { kit, factory } = setup();
    const ac = new AbortController();
    kit.plan(backend, 'target', () => { if (reason === '取消') queueMicrotask(() => ac.abort()); });
    await expect(runAuxiliaryText({ factory }, { route, userMessage: '问题', systemPrompt: '系统',
      signal: ac.signal, timeoutMs: reason === '超时' ? 200 : 2000, onUsage: () => {} })).rejects.toThrow('已取消');
    expect(ac.signal.aborted).toBe(reason === '取消');
    expect(kit.prompts.map(p => p.accountId)).toEqual(['target']);
  });
});

describe('独立 Claude 账号：翻译启动拦截与虚拟机连通性测试', () => {
  let prevHome: string | undefined;
  let tmp: string | undefined;

  afterEach(() => {
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it('Claude 本机适配器拒绝独立目录（0 次本机 spawn）', async () => {
    prevHome = process.env.COSYEE_HOME;
    tmp = fs.mkdtempSync(path.join(tmpdir(), 'cosyee-tr-iso-'));
    process.env.COSYEE_HOME = tmp;
    const isoDir = path.join(isolatedAccountsRoot('claude'), 'iso1');
    fs.mkdirSync(isoDir, { recursive: true });
    const sites = new AccountSites({ ...fileAccountSites(),
      machine: 'local',
      baseHome: tmp,
      accounts: {
        listAsync: async () => ({
          list: [{ id: 'iso1', label: 'Iso', active: true, loggedIn: true, isDefault: false, email: null, auth: null, plan: null } as unknown as import('../engine/adapters/claude/accounts.js').ClaudeAccountEntry],
        }),
        activeId: () => 'iso1',
        subagentClaudeId: () => 'iso1',
        dirFor: (id) => (id === 'iso1' ? isoDir : undefined),
        sessionAccountState: (id) => ({ id, missing: id !== 'iso1' }),
      },
    });

    let caught: unknown;
    try {
      await sites.site('iso1', 'host');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EngineFault);
    expect((caught as EngineFault).code).toBe('ACCOUNT_UNAVAILABLE');
    expect((caught as EngineFault).message).toContain('独立隔离账号仅支持在虚拟机里运行');
  });

  it('runAccountTest：未绑节点 / 虚拟机未运行直接返回中文失败，运行中复用虚拟机一次性文本链路', async () => {
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'iso1' }] }]);
    onTestFinished(() => kit.dispose());
    kit.plan('claude', 'iso1', ctx => {
      ctx.usage({ requestId: 'u1', model: 'claude-haiku-4-5', input: 1, output: 1 });
      ctx.assistant('OK');
      ctx.ok('OK');
    });

    const factory = vi.fn((accountId: string) => createEngineRunnerFactory({
      registry: kit.registry,
      cwd: tmpdir(),
      candidates: () => [accountId],
      cliInstalled: () => true,
    }));

    // 虚拟机账号未绑节点时返回空串
    const unbound = await runAccountTest({
      namespaceOf: () => '',
      vmUse: { acquire: async () => ({ release() {} }) },
      factory,
    }, { type: 'claude', id: 'iso1', model: 'haiku', prompt: 'Reply OK', timeoutMs: 5000 });
    expect(unbound.ok).toBe(false);
    expect(unbound.error).toContain('选择网络');
    expect(factory).not.toHaveBeenCalled();

    // 虚拟机未运行
    const stopped = await runAccountTest({
      namespaceOf: () => 'ns-1',
      vmUse: { acquire: async () => { throw fault('vm_not_running', '虚拟机未运行'); } },
      factory,
    }, { type: 'claude', id: 'iso1', model: 'haiku', prompt: 'Reply OK', timeoutMs: 5000 });
    expect(stopped.ok).toBe(false);
    expect(stopped.error).toContain('虚拟机未运行');
    expect(factory).not.toHaveBeenCalled();

    // 虚拟机运行中：走引擎一次性链路并返回成功
    const ok = await runAccountTest({
      namespaceOf: () => 'ns-1',
      vmUse: { acquire: async () => ({ release() {} }) },
      factory,
    }, { type: 'claude', id: 'iso1', model: 'haiku', prompt: 'Reply OK', timeoutMs: 5000 });
    expect(ok.ok).toBe(true);
    expect(ok.model).toBe('claude-haiku-4-5');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(kit.prompts).toHaveLength(1);
    expect(kit.prompts[0]?.accountId).toBe('iso1');
    expect(kit.prompts[0]?.content).toEqual([{ type: 'text', text: 'Reply OK' }]);
  });
});
