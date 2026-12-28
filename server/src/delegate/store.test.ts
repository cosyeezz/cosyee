import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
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
  expect(path.dirname(dir)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(dir)).toMatch(/^cosyee-dstore-/);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

it.each(['mac-mini', 'lab.local', 'pc', '接回'])('真实重开后续接远端 %s', async mode => {
  const peer = mode === '接回' ? 'mac-mini' : mode;
  const writer = open();
  writer.createId(DLG, { ...idRec, backend: 'remote', accountId: ` ${peer} ` }, SRC);
  writer.createId(AGY, { ...idRec, backend: 'claude', accountId: peer }, SRC);
  writer.createId(OTHER, { ...idRec, backend: 'remote', accountId: '   ' }, SRC);
  await writer.close();
  const reader = open();
  expect((await reader.readId(OTHER, SRC))?.accountId).toBeUndefined();
  expect((await reader.readId(AGY, SRC))?.accountId).toBeUndefined();
  const limiter = new WorkspaceLimiter();
  const calls: unknown[] = [];
  const backend: DelegateBackend = { id: 'remote', label: 'remote', available: () => true, models: vi.fn(), run: async o => {
    calls.push([o.accountId, o.sessionId, !!o.attach, limiter.activeCount(`remote:${peer}`)]);
    return { response: 'ok', sessionId: 's1', accountId: peer, toolCalls: 0, stopReason: 'end_turn' };
  } };
  const ctx: DelegateCtx = { cwd: dir, backend, backendFor: () => backend, agents: { cwd: dir, configDir: dir, disabled: [] } };
  const jobs = new DelegateJobs({ limiter, ids: reader.ports(SRC).ids,
    ...(mode === '接回' ? { resolveResumeCtx: () => ctx, getPendingRemoteTask: () => ({ peer: '', sessionId: 's1' }),
      persist: { load: () => ({ ...empty, jobs: [{ ...job(DLG), state: 'running' as const, endedAt: undefined }] }), save: async () => {} } } : {}),
  });
  if (mode !== '接回') await jobs.callTool('delegate', { conversation_id: DLG, prompt: '继续', run_in_background: false }, ctx, 'tool', new AbortController().signal);
  await vi.waitFor(() => expect(['done', 'error']).toContain(jobs.list()[0]?.state));
  expect(calls).toEqual([[peer, 's1', mode === '接回', 1]]);
  expect(jobs.list()[0]?.state).toBe('done');
  expect(limiter['slots'].size).toBe(0);
});

const open = () => new DelegateRecorder(dir);
const notice = (resultId: string, conversationId = DLG): DelegateNotification =>
  ({ conversationId, toolUseId: 'toolu_1', status: 'done', description: 'd', resultId, result: '开头' });
const job = (conversationId: string): PersistedJobs['jobs'][number] =>
  ({ conversationId, toolUseId: 'toolu_1', description: 'd', agent: 'general-purpose', background: true, state: 'done', startedAt: 1, endedAt: 2 });
const result = (id: string, text: string) => ({ results: [{ id, conversationId: DLG, text }] });

it.each(['同步', '异步'])('%s导入旧任务按轮次、结束时间取整条，空队列不补旧消息', async mode => {
  const old = job(DLG);
  const live = { ...old, state: 'running' as const, startedAt: 3, endedAt: undefined, followUps: [{ text: '新', steer: true }] };
  const sent = { ...live, startedAt: 2, followUps: [{ text: '已送达', steer: false }] };
  const ended = { ...old, endedAt: 4 };
  const rec = open();
  for (const [i, [first, last, expected]] of [
    [live, old, live], [old, live, live], [live, sent, live],
    [{ ...live, followUps: [] }, sent, { ...live, followUps: [] }],
    [sent, { ...live, followUps: [] }, { ...live, followUps: [] }],
    [ended, old, ended], [sent, { ...sent, description: '末条' }, { ...sent, description: '末条' }],
  ].entries()) {
    const owner = `owner-${i}`;
    fs.mkdirSync(path.join(dir, owner));
    fs.writeFileSync(path.join(dir, owner, 'jobs.json'), JSON.stringify({ ...empty, jobs: [first, last] }));
    const saved = mode === '同步' ? rec.readJobs(owner) : await rec['readJobsAsync'](owner);
    expect(saved?.jobs).toHaveLength(1);
    const actual = saved!.jobs[0]!;
    expect.soft([actual.startedAt, actual.endedAt, actual.state, actual.description, actual.followUps ?? []]).toEqual(
      [expected!.startedAt, expected!.endedAt, expected!.state, expected!.description, expected!.followUps ?? []]);
    expect(rec.readJobs(owner)).toEqual(saved);
  }
});

