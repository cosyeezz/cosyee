// 选中翻译的用量记录：runner 解析 → service 记账（全局账本 + 会话 sidecar）→ 会话级汇总。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_PRICES, DEFAULT_AUXILIARY_MODELS_CONFIG, requestCost, type CachePoint, type SubagentRoute } from '@cosyee/shared';
import { recordTranslateUsage, translateRequestId } from './ledger/collect/translate.js';
import { buildAccountUsageSegments } from './ledger/service.js';
import { setLedgerSink, type LedgerRequest } from './ledger/sink.js';
import { encodeCwd } from './paths.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { AcpTranslatePools } from './translate/acpRunner.js';
import { createCodexRunner } from './translate/codexRunner.js';
import { createClaudeRunner } from './translate/claudeRunner.js';
import type { TranslateCreateOptions, TranslateRun, TranslateUsageMeta } from './translate/engine.js';
import { createPiRunner } from './translate/piRunner.js';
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

// ---- claude runner：逐帧喂适配器 ----
function fakeClaudeProc() {
  const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; pid: number };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.pid = 0;
  process.nextTick(() => proc.emit('spawn'));
  const send = (o: unknown) => proc.stdout.write(`${JSON.stringify(o)}\n`);
  return { proc, send };
}
const ev = (event: unknown) => ({ type: 'stream_event', event });
const msgStart = (id: string, usage: object) => ev({ type: 'message_start', message: { id, model: 'claude-haiku-4-5', usage } });

function claudeRunner(proc: unknown, opts?: TranslateCreateOptions) {
  const dir = tmpDir();
  return createClaudeRunner(
    {
      claudePath: () => 'claude',
      candidates: () => ['default'],
      prepare: (id) => ({ id, dir: null, mainDir: null }),
      cwd: () => dir,
      spawn: (() => proc) as never,
      kill: () => {},
    },
    ROUTE,
    opts,
  );
}

describe('claude 翻译运行器用量', () => {
  it('文本任务直接发送原文', async () => {
    const { proc, send } = fakeClaudeProc();
    const runner = claudeRunner(proc, { systemPrompt: 'SYS', rawMessage: true, effort: null });
    let text: string | undefined;
    proc.stdin.once('data', (line) => {
      text = JSON.parse(line.toString()).message.content[0].text;
      queueMicrotask(() => send({ type: 'result', subtype: 'success', is_error: false, result: '完成' }));
    });
    await expect(runner.run({ lang: 'zh', text: '原始 JSON', signal: new AbortController().signal, onDelta: () => {} }))
      .resolves.toEqual({ text: '完成' });
    expect(text).toBe('原始 JSON');
  });

  it('message_start / message_delta 的 usage 经 onUsage 上报，meta 带账号与类型', async () => {
    const { proc, send } = fakeClaudeProc();
    const runner = claudeRunner(proc);
    const user = new Promise<string>((resolve) => proc.stdin.once('data', (line) => {
      resolve(JSON.parse(line.toString()).message.content[0].text);
    }));
    const got: Array<[CachePoint, TranslateUsageMeta]> = [];
    const p = runner.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {}, onUsage: (point, m) => got.push([point, m]) });
    await tick();
    send(msgStart('msg_a', { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 300, output_tokens: 1 }));
    send(ev({ type: 'message_delta', delta: {}, usage: { output_tokens: 42 } }));
    send({ type: 'result', subtype: 'success', is_error: false, result: '你好' });
    await expect(p).resolves.toMatchObject({ text: '你好' });
    await expect(user).resolves.toBe(translateUserMessage('zh', 'hi'));
    expect(got.length).toBeGreaterThanOrEqual(2);
    const last = got.at(-1)!;
    expect(last[0]).toMatchObject({ id: 'msg_a', input: 50, read: 300, output: 42, model: 'claude-haiku-4-5' });
    expect(last[1]).toEqual({ backend: 'claude', account: 'default', accountKind: 'subscription' });
  });

  it('取消：已到的用量已上报', async () => {
    const { proc, send } = fakeClaudeProc();
    const runner = claudeRunner(proc);
    const ac = new AbortController();
    const got: CachePoint[] = [];
    const p = runner.run({ lang: 'zh', text: 'hi', signal: ac.signal, onDelta: () => {}, onUsage: (point) => got.push(point) });
    p.catch(() => {});
    await tick();
    send(msgStart('msg_b', { input_tokens: 70, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }));
    await tick();
    ac.abort();
    await expect(p).rejects.toThrow('已取消');
    expect(got.map((x) => x.id)).toEqual(['msg_b']);
    expect(got[0]!.input).toBe(70);
  });
});

