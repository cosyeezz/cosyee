// 选中翻译的用量记录：runner 解析 → service 记账（全局账本 + 会话 sidecar）→ 会话级汇总。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { BUILTIN_PRICES, DEFAULT_AUXILIARY_MODELS_CONFIG, requestCost, type CachePoint, type SubagentRoute } from '@cosyee/shared';
import { createEngineRunnerFactory } from './engine/host/oneshotRunner.js';
import { createKit, type PromptContext } from './engine/host/oneshotTestKit.js';
import { recordTranslateUsage, translateRequestId } from './ledger/collect/translate.js';
import { buildAccountUsageSegments } from './ledger/service.js';
import { setLedgerSink, type LedgerRequest } from './ledger/sink.js';
import { encodeCwd } from './engine/shared/pathIds.js';
import { testSessions, type TestSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import type { TranslateRun, TranslateUsageMeta } from './translate/engine.js';
import { createEngineTextFactory } from './translate/engineText.js';
import { translateSystemPromptHot, translateUserMessage } from './translate/prompt.js';
import { TranslateService } from './translate/service.js';
import { TranslationStore } from './translate/store.js';
import { StateStore } from './workspaces.js';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tu-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  setLedgerSink(null);
  vi.unstubAllEnvs();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const ROUTE: SubagentRoute = { backend: 'claude', group: 'claude', model: 'haiku', effort: null };
const pt = (id: string, o: Partial<CachePoint> = {}): CachePoint => ({ id, turn: 0, input: 100, create: 0, read: 400, rate: 80, output: 20, at: 1000, model: 'claude-haiku-4-5', ...o });
const tick = () => new Promise<void>((r) => setTimeout(r, 10));

describe('recordTranslateUsage', () => {
  it('layer=translate、记在会话名下、id 带会话前缀', () => {
    const got: LedgerRequest[] = [];
    setLedgerSink({ record: (r) => got.push(r), snapshot: () => {} });
    recordTranslateUsage(pt('msg_1'), { backend: 'claude', account: 'acc1', accountKind: 'api', session: 'sess-1', at: 5 });
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      backend: 'claude', id: translateRequestId('sess-1', 'msg_1'), account: 'acc1', accountKind: 'api',
      session: 'sess-1', layer: 'translate', input: 100, read: 400, output: 20, model: 'claude-haiku-4-5',
    });
    expect(got[0]!.id).toBe('translate:sess-1:msg_1');
  });

  it('账号轨迹不把翻译算进去', () => {
    const base = { backend: 'claude', account: 'a', accountKind: 'subscription', session: 's', agent: null, toolUseId: null, model: 'claude-haiku-4-5', effort: null, input: 1, create5m: 0, create1h: 0, read: 0, output: 1, reasoning: 0, fast: false, usGeo: false, estimated: false } as const;
    const segs = buildAccountUsageSegments(
      [
        { ...base, id: 'a', at: 1, layer: 'main' },
        { ...base, id: 'translate:s:b', at: 2, layer: 'translate', account: 'other' },
      ],
      [],
      BUILTIN_PRICES,
    );
    expect(segs.map((s) => s.account)).toEqual(['a']);
  });
});

describe('TranslationStore 用量文件', () => {
  it('追加 / 同 id 合并（输出取大）/ 坏行跳过 / 删除会话一并删除', () => {
    const st = new TranslationStore(tmpDir());
    st.appendUsage('s1', pt('m1', { output: 1 }));
    st.appendUsage('s1', pt('m1', { output: 30 }));
    st.appendUsage('s1', pt('m2'));
    fs.appendFileSync(st.usagePath('s1'), '坏行\n');
    expect(st.readUsage('s1').map((p) => [p.id, p.output])).toEqual([['m1', 30], ['m2', 20]]);
    expect(st.readUsage('nope')).toEqual([]);
    st.delete('s1');
    expect(fs.existsSync(st.usagePath('s1'))).toBe(false);
    expect(st.readUsage('s1')).toEqual([]);
  });
});

