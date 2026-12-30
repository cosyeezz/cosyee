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
import { Store } from '../engine/runtime/store.js';
import { Handoff } from '../session/coordinator/handoff.js';
import { HandoffStore } from '../session/coordinator/handoffStore.js';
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

it('来源通知拒写后直接重试交接：补写快照再签收，不重复投递', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const rec = open();
  const { jobs, run, text } = start(rec, SRC);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  const inbox = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT,'磁盘故障'); END");
    const n = await run();
    inbox.exec('CREATE TABLE inputs(s,id); CREATE TABLE delivery_receipts(s,id); CREATE TABLE turns(s,id)');
    const handoffs = new HandoffStore(inbox, fn => fn());
    const target = { engine: 'claude', account: 'test', model: 'sonnet' } as const;
    const saved = handoffs.prepare(handoffs.begin(SRC, 'request'), 'note', target, 'turn', [n])!;
    handoffs.advance(saved, 'delivered');
    inbox.prepare('INSERT INTO inputs VALUES(?,?)').run(saved.targetS!, saved.messageId!);
    const deliver = vi.fn();
    const store = { finishIntent() {}, hasManagedSession: () => false, inputState: () => ({ item: { content: [{ type: 'text', text: 'note' }] } }) };
    const mailbox = { blocksOrdinary: () => false, isIsolated: () => false };
    const flow = new Handoff({
      dual: { local: { handoffs, store, mailbox } }, jobsFor: () => jobs, deliver,
      accounts: {}, cwdOf: new Map([[SRC, dir]]), runners: new Map(), sessionAccount: () => ({ id: 'test' }),
      trackSessionWork: () => () => {}, engineIdOf: () => 'claude', requireSessionBinding() {}, changed() {},
      validateHandoffChoice: () => ({ ok: true }), needsModels: () => false, emit() {}, flushPending() {},
      publish: (_id: string, active: { info: unknown }, info: unknown) => { active.info = info; },
      remove: () => flow.active.delete(SRC),
      coordinator: { admit: () => ({ action: 'allow' }), occupants: () => [], syncFlowHolds() {},
        isDraining: () => false, isHolding: () => false, recovery: { releaseRecovery() {} } },
    } as unknown as ConstructorParameters<typeof Handoff>[0]);
    flow['registerTarget'] = async () => {};
    flow['notice'] = () => {};
    const retry = () => flow.handoffSession(SRC, { organize: target, target });
    expect(await retry()).toMatchObject({ ok: false, code: 409 });
    expect(handoffs.unfinished()[0]?.state).toBe('delivered');
    expect(jobs.pendingNotifications()).toHaveLength(1);
    expect(rec.readJobs(SRC)?.pendingNotifications ?? []).toEqual([]);
    db.exec('DROP TRIGGER broken');
    expect(await retry()).toMatchObject({ ok: true });
    expect(inbox.prepare('SELECT state FROM handoffs').get()?.state).toBe('done');
    expect(jobs.pendingNotifications()).toHaveLength(0);
    expect(handoffs.pendingTransfers()).toHaveLength(0);
    expect(await rec.ports(saved.targetS!).results.readResult(n.resultId!)).toContain(text);
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    inbox.close();
    db.close();
  }
});

async function coldReceipt(refs?: DelegateNotification[], beforeRetry?: () => void) {
  const file = path.join(dir, 'inbox.sqlite');
  if (refs) {
    const before = new Store(file);
    try { before.intent(SRC, 'handoff', 'sending', { cwd: dir, msgId: 'm', toId: OTHER, notifications: refs }); }
    finally { before.close(); }
  }
  const store = new Store(file), rec = open();
  try {
    const { jobs } = start(rec, SRC);
    const flow = new Handoff({
      dual: { local: { store, mailbox: { blocksOrdinary: () => false } } }, jobsFor: () => jobs,
      cwdOf: new Map(), runners: new Map(), changed() {}, emit() {}, flushPending() {},
      publish: (_id: string, active: { info: unknown }, info: unknown) => { active.info = info; },
      remove: () => flow.active.delete(SRC),
      coordinator: { takeFlow() {}, syncFlowHolds() {}, isDraining: () => false, isHolding: () => false,
        recovery: { releaseRecovery() {} } },
    } as unknown as ConstructorParameters<typeof Handoff>[0]);
    flow.mail = () => 'done';
    await flow.handoffDelivery(SRC, 'm', OTHER);
    if (beforeRetry) {
      expect(store.intents('handoff', SRC)).toHaveLength(1);
      expect(flow.active.get(SRC)?.info.state).toBe('failed');
      beforeRetry();
      await flow.handoffDelivery(SRC, 'm', OTHER);
    }
    return store.intents('handoff', SRC).length;
  } finally { store.close(); await rec.close(); }
}