it.each(['先读', '先写'])('活动索引%s：同工具保留新快照，不同工具保留历史轮次', async mode => {
  const rec = open();
  for (const owner of [SRC, OTHER]) {
    const old = job(DLG);
    const live = { ...old, startedAt: 3, state: 'running', endedAt: undefined };
    const history = { ...old, toolUseId: 'history' };
    const jobs = owner === SRC ? [live, old, history] : [history, old, live];
    fs.mkdirSync(path.join(dir, owner));
    fs.writeFileSync(path.join(dir, owner, 'jobs.json'), JSON.stringify({ ...empty, jobs }));
    expect(rec.readJobs(owner)?.jobs).toEqual([expect.objectContaining({ startedAt: 3 })]);
    const reads = vi.spyOn(fs.promises, 'readFile');
    if (mode === '先写') await rec.upsertIndex(owner, [{ ...old, route: undefined, toolUseId: 'other' }]);
    const entries = await rec.readIndex(owner);
    expect.soft(entries.find(e => e.toolUseId === old.toolUseId)).toMatchObject({ state: 'running', startedAt: 3 });
    expect.soft(entries.find(e => e.toolUseId === 'history')).toMatchObject({ state: 'done', startedAt: 1 });
    await rec.upsertIndex(owner, [{ ...old, route: undefined, toolUseId: 'later' }]);
    await rec.readIndex(owner);
    expect(reads.mock.calls.filter(([file]) => file === path.join(dir, owner, 'jobs.json'))).toHaveLength(1);
    reads.mockRestore();
  }
});

it.each(['首次', '后续'])('%s同工具增量不能回退已提交的终态', async mode => {
  const rec = open();
  const live = { ...job(DLG), startedAt: 3, state: 'running' as const, endedAt: undefined, route: undefined };
  const done = { ...job(DLG), startedAt: 3, endedAt: 9 };
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ ...empty, jobs: [live] }));
  const commit = () => open().saveJobs(SRC, { ...empty, jobs: [done] });
  if (mode === '首次') {
    const read = fs.promises.readFile;
    vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async file => {
      const text = await read(file, 'utf8');
      await commit();
      return text;
    });
  } else {
    await rec.readIndex(SRC);
    await commit();
  }
  await rec.upsertIndex(SRC, [live]);
  expect(rec.readJobs(SRC)?.jobs[0]).toMatchObject({ state: 'done', endedAt: 9 });
  expect(await rec.readIndex(SRC)).toEqual([expect.objectContaining({ state: 'done', endedAt: 9 })]);
});

it.each(['stat', 'readFile'] as const)('首次保存立即提交，旧索引 %s 拒绝时读已有历史并重试', async op => {
  const rec = open();
  fs.mkdirSync(path.join(dir, SRC));
  const old = { ...job(AGY), toolUseId: 'old' };
  fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify([old, { ...job(DLG), description: '旧' }]));
  const denied = vi.spyOn(fs.promises, op).mockRejectedValue(Object.assign(new Error(), { code: 'EACCES' }));
  const sync = vi.spyOn(fs, 'readFileSync');
  const saving = rec.saveJobs(SRC, { ...empty, jobs: [job(DLG)] });
  expect.soft(rec.readJobs(SRC)?.jobs).toEqual([job(DLG)]);
  expect.soft(sync.mock.calls.some(([file]) => file === path.join(dir, SRC, 'jobs.json'))).toBe(false);
  await saving;
  expect(await rec.readIndex(SRC)).toEqual([job(DLG)]);
  expect(rec['store'].stamp(SRC, true)).toBe(0);
  denied.mockRestore();
  expect(await rec.readIndex(SRC)).toEqual([job(DLG), old]);
  expect(rec['store'].stamp(SRC, true)).toBeGreaterThan(0);
});

it('回填写库失败仍可读已有历史，首次修正后重试不复活已结束任务', async () => {
  const rec = open();
  fs.mkdirSync(path.join(dir, SRC));
  const old = { ...job(AGY), toolUseId: 'old' };
  const done = job(DLG);
  fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify([old, { ...done, state: 'running', endedAt: undefined }]));
  const store = rec['store'];
  store.transaction(() => store.save(SRC, { ...empty, jobs: [done] }, {}, true));
  store['db'].exec(`CREATE TRIGGER broken BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT,'rollback'); END`);
  const repair = vi.spyOn(store, 'repairIndex');
  await rec.upsertIndex(SRC, [{ ...job(OTHER), toolUseId: 'other', route: undefined }]);
  expect((await rec.readIndex(SRC)).map(e => e.toolUseId)).toEqual(['other']);
  expect(store.stamp(SRC, true)).toBe(0);
  store['db'].exec('DROP TRIGGER broken');
  expect((await rec.readIndex(SRC)).slice(1)).toEqual([old, done]);
  expect(store.stamp(SRC, true)).toBeGreaterThan(0);
  expect(repair).toHaveBeenCalledTimes(1);
  const reading = rec.readIndex(SRC);
  await rec.deleteSession(SRC);
  expect(await reading).toEqual([]);
  expect(rec['repaired'].has(SRC)).toBe(false);
});

it('旧索引持续不可读时，查缺不读取旧任务文件，文件变化后也不授予归属', async () => {
  const rec = open();
  fs.mkdirSync(path.join(dir, SRC));
  const file = path.join(dir, SRC, 'jobs.json');
  fs.writeFileSync(file, JSON.stringify(empty));
  vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error(), { code: 'EACCES' }));
  await rec.saveJobs(SRC, empty);
  await rec.readIndex(SRC);
  const reads = vi.spyOn(fs, 'readFileSync');
  await rec.readId(DLG, SRC);
  rec.readResult(RES, SRC);
  expect(reads.mock.calls.filter(([f]) => f === file)).toHaveLength(0);
  fs.writeFileSync(file, JSON.stringify({ ...empty, jobs: [job(DLG)] }));
  expect(await rec.readId(DLG, SRC)).toBeNull();
  expect(rec['store'].owns(SRC, DLG)).toBe(false);
});

