import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DelegateNotification } from '@cosyee/shared';
import { Store } from '../engine/runtime/store.js';
import { DelegateJobs } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import { type DelegateIdRecord, DelegateRecorder, type PersistedJobs } from './recordFixture.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const SRC = '11111111-1111-4111-8111-111111111111';
const FORK = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const DLG = `dlg_${'a'.repeat(24)}`;
const TASK = `task_${'1'.repeat(32)}`;
const RES = `res_${'a'.repeat(32)}`;
const RES2 = `res_${'b'.repeat(32)}`;
const idRec: DelegateIdRecord = { backend: 'fake', sessionId: 's1', agent: 'general-purpose', cwd: '/work', createdAt: 1 };
const empty: PersistedJobs = { jobs: [], pendingNotifications: [] };
const notice = (resultId: string): DelegateNotification => ({ conversationId: DLG, taskId: TASK,
  toolUseId: 'toolu_1', status: 'done', description: 'd', resultId, result: '开头' });
const job: PersistedJobs['jobs'][number] = { conversationId: DLG, taskId: TASK, toolUseId: 'toolu_1',
  description: 'd', agent: 'general-purpose', background: true, state: 'done', startedAt: 1, endedAt: 2 };
const result = (id: string, text: string) => ({ results: [{ id, conversationId: DLG, text }] });
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dstore-')); });
afterEach(async () => {
  await DelegateRecorder.closeAll();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});
const open = () => new DelegateRecorder(dir, undefined, { forkSrcOf: id => (id === FORK ? SRC : null) });

it('读尽后切换分支来源，同号结果不能为先前取得的正文授权', async () => {
  let source = SRC;
  const rec = new DelegateRecorder(dir, undefined, { forkSrcOf: id => id === FORK ? source : null });
  await rec.saveJobs(SRC, empty, result(RES, '原来源私有正文'));
  await rec.saveJobs(OTHER, empty, result(RES, '新来源正文'));
  const ports = rec.ports(FORK);
  const read = ports.results.readResult;
  let change = false;
  ports.results.readResult = async id => {
    const body = await read(id);
    if (change) source = OTHER;
    return body;
  };
  const jobs = new DelegateJobs({ sessionId: FORK, ...ports });
  const ctx: DelegateCtx = { cwd: dir, agents: { configDir: dir, cwd: dir, disabled: [] }, backend: {
    id: 'fake', label: 'Fake', available: () => false, models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => { throw Error('不能执行'); },
  } };
  const fetch = () => jobs.callTool('AgentResult', { result_id: RES }, ctx, 'read', new AbortController().signal);
  expect(JSON.parse((await fetch()).content[0].text).body).toBe('原来源私有正文');
  change = true;
  const denied = await fetch();
  expect(denied.isError).toBe(true);
  expect(denied.content[0].text).not.toContain('原来源私有正文');
  expect(JSON.parse((await fetch()).content[0].text).body).toBe('新来源正文');
  jobs.beginClosing();
});

it.each(['error', 'stopped', 'done'] as const)('通知 %s：分页、重启和连续交接只在授权 EOF 完成原号', async status => {
  let rec = open();
  const completed: string[] = [];
  const complete = (s: string, id: string) => completed.push(`${s}:${id}`);
  const make = (sessionId: string) => new DelegateJobs({ sessionId, ...rec.ports(sessionId, complete) });
  const ctx: DelegateCtx = { cwd: dir, agents: { configDir: dir, cwd: dir, disabled: [] }, backend: {
    id: 'fake', label: 'Fake', available: () => false, models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => { throw Error('不能执行'); },
  } };
  const read = (jobs: DelegateJobs, offset = 0) => jobs.callTool('AgentResult', { result_id: RES, offset }, ctx, 'read', new AbortController().signal);
  await rec.saveJobs(SRC, { jobs: [], pendingNotifications: [{ ...notice(RES), status }] }, result(RES, 'a'.repeat(20001)));
  const source = make(SRC);
  expect((await read(source, 20000)).isError).toBe(true);
  expect(JSON.parse((await read(source)).content[0].text)).toMatchObject({ eof: false, offset: 20000 });
  expect(completed).toEqual([]);
  source.beginClosing();
  await rec.close();
  rec = open();
  const restored = make(SRC), next = make(FORK), last = make(OTHER);
  expect(restored.delegateStatus()).toContain('offset: 20000');
  restored.transferDelegates(next);
  next.transferDelegates(last);
  expect(restored.delegateStatus()).not.toContain(RES);
  expect(last.delegateStatus()).toContain('offset: 20000');
  expect(completed).toEqual([]);
  const n = last.pendingNotifications()[0]!.n;
  expect(JSON.parse((await read(last, 20000)).content[0].text).eof).toBe(true);
  expect(last.readBeforeAck(n)).toBe(true);
  last.ackNotification(n);
  expect(last.delegateStatus()).not.toContain(RES);
  expect(completed.sort()).toEqual([SRC, FORK, OTHER].map(s => `${s}:${RES}`));
  await read(last);
  rec.recoverResultReceipts(complete);
  expect(completed).toHaveLength(3);
  for (const jobs of [restored, next, last]) jobs.beginClosing();
});

