import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuxiliaryTranslateConfig, CachePoint, SubagentRoute } from '@cosyee/shared';
import { scheduler } from '../../scheduler/index.js';
import { QuotaMemory } from '../../delegate/quota.js';
import {
  TranslateEngine, type TranslateQuotaHooks, type TranslateUsageMeta,
} from '../../translate/engine.js';
import { createKit, type PromptHandler } from './oneshotTestKit.js';
import {
  candidateEngineAccounts, createEngineRunnerFactory, type EngineAccountOrder,
} from './oneshotRunner.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await scheduler.shutdown();
  vi.useRealTimers();
});

function tempCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneshot-runner-more-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function route(backend: string, group?: string, model = 'small'): SubagentRoute {
  return { backend, ...(group !== undefined ? { group } : {}), model, effort: null } as unknown as SubagentRoute;
}

function cfg(r: SubagentRoute, warm = true): AuxiliaryTranslateConfig {
  return { route: r, warm, target: 'zh', alt: 'en' } as unknown as AuxiliaryTranslateConfig;
}

function tick(ms = 5) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function expectCancelled(task: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('启动阻塞超过 200ms')), 200);
  });
  try {
    await expect(Promise.race([task, deadline])).rejects.toThrow('已取消');
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(check: () => boolean, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await tick();
  }
  throw new Error('等待超时');
}

async function flushFake(rounds = 50) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

async function waitFake(check: () => boolean, rounds = 5000) {
  for (let i = 0; i < rounds; i++) {
    if (check()) return;
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  }
  if (!check()) throw new Error('fake timers 等待超时');
}

