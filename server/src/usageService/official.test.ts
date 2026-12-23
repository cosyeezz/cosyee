import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { BUILTIN_PRICES, type LedgerBackend } from '@cosyee/shared';
import { FIVE_HOURS_MS, WEEK_MS, type LedgerRequest, type LedgerSink } from '../ledger/sink.js';
import { usageDirectory } from './directory.fixture.ts';
import { openOfficialUsageHost } from './host.ts';
import { row, until } from './official.fixture.ts';
import { createReferenceLedger } from './reference.fixture.ts';

const now = new Date(2026, 11, 20, 15, 30).getTime();
const HOUR = 3600_000, DAY = 24 * HOUR;
const accountInfo = (backend: LedgerBackend, account: string) => account === 'a1' ? { name: `${backend} 主号` } : null;
const options = { price: () => BUILTIN_PRICES, accountInfo, now: () => now };

/** 七个引擎各自的上报方式：流式中间值、逐请求精确值、先估后摊、只有积分等。 */
const flows: Record<LedgerBackend, (id: string) => Partial<LedgerRequest>[]> = {
  claude: id => [{ id, output: 1, final: false }, { id, output: 33, final: false }, { id, output: 80, final: true }],
  codex: id => [{ id: `t:${id}:1`, model: 'gpt-5.4', create5m: 0, create1h: 0, final: true }, { id: `t:${id}:1`, model: 'gpt-5.4', create5m: 0, create1h: 0, final: true }],
  agy: id => [{ id: `s:${id}`, model: 'gpt-5.4', estimated: true, input: 900, read: 0, output: 0, create5m: 0, create1h: 0 },
    { id: `s:${id}`, model: 'gpt-5.4', estimated: true, allocated: true, input: 300, read: 500 },
    { id: `s:${id}`, model: 'gpt-5.4', estimated: true, input: 2000 }],
  codebuddy: id => [{ id: `codebuddy:s:${id}`, model: 'deepseek-v4.1-flash', credits: 0.5 }, { id: `codebuddy:s:${id}`, model: 'deepseek-v4.1-flash', credits: 0.75 }],
  pi: id => [{ id: `pi:s:${id}`, accountKind: 'api', reasoning: 0, usd: 0.25, final: true }],
  dsh: id => [{ id: `dsh:${id}`, accountKind: 'api', model: 'unknown-model-xyz' }],
  kirocli: id => [{ id: `kirocli:s:${id}`, accountKind: 'kiro', model: 'claude-sonnet-4-5', credits: 0.125,
    input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 }],
};
const backends = Object.keys(flows) as LedgerBackend[];

function feed(sink: LedgerSink, flush?: () => unknown) {
  let n = 0;
  for (const backend of backends) for (let i = 0; i < 40; i++) {
    const at = now - 1000 - i * 17 * HOUR - n++;
    for (const patch of flows[backend](`r${i}`)) {
      sink.record(row({ backend, at, account: i % 3 ? 'a1' : 'a2', session: `s${i % 2}`, layer: i % 5 ? 'main' : 'delegate',
        agent: i % 5 ? null : '代码 复核', ...patch }));
    }
  }
  // 旧账本的内存队列满了会丢最旧的，先落盘。
  flush?.();
  // 单个账号、单个窗口、单个会话都超过一页。
  for (let i = 0; i < 4500; i++) sink.record(row({ id: `bulk${i}`, at: now - 2 * HOUR + i, account: 'a1', session: 'bulk', output: i % 90 }));
  for (const [backend, kind, size] of [['claude', 'session', FIVE_HOURS_MS], ['claude', 'weekly', WEEK_MS], ['codex', 'session', FIVE_HOURS_MS],
    ['agy', 'weekly', WEEK_MS]] as const) {
    for (const account of ['a1', 'a2']) for (let i = 0; i < 6; i++) {
      sink.snapshot({ backend, account, accountKind: 'subscription', kind, group: backend === 'agy' ? 'Claude · GPT' : null,
        at: now - 3 * HOUR + i * 20 * 60_000, percent: 5 + i * 3, resetsAt: now + HOUR + 0.5, windowMs: size, source: i % 2 ? 'event' : 'probe' });
    }
  }
  sink.snapshot({ backend: 'kirocli', account: 'a1', accountKind: 'kiro', kind: 'monthly', group: null, at: now - DAY, percent: 4,
    resetsAt: now + 9 * DAY, windowMs: null, source: 'probe', used: 40.5, limit: 1000 });
}