it('委派 EOF 落盘后邮箱尚未提交，重开只补该回执，已读不复活', async () => {
  const rec = open();
  await rec.saveJobs(SRC, { ...empty, unreadNotifications: [notice(RES), notice(RES2)] }, result(RES, '全文'));
  await rec.saveJobs(SRC, { ...empty, unreadNotifications: [notice(RES2)] }, { readResults: [RES] });
  await rec.close();
  const restored = open();
  const mailbox = new Store(':memory:');
  try {
    for (const messageId of [RES, RES2]) mailbox.enqueue(SRC, {
      messageId, source: 'system', mode: 'queue', at: 1, content: [{ type: 'text', text: '委派通知' }],
    });
    const completed: string[] = [];
    const recover = () => restored.recoverResultReceipts((s, id) => {
      mailbox.receipts.lifecycle.complete(s, id);
      completed.push(`${s}:${id}`);
    });
    recover();
    recover();
    expect(completed).toEqual([`${SRC}:${RES}`]);
    expect(mailbox.receipts.lifecycle.state(SRC, RES)).toBe('completed');
    expect(mailbox.pending(SRC).map(n => n.messageId)).toEqual([RES2]);
    expect(restored.readJobs(SRC)?.unreadNotifications?.map(n => n.resultId)).toEqual([RES2]);
  } finally { mailbox.close(); }
});

it('空库不接受裸 UUID 作为委派会话编号', async () => {
  const rec = open();
  expect(rec.listJobSessions()).toEqual([]);
  expect(rec.readJobs(SRC)).toBeNull();
  expect(await rec.readIndex(SRC)).toEqual([]);
  expect(await rec.indexMtime(SRC)).toBe(0);
  await rec.saveId(FORK, idRec, SRC);
  for (const id of [SRC, FORK, OTHER]) {
    const ports = rec.ports(id);
    expect(await ports.ids.readId(DLG)).toBeNull();
    expect(await ports.ids.readId(FORK)).toBeNull();
    expect(await ports.results.readResult(RES)).toBeNull();
  }
});

it.each(['预存', '混用', '独占'])('删除会话只清理本库独占的过程目录：%s', async mode => {
  const rec = open();
  const folder = path.join(dir, SRC);
  if (mode === '预存') fs.mkdirSync(folder);
  rec.write(SRC, [{ type: 'user', parent_tool_use_id: 'toolu_1', message: { content: 'prompt' } }]);
  expect(await rec.read(SRC, 'toolu_1')).toHaveLength(1);
  const file = path.join(folder, 'toolu_1.jsonl');
  const before = fs.readFileSync(file, 'utf8');
  const extra = path.join(folder, 'other.json');
  if (mode === '混用') fs.writeFileSync(extra, 'keep');
  await rec.deleteSession(SRC);
  expect(await rec.read(SRC, 'toolu_1')).toBeNull();
  if (mode === '独占') expect(fs.existsSync(folder)).toBe(false);
  else expect(fs.readFileSync(file, 'utf8')).toBe(before);
  if (mode === '混用') expect(fs.readFileSync(extra, 'utf8')).toBe('keep');
});

it.each(['', 'task_bad', SRC, DLG])('无有效任务编号的任务和通知均拒绝入库：%s', async taskId => {
  const rec = open();
  await expect(rec.saveJobs(SRC, { ...empty, jobs: [{ ...job, taskId }] })).rejects.toThrow();
  await expect(rec.saveJobs(SRC, { ...empty, pendingNotifications: [{ ...notice(RES), taskId }] })).rejects.toThrow();
  expect(rec.readJobs(SRC)).toBeNull();
});

it('分支只往上读；来源删除后分支仍可读', async () => {
  const rec = open();
  const src = rec.ports(SRC), fork = rec.ports(FORK);
  await src.persist.save(empty, result(RES, '来源结果'));
  await fork.persist.save(empty, result(RES2, '分支结果'));
  expect(await fork.results.readResult(RES2)).toBe('分支结果');
  expect(await src.results.readResult(RES2)).toBeNull();
  await rec.deleteSession(SRC);
  expect(await fork.results.readResult(RES)).toBe('来源结果');
});

