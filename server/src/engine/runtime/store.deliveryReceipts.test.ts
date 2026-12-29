import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, lstatSync, openSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isNativeError } from 'node:util/types';
import type { EngineQueueItem } from '@cosyee/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Store } from './store.js';

const session = 's';
const head: EngineQueueItem = {
  messageId: 'z', content: [{ type: 'text', text: '同文\n第二行' }], mode: 'queue', at: 1, state: 'pending',
  meta: { attempt: '客户端字段', nested: ['原件', 1] },
};
const middle = { ...head, messageId: 'b' };
const tail = { ...head, messageId: 'a' };
const batch = [head, middle];
const queue = [...batch, tail];

function temporaryFile() {
  const dir = process.env.COSYEE_HOME;
  if (!dir || !isAbsolute(dir) || !lstatSync(dir).isDirectory()) throw new Error('缺少隔离目录');
  const root = realpathSync(dir);
  expect(dirname(root)).toBe(realpathSync(tmpdir()));
  expect(basename(root)).toMatch(/^cosyee-test-home-[a-zA-Z0-9]{6}$/);
  const file = join(root, `cosyee-receipts-${randomUUID()}.sqlite`);
  closeSync(openSync(file, 'wx', 0o600)); // 只由 isolate-home 回收。
  expect(realpathSync(file)).toBe(file);
  expect(lstatSync(file).nlink).toBe(1);
  return file;
}

function usingStore<T>(file: string, test: (store: Store) => T): T {
  const store = new Store(file);
  try { return test(store); } finally { store.close(); }
}

function twoStores(test: (first: Store, second: Store) => void) {
  const file = temporaryFile();
  usingStore(file, first => usingStore(file, second => test(first, second)));
}

function usingSqlite(file: string, test: (db: DatabaseSync) => void) {
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new sqlite.DatabaseSync(file);
  try { test(db); } finally { db.close(); }
}

function connection(store: Store) { return (store as unknown as { db: DatabaseSync }).db; }

function synchronous(db: DatabaseSync) {
  return db.prepare('PRAGMA synchronous').get()?.synchronous;
}

