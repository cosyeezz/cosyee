// 各一次性调用方的新旧对照：同一组用例分别用旧形状的运行器工厂和新引擎工厂跑，断言完全相同。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuxiliaryTranslateConfig, CachePoint, SubagentAccountOption, SubagentRoute } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeywordRoutes } from '../../capabilities/generator.js';
import { groupLabel } from '../../delegate/routes.js';
import { createClaudeOneShot } from '../../evolve/triggerEval.js';
import { setLedgerSink, type LedgerRequest } from '../../ledger/sink.js';
import { MailAi } from '../../mail/ai.js';
import { resetProxyRuntimeForTest, setProxyReadiness } from '../../proxy/runtime.js';
import { scheduler } from '../../scheduler/index.js';
import { TabsAi } from '../../tabs/ai.js';
import { runAuxiliaryText } from '../../translate/auxiliaryText.js';
import {
  accountCurrent, checkTranslatePrompt, NoTranslateAccountError, pickTranslateAccount, StaleTranslateAccountError,
  TranslateEngine, waitTranslateReady, type TextRouteStep, type TranslateRunnerFactory,
} from '../../translate/engine.js';
import { VaultAi } from '../../vault/ai.js';
import { createKit, type KitEngineOptions } from './oneshotTestKit.js';
import { createEngineRunnerFactory, fitEffort, type EngineRunnerFactoryOptions } from './oneshotRunner.js';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  resetProxyRuntimeForTest();
  setLedgerSink(null);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await scheduler.shutdown();
});

/** 一个账号对一次请求的反应 */
type Step = { text: string; usage?: boolean } | { error: string } | { hang: true };

interface Link {
  factory: TranslateRunnerFactory;
  candidates(route: TextRouteStep): string[];
  /** 依次收到请求的账号 */
  used: string[];
  plan(account: string, step: Step): void;
  /** 账号重新登录 */
  relogin(account: string): void;
  generation(account: string): number;
}

const ACCOUNTS: Record<string, string[]> = { claude: ['c1', 'c2'], api: ['a1'], kiro: ['k1'], codex: ['x1', 'x2'] };
const MODELS = [
  { id: 'small', label: 'small', efforts: [], images: true, isDefault: true },
  { id: 'haiku', label: 'haiku', efforts: [], images: true, isDefault: false },
];

function tempCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-callers-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function accountState(groups: Record<string, string[]>) {
  const generations = new Map<string, number>();
  return {
    candidates: (route: TextRouteStep) => groups[route.group] ?? [],
    generation: (id: string) => generations.get(id) ?? 1,
    relogin: (id: string) => { generations.set(id, (generations.get(id) ?? 1) + 1); },
  };
}

/** 旧运行器的形状：同步选号、单次进程、用完释放 */
function legacyLink(groups: Record<string, string[]>): Link {
  const state = accountState(groups);
  const used: string[] = [];
  const plans = new Map<string, Step[]>();
  const factory: TranslateRunnerFactory = {
    create(route, opts) {
      const picked = pickTranslateAccount(state.candidates(route), opts?.exclude, { executionGeneration: state.generation });
      if (!picked) throw new NoTranslateAccountError(`没有可用的 ${groupLabel(route.backend)} 账号（未登录或已停用）`);
      const { accountId, accountGeneration, accountCurrent: current } = picked;
      const ready = Promise.resolve();
      let stop!: () => void;
      const stopped = new Promise<never>((_, reject) => { stop = () => reject(new Error('已取消')); });
      stopped.catch(() => {});
      return {
        oneShot: true, accountId, accountGeneration, accountCurrent: current,
        accountFamily: route.backend as never, modelLabel: route.model ?? undefined,
        ready, exited: new Promise<string>(() => {}),
        async run(r) {
          await waitTranslateReady(ready, r.signal, current);
          checkTranslatePrompt(r.signal, current);
          used.push(accountId);
          const step = plans.get(accountId)?.shift() ?? { text: 'ok' };
          r.signal.addEventListener('abort', stop, { once: true });
          if ('hang' in step) return stopped;
          await Promise.resolve();
          if (!current()) throw new StaleTranslateAccountError();
          if ('error' in step) throw new Error(step.error);
          if (step.usage) r.onUsage?.(point(accountId), { backend: route.backend, account: accountId, accountKind: 'subscription' });
          r.onDelta(step.text);
          return { text: step.text, model: route.model ?? 'small' };
        },
        dispose: () => stop(),
      };
    },
  };
  return {
    factory, used, ...state,
    plan: (account, step) => { plans.set(account, [...plans.get(account) ?? [], step]); },
  };
}