it('运行路线单独变化推进版本，重开与配置分开，旧记录和坏值均无运行路线', async () => {
  const rec = open();
  const j = job(DLG);
  const data = { ...empty, jobs: [j] };
  await rec.saveJobs(SRC, data);
  expect(rec.readJobs(SRC)?.jobs[0]?.runRoute).toBeUndefined();
  const before = await rec.indexMtime(SRC);
  j.runRoute = { backend: 'claude', accountId: 'aaaa' };
  await rec.saveJobs(SRC, data);
  expect(await rec.indexMtime(SRC)).toBeGreaterThan(before);
  await rec.close();
  const reader = open();
  expect(reader.readJobs(SRC)?.jobs).toEqual([j]);
  expect((await reader.readIndex(SRC))[0]?.route).toEqual(j.runRoute);
  reader['store']['db'].exec(`UPDATE jobs SET data=json_set(data,'$.runRoute','broken')`);
  expect(reader.readJobs(SRC)?.jobs[0]?.runRoute).toBeUndefined();
});

it('已提交终态的运行路线不能被同轮旧增量替换', async () => {
  const rec = open();
  const done = job(DLG);
  const route = { backend: 'claude' as const, accountId: 'aaaa' };
  await rec.saveJobs(SRC, { ...empty, jobs: [done] });
  await rec.upsertIndex(SRC, [{ ...done, route }]);
  await rec.upsertIndex(SRC, [{ ...done, state: 'running', endedAt: undefined, route: { backend: 'codex', accountId: 'bbbb' } }]);
  expect(await rec.readIndex(SRC)).toEqual([{ ...done, route }]);
});

it.each(['同批', '分批'])('%s增量同工具不同委派整条取新', async mode => {
  for (const owner of [SRC, OTHER]) {
    const rec = open();
    const old = { ...job(DLG), route: { backend: 'codex' as const, accountId: 'bbbb' }, wasForeground: true };
    const live = { ...job(AGY), startedAt: 3, state: 'running' as const, endedAt: undefined, route: undefined };
    const pair = owner === SRC ? [live, old] : [old, live];
    if (mode === '同批') await rec.upsertIndex(owner, pair);
    else for (const entry of pair) await rec.upsertIndex(owner, [entry]);
    expect.soft(await rec.readIndex(owner)).toEqual([live]);
  }
});

it('只有数据库中的任务也要回填，后续增量服从同轮库中状态', async () => {
  const rec = open();
  const done = job(DLG);
  await rec.saveJobs(SRC, { ...empty, jobs: [done] });
  expect(await rec.readIndex(SRC)).toEqual([done]);
  const live = { ...done, state: 'running' as const, endedAt: undefined };
  await rec.saveJobs(SRC, { ...empty, jobs: [live] });
  await rec.upsertIndex(SRC, [{ ...done, route: undefined }]);
  expect(await rec.readIndex(SRC)).toEqual([live]);
});

it('过程占位不能压住真实任务，重开仍保留编号、描述、时间和状态', async () => {
  const rec = open();
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'toolu_1.jsonl'), JSON.stringify({ timestamp: new Date(3500).toISOString() }));
  expect((await rec.readIndex(SRC))[0]?.conversationId).toBe('');
  const live = { ...job(DLG), startedAt: 3000, state: 'running' as const, endedAt: undefined };
  await rec.saveJobs(SRC, { ...empty, jobs: [live] });
  expect.soft(await rec.readIndex(SRC)).toEqual([live]);
  const done = { ...live, state: 'done' as const, endedAt: 4000 };
  await rec.saveJobs(SRC, { ...empty, jobs: [done] });
  await rec.upsertIndex(SRC, [{ ...done, conversationId: '', startedAt: 5000, route: undefined }]);
  expect.soft(await rec.readIndex(SRC)).toEqual([done]);
  await rec.close();
  expect(await open().readIndex(SRC)).toEqual([done]);
});

it('过程占位在事务内复核任务表，即使历史缺行也不能插入', async () => {
  const rec = open();
  const store = rec['store'];
  store.transaction(() => {
    store.save(SRC, { ...empty, jobs: [job(DLG)] }, {}, true);
    store.upsert(SRC, [{ ...job(''), route: undefined }], undefined, true);
  });
  expect(store.index(SRC)).toEqual([]);
});

it('同轮旧终态不能覆盖数据库中的运行状态', async () => {
  const rec = open();
  const old = job(DLG);
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ ...empty, jobs: [old] }));
  await rec.saveJobs(SRC, { ...empty, jobs: [{ ...old, state: 'running', endedAt: undefined }] });
  expect(await rec.readIndex(SRC)).toEqual([expect.objectContaining({ state: 'running' })]);
});

it.each(['先读', '先写', '旧索引'])('索引%s以数据库终态为准', async mode => {
  const rec = open();
  const done = job(DLG);
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ ...empty, jobs: [{ ...done, state: 'running', endedAt: undefined }] }));
  if (mode === '旧索引') fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify([{ ...done, state: 'running', endedAt: undefined }]));
  await rec.saveJobs(SRC, { ...empty, jobs: [done] });
  if (mode === '先写') await rec.upsertIndex(SRC, [{ ...done, route: undefined, toolUseId: 'other' }]);
  expect((await rec.readIndex(SRC)).find(e => e.toolUseId === done.toolUseId)).toMatchObject({ state: 'done', endedAt: 2 });
});

