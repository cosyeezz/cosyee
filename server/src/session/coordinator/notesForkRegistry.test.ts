import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { test } from 'vitest';
import type { ContextForkSource as Source } from '../../engine/runtime/contextFork.js';
import { createNotesForkRegistry, type ForkRegistryPorts } from './notesForkRegistry.js';
import { rmSync } from 'node:fs';
import { fixture } from '../../engine/runtime/fake-adapter.js';
import { createNotesFork } from './notesFork.js';
import type { ContextForkHost } from '../../engine/runtime/contextFork.js';
import { createForkMeter } from '../../usageService/forkMeter.js';
import { safeId } from '../../usageService/event.ts';
import { openBooks, row, at } from '../../usageService/official.fixture.ts';
import { expect, vi } from 'vitest';

const { DatabaseSync: Sqlite } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
// 仅用于全新合成库，不导出迁移入口。
const schema = `CREATE TABLE context_fork_requests(
  session_id TEXT NOT NULL, turn_id TEXT NOT NULL, segment_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>=0), context_ref TEXT NOT NULL,
  request_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL UNIQUE CHECK(attempt_id<>request_id),
  state TEXT NOT NULL CHECK(state IN ('pending','aborted','committed'))
) STRICT;
CREATE UNIQUE INDEX fork_one_pending ON context_fork_requests(session_id) WHERE state='pending';`;
const first: Source = { sessionId: 's', turnId: 't', segmentId: 'b', generation: 0,
  contextRef: 'ref', requestId: 'r', attemptId: 'a' };
const next = { ...first, requestId: 'r2', attemptId: 'a2' };
const ports: ForkRegistryPorts = {
  guard: () => true,
  execution: source => ({ source, status: 'ok', modelRequestId: 'actual' }),
  publication: source => ({ source, status: 'committed' }),
  meter: source => ({ source, status: 'settled', modelRequestId: 'actual' }),
};

function root(db: DatabaseSync, fault?: 'rollback' | 'lost') {
  return <T>(work: () => T): T => {
    assert.equal(db.isTransaction, false);
    db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    try {
      const result = work();
      if (fault === 'rollback') throw new Error('before commit');
      db.exec('COMMIT');
      if (fault === 'lost') throw new Error('after commit');
      return result;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.exec('PRAGMA synchronous=NORMAL');
    }
  };
}
function registry(db: DatabaseSync, override: Partial<ForkRegistryPorts> = {}, fault?: 'rollback' | 'lost') {
  const value = createNotesForkRegistry(db, root(db, fault), { ...ports, ...override });
  if (value === 'restricted') throw new Error('missing fixture');
  return value;
}
function memory() {
  const db = new Sqlite(':memory:');
  db.exec(schema);
  return db;
}

test('缺表或端口不开；锁内复核失败、嵌套或登记回滚均不给发送许可', async () => {
  const db = new Sqlite(':memory:');
  try {
    assert.equal(createNotesForkRegistry(db, root(db), ports), 'restricted');
    db.exec(schema);
    assert.equal(createNotesForkRegistry(db, root(db), { guard: ports.guard, execution: ports.execution,
      publication: ports.publication }), 'restricted');
    let checked = false;
    const stale = registry(db, { guard(source) {
      checked = db.isTransaction && db.prepare('PRAGMA synchronous').get()?.synchronous === 2
        && Object.isFrozen(source) && !('tail' in source);
      return false;
    } });
    const raw = { ...first, tail: 'excluded' };
    assert.equal(await stale.register(raw), 'unknown');
    assert.ok(checked);
    assert.equal(await registry(db, {}, 'rollback').register(first), 'unknown');
    db.exec('BEGIN');
    assert.equal(await registry(db).register(first), 'unknown');
    db.exec('ROLLBACK');
    assert.equal(stale.lookup('r'), undefined);
    assert.equal(await registry(db, {}, 'lost').register(raw), 'unknown');
    assert.deepEqual(stale.lookup('r'), first);
    assert.equal(await stale.register(first), 'pending');
  } finally { db.close(); }
});