const point = (account: string): CachePoint => ({
  id: 'use-' + account, turn: 0, input: 10, create: 0, read: 30, rate: 75, output: 5, at: 1_700_000_000_000,
});

function newLink(groups: Record<string, string[]>, extra: Partial<EngineRunnerFactoryOptions> = {}, engines?: KitEngineOptions[]) {
  const state = accountState(groups);
  const of = (names: string[]) => names.flatMap((g) => groups[g] ?? []).map((id) => ({ id }));
  const kit = createKit(engines ?? [
    { type: 'claude', accounts: of(['claude', 'api', 'kiro']), models: MODELS, capabilities: ['images'] },
    { type: 'codex', accounts: of(['codex']), models: MODELS },
  ]);
  cleanups.push(() => kit.dispose());
  const factory = createEngineRunnerFactory({
    registry: kit.registry, cwd: tempCwd(), candidates: (route) => state.candidates(route as TextRouteStep),
    executionGeneration: (_backend, id) => state.generation(id), accountKind: () => 'subscription', ...extra,
  });
  const link: Link = {
    factory, ...state,
    get used() { return kit.prompts.map((p) => p.accountId); },
    plan(account, step) {
      for (const type of ['claude', 'codex']) kit.plan(type, account, (ctx) => {
        if ('hang' in step) return;
        if ('error' in step) return ctx.fail('INTERNAL', step.error);
        const { id, turn: _turn, rate: _rate, create, read, ...rest } = point(account);
        if (step.usage) ctx.usage({ ...rest, requestId: id, cacheWrite: create, cacheRead: read });
        ctx.assistant(step.text);
        ctx.ok(step.text);
      });
    },
  };
  return { ...kit, link, factory, state };
}

const links: Array<[string, (groups?: Record<string, string[]>) => Link]> = [
  ['旧运行器', (groups = ACCOUNTS) => legacyLink(groups)],
  ['新引擎', (groups = ACCOUNTS) => newLink(groups).link],
];

function quota() {
  return {
    noteFailure: vi.fn((_backend: string, _account: string, _model: string | null | undefined, message: string) =>
      message.includes('额度用尽') ? { until: 1 } : null),
    noteSuccess: vi.fn(),
  };
}

const route = (backend: 'claude' | 'codex', extra: Partial<SubagentRoute> = {}) =>
  ({ backend, group: backend, model: 'small', effort: null, ...extra }) as SubagentRoute;
const signal = () => new AbortController().signal;
const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 3000, interval: 5 });