it('分支来源成环时不死循环', async () => {
  const rec = new DelegateRecorder(dir, undefined, { forkSrcOf: id => (id === FORK ? SRC : FORK) });
  await rec.ports(SRC).persist.save(empty, result(RES, 'x'));
  expect(await rec.ports(FORK).results.readResult(RES)).toBe('x');
  expect(await rec.ports(FORK).results.readResult(RES2)).toBeNull();
});

it('交接只授权对应结果和会话；空正文有效，缺正文不能授权', async () => {
  const rec = open();
  const src = rec.ports(SRC), target = rec.ports(OTHER);
  await src.ids.saveId(DLG, idRec);
  await src.persist.save(empty, result(RES, ''));
  await expect(src.persist.save(empty, { handoff: { target: OTHER, notices: [notice(RES), notice(RES2)] } })).rejects.toThrow();
  expect(await target.results.readResult(RES)).toBeNull();
  await src.persist.save(empty, result(RES2, '没带的'));
  await src.persist.save(empty, { handoff: { target: OTHER, notices: [notice(RES)] } });
  expect(src.persist.transferred(OTHER, [notice(RES)])).toBe(true);
  expect(src.persist.transferred(OTHER, [notice(RES2)])).toBe(false);
  expect(target.persist.canReadResult(RES, DLG)).toBe(true);
  expect(target.persist.canReadResult(RES2, DLG)).toBe(false);
  expect(target.persist.canReadResult(RES, `dlg_${'e'.repeat(24)}`)).toBe(false);
  expect(target.persist.hasResult(RES, DLG)).toBe(false);
  await rec.deleteSession(SRC);
  expect(await target.results.readResult(RES)).toBe('');
  expect(await target.ids.readId(DLG)).toMatchObject({ sessionId: 's1' });
  expect(await target.results.readResult(RES2)).toBeNull();
});

it.each(['本地', '授权', '移交'])('31 天后重开仍保护待投和未读，读尽后才过期：%s', async mode => {
  const old = new DelegateRecorder(dir, undefined, { now: () => 0 });
  const snapshot = { ...empty, pendingNotifications: [notice(RES)], unreadNotifications: [notice(RES2)] };
  const owner = mode === '本地' ? SRC : OTHER;
  await old.saveId(DLG, idRec, SRC);
  await old.saveJobs(SRC, mode === '授权' ? empty : snapshot, {
    results: [...result(RES, '待投').results, ...result(RES2, '未读').results],
    ...(mode === '授权' && { handoff: { target: OTHER, notices: [notice(RES), notice(RES2)] } }),
  });
  if (mode === '授权') await old.saveJobs(OTHER, snapshot);
  if (mode === '移交') old.ports(SRC).persist.transfer(OTHER, snapshot);
  await old.close();
  const reopen = () => new DelegateRecorder(dir, undefined, { now: () => 31 * 86_400_000 });
  const rec = reopen();
  const target = rec.ports(owner);
  expect(await target.results.readResult(RES)).toBe('待投');
  expect(await target.results.readResult(RES2)).toBe('未读');
  expect(await target.ids.readId(DLG)).toMatchObject(idRec);
  expect(await rec.ports(FORK).results.readResult(RES)).toBeNull();
  expect(await rec.ports(FORK).results.readResult(RES2)).toBeNull();
  expect(await rec.ports(FORK).ids.readId(DLG)).toBeNull();
  await target.persist.save({ ...empty, unreadNotifications: [notice(RES)] });
  await rec.close();
  const partial = reopen();
  expect(await partial.ports(owner).results.readResult(RES)).toBe('待投');
  expect(await partial.ports(SRC).results.readResult(RES2)).toBeNull();
  await partial.saveJobs(owner, empty);
  await partial.close();
  const done = reopen();
  expect(await done.ports(SRC).results.readResult(RES)).toBeNull();
  expect(await done.ports(owner).ids.readId(DLG)).toBeNull();
  const db = new DatabaseSync(path.join(dir, 'delegates-v3.sqlite'));
  try { expect(db.prepare('SELECT count(*) AS n FROM grants').get()!.n).toBe(0); }
  finally { db.close(); }
});

it('过期清理：30 天前的结果、会话和授权一起清掉', async () => {
  const old = new DelegateRecorder(dir, undefined, { now: () => 0 });
  await old.saveId(DLG, idRec, SRC);
  await old.saveJobs(SRC, empty, { ...result(RES, '旧'), handoff: { target: OTHER, notices: [notice(RES)] } });
  await old.close();
  const rec = new DelegateRecorder(dir, undefined, { now: () => 31 * 86_400_000 });
  for (const id of [SRC, OTHER]) {
    expect(await rec.ports(id).results.readResult(RES)).toBeNull();
    expect(await rec.ports(id).ids.readId(DLG)).toBeNull();
  }
});