it.each([true, false])('同工具不同委派取新，新在前=%s', async first => {
  const rec = open();
  const old = job(DLG), live = { ...job(AGY), startedAt: 3, state: 'running', endedAt: undefined };
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ ...empty, jobs: first ? [live, old] : [old, live] }));
  expect(await rec.readIndex(SRC)).toEqual([expect.objectContaining({ conversationId: AGY, startedAt: 3, state: 'running' })]);
});

it.each([true, false])('只有旧索引，同工具路线随整条取新，新在前=%s', async first => {
  const rec = open();
  const old = { ...job(DLG), route: { backend: 'codex', accountId: 'bbbb' } };
  const live = { ...job(AGY), startedAt: 3, state: 'running', endedAt: undefined, route: { backend: 'claude', accountId: 'aaaa' } };
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify(first ? [live, old] : [old, live]));
  expect(await rec.readIndex(SRC)).toEqual([live]);
  fs.mkdirSync(path.join(dir, OTHER));
  fs.writeFileSync(path.join(dir, OTHER, 'index.json'), JSON.stringify(first ? [live, old] : [old, live]));
  await rec.saveJobs(OTHER, { ...empty, jobs: [{ ...job(AGY), startedAt: 3, endedAt: 9 }] });
  expect(await rec.readIndex(OTHER)).toEqual([{ ...live, state: 'done', endedAt: 9 }]);
});

it.each([true, false])('同轮旧索引采用最新快照的路线，新在前=%s', async first => {
  const rec = open();
  const done = { ...job(DLG), route: { backend: 'claude', accountId: 'aaaa' } };
  const live = { ...done, endedAt: undefined, state: 'running', route: { backend: 'codex', accountId: 'bbbb' } };
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify(first ? [done, live] : [live, done]));
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ ...empty, jobs: [job(DLG)] }));
  expect(rec.readJobs(SRC)?.jobs).toEqual([job(DLG)]);
  expect(await rec.readIndex(SRC)).toEqual([done]);
});

it.each(['早轮', '无时间', '晚于结束', '重叠', '同委派跨轮', '本轮', '单轮'])('过程路线只归属可判定的轮次：%s', async mode => {
  const rec = open();
  const latest = { ...job(DLG), startedAt: 3000, endedAt: 4000 };
  const prior = { ...job(mode === '同委派跨轮' ? DLG : AGY), startedAt: 1000, endedAt: mode === '重叠' ? 3600 : 2000 };
  const event = (id: string, ts?: number) => JSON.stringify({ type: 'system', subtype: 'cosyee_delegate_route',
    backend: 'codex', account_id: id, timestamp: ts ? new Date(ts).toISOString() : undefined });
  const lines = mode === '本轮' ? [event('aaaa', 3500), event('bbbb', 1500)] :
    [event('bbbb', mode === '无时间' || mode === '单轮' ? undefined : mode === '晚于结束' ? 4500 : mode === '重叠' ? 3500 : 1500)];
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ ...empty, jobs: mode === '单轮' ? [latest] : [latest, prior] }));
  fs.writeFileSync(path.join(dir, SRC, 'toolu_1.jsonl'), lines.join('\n'));
  const [entry] = await rec.readIndex(SRC);
  expect(entry).toMatchObject(latest);
  expect(entry?.route?.accountId).toBe(mode === '本轮' ? 'aaaa' : mode === '单轮' ? 'bbbb' : undefined);
});

it.each(['   ', ' mac-mini '])('旧索引远端机器名去空白：%s', async accountId => {
  const rec = open();
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify([{ ...job(DLG), route: { backend: 'remote', accountId } }]));
  expect((await rec.readIndex(SRC))[0]?.route).toEqual(accountId.trim() ? { backend: 'remote', accountId: 'mac-mini' } : undefined);
});

it.each([true, false])('旧索引结构校验后有有效项=%s', async valid => {
  const rec = open();
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify(valid ? [{}, job(AGY)] : [{}]));
  fs.writeFileSync(path.join(dir, SRC, 'jobs.json'), JSON.stringify({ ...empty, jobs: [job(DLG)] }));
  expect(await rec.readIndex(SRC)).toEqual([job(valid ? AGY : DLG)]);
});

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

it.each(['先读', '目录拒绝', '任务拒绝', '半截', '无索引半截', '索引拒绝', '写版本失败'])('旧历史和归属重开可读：%s', async mode => {
  legacy();
  const rec = open();
  const file = path.join(dir, SRC, 'jobs.json');
  const text = fs.readFileSync(file, 'utf8');
  if (!['目录拒绝', '无索引半截'].includes(mode)) fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify([job(DLG)]));
  if (mode === '先读') expect(await rec.readIndex(SRC)).toEqual([job(DLG)]);
  if (mode.includes('半截')) fs.writeFileSync(file, text.slice(0, -1));
  const denied = Object.assign(new Error(), { code: 'EACCES' });
  if (mode === '目录拒绝') vi.spyOn(fs.promises, 'readdir').mockRejectedValue(denied);
  if (mode === '索引拒绝') vi.spyOn(fs.promises, 'readFile').mockRejectedValue(denied);
  if (mode === '任务拒绝') vi.spyOn(fs.promises, 'readFile').mockResolvedValueOnce(JSON.stringify([job(DLG)])).mockRejectedValue(denied);
  const db = rec['store']['db'];
  if (mode === '写版本失败') db.exec(`CREATE TRIGGER broken BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT,'rollback'); END`);
  await rec.saveJobs(SRC, { ...empty, jobs: [{ ...job(OTHER), toolUseId: 'new' }] });
  await rec.indexMtime(SRC);
  expect.soft(!!rec['store'].stamp(SRC, true)).toBe(mode === '先读');
  if (mode === '写版本失败') db.exec('DROP TRIGGER broken');
  await rec.close();
  vi.restoreAllMocks();
  fs.writeFileSync(file, text);
  const reader = open();
  expect((await reader.readIndex(SRC)).map(j => j.toolUseId)).toEqual(expect.arrayContaining(['toolu_1', 'new']));
  expect(reader['store'].stamp(SRC, true)).toBeGreaterThan(0);
  const { ids, results } = reader.ports(SRC);
  expect.soft(await ids.readId(DLG)).toEqual(idRec);
  expect(await results.readResult(RES)).toBe('旧结果全文');
});