/** 等请求真正发出后，把调用方自己的超时拨到点 */
async function expireAfterSend(link: Link, ms: number, start: () => Promise<unknown>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const task = start();
  task.catch(() => {});
  for (let i = 0; i < 500 && !link.used.length; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(link.used).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(ms - 1000);
  let settled = false;
  void task.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();
  return task;
}

describe.each(links)('%s：翻译', (_name, open) => {
  function setup(groups?: Record<string, string[]>, r = route('codex')) {
    const link = open(groups);
    const hooks = quota();
    const engine = new TranslateEngine({ factory: link.factory, quota: hooks, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig({ route: r, warm: false, target: 'zh', alt: 'en' } as AuxiliaryTranslateConfig);
    const translate = (extra: Partial<Parameters<TranslateEngine['translate']>[0]> = {}) =>
      engine.translate({ lang: 'zh', text: 'hello', signal: signal(), onDelta: () => {}, ...extra });
    return { link, hooks, translate };
  }

  it('返回译文、增量和用量', async () => {
    const { link, hooks, translate } = setup();
    link.plan('x1', { text: '你好', usage: true });
    const onDelta = vi.fn(), onUsage = vi.fn();
    expect(await translate({ onDelta, onUsage })).toMatchObject({ text: '你好', model: 'small' });
    expect(onDelta.mock.calls.map(([t]) => t).join('')).toBe('你好');
    expect(onUsage.mock.calls).toEqual([[point('x1'), { backend: 'codex', account: 'x1', accountKind: 'subscription' }]]);
    expect(hooks.noteSuccess).toHaveBeenCalledWith('codex', 'x1', 'small');
  });

  it('额度用尽换下一个账号，全部用尽后报最后一个错误', async () => {
    const { link, hooks, translate } = setup();
    link.plan('x1', { error: '额度用尽 1' });
    const onSwitch = vi.fn();
    expect((await translate({ onSwitch })).text).toBe('ok');
    expect(link.used).toEqual(['x1', 'x2']);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    link.plan('x1', { error: '额度用尽 1' });
    link.plan('x2', { error: '额度用尽 2' });
    await expect(translate()).rejects.toThrow('额度用尽 2');
    expect(link.used).toEqual(['x1', 'x2', 'x1', 'x2']);
    expect(hooks.noteFailure).toHaveBeenCalledTimes(3);
  });

  it('普通失败不换号，切到备选路线', async () => {
    const { link, translate } = setup(undefined, route('codex', { fallbacks: [route('claude')] } as Partial<SubagentRoute>));
    link.plan('x1', { error: '网络中断' });
    expect((await translate()).text).toBe('ok');
    expect(link.used).toEqual(['x1', 'c1']);
  });

  it('取消与无账号', async () => {
    const { link, translate } = setup();
    link.plan('x1', { hang: true });
    const ac = new AbortController();
    const task = translate({ signal: ac.signal });
    await until(() => link.used.length);
    ac.abort();
    await expect(task).rejects.toThrow('已取消');
    const none = setup({}).translate();
    await expect(none).rejects.toThrow(/^没有可用的 Codex.*账号（未登录或已停用）$/);
    await expect(none).rejects.toBeInstanceOf(NoTranslateAccountError);
  });
});

describe.each(links)('%s：标题等辅助文本', (_name, open) => {
  const request = { systemPrompt: '起标题', userMessage: '内容' };

  it('返回结构、换号和用量回调', async () => {
    const link = open(), hooks = quota(), onUsage = vi.fn();
    link.plan('x1', { error: '额度用尽' });
    link.plan('x2', { text: ' 标题 ', usage: true });
    const r = route('codex');
    const result = await runAuxiliaryText({ factory: link.factory, quota: hooks }, { ...request, route: r, onUsage });
    expect(result).toEqual({ text: '标题', model: 'small', step: expect.objectContaining({ backend: 'codex', group: 'codex' }), accountId: 'x2' });
    expect(link.used).toEqual(['x1', 'x2']);
    expect(onUsage.mock.calls).toEqual([[{
      step: result.step, accountId: 'x2', point: point('x2'),
      meta: { backend: 'codex', account: 'x2', accountKind: 'subscription' },
    }]]);
  });

  it('超时、取消、结果无效与无账号', async () => {
    const link = open();
    const deps = { factory: link.factory };
    link.plan('x1', { hang: true });
    await expect(runAuxiliaryText(deps, { ...request, route: route('codex'), timeoutMs: 80, onUsage: () => {} })).rejects.toThrow('已取消');
    link.plan('x1', { hang: true });
    const ac = new AbortController();
    const task = runAuxiliaryText(deps, { ...request, route: route('codex'), signal: ac.signal, onUsage: () => {} });
    await until(() => link.used.length === 2);
    ac.abort();
    await expect(task).rejects.toThrow('已取消');
    await expect(runAuxiliaryText(deps, { ...request, route: route('codex'), validate: () => null, onUsage: () => {} }))
      .rejects.toThrow('辅助模型返回内容无效或为空');
    await expect(runAuxiliaryText({ factory: open({}).factory }, { ...request, route: route('codex'), onUsage: () => {} }))
      .rejects.toBeInstanceOf(NoTranslateAccountError);
  });
});

describe.each(links)('%s：关键词', (_name, open) => {
  const scope = { session: 's', environment: 'local', project: 'p', account: 'm', engine: 'pi' };
  const item = { name: 'contracts', description: '合同归档' };

  function setup(change?: (link: Link) => void) {
    const link = open({ claude: ['c1'] });
    const onUsage = vi.fn();
    const rows = [{ backend: 'claude', group: 'claude', id: 'c1', label: 'c1' }] as SubagentAccountOption[];
    const routes = new KeywordRoutes({
      accounts: () => rows, auxiliary: () => ({ backend: 'claude', group: 'claude', model: 'small' }),
      generation: (_backend: string, id: string) => link.generation(id), onUsage, timeoutMs: 2000,
      factory: () => ({
        create: (r, opts) => {
          const runner = link.factory.create(r, opts);
          change?.(link);
          return runner;
        },
      }),
    });
    return { link, onUsage, generate: () => routes.forScope(scope).auxiliary!.generate(item, signal()) };
  }

  it('账号类别、代次和有效性都对得上，用量回调一次', async () => {
    const { link, onUsage, generate } = setup();
    link.plan('c1', { text: '["协议","签约"]', usage: true });
    expect(await generate()).toEqual(['协议', '签约']);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0]!.slice(2)).toEqual([point('c1'), { backend: 'claude', account: 'c1', accountKind: 'subscription' }]);
  });

  it('创建后账号重新登录：不发送', async () => {
    const { link, generate } = setup((l) => l.relogin('c1'));
    await expect(generate()).rejects.toThrow();
    expect(link.used).toEqual([]);
  });

  it('输出不是关键词列表：拒绝', async () => {
    const { link, generate } = setup();
    link.plan('c1', { text: '说明文字' });
    await expect(generate()).rejects.toThrow();
  });
});

describe.each(links)('%s：邮件整理', (_name, open) => {
  function setup(groups?: Record<string, string[]>, r: SubagentRoute | null = route('codex')) {
    const link = open(groups), hooks = quota();
    const rows: LedgerRequest[] = [];
    setLedgerSink({ record: (row: LedgerRequest) => { rows.push(row); } } as never);
    const ai = new MailAi({
      cache: {} as never, getConfig: () => ({ enabled: true, route: r }) as never,
      factory: link.factory, claudeDeps: link, quota: hooks,
    });
    return { link, hooks, rows, ai, ask: (s?: AbortSignal) => ai.runText('系统', '内容', r as never, s) };
  }

  it('换号并按 mail 层记账', async () => {
    const { link, rows, ask, hooks } = setup();
    link.plan('x1', { error: '额度用尽' });
    link.plan('x2', { text: '结果', usage: true });
    expect(await ask()).toBe('结果');
    expect(link.used).toEqual(['x1', 'x2']);
    expect(hooks.noteSuccess).toHaveBeenCalledWith('codex', 'x2', 'small');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'mail:use-x2', layer: 'mail', backend: 'codex', account: 'x2', accountKind: 'subscription', session: null,
    });
  });

  it('未选模型时走 Claude 默认组合，同样记账', async () => {
    const { link, rows, ask } = setup({ api: ['a1'], kiro: ['k1'] }, null);
    link.plan('a1', { text: '结果', usage: true });
    expect(await ask()).toBe('结果');
    expect(link.used).toEqual(['a1']);
    expect(rows[0]).toMatchObject({ id: 'mail:use-a1', layer: 'mail', account: 'a1' });
  });

  it('取消、停止、用尽与无账号', async () => {
    const { link, ask, ai } = setup();
    link.plan('x1', { hang: true });
    const ac = new AbortController();
    const cancelled = ask(ac.signal);
    await until(() => link.used.length === 1);
    ac.abort();
    await expect(cancelled).rejects.toThrow('已取消');
    link.plan('x1', { error: '额度用尽 1' });
    link.plan('x2', { error: '额度用尽 2' });
    await expect(ask()).rejects.toThrow('额度用尽 2');
    link.plan('x1', { hang: true });
    const stopped = ask();
    await until(() => link.used.length === 4);
    ai.stop();
    await expect(stopped).rejects.toThrow('已取消');
    await expect(setup({}).ask()).rejects.toBeInstanceOf(NoTranslateAccountError);
  });

  it('两分钟超时', async () => {
    const { link, ask } = setup();
    link.plan('x1', { hang: true });
    await expect(expireAfterSend(link, 120_000, ask)).rejects.toThrow('整理超时');
    expect(link.used).toEqual(['x1']);
  });
});