describe('Pi 文本运行器提示', () => {
  it.each([undefined, { rawMessage: true, systemPrompt: 'SYS', effort: 'high' }] as const)('按选项发送提示 %j', async (opts) => {
    const { proc, send } = fakeClaudeProc();
    const dir = tmpDir();
    const spawn = vi.fn((_bin: string, _args: string[]) => proc);
    const messages: string[] = [];
    proc.stdin.on('data', (line) => {
      const cmd = JSON.parse(line.toString());
      send({ type: 'response', id: cmd.id, command: cmd.type, success: true });
      if (cmd.type === 'prompt') {
        messages.push(cmd.message);
        send({ type: 'agent_settled' });
      }
    });
    const runner = createPiRunner({
      cwd: () => dir, candidates: () => ['a'], accountFor: (id) => ({ id, dir, provider: 'test' }),
      info: () => ({ rawPath: 'pi', cliJs: null, pkgRoot: null, installKind: 'custom' }),
      spawn: spawn as never,
    }, { backend: 'pi', group: 'pi', model: null, effort: null }, opts);
    try {
      await runner.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} });
      const args = spawn.mock.calls[0]![1];
      expect(args[args.indexOf('--system-prompt') + 1]).toBe(opts?.systemPrompt ?? translateSystemPromptHot());
      expect(args[args.indexOf('--thinking') + 1]).toBe(opts?.effort ?? 'off');
      expect(messages).toEqual([opts?.rawMessage ? 'hi' : translateUserMessage('zh', 'hi')]);
    } finally {
      runner.dispose();
    }
  });
});

// ---- ACP runner：把 onUsage 传给 pool.run ----
describe('Codex 翻译运行器用量', () => {
  it.each([true, false])('已发送的结果和历史用量保留，注入代次=%s', async guarded => {
    const dir = tmpDir();
    const onUsage = vi.fn();
    const forgetSession = vi.fn();
    const prewarm = vi.fn();
    let generation = 3;
    const runner = createCodexRunner({
      backend: () => ({
        prewarm, forgetSession,
        async run(o) {
          expect(o.routeAccountId).toBe('same');
          expect(o.accountGeneration).toBe(guarded ? 3 : undefined);
          o.onSession?.('original', 'same');
          generation++;
          o.onUsage?.(pt('original'), null);
          return { response: 'done', sessionId: 'original', stopReason: 'end_turn', toolCalls: 0 };
        },
      }),
      cwd: () => dir, candidates: () => ['same'],
      ...(guarded ? { executionGeneration: () => generation } : {}),
    }, { backend: 'codex', group: 'codex', model: null, effort: null });
    const input: TranslateRun = { text: 'hi', lang: 'zh', signal: new AbortController().signal, onDelta: vi.fn(), onUsage };
    try {
      const result = await runner.run(input);
      expect(result.text).toBe('done');
      expect(onUsage).toHaveBeenCalledWith(pt('original'), { backend: 'codex', account: 'same' });
      if (guarded) {
        expect(prewarm).toHaveBeenCalledWith(dir, 'same', 3);
        expect(forgetSession).not.toHaveBeenCalled();
        await expect(runner.run(input)).rejects.toThrow('账号已失效');
      } else {
        expect(prewarm).toHaveBeenCalledWith(dir, 'same');
        expect(forgetSession).toHaveBeenCalledWith('same', 'original');
      }
    } finally { runner.dispose(); }
  });
});

