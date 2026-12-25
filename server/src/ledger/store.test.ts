import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LedgerRequest, LedgerSnapshot } from './sink.js';
import { LedgerStore } from './store.js';
import { RETENTION_MS } from './rows.js';

const span = vi.hoisted(() => ({ end: undefined as ((status?: string) => void) | undefined }));
vi.mock('../observability/host.js', async importOriginal => ({
  ...await importOriginal<typeof import('../observability/host.js')>(),
  beginSpan: () => span.end,
}));

function makeReq(overrides: Partial<LedgerRequest> = {}): LedgerRequest {
  return {
    backend: 'claude',
    id: 'msg_1',
    at: 1_700_000_000_000,
    account: 'default',
    accountKind: 'subscription',
    session: 'sess_1',
    layer: 'main',
    agent: null,
    toolUseId: null,
    model: 'claude-opus-5-5',
    effort: 'medium',
    input: 1000,
    create5m: 200,
    create1h: 0,
    read: 500,
    output: 300,
    reasoning: 0,
    fast: false,
    usGeo: false,
    estimated: false,
    ...overrides,
  };
}

function makeSnap(overrides: Partial<LedgerSnapshot> = {}): LedgerSnapshot {
  return {
    backend: 'claude',
    account: 'default',
    accountKind: 'subscription',
    kind: 'session',
    group: null,
    at: 1_700_000_000_000,
    percent: 10,
    resetsAt: 1_700_018_000_000,
    windowMs: 18_000_000,
    source: 'event',
    ...overrides,
  };
}