it.each(['查缺', '异步加载'])('%s不缓存同大小同时间的损坏任务', async mode => {
  legacy();
  const rec = open();
  const file = path.join(dir, SRC, 'jobs.json');
  const text = fs.readFileSync(file, 'utf8');
  if (mode === '查缺') {
    vi.spyOn(fs.promises, 'stat').mockRejectedValue(new Error('busy'));
    await rec.saveJobs(SRC, empty);
    await rec.indexMtime(SRC);
  }
  for (const data of [text.slice(0, -1) + ' ', text]) {
    fs.writeFileSync(file, data);
    fs.utimesSync(file, 10, 10);
    if (mode === '异步加载') expect(!!await rec['readJobsAsync'](SRC)).toBe(data === text);
    else expect(await rec.ports(SRC).ids.readId(DLG)).toEqual(data === text ? idRec : null);
  }
});

it('单独更新活动索引不会把尚未导入的旧任务标成已加载', async () => {
  legacy();
  const rec = open();
  const store = rec['store'];
  store.transaction(() => store.upsert(SRC, [{ ...job(OTHER), toolUseId: 'new', route: undefined }]));
  expect(store.loaded(SRC)).toBe(false);
  expect(rec.readJobs(SRC)?.jobs).toHaveLength(2);
});

it('旧文件时间更晚也不覆盖已提交的真实历史', async () => {
  const rec = open();
  fs.mkdirSync(path.join(dir, SRC));
  fs.writeFileSync(path.join(dir, SRC, 'index.json'), JSON.stringify([{ ...job(AGY), startedAt: 5, endedAt: 6 }]));
  await rec.saveJobs(SRC, { ...empty, jobs: [job(DLG)] });
  expect(await rec.readIndex(SRC)).toEqual([job(DLG)]);
});

it('旧文件读完后删除会话，回填事务不得写完成标记或归属', async () => {
  legacy();
  const rec = open();
  const read = rec['backfillIndex'].bind(rec);
  let deleting: Promise<void> | undefined;
  rec['backfillIndex'] = async (...args) => {
    const data = await read(...args);
    deleting = rec.deleteSession(SRC);
    return data;
  };
  expect(await rec.readIndex(SRC)).toEqual([]);
  expect(deleting).toBeDefined();
  await deleting;
  expect(rec['store'].stamp(SRC, true)).toBe(0);
});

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
  ports.ids.createId(DLG, idRec);
  await ports.persist.save(empty, result(`res_${'c'.repeat(32)}`, '新结果'));
  await ports.ids.saveId(DLG, { ...idRec, sessionId: 's2' });
  await rec.deleteSession(SRC);
  expect(rec.readJobs(SRC)).toBeNull();
  expect(rec.listJobSessions()).toEqual([]);
  await rec.close();
  expect(open().readJobs(SRC)).toBeNull();
  expect(fingerprint()).toEqual(before);
});

it('旧快照、裸编号和全局文件不建立归属', async () => {
  legacy();
  const rec = open();
  rec.readJobs(SRC);
  for (const id of [SRC, FORK]) {
    const { results, ids } = rec.ports(id);
    expect(await results.readResult(RES)).toBeNull();
    expect(await results.readResult(RES2)).toBeNull();
    expect(await ids.readId(DLG)).toBeNull();
    expect(await ids.readId(AGY)).toBeNull();
  }
  const other = rec.ports(OTHER);
  expect(await other.results.readResult(RES)).toBeNull();
  expect(await other.ids.readId(DLG)).toBeNull();
  expect(await other.ids.readId(AGY)).toBeNull();
});

it('分支独立创建，来源删除前后都不能互读', async () => {
  legacy();
  const rec = open();
  const src = rec.ports(SRC), fork = rec.ports(FORK);
  src.ids.createId(DLG, idRec);
  const own = `dlg_${'b'.repeat(24)}`;
  fork.ids.createId(own, idRec);
  expect(() => fork.ids.createId(DLG, idRec)).toThrow();
  await expect(fork.ids.saveId(DLG, idRec)).rejects.toThrow();
  await src.persist.save({ jobs: [], pendingNotifications: [notice(RES)] }, result(`res_${'c'.repeat(32)}`, '来源新结果'));
  await expect(fork.persist.save(empty, result(RES2, '越权'))).rejects.toThrow();
  await fork.persist.save(empty, { results: [{ id: RES2, conversationId: own, text: '分支结果' }] });
  expect(await fork.ids.readId(DLG)).toBeNull();
  expect(await fork.results.readResult(RES2)).toBe('分支结果');
  expect(await src.results.readResult(RES2)).toBeNull();
  await rec.deleteSession(SRC);
  expect(await fork.results.readResult(`res_${'c'.repeat(32)}`)).toBeNull();
  expect(await fork.results.readResult(RES)).toBeNull();
});