test('三边独立缺失、错位、异常、矛盾或对账回滚不解占；线索不能替代凭据', async () => {
  const db = memory();
  try {
    const io = registry(db);
    assert.equal(await io.register(first), 'registered');
    const other = { ...first, generation: 1 };
    for (const override of [
      { execution: () => undefined }, { publication: () => undefined }, { meter: () => undefined },
      { execution: () => ports.execution(other) }, { publication: () => ports.publication(other) },
      { meter: () => ports.meter(other) }, { meter: () => { throw new Error('offline'); } },
      { execution: source => ({ source, status: 'not-sent' }) },
      { execution: source => ({ source, status: 'failed', modelRequestId: 'actual' }) },
      { meter: source => ({ source, status: 'settled', modelRequestId: 'different' }) },
    ] satisfies Partial<ForkRegistryPorts>[]) {
      assert.equal(await registry(db, override).reconcile('s', { source: first, execution: 'ok', publication: 'committed' }), 'unknown');
      assert.equal(await io.register(next), 'pending');
    }
    for (const key of Object.keys(first)) {
      const source = { ...first, [key]: key === 'generation' ? 1 : 'different' };
      assert.equal(await io.reconcile('s', { source }), 'unknown');
    }
    assert.equal(await registry(db, {}, 'rollback').reconcile('s', { source: first }), 'unknown');
    assert.equal(await io.register(next), 'pending');
    assert.equal(await registry(db, {}, 'lost').reconcile('s', { source: first }), 'unknown');
    assert.equal(await io.reconcile('s', { source: first }), 'committed');
    assert.equal(await io.register({ ...next, sessionId: 'other', requestId: 'r' }), 'unknown');
    assert.equal(await io.register({ ...next, sessionId: 'other', attemptId: 'a' }), 'unknown');
    assert.equal(await io.register(next), 'registered');
    assert.equal(await io.reconcile('s', { source: first }), 'committed');
    assert.equal(await io.register(next), 'pending');
  } finally { db.close(); }
});

test('明确未发须三边闭合；失败已计量才可终结；恢复不领取旧成功', async () => {
  const db = memory();
  try {
    const aborted: ForkRegistryPorts['publication'] = source => ({ source, status: 'aborted' });
    const unsent: ForkRegistryPorts['execution'] = source => ({ source, status: 'not-sent' });
    const io = registry(db, { execution: unsent, publication: aborted, meter: source => ({ source, status: 'not-sent' }) });
    assert.equal(await io.register(first), 'registered');
    assert.equal(await registry(db, { execution: unsent, publication: aborted }).reconcile('s'), 'unknown');
    assert.equal(await io.register(next), 'pending');
    assert.equal(await io.reconcile('s', { source: first, execution: 'timeout' }), 'aborted');
    assert.equal(await io.register(next), 'registered');
    const failed = registry(db, { publication: aborted, execution: source => ({ source, status: 'failed', modelRequestId: 'actual' }) });
    assert.equal(await failed.reconcile('s', { source: next }), 'aborted');
    assert.deepEqual(io.lookup('r2'), next);
  } finally { db.close(); }
});