describe.each(links)('%s：标签与备忘录', (_name, open) => {
  const items = [{ id: 'b1', title: '文档', url: 'https://example.com' }] as never;

  function setup(groups?: Record<string, string[]>, r: SubagentRoute | null = route('codex')) {
    const link = open(groups), hooks = quota();
    const deps = {
      getConfig: () => ({ enabled: true, route: r }) as never, factory: link.factory, claudeDeps: link, quota: hooks,
      service: { listItems: () => [], getItem: () => null, putItem: () => ({ id: 'n1' }) } as never,
    };
    return { link, hooks, tabs: new TabsAi(deps), vault: new VaultAi(deps) };
  }
  const organized = JSON.stringify({ title: '备忘', tags: ['工作'], types: ['note'], note: '正文' });

  it('标签：换号后返回分类；失败与无账号时留空', async () => {
    const { link, tabs } = setup();
    link.plan('x1', { error: '额度用尽' });
    link.plan('x2', { text: '{"b1":"开发"}' });
    expect(await tabs.classify({ items, categories: [] })).toEqual({ categoryById: { b1: '开发' } });
    expect(link.used).toEqual(['x1', 'x2']);
    link.plan('x1', { error: '网络中断' });
    expect(await tabs.classify({ items, categories: [] })).toEqual({ categoryById: {} });
    expect(await setup({}).tabs.classify({ items, categories: [] })).toEqual({ categoryById: {} });
  });

  it('标签：两分钟超时后留空', async () => {
    const { link, tabs } = setup();
    link.plan('x1', { hang: true });
    expect(await expireAfterSend(link, 120_000, () => tabs.classify({ items, categories: [] }))).toEqual({ categoryById: {} });
  });

  it('备忘录：换号后返回草稿；未选模型走 Claude', async () => {
    const { link, vault } = setup();
    link.plan('x1', { error: '额度用尽' });
    link.plan('x2', { text: organized });
    expect(await vault.organize({ text: '记一下', source: 'manual' })).toMatchObject({
      title: '备忘', tags: ['工作'], types: ['note'], note: '正文', secretSlots: [],
    });
    expect(link.used).toEqual(['x1', 'x2']);
    const plain = setup({ kiro: ['k1'] }, null);
    plain.link.plan('k1', { text: organized });
    expect(await plain.vault.organize({ text: '记一下', source: 'manual' })).toMatchObject({ title: '备忘' });
    expect(plain.link.used).toEqual(['k1']);
  });

  it('备忘录：失败、无账号与超时都报同一个错误', async () => {
    const failed = { code: 'organize_failed', status: 502, message: 'AI 整理失败，请重试' };
    const { link, vault } = setup();
    link.plan('x1', { error: '网络中断' });
    await expect(vault.organize({ text: '记', source: 'manual' })).rejects.toMatchObject(failed);
    await expect(setup({}).vault.organize({ text: '记', source: 'manual' })).rejects.toMatchObject(failed);
    const slow = setup();
    slow.link.plan('x1', { hang: true });
    await expect(expireAfterSend(slow.link, 120_000, () => slow.vault.organize({ text: '记', source: 'manual' })))
      .rejects.toMatchObject(failed);
  });
});

