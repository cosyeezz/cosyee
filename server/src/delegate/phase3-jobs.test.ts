import { statSync, truncateSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RelationLookup } from './phase3-jobs-contract.js';
import { Phase3Jobs } from './phase3-jobs.js';

const t1 = { taskId: 'T1', attemptId: 'A1' };
const first = { ...t1, child: 'D1', requirement: 'one' };
const t2 = { ...first, taskId: 'T2', attemptId: 'A2', requirement: 'two' };
const relation: RelationLookup = id => {
  if (id === 'S1') return { kind: 'main' };
  if (id === 'D1') return { kind: 'delegate', parent: 'S1' };
  if (id === 'D2') return { kind: 'delegate', parent: 'D1' };
  if (id === 'user') return { kind: 'user' };
  return { kind: 'independent' };
};
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
let db: import('node:sqlite').DatabaseSync, jobs: Phase3Jobs, file: string;
function open() {
  db = new DatabaseSync(file);
  jobs = new Phase3Jobs(db, relation, {
    message: id => ['m1','m2'].includes(id) ? t1 : undefined,
    legacy: (conversation, tool) => conversation === 'C' && (tool === 'U' || tool === 'U2')
      ? { parent:'S1', resultId:tool === 'U' ? 'R' : 'R2', ...(tool === 'U' ? first : t2) } : undefined,
  });
}
beforeEach(() => { file = join(tmpdir(), `cosyee-${randomUUID()}.sqlite`); open(); });
afterEach(() => db.close());

it('enables foreign keys even when the fixture connection disabled them', () => {
  db.exec('PRAGMA foreign_keys=OFF');
  new Phase3Jobs(db, relation);
  expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
  expect(() => db.exec("INSERT INTO deliveries VALUES('missing','S1',0,1)")).toThrow(/FOREIGN KEY/);
});

it('rejects a connection when an open transaction prevents enabling foreign keys', () => {
  db.exec('PRAGMA foreign_keys=OFF; BEGIN');
  try {
    expect(() => new Phase3Jobs(db, relation)).toThrow(/foreign_keys/);
  } finally { db.exec('ROLLBACK'); }
});

it('explicit correction, retry and new task; stale finish/cancel never targets the current child implicitly', () => {
  jobs.start('S1', first);
  jobs.correct('S1', t1, 'fix');
  jobs.turn(t1, 'r1', []);
  jobs.turn(t1, 'r2', ['m1', 'm2']);
  expect(() => jobs.start('S1', t2)).toThrow();
  jobs.finish(t1, { state: 'error' });
  jobs.retry('S1', t1, 'A3');
  const retry = { ...t1, attemptId: 'A3' };
  expect(() => jobs.cancel('S1', t1)).toThrow();
  jobs.finish(retry, { state: 'done', resultId: 'R', text: 'ok' });
  jobs.start('S1', t2);
  expect(() => jobs.finish(retry, { state: 'error' })).toThrow();
  expect(() => jobs.cancel('S1', retry)).toThrow();
  expect(() => jobs.retry('S1', retry, 'A4')).toThrow();
  expect(jobs.view('S1', t2)).toMatchObject({ state: 'running', cancelled: false, requirement: 'two' });
  expect(jobs.view('user', t1)).toMatchObject({ state: 'error', corrections: ['fix'], turns: 2 });
});