test('双连接锁竞争、提交丢回执、重开恢复及迟到来源', async t => {
  const dir = mkdtempSync(join('F:/cosyee-arch-tmp', 'cosyee-fork-'));
  const file = join(dir, 'synthetic.sqlite');
  t.onTestFinished(() => {
    assert.equal(dirname(resolve(dir)), resolve('F:/cosyee-arch-tmp'));
    assert.ok(basename(dir).startsWith('cosyee-'));
    try { unlinkSync(file); } finally { rmdirSync(dir); }
  });
  const a = new Sqlite(file);
  try {
    a.exec(schema);
    const b = new Sqlite(file);
    try {
      b.exec('PRAGMA busy_timeout=0');
      const contender = registry(b);
      let race: ReturnType<typeof contender.register> | undefined;
      const owner = registry(a, { guard() { race = contender.register(next); return true; } }, 'lost');
      assert.equal(await owner.register(first), 'unknown');
      assert.equal(await race, 'unknown');
      assert.equal(await contender.register(next), 'pending');
      assert.equal(await contender.register({ ...next, sessionId: 'other' }), 'registered');
    } finally { b.close(); }
  } finally { a.close(); }
  const reopened = new Sqlite(file);
  try {
    const io = registry(reopened);
    assert.equal(await io.register(next), 'pending');
    assert.equal(await io.reconcile('s'), 'unknown');
    assert.equal(await io.reconcile('s', { source: first }), 'committed');
    assert.equal(await io.register({ ...next, requestId: 'r3', attemptId: 'a3' }), 'registered');
    assert.deepEqual(io.lookup('r'), first);
  } finally { reopened.close(); }
});