it('没加载过就删除，不为分支导入归属', async () => {
  legacy();
  const rec = open();
  await rec.deleteSession(SRC);
  expect(await rec.ports(FORK).results.readResult(RES)).toBeNull();
  expect(await rec.ports(OTHER).results.readResult(RES)).toBeNull();
});

it('分支和再分支不继承列表、未读、通知、别名和结果', async () => {
  const rec = open(), a = start(rec, SRC), n = await a.run();
  for (const sid of [FORK, OTHER]) {
    const b = start(rec, sid);
    expect(b.jobs.list()).toEqual([]);
    expect(b.jobs.pendingNotifications()).toEqual([]);
    expect(b.jobs.unreadResultIds(sid)).toEqual([]);
    expect(b.jobs.stopByToolUse(n.toolUseId)).toBe(false);
    expect(b.jobs.sendByToolUse(n.toolUseId, 'x')).toBe(false);
    for (const offset of [0, 16000, 99999]) expect(await b.call('delegate_result', { result_id: n.resultId, offset })).toContain('Unknown');
    for (const tool of ['delegate', 'delegate_send', 'delegate_stop']) {
      const call = (conversation_id: string) => b.call(tool, { conversation_id, message: 'x', prompt: 'p', description: 'd' });
      expect((await call(n.conversationId)).replaceAll(n.conversationId, DLG)).toBe(await call(DLG));
    }
    expect(b.jobs.list()).toEqual([]);
  }
  expect(a.jobs.pendingNotifications()).toHaveLength(1);
});

it('运行中分叉不能通过原始工具编号或追加别名操作，完成只通知来源', async () => {
  const rec = open();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const a = start(rec, SRC, gate);
  await a.call('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p' });
  const cid = a.jobs.list()[0]!.conversationId;
  await a.call('delegate_send', { conversation_id: cid, message: '排队', mode: 'queue' });
  const b = start(rec, FORK);
  expect(b.jobs.list()).toEqual([]);
  for (const tool of ['toolu_delegate', 'toolu_delegate_send']) {
    expect(b.jobs.sendByToolUse(tool, '越权')).toBe(false);
    expect(b.jobs.stopByToolUse(tool)).toBe(false);
    expect(a.jobs.sendByToolUse(tool, '合法', 'queue')).toBe(true);
  }
  expect(await b.call('delegate_stop', { conversation_id: cid })).toContain('Unknown');
  finish();
  await expect.poll(() => a.jobs.pendingNotifications().length).toBe(1);
  expect(b.jobs.pendingNotifications()).toEqual([]);
  await a.jobs.flushPersist();
});

it('归属失效后原始工具编号和追加别名都不能发送或停止', async () => {
  const rec = open();
  let finish!: () => void;
  const a = start(rec, SRC, new Promise<void>(resolve => { finish = resolve; }));
  await a.call('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p' });
  const cid = a.jobs.list()[0]!.conversationId;
  await a.call('delegate_send', { conversation_id: cid, message: '排队', mode: 'queue' });
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  try {
    db.prepare('INSERT INTO conversations SELECT ?,id,data,at FROM conversations WHERE owner=?').run(FORK, SRC);
    for (const tool of ['toolu_delegate_send', 'toolu_delegate']) {
      expect(a.jobs.sendByToolUse(tool, '越权', 'queue')).toBe(false);
      expect(a.jobs.stopByToolUse(tool)).toBe(false);
    }
  } finally {
    db.prepare('DELETE FROM conversations WHERE owner=?').run(FORK);
    db.close();
    finish();
  }
  await expect.poll(() => a.jobs.pendingNotifications().length).toBe(1);
  await a.jobs.flushPersist();
});

it('新库不建授权表，旧授权不生效也不删除', async () => {
  const rec = open();
  const src = rec.ports(SRC), target = rec.ports(OTHER);
  src.ids.createId(DLG, idRec);
  await src.persist.save(empty, result(RES, '带过去的'));
  await src.persist.save(empty, result(RES2, '没带的'));
  expect(await target.results.readResult(RES)).toBeNull();
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  db.exec('CREATE TABLE grants(target,source,id,kind)');
  db.prepare('INSERT INTO grants VALUES(?,?,?,?)').run(OTHER, SRC, RES, 'results');
  expect(await target.results.readResult(RES)).toBeNull();
  await rec.deleteSession(SRC);
  expect(await target.results.readResult(RES)).toBeNull();
  expect(await target.ids.readId(DLG)).toBeNull();
  expect(db.prepare('SELECT count(*) AS n FROM grants').get()?.n).toBe(1);
  db.close();
  expect(await target.results.readResult(RES2)).toBeNull();
});

