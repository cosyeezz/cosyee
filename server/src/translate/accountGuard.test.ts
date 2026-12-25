import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuotaMemory } from '../delegate/quota.js';
import { createEngineRunnerFactory } from '../engine/host/oneshotRunner.js';
import { createKit, type PromptContext } from '../engine/host/oneshotTestKit.js';
import { StaleTranslateAccountError, TranslateEngine, type TextRouteStep, type TranslateRunner } from './engine.js';
import { createEngineTextFactory } from './engineText.js';

type Family = 'claude' | 'pi';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const input = (signal = new AbortController().signal) => ({
  text: 'hi', lang: 'zh' as const, signal, onDelta: vi.fn(), onUsage: vi.fn(),
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(family: Family, guarded = true) {
  const route = { backend: family, group: family, model: null, effort: null };
  const generations = new Map<string, number>([['same', 1], ['next', 3]]);
  const kit = createKit([{ type: family, accounts: [{ id: 'same' }, { id: 'next' }] }]);
  cleanups.push(() => kit.dispose());
  const executionGeneration = vi.fn((_backend: string, id: string) => generations.get(id));
  const runners: TranslateRunner[] = [];
  const base = guarded
    ? createEngineTextFactory({
        registry: () => kit.registry,
        cwd: os.tmpdir(),
        candidates: () => ['same', 'next'],
        cliInstalled: () => true,
        executionGeneration,
        accountKind: () => undefined,
      })
    : createEngineRunnerFactory({
        registry: kit.registry,
        cwd: os.tmpdir(),
        candidates: () => ['same', 'next'],
      });
  const create = (r: TextRouteStep = route, opts?: Parameters<typeof base.create>[1]) => {
    const runner = base.create(r, opts);
    runners.push(runner);
    cleanups.push(() => runner.dispose());
    return runner;
  };
  const warm = () => {
    const engine = new TranslateEngine({ factory: { create }, log: () => {} });
    cleanups.push(() => engine.dispose());
    engine.applyConfig({ route, warm: true, target: 'zh', alt: 'en' });
    return engine;
  };
  return { kit, route, runners, create, warm, executionGeneration, generations };
}

describe.each(['claude', 'pi'] as const)('%s 新引擎文本账号代次与进程收尾', (family) => {
  it.each([
    ['同代', '成功'], ['同代', '额度不足'], ['重登', '成功'], ['重登', '额度不足'],
  ])('%s 后原请求%s，只更新原代额度', async (change, outcome) => {
    const f = fixture(family);
    const quota = new QuotaMemory();
    const key = { backend: family, accountId: 'same', model: null };
    let promptCtx!: PromptContext;
    let enteredResolve!: () => void;
    const entered = new Promise<void>(r => { enteredResolve = r; });
    f.kit.plan(family, 'same', (ctx) => {
      promptCtx = ctx;
      enteredResolve();
    });
    const engine = new TranslateEngine({
      factory: {
        create: (r, opts) => {
          if (opts?.exclude?.includes('same')) throw new Error('没有其他候选');
          return f.create(r, opts);
        },
      },
      quota,
      log: () => {},
    });
    cleanups.push(() => engine.dispose());
    engine.applyConfig({ route: f.route, warm: false, target: 'zh', alt: 'en' });
    const req = input();
    const pending = engine.translate(req);
    await entered;
    expect(f.kit.prompts).toHaveLength(1);
    if (change === '重登') f.generations.set('same', 2);
    if (outcome === '成功') {
      quota.record(key);
      expect(quota.check(key)).not.toBeNull();
      promptCtx.usage({ requestId: 'msg-1', model: 'test', input: 17, output: 1 });
      promptCtx.assistant('完成');
      promptCtx.ok('完成');
      await expect(pending).resolves.toMatchObject({ text: '完成' });
      expect(req.onUsage).toHaveBeenCalledWith(
        expect.objectContaining({ input: 17 }),
        expect.objectContaining({ backend: family, account: 'same' }),
      );
      expect(quota.check(key) !== null).toBe(change === '重登');
    } else {
      const message = family === 'claude' ? 'Claude AI usage limit reached' : 'Quota exceeded: 429 rate limit exceeded';
      promptCtx.fail('QUOTA_EXCEEDED', message);
      await expect(pending).rejects.toThrow(change === '同代' ? message : StaleTranslateAccountError);
      expect(quota.check(key) !== null).toBe(change === '同代');
    }
    expect(f.kit.starts).toHaveLength(1);
  });

  it('创建前代次已失效，拒绝启动', () => {
    const f = fixture(family);
    f.generations.clear();
    expect(() => f.create()).toThrow(StaleTranslateAccountError);
    expect(f.kit.starts).toHaveLength(0);
  });

  it.each(['取消', '停用', '重登', '读取异常'])('等待 ready 时%s，迟到就绪不能投递', async (action) => {
    const f = fixture(family);
    const gate = f.kit.holdNextStart(family);
    const runner = f.create();
    const abort = new AbortController();
    const pending = runner.run(input(abort.signal));
    await gate.entered;
    if (action === '取消') {
      abort.abort();
      await expect(pending).rejects.toThrow('已取消');
      gate.release();
    } else {
      if (action === '停用') f.generations.delete('same');
      if (action === '重登') f.generations.set('same', 2);
      if (action === '读取异常') f.executionGeneration.mockImplementationOnce(() => { throw Error('synthetic'); });
      gate.release();
      await expect(pending).rejects.toThrow(StaleTranslateAccountError);
    }
    runner.dispose();
    await flush();
    expect(f.kit.prompts).toHaveLength(0);
    expect(f.kit.starts).toHaveLength(1);
  });

  it('就绪后换代，在投递前最后一次复核', async () => {
    const f = fixture(family);
    const runner = f.create();
    await runner.ready;
    f.generations.set('same', 2);
    const pending = runner.run(input());
    await expect(pending).rejects.toThrow(StaleTranslateAccountError);
    expect(f.kit.prompts).toHaveLength(0);
  });

  it('未收到变更通知时，就绪回调也会丢弃过期的空闲会话', async () => {
    const f = fixture(family);
    const gate = f.kit.holdNextStart(family);
    const engine = f.warm();
    await gate.entered;
    f.generations.delete('same');
    gate.release();
    await flush();
    await new Promise((r) => setTimeout(r, 15));
    expect(engine.state().status).toBe('off');
    expect(f.kit.prompts).toHaveLength(0);
    expect(f.kit.starts).toHaveLength(1);
  });

  it.each([true, false])('正常完成后关闭会话，注入代次=%s', async (guarded) => {
    const f = fixture(family, guarded);
    f.kit.plan(family, 'same', (ctx) => {
      ctx.assistant('完成');
      ctx.ok('完成');
    });
    const runner = f.create();
    expect(runner.accountGeneration).toBe(guarded ? 1 : undefined);
    await expect(runner.run(input())).resolves.toMatchObject({ text: '完成' });
    runner.dispose();
    await flush();
    expect(f.kit.counts.close).toBeGreaterThanOrEqual(1);
    if (!guarded) expect(f.executionGeneration).not.toHaveBeenCalled();
  });

  it('会话意外退出后通知引擎 exited', async () => {
    const f = fixture(family);
    const runner = f.create();
    await runner.ready;
    f.kit.sessions[0]!.exit('crashed');
    await expect(runner.exited).resolves.toBeTruthy();
  });

  it.each(['启动中', '就绪后'])('%s只丢弃同族同 ID 的失效待命对象，下一次请求才选新账号', async (phase) => {
    const f = fixture(family);
    const gate = phase === '启动中' ? f.kit.holdNextStart(family) : null;
    const engine = f.warm();
    if (phase === '启动中') {
      await gate!.entered;
    } else {
      await f.runners[0]!.ready;
      await flush();
      expect(engine.state().status).toBe('ready');
    }
    const key = { family, id: 'same' };
    engine.dropIdle(key);
    f.generations.delete('same');
    engine.dropIdle({ family: family === 'pi' ? 'claude' : 'pi', id: 'same' });
    engine.dropIdle({ family, id: 'next' });
    engine.dropIdle(key);
    engine.dropIdle(key);
    if (gate) gate.release();
    await flush();
    await new Promise((r) => setTimeout(r, 15));
    expect(engine.state().status).toBe('off');
    expect(f.kit.prompts).toHaveLength(0);

    f.kit.plan(family, 'next', (ctx) => {
      ctx.assistant('新账号');
      ctx.ok('新账号');
    });
    const next = engine.translate(input());
    await expect(next).resolves.toMatchObject({ text: '新账号' });
    expect(f.runners[1]).toMatchObject({ accountFamily: family, accountId: 'next', accountGeneration: 3 });
  });

  it('待命对象已被领取时换代，等待结束后阻止投递，下一次正常重选', async () => {
    const f = fixture(family);
    const gate = f.kit.holdNextStart(family);
    const engine = f.warm();
    await gate.entered;
    const pending = engine.translate(input());
    f.generations.set('same', 2);
    engine.dropIdle({ family, id: 'same' });
    gate.release();
    await expect(pending).rejects.toThrow(StaleTranslateAccountError);
    expect(f.kit.prompts).toHaveLength(0);
    expect(engine.state().status).toBe('off');

    f.kit.plan(family, 'same', (ctx) => {
      ctx.assistant('新代');
      ctx.ok('新代');
    });
    const next = engine.translate(input());
    await expect(next).resolves.toMatchObject({ text: '新代' });
    expect(f.runners[1]).toMatchObject({ accountFamily: family, accountId: 'same', accountGeneration: 2 });
  });

  it('热备和临时会话并发发送后重登，均保留原结果及用量', async () => {
    const f = fixture(family);
    const ctxs: PromptContext[] = [];
    let bothEntered!: () => void;
    const entered = new Promise<void>(r => { bothEntered = r; });
    for (let i = 0; i < 2; i++) {
      f.kit.plan(family, 'same', (ctx) => {
        ctxs.push(ctx);
        if (ctxs.length === 2) bothEntered();
      });
    }
    const engine = f.warm();
    const requests = [input(), input()];
    const pending = requests.map(r => engine.translate(r));
    await entered;
    expect(f.kit.prompts).toHaveLength(2);
    f.generations.set('same', 2);
    engine.dropIdle({ family, id: 'same' });
    for (const i of [1, 0]) {
      ctxs[i]!.usage({ requestId: `m-${i}`, model: 'test', input: 17, output: 1 });
      ctxs[i]!.assistant('完成' + i);
      ctxs[i]!.ok('完成' + i);
      await expect(pending[i]).resolves.toMatchObject({ text: '完成' + i });
      expect(requests[i]!.onUsage).toHaveBeenCalledWith(
        expect.objectContaining({ input: 17 }),
        expect.objectContaining({ backend: family, account: 'same' }),
      );
    }
    expect(engine.state().status).toBe('off');
  });

  it('发送后取消只结束本次，迟到回复不会重复结束或投递', async () => {
    const f = fixture(family);
    let promptCtx!: PromptContext;
    let enteredResolve!: () => void;
    const entered = new Promise<void>(r => { enteredResolve = r; });
    f.kit.plan(family, 'same', (ctx) => {
      promptCtx = ctx;
      enteredResolve();
    });
    const runner = f.create();
    const ac = new AbortController();
    const req = input(ac.signal);
    const pending = runner.run(req);
    await entered;
    expect(f.kit.prompts).toHaveLength(1);
    ac.abort();
    await expect(pending).rejects.toThrow('已取消');
    promptCtx.delta('迟到');
    promptCtx.ok('迟到');
    await flush();
    expect(req.onDelta).not.toHaveBeenCalled();
    await expect(runner.run(input())).rejects.toThrow('只能用一次');
    expect(f.kit.prompts).toHaveLength(1);
  });
});
