import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REQUIRED_CAPS,
  type EngineContextUsage,
  type EngineModel,
} from '@cosyee/shared';
import type {
  DriverContext,
  DriverEvent,
  DriverSession,
  DriverStart,
  EngineAdapter,
} from '../contract.js';
import { ClaudeSession } from '../adapters/claude/session.js';
import { CodexSession } from '../adapters/codex/driver.js';
import { AgySession } from '../adapters/agy/driver.js';
import { PiSession } from '../adapters/pi/driver.js';
import { AcpSession } from '../adapters/acp/driver.js';
import { createHostTestRegistry } from './testing.js';
import { readRecord } from './store.js';
import type { Session } from './session.js';
import { fixture } from './fake-adapter.js';

function fakeDriverCtx(workDir: string): DriverContext {
  return {
    machine: 'local',
    workDir,
    platform: process.platform,
    log: () => {},
    host: { call: async () => undefined },
  } as unknown as DriverContext;
}

/** 构造挂接真实 DriverSession（假 CLI/RPC）与真实 RuntimeRegistry/Session 的测试环境 */
function createAdapterHarness(opts: {
  type: 'claude' | 'codex' | 'agy' | 'pi' | 'dsh';
  models: EngineModel[];
  database: string;
  makeSession: (spec: DriverStart, emit: (e: DriverEvent) => void) => DriverSession;
}) {
  const ref = { type: opts.type, machine: 'local', accountId: 'acc-1' };
  const adapter: EngineAdapter = {
    type: opts.type,
    label: opts.type,
    icon: 'test',
    history: 'runtime',
    capabilities: [...REQUIRED_CAPS, 'effort'].map((id) => ({ id, version: 1 })),
    accounts: async () => [{ ref, label: 'acc-1', state: 'ready', isDefault: true }],
    defaultAccount: async () => 'acc-1',
    site: async () => ({ home: tmpdir(), env: {}, mounts: [] }),
    guestInstall: async () => { throw new Error('unused'); },
    migrate: async ({ native }) => native,
    createDriver: async () => ({
      probe: async () => ({ available: true }),
      models: async () => opts.models,
      quota: async () => [],
      inventory: async () => ({ tools: [], mcp: [] }),
      start: async (spec, emit) => opts.makeSession(spec, emit),
      release: async () => {},
      dispose: async () => {},
    }),
  };
  return createHostTestRegistry([adapter], { database: opts.database });
}