describe('LedgerStore', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('credits：取较大值；旧库（没有 credits 列）打开时自动补列', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-credits-'));
    dirs.push(dir);
    const file = path.join(dir, 'old.sqlite');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE requests (backend TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, account TEXT NOT NULL, account_kind TEXT NOT NULL,
      session TEXT, layer TEXT NOT NULL, agent TEXT, tool_use_id TEXT, model TEXT, effort TEXT, input INTEGER NOT NULL DEFAULT 0,
      create5m INTEGER NOT NULL DEFAULT 0, create1h INTEGER NOT NULL DEFAULT 0, read INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
      reasoning INTEGER NOT NULL DEFAULT 0, fast INTEGER NOT NULL DEFAULT 0, us_geo INTEGER NOT NULL DEFAULT 0, estimated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (backend, id))`);
    old.close();
    const store = new LedgerStore({ path: file, now: () => 1_700_000_100_000 });
    try {
      store.record(makeReq({ backend: 'kirocli', id: 'kirocli:s:t', input: 0, output: 0, credits: 0.05 }));
      store.record(makeReq({ backend: 'kirocli', id: 'kirocli:s:t', input: 0, output: 0, credits: 0.02 }));
      store.record(makeReq({ id: 'plain' }));
      const all = store.queryRequests();
      expect(all.find((r) => r.id === 'kirocli:s:t')!.credits).toBe(0.05);
      expect(all.find((r) => r.id === 'plain')!.credits).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('allocated：查询带回标记；旧库里已拆分的估算行只回填一次', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-allocated-'));
    dirs.push(dir);
    const file = path.join(dir, 'old.sqlite');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const open = () => new LedgerStore({ path: file, now: () => 1_700_000_100_000 });
    const est = { backend: 'agy' as const, create5m: 0, create1h: 0, read: 0, output: 0, estimated: true };
    const flags = (s: LedgerStore) => Object.fromEntries(s.queryRequests().map((r) => [r.id, r.allocated]));

    const first = open();
    first.record(makeReq({ ...est, id: 'legacy_split', read: 100 }));
    first.record(makeReq({ ...est, id: 'temp' }));
    first.record(makeReq({ ...est, id: 'final', allocated: true }));
    expect(flags(first)).toEqual({ legacy_split: false, temp: false, final: true });
    first.close();

    // 模拟回填前的旧库
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 0');
    raw.close();

    const second = open();
    expect(flags(second)).toEqual({ legacy_split: true, temp: false, final: true });
    second.record(makeReq({ ...est, id: 'later', output: 5 }));
    second.close();

    const third = open();
    try {
      expect(flags(third).later).toBe(false);
    } finally {
      third.close();
    }
  });

  it('upsert：token 取 max，at 保留首次，非空字段覆盖，null 字段保留旧值', () => {
    const store = new LedgerStore({ path: ':memory:', now: () => 1_700_000_100_000 });
    try {
      store.record(
        makeReq({
          id: 'msg_1',
          at: 1_700_000_000_000,
          session: 'sess_1',
          model: 'claude-opus-5-5',
          effort: 'high',
          input: 1000,
          create5m: 500,
          create1h: 100,
          read: 200,
          output: 50,
          reasoning: 10,
          fast: false,
        }),
      );
      // 第二次写入同主键：at 更晚、部分 token 更大、部分更小、effort 为 null、agent 有新值
      store.record(
        makeReq({
          id: 'msg_1',
          at: 1_700_000_005_000,
          session: null,
          agent: 'Explore',
          model: 'claude-opus-5-5',
          effort: null,
          input: 800,
          create5m: 600,
          create1h: 50,
          read: 400,
          output: 250,
          reasoning: 5,
          fast: true,
        }),
      );
      // 不同 backend 同 id 不冲突
      store.record(makeReq({ backend: 'codex', id: 'msg_1', at: 1_700_000_001_000, model: 'gpt-5.4' }));

      const all = store.queryRequests();
      expect(all).toHaveLength(2);
      const claude = all.find((r) => r.backend === 'claude')!;
      expect(claude.at).toBe(1_700_000_000_000);
      expect(claude.session).toBe('sess_1');
      expect(claude.agent).toBe('Explore');
      expect(claude.effort).toBe('high');
      expect(claude.input).toBe(1000);
      expect(claude.create5m).toBe(600);
      expect(claude.create1h).toBe(100);
      expect(claude.read).toBe(400);
      expect(claude.output).toBe(250);
      expect(claude.reasoning).toBe(10);
      expect(claude.fast).toBe(true);
    } finally {
      store.close();
    }
  });

  it('upsert：估算 → 精确以精确值为准；精确之后迟到的估算不覆盖', () => {
    const store = new LedgerStore({ path: ':memory:', now: () => 1_700_000_100_000 });
    try {
      const est = { backend: 'dsh' as const, id: 'dsh:m1', input: 4505, create5m: 0, read: 0, output: 0, estimated: true };
      store.record(makeReq(est));
      store.record(makeReq({ backend: 'dsh', id: 'dsh:m1', input: 1009, create5m: 0, read: 500, output: 17, estimated: false }));
      store.record(makeReq(est));
      const [r] = store.queryRequests();
      expect(r).toMatchObject({ input: 1009, read: 500, output: 17, estimated: false });

      // 同为估算仍取较大值
      store.record(makeReq({ backend: 'agy', id: 'agy:x', input: 100, read: 0, output: 0, estimated: true }));
      store.record(makeReq({ backend: 'agy', id: 'agy:x', input: 300, read: 0, output: 0, estimated: true }));
      expect(store.queryRequests().find((x) => x.backend === 'agy')).toMatchObject({ input: 300, estimated: true });
    } finally {
      store.close();
    }
  });

  it('批量 flush 与队列上限丢弃最旧条目', async () => {
    const store = new LedgerStore({
      path: ':memory:',
      now: () => 1_700_000_100_000,
      batchSize: 5,
      maxQueue: 3,
      flushIntervalMs: 60_000,
    });
    try {
      // 同步连写 5 条，maxQueue=3 应只留最后 3 条（id_3, id_4, id_5）
      for (let i = 1; i <= 5; i++) {
        store.record(makeReq({ id: `id_${i}`, at: 1_700_000_000_000 + i * 1000 }));
      }
      const rows = store.queryRequests();
      expect(rows.map((r) => r.id)).toEqual(['id_3', 'id_4', 'id_5']);

      // 达到 batchSize 触发异步 flush
      const store2 = new LedgerStore({
        path: ':memory:',
        now: () => 1_700_000_100_000,
        batchSize: 3,
        maxQueue: 100,
        flushIntervalMs: 60_000,
      });
      try {
        store2.snapshot(makeSnap({ at: 1_700_000_001_000, percent: 1 }));
        store2.snapshot(makeSnap({ at: 1_700_000_002_000, percent: 2 }));
        store2.snapshot(makeSnap({ at: 1_700_000_003_000, percent: 3 }));
        await new Promise((r) => setImmediate(r));
        expect(store2.querySnapshots()).toHaveLength(3);
      } finally {
        store2.close();
      }
    } finally {
      store.close();
    }
  });

  it('180 天保留策略：启动时自动清理过期数据', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ledger-store-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'ledger.sqlite');
    const t0 = 1_700_000_000_000;

    // 先写入一条旧数据和一条新数据
    const s1 = new LedgerStore({ path: dbPath, now: () => t0 });
    s1.record(makeReq({ id: 'old', at: t0 - RETENTION_MS - 10_000 }));
    s1.record(makeReq({ id: 'fresh', at: t0 - 10_000 }));
    s1.snapshot(makeSnap({ at: t0 - RETENTION_MS - 10_000, percent: 5 }));
    s1.snapshot(makeSnap({ at: t0 - 10_000, percent: 20 }));
    s1.close();

    // 重新打开：启动时 prune 清掉过期记录
    const s2 = new LedgerStore({ path: dbPath, now: () => t0 });
    try {
      expect(s2.queryRequests().map((r) => r.id)).toEqual(['fresh']);
      expect(s2.querySnapshots().map((s) => s.percent)).toEqual([20]);
    } finally {
      s2.close();
    }
  });

  it('观测回调抛错只告警：已提交的账目保留，账本继续可用', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = new LedgerStore({ path: ':memory:', now: () => 1_700_000_000_000 });
    span.end = () => { throw new Error('sink'); };
    try {
      for (const id of ['a', 'b']) {
        s.record(makeReq({ id }));
        s.flush();
      }
      expect(s.enabled()).toBe(true);
      expect(s.queryRequests().map((r) => r.id).sort()).toEqual(['a', 'b']);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      span.end = undefined;
      s.close();
    }
  });

  it('建库或写库失败时自动停用、只告警一次且绝不抛异常', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ledger-fail-'));
    dirs.push(dir);

    // 传入一个已存在的目录路径作为 sqlite 文件，必然打开失败
    const bad = new LedgerStore({ path: dir });
    expect(bad.enabled()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() => bad.record(makeReq())).not.toThrow();
    expect(() => bad.snapshot(makeSnap())).not.toThrow();
    expect(bad.queryRequests()).toEqual([]);
    expect(bad.querySnapshots()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    bad.close();

    // 模拟运行时写入失败：损坏数据库底层表后 flush
    warn.mockClear();
    const s = new LedgerStore({ path: ':memory:', now: () => 1_700_000_000_000 });
    // 通过内部 db 删表触发写入异常
    (s as unknown as { db: { exec(sql: string): void } }).db.exec('DROP TABLE requests');
    s.record(makeReq({ id: 'boom' }));
    expect(() => s.flush()).not.toThrow();
    expect(s.enabled()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    // 后续写入静默忽略，不再告警
    expect(() => s.record(makeReq({ id: 'after' }))).not.toThrow();
    expect(() => s.flush()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    s.close();
  });
});