// ---- 新引擎文本运行器用量、提示与取消 ----
describe('新引擎文本运行器用量与提示', () => {
  function setup(backend: 'claude' | 'pi' | 'codex' | 'agy' | 'dsh', accountId = 'default') {
    const kit = createKit([{
      type: backend,
      accounts: [{ id: accountId }],
      capabilities: ['effort'],
      models: [{ id: 'small', label: 'small', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'low' }],
    }]);
    onTestFinished(() => kit.dispose());
    const factory = createEngineTextFactory({
      registry: () => kit.registry,
      cwd: tmpDir(),
      candidates: () => [accountId],
      cliInstalled: () => true,
      executionGeneration: () => 1,
      accountKind: () => 'subscription',
    });
    return { kit, factory };
  }

  it('文本任务 rawMessage=true 直接发送原文，默认包 translateUserMessage', async () => {
    const { kit, factory } = setup('claude');
    kit.plan('claude', 'default', (ctx) => { ctx.assistant('完成'); ctx.ok('完成'); });
    const r1 = factory.create(ROUTE, { systemPrompt: 'SYS', rawMessage: true, effort: null });
    try {
      await expect(r1.run({ lang: 'zh', text: '原始 JSON', signal: new AbortController().signal, onDelta: () => {} }))
        .resolves.toEqual({ text: '完成' });
      expect(kit.prompts[0]!.content).toEqual([{ type: 'text', text: '原始 JSON' }]);
      expect(kit.starts[0]!.spec.systemPrompt).toBe('SYS');
    } finally { r1.dispose(); }

    kit.plan('claude', 'default', (ctx) => { ctx.assistant('你好'); ctx.ok('你好'); });
    const r2 = factory.create(ROUTE);
    try {
      await expect(r2.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} }))
        .resolves.toEqual({ text: '你好' });
      expect(kit.prompts[1]!.content).toEqual([{ type: 'text', text: translateUserMessage('zh', 'hi') }]);
      expect(kit.starts[1]!.spec.systemPrompt).toBe(translateSystemPromptHot());
    } finally { r2.dispose(); }
  });

  it('用量经 onUsage 上报，meta 带账号与类型；取消时已到的用量已上报', async () => {
    const { kit, factory } = setup('claude');
    kit.plan('claude', 'default', (ctx) => {
      ctx.usage({ requestId: 'msg_a', model: 'claude-haiku-4-5', input: 50, cacheRead: 300, output: 1 });
      ctx.usage({ requestId: 'msg_a', model: 'claude-haiku-4-5', input: 50, cacheRead: 300, output: 42 });
      ctx.assistant('你好');
      ctx.ok('你好');
    });
    const r1 = factory.create(ROUTE);
    const got: Array<[CachePoint, TranslateUsageMeta]> = [];
    try {
      await expect(r1.run({
        lang: 'zh', text: 'hi', signal: new AbortController().signal,
        onDelta: () => {}, onUsage: (point, m) => got.push([point, m]),
      })).resolves.toMatchObject({ text: '你好' });
      const last = got.at(-1)!;
      expect(last[0]).toMatchObject({ id: 'msg_a', input: 50, read: 300, output: 42, model: 'claude-haiku-4-5' });
      expect(last[1]).toEqual({ backend: 'claude', account: 'default', accountKind: 'subscription' });
    } finally { r1.dispose(); }

    // 取消：已到的用量已上报
    let promptCtx!: PromptContext;
    let enteredResolve!: () => void;
    const entered = new Promise<void>(r => { enteredResolve = r; });
    kit.plan('claude', 'default', (ctx) => {
      promptCtx = ctx;
      enteredResolve();
    });
    const r2 = factory.create(ROUTE);
    const ac = new AbortController();
    const gotCancel: CachePoint[] = [];
    try {
      const p = r2.run({ lang: 'zh', text: 'hi', signal: ac.signal, onDelta: () => {}, onUsage: (point) => gotCancel.push(point) });
      p.catch(() => {});
      await entered;
      promptCtx.usage({ requestId: 'msg_b', model: 'claude-haiku-4-5', input: 70, cacheRead: 0, output: 1 });
      await tick();
      ac.abort();
      await expect(p).rejects.toThrow('已取消');
      expect(gotCancel.map((x) => x.id)).toEqual(['msg_b']);
      expect(gotCancel[0]!.input).toBe(70);
    } finally { r2.dispose(); }
  });

  it.each([undefined, { rawMessage: true, systemPrompt: 'SYS', effort: 'high' as const }] as const)(
    'Pi 按选项发送提示与 effort %j',
    async (opts) => {
      const { kit, factory } = setup('pi', 'a');
      kit.plan('pi', 'a', (ctx) => { ctx.assistant('ok'); ctx.ok('ok'); });
      const runner = factory.create({ backend: 'pi', group: 'pi', model: null, effort: null }, opts);
      try {
        await runner.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} });
        expect(kit.starts[0]!.spec.systemPrompt).toBe(opts?.systemPrompt ?? translateSystemPromptHot());
        expect(kit.starts[0]!.spec.effort).toBe(opts?.effort ?? 'low');
        expect(kit.prompts[0]!.content).toEqual([{ type: 'text', text: opts?.rawMessage ? 'hi' : translateUserMessage('zh', 'hi') }]);
      } finally { runner.dispose(); }
    },
  );

  it.each([true, false])('Codex 已发送的结果和历史用量保留，注入代次=%s', async (guarded) => {
    const kit = createKit([{ type: 'codex', accounts: [{ id: 'same' }] }]);
    onTestFinished(() => kit.dispose());
    let generation = 3;
    const onUsage = vi.fn();
    kit.plan('codex', 'same', (ctx) => {
      generation++;
      ctx.usage({ requestId: 'original', model: 'm', input: 100, output: 10 });
      ctx.assistant('done');
      ctx.ok('done');
    });
    const factory = guarded
      ? createEngineTextFactory({
          registry: () => kit.registry,
          cwd: tmpDir(),
          candidates: () => ['same'],
          cliInstalled: () => true,
          executionGeneration: () => generation,
          accountKind: () => 'subscription',
        })
      : createEngineRunnerFactory({
          registry: kit.registry,
          cwd: tmpDir(),
          candidates: () => ['same'],
          accountKind: () => 'subscription',
        });
    const runner = factory.create({ backend: 'codex', group: 'codex', model: null, effort: null });
    const input: TranslateRun = { text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: vi.fn(), onUsage };
    try {
      const result = await runner.run(input);
      expect(result.text).toBe('done');
      expect(onUsage).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'original', input: 100, output: 10 }),
        { backend: 'codex', account: 'same', accountKind: 'subscription' },
      );
      if (guarded) {
        await expect(runner.run(input)).rejects.toThrow('账号已失效');
      }
    } finally { runner.dispose(); }
  });

  it('Dsh 无可用账号、代次失效、未安装均不启动会话', async () => {
    const kit = createKit([{ type: 'dsh', accounts: [{ id: 'a' }] }]);
    onTestFinished(() => kit.dispose());
    let cands: string[] = [];
    let gen: number | undefined = undefined;
    const factory = createEngineTextFactory({
      registry: () => kit.registry,
      cwd: tmpDir(),
      candidates: () => cands,
      cliInstalled: () => false,
      executionGeneration: () => gen,
      accountKind: () => undefined,
    });
    const route: SubagentRoute = { backend: 'dsh', group: 'dsh', model: null, effort: null };
    // 先选账号并核对代次，再按账号所在位置检查命令行。
    expect(() => factory.create(route)).toThrow('没有可用');
    cands = ['a'];
    expect(() => factory.create(route)).toThrow('账号已失效');
    gen = 1;
    const runner = factory.create(route);
    onTestFinished(() => runner.dispose());
    await expect(runner.ready).rejects.toThrow('没有安装');
    expect(kit.starts).toHaveLength(0);
  });

  it('Agy 上报 onUsage 带 backend 与账号，并支持自定义 systemPrompt / effort', async () => {
    const { kit, factory } = setup('agy', 'a1');
    kit.plan('agy', 'a1', (ctx) => {
      ctx.usage({ requestId: 'agy:sid:1', model: 'm', input: 100, output: 10 });
      ctx.assistant('译文');
      ctx.ok('译文');
    });
    const r1 = factory.create({ backend: 'agy', group: 'agy', model: null, effort: null });
    const got: Array<[CachePoint, TranslateUsageMeta]> = [];
    try {
      await r1.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {}, onUsage: (p, m) => got.push([p, m]) });
      expect(got).toHaveLength(1);
      expect(got[0]![0]).toMatchObject({ id: 'agy:sid:1', input: 100, output: 10 });
      expect(got[0]![1]).toEqual({ backend: 'agy', account: 'a1', accountKind: 'subscription' });
    } finally { r1.dispose(); }

    kit.plan('agy', 'a1', (ctx) => { ctx.assistant('x'); ctx.ok('x'); });
    const r2 = factory.create({ backend: 'agy', group: 'agy', model: null, effort: null }, { systemPrompt: 'SYS', rawMessage: true, effort: 'high' });
    try {
      await r2.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} });
      expect(kit.starts[1]!.spec.systemPrompt).toBe('SYS');
      expect(kit.starts[1]!.spec.effort).toBe('high');
      expect(kit.prompts[1]!.content).toEqual([{ type: 'text', text: 'hi' }]);
    } finally { r2.dispose(); }
  });
});