// v8 旧回执：A 的结果已授权；B 只有会话授权，仍在待投队列。
async function mixedReceipt(mode: '已出队' | '仍待投' | '歧义' | '缺授权') {
  const a = notice(RES);
  const b = notice(RES2);
  delete b.resultId;
  const neighbor = { ...b, toolUseId: 'toolu_other' };
  // 旧队列可缺工具编号；操作意图始终保存非空编号。
  const pending = mode === '仍待投' ? [{ ...a, toolUseId: '' }, b, neighbor]
    : mode === '歧义' ? [b, { ...b }, neighbor] : [b, neighbor];
  const rec = open();
  try {
    await rec.ports(SRC).persist.save({ ...empty, pendingNotifications: pending }, {
      ...result(RES, '现代全文'), handoff: { target: OTHER, notices: [a] },
    });
  } finally { await rec.close(); }
  if (mode === '缺授权') {
    const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
    try { db.exec("DELETE FROM grants WHERE kind='results'"); } finally { db.close(); }
  }
  return { a, b, neighbor, pending };
}

it('混批冷确认：A 已签收，B 拒写不重签 A，同一回执重试后仅余邻项', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { a, b, neighbor } = await mixedReceipt('已出队');
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  try {
    db.exec(`CREATE TRIGGER no_repeat BEFORE INSERT ON grants WHEN NEW.kind='results' BEGIN SELECT RAISE(ABORT,'重签 A'); END;
      CREATE TRIGGER broken BEFORE INSERT ON grants WHEN NEW.kind='legacy-notice' BEGIN SELECT RAISE(ABORT,'拒写 B'); END`);
    expect(await coldReceipt([a, b], () => {
      expect(db.prepare('SELECT count(*) AS n FROM notices WHERE pending=1').get()?.n).toBe(2);
      expect(db.prepare("SELECT 1 FROM grants WHERE kind='legacy-notice'").get()).toBeUndefined();
      db.exec('DROP TRIGGER broken');
    })).toBe(0);
    expect(await coldReceipt([b, a])).toBe(0);
    const rec = open();
    expect(start(rec, SRC).jobs.pendingNotifications().map(p => p.n)).toEqual([neighbor]);
    expect(await rec.ports(OTHER).results.readResult(RES)).toBe('现代全文');
  } finally { db.close(); }
});

it('现代空工具编号已有授权但仍待投：不能提前收尾，按结果编号和会话出队', async () => {
  const { a, b, neighbor } = await mixedReceipt('仍待投');
  const rec = open();
  const { jobs } = start(rec, SRC);
  expect(jobs.pendingNotifications().find(p => p.n.resultId === RES)?.n.toolUseId).toBe('');
  expect(jobs.handoffSaved(OTHER, [a])).toBe(false);
  expect(jobs.handoffRemaining(OTHER, [{ ...a, conversationId: AGY }])).toBeNull();
  await rec.close();
  expect(await coldReceipt([b, a])).toBe(0);
  const reopened = open();
  expect(reopened.readJobs(SRC)?.pendingNotifications).toEqual([neighbor]);
  expect(start(reopened, SRC).jobs.handoffSaved(OTHER, [a, b])).toBe(true);
});

for (const mode of ['歧义', '缺授权'] as const) {
  it(`混批冷确认${mode}：不能仅凭会话授权签收剩余项`, async () => {
    const { a, b, pending } = await mixedReceipt(mode);
    expect(await coldReceipt([a, b])).toBe(1);
    expect(await coldReceipt()).toBe(1);
    expect(open().readJobs(SRC)?.pendingNotifications).toEqual(pending);
    const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
    try { expect(db.prepare("SELECT 1 FROM grants WHERE kind='legacy-notice'").get()).toBeUndefined(); }
    finally { db.close(); }
  });
}