describe('host/oneshotRunner 预热与计数', () => {
  it('预热命中：请求时不新建进程；用后丢弃并补一个新的待命会话', async () => {
    const kit = createKit([{ type: 'warm', accounts: [{ id: 'first', group: 'g', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    let atPrompt: typeof kit.counts | undefined;
    kit.plan('warm', 'first', (ctx) => {
      atPrompt = { ...kit.counts };
      ctx.assistant('译文');
      ctx.ok('译文');
    });
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(route('warm', 'g')));
    await waitFor(() => engine.state().status === 'ready');
    expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1, prompt: 0 });
    expect(kit.starts).toHaveLength(1);
    const firstSessionId = kit.starts[0]!.sessionId;

    const out = await engine.translate({
      lang: 'zh', text: '原文', signal: new AbortController().signal, onDelta: () => {},
    });
    expect(out.text).toBe('译文');
    expect(atPrompt).toMatchObject({ open: 1, warm: 1, start: 1, prompt: 1 });

    await waitFor(() => engine.state().status === 'ready');
    expect(kit.counts).toMatchObject({ open: 2, warm: 2, start: 2, prompt: 1 });
    expect(kit.starts).toHaveLength(2);
    expect(kit.starts[1]!.sessionId).not.toBe(firstSessionId);
    expect(kit.sessions).toHaveLength(2);
    await waitFor(() => kit.sessions[0]!.closed);
  });

  it('warm:false：配置后不预热；请求时只建一个临时会话，结束不补位', async () => {
    const kit = createKit([{ type: 'cold', accounts: [{ id: 'first', group: 'g', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    kit.plan('cold', 'first', (ctx) => { ctx.assistant('冷启动'); ctx.ok('冷启动'); });
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(route('cold', 'g'), false));
    await tick(20);
    expect(engine.state().status).toBe('off');
    expect(kit.counts).toMatchObject({ open: 0, warm: 0, start: 0, prompt: 0 });

    const out = await engine.translate({
      lang: 'zh', text: '原文', signal: new AbortController().signal, onDelta: () => {},
    });
    expect(out.text).toBe('冷启动');
    expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1, prompt: 1 });
    await tick(20);
    expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1, prompt: 1 });
    expect(engine.state().status).toBe('off');
  });

  it('并发：待命被占用时第二个请求起临时会话，两路输出不串流', async () => {
    const kit = createKit([{ type: 'conc', accounts: [{ id: 'first', group: 'g', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    const gateB = new Promise<void>((r) => { releaseB = r; });
    const handler: PromptHandler = async (ctx) => {
      const first = ctx.messages[0]?.content[0];
      const text = first && first.type === 'text' ? first.text : '';
      const label = /\n---\nB\s*$/.test(text) ? 'B' : 'A';
      ctx.delta(`回${label}`);
      await (label === 'A' ? gateA : gateB);
      ctx.ok(`回${label}`);
    };
    kit.plan('conc', 'first', handler);
    kit.plan('conc', 'first', handler);
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(route('conc', 'g')));
    await waitFor(() => engine.state().status === 'ready');
    expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1 });

    const deltasA: string[] = [];
    const deltasB: string[] = [];
    const pA = engine.translate({
      lang: 'zh', text: 'A', signal: new AbortController().signal, onDelta: (d) => deltasA.push(d),
    });
    const pB = engine.translate({
      lang: 'en', text: 'B', signal: new AbortController().signal, onDelta: (d) => deltasB.push(d),
    });
    await waitFor(() => kit.prompts.length === 2);
    expect(kit.counts).toMatchObject({ open: 2, warm: 2, start: 2, prompt: 2 });
    expect(new Set(kit.prompts.map((p) => p.sessionId)).size).toBe(2);
    expect(new Set(kit.prompts.map((p) => p.turnId)).size).toBe(2);
    expect(kit.prompts.map((p) => p.sessionId).sort()).toEqual(kit.starts.map((s) => s.sessionId).sort());

    releaseA();
    releaseB();
    const [outA, outB] = await Promise.all([pA, pB]);
    expect(outA.text).toBe('回A');
    expect(outB.text).toBe('回B');
    expect(deltasA).toEqual(['回A']);
    expect(deltasB).toEqual(['回B']);
    await waitFor(() => engine.state().status === 'ready');
    expect(kit.starts.length).toBeGreaterThanOrEqual(3);
  });

  it('待命启动失败：按退避重启，ready reject 不会与 exited 双重计数', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    const kit = createKit([{ type: 'boot', accounts: [{ id: 'first', group: 'g', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    kit.failNextStart('boot', 'ENGINE_UNAVAILABLE', '启动失败');
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const engine = new TranslateEngine({
      factory, log: () => {}, backoffBaseMs: 100, backoffMaxMs: 1000, maxAutoRestarts: 2,
    });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(route('boot', 'g')));
    await waitFake(() => engine.state().status === 'error');
    expect(engine.state()).toMatchObject({ status: 'error', error: '启动失败' });
    expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1, prompt: 0 });

    await vi.advanceTimersByTimeAsync(99);
    await flushFake();
    expect(kit.starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitFake(() => engine.state().status === 'ready');
    expect(kit.starts).toHaveLength(2);
    expect(engine.state().status).toBe('ready');
    expect(kit.counts).toMatchObject({ open: 2, warm: 2, start: 2, prompt: 0 });
  });

  it('待命进程意外退出：报错后按退避自动补新待命', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    const kit = createKit([{ type: 'crash', accounts: [{ id: 'first', group: 'g', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const engine = new TranslateEngine({
      factory, log: () => {}, backoffBaseMs: 100, backoffMaxMs: 1000, maxAutoRestarts: 2,
    });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(route('crash', 'g')));
    await waitFake(() => engine.state().status === 'ready');
    expect(engine.state().status).toBe('ready');
    expect(kit.counts).toMatchObject({ open: 1, warm: 1, start: 1 });

    kit.sessions[0]!.exit('crashed');
    await waitFake(() => engine.state().status === 'error');
    expect(engine.state().status).toBe('error');
    expect(engine.state().error).toContain('引擎进程意外退出');
    expect(kit.starts).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(99);
    await flushFake();
    expect(kit.starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitFake(() => engine.state().status === 'ready');
    expect(kit.starts).toHaveLength(2);
    expect(engine.state().status).toBe('ready');
    expect(kit.counts).toMatchObject({ open: 2, warm: 2, start: 2 });
  });
});

describe('host/oneshotRunner 首增量、额度与路径', () => {
  const fallbackRoute = () => ({
    backend: 'primary', model: 'small', effort: null,
    fallbacks: [{ group: 'claude', model: 'small', effort: null }],
  }) as unknown as SubagentRoute;

  function makeFallbackKit() {
    const kit = createKit([
      { type: 'primary', accounts: [{ id: 'p1', group: 'pgroup', isDefault: true }] },
      { type: 'claude', accounts: [{ id: 'c1', group: 'claude', isDefault: true }] },
    ]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    return { kit, cwd, factory };
  }

  it('首增量后失败不换路线：抛原错误、不调用备用模型', async () => {
    const { kit, factory } = makeFallbackKit();
    kit.plan('primary', 'p1', (ctx) => {
      ctx.delta('半截');
      ctx.fail('ENGINE_UNAVAILABLE', '中途挂了');
    });
    kit.plan('claude', 'c1', (ctx) => { ctx.assistant('备用'); ctx.ok('备用'); });
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(fallbackRoute()));
    await waitFor(() => engine.state().status === 'ready');
    const deltas: string[] = [];
    const switches: string[] = [];
    await expect(engine.translate({
      lang: 'zh', text: '原文', signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d), onSwitch: (m) => switches.push(m),
    })).rejects.toThrow('中途挂了');
    expect(deltas).toEqual(['半截']);
    expect(switches).toEqual([]);
    expect(kit.prompts.filter((p) => p.type === 'primary')).toHaveLength(1);
    expect(kit.prompts.filter((p) => p.type === 'claude')).toHaveLength(0);
    expect(kit.starts.filter((s) => s.type === 'claude')).toHaveLength(0);
  });

  it('首增量前失败换备用路线：onSwitch 提示并按备用结果返回', async () => {
    const { kit, factory } = makeFallbackKit();
    kit.plan('primary', 'p1', (ctx) => { ctx.fail('ENGINE_UNAVAILABLE', '主候选挂了'); });
    kit.plan('claude', 'c1', (ctx) => { ctx.assistant('来自备用'); ctx.ok('来自备用'); });
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(fallbackRoute()));
    await waitFor(() => engine.state().status === 'ready');
    const switches: string[] = [];
    const out = await engine.translate({
      lang: 'zh', text: '原文', signal: new AbortController().signal,
      onDelta: () => {}, onSwitch: (m) => switches.push(m),
    });
    expect(out.text).toBe('来自备用');
    expect(kit.prompts.filter((p) => p.type === 'primary')).toHaveLength(1);
    expect(kit.prompts.filter((p) => p.type === 'claude')).toHaveLength(1);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toContain('Claude');
    expect(switches[0]).toContain('候选模型不可用');
  });

  it('额度用尽换号：同候选换下一账号并记住，后续排序避开耗尽账号', async () => {
    const kit = createKit([{
      type: 'codebuddy',
      accounts: [
        { id: 'a', group: 'codebuddy', isDefault: true },
        { id: 'b', group: 'codebuddy' },
      ],
    }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    const quota = new QuotaMemory();
    const failed: Array<[string, string, string | null | undefined, string]> = [];
    const succeeded: Array<[string, string, string | null | undefined]> = [];
    const hooks: TranslateQuotaHooks = {
      noteFailure(backend, accountId, model, message) {
        failed.push([backend, accountId, model, message]);
        return quota.noteFailure(backend, accountId, model, message);
      },
      noteSuccess(backend, accountId, model) {
        succeeded.push([backend, accountId, model]);
        quota.noteSuccess(backend, accountId, model);
      },
    };
    const orderCalls: string[][] = [];
    const order: EngineAccountOrder = (step, accounts) => {
      const ids = accounts.map((a) => a.ref.accountId);
      const free = ids.filter((id) => quota.check({ backend: step.backend, accountId: id, model: step.model }) === null);
      const sorted = [...free, ...ids.filter((id) => !free.includes(id))];
      orderCalls.push(sorted);
      return sorted;
    };
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd, order });
    const engine = new TranslateEngine({ factory, quota: hooks, log: () => {} });
    cleanups.push(() => engine.dispose());
    kit.plan('codebuddy', 'a', (ctx) => { ctx.fail('QUOTA_EXCEEDED', 'quota exceeded'); });
    kit.plan('codebuddy', 'b', (ctx) => { ctx.assistant('译文-b'); ctx.ok('译文-b'); });
    engine.applyConfig(cfg(route('codebuddy', 'codebuddy')));
    await waitFor(() => engine.state().status === 'ready');

    const switches: string[] = [];
    const deltas: string[] = [];
    const out = await engine.translate({
      lang: 'zh', text: '原文', signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d), onSwitch: (m) => switches.push(m),
    });
    expect(out.text).toBe('译文-b');
    expect(deltas).toEqual(['译文-b']);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toContain('额度已用尽');
    expect(switches[0]).toContain('b');

    await waitFor(() => engine.state().status === 'ready');
    expect(kit.starts.map((s) => s.accountId)).toEqual(['a', 'b', 'b']);
    expect(failed).toEqual([['codebuddy', 'a', 'small', 'quota exceeded']]);
    expect(succeeded).toEqual([['codebuddy', 'b', 'small']]);
    expect(quota.check({ backend: 'codebuddy', accountId: 'a', model: 'small' })).not.toBeNull();
    expect(quota.check({ backend: 'codebuddy', accountId: 'b', model: 'small' })).toBeNull();
    expect(orderCalls.length).toBeGreaterThanOrEqual(3);
    expect(orderCalls[orderCalls.length - 1]).toEqual(['b', 'a']);

    kit.plan('codebuddy', 'b', (ctx) => { ctx.assistant('译文-b2'); ctx.ok('译文-b2'); });
    const second = await engine.translate({
      lang: 'zh', text: '再来', signal: new AbortController().signal, onDelta: () => {},
    });
    expect(second.text).toBe('译文-b2');
    await waitFor(() => engine.state().status === 'ready');
    expect(kit.starts.map((s) => s.accountId)).toEqual(['a', 'b', 'b', 'b']);
    expect(succeeded).toEqual([['codebuddy', 'b', 'small'], ['codebuddy', 'b', 'small']]);
  });

  it('等待预热时父 signal 取消：立即拒绝「已取消」，不发送 prompt', async () => {
    const kit = createKit([{ type: 'cancel', accounts: [{ id: 'first', group: 'g', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    const gate = kit.holdNextStart('cancel');
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const states: string[] = [];
    const engine = new TranslateEngine({ factory, log: () => {}, onState: (s) => states.push(s.status) });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(route('cancel', 'g')));
    await gate.entered;
    const cancelledId = kit.starts[0]!.sessionId;
    try {
      const ac = new AbortController();
      const p = engine.translate({
        lang: 'zh', text: 'x', signal: ac.signal, onDelta: () => {},
      });
      await tick(10);
      ac.abort();
      await expectCancelled(p);
      expect(states).not.toContain('error');
      await waitFor(() => engine.state().status === 'ready', 200);
      expect(kit.counts.start).toBe(2);
      expect(kit.counts.prompt).toBe(0);
      expect(kit.prompts).toHaveLength(0);
    } finally {
      gate.release();
    }
    await waitFor(() => kit.sessions.some((s) => s.sessionId === cancelledId && s.closed));
    await expect(kit.registry.session(cancelledId)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    expect(states).not.toContain('error');
    expect(kit.counts.close).toBe(1);
    expect(kit.prompts).toHaveLength(0);
  });

  it('预热中主动 dispose 唤醒 run，迟到的启动失败不作为意外退出', async () => {
    const kit = createKit([{ type: 'dispose' }]);
    cleanups.push(() => kit.dispose());
    const gate = kit.holdNextStart('dispose');
    kit.failNextStart('dispose');
    const runner = createEngineRunnerFactory({ registry: kit.registry, cwd: tempCwd() }).create(route('dispose'));
    const exited = vi.fn();
    void runner.exited.then(exited);
    await gate.entered;
    const task = runner.run({ lang: 'zh', text: 'x', signal: new AbortController().signal, onDelta: () => {} });
    try {
      runner.dispose();
      await expectCancelled(task);
    } finally {
      gate.release();
    }
    await vi.waitFor(async () => {
      await expect(kit.registry.session(kit.starts[0]!.sessionId)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    });
    expect(kit.counts).toMatchObject({ prompt: 0, close: 1 });
    expect(exited).not.toHaveBeenCalled();
  });

  it('用量映射：忽略 subagent，映射 main 的缓存点与账号类型，onUsage 抛错不影响翻译', async () => {
    const kit = createKit([{ type: 'usage', accounts: [{ id: 'a', group: 'api', isDefault: true }] }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    kit.plan('usage', 'a', (ctx) => {
      ctx.usage({ requestId: 'req-sub', scope: 'subagent', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
      ctx.usage({
        requestId: 'req-1', scope: 'main', input: 10, output: 5, cacheRead: 40, cacheWrite: 50,
        cacheWrite1h: 30, model: 'small', at: 1000, estimated: true,
      });
      ctx.assistant('用量测试');
      ctx.ok('用量测试');
    });
    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const engine = new TranslateEngine({ factory, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig(cfg(route('usage', 'api')));
    await waitFor(() => engine.state().status === 'ready');
    const got: Array<{ point: CachePoint; meta: TranslateUsageMeta }> = [];
    const out = await engine.translate({
      lang: 'zh', text: 'x', signal: new AbortController().signal, onDelta: () => {},
      onUsage: (point, meta) => { got.push({ point, meta }); throw new Error('记账炸了'); },
    });
    expect(out.text).toBe('用量测试');
    expect(got).toHaveLength(1);
    expect(got[0]!.point).toEqual({
      id: 'req-1', turn: 0, input: 10, create: 50, read: 40, rate: 40,
      output: 5, model: 'small', create1h: 30, at: 1000, estimated: true,
    });
    expect(got[0]!.meta).toEqual({ backend: 'usage', account: 'a', accountKind: 'api' });
  });

  it('分组严格：组里没有账号不回退到其他组的账号', async () => {
    const kit = createKit([{
      type: 'claude',
      accounts: [{ id: 'sub', group: 'claude', isDefault: true, state: 'ready' }],
    }]);
    cleanups.push(() => kit.dispose());
    const cwd = tempCwd();
    const accounts = await (await kit.registry.get('claude')).accounts();
    expect(candidateEngineAccounts({ backend: 'claude', group: 'claude' }, accounts).map((a) => a.ref.accountId))
      .toEqual(['sub']);
    expect(candidateEngineAccounts({ backend: 'claude', group: 'api' }, accounts)).toEqual([]);
    expect(candidateEngineAccounts({ backend: 'claude', group: 'claude' }, [
      ...accounts,
      { ...accounts[0]!, ref: { ...accounts[0]!.ref, accountId: 'disabled' }, state: 'disabled' },
    ]).map((a) => a.ref.accountId)).toEqual(['sub']);

    const factory = createEngineRunnerFactory({ registry: kit.registry, cwd });
    const runner = factory.create({ backend: 'claude', group: 'api', model: 'small', effort: null });
    await expect(runner.ready).rejects.toThrow('没有可用的 Claude 账号（未登录或已停用）');
    expect(kit.counts).toMatchObject({ open: 0, warm: 0, start: 0, prompt: 0 });
    expect(kit.starts).toHaveLength(0);
  });
});
