import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DelegateNotification } from '@cosyee/shared';
import type { DelegateBackend } from './backend.js';
import { DelegateJobs } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import { type DelegateIdRecord, DelegateRecorder, type PersistedJobs } from './recordFixture.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const SRC = '11111111-1111-4111-8111-111111111111';
const FORK = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const DLG = `dlg_${'a'.repeat(24)}`;
const RES = `res_${'a'.repeat(32)}`;
const RES2 = `res_${'b'.repeat(32)}`;
const AGY = '44444444-4444-4444-8444-444444444444';
const idRec: DelegateIdRecord = { backend: 'fake', sessionId: 's1', agent: 'general-purpose', cwd: '/work', createdAt: 1 };
const empty: PersistedJobs = { jobs: [], pendingNotifications: [] };

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dstore-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  await DelegateRecorder.closeAll();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

const open = () => new DelegateRecorder(dir, undefined, { forkSrcOf: id => (id === FORK ? SRC : null) });
const notice = (resultId: string, conversationId = DLG): DelegateNotification =>
  ({ conversationId, toolUseId: 'toolu_1', status: 'done', description: 'd', resultId, result: '开头' });
const job = (conversationId: string): PersistedJobs['jobs'][number] =>
  ({ conversationId, toolUseId: 'toolu_1', description: 'd', agent: 'general-purpose', background: true, state: 'done', startedAt: 1, endedAt: 2 });
const result = (id: string, text: string) => ({ results: [{ id, conversationId: DLG, text }] });

/** main 留下的目录：任务、索引、过程、结果、会话映射 */
function legacy() {
  const write = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  write(`${SRC}/jobs.json`, JSON.stringify({ jobs: [job(DLG), { ...job(AGY), toolUseId: 'toolu_2' }], pendingNotifications: [notice(RES)] }));
  write(`${SRC}/toolu_1.jsonl`, `${JSON.stringify({ type: 'user', message: { content: '旧过程' } })}\n`);
  write(`results/${RES}.txt`, '旧结果全文');
  write(`results/${RES2}.txt`, '没有归属的旧结果');
  write(`ids/${DLG}.json`, JSON.stringify(idRec));
}