// ---- service：成功 / 出错 / 取消都记账 ----
function fakeRes() {
  const res = new EventEmitter() as EventEmitter & { writableEnded: boolean; destroyed: boolean; writeHead: () => void; flushHeaders: () => void; write: () => boolean; end: () => void };
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = () => {};
  res.flushHeaders = () => {};
  res.write = () => true;
  res.end = () => {
    res.writableEnded = true;
  };
  return res;
}

type FakeReq = { signal: AbortSignal; onUsage?: (p: CachePoint, m: TranslateUsageMeta) => void };

function makeService(translate: (req: FakeReq) => Promise<{ text: string }>) {
  const store = new TranslationStore(tmpDir());
  const ledgerRows: LedgerRequest[] = [];
  setLedgerSink({ record: (r) => ledgerRows.push(r), snapshot: () => {} });
  const config = { route: ROUTE, warm: true, target: 'zh', alt: 'en' } as never;
  const engine = {
    state: () => ({ config, status: 'ready' }),
    applyConfig: (c: unknown) => ({ config: c, status: 'off' }),
    translate: async (req: FakeReq) => ({ ...(await translate(req)), firstDeltaMs: 1, totalMs: 1 }),
    dispose: () => {},
  };
  const svc = new TranslateService({
    engine: engine as never,
    store,
    config: { getAuxiliaryConfig: () => ({ ...DEFAULT_AUXILIARY_MODELS_CONFIG, translate: config }) },
    accountKind: (b, id) => (b === 'codex' && id === 'cx' ? 'api' : undefined),
    now: () => 777,
    log: () => {},
  });
  return { svc, store, ledgerRows };
}
const body = { sessionId: 's1', source: { msgId: 'm1', exact: 'Hello world' } };
const reqOf = () => new EventEmitter() as unknown as IncomingMessage;