it('旧版占位结果：缺归档不得授权，空归档有效，出队后补签也要复核可读性', async () => {
  legacy();
  const file = path.join(dir, 'results', `${RES}.txt`);
  fs.unlinkSync(file);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  try {
    expect(await coldReceipt([notice(RES)])).toBe(1);
    expect(db.prepare('SELECT body FROM results WHERE id=?').get(RES)?.body).toBeNull();
    expect(db.prepare('SELECT 1 FROM grants').get()).toBeUndefined();
    fs.writeFileSync(file, '');
    expect(await coldReceipt()).toBe(0);
    const rec = open();
    expect(await rec.ports(OTHER).results.readResult(RES)).toBe('');
    expect(rec.readJobs(SRC)?.pendingNotifications).toEqual([]);
    await rec.close();
    fs.unlinkSync(file);
    expect(await coldReceipt([notice(RES)])).toBe(1);
    fs.writeFileSync(file, '归档补齐');
    expect(await coldReceipt()).toBe(0);
    expect(await open().ports(OTHER).results.readResult(RES)).toBe('归档补齐');
  } finally { db.close(); }
});

it.each([8 * 1024 * 1024 + 1, 16 * 1024 * 1024])('旧归档 %i 字节按正常 UTF-8 全文原样恢复', async size => {
  legacy();
  const suffix = '尾部😺';
  const text = 'x'.repeat(size - Buffer.byteLength(suffix)) + suffix;
  fs.writeFileSync(path.join(dir, 'results', `${RES}.txt`), text);
  expect(await coldReceipt([notice(RES)])).toBe(0);
  const rec = open();
  expect(rec.readJobs(SRC)?.pendingNotifications).toEqual([]);
  expect(await rec.ports(OTHER).results.readResult(RES)).toBe(text);
});

it('旧归档实际读取失败保留意图，不发授权，恢复后可重试', async () => {
  legacy();
  const file = path.join(dir, 'results', `${RES}.txt`);
  const read = vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(new Error('读取失败'));
  expect(await coldReceipt([notice(RES)])).toBe(1);
  expect(read).toHaveBeenCalledWith(file, 'utf8');
  read.mockRestore();
  expect(await open().ports(OTHER).results.readResult(RES)).toBeNull();
  expect(await coldReceipt()).toBe(0);
});

it.each(['新保存', '关闭'])('旧归档等待期间%s，迟到证明不能覆盖 jobs/unread 或重新入库', async point => {
  legacy();
  const rec = open(), src = rec.ports(SRC).persist;
  const original = src.load()!;
  const newer = { ...original, jobs: [job(AGY)], unreadNotifications: [notice(RES2)] };
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const read = fs.promises.readFile;
  const spy = vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async file => {
    entered();
    await gate;
    return read(file, 'utf8');
  });
  const checking = src.checkArchives([notice(RES)])!;
  try {
    await reading;
    if (point === '新保存') {
      const saving = src.save(newer);
      expect(src.load()?.jobs).toEqual(newer.jobs);
      await saving;
    } else await rec.close();
  } finally { release(); }
  await expect(checking).rejects.toThrow(/变更|关闭|不可读/);
  spy.mockRestore();
  if (point === '关闭') await expect(src.save(empty)).rejects.toThrow('已关闭');
  const reopened = open();
  const saved = reopened.readJobs(SRC)!;
  expect(saved.jobs).toEqual(point === '新保存' ? newer.jobs : original.jobs);
  if (point === '新保存') expect(saved.unreadNotifications).toEqual(newer.unreadNotifications);
  expect(saved.pendingNotifications).toEqual([notice(RES)]);
  expect(await reopened.ports(OTHER).results.readResult(RES)).toBeNull();
});

it('核验 B 时替换已读的 A，整批保留，补签重试读取新内容', async () => {
  legacy();
  const refs = [notice(RES), notice(RES2)];
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ jobs: [job(DLG)], pendingNotifications: refs }));
  const a = path.join(dir, 'results', `${RES}.txt`), b = path.join(dir, 'results', `${RES2}.txt`);
  const read = fs.promises.readFile;
  const spy = vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(() => read(a, 'utf8')).mockImplementationOnce(async () => {
    fs.renameSync(a, `${a}.old`);
    fs.writeFileSync(a, '新结果全文');
    return read(b, 'utf8');
  });
  expect(await coldReceipt(refs)).toBe(1);
  expect(spy.mock.calls.map(([file]) => file)).toEqual([a, b]);
  spy.mockRestore();
  const rec = open();
  expect(rec.readJobs(SRC)?.pendingNotifications).toEqual(refs);
  for (const id of [RES, RES2]) expect(await rec.ports(OTHER).results.readResult(id)).toBeNull();
  await rec.close();
  expect(await coldReceipt()).toBe(0);
  expect(await open().ports(OTHER).results.readResult(RES)).toBe('新结果全文');
});