it('过期清理只清正文，不清归属', async () => {
  const day = 86_400_000;
  const old = new DelegateRecorder(dir, undefined, { now: () => 0 });
  old.createId(DLG, idRec, SRC);
  await old.saveJobs(SRC, empty, result(RES, '旧'));
  await old.close();
  const rec = new DelegateRecorder(dir, undefined, { now: () => 31 * day });
  for (const id of [SRC, OTHER]) {
    expect(await rec.ports(id).results.readResult(RES)).toBeNull();
    expect(await rec.ports(id).ids.readId(DLG)).toEqual(id === SRC ? idRec : null);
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

it('两个归属均拒绝，已缓存的映射、列表和结果也失效', async () => {
  const rec = open(), a = start(rec, SRC);
  const n = await a.run();
  const cache = a.jobs['persistence'];
  expect(await cache.resolveIdRecord(n.conversationId)).toBeTruthy();
  expect(cache.getId(n.conversationId)).toBeTruthy();
  expect(cache.getCachedResult(n.resultId!)).toBeTruthy();
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  db.prepare('INSERT INTO conversations SELECT ?,id,data,at FROM conversations WHERE owner=?').run(FORK, SRC);
  db.close();
  expect(a.jobs.list()).toEqual([]);
  expect(await cache.resolveIdRecord(n.conversationId)).toBeNull();
  expect(cache.getId(n.conversationId)).toBeUndefined();
  expect(cache.getCachedResult(n.resultId!)).toBeUndefined();
  for (const id of [SRC, FORK]) expect(await rec.ports(id).ids.readId(n.conversationId)).toBeNull();
  expect(await a.call('delegate_result', { result_id: n.resultId })).toContain('Unknown');
  expect(await a.call('delegate_send', { conversation_id: n.conversationId, message: 'x' })).toContain('Unknown');
});

it('过程和系统提示按当前会话检查工具索引，等待后归属冲突不回传', async () => {
  const rec = open(), a = start(rec, SRC), n = await a.run();
  const read = vi.fn(async () => '正文');
  expect(await rec.ownedRecord(FORK, n.toolUseId, read)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(await rec.ownedRecord(SRC, n.toolUseId, read)).toBe('正文');
  const pending = rec.ownedRecord(SRC, n.toolUseId, read);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  db.prepare('INSERT INTO conversations SELECT ?,id,data,at FROM conversations WHERE owner=?').run(FORK, SRC);
  db.close();
  expect(await pending).toBeNull();
  expect(await rec.ownedIndex(SRC)).toEqual([]);
});

it('双连接同时首次创建同一编号，只有一个会话获得归属', async () => {
  const rec = open();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData: { url, dir, gate, owner, id, record } } = require('node:worker_threads');
    require('tsx/cjs');
    const { DelegateStore } = require(require('node:url').fileURLToPath(url));
    const store = new DelegateStore(dir, Date.now);
    try {
      parentPort.postMessage('ready');
      Atomics.wait(gate, 0, 0, 5000);
      store.createId(owner, id, record);
      parentPort.postMessage(true);
    } catch { parentPort.postMessage(false); }
    finally { store.close(); }
  `, { eval: true, execArgv: [], workerData: { url: new URL('./store.ts', import.meta.url).href, dir, gate, owner: FORK, id: DLG, record: idRec } });
  try {
    expect(await once(worker, 'message')).toEqual(['ready']);
    const pending = once(worker, 'message');
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    let created = false;
    try { rec.ports(SRC).ids.createId(DLG, idRec); created = true; } catch { /* 另一连接抢先 */ }
    expect(await pending).toEqual([!created]);
    expect(rec.owns(SRC, DLG)).toBe(created);
    expect(rec.owns(FORK, DLG)).toBe(!created);
    expect(() => rec.ports(created ? SRC : FORK).ids.createId(DLG, { ...idRec, sessionId: '覆盖' })).toThrow();
  } finally { await worker.terminate(); }
});

it('归属端口缺失不能启动委派', async () => {
  const a = start(null, SRC);
  expect(await a.call('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p' })).toContain('归属');
  expect(a.jobs.list()).toEqual([]);
  expect(a.requests()).toBe(0);
});

it('首次归属写失败时不创建任务，不申请名额', async () => {
  const rec = open(), a = start(rec, SRC);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  db.exec(`CREATE TRIGGER broken BEFORE INSERT ON conversations BEGIN SELECT RAISE(ABORT,'故障'); END`);
  try {
    expect(await a.call('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p' })).toContain('归属');
    expect(a.jobs.list()).toEqual([]);
    expect(a.requests()).toBe(0);
    db.exec('DROP TRIGGER broken');
    const n = await a.run();
    expect(a.requests()).toBeGreaterThan(0);
    expect(rec.owns(SRC, n.conversationId)).toBe(true);
  } finally { db.close(); }
});

/** 真任务表加真库，后端立即回一段长结果 */
function start(rec: DelegateRecorder | null, id: string, gate?: Promise<void>) {
  const finished: DelegateNotification[] = [];
  const text = '长'.repeat(20_000);
  const backend: DelegateBackend = { id: 'fake', label: 'Fake', available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => {
      if (gate) await gate;
      return { stopReason: 'end_turn', response: text, sessionId: 's1', toolCalls: 0 };
    } };
  const ctx: DelegateCtx = { cwd: '/work', backend, agents: { configDir: '', cwd: '', disabled: [] } };
  const limiter = new WorkspaceLimiter();
  const immediate = vi.spyOn(limiter, 'tryAcquireAny'), waiting = vi.spyOn(limiter, 'acquireAny');
  const requests = () => immediate.mock.calls.length + waiting.mock.calls.length;
  const jobs = new DelegateJobs({ git: async () => { throw new Error('no git'); }, limiter,
    onFinish: n => finished.push(n), ...rec?.ports(id) });
  const call = (name: string, args: Record<string, unknown>) =>
    jobs.callTool(name, args, ctx, `toolu_${name}`, new AbortController().signal).then(r => JSON.stringify(r));
  const run = async () => {
    await call('delegate', { agent: 'general-purpose', description: 'd', prompt: 'p', run_in_background: true });
    await expect.poll(() => finished.length, { timeout: 3000 }).toBe(1);
    await jobs.flushPersist();
    return finished[0]!;
  };
  return { jobs, call, run, text, requests };
}

it.each(['jobs', 'history', 'notices'])('%s 写失败：任务、索引和结果一起回滚，确认后重试并重开', async table => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const rec = open();
  const { jobs, run, text } = start(rec, SRC);
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  db.exec(`CREATE TRIGGER broken BEFORE INSERT ON ${table} WHEN json_extract(NEW.data,'$.${table === 'notices' ? 'status' : 'state'}')='done' BEGIN SELECT RAISE(ABORT,'磁盘故障'); END`);
  const n = await run();
  // 通知单独触发下一批保存，此前收尾已经提交终态。
  const before = table === 'notices' ? 'done' : 'running';
  expect.soft(rec.readJobs(SRC)?.jobs[0]?.state).toBe(before);
  expect.soft(rec['store'].index(SRC)[0]?.state).toBe(before);
  expect(db.prepare('SELECT count(*) AS n FROM results').get()!.n).toBe(0);
  expect(rec.readJobs(SRC)?.pendingNotifications ?? []).toEqual([]);
  expect(warn.mock.calls.filter(c => String(c[0]).includes('落盘失败'))).toHaveLength(1);

  db.exec('DROP TRIGGER broken');
  db.close();
  jobs.ackNotification(n);
  await jobs.flushPersist();
  expect(await rec.ports(SRC).results.readResult(n.resultId!)).toContain(text);
  expect(rec.readJobs(SRC)!.unreadNotifications).toMatchObject([{ resultId: n.resultId }]);
  const check = async (reader: DelegateRecorder) => {
    expect(reader.readJobs(SRC)?.jobs[0]?.state).toBe('done');
    expect((await reader.readIndex(SRC))[0]?.state).toBe('done');
  };
  await check(rec);
  await rec.close();
  await check(open());
});

it('同编号同时间重复保存和同批改回原值均不重写历史或推进版本', async () => {
  const rec = open();
  const pair = [job(DLG), job(AGY)];
  const data = { ...empty, jobs: pair };
  await rec.saveJobs(SRC, data);
  const version = await rec.indexMtime(SRC);
  const merge = vi.spyOn(rec['store'], 'upsert');
  await rec.saveJobs(SRC, data);
  expect.soft(merge).not.toHaveBeenCalled();
  await rec.saveJobs(SRC, { ...empty, jobs: [{ ...job(DLG), description: '仅修改前一条' }, job(AGY)] });
  expect(await rec.readIndex(SRC)).toEqual([job(AGY)]);
  expect.soft(await rec.indexMtime(SRC)).toBe(version);
  rec['store']['db'].exec(`CREATE TRIGGER noop BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT,'重复写入'); END`);
  await rec.upsertIndex(SRC, pair.map(j => ({ ...j, route: undefined })));
  expect(await rec.indexMtime(SRC)).toBe(version);
  expect(await rec.readIndex(SRC)).toEqual([job(AGY)]);
});

it('重开首次读修正旧版遗留的运行中索引，不写无关轮次', async () => {
  const rec = open();
  const done = job(DLG);
  await rec.saveJobs(SRC, { ...empty, jobs: [done] });
  await rec.upsertIndex(SRC, [{ ...done, route: undefined }, { ...job(AGY), toolUseId: 'other', route: undefined }]);
  await rec.close();
  const db = new DatabaseSync(path.join(dir, 'delegates-v2.sqlite'));
  db.exec(`UPDATE history SET data=json_remove(json_set(data,'$.state','running'),'$.endedAt') WHERE id='toolu_1';
    CREATE TRIGGER unrelated BEFORE INSERT ON history WHEN NEW.id='other' BEGIN SELECT RAISE(ABORT,'无关记录'); END`);
  db.close();
  const reader = open();
  const repair = vi.spyOn(reader['store'], 'repairIndex');
  await reader.saveJobs(SRC, { ...empty, jobs: [done] });
  expect(reader['store'].index(SRC)[0]?.state).toBe('running');
  expect((await reader.readIndex(SRC))[0]).toEqual(done);
  expect(reader['store'].index(SRC)[0]).toEqual(done);
  await reader.readIndex(SRC);
  expect(repair).toHaveBeenCalledTimes(1);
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
  expect(await start(rec, FORK).call('delegate_result', { result_id: n.resultId })).toContain('Unknown');
  const other = start(rec, OTHER);
  expect(await other.call('delegate_result', { result_id: n.resultId })).toContain(`Unknown result_id ${n.resultId}`);
  expect(await other.call('delegate_send', { conversation_id: n.conversationId, message: 'hi' })).toContain(`Unknown conversation_id ${n.conversationId}`);
  expect(await other.call('delegate_send', { conversation_id: AGY, message: 'hi' })).toContain(`Unknown conversation_id ${AGY}`);
});