describe.each(links)('%s：触发评估', (_name, open) => {
  it('按 claude → api → kiro 逐组尝试，每组只用第一个账号', async () => {
    const link = open();
    link.plan('c1', { error: '第一组失败' });
    link.plan('a1', { error: '第二组失败' });
    link.plan('k1', { text: '{"skill":null}', usage: true });
    const onUsage = vi.fn();
    expect(await createClaudeOneShot(link, 'haiku', 5000, onUsage)('系统', '问题', signal())).toBe('{"skill":null}');
    expect(link.used).toEqual(['c1', 'a1', 'k1']);
    expect(onUsage).toHaveBeenCalledWith(point('k1'), expect.objectContaining({ backend: 'claude', account: 'k1' }));
  });

  it('跳过空组；全部失败报最后一个错误；没有任何账号时的错误', async () => {
    const link = open({ kiro: ['k1'] });
    link.plan('k1', { error: '最后一组失败' });
    await expect(createClaudeOneShot(link)('系统', '问题', signal())).rejects.toThrow('最后一组失败');
    expect(link.used).toEqual(['k1']);
    await expect(createClaudeOneShot(open({}))('系统', '问题', signal()))
      .rejects.toThrow('没有可用的 Claude / API / Kiro 账号执行触发评估');
  });

  it('超时后换下一组；取消后不再尝试', async () => {
    const link = open({ claude: ['c1'], api: ['a1'] });
    link.plan('c1', { hang: true });
    expect(await createClaudeOneShot(link, 'haiku', 150)('系统', '问题', signal())).toBe('ok');
    expect(link.used).toEqual(['c1', 'a1']);
    link.plan('c1', { hang: true });
    const ac = new AbortController();
    const task = createClaudeOneShot(link, 'haiku', 5000)('系统', '问题', ac.signal);
    await until(() => link.used.length === 3);
    ac.abort();
    await expect(task).rejects.toThrow('已取消');
    expect(link.used).toHaveLength(3);
  });
});