it('归档等待期间结果归属变化：写事务开始前可并发写，提交时拒绝陈旧授权', async () => {
  legacy();
  const rec = open();
  const src = rec.ports(SRC);
  expect(src.persist.load()?.pendingNotifications).toHaveLength(1);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  try {
    const checking = src.persist.checkArchives([notice(RES)])!;
    db.prepare('UPDATE results SET conversation=? WHERE owner=? AND id=?').run(AGY, SRC, RES);
    const proof = await checking;
    await expect(src.persist.save(empty, { handoff: { target: OTHER, notices: [notice(RES)], proof } })).rejects.toThrow('归属已变更');
    expect(db.prepare('SELECT 1 FROM grants').get()).toBeUndefined();
    expect(src.persist.load()?.pendingNotifications).toHaveLength(1);
    db.prepare('UPDATE results SET conversation=? WHERE owner=? AND id=?').run(DLG, SRC, RES);
    await rec.close();
    expect(await coldReceipt([notice(RES)])).toBe(0);
  } finally { db.close(); }
});

it('核验成功至提交间文件被替换：整批授权和出队同时回滚', async () => {
  legacy();
  const rec = open(), src = rec.ports(SRC).persist;
  const notices = src.load()!.pendingNotifications;
  const proof = await src.checkArchives(notices);
  const file = path.join(dir, 'results', `${RES}.txt`);
  fs.renameSync(file, `${file}.old`);
  fs.writeFileSync(file, '新结果全文');
  await expect(src.save(empty, { handoff: { target: OTHER, notices, proof } })).rejects.toThrow('已变更');
  expect(src.load()?.pendingNotifications).toEqual(notices);
  expect(await rec.ports(OTHER).results.readResult(RES)).toBeNull();
});

it('旧归档写入重试不能沿用失败前的可读证明', async () => {
  legacy();
  const file = path.join(dir, 'results', `${RES}.txt`);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const rec = open();
  rec.readJobs(SRC);
  await rec.close();
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  try {
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT,'拒写'); END");
    expect(await coldReceipt([notice(RES)], () => {
      db.exec('DROP TRIGGER broken');
      expect(db.prepare('SELECT 1 FROM grants').get()).toBeUndefined();
      expect(db.prepare('SELECT 1 FROM notices WHERE pending=1').get()).toBeDefined();
      fs.renameSync(file, `${file}.old`);
      fs.writeFileSync(file, '重试全文');
    })).toBe(0);
    expect(await open().ports(OTHER).results.readResult(RES)).toBe('重试全文');
  } finally { db.close(); }
});

async function rejectArchiveGrant(jobs: DelegateJobs) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await jobs.flushPersist();
  const refs = [notice(RES)];
  const proof = await jobs.checkHandoffArchives(refs);
  expect(proof).toBeDefined();
  const pending = jobs.handoffRemaining(OTHER, refs, proof);
  expect(pending).toEqual(refs);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  try {
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT,'旧归档拒写'); END");
    jobs.ackNotification(pending!, OTHER, proof);
    await expect(jobs.flushPersist(true)).rejects.toThrow('委派快照尚未落盘');
    expect(jobs.handoffPending()).toBe(true);
    db.exec('DROP TRIGGER broken');
  } finally { db.close(); }
}

async function expectArchivePending(rec: DelegateRecorder) {
  const saved = rec.readJobs(SRC)!;
  expect(saved.pendingNotifications.filter(n => n.resultId === RES)).toEqual([notice(RES)]);
  expect(saved.unreadNotifications?.some(n => n.resultId === RES) ?? false).toBe(false);
  expect(await rec.ports(OTHER).results.readResult(RES)).toBeNull();
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  try {
    expect(db.prepare('SELECT 1 FROM grants WHERE source=? AND target=?').get(SRC, OTHER)).toBeUndefined();
  } finally { db.close(); }
}

