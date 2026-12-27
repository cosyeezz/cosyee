import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateSession } from '../../engine/host/migrateAgy.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

describe('migrate/agy', () => {
  let root: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mig-agy-'));
    prevEnv = process.env.COSYEE_AGY_ACCOUNTS_DIR;
    process.env.COSYEE_AGY_ACCOUNTS_DIR = root;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.COSYEE_AGY_ACCOUNTS_DIR;
    else process.env.COSYEE_AGY_ACCOUNTS_DIR = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createSummaryDb(accountDir: string, rows: Array<{ id: string; title: string; appDataDir: string }>) {
    fs.mkdirSync(accountDir, { recursive: true });
    const db = new DatabaseSync(path.join(accountDir, 'conversation_summaries.db'));
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", app_data_dir text NOT NULL DEFAULT "")',
    );
    const stmt = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, app_data_dir) VALUES (?, ?, ?)');
    for (const r of rows) stmt.run(r.id, r.title, r.appDataDir);
    db.close();
  }

  it('copies conversations db/wal/shm, brain, annotations, and syncs summary row with rewritten app_data_dir', async () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const dirA = path.join(root, 'accA');
    const dirB = path.join(root, 'accB');

    fs.mkdirSync(path.join(dirA, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'conversations', `${sid}.db`), 'db-v1');
    fs.writeFileSync(path.join(dirA, 'conversations', `${sid}.db-wal`), 'wal-v1');
    fs.writeFileSync(path.join(dirA, 'conversations', `${sid}.db-shm`), 'shm-v1');
    fs.mkdirSync(path.join(dirA, 'brain', sid, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'brain', sid, 'scratch', 'note.txt'), 'hello');
    fs.mkdirSync(path.join(dirA, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'annotations', `${sid}.pbtxt`), 'ann-v1');
    createSummaryDb(dirA, [{ id: sid, title: 'My Chat', appDataDir: 'accA' }]);

    // 目标账号已有另一条摘要记录，不应被破坏
    createSummaryDb(dirB, [{ id: 'other-session', title: 'Other', appDataDir: 'accB' }]);

    const res = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res).toEqual({ ok: true, sessionId: sid });

    // 源文件保持不动
    expect(fs.readFileSync(path.join(dirA, 'conversations', `${sid}.db`), 'utf8')).toBe('db-v1');
    // 目标文件已复制
    expect(fs.readFileSync(path.join(dirB, 'conversations', `${sid}.db`), 'utf8')).toBe('db-v1');
    expect(fs.readFileSync(path.join(dirB, 'conversations', `${sid}.db-wal`), 'utf8')).toBe('wal-v1');
    expect(fs.readFileSync(path.join(dirB, 'conversations', `${sid}.db-shm`), 'utf8')).toBe('shm-v1');
    expect(fs.readFileSync(path.join(dirB, 'brain', sid, 'scratch', 'note.txt'), 'utf8')).toBe('hello');
    expect(fs.readFileSync(path.join(dirB, 'annotations', `${sid}.pbtxt`), 'utf8')).toBe('ann-v1');

    // conversation_summaries.db 已同步且改写 app_data_dir
    const dbB = new DatabaseSync(path.join(dirB, 'conversation_summaries.db'), { readOnly: true });
    const rows = dbB.prepare('SELECT conversation_id, title, app_data_dir FROM conversation_summaries ORDER BY conversation_id').all();
    dbB.close();
    expect(rows).toEqual([
      { conversation_id: sid, title: 'My Chat', app_data_dir: 'accB' },
      { conversation_id: 'other-session', title: 'Other', app_data_dir: 'accB' },
    ]);
  });

  it('overwrites existing target files and removes stale target WAL/SHM when source has none', async () => {
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const dirA = path.join(root, 'accA');
    const dirB = path.join(root, 'accB');

    fs.mkdirSync(path.join(dirA, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'conversations', `${sid}.db`), 'db-latest');
    fs.mkdirSync(path.join(dirB, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(dirB, 'conversations', `${sid}.db`), 'db-old');
    fs.writeFileSync(path.join(dirB, 'conversations', `${sid}.db-wal`), 'stale-wal');
    fs.writeFileSync(path.join(dirB, 'conversations', `${sid}.db-shm`), 'stale-shm');

    const res = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(dirB, 'conversations', `${sid}.db`), 'utf8')).toBe('db-latest');
    expect(fs.existsSync(path.join(dirB, 'conversations', `${sid}.db-wal`))).toBe(false);
    expect(fs.existsSync(path.join(dirB, 'conversations', `${sid}.db-shm`))).toBe(false);
  });

  it('returns ok:false when source session is missing or IDs are invalid', async () => {
    const r1 = await migrateSession({ sessionId: 'missing-sid', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r1.ok).toBe(false);

    const r2 = await migrateSession({ sessionId: '../escape', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r2.ok).toBe(false);

    const r3 = await migrateSession({ sessionId: 'ok-sid', cwd: 'F:/Cosyee', fromAccountId: '../bad', toAccountId: 'accB' });
    expect(r3.ok).toBe(false);
  });

  it('虚拟机账号按独立根迁移，不碰本机账号根', async () => {
    const sid = '99999999-2222-3333-4444-555555555555';
    const iso = path.join(root, 'isolated');
    fs.mkdirSync(path.join(iso, 'accA', 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(iso, 'accA', 'conversations', `${sid}.db`), 'db');
    fs.mkdirSync(path.join(iso, 'accB'), { recursive: true });
    const o = { sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' };
    expect(await migrateSession(o)).toMatchObject({ ok: false });
    expect(await migrateSession({ ...o, root: iso })).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(iso, 'accB', 'conversations', `${sid}.db`), 'utf8')).toBe('db');
    expect(fs.existsSync(path.join(root, 'accB', 'conversations', `${sid}.db`))).toBe(false);
  });
});
