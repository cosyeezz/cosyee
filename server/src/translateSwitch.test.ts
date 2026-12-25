// 选中翻译：账号额度用尽时换下一个候选账号重试（引擎）+ switch 事件（服务）。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUXILIARY_MODELS_CONFIG, type SubagentRoute, type TranslateEvent } from '@cosyee/shared';
import { createKit } from './engine/host/oneshotTestKit.js';
import { QuotaMemory } from './delegate/quota.js';
import { pickAccount, TranslateEngine, type TextRouteStep, type TranslateCreateOptions, type TranslateRun, type TranslateRunner } from './translate/engine.js';
import { createEngineTextFactory } from './translate/engineText.js';
import { TranslateService } from './translate/service.js';
import { TranslationStore } from './translate/store.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const ROUTE: SubagentRoute = { backend: 'codebuddy', group: 'codebuddy', model: 'deepseek-v4.1-flash', effort: null };
const QUOTA_MSG = 'Quota exceeded: 429 您的使用量已超出频率限制，将在 2026-12-04 12:00:00 重置';

/** 每个账号的行为：ok = 翻译成功；quota = 额度用尽报错；delta-quota = 先吐一段再报额度用尽；boom = 普通错误；hang = 一直等到取消 */
type Plan = 'ok' | 'quota' | 'delta-quota' | 'boom' | 'hang';

interface FakeRunner extends TranslateRunner {
  accountId: string;
  disposed: boolean;
  runs: TranslateRun[];
}

/** 假工厂：候选顺序与生产一致（额度用尽的排最后），按 exclude 跳过账号 */
function fakeFactory(accounts: string[], plan: Record<string, Plan>, quota: QuotaMemory, oneShot: boolean) {
  const made: FakeRunner[] = [];
  const candidates = (route: TextRouteStep) => {
    const ok = accounts.filter((a) => !quota.check({ backend: route.backend, accountId: a, model: route.model }));
    return [...ok, ...accounts.filter((a) => !ok.includes(a))];
  };
  const factory = {
    create(route: TextRouteStep, opts?: TranslateCreateOptions): TranslateRunner {
      const accountId = pickAccount(candidates(route), opts?.exclude);
      if (!accountId) throw new Error('没有可用的 CodeBuddy 账号（未登录或已停用）');
      const r: FakeRunner = {
        oneShot,
        accountId,
        ready: Promise.resolve(),
        exited: new Promise<string>(() => {}),
        disposed: false,
        runs: [],
        async run(run) {
          r.runs.push(run);
          const p = plan[accountId] ?? 'ok';
          if (p === 'quota') throw new Error(QUOTA_MSG);
          if (p === 'boom') throw new Error('网络断了');
          if (p === 'hang') {
            return new Promise((_res, rej) => run.signal.addEventListener('abort', () => rej(new Error('已取消')), { once: true }));
          }
          run.onDelta(`译文-${accountId}`);
          if (p === 'delta-quota') throw new Error(QUOTA_MSG);
          return { text: `译文-${accountId}` };
        },
        dispose() {
          r.disposed = true;
        },
      };
      made.push(r);
      return r;
    },
  };
  return { factory, made };
}

function setup(accounts: string[], plan: Record<string, Plan>, oneShot = true) {
  const quota = new QuotaMemory();
  const { factory, made } = fakeFactory(accounts, plan, quota, oneShot);
  const engine = new TranslateEngine({
    factory,
    quota,
    accountLabel: (_b, id) => (id === 'a' ? '账号甲' : null),
    log: () => {},
  });
  engine.applyConfig({ route: ROUTE, warm: true, target: 'zh', alt: 'en' });
  return { engine, quota, made };
}

function call(engine: TranslateEngine, signal = new AbortController().signal) {
  const deltas: string[] = [];
  const switches: string[] = [];
  const p = engine.translate({ lang: 'zh', text: 'Hello', signal, onDelta: (d) => deltas.push(d), onSwitch: (m) => switches.push(m) });
  return { p, deltas, switches };
}

const exhausted = (q: QuotaMemory, id: string) => q.check({ backend: ROUTE.backend, accountId: id, model: ROUTE.model }) !== null;