it('cancel is a request, partial output is atomic, paged, separate from delivery and acceptance across restart', () => {
  jobs.start('S1', first);
  jobs.cancel('S1', t1);
  expect(jobs.view('S1', t1)).toMatchObject({ state: 'running', cancelled: true });
  expect(() => jobs.read('S1', 'R')).toThrow();
  const text = 'a'.repeat(19999) + '🙂tail';
  jobs.finish(t1, { state: 'cancelled', partialRef: 'part', resultId: 'R', text });
  expect(jobs.notice('S1', 'R')).toMatchObject({ delivered: false, unread: true, accepted: false });
  jobs.delivered('S1', 'R');
  db.close(); open();
  expect(jobs.view('user', t1)).toMatchObject({ partialRef: 'part' });
  expect(jobs.read('user', 'R', 19999).text).toBe('🙂tail');
  expect(jobs.read('S1', 'R')).toEqual({ text: 'a'.repeat(19999), next: 19999 });
  for (const offset of [-1, 0.5, text.length, 20000]) expect(() => jobs.read('S1', 'R', offset)).toThrow();
  expect(jobs.notice('S1', 'R')).toMatchObject({ delivered: true, unread: true });
  jobs.accept('S1', 'R');
  expect(jobs.notice('S1', 'R')).toMatchObject({ accepted: true, unread: true });
  expect(jobs.read('S1', 'R', 19999)).toEqual({ text: '🙂tail', next: null });
  expect(jobs.notice('S1', 'R').unread).toBe(false);
});

it('denies grandchildren, independent bypass, user writes and revoked access', () => {
  for (const [actor, child] of [['D1', 'D2'], ['S1', 'X'], ['X', 'D1'], ['user', 'D1']]) {
    expect(() => jobs.start(actor, { ...first, child })).toThrow();
  }
  jobs.start('S1', first);
  expect(() => jobs.cancel('user', t1)).toThrow();
  jobs.finish(t1, { state: 'done', resultId: 'R', text: 'x' });
  expect(() => jobs.accept('user', 'R')).toThrow();
  expect(() => jobs.read('X', 'R')).toThrow();
  expect(() => new Phase3Jobs(db, () => undefined).read('S1', 'R')).toThrow();
});

it('result collision rolls back terminal transition and notification', () => {
  jobs.start('S1', first);
  jobs.finish(t1, { state: 'done', resultId: 'R', text: 'x' });
  jobs.start('S1', t2);
  expect(() => jobs.finish(t2, { state: 'done', resultId: 'R', text: 'y' })).toThrow();
  expect(jobs.view('S1', t2).state).toBe('running');
  expect(jobs.read('S1', 'R').text).toBe('x');
});

it('terminal first, then a late immutable file and lightweight notification after restart', () => {
  jobs.start('S1', { ...first, description: 'short' });
  const text = '🙂'.repeat(600000);
  expect(() => jobs.saveResult(t1, 'R', text)).toThrow();
  jobs.finish(t1, { state: 'error', error: 'failed', partialRef: 'part' });
  db.close(); open();
  jobs.start('S1', t2);
  jobs.saveResult(t1, 'R', text);
  expect(jobs.view('S1', t2).state).toBe('running');
  expect(jobs.notification('S1', 'R')).toEqual({ ...t1, status: 'error', description: 'short', error: 'failed', resultId: 'R' });
  expect(() => jobs.notification('X', 'R')).toThrow();
  const row = db.prepare('SELECT * FROM results').get()!;
  expect(row).not.toHaveProperty('body');
  const path = join(tmpdir(), String(row.file_ref));
  expect(statSync(path).size).toBe(text.length * 2);
  db.close(); open();
  expect(jobs.read('S1', 'R', 20000).text).toBe(text.slice(20000, 40000));
  truncateSync(path, 2);
  expect(() => jobs.read('S1', 'R', text.length - 2)).toThrow();
  expect(jobs.notice('S1', 'R').unread).toBe(true);
});