it('换号回队与重建会话出队同事务：任一轮写队列失败，重开仍是上一对绑定和队列', async () => {
  let rec = open();
  const running = { ...job, state: 'running' as const, endedAt: undefined, prompt: '原任务' };
  const sent = { ...empty, jobs: [running] };
  const queued = { ...empty, jobs: [{ ...running, followUps: [{ text: '追加', steer: true, visible: true }] }] };
  const reset = { ...idRec, sessionId: undefined, accountId: 'newacct' };
  const rebuilt = { ...reset, sessionId: 's2' };
  const save = (record: DelegateIdRecord, data: PersistedJobs) => rec.ports(SRC).persist.save(data, {
    bindings: [{ id: DLG, record }],
  });
  const reopen = async (record: DelegateIdRecord, data: PersistedJobs) => {
    await rec.close();
    rec = open();
    expect(await rec.ports(SRC).ids.readId(DLG)).toEqual(record);
    expect(rec.readJobs(SRC)).toEqual(data);
  };
  expect(rec.ports(SRC).persist.atomicBindings).toBe(true);
  await save(idRec, sent);
  for (const [before, prev, after, next] of [[idRec, sent, reset, queued], [reset, queued, rebuilt, sent]] as const) {
    const db = new DatabaseSync(path.join(dir, 'delegates-v3.sqlite'));
    try {
      db.exec(`CREATE TRIGGER broken AFTER UPDATE ON jobs BEGIN SELECT RAISE(ABORT,'队列写失败'); END`);
      await expect(save(after, next)).rejects.toThrow('队列写失败');
      db.exec('DROP TRIGGER broken');
    } finally { db.close(); }
    await reopen(before, prev);
    await save(after, next);
    await reopen(after, next);
  }
});

it('结果与通知同一事务：写失败两边都不留，重试后整批可读', async () => {
  const rec = open();
  const db = new DatabaseSync(path.join(dir, 'delegates-v3.sqlite'));
  const snapshot = { jobs: [job], pendingNotifications: [notice(RES)] };
  try {
    db.exec(`CREATE TRIGGER broken BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT,'磁盘故障'); END`);
    await expect(rec.saveJobs(SRC, snapshot, result(RES, '全文'))).rejects.toThrow('磁盘故障');
    expect(db.prepare('SELECT count(*) AS n FROM results').get()!.n).toBe(0);
    expect(rec.readJobs(SRC)).toBeNull();
    db.exec('DROP TRIGGER broken');
    await rec.saveJobs(SRC, snapshot, result(RES, '全文'));
    expect(rec.readJobs(SRC)).toEqual(snapshot);
    expect(await rec.ports(SRC).results.readResult(RES)).toBe('全文');
  } finally { db.close(); }
});

it('重启保留任务、结果、分页偏移；只在读完时清除未读', async () => {
  const text = '长'.repeat(20_000);
  const ctx: DelegateCtx = { cwd: '/work', agents: { configDir: '', cwd: '', disabled: [] }, backend: {
    id: 'fake', label: 'Fake', available: () => true, models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => ({ stopReason: 'end_turn', response: text, sessionId: 's1', toolCalls: 0 }),
  } };
  const finished: DelegateNotification[] = [];
  const make = (rec: DelegateRecorder) => new DelegateJobs({ git: async () => { throw new Error('no git'); }, limiter: new WorkspaceLimiter(),
    onFinish: n => finished.push(n), ...rec.ports(SRC) });
  const first = open();
  const jobs = make(first);
  const signal = new AbortController().signal;
  const receipt = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 'd', prompt: 'p' }, ctx, 'start', signal);
  expect(receipt.isError).toBeFalsy();
  await expect.poll(() => finished.length).toBe(1);
  const n = finished[0]!;
  expect(n.taskId).toBe(JSON.parse(receipt.content[0].text).task_id);
  jobs.ackNotification(n);
  const args = { result_id: n.resultId };
  const page = JSON.parse((await jobs.callTool('AgentResult', args, ctx, 'read', signal)).content[0].text);
  expect(page.eof).toBe(false);
  await jobs.flushPersist();
  await first.close();
  const second = open();
  expect(second.readJobs(SRC)?.unreadNotifications).toMatchObject([{ taskId: n.taskId, readOffset: page.offset }]);
  expect(await second.ports(OTHER).results.readResult(n.resultId!)).toBeNull();
  expect(await second.ports(SRC).ids.readId(n.conversationId)).toMatchObject({ sessionId: 's1' });
  const resumed = make(second);
  const tail = JSON.parse((await resumed.callTool('AgentResult', { ...args, offset: page.offset }, ctx, 'next', signal)).content[0].text);
  expect(tail.eof).toBe(true);
  expect(page.body + tail.body).toContain(text);
  await resumed.flushPersist();
  expect(second.readJobs(SRC)?.unreadNotifications ?? []).toEqual([]);
});