for (const same of [false, true]) {
  for (const which of ['B1', 'B2']) {
    it(`旧归档拒写：确认${which}后同键无编号邻项重开保序（${same ? '相同' : '不同'}内容）`, async () => {
      legacy();
      const b1 = { ...notice(RES), description: 'B1', result: 'first' };
      delete b1.resultId;
      const b2 = same ? { ...b1 } : { ...b1, description: 'B2', result: 'second' };
      const a = notice(RES);
      const rec = open(), port = rec.ports(SRC).persist;
      await port.save({ ...port.load()!, pendingNotifications: [b1, a, b2] }, { results: [] });
      await rec.close();
      const live = open(), { jobs } = start(live, SRC);
      const queue = () => jobs.pendingNotifications().map(x => x.n);
      expect(queue()).toEqual([b1, a, b2]);
      const [first, , last] = queue();
      expect(first).not.toBe(last);
      const actual = which === 'B1' ? first! : last!;
      const survivor = which === 'B1' ? last! : first!;
      await rejectArchiveGrant(jobs);
      expect(queue()).toEqual([b1, b2]);
      expect(queue().includes(actual)).toBe(true);
      expect(live.readJobs(SRC)!.pendingNotifications).toEqual([b1, a, b2]);
      jobs.ackNotification(actual);
      await jobs.flushPersist();
      expect(queue()).toEqual([survivor]);
      expect(queue()[0]).toBe(survivor);
      const disk = live.readJobs(SRC)!.pendingNotifications;
      await live.close();
      const fresh = open();
      await expectArchivePending(fresh);
      const saved = fresh.readJobs(SRC)!.pendingNotifications;
      const restored = start(fresh, SRC).jobs.pendingNotifications().map(x => x.n);
      expect(restored).toEqual(saved);
      expect(saved).toEqual(disk);
      expect(saved).toEqual(which === 'B1' ? [a, b2] : [b1, a]);
    });
  }
}

it('旧归档拒写后不重试交接：同实例新任务全文和通知重开仍在', async () => {
  legacy();
  const rec = open();
  const { jobs, run, text } = start(rec, SRC);
  await rejectArchiveGrant(jobs);
  const next = await run();
  await rec.close();
  const reopened = open();
  await expectArchivePending(reopened);
  expect(reopened.readJobs(SRC)!.pendingNotifications.map(n => n.resultId).sort()).toEqual([RES, next.resultId].sort());
  expect(await reopened.ports(SRC).results.readResult(next.resultId!)).toContain(text);
  expect(await reopened.ports(OTHER).results.readResult(next.resultId!)).toBeNull();
});

it('旧归档拒写后不重试交接：普通工具读取另一结果后，重开保持已读', async () => {
  legacy();
  const rec = open();
  const { jobs, run, call, text } = start(rec, SRC);
  const other = await run();
  jobs.ackNotification(other);
  await jobs.flushPersist();
  expect(rec.readJobs(SRC)?.unreadNotifications?.map(n => n.resultId)).toContain(other.resultId);
  await rejectArchiveGrant(jobs);
  const unread = () => Array.from(jobs['notifications'].unreadView()).some(n => n.resultId === other.resultId);
  expect(unread()).toBe(true);
  // 正文还带交接头，按完整结果长度分页；不能把首屏成功当作读完。
  const limit = 4096;
  for (let offset = 0; offset < other.result.length && unread(); offset += limit) {
    const page = await call('delegate_result', { result_id: other.resultId, offset, limit });
    expect(page).not.toContain('Unknown');
    if (offset === 0) expect(unread()).toBe(true);
  }
  expect(unread()).toBe(false);
  await jobs.flushPersist();
  await rec.close();
  const reopened = open();
  await expectArchivePending(reopened);
  const saved = reopened.readJobs(SRC)!;
  expect(saved.unreadNotifications ?? []).toEqual([]);
  expect(saved.pendingNotifications).toEqual([notice(RES)]);
  expect(await reopened.ports(SRC).results.readResult(other.resultId!)).toContain(text);
});

