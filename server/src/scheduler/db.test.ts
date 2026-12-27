import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { OUTPUT_LIMIT, SqliteSchedulerPersist, outputTail, type StoredRun, type StoredTask } from './db.js';
import { baseSpec } from './fixtures.js';

const dirs: string[] = [];
const dbs: SqliteSchedulerPersist[] = [];
function open(file?: string): SqliteSchedulerPersist {
  const db = new SqliteSchedulerPersist(file ?? ':memory:');
  dbs.push(db);
  return db;
}
afterEach(() => {
  for (const db of dbs.splice(0)) try { db.close(); } catch { /* 已关闭 */ }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function task(id: string, createdAt = 1): StoredTask {
  return { id, spec: baseSpec({ name: id }), createdAt, updatedAt: createdAt,
    state: { nextAt: 5000, runCount: 0, consecutiveFailures: 0 } };
}
function run(id: string, taskId: string, startedAt: number, extra: Partial<StoredRun> = {}): StoredRun {
  return { id, taskId, startedAt, status: 'ok', ...extra };
}
function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sched-db-'));
  dirs.push(dir);
  return path.join(dir, 'scheduler.sqlite');
}
const sqlite = () => createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

describe('SqliteSchedulerPersist', () => {
  it('旧 Kiro 任务读出后不带强度，可再次校验并派发', () => {
    const db = open();
    const old = task('kiro');
    const payload = { kind: 'agent', prompt: 'p', cwd: '/w', backend: 'kirocli', session: 'reuse', sessionId: 's' } as const;
    old.spec.payload = { ...payload, effort: 'high' };
    db.saveTask(old);
    expect(db.task('kiro')?.spec.payload).toEqual(payload);
    expect(db.tasks()[0].spec.payload).toEqual(payload);
  });

  it('建表：三张表与索引存在', () => {
    const file = tmpFile();
    open(file).close();
    const raw = new (sqlite().DatabaseSync)(file);
    const names = raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all().map((r) => String(r.name));
    expect(names).toEqual(expect.arrayContaining(['schedule_task', 'schedule_run', 'schedule_internal', 'schedule_run_task_started']));
    expect(Number(raw.prepare('PRAGMA user_version').get()?.user_version)).toBe(1);
    raw.close();
  });

  it('补列：旧版 schedule_run 缺列时自动 ALTER 补齐，旧数据保留', () => {
    const file = tmpFile();
    const old = new (sqlite().DatabaseSync)(file);
    old.exec('CREATE TABLE schedule_run (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL)');
    old.exec("INSERT INTO schedule_run VALUES ('r0', 't0', 10, 20, 'ok')");
    old.close();
    const db = open(file);
    const rows = db.runs('t0');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'r0', status: 'ok', startedAt: 10, endedAt: 20 });
    db.saveRun(run('r1', 't0', 30, { summary: 's', output: 'o', changed: true, fingerprint: 'f', machine: 'm', sessionId: 'sid' }));
    expect(db.run('r1')).toMatchObject({ summary: 's', output: 'o', changed: true, fingerprint: 'f', machine: 'm', sessionId: 'sid' });
  });

  it('任务读写：保存、更新、按创建时间倒序、删除并级联运行记录', () => {
    const db = open();
    db.saveTask(task('a', 1));
    db.saveTask(task('b', 2));
    expect(db.tasks().map((t) => t.id)).toEqual(['b', 'a']);
    const a = db.task('a')!;
    expect(a.state.nextAt).toBe(5000);
    a.spec.name = '改名';
    a.state.nextAt = 9000;
    a.updatedAt = 7;
    db.saveTask(a);
    expect(db.task('a')).toMatchObject({ createdAt: 1, updatedAt: 7, spec: { name: '改名' }, state: { nextAt: 9000 } });
    db.saveRun(run('r', 'a', 1));
    db.deleteTask('a');
    expect(db.task('a')).toBeUndefined();
    expect(db.runs('a')).toEqual([]);
  });

  it('运行记录：meta 字段往返，pending/active 查询', () => {
    const db = open();
    db.saveRun(run('r1', 't', 1, { status: 'running', deadline: 99, taskRevision: 3 }));
    db.saveRun(run('r2', 't', 2, { status: 'pending_remote' }));
    db.saveRun(run('r3', 't', 3));
    expect(db.run('r1')).toMatchObject({ deadline: 99, taskRevision: 3, status: 'running' });
    expect(db.activeRuns().map((r) => r.id).sort()).toEqual(['r1', 'r2']);
    expect(db.pendingRun('t')).toBeDefined();
    expect(db.pendingRun('other')).toBeUndefined();
    db.saveRun(run('r1', 't', 1, { status: 'ok', endedAt: 5 }));
    expect(db.run('r1')).toMatchObject({ status: 'ok', endedAt: 5 });
    expect(db.run('r1')!.deadline).toBeUndefined();
  });

  it('运行记录只保留最近 50 条，进行中的不被清理', () => {
    const db = open();
    db.saveRun(run('active', 't', 0, { status: 'running' }));
    for (let i = 1; i <= 60; i++) db.saveRun(run('r' + i, 't', i));
    const rows = db.runs('t', 100);
    expect(rows.some((r) => r.id === 'active')).toBe(true);
    expect(rows[0]!.id).toBe('r60');
    expect(rows.some((r) => r.id === 'r1')).toBe(false);
    expect(rows.length).toBeLessThanOrEqual(51);
  });

  it('输出按 64KB 尾部截断且不切断 UTF-8 字符', () => {
    const db = open();
    db.saveRun(run('r', 't', 1, { output: '头' + '汉'.repeat(40_000) }));
    const stored = db.run('r')!.output!;
    expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(OUTPUT_LIMIT);
    expect(stored).not.toContain('�');
    expect(stored.endsWith('汉')).toBe(true);
    expect(outputTail('abc', 10)).toBe('abc');
  });

  it('内部任务状态：暂停与 nextAt；user: 前缀写回任务表', () => {
    const db = open();
    db.savePaused('x', true);
    db.saveNextAt('x', 123);
    db.savePaused('y', false);
    const loaded = db.load();
    expect([...loaded.paused]).toEqual(['x']);
    expect(loaded.nextAt.get('x')).toBe(123);
    db.saveTask(task('u'));
    db.saveNextAt('user:u', 777);
    expect(db.task('u')!.state.nextAt).toBe(777);
    expect(db.load().nextAt.has('user:u')).toBe(false);
  });

  it('未发送的远端结果：已结束且带 remotePeer', () => {
    const db = open();
    db.saveRun(run('a', 'remote:p', 1, { endedAt: 2, remotePeer: 'p' }));
    db.saveRun(run('b', 'remote:p', 1, { status: 'running', remotePeer: 'p' }));
    db.saveRun(run('c', 't', 1, { endedAt: 2 }));
    expect(db.unsentRemoteResults().map((r) => r.id)).toEqual(['a']);
  });
});
