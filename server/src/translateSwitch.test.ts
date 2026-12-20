// 选中翻译：账号额度用尽时换下一个候选账号重试（引擎）+ switch 事件（服务）。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUXILIARY_MODELS_CONFIG, type SubagentRoute, type TranslateEvent } from '@cosyee/shared';
import { QuotaMemory } from './delegate/quota.js';
import { pickAccount, TranslateEngine, type TextRouteStep, type TranslateCreateOptions, type TranslateRun, type TranslateRunner } from './translate/engine.js';
import { AcpTranslatePools } from './translate/acpRunner.js';
import { createCodexRunner } from './translate/codexRunner.js';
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

// ---- ACP 运行器：预热探测没结束前不发 prompt（换号后新待命被立刻拿来重试时，并发会话会吞掉结果） ----
describe('ACP 翻译运行器等预热', () => {
  it.each([undefined, 0, -1, 1.5])('无有效代次 %s 时两种待命对象均不建进程', generation => {
    const candidates = () => ['same'];
    const executionGeneration = () => generation;
    const cwd = vi.fn(() => os.tmpdir());
    const pools = new AcpTranslatePools({
      bin: () => 'codebuddy', candidates, cwd, executionGeneration, accountFor: (_, id) => ({ id, dir: null }),
    });
    const prewarm = vi.fn();
    const run = vi.fn();
    try {
      expect(() => pools.create(ROUTE)).toThrow('账号已失效');
      expect(() => createCodexRunner({
        backend: () => ({ prewarm, run }), candidates, executionGeneration, cwd,
      }, { backend: 'codex', group: 'codex', model: null, effort: null })).toThrow('账号已失效');
      expect(cwd).not.toHaveBeenCalled();
      expect(prewarm).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally { pools.dispose(); }
  });

  it('dropIdle 只退场指定族和账号的失效待命对象，旧引用不重新预热', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-standby-'));
    tmpDirs.push(dir);
    let generation = 5;
    const release = vi.fn();
    const run = vi.fn();
    const prewarm = vi.fn();
    const made: TranslateRunner[] = [];
    const engine = new TranslateEngine({
      factory: { create(route) {
        const runner = createCodexRunner({
          backend: () => ({ hold: () => release, prewarm, run }), candidates: () => ['same'],
          executionGeneration: () => generation, cwd: () => dir,
        }, route);
        made.push(runner);
        return runner;
      } },
      log: () => {},
    });
    try {
      engine.applyConfig({ route: { backend: 'codex', group: 'codex', model: null, effort: null }, warm: true, target: 'zh', alt: 'en' });
      const old = made[0]!;
      await old.ready;
      expect(old).toMatchObject({ accountId: 'same', accountFamily: 'codex', accountGeneration: 5 });
      expect(prewarm).toHaveBeenCalledWith(dir, 'same', 5);
      engine.dropIdle({ family: 'codex', id: 'same' });
      generation++;
      engine.dropIdle({ family: 'agy', id: 'same' });
      engine.dropIdle({ family: 'codex', id: 'other' });
      expect(release).not.toHaveBeenCalled();
      engine.dropIdle({ family: 'codex', id: 'same' });
      engine.dropIdle({ family: 'codex', id: 'same' });
      expect(release).toHaveBeenCalledOnce();
      await expect(old.run({ text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: vi.fn() })).rejects.toThrow('账号已失效');
      expect(made).toHaveLength(1);
      expect(prewarm).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
    } finally { engine.dispose(); }
  });

  it('retire 只通知指定后端，未使用过的后端不建池', () => {
    const pools = new AcpTranslatePools({
      bin: () => null, candidates: () => [], accountFor: () => null, cwd: () => os.tmpdir(),
    });
    try {
      const agy = vi.spyOn(pools.pool('agy'), 'retireAll');
      const dsh = vi.spyOn(pools.pool('dsh'), 'retireAll');
      const create = vi.spyOn(pools, 'pool');
      pools.retire('codebuddy');
      pools.retire('agy');
      expect(create).not.toHaveBeenCalled();
      expect(agy).toHaveBeenCalledOnce();
      expect(dsh).not.toHaveBeenCalled();
    } finally {
      pools.dispose();
    }
  });

  function fakePools(models: () => Promise<unknown>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tsw-'));
    tmpDirs.push(dir);
    const pools = new AcpTranslatePools({ bin: () => 'codebuddy', candidates: () => ['b'], accountFor: (_b, id) => ({ id, dir: null }), cwd: () => dir });
    const calls: string[] = [];
    const fakePool = {
      hold: () => () => {},
      models: () => models(),
      prewarm: () => {},
      forgetSession: () => {},
      stopAccount: () => {},
      run: async () => {
        calls.push('run');
        return { response: '译文' };
      },
    };
    (pools as unknown as { pool: () => unknown }).pool = () => fakePool;
    return { runner: pools.create(ROUTE), calls };
  }

  it('探测完成后才调用 pool.run；探测失败照常跑', async () => {
    let finish!: () => void;
    const { runner, calls } = fakePools(() => new Promise<void>((r) => (finish = r)));
    const p = runner.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([]);
    finish();
    await expect(p).resolves.toMatchObject({ text: '译文' });
    expect(calls).toEqual(['run']);
    runner.dispose();

    const bad = fakePools(() => Promise.reject(new Error('probe failed')));
    await expect(bad.runner.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} })).resolves.toMatchObject({ text: '译文' });
    bad.runner.dispose();
  });

  it('等预热时取消：直接抛「已取消」，不发 prompt', async () => {
    const { runner, calls } = fakePools(() => new Promise<void>(() => {}));
    const ac = new AbortController();
    const p = runner.run({ lang: 'zh', text: 'hi', signal: ac.signal, onDelta: () => {} });
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
    expect(calls).toEqual([]);
    runner.dispose();
  });
});