describe('真实 Session + configure 链路：驱动负责切模型发 context，运行层不按字符串猜', () => {
  it('Claude：别名换同模型全名（及 configure 返回 actual 为全名）不清实测窗口，重启仍保留 200k', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const models: EngineModel[] = [
      { id: 'sonnet', label: 'Sonnet', efforts: [], contextWindow: 400_000 },
      { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', efforts: [], contextWindow: 400_000 },
    ];
    let claudeLive!: ClaudeSession;
    const h1 = createAdapterHarness({
      type: 'claude',
      models,
      database,
      makeSession(spec, emit) {
        const s = new ClaudeSession(fakeDriverCtx(tmpdir()), { ...spec, model: spec.model ?? 'sonnet' }, emit);
        const priv = s as unknown as {
          cli: { request: (op: string, params?: unknown) => Promise<unknown>; stop: () => Promise<void>; closed: boolean; report: () => void };
          models: EngineModel[];
          lastReportedModel?: string;
        };
        priv.models = models;
        priv.lastReportedModel = 'claude-sonnet-4-6';
        priv.cli = {
          closed: false,
          report: () => {},
          stop: async () => { priv.cli.closed = true; },
          request: async (op) => {
            if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 200_000 };
            if (op === 'set_model') return {};
            if (op === 'get_settings') return { applied: { model: 'claude-sonnet-4-6' } };
            return {};
          },
        };
        claudeLive = s;
        return s;
      },
    });
    try {
      const engine = await h1.get('claude');
      const session = await engine.open({ sessionId: 'claude-alias', cwd: tmpdir(), model: 'sonnet' }) as Session;
      await session.start();
      // 先在回合内拿到实测 200k 并落盘
      await claudeLive.context();
      (claudeLive as unknown as { emit: (e: DriverEvent) => void }).emit({
        kind: 'context',
        data: (claudeLive as unknown as { lastContext: EngineContextUsage }).lastContext,
      });
      expect(session.state().context?.windowTokens).toBe(200_000);
      expect(readRecord(database, 'claude-alias')?.lastContext?.windowTokens).toBe(200_000);

      // 别名 sonnet -> 同模型全名 claude-sonnet-4-6：驱动判断未换模型，运行层不得按字符串猜清
      const res = await session.configure({ model: 'claude-sonnet-4-6' });
      expect(res.fields.model?.actual).toBe('claude-sonnet-4-6');
      expect(session.state().context?.windowTokens).toBe(200_000);
      expect(session.state().context?.windowSource).toBe('measured');
      expect(readRecord(database, 'claude-alias')?.lastContext?.windowTokens).toBe(200_000);
    } finally {
      await h1.dispose();
    }

    // 重启后从库里恢复，窗口仍为 200k
    const h2 = createAdapterHarness({
      type: 'claude',
      models,
      database,
      makeSession() { throw new Error('重启读库不应启动引擎'); },
    });
    try {
      const s2 = (await h2.session('claude-alias'))!;
      expect((await s2.context())?.windowTokens).toBe(200_000);
    } finally {
      await h2.dispose();
    }
  });

  it('Claude：真换模型与 refreshSettings 实际模型变化由驱动发 context 并落盘；换到更小窗口按现有公式计算', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const models: EngineModel[] = [
      { id: 'claude-opus-4-6[1m]', label: 'Opus 1M', efforts: [], contextWindow: 1_000_000 },
      { id: 'claude-haiku-4-5', label: 'Haiku 200k', efforts: [], contextWindow: 200_000 },
      { id: 'claude-sonnet-4-6', label: 'Sonnet 400k', efforts: [], contextWindow: 400_000 },
    ];
    let reported = 'claude-opus-4-6[1m]';
    let claudeLive!: ClaudeSession;
    const h1 = createAdapterHarness({
      type: 'claude',
      models,
      database,
      makeSession(spec, emit) {
        const s = new ClaudeSession(fakeDriverCtx(tmpdir()), { ...spec, model: spec.model ?? 'claude-opus-4-6[1m]' }, emit);
        const priv = s as unknown as {
          cli: { request: (op: string, params?: unknown) => Promise<unknown>; stop: () => Promise<void>; closed: boolean; report: () => void };
          models: EngineModel[];
          lastReportedModel?: string;
        };
        priv.models = models;
        priv.lastReportedModel = reported;
        priv.cli = {
          closed: false,
          report: () => {},
          stop: async () => { priv.cli.closed = true; },
          request: async (op, params) => {
            if (op === 'get_context_usage') return { totalTokens: 180_000, maxTokens: 1_000_000, autoCompactThreshold: 800_000 };
            if (op === 'set_model') {
              reported = String((params as { model?: string })?.model ?? reported);
              return {};
            }
            if (op === 'get_settings') return { applied: { model: reported } };
            return {};
          },
        };
        claudeLive = s;
        return s;
      },
    });
    try {
      const engine = await h1.get('claude');
      const session = await engine.open({ sessionId: 'claude-real-switch', cwd: tmpdir(), model: 'claude-opus-4-6[1m]' }) as Session;
      await session.start();
      await claudeLive.context();
      (claudeLive as unknown as { emit: (e: DriverEvent) => void }).emit({
        kind: 'context',
        data: (claudeLive as unknown as { lastContext: EngineContextUsage }).lastContext,
      });
      expect(session.state().context?.windowTokens).toBe(1_000_000);
      expect(session.state().context?.compactAt).toBe(800_000);

      // 换到更小窗口模型（1M -> 200k catalog）：保留已知用量 180k，percent 按现有公式变为 90%，不带旧 compactAt；
      // 注：与基线 12f2d5aa6 一致，claude 的 catalog 来源允许参与宿主 80% 提醒/压缩判断，因此 90% >= 80% 会按现有公式触发。
      await session.configure({ model: 'claude-haiku-4-5' });
      const afterSwitch = session.state().context;
      expect(afterSwitch?.usedTokens).toBe(180_000);
      expect(afterSwitch?.windowTokens).toBe(200_000);
      expect(afterSwitch?.percent).toBe(90);
      expect(afterSwitch?.windowSource).toBe('catalog');
      expect(afterSwitch?.compactAt).toBeUndefined();
      // 回合外已落盘
      expect(readRecord(database, 'claude-real-switch')?.lastContext?.windowTokens).toBe(200_000);
      expect(readRecord(database, 'claude-real-switch')?.lastContext?.compactAt).toBeUndefined();

      // refreshSettings 发现 CLI 侧实际模型变化时同样发 context 并落盘
      reported = 'claude-sonnet-4-6';
      await (claudeLive as unknown as { refreshSettings: () => Promise<unknown> }).refreshSettings();
      expect(session.state().context?.usedTokens).toBe(180_000);
      expect(session.state().context?.windowTokens).toBe(400_000);
      expect(session.state().context?.percent).toBe(45);
      expect(readRecord(database, 'claude-real-switch')?.lastContext?.windowTokens).toBe(400_000);
    } finally {
      await h1.dispose();
    }

    // 重启后从库恢复，不复活旧 1M 窗口与旧 compactAt
    const h2 = createAdapterHarness({
      type: 'claude',
      models,
      database,
      makeSession() { throw new Error('重启读库不应启动引擎'); },
    });
    try {
      const s2 = (await h2.session('claude-real-switch'))!;
      const ctx = await s2.context();
      expect(ctx?.windowTokens).toBe(400_000);
      expect(ctx?.compactAt).toBeUndefined();
    } finally {
      await h2.dispose();
    }
  });

  it('Claude：configure 等待期间插入旧模型用量事件时，驱动确认换模型后仍发出新窗口，不留旧窗口', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const models: EngineModel[] = [
      { id: 'claude-sonnet-4-6', label: 'Sonnet', efforts: [], contextWindow: 400_000 },
      { id: 'claude-haiku-4-5', label: 'Haiku', efforts: [], contextWindow: 200_000 },
    ];
    let releaseSetModel!: () => void;
    let enteredSetModel!: () => void;
    const setModelEntered = new Promise<void>(r => { enteredSetModel = r; });
    const setModelGate = new Promise<void>(r => { releaseSetModel = r; });
    let reported = 'claude-sonnet-4-6';
    let claudeLive!: ClaudeSession;
    const h1 = createAdapterHarness({
      type: 'claude',
      models,
      database,
      makeSession(spec, emit) {
        const s = new ClaudeSession(fakeDriverCtx(tmpdir()), { ...spec, model: spec.model ?? 'claude-sonnet-4-6' }, emit);
        const priv = s as unknown as {
          cli: { request: (op: string, params?: unknown) => Promise<unknown>; stop: () => Promise<void>; closed: boolean; report: () => void };
          models: EngineModel[];
          lastReportedModel?: string;
        };
        priv.models = models;
        priv.lastReportedModel = reported;
        priv.cli = {
          closed: false,
          report: () => {},
          stop: async () => { priv.cli.closed = true; },
          request: async (op, params) => {
            if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 300_000 };
            if (op === 'set_model') {
              enteredSetModel();
              await setModelGate;
              reported = String((params as { model?: string })?.model ?? reported);
              return {};
            }
            if (op === 'get_settings') return { applied: { model: reported } };
            return {};
          },
        };
        claudeLive = s;
        return s;
      },
    });
    try {
      const engine = await h1.get('claude');
      const session = await engine.open({ sessionId: 'claude-race', cwd: tmpdir(), model: 'claude-sonnet-4-6' }) as Session;
      await session.start();
      await claudeLive.context();
      (claudeLive as unknown as { emit: (e: DriverEvent) => void }).emit({
        kind: 'context',
        data: (claudeLive as unknown as { lastContext: EngineContextUsage }).lastContext,
      });

      const pendingConfigure = session.configure({ model: 'claude-haiku-4-5' });
      await setModelEntered;
      // configure 等待期间插入一条旧模型的用量事件（current.context !== prevContext）
      (claudeLive as unknown as { emit: (e: DriverEvent) => void }).emit({
        kind: 'context',
        data: { usedTokens: 60_000, windowTokens: 300_000, percent: 20, estimated: false, windowSource: 'measured', asOf: Date.now() },
      });
      (claudeLive as unknown as { lastContext: EngineContextUsage }).lastContext = {
        usedTokens: 60_000, windowTokens: 300_000, percent: 20, estimated: false, windowSource: 'measured', asOf: Date.now(),
      };
      releaseSetModel();
      await pendingConfigure;

      // 切换完成后必须为新模型窗口 200k，不能残留旧模型 300k
      expect(session.state().context?.windowTokens).toBe(200_000);
      expect(session.state().context?.usedTokens).toBe(60_000);
      expect(readRecord(database, 'claude-race')?.lastContext?.windowTokens).toBe(200_000);
    } finally {
      await h1.dispose();
    }
  });

  it('Claude：set_model 失败时不清空也不发 context，窗口保持原样', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const models: EngineModel[] = [
      { id: 'claude-sonnet-4-6', label: 'Sonnet', efforts: [], contextWindow: 400_000 },
      { id: 'claude-haiku-4-5', label: 'Haiku', efforts: [], contextWindow: 200_000 },
    ];
    let claudeLive!: ClaudeSession;
    const h1 = createAdapterHarness({
      type: 'claude',
      models,
      database,
      makeSession(spec, emit) {
        const s = new ClaudeSession(fakeDriverCtx(tmpdir()), { ...spec, model: spec.model ?? 'claude-sonnet-4-6' }, emit);
        const priv = s as unknown as {
          cli: { request: (op: string) => Promise<unknown>; stop: () => Promise<void>; closed: boolean; report: () => void };
          models: EngineModel[];
          lastReportedModel?: string;
        };
        priv.models = models;
        priv.lastReportedModel = 'claude-sonnet-4-6';
        priv.cli = {
          closed: false,
          report: () => {},
          stop: async () => { priv.cli.closed = true; },
          request: async (op) => {
            if (op === 'get_context_usage') return { totalTokens: 50_000, maxTokens: 200_000 };
            if (op === 'set_model') throw new Error('model rejected');
            if (op === 'get_settings') return { applied: { model: 'claude-sonnet-4-6' } };
            return {};
          },
        };
        claudeLive = s;
        return s;
      },
    });
    try {
      const engine = await h1.get('claude');
      const session = await engine.open({ sessionId: 'claude-fail', cwd: tmpdir(), model: 'claude-sonnet-4-6' }) as Session;
      await session.start();
      await claudeLive.context();
      (claudeLive as unknown as { emit: (e: DriverEvent) => void }).emit({
        kind: 'context',
        data: (claudeLive as unknown as { lastContext: EngineContextUsage }).lastContext,
      });

      const res = await session.configure({ model: 'claude-haiku-4-5' });
      expect(res.fields.model?.error).toBeDefined();
      expect(session.state().context?.windowTokens).toBe(200_000);
      expect(session.state().context?.windowSource).toBe('measured');
      expect(readRecord(database, 'claude-fail')?.lastContext?.windowTokens).toBe(200_000);
    } finally {
      await h1.dispose();
    }
  });

  it('冷会话（无运行中驱动）改模型：运行层清掉已存窗口、百分比与压缩线并落盘，重启不复活旧值', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const first = fixture(true, { database });
    try {
      const s = await (await first.registry.get(first.type)).open({ sessionId: 'cold-s', cwd: first.cwd, model: 'one' }) as Session;
      let push!: (e: DriverEvent) => void;
      const { driver } = await first.registry.placement.driver(s.record.account);
      const start = driver.start;
      driver.start = async (spec, cb) => { push = cb; return { ...await start(spec, cb), async prompt() {} }; };
      await s.start();
      push({
        kind: 'context',
        data: { usedTokens: 50_000, windowTokens: 200_000, percent: 25, estimated: false, compactAt: 150_000, asOf: Date.now() },
      });
      expect(readRecord(database, 'cold-s')?.lastContext?.windowTokens).toBe(200_000);
      expect(readRecord(database, 'cold-s')?.lastContext?.compactAt).toBe(150_000);
    } finally {
      await first.dispose();
    }

    // 重启后不 start()，直接冷会话改模型
    const second = fixture(true, { database });
    try {
      const s2 = (await second.registry.session('cold-s'))! as Session;
      const { driver } = await second.registry.placement.driver(s2.record.account);
      let starts = 0;
      const origStart = driver.start;
      driver.start = async (...a) => { starts++; return origStart(...a); };
      await s2.configure({ model: 'two' });
      expect(starts).toBe(0);
      expect(s2.state().context?.usedTokens).toBe(50_000);
      expect(s2.state().context?.windowTokens).toBeNull();
      expect(s2.state().context?.percent).toBeNull();
      expect(s2.state().context?.compactAt).toBeUndefined();
      expect(readRecord(database, 'cold-s')?.lastContext?.windowTokens).toBeNull();
      expect(readRecord(database, 'cold-s')?.lastContext?.compactAt).toBeUndefined();
    } finally {
      await second.dispose();
    }

    // 再次重启不复活旧窗口与旧压缩线
    const third = fixture(true, { database });
    try {
      const s3 = (await third.registry.session('cold-s'))!;
      const ctx = await s3.context();
      expect(ctx?.usedTokens).toBe(50_000);
      expect(ctx?.windowTokens).toBeNull();
      expect(ctx?.compactAt).toBeUndefined();
    } finally {
      await third.dispose();
    }
  });

  it('Codex：真换模型在下一回合切换那一刻发 context（保留用量、用新模型窗口、清旧 compactAt）', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const models: EngineModel[] = [
      { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium'], contextWindow: 400_000 },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', efforts: ['medium'], contextWindow: 256_000 },
    ];
    let codexLive!: CodexSession;
    const h = createAdapterHarness({
      type: 'codex',
      models,
      database,
      makeSession(spec, emit) {
        const fakeRpc = {
          closed: false,
          listeners: new Map(),
          call: async (method: string) => {
            if (method === 'turn/start') return { turn: { id: 'codex-t-1' } };
            return {};
          },
          close: async () => {},
        };
        const s = new CodexSession(fakeDriverCtx(tmpdir()), { ...spec, model: spec.model ?? 'gpt-5.4' }, emit, {} as never, models, undefined, () => {});
        s.native = { kind: 'thread', id: 'thread-1' };
        (s as unknown as { lease: unknown; history: unknown }).lease = { rpc: fakeRpc, release: async () => {}, processInfo: () => null };
        (s as unknown as { history: unknown }).history = { turn: () => {} };
        codexLive = s;
        return s;
      },
    });
    try {
      const engine = await h.get('codex');
      const session = await engine.open({ sessionId: 'codex-switch', cwd: tmpdir(), model: 'gpt-5.4' }) as Session;
      await session.start();
      // 先收到旧模型实测 200k（带旧 compactAt）
      (codexLive as unknown as { tokens: (u: unknown) => void }).tokens({
        last: { totalTokens: 50_000, inputTokens: 40_000, outputTokens: 10_000 },
        total: { totalTokens: 50_000, inputTokens: 40_000, outputTokens: 10_000 },
        modelContextWindow: 200_000,
      });
      expect(session.state().context?.windowTokens).toBe(200_000);
      expect(session.state().context?.compactAt).toBeDefined();

      // configure 切模型（effective: 'next-turn'），下一回合 prompt 时真正切换模型并发 context
      await session.configure({ model: 'gpt-5.4-mini' });
      const { turnId } = await session.send({ messageId: 'm1', content: [{ type: 'text', text: 'hi' }] });
      expect(turnId).toBeTruthy();
      expect(session.state().context?.usedTokens).toBe(50_000);
      expect(session.state().context?.windowTokens).toBe(256_000);
      expect(session.state().context?.windowSource).toBe('catalog');
      expect(session.state().context?.compactAt).toBeUndefined();
    } finally {
      await h.dispose();
    }
  });

  it('Agy：真换模型在 sync 切换那一刻发 context（保留用量、按新模型推断窗口）', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const models: EngineModel[] = [
      { id: 'claude-opus-4-6', label: 'Opus', efforts: [] },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4', efforts: [] },
    ];
    let agyLive!: AgySession;
    const h = createAdapterHarness({
      type: 'agy',
      models,
      database,
      makeSession(spec, emit) {
        const s = new AgySession(fakeDriverCtx(tmpdir()), { ...spec, model: spec.model ?? 'claude-opus-4-6' }, emit, {}, () => {});
        s.native = { kind: 'session', id: 'agy-s-1' };
        const priv = s as unknown as {
          current: string;
          raw: string[];
          rpc: {
            call: (m: string, p?: unknown, timeout?: number, onSettle?: (msg: unknown) => void) => Promise<unknown>;
            notify: (m: string, p?: unknown) => void;
            stop: () => Promise<void>;
            closed: boolean;
            listeners: Map<string, unknown>;
            proc: { pid?: number };
          };
          contextUpdate: (used: number | null, size: number | null, source?: string) => void;
          resolveWindow: (m?: number | null) => { tokens: number | null; source: string };
        };
        priv.current = 'claude-opus-4-6';
        priv.raw = ['claude-opus-4-6', 'gemini-4-hydrogen'];
        priv.rpc = {
          closed: false,
          listeners: new Map(),
          proc: {},
          notify: () => {},
          stop: async () => { priv.rpc.closed = true; },
          call: async (m, _p, _t, onSettle) => {
            if (m === 'session/set_model') return {};
            if (m === 'session/prompt') {
              queueMicrotask(() => onSettle?.({ result: { stopReason: 'end_turn' } }));
              return { stopReason: 'end_turn' };
            }
            return {};
          },
        };
        agyLive = s;
        return s;
      },
    });
    try {
      const engine = await h.get('agy');
      const session = await engine.open({ sessionId: 'agy-switch', cwd: tmpdir(), model: 'claude-opus-4-6' }) as Session;
      await session.start();
      // 先拿到旧模型实测 200k
      const priv = agyLive as unknown as {
        resolveWindow: (m?: number | null) => { tokens: number | null; source: 'measured' | 'catalog' | 'inferred' | 'unknown' };
        contextUpdate: (used: number | null, size: number | null, source?: 'measured' | 'catalog' | 'inferred' | 'unknown') => void;
      };
      const w0 = priv.resolveWindow(200_000);
      priv.contextUpdate(50_000, w0.tokens, w0.source);
      expect(session.state().context?.windowTokens).toBe(200_000);

      // configure + 下一回合 sync 真正切换模型
      await session.configure({ model: 'gemini-4-hydrogen' });
      await session.send({ messageId: 'm1', content: [{ type: 'text', text: 'hi' }] });
      expect(session.state().context?.usedTokens).toBe(50_000);
      expect(session.state().context?.windowTokens).toBe(1_000_000);
      expect(session.state().context?.windowSource).toBe('inferred');
    } finally {
      await h.dispose();
    }
  });

  it('Pi：真换模型在 apply 那一刻发 context 并落盘，重启不复活旧窗口', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const models: EngineModel[] = [
      { id: 'anthropic/claude-sonnet-4-6', label: 'Sonnet', efforts: [], contextWindow: 200_000 },
      { id: 'openai/gpt-5.4', label: 'GPT-5.4', efforts: [], contextWindow: 400_000 },
    ];
    let piLive!: PiSession;
    const h1 = createAdapterHarness({
      type: 'pi',
      models,
      database,
      makeSession(spec, emit) {
        const s = new PiSession(fakeDriverCtx(tmpdir()), { bin: 'pi', args: [], version: '1' } as never,
          { ...spec, model: spec.model ?? 'anthropic/claude-sonnet-4-6' }, emit, tmpdir());
        const priv = s as unknown as {
          started: boolean;
          models: EngineModel[];
          rpc: { request: (m: string, p?: unknown) => Promise<unknown>; check: () => void };
          close: () => Promise<void>;
        };
        priv.started = true;
        priv.models = models;
        let active = { provider: 'anthropic', id: 'claude-sonnet-4-6' };
        priv.rpc = {
          check: () => {},
          request: async (m, p) => {
            if (m === 'get_session_stats') return { contextUsage: { tokens: 50_000, contextWindow: 200_000 } };
            if (m === 'set_model') {
              const req = p as { provider: string; modelId: string };
              active = { provider: req.provider, id: req.modelId };
              return {};
            }
            if (m === 'get_available_thinking_levels') return [];
            if (m === 'set_thinking_level') return {};
            if (m === 'get_state') return { model: active, thinkingLevel: 'off' };
            return {};
          },
        };
        priv.close = async () => {};
        piLive = s;
        return s;
      },
    });
    try {
      const engine = await h1.get('pi');
      const session = await engine.open({ sessionId: 'pi-switch', cwd: tmpdir(), model: 'anthropic/claude-sonnet-4-6' }) as Session;
      await session.start();
      await piLive.context();
      expect(session.state().context?.windowTokens).toBe(200_000);

      await session.configure({ model: 'openai/gpt-5.4' });
      expect(session.state().context?.usedTokens).toBe(50_000);
      expect(session.state().context?.windowTokens).toBe(400_000);
      expect(session.state().context?.windowSource).toBe('catalog');
      expect(readRecord(database, 'pi-switch')?.lastContext?.windowTokens).toBe(400_000);
    } finally {
      await h1.dispose();
    }

    const h2 = createAdapterHarness({
      type: 'pi',
      models,
      database,
      makeSession() { throw new Error('重启读库不应启动引擎'); },
    });
    try {
      const s2 = (await h2.session('pi-switch'))!;
      expect((await s2.context())?.windowTokens).toBe(400_000);
    } finally {
      await h2.dispose();
    }
  });

  it('ACP (DSH)：真换模型在 apply 那一刻发 context（清旧 compactAt、用新模型目录窗口）并落盘，重启不复活旧值', async () => {
    const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
    const m1 = '["deepseek-account","deepseek-chat"]';
    const m2 = '["deepseek-account","deepseek-reasoner"]';
    const models: EngineModel[] = [
      { id: m1, label: 'Chat', efforts: [], contextWindow: 128_000 },
      { id: m2, label: 'Reasoner', efforts: [], contextWindow: 256_000 },
    ];
    let acpLive!: AcpSession;
    const h1 = createAdapterHarness({
      type: 'dsh',
      models,
      database,
      makeSession(spec, emit) {
        const s = new AcpSession('dsh', fakeDriverCtx(tmpdir()), { bin: 'dsh', args: [], version: '1' } as never,
          { ...spec, model: spec.model ?? m1 }, emit, tmpdir());
        const priv = s as unknown as {
          started: boolean;
          sid: string;
          models: EngineModel[];
          compactAt?: number;
          rpc: { request: (m: string, p?: unknown) => Promise<unknown>; check: () => void };
          close: () => Promise<void>;
        };
        priv.started = true;
        priv.sid = 'dsh-s-1';
        priv.models = models;
        priv.compactAt = 150_000;
        priv.rpc = {
          check: () => {},
          request: async (m, p) => {
            if (m === 'session/set_config_option') {
              const req = p as { configId: string; value: string };
              return { configOptions: [{ id: req.configId, currentValue: req.value }] };
            }
            return {};
          },
        };
        priv.close = async () => {};
        acpLive = s;
        return s;
      },
    });
    try {
      const engine = await h1.get('dsh');
      const session = await engine.open({ sessionId: 'dsh-switch', cwd: tmpdir(), model: m1 }) as Session;
      await session.start();
      (acpLive as unknown as { turn: unknown }).turn = { turnId: 't1', messages: [] };
      (acpLive as unknown as { update: (u: unknown) => void }).update({
        sessionUpdate: 'usage_update', used: 50_000, size: 200_000,
      });
      (acpLive as unknown as { turn: unknown }).turn = undefined;
      expect(session.state().context?.windowTokens).toBe(200_000);
      expect(session.state().context?.compactAt).toBe(150_000);

      await session.configure({ model: m2 });
      expect(session.state().context?.usedTokens).toBe(50_000);
      expect(session.state().context?.windowTokens).toBe(256_000);
      expect(session.state().context?.windowSource).toBe('catalog');
      expect(session.state().context?.compactAt).toBeUndefined();
      expect(readRecord(database, 'dsh-switch')?.lastContext?.windowTokens).toBe(256_000);
      expect(readRecord(database, 'dsh-switch')?.lastContext?.compactAt).toBeUndefined();
    } finally {
      await h1.dispose();
    }

    const h2 = createAdapterHarness({
      type: 'dsh',
      models,
      database,
      makeSession() { throw new Error('重启读库不应启动引擎'); },
    });
    try {
      const s2 = (await h2.session('dsh-switch'))!;
      const ctx = await s2.context();
      expect(ctx?.windowTokens).toBe(256_000);
      expect(ctx?.compactAt).toBeUndefined();
    } finally {
      await h2.dispose();
    }
  });
});