it('同一批七引擎用量进新旧两本账，逐笔一致，四个读取接口输出相同', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished), file = join(dir, 'old.sqlite');
  const old = createReferenceLedger({ path: file, prices: options.price, accountInfo, now: options.now });
  const host = await openOfficialUsageHost({ dir: join(dir, 'usage-v2'), ...options });
  try {
    feed(old.sink, () => old.list());
    feed(host.sink);
    old.list();
    await until(() => host.status().intake.pending === 0, 40_000);
    await until(async () => (await host.reconcile(file)).equal === 7 * 40 + 4500, 40_000);
    const report = await host.reconcile(file);
    expect(report).toEqual({ total: 4780, equal: 4780, missing: 0, newOnly: 0, different: {}, samples: [],
      snapshots: { total: 49, missing: 0 }, names: { total: 0, missing: 0 } });
    expect(host.status()).toMatchObject({ failure: null, issues: {}, intake: { pending: 0, dead: {}, lost: 0 } });

    const list = old.list();
    expect(list.windows.length).toBeGreaterThanOrEqual(9);
    expect(Math.max(...list.windows.map(w => w.requests ?? 0))).toBeGreaterThan(4500);
    expect(await host.reader.list()).toEqual(list);
    expect(await host.reader.list({ backend: 'claude', account: 'a1', kind: 'session' })).toEqual(old.list({ backend: 'claude', account: 'a1', kind: 'session' }));
    for (const { id } of list.windows) expect(await host.reader.detail(id), id).toEqual(old.detail(id));
    expect(await host.reader.detail('claude|a1|session||1')).toBeNull();
    expect(await host.reader.detail('invalid')).toBeNull();
    for (const range of ['1d', '7d', '30d'] as const) expect(await host.reader.summary(range), range).toEqual(old.summary(range));
    for (const session of ['s0', 's1', 'bulk', 'none']) {
      expect(await host.reader.sessionRequests(session), session).toEqual(old.sessionRequests(session));
    }
    expect(await host.reader.sessionRequests('bulk')).toHaveLength(4500);
  } finally {
    await host.stop();
    old.close();
  }
}, 60_000);

it('旧账本导入后读取结果相同，旧文件一个字节都不变', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished), file = join(dir, 'old.sqlite');
  const old = createReferenceLedger({ path: file, prices: options.price, accountInfo, now: options.now });
  feed(old.sink, () => old.list());
  const list = old.list(), summary = old.summary('30d');
  old.close();
  const image = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  const before = image();
  const host = await openOfficialUsageHost({ dir: join(dir, 'usage-v2'), ...options });
  try {
    expect(await host.importLegacy(file)).toEqual({ scanned: 4780, imported: 4780, unchanged: 0, failed: 0, snapshots: 49, skipped: false });
    await until(async () => (await host.reconcile(file)).equal === 4780, 40_000);
    expect(await host.reader.list()).toEqual(list);
    expect(await host.reader.summary('30d')).toEqual(summary);
    expect(image()).toBe(before);
  } finally { await host.stop(); }
}, 60_000);