describe('新工厂顶替旧工厂', () => {
  const run = (text = 'hi', s = signal()) => ({ lang: 'zh' as const, text, signal: s, onDelta: () => {} });

  it('创建时同步定下账号，按注入的顺序和排除列表，不看新层分组', () => {
    const { factory } = newLink({ codex: ['x2', 'x1'] });
    const first = factory.create(route('codex'));
    expect(first).toMatchObject({ accountId: 'x2', accountFamily: 'codex', accountGeneration: 1, oneShot: true });
    expect(factory.create(route('codex'), { exclude: ['x2'] }).accountId).toBe('x1');
    expect(() => factory.create(route('codex'), { exclude: ['x2', 'x1'] })).toThrow(NoTranslateAccountError);
    first.dispose();
  });

  it('没有候选时不查本机命令行', () => {
    const cliInstalled = vi.fn(() => false);
    const { factory } = newLink({}, { cliInstalled });
    expect(() => factory.create(route('claude'))).toThrow(NoTranslateAccountError);
    expect(cliInstalled).not.toHaveBeenCalled();
  });

  it('打开前账号重新登录：不建会话', async () => {
    const { factory, state, counts } = newLink(ACCOUNTS);
    const runner = factory.create(route('codex'));
    state.relogin('x1');
    await expect(runner.ready).rejects.toBeInstanceOf(StaleTranslateAccountError);
    expect(counts).toMatchObject({ open: 0, start: 0 });
    expect(accountCurrent(runner)).toBe(false);
  });

  it('启动途中账号重新登录：不发送，会话关闭', async () => {
    const kit = newLink(ACCOUNTS);
    const gate = kit.holdNextStart('codex');
    const runner = kit.factory.create(route('codex'));
    const task = runner.run(run());
    task.catch(() => {});
    await gate.entered;
    kit.state.relogin('x1');
    gate.release();
    await expect(task).rejects.toBeInstanceOf(StaleTranslateAccountError);
    expect(kit.counts.prompt).toBe(0);
    await until(() => kit.sessions[0]?.closed);
  });

  it('就绪后、发送前账号重新登录：不发送', async () => {
    const kit = newLink(ACCOUNTS);
    const runner = kit.factory.create(route('codex'));
    await runner.ready;
    kit.state.relogin('x1');
    await expect(runner.run(run())).rejects.toBeInstanceOf(StaleTranslateAccountError);
    expect(kit.counts.prompt).toBe(0);
  });

  it('执行中账号重新登录：失败改报账号失效，成功则保留结果', async () => {
    const kit = newLink(ACCOUNTS);
    kit.plan('codex', 'x1', (ctx) => { kit.state.relogin('x1'); ctx.fail('INTERNAL', '额度用尽'); });
    await expect(kit.factory.create(route('codex')).run(run())).rejects.toBeInstanceOf(StaleTranslateAccountError);
    kit.plan('codex', 'x1', (ctx) => { kit.state.relogin('x1'); ctx.assistant('完成'); ctx.ok('完成'); });
    const runner = kit.factory.create(route('codex'));
    expect((await runner.run(run())).text).toBe('完成');
    expect(accountCurrent(runner)).toBe(false);
  });

  it('跑完自动释放不算账号失效', async () => {
    const { factory, state } = newLink(ACCOUNTS);
    const runner = factory.create(route('codex'));
    await runner.run(run());
    expect(accountCurrent(runner)).toBe(true);
    state.relogin('x1');
    expect(accountCurrent(runner)).toBe(false);
  });

  it('代理没就绪时等待，就绪后再启动', async () => {
    const { factory, counts } = newLink(ACCOUNTS);
    setProxyReadiness({ state: 'connecting', since: Date.now() });
    const runner = factory.create(route('codex'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runner.accountId).toBe('x1');
    expect(counts.open).toBe(0);
    setProxyReadiness({ state: 'ready', since: Date.now() });
    await runner.ready;
    expect(counts.open).toBe(1);
  });

  it('等代理时取消：立即返回，之后也不启动', async () => {
    const { factory, counts } = newLink(ACCOUNTS);
    setProxyReadiness({ state: 'connecting', since: Date.now() });
    const ac = new AbortController();
    const task = factory.create(route('codex')).run(run('hi', ac.signal));
    ac.abort();
    await expect(task).rejects.toThrow('已取消');
    setProxyReadiness({ state: 'ready', since: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(counts.open).toBe(0);
  });

  it('不注入候选账号时不等代理，行为同改前', async () => {
    const kit = createKit([{ type: 'codex', accounts: [{ id: 'x1' }], models: MODELS }]);
    cleanups.push(() => kit.dispose());
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd: tempCwd() });
    setProxyReadiness({ state: 'connecting', since: Date.now() });
    const runner = factory.create({ backend: 'codex', model: 'small', effort: null } as TextRouteStep);
    await runner.ready;
    expect(kit.counts.open).toBe(1);
    runner.dispose();
  });

  it('账号状态：停用和未登录拒绝启动，未知放行', async () => {
    const states = { off: 'disabled', out: 'auth-required', maybe: 'unknown' } as const;
    const engines = [{ type: 'codex', models: MODELS, accounts: Object.entries(states).map(([id, state]) => ({ id, state })) }];
    for (const id of ['off', 'out']) {
      const { factory, counts } = newLink({ codex: [id] }, {}, engines);
      await expect(factory.create(route('codex')).ready).rejects.toBeInstanceOf(NoTranslateAccountError);
      expect(counts.open).toBe(0);
    }
    const { factory, counts } = newLink({ codex: ['maybe'] }, {}, engines);
    await factory.create(route('codex')).ready.catch(() => {});
    expect(counts.open).toBe(1);
  });

  it('思考强度：未指定取最低档，不支持时就近，没有强度的模型不传', async () => {
    const engines = [{
      type: 'codex', accounts: [{ id: 'x1' }], capabilities: ['effort'],
      models: [
        { id: 'small', label: 'small', efforts: [], isDefault: true },
        { id: 'deep', label: 'deep', efforts: ['low', 'medium', 'high'], isDefault: false },
        { id: 'heavy', label: 'heavy', efforts: ['medium', 'high'], isDefault: false },
      ],
    }];
    const { factory, starts, registry } = newLink({ codex: ['x1'] }, {}, engines);
    const effort = async (model: string, wanted?: string) => {
      const runner = factory.create(route('codex', { model }), wanted ? { effort: wanted as never } : undefined);
      await runner.ready;
      runner.dispose();
      return starts.at(-1)!.spec.effort;
    };
    expect(await effort('deep')).toBe('low');
    expect(await effort('deep', 'high')).toBe('high');
    expect(await effort('heavy')).toBe('medium');
    expect(await effort('small')).toBeUndefined();
    expect(await effort('small', 'high')).toBeUndefined();
    // 列表里没有的模型：不带默认值，明确指定的交给引擎判断
    const engine = await registry.get('codex');
    expect(await fitEffort(registry, engine, 'x1', 'other', undefined, 'low')).toBeUndefined();
    expect(await fitEffort(registry, engine, 'x1', 'other', 'high', 'low')).toBe('high');
  });

  it('思考强度 persistent：只有 Codex 认，其他引擎按旧规则当作未指定', async () => {
    const models = [{ id: 'deep', label: 'deep', efforts: ['low', 'medium', 'high', 'persistent'], isDefault: true }];
    const engines = [
      { type: 'claude', accounts: [{ id: 'c1' }], capabilities: ['effort'], models },
      { type: 'codex', accounts: [{ id: 'x1' }], capabilities: ['effort'], models },
    ];
    const { factory, starts } = newLink({ claude: ['c1'], codex: ['x1'] }, {}, engines);
    const effort = async (backend: 'claude' | 'codex', wanted: string, inRoute = false) => {
      const r = route(backend, { model: 'deep', ...(inRoute ? { effort: wanted as never } : {}) });
      const runner = factory.create(r, inRoute ? undefined : { effort: wanted as never });
      await runner.ready;
      runner.dispose();
      return starts.at(-1)!.spec.effort;
    };
    expect(await effort('claude', 'persistent')).toBe('low');
    expect(await effort('claude', 'persistent', true)).toBe('low');
    expect(await effort('codex', 'persistent')).toBe('persistent');
    expect(await effort('claude', 'high')).toBe('high');
  });
});