describe('翻译额度用尽换号（引擎）', () => {
  it('单次运行器：429 → 记额度、提示换号、用下一个账号翻译成功；待命按新顺序重建', async () => {
    const { engine, quota, made } = setup(['a', 'b'], { a: 'quota', b: 'ok' });
    const c = call(engine);
    await expect(c.p).resolves.toMatchObject({ text: '译文-b' });
    expect(c.switches).toEqual(['账号 账号甲 额度已用尽，改用 b']);
    expect(c.deltas).toEqual(['译文-b']);
    expect(exhausted(quota, 'a')).toBe(true);
    expect(exhausted(quota, 'b')).toBe(false);
    // 待命 a → 失败后重建的待命已是 b（a 排到最后）→ b 用完再补一个 b
    expect(made.map((r) => r.accountId)).toEqual(['a', 'b', 'b']);
    expect(made[0]!.disposed && made[1]!.disposed).toBe(true);
    expect(made[2]!.disposed).toBe(false);
    engine.dispose();
  });

  it('常驻运行器：额度用尽的待命被丢掉并换成下一个账号，之后的请求直接用新待命', async () => {
    const { engine, quota, made } = setup(['a', 'b'], { a: 'quota', b: 'ok' }, false);
    const c = call(engine);
    await expect(c.p).resolves.toMatchObject({ text: '译文-b' });
    expect(c.switches).toHaveLength(1);
    expect(made.map((r) => r.accountId)).toEqual(['a', 'b']);
    expect(made[0]!.disposed).toBe(true);
    expect(made[1]!.disposed).toBe(false);
    expect(exhausted(quota, 'a')).toBe(true);

    const c2 = call(engine);
    await expect(c2.p).resolves.toMatchObject({ text: '译文-b' });
    expect(c2.switches).toEqual([]);
    expect(made).toHaveLength(2);
    expect(made[1]!.runs).toHaveLength(2);
    engine.dispose();
  });

  it('全部账号额度用尽：每个账号只试一次，以原错误失败', async () => {
    const { engine, quota, made } = setup(['a', 'b'], { a: 'quota', b: 'quota' });
    const c = call(engine);
    await expect(c.p).rejects.toThrow(QUOTA_MSG);
    expect(c.switches).toEqual(['账号 账号甲 额度已用尽，改用 b']);
    expect(exhausted(quota, 'a') && exhausted(quota, 'b')).toBe(true);
    const runs = made.flatMap((r) => r.runs.map(() => r.accountId));
    expect(runs).toEqual(['a', 'b']);
    engine.dispose();
  });

  it('只有一个账号：不换号，直接以原错误失败', async () => {
    const { engine, made } = setup(['a'], { a: 'quota' });
    const c = call(engine);
    await expect(c.p).rejects.toThrow(QUOTA_MSG);
    expect(c.switches).toEqual([]);
    expect(made.flatMap((r) => r.runs)).toHaveLength(1);
    engine.dispose();
  });

  it('已经输出过译文：不重试（额度照记）', async () => {
    const { engine, quota, made } = setup(['a', 'b'], { a: 'delta-quota', b: 'ok' });
    const c = call(engine);
    await expect(c.p).rejects.toThrow(QUOTA_MSG);
    expect(c.deltas).toEqual(['译文-a']);
    expect(c.switches).toEqual([]);
    expect(exhausted(quota, 'a')).toBe(true);
    expect(made.filter((r) => r.accountId === 'b').flatMap((r) => r.runs)).toHaveLength(0);
    engine.dispose();
  });

  it('认不出额度用尽的错误：不重试、不记额度', async () => {
    const { engine, quota } = setup(['a', 'b'], { a: 'boom', b: 'ok' });
    const c = call(engine);
    await expect(c.p).rejects.toThrow('网络断了');
    expect(c.switches).toEqual([]);
    expect(quota.list()).toEqual([]);
    engine.dispose();
  });

  it('成功后清掉这个账号的额度记录', async () => {
    const { engine, quota } = setup(['a'], { a: 'ok' });
    quota.record({ backend: ROUTE.backend, accountId: 'a', pool: '*', resetsAt: null, source: 'error' });
    await call(engine).p;
    expect(exhausted(quota, 'a')).toBe(false);
    engine.dispose();
  });

  it('取消：不记额度、不重试', async () => {
    const { engine, quota, made } = setup(['a', 'b'], { a: 'hang', b: 'ok' });
    const ac = new AbortController();
    const c = call(engine, ac.signal);
    await new Promise((r) => setImmediate(r));
    ac.abort();
    await expect(c.p).rejects.toThrow('已取消');
    expect(quota.list()).toEqual([]);
    expect(made.filter((r) => r.accountId === 'b')).toHaveLength(0);
    engine.dispose();
  });
});

// ---- 服务：换号时写 switch 事件 ----
function fakeRes() {
  const res = new EventEmitter() as EventEmitter & { writableEnded: boolean; destroyed: boolean; out: string; writeHead: () => void; flushHeaders: () => void; write: (s: string) => boolean; end: () => void };
  res.writableEnded = false;
  res.destroyed = false;
  res.out = '';
  res.writeHead = () => {};
  res.flushHeaders = () => {};
  res.write = (s) => {
    res.out += s;
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
  };
  return res;
}