it.each(['记账', '迁移'])('不合规的标识经%s进来，读取结果与旧账本相同；像密钥的不留原文', async way => {
  const dir = usageDirectory(onTestFinished), file = join(dir, 'old.sqlite');
  const old = createReferenceLedger({ path: file, prices: options.price, accountInfo, now: options.now });
  const host = await openOfficialUsageHost({ dir: join(dir, 'usage-v2'), ...options });
  try {
    const accounts = ['a1', '工作 账号', 'sk-fake-key', ''], sessions = ['s1', '会话 一'];
    const rows = accounts.flatMap((account, i) => sessions.map((session, j) => row({ id: `请求 ${i}${j}`, at: now - HOUR + i, account, session,
      layer: 'native', agent: '复核，第二位', toolUseId: '工具 1', model: j ? '中文模型' : 'claude-opus-5-5', effort: '很 高' })));
    for (const sink of way === '记账' ? [old.sink, host.sink] : [old.sink]) {
      for (const r of rows) sink.record(r);
      for (const account of accounts.slice(0, 3)) sink.snapshot({ backend: 'claude', account, accountKind: 'subscription', kind: 'session', group: null,
        at: now - 2 * HOUR, percent: 5, resetsAt: now + HOUR, windowMs: FIVE_HOURS_MS, source: 'probe' });
    }
    const list = old.list();
    if (way === '迁移') await host.importLegacy(file);
    await until(async () => (await host.reconcile(file)).equal === rows.length);
    // 8 个请求号、2 个账号，会话、子代理、工具、模型、强度各 1 个；只有密钥样的账号还原不了。
    expect((await host.reconcile(file)).names).toEqual({ total: 15, missing: 1 });
    expect(list.windows.map(w => w.requests)).toEqual([2, 2, 2]);
    expect(await host.reader.list()).toEqual(list);
    for (const { id } of list.windows) expect(await host.reader.detail(id), id).toEqual(old.detail(id));
    const plain = (rows: LedgerRequest[]) => rows.filter(r => !/^(sk-|hashed:)/.test(r.account));
    for (const session of sessions) {
      const found = await host.reader.sessionRequests(session);
      expect(found).toHaveLength(4);
      expect(plain(found)).toEqual(plain(old.sessionRequests(session)));
    }
    const shown = JSON.stringify(await host.reader.summary('7d'));
    expect(shown).toContain('工作 账号');
    expect(shown).not.toContain('sk-fake-key');
  } finally {
    await host.stop();
    old.close();
  }
}, 30_000);

it('重启后兼容读取按 180 天过滤请求和额度快照，保留恰好到界的记录，不物理删除', async ({ onTestFinished }) => {
  const dir = join(usageDirectory(onTestFinished), 'usage-v2');
  const edge = now - 180 * DAY;
  let clock = now;
  const open = () => openOfficialUsageHost({ dir, ...options, now: () => clock });
  const source = await open();
  try {
    for (const [account, at] of [['expired', edge - 1], ['edge', edge], ['inside', edge + 1]] as const) {
      source.sink.record(row({ id: account, account, at }));
      source.sink.snapshot({ backend: 'claude', account, accountKind: 'subscription', kind: 'session', group: null,
        at, percent: 5, resetsAt: at + HOUR, windowMs: FIVE_HOURS_MS, source: 'probe' });
    }
  } finally { await source.stop(); }
  const host = await open();
  try {
    const requests = () => host.reader.sessionRequests('s1');
    const accounts = async () => (await host.reader.list()).windows.map(w => w.account).sort();
    await until(async () => (await requests()).length === 2 && (await accounts()).length === 2);
    expect((await requests()).map(r => r.id)).toEqual(['edge', 'inside']);
    expect((await requests()).every(r => r.credits === undefined)).toBe(true);
    expect(await accounts()).toEqual(['edge', 'inside']);
    clock--;
    expect((await requests()).map(r => r.id)).toEqual(['expired', 'edge', 'inside']);
    expect(await accounts()).toEqual(['edge', 'expired', 'inside']);
  } finally { await host.stop(); }
});

it('重启后账目还在；关闭后读取和查询报不可用，不返回空账', async ({ onTestFinished }) => {
  const dir = join(usageDirectory(onTestFinished), 'usage-v2');
  let host = await openOfficialUsageHost({ dir, ...options });
  host.sink.record(row({ at: now - HOUR }));
  // 立刻关闭：没送完的留在待投递表。
  await host.stop();
  host = await openOfficialUsageHost({ dir, ...options });
  await until(async () => (await host.reader.sessionRequests('s1')).length === 1);
  const query = { filter: { machine: 'local', account: 'default', session: 's1', days: 30 as const }, page: 1 };
  await until(async () => (await host.request('query', query, '', AbortSignal.timeout(5000))).code === 200);
  await host.stop();
  await expect(host.reader.sessionRequests('s1')).rejects.toThrow();
  await expect(host.reader.summary('7d')).rejects.toThrow();
  expect(await host.request('query', query, '', AbortSignal.timeout(5000))).toEqual({ code: 503 });
  host.sink.record(row());
  expect(existsSync(join(dir, 'intake.db'))).toBe(true);
  const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(join(dir, 'intake.db'), { readOnly: true });
  expect(db.prepare('SELECT count(*) n FROM outbox').get()).toEqual({ n: 0 });
  db.close();
}, 30_000);