it('旧归档已经提交但 Promise 尚未收尾：同一调用栈标已读后立即关闭，重开不复活未读', async () => {
  legacy();
  const rec = open();
  const { jobs } = start(rec, SRC);
  await jobs.flushPersist();
  const refs = [notice(RES)];
  const proof = await jobs.checkHandoffArchives(refs);
  expect(proof).toBeDefined();
  const pending = jobs.handoffRemaining(OTHER, refs, proof);
  expect(pending).toEqual(refs);
  jobs.ackNotification(pending!, OTHER, proof);
  // 不让出微任务：先证实事务已提交，然后在保存 Promise 回调之前接受已读并关闸。
  expect(rec.readJobs(SRC)?.unreadNotifications?.map(n => n.resultId)).toEqual([RES]);
  jobs['notifications'].markRead(RES);
  jobs.beginClosing();
  await jobs.flushPersist();
  await rec.close();
  const reopened = open();
  const saved = reopened.readJobs(SRC)!;
  expect(saved.pendingNotifications).toEqual([]);
  expect(saved.unreadNotifications ?? []).toEqual([]);
  expect(await reopened.ports(OTHER).results.readResult(RES)).toBe('旧结果全文');
});

it('旧版确认：库内空正文无需归档', async () => {
  const rec = open();
  await rec.ports(SRC).persist.save({ ...empty, pendingNotifications: [notice(RES)] }, result(RES, ''));
  await rec.close();
  const stat = vi.spyOn(fs.promises, 'lstat');
  const read = vi.spyOn(fs.promises, 'readFile');
  expect(await coldReceipt([notice(RES)])).toBe(0);
  expect(await open().ports(OTHER).results.readResult(RES)).toBe('');
  const file = path.join(dir, 'results', `${RES}.txt`);
  expect(stat.mock.calls.some(([name]) => name === file)).toBe(false);
  expect(read.mock.calls.some(([name]) => name === file)).toBe(false);
});

it('旧版无编号冷确认只移除唯一同身份旧通知，重启不补投，重复回执幂等', async () => {
  const n = notice(RES);
  delete n.resultId;
  const others = [notice(RES), { ...n, toolUseId: 'toolu_2' }];
  const rec = open();
  await rec.ports(SRC).persist.save({ ...empty, pendingNotifications: [n, ...others] }, result(RES, '另一条'));
  await rec.close();
  for (let retry = 0; retry < 2; retry++) {
    expect(await coldReceipt([n])).toBe(0);
    const reopened = open();
    expect(start(reopened, SRC).jobs.pendingNotifications().map(p => p.n)).toEqual(others);
    expect(await reopened.ports(OTHER).results.readResult(RES)).toBeNull();
    await reopened.close();
  }
});

for (const mode of ['候选重复', '引用重复', '只有带编号邻项']) {
  it(`旧版无编号${mode}：整批拒签，重启重试不误删`, async () => {
    const n = notice(RES);
    delete n.resultId;
    const other = { ...n, toolUseId: 'toolu_2' };
    const pending = [other, ...(mode === '候选重复' ? [n, { ...n }] : mode === '引用重复' ? [n] : [notice(RES)])];
    const rec = open();
    await rec.ports(SRC).persist.save({ ...empty, pendingNotifications: pending }, result(RES, '邻项'));
    await rec.close();
    expect(await coldReceipt(mode === '引用重复' ? [other, n, n] : [other, n])).toBe(1);
    expect(await coldReceipt()).toBe(1);
    expect(open().readJobs(SRC)?.pendingNotifications).toEqual(pending);
    const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
    try { expect(db.prepare('SELECT 1 FROM grants').get()).toBeUndefined(); }
    finally { db.close(); }
  });
}