describe('翻译额度用尽换号（服务）', () => {
  it('NDJSON：start → switch → delta → done，换号提示不落盘', async () => {
    const { engine } = setup(['a', 'b'], { a: 'quota', b: 'ok' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tsw-'));
    tmpDirs.push(dir);
    const store = new TranslationStore(dir);
    const config = engine.state().config;
    const svc = new TranslateService({
      engine,
      store,
      config: { getAuxiliaryConfig: () => ({ ...DEFAULT_AUXILIARY_MODELS_CONFIG, translate: config }) },
      log: () => {},
    });
    const res = fakeRes();
    await svc.handle({ sessionId: 's1', source: { msgId: 'm1', exact: 'Hello world' } }, new EventEmitter() as unknown as IncomingMessage, res as unknown as ServerResponse);
    const ev = res.out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as TranslateEvent);
    expect(ev.map((e) => e.type)).toEqual(['start', 'switch', 'delta', 'done']);
    expect(ev[1]).toEqual({ type: 'switch', message: '账号 账号甲 额度已用尽，改用 b' });
    const saved = store.read('s1').m1!;
    expect(saved.map((e) => e.text)).toEqual(['译文-b']);
    expect(JSON.stringify(saved)).not.toContain('额度');
    engine.dispose();
  });
});

// ---- 新引擎文本工厂：代次拦截、dropIdle、等预热与取消 ----
describe('新引擎文本运行器等预热与代次', () => {
  it.each([undefined, 0, -1, 1.5])('无有效代次 %s 时不建会话', async (generation) => {
    const kit = createKit([
      { type: 'codebuddy', accounts: [{ id: 'same' }] },
      { type: 'codex', accounts: [{ id: 'same' }] },
    ]);
    try {
      const factory = createEngineTextFactory({
        registry: () => kit.registry,
        cwd: os.tmpdir(),
        candidates: () => ['same'],
        cliInstalled: () => true,
        executionGeneration: () => generation,
        accountKind: () => undefined,
      });
      expect(() => factory.create(ROUTE)).toThrow('账号已失效');
      expect(() => factory.create({ backend: 'codex', group: 'codex', model: null, effort: null })).toThrow('账号已失效');
      expect(kit.starts).toHaveLength(0);
    } finally {
      await kit.dispose();
    }
  });

  it('dropIdle 只退场指定族和账号的失效待命对象，旧引用不重新预热', async () => {
    const kit = createKit([{ type: 'codex', accounts: [{ id: 'same' }] }]);
    let generation = 5;
    const made: TranslateRunner[] = [];
    const base = createEngineTextFactory({
      registry: () => kit.registry,
      cwd: os.tmpdir(),
      candidates: () => ['same'],
      cliInstalled: () => true,
      executionGeneration: () => generation,
      accountKind: () => undefined,
    });
    const engine = new TranslateEngine({
      factory: {
        create(route, opts) {
          const runner = base.create(route, opts);
          made.push(runner);
          return runner;
        },
      },
      log: () => {},
    });
    try {
      engine.applyConfig({ route: { backend: 'codex', group: 'codex', model: null, effort: null }, warm: true, target: 'zh', alt: 'en' });
      const old = made[0]!;
      await old.ready;
      expect(old).toMatchObject({ accountId: 'same', accountFamily: 'codex', accountGeneration: 5 });
      engine.dropIdle({ family: 'codex', id: 'same' });
      expect(engine.state().status).toBe('ready');
      generation++;
      engine.dropIdle({ family: 'agy', id: 'same' });
      engine.dropIdle({ family: 'codex', id: 'other' });
      expect(engine.state().status).toBe('ready');
      engine.dropIdle({ family: 'codex', id: 'same' });
      engine.dropIdle({ family: 'codex', id: 'same' });
      expect(engine.state().status).toBe('off');
      expect(old.accountCurrent?.()).toBe(false);
      await expect(old.run({ text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: vi.fn() })).rejects.toThrow('已取消');
      expect(made).toHaveLength(1);
      expect(kit.prompts).toHaveLength(0);
    } finally {
      engine.dispose();
      await kit.dispose();
    }
  });

  it('预热完成后才发 prompt；等预热时取消直接抛「已取消」，不发 prompt', async () => {
    const kit = createKit([{ type: 'codebuddy', accounts: [{ id: 'b' }, { id: 'c' }] }]);
    try {
      let currentAccount = 'b';
      const route = { backend: 'codebuddy' as const, group: 'codebuddy' as const, model: null, effort: null };
      const gate1 = kit.holdNextStart('codebuddy');
      const factory = createEngineTextFactory({
        registry: () => kit.registry,
        cwd: os.tmpdir(),
        candidates: () => [currentAccount],
        cliInstalled: () => true,
        executionGeneration: () => 1,
        accountKind: () => undefined,
      });
      const r1 = factory.create(route);
      const p1 = r1.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} });
      await gate1.entered;
      expect(kit.prompts).toHaveLength(0);
      gate1.release();
      await expect(p1).resolves.toMatchObject({ text: 'ok' });
      expect(kit.prompts).toHaveLength(1);
      r1.dispose();

      currentAccount = 'c';
      const gate2 = kit.holdNextStart('codebuddy');
      const r2 = factory.create(route);
      const ac = new AbortController();
      const p2 = r2.run({ lang: 'zh', text: 'hi', signal: ac.signal, onDelta: () => {} });
      await gate2.entered;
      ac.abort();
      gate2.release();
      await expect(p2).rejects.toThrow('已取消');
      expect(kit.prompts).toHaveLength(1);
      r2.dispose();
    } finally {
      await kit.dispose();
    }
  });
});