describe('TranslateService 记账', () => {
  it('成功：账本与会话文件各记一次，账号类型用运行器给的值', async () => {
    const { svc, store, ledgerRows } = makeService(async (req) => {
      req.onUsage?.(pt('m_1', { at: 900 }), { backend: 'claude', account: 'acc', accountKind: 'kiro' });
      return { text: '你好' };
    });
    await svc.handle(body, reqOf(), fakeRes() as unknown as ServerResponse);
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]).toMatchObject({ layer: 'translate', session: 's1', id: 'translate:s1:m_1', account: 'acc', accountKind: 'kiro', at: 900 });
    expect(store.readUsage('s1').map((p) => p.id)).toEqual(['m_1']);
  });

  it('出错：出错前的用量照记；缺 accountKind 时由 resolver / 后端规则补', async () => {
    const { svc, store, ledgerRows } = makeService(async (req) => {
      req.onUsage?.(pt('c1', { at: undefined }), { backend: 'codex', account: 'cx' });
      req.onUsage?.(pt('d1'), { backend: 'dsh' });
      req.onUsage?.(pt('k1'), { backend: 'kirocli', account: 'kk' });
      req.onUsage?.(pt('g1'), { backend: 'agy', account: 'ag' });
      throw new Error('boom');
    });
    await svc.handle(body, reqOf(), fakeRes() as unknown as ServerResponse);
    expect(ledgerRows.map((r) => [r.backend, r.account, r.accountKind])).toEqual([
      ['codex', 'cx', 'api'],
      ['dsh', 'default', 'api'],
      ['kirocli', 'kk', 'kiro'],
      ['agy', 'ag', 'subscription'],
    ]);
    expect(ledgerRows[0]!.at).toBe(777);
    expect(store.readUsage('s1')).toHaveLength(4);
    expect(store.read('s1')).toEqual({});
  });

  it('取消：已产生的用量也记，译文不保存', async () => {
    const { svc, store, ledgerRows } = makeService(
      (req) =>
        new Promise((_res, rej) => {
          req.onUsage?.(pt('x1'), { backend: 'claude', account: 'acc', accountKind: 'subscription' });
          req.signal.addEventListener('abort', () => rej(new Error('已取消')));
        }),
    );
    const res = fakeRes();
    const p = svc.handle(body, reqOf(), res as unknown as ServerResponse);
    await tick();
    res.emit('close');
    await p;
    expect(ledgerRows.map((r) => r.id)).toEqual(['translate:s1:x1']);
    expect(store.readUsage('s1').map((x) => x.id)).toEqual(['x1']);
    expect(store.read('s1')).toEqual({});
  });
});