for (const mode of ['cancel', 'revoke', 'commit'] as const) {
test(`计量排空不占 S1；原账修正与三方终证：${mode}`, async t => {
  const dir = mkdtempSync(join('F:/cosyee-arch-tmp', 'cosyee-fork-books-'));
  t.onTestFinished(() => {
    assert.equal(dirname(resolve(dir)), resolve('F:/cosyee-arch-tmp'));
    assert.ok(basename(dir).startsWith('cosyee-fork-books-'));
    rmSync(dir, { recursive: true, force: true });
  });
  const books = await openBooks(dir);
  t.onTestFinished(() => books.close());
  const { db } = books.shared;
  db.exec(schema + `CREATE TABLE owners(backend TEXT, k TEXT, owner TEXT, revision INTEGER,
    PRIMARY KEY(backend,k)) STRICT;`);
  const durable = root(db);
  const claim = db.prepare('INSERT INTO owners VALUES (?,?,?,?)');
  const writes: string[] = [];
  const main = fixture(true, { database: ':memory:', onEvent(id, event) {
    if (id !== first.sessionId || event.kind !== 'usage') return;
    const { requestId, output } = event.data;
    writes.push(requestId);
    durable(() => {
      claim.run('claude', safeId(requestId), 'main', 1);
      books.intake.add('request', row({ id: requestId, session: id, output: output!, final: true }));
    });
  } });
  t.onTestFinished(() => main.dispose());
  const session = await (await main.registry.get(main.type)).open({ sessionId: first.sessionId, cwd: main.cwd });
  const send = (messageId: string) => session.send({ messageId, content: [{ type: 'text', text: messageId }] });
  const original = await send('source');
  expect(original.turnId).toBeTruthy();
  await expect.poll(() => session.state().lastTurn?.turnId).toBe(original.turnId);
  expect(writes).toHaveLength(1);
  const source = { ...first, turnId: original.turnId! };
  let authorized = true;
  // 终证在对应边界产生，不从 register / reconcile 的调用线索反推。
  db.exec(`CREATE TABLE sent(request TEXT PRIMARY KEY, attempt TEXT, actual TEXT, outcome TEXT) STRICT;
    CREATE TABLE published(request TEXT PRIMARY KEY, attempt TEXT, version TEXT, body TEXT) STRICT;`);
  const execution = db.prepare('SELECT * FROM sent WHERE request=? AND attempt=?');
  const publication = db.prepare('SELECT * FROM published WHERE request=? AND attempt=?');
  let settled: Awaited<ReturnType<typeof books.facts>> = [];
  const reg = registry(db, {
    guard: () => authorized,
    execution(s) {
      const run = execution.get(s.requestId, s.attemptId);
      if (run?.outcome === 'ok' && typeof run.actual === 'string') {
        return { source, status: 'ok', modelRequestId: run.actual };
      }
    },
    publication(s) {
      const receipt = publication.get(s.requestId, s.attemptId);
      if (receipt?.version === 'v2' && receipt.body === 'candidate') return { source, status: 'committed' };
    },
    meter(s) {
      const run = execution.get(s.requestId, s.attemptId);
      if (typeof run?.actual !== 'string') return;
      const key = safeId(run.actual);
      const claim = db.prepare('SELECT owner,revision FROM owners WHERE backend=? AND k=?').get('claude', key);
      const rows = settled.filter(r => r.backend === 'claude' && r.id === key);
      if (claim?.owner === s.requestId && claim.revision === 2 && rows.length === 1 && rows[0].v === 2
        && rows[0].session === s.sessionId && rows[0].output === final.output && rows[0].input === final.input) {
        return { source, status: 'settled', modelRequestId: run.actual };
      }
    },
  });
  const initial = { requestId: 'wire-1', at, input: 8, output: 9, cacheRead: 0, cacheWrite: 0, final: false };
  const final = { ...initial, output: 4, final: true };
  let duplicates = 0;
  const meter = createForkMeter({ durable, safeId, add: books.intake.add,
    verify(id, value) {
      const pinned = reg.lookup(id);
      const proof = value.final ? final : initial;
      if (!pinned || value.requestId !== proof.requestId || value.at !== proof.at || value.output !== proof.output
        || value.input !== proof.input || value.final !== proof.final) return;
      return { source: pinned, modelRequestId: proof.requestId, revision: proof.final ? 2 : 1,
        backend: 'claude', account: 'default', accountKind: 'subscription', layer: 'internal',
        effort: null, fast: false, usGeo: false };
    },
    claimShared({ binding: b, key }) {
      const owner = b.source.requestId;
      const prior = db.prepare('SELECT owner,revision FROM owners WHERE backend=? AND k=?').get(b.backend, key);
      if (!prior) claim.run(b.backend, key, owner, b.revision);
      else {
        if (prior.owner !== owner) return 'conflict';
        if (prior.revision === b.revision) { duplicates++; return 'duplicate'; }
        if (!db.prepare('UPDATE owners SET revision=? WHERE backend=? AND k=? AND owner=? AND revision<?')
          .run(b.revision, b.backend, key, owner, b.revision).changes) return 'conflict';
      }
      writes.push(b.modelRequestId);
      return 'write';
    },
  });
  if (meter === 'restricted') throw new Error('meter');
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  let host: ContextForkHost | undefined;
  let firstWrite: Promise<void> | undefined;
  const parse = vi.fn((text: string) => ({ lines: [{ text }], details: [], gaps: [] }));
  const commitCandidate = vi.fn<import('./notesFork.js').NotesForkIO['commitCandidate']>(async (snap, candidate, guard) =>
    durable(() => {
      if (!guard(snap.request) || snap.version !== 'v') return { status: 'denied' as const };
      db.prepare('INSERT INTO published VALUES (?,?,?,?)').run(snap.request.requestId, snap.request.attemptId,
        'v2', candidate.lines[0].text);
      return { status: 'committed' as const, version: 'v2', assigned: [] };
    }));
  const authorize = vi.fn(() => authorized);
  const fork = createNotesFork({ ...reg, guard: () => authorized, parse, commitCandidate,
    prepare: async () => ({ source, tail: 'notes', timeoutMs: 120_000,
      snapshot: { request: { ...source, bindingId: source.segmentId }, text: 'A', endBytes: 1,
        version: 'v', boundary: null, details: [] } }),
    runtime: { authorize, acquire: () => ({ source, mode: 'same-point-isolated-text', release() {},
      async send(_, h) {
        host = h;
        h.usage(initial);
        // 发送侧于生成完成时封存真实请求号，与后续排空、发布、对账独立。
        durable(() => db.prepare('INSERT INTO sent VALUES (?,?,?,?)').run(source.requestId, source.attemptId,
          initial.requestId, 'ok'));
        return 'candidate';
      } }),
      onUsage(s, u) {
        if (u.final) return meter.onUsage(s, u);
        // 卡在真实 CAS 和 intake.add 之前，不在 SQLite 根事务内等待。
        firstWrite = gate.then(() => meter.onUsage(s, u));
        return firstWrite;
      },
    },
  });
  const pending = fork.signal(source.sessionId);
  try {
    await expect.poll(() => !!host).toBe(true);
    expect(await reg.register(next)).toBe('pending');
    const parallel = await send('parallel');
    expect(parallel.turnId).toBeTruthy();
    expect(parallel.turnId).not.toBe(source.turnId);
    await expect.poll(() => session.state().lastTurn?.turnId).toBe(parallel.turnId);
    await books.settled();
    const mainOnly = await books.facts();
    expect(mainOnly).toHaveLength(2);
    expect(writes).toHaveLength(2);
    expect(writes).not.toContain(initial.requestId);
    expect(firstWrite).toBeDefined();
    expect(host!.signal.aborted).toBe(false);
    const calls = authorize.mock.calls.length;
    if (mode === 'cancel') {
      fork.cancel(source.sessionId);
      await expect(pending).resolves.toBe('unknown');
      expect(host!.signal.aborted).toBe(true);
    } else if (mode === 'revoke') authorized = false;
    unlock();
    await firstWrite;
    // 即使发布已提交，缺正式账本的终值仍不得解占。
    await expect(pending).resolves.toBe('unknown');
    expect(host!.signal.aborted).toBe(mode === 'cancel');
    expect(await reg.register(next)).toBe('pending');
    await books.settled();
    const before = await books.facts();
    expect(before.filter(r => r.id !== initial.requestId)).toEqual(mainOnly);
    expect(before.filter(r => r.id === initial.requestId)).toMatchObject([{ output: 9, v: 1 }]);
    host!.usage(final);
    host!.usage(final);
    await books.settled();
    const after = await books.facts();
    expect(after.filter(r => r.id !== final.requestId)).toEqual(before.filter(r => r.id !== final.requestId));
    expect(after.filter(r => r.id === final.requestId)).toMatchObject([{ output: 4, v: 2 }]);
    expect(writes).toEqual([expect.any(String), expect.any(String), 'wire-1', 'wire-1']);
    expect(new Set(writes).size).toBe(3);
    expect(books.intake.status()).toMatchObject({ written: 4, pending: 0, lost: 0, dead: {} });
    expect(reg.lookup(source.requestId)).toEqual(source);
    expect(authorize).toHaveBeenCalledTimes(calls);
    expect(await reg.register(next)).toBe('pending');
    expect(duplicates).toBe(1);
    settled = after;
    const verdict = () => reg.reconcile(source.sessionId, { source });
    if (mode !== 'commit') {
      expect(parse).not.toHaveBeenCalled();
      expect(commitCandidate).not.toHaveBeenCalled();
      expect(publication.get(source.requestId, source.attemptId)).toBeUndefined();
      expect(await verdict()).toBe('unknown');
      expect(await reg.register(next)).toBe('pending');
      if (mode === 'revoke') {
        expect(host!.signal.aborted).toBe(false);
        expect(execution.get(source.requestId, source.attemptId)).toMatchObject({ outcome: 'ok', actual: final.requestId });
      }
    } else {
      expect(parse).toHaveBeenCalledWith('candidate');
      const published = publication.get(source.requestId, source.attemptId);
      expect(published).toMatchObject({ version: 'v2', body: 'candidate' });
      expect(await verdict()).toBe('committed');
      expect(await reg.register({ ...next, turnId: parallel.turnId! })).toBe('registered');
      host!.usage(final);
      await books.settled();
      expect(duplicates).toBe(2);
      expect(await books.facts()).toEqual(after);
      expect(writes).toHaveLength(4);
      expect(await verdict()).toBe('committed');
      expect(publication.get(source.requestId, source.attemptId)).toEqual(published);
      expect(commitCandidate).toHaveBeenCalledOnce();
      expect(parse).toHaveBeenCalledOnce();
      expect(reg.lookup(source.requestId)).toEqual(source);
      expect(await reg.register({ ...next, requestId: 'r3', attemptId: 'a3' })).toBe('pending');
    }
  } finally { unlock(); await pending; }
}, 30_000);
}