/** 除新库外每个文件的内容摘要和修改时间 */
function fingerprint(): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && !e.name.startsWith('delegates-v2.sqlite'))
    .map(e => {
      const file = path.join(e.parentPath, e.name);
      return `${path.relative(dir, file)} ${fs.statSync(file).mtimeMs} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
    }).sort();
}

it('旧目录：读取、改写任务、删除会话之后逐字节不变', async () => {
  legacy();
  const before = fingerprint();
  const rec = open();
  const ports = rec.ports(SRC);
  expect(ports.persist.load()!.jobs).toHaveLength(2);
  expect(await rec.readIndex(SRC)).toHaveLength(2);
  expect(await rec.listUsage(SRC)).toEqual([]);
  await ports.persist.save(empty, result(`res_${'c'.repeat(32)}`, '新结果'));
  await ports.ids.saveId(DLG, { ...idRec, sessionId: 's2' });
  await rec.deleteSession(SRC);
  expect(rec.readJobs(SRC)).toBeNull();
  expect(rec.listJobSessions()).toEqual([]);
  await rec.close();
  expect(open().readJobs(SRC)).toBeNull();
  expect(fingerprint()).toEqual(before);
});

it('旧结果和旧会话：本会话与分支可读，他人和查不到归属的读不到', async () => {
  legacy();
  const rec = open();
  for (const id of [SRC, FORK]) {
    const { results, ids } = rec.ports(id);
    expect(await results.readResult(RES)).toBe('旧结果全文');
    expect(await results.readResult(RES2)).toBeNull();
    expect(await ids.readId(DLG)).toMatchObject({ backend: 'fake', sessionId: 's1' });
    expect(await ids.readId(AGY)).toMatchObject({ backend: 'agy', sessionId: AGY });
  }
  const other = rec.ports(OTHER);
  expect(await other.results.readResult(RES)).toBeNull();
  expect(await other.ids.readId(DLG)).toBeNull();
  expect(await other.ids.readId(AGY)).toBeNull();
});

it('分支只往上读：来源读不到分支的新结果；删掉来源后分支仍可读', async () => {
  legacy();
  const rec = open();
  const src = rec.ports(SRC), fork = rec.ports(FORK);
  await src.persist.save({ jobs: [], pendingNotifications: [notice(RES)] }, result(`res_${'c'.repeat(32)}`, '来源新结果'));
  await fork.persist.save(empty, result(RES2, '分支结果'));
  expect(await fork.results.readResult(RES2)).toBe('分支结果');
  expect(await src.results.readResult(RES2)).toBeNull();
  await rec.deleteSession(SRC);
  expect(await fork.results.readResult(`res_${'c'.repeat(32)}`)).toBe('来源新结果');
  expect(await fork.results.readResult(RES)).toBe('旧结果全文');
});

it('没加载过就删掉来源：旧结果的归属先导入，分支仍可读', async () => {
  legacy();
  const rec = open();
  await rec.deleteSession(SRC);
  expect(await rec.ports(FORK).results.readResult(RES)).toBe('旧结果全文');
  expect(await rec.ports(OTHER).results.readResult(RES)).toBeNull();
});

it('分支来源成环时不死循环', async () => {
  const rec = new DelegateRecorder(dir, undefined, { forkSrcOf: id => (id === FORK ? SRC : FORK) });
  await rec.ports(SRC).persist.save(empty, result(RES, 'x'));
  expect(await rec.ports(FORK).results.readResult(RES)).toBe('x');
  expect(await rec.ports(FORK).results.readResult(RES2)).toBeNull();
});

it('交接：只授权带过去的那几条，来源删除后目标仍可读', async () => {
  const rec = open();
  const src = rec.ports(SRC), target = rec.ports(OTHER);
  await src.ids.saveId(DLG, idRec);
  await src.persist.save(empty, result(RES, '带过去的'));
  await src.persist.save(empty, result(RES2, '没带的'));
  expect(await target.results.readResult(RES)).toBeNull();
  await src.persist.save(empty, { handoff: { target: OTHER, notices: [notice(RES)] } });
  await rec.deleteSession(SRC);
  expect(await target.results.readResult(RES)).toBe('带过去的');
  expect(await target.ids.readId(DLG)).toMatchObject({ sessionId: 's1' });
  expect(await target.results.readResult(RES2)).toBeNull();
});

it('过期清理：30 天前的结果、会话和授权一起清掉', async () => {
  const day = 86_400_000;
  const old = new DelegateRecorder(dir, undefined, { now: () => 0 });
  await old.saveId(DLG, idRec, SRC);
  await old.saveJobs(SRC, empty, { ...result(RES, '旧'), handoff: { target: OTHER, notices: [notice(RES)] } });
  await old.close();
  const rec = new DelegateRecorder(dir, undefined, { now: () => 31 * day });
  for (const id of [SRC, OTHER]) {
    expect(await rec.ports(id).results.readResult(RES)).toBeNull();
    expect(await rec.ports(id).ids.readId(DLG)).toBeNull();
  }
});

it('删除会话只删新版本自己建的过程目录', async () => {
  legacy();
  const rec = open();
  const event = { type: 'user', parent_tool_use_id: 'toolu_9', message: { content: 'x' } };
  for (const id of [SRC, OTHER]) {
    rec.write(id, [event]);
    expect(await rec.read(id, 'toolu_9')).toHaveLength(1);
    await rec.deleteSession(id);
    expect(await rec.read(id, 'toolu_9')).toBeNull();
  }
  expect(fs.existsSync(path.join(dir, OTHER))).toBe(false);
  expect(fs.readdirSync(path.join(dir, SRC)).sort()).toEqual(['jobs.json', 'toolu_1.jsonl', 'toolu_9.jsonl']);
});

/** 真任务表加真库，后端立即回一段长结果 */
function start(rec: DelegateRecorder, id: string) {
  const finished: DelegateNotification[] = [];
  const text = '长'.repeat(20_000);
  const backend: DelegateBackend = { id: 'fake', label: 'Fake', available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => ({ stopReason: 'end_turn', response: text, sessionId: 's1', toolCalls: 0 }) };
  const ctx: DelegateCtx = { cwd: '/work', backend, agents: { configDir: '', cwd: '', disabled: [] } };
  const jobs = new DelegateJobs({ git: async () => { throw new Error('no git'); }, limiter: new WorkspaceLimiter(),
    onFinish: n => finished.push(n), ...rec.ports(id) });
  const call = (name: string, args: Record<string, unknown>) =>
    jobs.callTool(name, args, ctx, `toolu_${name}`, new AbortController().signal).then(r => JSON.stringify(r));
  const run = async () => {
    await call('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p', run_in_background: true });
    await expect.poll(() => finished.length, { timeout: 3000 }).toBe(1);
    await jobs.flushPersist();
    return finished[0]!;
  };
  return { jobs, call, run, text };
}

it('结果与通知同一事务：写失败两边都不留，下次变更一起补上', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const rec = open();
  const { jobs, run, text } = start(rec, SRC);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  // 结果先插入，随后插通知时报错，整个事务应回滚
  db.exec(`CREATE TRIGGER broken BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT,'磁盘故障'); END`);
  const n = await run();
  expect(db.prepare('SELECT count(*) AS n FROM results').get()!.n).toBe(0);
  expect(rec.readJobs(SRC)?.pendingNotifications ?? []).toEqual([]);
  expect(warn.mock.calls.filter(c => String(c[0]).includes('落盘失败'))).toHaveLength(1);

  db.exec('DROP TRIGGER broken');
  db.close();
  jobs.ackNotification(n);
  await jobs.flushPersist();
  expect(await rec.ports(SRC).results.readResult(n.resultId!)).toContain(text);
  expect(rec.readJobs(SRC)!.unreadNotifications).toMatchObject([{ resultId: n.resultId }]);
});

it('重启恢复：待送达通知只存开头，全文、续聊记录都能读回，别的会话凭编号读不到', async () => {
  const first = open();
  const n = await start(first, SRC).run();
  const saved = first.readJobs(SRC)!.pendingNotifications[0]!;
  expect(saved.resultId).toBe(n.resultId);
  expect(saved.result.length).toBeLessThan(n.result.length);
  await first.close();

  const rec = open();
  const next = start(rec, SRC);
  expect(next.jobs.pendingNotifications()).toMatchObject([{ n: { resultId: n.resultId } }]);
  expect(await next.call('delegate_result', { result_id: n.resultId })).not.toContain('Unknown');
  expect(await start(rec, FORK).call('delegate_result', { result_id: n.resultId })).not.toContain('Unknown');
  const other = start(rec, OTHER);
  expect(await other.call('delegate_result', { result_id: n.resultId })).toContain(`Unknown result_id ${n.resultId}`);
  expect(await other.call('delegate_send', { conversation_id: n.conversationId, message: 'hi' })).toContain(`Unknown conversation_id ${n.conversationId}`);
  expect(await other.call('delegate_send', { conversation_id: AGY, message: 'hi' })).toContain(`Unknown conversation_id ${AGY}`);
});