describe('ACP 翻译运行器用量', () => {
  it('未安装、账号不匹配不预热，Dsh 捕获失效不启动，也不回退其它账号', async () => {
    const dir = tmpDir();
    let installed = false;
    let matched = false;
    const spawn = vi.fn((): never => { throw new Error('unexpected spawn'); });
    const captureAccount = vi.fn(() => () => false);
    const pools = new AcpTranslatePools({
      bin: () => installed ? 'fake-dsh' : null, candidates: () => ['a', 'b'],
      accountFor: (_, id) => ({ id: matched ? id : 'b', dir }),
      cwd: () => dir, captureAccount, poolOptions: { spawn },
    });
    const route: SubagentRoute = { backend: 'dsh', group: 'dsh', model: null, effort: null };
    try {
      expect(() => pools.create(route)).toThrow('没有安装');
      installed = true;
      expect(() => pools.create(route)).toThrow('没有可用');
      expect(captureAccount).not.toHaveBeenCalled();
      matched = true;
      const runner = pools.create(route);
      try {
        await expect(runner.ready).rejects.toThrow('账号已失效');
        expect(captureAccount.mock.calls).toEqual([['dsh', 'a']]);
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        runner.dispose();
      }
    } finally {
      pools.dispose();
    }
  });

  it('pool.run 收到 onUsage，上报的点带 backend 与账号；没有 onUsage 时不传', async () => {
    const dir = tmpDir();
    const pools = new AcpTranslatePools({ bin: () => 'agy', candidates: () => ['a1'], accountFor: (_b, id) => ({ id, dir: null }), cwd: () => dir });
    let sawOnUsage = false;
    const fakePool = {
      hold: () => () => {},
      models: async () => [],
      prewarm: () => {},
      forgetSession: () => {},
      stopAccount: () => {},
      run: async (o: { onUsage?: (p: CachePoint, w: number | null) => void; onSession?: (s: string) => void }) => {
        expect(o).toMatchObject({
          prompt: translateUserMessage('zh', 'hi'), systemPrompt: translateSystemPromptHot(), defaults: { effort: 'low' },
        });
        sawOnUsage = typeof o.onUsage === 'function';
        o.onSession?.('sid');
        o.onUsage?.(pt('agy:sid:1'), null);
        return { response: '译文' };
      },
    };
    (pools as unknown as { pool: () => unknown }).pool = () => fakePool;
    const runner = pools.create({ backend: 'agy', group: 'agy', model: null, effort: null });
    const got: Array<[CachePoint, TranslateUsageMeta]> = [];
    await runner.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {}, onUsage: (p, m) => got.push([p, m]) });
    runner.dispose();
    expect(sawOnUsage).toBe(true);
    expect(got).toEqual([[pt('agy:sid:1'), { backend: 'agy', account: 'a1' }]]);

    let passed = true;
    fakePool.run = async (o: { onUsage?: unknown }) => {
      passed = 'onUsage' in o;
      expect(o).toMatchObject({ prompt: 'hi', systemPrompt: 'SYS', defaults: { effort: 'high' } });
      return { response: 'x' };
    };
    const r2 = pools.create({ backend: 'agy', group: 'agy', model: null, effort: null }, { systemPrompt: 'SYS', rawMessage: true, effort: 'high' });
    await r2.run({ lang: 'zh', text: 'hi', signal: new AbortController().signal, onDelta: () => {} });
    r2.dispose();
    expect(passed).toBe(false);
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
    let sessions: Sessions | undefined;
    try {
      const dir = path.join(tmp, 'projects', encodeCwd(CWD));
      fs.mkdirSync(dir, { recursive: true });
      for (const id of [SID, FORK]) fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
      await store.load();
      sessions = new Sessions(new DotState(store));
      const usages: Record<string, CachePoint[]> = {
        [SID]: [pt('t1', { input: 1000, read: 2000, output: 500 })],
        [FORK]: [pt('t2', { input: 10, read: 0, output: 5, model: 'some-unknown-model' })],
      };
      sessions.setFlags({
        translateUsageOf: (id: string) => usages[id] ?? [],
        forkSrcOf: (id: string) => (id === FORK ? SID : null),
      } as never);

      const costs = await sessions.subagentCosts(FORK, CWD, BUILTIN_PRICES);
      const t = costs.find((c) => c.source === 'translate')!;
      expect(t).toMatchObject({ agentId: 'translate', toolUseId: null, agentType: '翻译', requests: 2, unpriced: 1 });
      expect(t.points?.map((p) => p.id)).toEqual(['t2', 't1']);
      expect(t.cost).toEqual(requestCost(BUILTIN_PRICES, { model: 'claude-haiku-4-5', input: 1000, create: 0, create1h: 0, read: 2000, output: 500 })!);

      const u = await sessions.usage(FORK, CWD);
      expect(u.subs.total.input).toBe(1010);
      expect(u.subs.total.output).toBe(505);

      usages[SID] = [];
      usages[FORK] = [];
      expect((await sessions.subagentCosts(SID, CWD, BUILTIN_PRICES)).some((c) => c.source === 'translate')).toBe(false);
    } finally {
      sessions?.titles.close();
      try { await store.idle(); } finally { store.closeAccounts(); }
    }
  });
});