it('failed delivery insertion rolls back only the new file and permits retry', () => {
  jobs.start('S1', first);
  jobs.finish(t1, { state: 'done', resultId: 'R', text: 'original' });
  jobs.start('S1', t2);
  jobs.finish(t2, { state: 'done' });
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'fault'); END`);
  expect(() => jobs.saveResult(t2, 'R2', 'new')).toThrow(/fault/);
  expect(jobs.view('S1', t2).resultId).toBeNull();
  db.exec('DROP TRIGGER fail');
  jobs.saveResult(t2, 'R2', 'new');
  db.close(); open();
  expect(jobs.read('S1', 'R').text).toBe('original');
  expect(jobs.read('S1', 'R2').text).toBe('new');
});

it('append identity survives restart, rejects conflicting reuse and never replays a correction', () => {
  jobs.start('S1', first);
  expect(jobs.append('S1', t1, 'm', 'fix')).toBe('recorded');
  db.close(); open();
  expect(jobs.append('S1', t1, 'm', 'fix')).toBe('duplicate');
  expect(() => jobs.append('S1', t1, 'm', 'other')).toThrow();
  expect(jobs.view('S1', t1).corrections).toEqual(['fix']);
  jobs.finish(t1, { state: 'done' });
  jobs.start('S1', t2);
  expect(() => jobs.append('S1', t2, 'm', 'fix')).toThrow();
  expect(() => jobs.append('user', t2, 'new', 'fix')).toThrow();
  expect(jobs.view('S1', t2).corrections).toEqual([]);
});

it('refuses legacy turns with missing ownership rather than silently reusing messages', () => {
  jobs.start('S1', first);
  jobs.turn(first, 'empty', []);
  new Phase3Jobs(db, relation);
  db.prepare('INSERT INTO turn_refs VALUES(?,?,?)').run('A1', 'legacy', '["m1"]');
  expect(() => new Phase3Jobs(db, relation)).toThrow(/ownership/);
  expect(db.prepare('SELECT count(*) n FROM turn_messages').get()?.n).toBe(0);
});

it('leaves the legacy schema unchanged when ownership is missing', () => {
  jobs.start('S1', first);
  db.exec('DROP TABLE turn_messages');
  db.prepare('INSERT INTO turn_refs VALUES(?,?,?)').run('A1', 'legacy', '["m1"]');
  db.close();
  db = new DatabaseSync(file);
  const schema = () => db.prepare('SELECT * FROM sqlite_schema ORDER BY type,name').all();
  const before = schema();
  expect(before.some(row => row.name === 'turn_messages')).toBe(false);
  expect(() => new Phase3Jobs(db, relation)).toThrow(/ownership/);
  expect(schema()).toEqual(before);
  expect(db.prepare('SELECT messages FROM turn_refs').get()?.messages).toBe('["m1"]');
});

it('rolls back a mixed turn referencing another attempt even after restart', () => {
  jobs.start('S1', first);
  jobs.append('S1', first, 'M', 'fix');
  jobs.finish(first, { state:'done' });
  db.close(); open();
  jobs.start('S1', t2);
  jobs.append('S1', t2, 'N', 'next');
  expect(() => jobs.turn(t2, 'r2', ['N','M'])).toThrow();
  expect(() => jobs.turn(t2, 'r2', ['m1'])).toThrow();
  expect(jobs.view('S1', t2).turns).toBe(0);
  jobs.turn(t2, 'r2', ['N']);
});

it('accepts exact turn replay only and reserves trusted non-append messages', () => {
  jobs.start('S1', first);
  jobs.append('S1', first, 'M', 'fix');
  jobs.turn(first, 'r', ['M','m1']);
  db.close(); open();
  jobs.turn(first, 'r', ['M','m1']);
  expect(() => jobs.turn(first, 'r', ['m1','M'])).toThrow();
  for (const ids of [['M'], ['m1'], ['m2','m2'], ['unknown'], [' ']]) {
    expect(() => jobs.turn(first, 'other', ids)).toThrow();
  }
  expect(() => jobs.append('S1', first, 'm1', 'late')).toThrow();
  expect(jobs.view('S1', first)).toMatchObject({ turns:1, corrections:['fix'] });
});

it('rejects internally consistent legacy records without a trusted target before reading', async () => {
  const ids = { conversationId:'C', toolUseId:'U' };
  const old = { job:{ ...ids,description:'one' }, notification:{ ...ids,resultId:'R',result:'x',status:'done' as const },
    delivered:false, unread:true, truncated:false, readResult:async () => { throw Error('unexpected read'); } };
  await expect(jobs.restore('S1', t2, old)).rejects.toThrow(/mapping/);
  await expect(new Phase3Jobs(db, relation).restore('S1', first, old)).rejects.toThrow(/mapping/);
  expect(() => jobs.view('S1', t2)).toThrow();
  let mapped = true;
  const importer = new Phase3Jobs(db, relation, { legacy: () => mapped ? { parent:'S1', resultId:'R', ...first } : undefined });
  await expect(importer.restore('S1', first, { ...old, readResult:async () => { mapped = false; return 'full'; } })).rejects.toThrow(/mapping/);
  expect(() => jobs.view('S1', first)).toThrow();
});

it('rejects a substituted result id before reading and preserves the other result unread', async () => {
  jobs.start('S1', t2);
  jobs.finish(t2, { state:'done', resultId:'R2', text:'other' });
  const ids = { conversationId:'C', toolUseId:'U' };
  let reads = 0;
  await expect(jobs.restore('S1', first, {
    job:{ ...ids, description:'one' }, notification:{ ...ids, resultId:'R2', result:'preview', status:'done' },
    delivered:false, unread:true, truncated:true,
    readResult:async id => { reads++; return jobs.read('S1', id).text; },
  })).rejects.toThrow(/mapping/);
  expect(reads).toBe(0);
  expect(jobs.notice('S1', 'R2').unread).toBe(true);
  expect(() => jobs.view('S1', first)).toThrow();
});

it('rechecks the trusted result id after the async read before importing', async () => {
  const ids = { conversationId:'C', toolUseId:'U' };
  let resultId = 'R';
  const importer = new Phase3Jobs(db, relation, { legacy: () => ({ parent:'S1', ...first, resultId }) });
  await expect(importer.restore('S1', first, {
    job:{ ...ids, description:'one' }, notification:{ ...ids, resultId:'R', result:'preview', status:'done' },
    delivered:false, unread:true, truncated:true,
    readResult:async () => { resultId = 'R2'; return 'full'; },
  })).rejects.toThrow(/mapping/);
  expect(resultId).toBe('R2');
  expect(() => jobs.view('S1', first)).toThrow();
  expect(() => jobs.notice('S1', 'R')).toThrow();
});

it('legacy import never treats a saved preview as full; fallback only for intact inline data', async () => {
  const ids = { conversationId: 'C', toolUseId: 'U' };
  const old = { job: { ...ids, description: 'one' }, notification: { ...ids, resultId: 'R', result: 'preview', status: 'stopped' as const }, delivered: true, unread: true, truncated: true, readResult: async () => null };
  await expect(jobs.restore('S1', first, old)).rejects.toThrow();
  await jobs.restore('S1', first, { ...old, readResult: async () => 'full' });
  expect(jobs.view('S1', t1).state).toBe('cancelled');
  expect(jobs.notice('S1', 'R')).toMatchObject({ delivered: true, unread: true });
  expect(jobs.read('S1', 'R').text).toBe('full');
  await jobs.restore('S1', t2, { ...old, job: { ...old.job, toolUseId:'U2' }, truncated: false, notification: { ...old.notification, toolUseId:'U2', resultId: 'R2', result: 'inline' } });
  expect(jobs.read('S1', 'R2').text).toBe('inline');
});

it('keeps the last page unread for recovery even if the import is abandoned', () => {
  jobs.start('S1', first);
  jobs.finish(first, {state:'done',resultId:'R',text:'full'});
  expect(jobs.peek('S1','R')).toEqual({text:'full',next:null});
  expect(jobs.notice('S1','R').unread).toBe(true);
  expect(jobs.read('S1','R').text).toBe('full');
  expect(jobs.notice('S1','R').unread).toBe(false);
});