// SQLite 禁止在事务中切换 synchronous。用同一连接夹住实际写入，不以设置语句的文本代替生效证据。
function observeReservation(store: Store, work: () => void, fault?: 'commit' | 'pragma') {
  const db = connection(store);
  const exec = db.exec.bind(db);
  const prepare = db.prepare.bind(db);
  const changes = () => Number(prepare('SELECT total_changes() AS n').get()?.n);
  const begins: unknown[] = [];
  const commits: unknown[] = [];
  let before = 0;
  let committed = 0;
  let ignored = 0;
  const intercept = (text: string) => fault !== 'pragma' ? text : text.replace(
    /\bPRAGMA\s+(?:main\.)?synchronous\s*(?:=\s*|\(\s*)['"]?(?:FULL|2)['"]?\s*\)?/gi,
    () => { ignored++; return 'PRAGMA synchronous'; },
  );
  expect(db.isTransaction).toBe(false);
  expect(synchronous(db)).toBe(1);
  const statements = vi.spyOn(db, 'prepare').mockImplementation(text => prepare(intercept(text)));
  const commands = vi.spyOn(db, 'exec').mockImplementation(text => {
    if (/^\s*BEGIN\b/i.test(text)) {
      exec(text);
      expect(db.isTransaction).toBe(true);
      begins.push(synchronous(db));
      before = changes();
      return;
    }
    if (/^\s*COMMIT\b/i.test(text)) {
      expect(db.isTransaction).toBe(true);
      commits.push(synchronous(db));
      expect(changes()).toBeGreaterThan(before);
      if (fault === 'commit') {
        // 保持一条写语句未结束，让 SQLite 自己拒绝 COMMIT；迭代器退出后由 Store 回滚。
        const pending = prepare('UPDATE inputs SET item=item WHERE s=? AND id=? RETURNING id');
        for (const row of pending.iterate(session, tail.messageId)) {
          expect(row.id).toBe(tail.messageId);
          exec(text);
          throw new Error('未完成写语句时不应提交');
        }
        throw new Error('缺少尾项');
      }
      exec(text);
      expect(db.isTransaction).toBe(false);
      committed++;
      return;
    }
    exec(intercept(text));
  });
  try { work(); } finally {
    commands.mockRestore();
    statements.mockRestore();
  }
  expect(db.isTransaction).toBe(false);
  expect(synchronous(db)).toBe(1);
  expect(committed).toBe(fault ? 0 : 1);
  if (fault === 'pragma') {
    expect(ignored).toBeGreaterThan(0);
    expect(commits).toStrictEqual([]);
  } else {
    expect(begins).toStrictEqual([2]);
    expect(commits).toStrictEqual([2]);
  }
}

function enqueue(store: Store, items: EngineQueueItem[], s = session) {
  for (const item of items) store.enqueue(s, item);
}

function reserve(store: Store, items: EngineQueueItem[], s = session) {
  const attempt = randomUUID();
  const claim = store.receipts.reserve(s, attempt, items);
  if (!claim) throw new Error('预留失败');
  expect(claim).toStrictEqual({ sessionId: s, attempt, kind: 'prompt', ids: items.map(item => item.messageId) });
  return claim;
}

function blocked(attempt: string, items: EngineQueueItem[]) {
  return items.map(item => ({ attempt, item: { ...item, state: 'started' } }));
}

function expectPending(store: Store, items: EngineQueueItem[], s = session) {
  expect(store.pending(s)).toStrictEqual(items);
  const rows = connection(store).prepare('SELECT id,item FROM inputs WHERE s=? AND item IS NOT NULL ORDER BY rowid').all(s);
  expect(rows.map(row => [row.id, row.item])).toStrictEqual(items.map(item => [item.messageId, JSON.stringify(item)]));
}

function expectReservationFailure(send: () => void, original: RegExp) {
  try { send(); } catch (error) {
    if (!isNativeError(error)) throw error;
    expect(error.constructor.name).toBe('DeliveryReservationError');
    const cause = error.cause;
    if (!isNativeError(cause)) throw error;
    expect(cause.message).toMatch(original);
    return;
  }
  throw new Error('预留失败未上抛');
}

// 固定设备及摘要由门禁核准。只启动本次运行的 Node，子进程独立取证后再比对。
async function verifiedNode() {
  const exe = process.execPath;
  expect(isAbsolute(exe)).toBe(true);
  expect(process.version).toBe(`v${process.versions.node}`);
  expect(Number(process.versions.node.split('.')[0])).toBeGreaterThanOrEqual(24);
  expect(realpathSync.native(exe)).toBe(exe);
  const stat = lstatSync(exe);
  expect(stat.isFile()).toBe(true);
  expect(stat.nlink).toBe(1);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(exe, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return { exe, sha256: hash.digest('hex') };
}

// 仅夹具提供 SQLite 连接和事务边界；预留及读回都来自同一份生产模块。
const worker = String.raw`
  import { createHash } from 'node:crypto';
  import { createReadStream, lstatSync, realpathSync } from 'node:fs';
  import { DatabaseSync } from 'node:sqlite';
  import { dirname } from 'node:path';
  process.once('disconnect', () => process.exit(71));
  setTimeout(() => process.exit(72), 12000);
  process.once('message', async job => {
    try {
      const { file, moduleUrl, session, attempt, items, challenge } = job;
      const exe = process.execPath;
      const stat = lstatSync(exe);
      if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(exe) !== exe) throw Error('子进程文件身份异常');
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(exe, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
      const sha256 = hash.digest('hex');
      if (realpathSync(file) !== file || dirname(file) !== process.env.COSYEE_HOME) throw Error('隔离库不符');
      const { registerHooks } = await import('node:module');
      registerHooks({ resolve(specifier, context, next) {
        return next(specifier.endsWith('/persisted.js') ? specifier.replace(/\.js$/, '.ts') : specifier, context);
      } });
      const { DeliveryReceipts } = await import(moduleUrl);
      const db = new DatabaseSync(file);
      db.exec('PRAGMA synchronous=NORMAL');
      const sql = query => db.prepare(query);
      const sync = () => sql('PRAGMA synchronous').get().synchronous;
      const levels = [];
      let commits = 0;
      const transaction = work => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = work();
          levels.push(sync());
          db.exec('COMMIT');
          commits++;
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      };
      // 子进程仅适配独立模块的预留事务；生产 Store 的同步切换由双连接用例独立实测。
      const reserveTransaction = work => {
        if (db.isTransaction) throw Error('预留必须使用根事务');
        try {
          db.exec('PRAGMA synchronous=FULL');
          if (sync() !== 2) throw Error('FULL 未生效');
          return transaction(work);
        } finally {
          db.exec('PRAGMA synchronous=NORMAL');
        }
      };
      const receipts = new DeliveryReceipts(sql, transaction, reserveTransaction);
      const before = receipts.blocked(session);
      const previous = commits;
      levels.length = 0;
      const claim = receipts.reserve(session, attempt, items);
      const committed = commits - previous;
      const durability = { atCommit: levels.slice(), after: sync() };
      const after = receipts.blocked(session);
      process.send({
        pid: process.pid, exe, sha256, version: process.version, challenge,
        file: realpathSync(sql('PRAGMA database_list').get().file), moduleUrl,
        before, claim, committed, durability, after, inTransaction: db.isTransaction,
      });
      // 不确认、不关库；持有连接等待父端中断，退出码 71/72 绝不算成功。
    } catch (error) {
      process.send({ failure: String(error) }, () => process.exit(73));
    }
  });
`;

async function interruptAfterCommit(file: string, attempt: string, { exe, sha256 }: Awaited<ReturnType<typeof verifiedNode>>) {
  const moduleUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'deliveryReceipts.ts')).href;
  const challenge = randomUUID();
  const root = dirname(file);
  const env: NodeJS.ProcessEnv = {
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TMP: root, TEMP: root, TMPDIR: root, COSYEE_HOME: root,
    PORT: '0', COSYEE_PORT: '0', LC_ALL: 'zh_CN.UTF-8', LANG: 'zh_CN.UTF-8',
  };
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('缺少系统启动目录');
    env.SystemRoot = systemRoot;
  }
  // spawn 会自动透传覆盖率目录，不能让它在隔离库之外写文件。
  if (process.env.NODE_V8_COVERAGE !== undefined) throw new Error('禁止子进程写入外部覆盖率目录');
  const child = spawn(exe, ['--input-type=module', '--eval', worker], {
    cwd: dirname(file), env, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  type Exit = { code: number | null; signal: NodeJS.Signals | null };
  let pid: number | undefined;
  let failure: unknown;
  let interrupted = false;
  let exit: Exit | undefined;
  const closed = await new Promise<Exit>(resolve => {
    function fail(error: unknown) {
      failure ??= error;
      if (child.connected) child.disconnect();
    }
    const timer = setTimeout(() => fail(new Error('未收到有效回执及退出事件')), 10_000);
    child.on('error', fail);
    child.once('exit', (code, signal) => { exit = { code, signal }; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.on('message', message => {
      try {
        if (failure || interrupted || !pid || child.pid !== pid || exit || !child.connected) throw new Error('子进程归属无效');
        expect(message).toStrictEqual({
          pid, exe, sha256, version: process.version, challenge, file, moduleUrl, before: [],
          claim: { sessionId: session, attempt, kind: 'prompt', ids: batch.map(item => item.messageId) },
          committed: 1, durability: { atCommit: [2], after: 1 }, after: blocked(attempt, batch), inTransaction: false,
        });
        expect(child.exitCode).toBeNull();
        expect(child.signalCode).toBeNull();
        interrupted = child.kill('SIGKILL');
        if (!interrupted) throw new Error('未能中断本次子进程');
      } catch (error) { fail(error); }
    });
    child.once('spawn', () => {
      try {
        if (!child.pid || child.pid <= 0 || child.pid === process.pid || child.spawnfile !== exe) throw new Error('启动身份异常');
        pid = child.pid;
        child.send({ file, moduleUrl, session, attempt, items: batch, challenge }, error => { if (error) fail(error); });
      } catch (error) { fail(error); }
    });
  });
  if (failure) throw failure;
  expect(interrupted).toBe(true);
  expect(exit).toStrictEqual(closed);
  // Windows 的 TerminateProcess 也可能只报告退出码 1；非 Windows 必须报告信号。
  if (process.platform === 'win32' && closed.signal === null) {
    expect(closed).toStrictEqual({ code: 1, signal: null });
  } else {
    expect(closed).toStrictEqual({ code: null, signal: 'SIGKILL' });
  }
}

describe('真实预留提交后强制结束自有 Node（非物理断电）', () => {
  let file: string;
  let node: Awaited<ReturnType<typeof verifiedNode>>;
  const attempt = randomUUID();
  beforeAll(async () => {
    node = await verifiedNode();
    file = temporaryFile();
    usingStore(file, store => enqueue(store, queue));
  });
  let cut: Promise<void> | undefined;
  const interrupt = () => cut ??= interruptAfterCommit(file, attempt, node);
  it('提交回执、进程身份和强制退出均核实', interrupt);
  it.each([1, 2])('第 %i 次重开仍冻结整批，不重复取得投递权', async () => {
    await interrupt();
    usingStore(file, store => {
      expectPending(store, queue);
      expect(store.receipts.blocked(session)).toStrictEqual(blocked(attempt, batch));
      for (const item of batch) {
        expect(store.seen(session, item.messageId)).toBe(true);
        expect(store.receipts.protectedId(session, item.messageId)).toBe(true);
        expect(store.receipts.withdraw(session, item.messageId)).toBe(false);
        expect(store.receipts.reserve(session, randomUUID(), [item])).toBe(false);
      }
      expect(store.receipts.reserve(session, randomUUID(), batch)).toBe(false);
      expect(store.receipts.protectedId(session, tail.messageId)).toBe(false);
      expect(store.receipts.blocked(session)).toStrictEqual(blocked(attempt, batch));
      expectPending(store, queue);
    });
  });
});

it('批次丢失零号回执时，剩余预留仍指向原回合，重发必须报损而非静默忽略', () => {
  usingStore(temporaryFile(), store => {
    enqueue(store, batch);
    const { attempt } = reserve(store, batch);
    expect(connection(store).prepare('DELETE FROM delivery_receipts WHERE s=? AND attempt=? AND position=0')
      .run(session, attempt).changes).toBe(1);
    expect(store.receipts.turnOf(session, attempt)).toStrictEqual({ turnId: attempt, steer: false });
    expect(() => store.receipts.resolve(session, attempt, 'resend')).toThrow('未决投递记录不完整');
    expectPending(store, batch);
    expect(store.receipts.protectedId(session, middle.messageId)).toBe(true);
  });
});

function reserveRetry(store: Store) {
  const stop = store.writeStop(session, { state: 'retrying' }, 1);
  if (!stop || !stop.token) throw new Error('缺少重试凭证');
  const claim = store.receipts.reserve(session, randomUUID(), [{ ...head, source: 'system' }], 'prompt', {
    origin: { kind: 'retry', token: stop.token },
  });
  if (!claim) throw new Error('重试预留失败');
  return { claim, token: stop.token };
}

it('重试来源的头编号损坏时，同一尝试的预留仍阻止重复重试', () => {
  usingStore(temporaryFile(), store => {
    const { claim, token } = reserveRetry(store);
    expect(connection(store).prepare('UPDATE delivery_origins SET head=? WHERE s=? AND attempt=?')
      .run('missing', session, claim.attempt).changes).toBe(1);
    expect(store.receipts.retryState(session, token)).toBe('reserved');
  });
});

it('同会话后续投递的预留不覆盖已确认的重试状态', () => {
  usingStore(temporaryFile(), store => {
    const { claim, token } = reserveRetry(store);
    expect(store.receipts.confirm(claim)).toBe(true);
    enqueue(store, [tail]);
    reserve(store, [tail]);
    expect(store.receipts.retryState(session, token)).toBe('confirmed');
  });
});

it('同文、同时间和同客户端字段的不同 ID 各有凭证，按输入顺序读取', () => {
  usingStore(':memory:', store => {
    enqueue(store, queue);
    const old = reserve(store, [head]);
    expect(store.receipts.reserve(session, randomUUID(), [middle])).toBe(false);
    expect(store.receipts.blocked(session)).toStrictEqual(blocked(old.attempt, [head]));
    expectPending(store, queue);
    expect(store.receipts.release(old)).toBe(true);
    expect(store.receipts.blocked(session)).toStrictEqual([]);
    expectPending(store, queue);
    const first = reserve(store, [head]);
    expect(first.attempt).not.toBe(old.attempt);
    expect(store.receipts.confirm(old)).toBe(false);
    expect(store.receipts.confirm({ ...first, ids: [middle.messageId] })).toBe(false);
    expect(store.receipts.reserve(session, randomUUID(), [middle])).toBe(false);
    expect(store.receipts.blocked(session)).toStrictEqual(blocked(first.attempt, [head]));
    store.transaction(() => {
      expect(store.receipts.confirm(first)).toBe(true);
      store.acknowledge(session, head.messageId);
    });
    expectPending(store, [middle, tail]);
    const second = reserve(store, [middle]);
    expect(second.attempt).not.toBe(first.attempt);
    expect(store.receipts.confirm({ ...second, ids: first.ids })).toBe(false);
    expect(store.receipts.blocked(session)).toStrictEqual(blocked(second.attempt, [middle]));
    expectPending(store, [middle, tail]);
    store.transaction(() => {
      expect(store.receipts.confirm(second)).toBe(true);
      store.acknowledge(session, middle.messageId);
    });
    expectPending(store, [tail]);
    expect(store.receipts.blocked(session)).toStrictEqual([]);

    const s = 'batch';
    enqueue(store, queue, s);
    const pair = reserve(store, batch, s);
    for (const item of batch) {
      expect(store.receipts.protectedId(s, item.messageId)).toBe(true);
      expect(store.receipts.confirm({ ...pair, ids: [item.messageId] })).toBe(false);
      expect(store.receipts.confirm({ ...pair, ids: [item.messageId, item.messageId] })).toBe(false);
    }
    expect(store.receipts.blocked(s)).toStrictEqual(blocked(pair.attempt, batch));
    expectPending(store, queue, s);
    store.transaction(() => {
      expect(store.receipts.confirm(pair)).toBe(true);
      for (const item of batch) store.acknowledge(s, item.messageId);
    });
    expect(store.receipts.blocked(s)).toStrictEqual([]);
    expectPending(store, [tail], s);
  });
});

it('两个连接争同一 ID 只有一方可调用，迟到的释放和确认不能清掉下一代', () => {
  twoStores((first, second) => {
    enqueue(first, [head]);
    const calls: string[] = [];
    const send = (store: Store) => {
      const claim = store.receipts.reserve(session, randomUUID(), [head]);
      if (claim) calls.push(claim.attempt);
      return claim;
    };
    const old = send(first);
    if (!old) throw new Error('首个连接应取得投递权');
    expect(send(second)).toBe(false);
    expect(calls).toStrictEqual([old.attempt]);
    expect(second.receipts.withdraw(session, head.messageId)).toBe(false);
    expect(first.receipts.release(old)).toBe(true);
    const current = reserve(second, [head]);
    expect(first.receipts.release(old)).toBe(false);
    expect(first.receipts.confirm(old)).toBe(false);
    expect(first.receipts.resolve(session, old.attempt, 'discard')).toBe(false);
    expect(first.receipts.blocked(session)).toStrictEqual(blocked(current.attempt, [head]));
  });
});

it('批次末项冲突时整批不生效、零调用，部分确认也不能拆开整批', () => {
  twoStores((first, second) => {
    enqueue(first, queue);
    expect(second.receipts.blocked(session)).toStrictEqual([]);
    expectPending(second, queue);
    // 没有旧占用，首项与库内原件一致，只有末项 ID 找不到对应待发记录。
    const missing = { ...middle, messageId: 'missing' };
    const calls: string[] = [];
    const result = second.receipts.reserve(session, randomUUID(), [head, missing]);
    if (result) calls.push(result.attempt);
    expect(result).toBe(false);
    expect(calls).toStrictEqual([]);
    expect(first.receipts.protectedId(session, head.messageId)).toBe(false);
    expect(first.receipts.protectedId(session, missing.messageId)).toBe(false);
    expect(first.seen(session, missing.messageId)).toBe(false);
    expect(first.receipts.blocked(session)).toStrictEqual([]);
    expectPending(first, queue);
    observeReservation(second, () => { reserve(second, batch); });
    const [entry] = first.receipts.blocked(session);
    const all = { sessionId: session, attempt: entry.attempt, kind: 'prompt' as const, ids: batch.map(item => item.messageId) };
    expect(first.receipts.confirm({ ...all, ids: [head.messageId] })).toBe(false);
    expect(first.receipts.confirm({ ...all, kind: 'steer' })).toBe(false);
    expect(first.receipts.blocked(session)).toStrictEqual(blocked(all.attempt, batch));
    expect(first.pending(session)).toStrictEqual(queue);
  });
});

it('父版 inputs SQL 与新 Store 往返保留内容和顺序；旧读仍会看到可能复投的未确认项', () => {
  const file = temporaryFile();
  usingSqlite(file, db => {
    db.exec('CREATE TABLE inputs(s TEXT, id TEXT, item TEXT, PRIMARY KEY(s,id))');
    for (const item of batch) db.prepare('INSERT INTO inputs VALUES(?,?,?)').run(session, item.messageId, JSON.stringify(item));
  });
  const claim = usingStore(file, store => {
    expect(store.pending(session)).toStrictEqual(batch);
    const result = reserve(store, [head]);
    enqueue(store, [tail]);
    return result;
  });
  const held: EngineQueueItem = { ...middle, state: 'held', heldReason: 'restart' };
  usingSqlite(file, db => {
    const read = () => db.prepare('SELECT item FROM inputs WHERE s=? AND item IS NOT NULL ORDER BY rowid')
      .all(session).map(row => String(row.item));
    expect(read()).toStrictEqual(queue.map(item => JSON.stringify(item)));
    expect(db.prepare('UPDATE inputs SET item=? WHERE s=? AND id=? AND item=?')
      .run(JSON.stringify(held), session, middle.messageId, JSON.stringify(middle)).changes).toBe(1);
    expect(read()).toStrictEqual([head, held, tail].map(item => JSON.stringify(item)));
  });
  usingStore(file, store => {
    expect(store.pending(session)).toStrictEqual([head, held, tail]);
    expect(store.receipts.blocked(session)).toStrictEqual(blocked(claim.attempt, [head]));
    expect(store.receipts.reserve(session, randomUUID(), [head])).toBe(false);
    expect(store.receipts.protectedId(session, middle.messageId)).toBe(false);
  });
});

it('写锁、FULL 未生效或 SQLite 拒绝提交：真实错误上抛，恢复 NORMAL，未调用且可重试', () => {
  const file = temporaryFile();
  const calls: string[] = [];
  const send = (store: Store) => {
    const result = store.receipts.reserve(session, randomUUID(), [head]);
    if (result) calls.push(result.attempt);
  };
  usingStore(file, first => {
    enqueue(first, queue);
    usingStore(file, second => first.transaction(() => {
      expectReservationFailure(() => send(second), /database is locked/);
      expect(connection(second).isTransaction).toBe(false);
      expect(synchronous(connection(second))).toBe(1);
    }));
    const unchanged = () => {
      expect(calls).toStrictEqual([]);
      expectPending(first, queue);
      expect(first.receipts.blocked(session)).toStrictEqual([]);
      expect(first.receipts.protectedId(session, head.messageId)).toBe(false);
    };
    unchanged();
    usingStore(file, second => observeReservation(second, () => {
      expectReservationFailure(() => send(second), /FULL|synchronous|同步/i);
    }, 'pragma'));
    unchanged();
    usingStore(file, second => observeReservation(second, () => {
      expectReservationFailure(() => send(second), /SQL statements in progress/);
    }, 'commit'));
    unchanged();
  });
  expect(calls).toStrictEqual([]);
  usingStore(file, store => {
    expect(store.pending(session)).toStrictEqual(queue);
    expect(store.receipts.blocked(session)).toStrictEqual([]);
    observeReservation(store, () => { reserve(store, [head]); });
  });
});

it('不同会话同 ID 隔离，删除再建同名会话不继承旧占用', () => {
  twoStores((first, second) => {
    enqueue(first, [head]);
    enqueue(second, [head], 'other');
    const old = reserve(first, [head]);
    const other = reserve(second, [head], 'other');
    expect(first.receipts.confirm({ ...old, sessionId: 'other' })).toBe(false);
    first.remove(session);
    expect(second.seen(session, head.messageId)).toBe(false);
    expect(second.receipts.blocked(session)).toStrictEqual([]);
    enqueue(second, [head]);
    const current = reserve(second, [head]);
    expect(first.receipts.resolve(session, old.attempt, 'resend')).toBe(false);
    expect(first.receipts.release(old)).toBe(false);
    expect(first.receipts.blocked(session)).toStrictEqual(blocked(current.attempt, [head]));
    expect(first.receipts.blocked('other')).toStrictEqual(blocked(other.attempt, [head]));
    expect(first.pending('other')).toStrictEqual([head]);
  });
});

it('旧空行不推断原因；已确认、明确未受理、放弃和未确认各按当前代处置，撤回与重发不可重复', () => {
  twoStores((first, second) => {
    const legacy = { ...head, messageId: 'legacy' };
    const accepted = { ...head, messageId: 'accepted' };
    const withdrawn = { ...head, messageId: 'withdrawn' };
    enqueue(first, [legacy, accepted, withdrawn, ...queue]);
    first.acknowledge(session, legacy.messageId);
    expect(second.receipts.withdraw(session, legacy.messageId)).toBe(false);
    expect(second.receipts.reserve(session, randomUUID(), [legacy])).toBe(false);
    const confirmed = reserve(first, [accepted]);
    first.transaction(() => {
      if (!first.receipts.confirm(confirmed)) throw new Error('确认未命中');
      first.acknowledge(session, accepted.messageId);
    });
    expect(second.receipts.release(confirmed)).toBe(false);
    expect(second.receipts.resolve(session, confirmed.attempt, 'resend')).toBe(false);
    const refused = reserve(first, [withdrawn]);
    expect(second.receipts.withdraw(session, withdrawn.messageId)).toBe(false);
    expect(first.receipts.release(refused)).toBe(true);
    expect(second.pending(session)).toStrictEqual([withdrawn, ...queue]);
    expect(second.receipts.withdraw(session, withdrawn.messageId)).toBe(true);
    expect(first.receipts.withdraw(session, withdrawn.messageId)).toBe(false);
    const discarded = reserve(first, [head]);
    expect(second.receipts.reserve(session, randomUUID(), [middle])).toBe(false);
    expect(second.receipts.blocked(session)).toStrictEqual(blocked(discarded.attempt, [head]));
    expectPending(second, queue);
    expect(second.receipts.withdraw(session, head.messageId)).toBe(false);
    expect(second.receipts.resolve(session, discarded.attempt, 'discard')).toStrictEqual([]);
    expect(first.receipts.resolve(session, discarded.attempt, 'discard')).toBe(false);
    expect(first.receipts.resolve(session, discarded.attempt, 'resend')).toBe(false);
    expect(first.receipts.blocked(session)).toStrictEqual([]);
    expectPending(first, [middle, tail]);
    const unknown = reserve(first, [middle]);
    expect(second.receipts.release(discarded)).toBe(false);
    expect(second.receipts.confirm(discarded)).toBe(false);
    expect(second.receipts.resolve(session, discarded.attempt, 'discard')).toBe(false);
    expect(second.receipts.resolve(session, discarded.attempt, 'resend')).toBe(false);
    expect(second.receipts.reserve(session, randomUUID(), [tail])).toBe(false);
    expect(first.receipts.blocked(session)).toStrictEqual(blocked(unknown.attempt, [middle]));
    expectPending(first, [middle, tail]);
    const replacements = second.receipts.resolve(session, unknown.attempt, 'resend');
    if (!replacements || replacements.length !== 1) throw new Error('重发必须只替换当前成员');
    const [next] = replacements;
    expect(next.messageId).toMatch(/\S/);
    expect(next.messageId).not.toBe(middle.messageId);
    expect(next).toStrictEqual({ ...middle, messageId: next.messageId });
    expect(first.receipts.resolve(session, unknown.attempt, 'resend')).toBe(false);
    expect(first.receipts.resolve(session, unknown.attempt, 'discard')).toBe(false);
    expect(first.receipts.withdraw(session, middle.messageId)).toBe(false);
    expect(first.receipts.blocked(session)).toStrictEqual([]);
    expect(first.pending(session)).toStrictEqual([next, tail]);
    for (const item of [legacy, accepted, withdrawn, head, middle, next, tail]) {
      expect(first.seen(session, item.messageId)).toBe(true);
    }
  });
});