// ---- 会话级汇总 ----
describe('sessions 汇总翻译用量', () => {
  const SID = 'dddddddd-0000-4000-8000-000000000004';
  const FORK = 'eeeeeeee-0000-4000-8000-000000000005';
  const CWD = 'F:\\Cosyee\\spike\\fake-ws';

  it('usage.subs 含翻译 token；subagentCosts 多出 source=translate 一项，按价格表计价；沿 fork 链收集', async () => {
    const tmp = tmpDir();
    for (const key of [
      'HOME', 'USERPROFILE', 'COSYEE_HOME', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR',
      'APPDATA', 'LOCALAPPDATA', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CODEX_HOME', 'DSH_HOME', 'PI_HOME', 'PI_CODING_AGENT_DIR',
      'AGY_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME', 'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR', 'KIRO_HOME', 'KIRO_CLI_HOME',
      'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
      'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR', 'COSYEE_CODEBUDDY_ACCOUNTS_DIR',
      'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
    ]) vi.stubEnv(key, path.join(tmp, key));
    vi.stubEnv('CLAUDE_CONFIG_DIR', tmp);
    const store = new StateStore(path.join(tmp, 'state.json'));
    let sessions: TestSessions | undefined;
    try {
      const dir = path.join(tmp, 'projects', encodeCwd(CWD));
      fs.mkdirSync(dir, { recursive: true });
      for (const id of [SID, FORK]) fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
      await store.load();
      const usages: Record<string, CachePoint[]> = {
        [SID]: [pt('t1', { at: 20, input: 1000, read: 2000, output: 500 }), pt('late', { at: 30 }), pt('unknown', { at: undefined })],
        [FORK]: [pt('t2', { input: 10, read: 0, output: 5, model: 'some-unknown-model' })],
      };
      const translations = new TranslationStore(tmp);
      for (const [sid, points] of Object.entries(usages)) for (const p of points) translations.appendUsage(sid, p);
      translations.appendUsage(SID, pt('t1', { at: 40, output: 9000 }));
      sessions = testSessions(new DotState(store), {
        translateUsageOf: (id: string, until?: number) => translations.readUsage(id, until),
        forkOf: (id: string) => id === FORK ? { src: SID, at: 30, until: 20 } : undefined,
      } as never);

      const costs = await sessions.subagentCosts(FORK, CWD, BUILTIN_PRICES);
      const t = costs.find((c) => c.source === 'translate')!;
      expect(t).toMatchObject({ agentId: 'translate', toolUseId: null, agentType: '翻译', requests: 2, unpriced: 1 });
      expect(t.points?.map((p) => p.id)).toEqual(['t2', 't1']);
      expect(t.cost).toEqual(requestCost(BUILTIN_PRICES, { model: 'claude-haiku-4-5', input: 1000, create: 0, create1h: 0, read: 2000, output: 500 })!);

      const u = await sessions.usage(FORK, CWD);
      expect(u.subs.total.input).toBe(1010);
      expect(u.subs.total.output).toBe(505);

      translations.delete(SID);
      translations.delete(FORK);
      expect((await sessions.subagentCosts(SID, CWD, BUILTIN_PRICES)).some((c) => c.source === 'translate')).toBe(false);
    } finally {
      sessions?.transcripts.titles.close();
      try { await store.idle(); } finally { store.closeAccounts(); }
    }
  });
});