it('旧版交接冷恢复缺少来源通知或结果，保留意图且不发授权', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  const first = open();
  const { jobs, run } = start(first, SRC);
  try {
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT,'磁盘故障'); END");
    const n = await run();
    for (const phase of ['拒写', '冷恢复', '只有通知', '补齐']) {
      const rec = phase === '拒写' ? first : open();
      const store = new Store(path.join(dir, 'inbox.sqlite'));
      try {
        if (phase === '拒写') store.intent(SRC, 'handoff', 'sending', { cwd: dir, msgId: 'm', toId: OTHER, notifications: [n] });
        if (phase === '冷恢复') db.exec('DROP TRIGGER broken');
        if (phase === '只有通知' || phase === '补齐') {
          await rec.ports(SRC).persist.save({ ...empty, pendingNotifications: [n] }, phase === '补齐'
            ? { results: [{ id: n.resultId!, conversationId: n.conversationId, text: '全文' }] } : {});
        }
        const current = phase === '拒写' ? jobs : start(rec, SRC).jobs;
        const flow = new Handoff({
          dual: { local: { store, mailbox: { blocksOrdinary: () => false } } }, jobsFor: () => current,
          cwdOf: new Map(), runners: new Map(), changed() {}, emit() {}, flushPending() {},
          publish: (_id: string, active: { info: unknown }, info: unknown) => { active.info = info; },
          remove: () => flow.active.delete(SRC),
          coordinator: { takeFlow() {}, syncFlowHolds() {}, isDraining: () => false, isHolding: () => false,
            recovery: { releaseRecovery() {} } },
        } as unknown as ConstructorParameters<typeof Handoff>[0]);
        flow.mail = () => phase === '拒写' ? 'pending' : 'done';
        await flow.handoffDelivery(SRC, 'm', OTHER);
        expect(store.intents('handoff', SRC)).toHaveLength(phase === '补齐' ? 0 : 1);
        expect(await rec.ports(OTHER).results.readResult(n.resultId!)).toBe(phase === '补齐' ? '全文' : null);
        if (phase !== '补齐') {
          expect(flow.active.get(SRC)?.info.state).toBe('failed');
          expect(db.prepare('SELECT 1 FROM grants').get()).toBeUndefined();
        }
      } finally { store.close(); await rec.close(); }
    }
  } finally { db.close(); }
});

for (const table of ['notices', 'grants']) {
  it(`旧版交接 ${table} 拒写后保留意图，直接重试只补确认`, async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rec = open();
    const { jobs, run, text } = start(rec, SRC);
    const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
    const store = new Store(path.join(dir, 'inbox.sqlite'));
    try {
      db.exec(`CREATE TRIGGER broken BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'磁盘故障'); END`);
      const n = await run();
      store.intent(SRC, 'handoff', 'sending', { cwd: dir, msgId: 'm', toId: OTHER, notifications: [n] });
      const intents = () => store.intents('handoff', SRC);
      const original = intents();
      const finish = store.finishIntent.bind(store);
      const finishIntent = vi.spyOn(store, 'finishIntent').mockImplementation(finish);
      const deliver = vi.fn(), flushPending = vi.fn();
      const flow = new Handoff({
        dual: { local: { store, mailbox: { blocksOrdinary: () => false } } }, jobsFor: () => jobs,
        cwdOf: new Map(), runners: new Map(), changed() {}, emit() {}, deliver, flushPending,
        publish: (_id: string, active: { info: unknown }, info: unknown) => { active.info = info; },
        remove: () => flow.active.delete(SRC),
        coordinator: { takeFlow() {}, syncFlowHolds() {}, isDraining: () => false, isHolding: () => false,
          recovery: { releaseRecovery() {} } },
      } as unknown as ConstructorParameters<typeof Handoff>[0]);
      flow.mail = () => 'pending';
      const retry = () => flow.handoffDelivery(SRC, 'm', OTHER);
      await retry();
      expect(intents()).toEqual(original);
      expect(finishIntent).not.toHaveBeenCalled();
      expect(flushPending).not.toHaveBeenCalled();
      expect(flow.active.get(SRC)?.info.state).toBe('failed');
      expect(jobs.pendingNotifications()).toHaveLength(table === 'notices' ? 1 : 0);
      expect(rec.readJobs(SRC)?.pendingNotifications ?? []).toHaveLength(table === 'grants' ? 1 : 0);
      expect(await rec.ports(OTHER).results.readResult(n.resultId!)).toBe(null);
      db.exec('DROP TRIGGER broken');
      await retry();
      expect(finishIntent.mock.calls).toEqual([[SRC, 'handoff']]);
      expect(intents()).toEqual([]);
      expect(flow.active.has(SRC)).toBe(false);
      expect(jobs.pendingNotifications()).toHaveLength(0);
      expect(rec.readJobs(SRC)!.pendingNotifications).toHaveLength(0);
      expect(await rec.ports(OTHER).results.readResult(n.resultId!)).toContain(text);
      expect(deliver).not.toHaveBeenCalled();
    } finally { store.close(); db.close(); }
  });
}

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
