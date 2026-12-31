import { testDrainGate } from '../testing/drainGate.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AUTO_CONTINUE_TEXT, formatDelegateNotification, MAIN_ENGINES, MAIN_ENGINE_IDS, type MainEngineId, type CompressionProgress, type EngineCompaction } from '@cosyee/shared';
import type { CompactionRecord } from '../../session/coordinator/compaction.js';
import type { RunnerInit, TurnEndInfo } from '../../claude/runnerTypes.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import { PromptStore } from '../../claude/promptStore.js';
import { notSent, type DriverEvent } from '../contract.js';
import { ADAPTER_DECLARATIONS } from '../adapters/declarations.js';
import { fixture } from '../runtime/fake-adapter.js';
import { createDecisionHost } from './decisions.js';
import { createV2MainEngine, type StartInputs } from './mainEngine.js';

type Emit = (event: DriverEvent) => void;
type Compact = (emit: Emit) => Promise<void> | void;
type Prompt = (deliver: () => Promise<void>) => Promise<void>;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const hint = '【纪要】先读 /work/notes.md';
const config = { model: 'one', effort: 'default' } as const;
function acceptNotice(h: Awaited<ReturnType<typeof open>>, text: string, messageId: string) {
  return h.f.registry.mailbox.accept({ sessionId: h.sessionId, messageId, text, config, mode: 'next', source: 'system', external: true });
}
const event = (phase: EngineCompaction['phase']): DriverEvent => ({ kind: 'compaction', data: { trigger: 'manual', phase } });
const done: Compact = emit => { emit(event('running')); emit(event('done')); };
const failed: Compact = emit => { emit(event('running')); emit(event('failed')); };

/** 真运行时加模拟驱动。同一个 database 再开一次就是重启 */
async function open(o: { isNew?: boolean; delegateStatus?: () => string; paused?: () => boolean; admit?: () => boolean; sessionId?: string; engine?: MainEngineId; claude?: boolean; jobs?: DelegateJobs; database?: string; compact?: Compact; prompt?: Prompt; compacted?: boolean; notes?: string; agy?: boolean; promptStore?: PromptStore; inputs?: () => StartInputs; recordAllowed?: () => boolean } = {}) {
  const database = o.database ?? join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const f = fixture(true, { database });
  const { store } = f.registry;
  const sessionId = o.sessionId ?? (o.agy ? basename(database, '.sqlite') : 's');
  const type = o.engine ?? (o.claude ? 'claude' : o.agy ? 'agy' : f.type);
  // 仅在本测试文件登记模拟驱动；使用普通压缩策略，不创建运行时历史投影。
  if (type === f.type && !Object.hasOwn(MAIN_ENGINES, type)) {
    Object.defineProperty(MAIN_ENGINES, type, { value: MAIN_ENGINES.pi, configurable: true });
    Object.defineProperty(ADAPTER_DECLARATIONS, type, {
      value: { ...ADAPTER_DECLARATIONS.pi, history: 'native' }, configurable: true,
    });
  }
  if (!o.database) store.save({ sessionId, kind: 'chat', account: { type, machine: f.registry.machine, accountId: 'a' },
    cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1,
    native: o.agy ? { kind: 'session', id: 'original', extra: { pendingSummary: '上一次摘要' } } : { kind: 'session', id: 'native' } });
  let release!: () => void;
  const pauseCompact = () => {
    const gate = new Promise<void>(resolve => { release = resolve; });
    compact.mockImplementationOnce(async emit => { await gate; await (o.compact ?? done)(emit); });
  };
  const compact = vi.fn(o.compact ?? done);
  const focuses: (string | undefined)[] = [], errors: string[] = [], persistent: number[] = [];
  f.adapter.compactedAfter = vi.fn(async () => o.compacted ?? false);
  let notify!: Emit;
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const { start } = driver;
    driver.start = async (spec, emit) => {
      notify = emit;
      const live = await start(spec, emit);
      return { ...live, async compact(options) { focuses.push(options?.focus); await compact(emit); },
        prompt: input => o.prompt ? o.prompt(() => live.prompt(input)) : live.prompt(input) };
    };
    return driver;
  };
  if (o.engine || o.agy || o.claude) f.registry.register({ ...f.adapter, type, accounts:async () =>
    (await f.adapter.accounts()).map(a => ({ ...a, ref:{ ...a.ref, type } })) });
  const resets: number[] = [];
  const turnOk = vi.fn();
  const ends: TurnEndInfo[] = [], shown: string[] = [], progress: CompressionProgress[] = [];
  const drain = testDrainGate(f.registry.mailbox, sessionId);
  const main = createV2MainEngine({
    engine: type as MainEngineId, accountId: 'a', nativeId: () => undefined,
    init: { isNew: o.isNew, drainGate: drain.gate, sessionId, delegateJobs: o.jobs, decisionStore: { notes: { filePath: () => '/work/notes.md' } }, cwd: '/work', config, promptStore: o.promptStore, decisions: {
      compactContext: ({ phase }: { phase: string }) => (phase === 'before' ? '整理提示' : o.notes ?? hint), resetCycle() {},
    }, hooks: {
      onStatus: (_: unknown, error?: string) => { if (error) errors.push(error); }, onExit() {}, onSettings() {},
      // 与会话管理的重建条件一致
      onTasksEmpty: () => { if (main.resetPending && main.compactedAt > main.liveChangedAt && main.canReset()) { resets.push(1); main.shutdown(); } },
      onPersistentTasks: (n: number) => persistent.push(n), onTurnOk: turnOk, onTurnEnd: (info: TurnEndInfo) => ends.push(info),
      onEvent: (e: { type?: string; text?: string }) => { if (e?.type === 'cosyee_user') shown.push(e.text ?? ''); },
    } } as unknown as RunnerInit,
    recordAllowed: o.recordAllowed ?? (() => true),
    open: () => f.registry.session(sessionId), onCompression: p => progress.push(p), inputs: o.inputs,
    delegateStatus: o.delegateStatus,
    compactPaused: o.paused,
    compactAllowed: () => progress.at(-1)?.phase !== 'inject',
    compactRetryAllowed: (owner, record): boolean => (o.admit?.() ?? true) && owner === main && record.id === (store.readCompaction(sessionId) as { id?: string })?.id,
  });
  let live = true;
  const stop = async () => {
    if (!live) return;
    live = false;
    main.shutdown();
    await main.whenClosed().catch(() => {});
    await f.dispose();
  };
  cleanups.push(stop);
  /** 每次请求模型时新带的文字 */
  const asked = () => f.requests.map(r => r.messages.flatMap(m => m.content.map(p => (p.type === 'text' ? p.text : ''))).join(''));
  const phase = (expected: string) => expect.poll(() => progress.at(-1)?.phase, { timeout: 3000 }).toBe(expected);
  return { f, main, drain, compact, pauseCompact, releaseCompact: () => release(), focuses, errors, persistent, resets, turnOk, ends, shown, progress, asked, phase, stop, database, sessionId,
    emit: (e: DriverEvent) => notify(e), record: () => store.readCompaction(sessionId) };
}

it.each([1, 2])('无内存卡，持久暂停在手动压缩第 %i 次复核时生效', async at => {
  let checks = 0, armed = false;
  const h = await open({ paused: () => armed && ++checks >= at });
  armed = true;
  await expect(h.main.send('/compact', config, randomUUID(), 'next', 'compact-request')).rejects.toThrow(/暂停/);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.progress).toEqual([]);
  expect(h.main.canReset()).toBe(false);
});

it.each(['question', 'plan'] as const)('重启恢复旧 %s 卡，仅问题可答复一次', async kind => {
  const dir = join(process.env.COSYEE_HOME!, 'cosyee-prompts-' + randomUUID());
  const first = await open({ agy: true });
  const { database, sessionId } = first;
  await first.stop();
  const id = randomUUID();
  const input = kind === 'plan' ? { plan: '执行方案' } : { questions: [{ question: '选择', options: [{ label: '甲' }] }] };
  const promptStore = new PromptStore(dir);
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  writeFileSync(promptStore.filePath(sessionId), JSON.stringify({ prompts: [{ id, kind, input, createdAt: 100 }], notes: [] }));
  const h = await open({ agy: true, database, promptStore });
  if (kind === 'plan') {
    expect(h.main.promptItems()).toEqual([]);
    expect(h.main.reply(id, { kind: 'skip' })).toBe(false);
    expect(h.asked()).toEqual([]);
    await h.main.send('新消息', config, randomUUID(), 'next');
    await expect.poll(h.asked).toEqual(['新消息']);
    return;
  }
  expect(h.main.promptItems()).toMatchObject([{ id, kind, stale: true }]);
  const reply = { kind: 'answer' as const, answers: { 选择: '甲' } };
  expect(h.main.reply(id, reply)).toBe(true);
  expect(h.main.reply(id, reply)).toBe(false);
  await expect.poll(h.asked).toEqual(['{"选择":"甲"}']);
  await expect.poll(() => promptStore.read(sessionId).prompts).toEqual([]);
  await h.stop();
  const again = await open({ agy: true, database, promptStore: new PromptStore(dir) });
  expect(again.main.promptItems()).toEqual([]);
  expect(again.main.reply(id, reply)).toBe(false);
  expect(again.asked()).toEqual([]);
});

it.each(['设置先', '受理先'] as const)('同毫秒两次改配置与信箱受理并发，按调用次序准备：%s', async order => {
  const { main, f, sessionId } = await open();
  const { mailbox, store } = f.registry;
  mailbox.applyHoldSync(sessionId, 'restart');
  const arrival = () => mailbox.accept({ sessionId, messageId: 'msg', text: '原文', mode: 'later', config });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  let accepted;
  try {
    await main.configureLive({ model: config.model }, () => true);
    if (order === '受理先') accepted = arrival();
    await main.configureLive({ model: 'two' }, () => true);
    if (order === '设置先') accepted = arrival();
  } finally { clock.mockRestore(); }
  await accepted;
  const item = store.inputState(sessionId, 'msg').item!;
  await main.prepareMainDelivery(item, config, false, () => true);
  const expected = order === '设置先' ? 'one' : 'two';
  expect(main.config.model).toBe(expected);
  expect((await (await f.registry.session(sessionId)).info()).model).toBe(expected);
});

type Harness = Awaited<ReturnType<typeof open>>;
async function sendAndWait(h: Harness, text: string) {
  const count = h.f.requests.length;
  h.main.send(text, config);
  await expect.poll(() => h.f.requests.length > count && h.main.status === 'idle', { interval: 10 }).toBe(true);
  return h.asked().at(-1)!;
}

it.each(['恢复', '收尾再失败', '同号改写'])('inject 首次落盘失败后按本次 compact 原件解扣：%s', async mode => {
  const h = await open();
  await sendAndWait(h, '开始');
  const { mailbox, store } = h.f.registry;
  const session = await h.f.registry.session(h.sessionId);
  const save = session.saveCompaction.bind(session);
  let failures = 0;
  let prior: CompactionRecord | undefined;
  let changed: CompactionRecord | undefined;
  vi.spyOn(session, 'saveCompaction').mockImplementation(record => {
    if (((record as CompactionRecord | null)?.stage === 'inject' || record === null) && failures < (mode === '收尾再失败' ? 2 : 1)) {
      prior = h.record() as CompactionRecord;
      failures++;
      throw Error('inject 写库暂时失败');
    }
    save(record);
  });
  const finish = mailbox.finishCompact.bind(mailbox);
  const released: string[][] = [];
  vi.spyOn(mailbox, 'finishCompact').mockImplementation(id => {
    if (failures) released.push([...mailbox.holdReasons(id)]);
    const result = finish(id);
    if (mode === '同号改写' && prior) {
      changed = { ...prior, resume: !prior.resume };
      store.writeCompaction(id, changed);
    }
    return result;
  });
  h.main.send('/compact', config);
  await h.phase(mode === '同号改写' ? 'failed' : 'done');
  expect(prior?.stage).toBe('compact');
  expect(released).toEqual([['compact']]);
  expect(mailbox.holdReasons(h.sessionId)).not.toContain('compact');
  if (mode === '同号改写') {
    expect(changed).toBeDefined();
    expect(h.record()).toEqual(changed);
    return;
  }
  await expect.poll(h.record).toBeUndefined();
  expect(failures).toBe(mode === '收尾再失败' ? 2 : 1);
  expect(await sendAndWait(h, '继续')).toBe('继续');
  expect(h.record()).toBeUndefined();
});

async function finishCompact(h: Harness) {
  const doneCount = () => h.progress.filter(p => p.phase === 'done').length;
  const count = doneCount();
  h.main.send('/compact 保留重点', config);
  await expect.poll(doneCount, { interval: 10, timeout: 3000 }).toBe(count + 1);
}

it.each(MAIN_ENGINE_IDS)('%s 摘要无编号时只补回本会话未读引用，不重发通知或注入结果正文', async engine => {
  const id = 'res_' + 'a'.repeat(32);
  const readId = 'res_' + 'b'.repeat(32);
  const sessionId = randomUUID();
  const jobs = new DelegateJobs({ sessionId, results: { readResult: async key => `正文-${key}` },
    persist: { load: () => ({ jobs: [], pendingNotifications: [], unreadNotifications: [id, readId].map(resultId => ({
      resultId, result: '', conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), status: 'done', description: '已结束',
    })) }), save: async () => {} } as never });
  vi.spyOn(jobs, 'list').mockReturnValue(['running', 'resuming'].map(state => ({ state, conversationId: `job-${state}`, description: state })) as never);
  const read = (result_id: string) => jobs.callTool('AgentResult', { result_id }, {} as never, 'tool', new AbortController().signal);
  expect(jobs.unreadResultIds(sessionId)).toEqual([id, readId]);
  expect(jobs.unreadResultIds(randomUUID())).toEqual([]);
  expect(JSON.stringify(await read(readId))).toContain('正文-' + readId);
  expect(jobs.unreadResultIds(sessionId)).toEqual([id]);
  const delegateStatus = vi.fn(() => [...jobs.list().map(job => job.conversationId),
    ...jobs.unreadResultIds(sessionId).map(key => `result_id ${key}`)].join('\n'));
  const h = await open({ sessionId, engine, jobs, notes: '没有编号的摘要', delegateStatus });
  const first = await sendAndWait(h, '开始');
  expect(first).toContain(`result_id ${id}`);
  expect(first).not.toContain(readId);
  expect(first).not.toContain('正文-');
  expect(delegateStatus).toHaveBeenCalledTimes(1);
  delegateStatus.mockClear();
  await finishCompact(h);
  expect(delegateStatus).not.toHaveBeenCalled();
  expect(h.asked()).toEqual([first]);
  const text = await sendAndWait(h, '继续');
  expect(text).not.toContain('没有编号的摘要');
  expect(text).toContain('job-running');
  expect(text).toContain('job-resuming');
  expect(text).not.toContain('正文-');
  expect(text).not.toContain(readId);
  expect(text).toContain(`result_id ${id}`);
  expect(text.split(id)).toHaveLength(2);
  expect(await sendAndWait(h, '再继续')).not.toContain(id);
  expect(jobs.unreadResultIds(sessionId)).toEqual([id]);
  expect(jobs.pendingNotifications()).toEqual([]);
  expect(JSON.stringify(await read(text.match(/res_[a-f0-9]{32}/)![0]))).toContain('正文-' + id);
  expect(h.main.compactContext() ?? '').not.toContain(id);
  expect(jobs.pendingNotifications()).toEqual([]);
  await jobs.flushPersist();
});

it.each(MAIN_ENGINE_IDS)('%s 不回注其他会话的结果', async engine => {
  const id = 'res_' + 'c'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 'other', persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), status: 'done', result: '' }] }) } as never });
  const h = await open({ sessionId: randomUUID(), jobs, engine });
  expect(jobs.unreadResultIds('other')).toEqual([id]);
  await finishCompact(h);
  expect(await sendAndWait(h, '继续')).not.toContain(id);
  expect(h.main.compactContext() ?? '').not.toContain(id);
});

it('主会话单独续接中断回合，导入暂扣等待用户继续后才按序放行', async () => {
  const h = await open();
  const { store } = h.f.registry;
  store.start(h.sessionId, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  for (const messageId of ['imported', 'restart']) {
    store.enqueue(h.sessionId, { messageId, content: [{ type: 'text', text: messageId }], mode: 'queue', at: 1,
      state: 'held', heldReason: 'restart', meta: { holdReasons: [messageId] } });
  }
  await h.main.resumeInterrupted('old', '先续接', () => true, true);
  await expect.poll(h.asked).toEqual(['先续接']);
  const mailbox = h.f.registry.mailbox as import('../../session/mailbox.js').SessionMailbox;
  expect(mailbox.entries(h.sessionId)[0]?.heldReasons).toEqual(['imported']);
  mailbox.continueSession(h.sessionId);
  await expect.poll(h.asked).toEqual(['先续接', 'imported', 'restart']);
  expect(store.hasInflight(h.sessionId, 'old')).toBe(false);
  expect(store.pending(h.sessionId)).toEqual([]);
});

it('换号转重启先加后解，交接仍阻止投递，最后解扣才交付一次', async () => {
  const h = await open();
  await h.main.loadSession!();
  const lane = h.f.registry.mailbox;
  h.drain.setDraining(true, 'account');
  h.main.send('保留原件', config, 'pending', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'pending', held: 'switch' }]);
  const seen: string[][] = [];
  const refresh = lane.runtime!.refresh;
  vi.spyOn(lane.runtime!, 'refresh').mockImplementation(id => {
    seen.push([...lane.holdReasons(id)].sort());
    refresh(id);
  });
  h.drain.setDraining(true, 'restart');
  expect(seen).toEqual([['restart', 'switch'], ['restart']]);
  h.drain.handoff(true);
  await h.main.holdForHandoff();
  h.drain.setDraining(false);
  expect(lane.holdReasons(h.sessionId)).toEqual(['handoff']);
  expect(h.asked()).toEqual([]);
  h.main.clearHeldForRestart();
  h.drain.handoff(false);
  await expect.poll(h.asked).toEqual(['保留原件']);
  expect(h.main.queueItems()).toEqual([]);
});

it.each(MAIN_ENGINE_IDS)('%s 压缩暂扣的完成通知只带一次编号，重复投递不占下一条载体', async engine => {
  const sessionId = randomUUID();
  const id = 'res_' + 'e'.repeat(32);
  const notification = { resultId: id, conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), toolUseId: 'tool', description: '任务', status: 'done', result: '隐藏的正文' } as const;
  const body = formatDelegateNotification(notification);
  const jobs = new DelegateJobs({ sessionId, persist: { load: () => ({ jobs: [], pendingNotifications: [notification] }),
    save: async () => {} } as never });
  const h = await open({ sessionId, engine, jobs });
  h.pauseCompact();
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  await acceptNotice(h, body, id);
  jobs.ackNotification(notification);
  h.releaseCompact();
  await expect.poll(() => h.f.requests.length === 1 && h.main.status === 'idle', { interval: 10 }).toBe(true);
  const released = h.asked()[0]!;
  expect(released).toContain(body);
  expect(released).not.toContain('隐藏的正文');
  expect.soft(released.split(id)).toHaveLength(2);
  expect.soft(released).not.toContain('【未读委派结果】');
  expect(await sendAndWait(h, '下一轮')).not.toContain(id);
  await finishCompact(h);
  await acceptNotice(h, body, id);
  const follow = await sendAndWait(h, '正常消息');
  expect(follow).toBe('正常消息');
  expect(await sendAndWait(h, '再下一轮')).not.toContain(id);
  await jobs.flushPersist();
});

it('编号在后面的暂扣消息中时，首条载体不再列出', async () => {
  const id = 'res_' + 'f'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 's', persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), status: 'done', result: '' }] }) } as never });
  const h = await open({ claude: true, jobs });
  h.pauseCompact();
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  await acceptNotice(h, '先到的消息', 'first');
  await acceptNotice(h, `result_id: ${id}`, 'later');
  h.releaseCompact();
  await expect.poll(() => h.asked().join('').includes(`result_id: ${id}`), { interval: 10 }).toBe(true);
  expect(h.asked().join('')).not.toContain(hint);
  expect(h.asked().join('').split(id)).toHaveLength(2);
});

it('未接同步端口时不自行拼接其他未读编号', async () => {
  const ids = ['a', 'b'].map(c => 'res_' + c.repeat(32));
  const jobs = new DelegateJobs({ sessionId: 's', persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: ids.map(resultId => ({ resultId, conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), status: 'done', result: '' })) }) } as never });
  const h = await open({ claude: true, jobs });
  await finishCompact(h);
  const text = await sendAndWait(h, `读取 ${ids[0]}`);
  expect(text).toBe(`读取 ${ids[0]}`);
});

it('正文已写了唯一的未读编号时，这条送达后压缩就收尾，下一条不再补', async () => {
  const id = 'res_' + 'a'.repeat(32);
  const sessionId = randomUUID();
  const jobs = new DelegateJobs({ sessionId, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), status: 'done', result: '' }] }) } as never });
  const h = await open({ sessionId, engine: 'pi', jobs, notes: '' });
  h.main.send('/compact', config);
  await expect.poll(() => h.progress.at(-1)?.phase, { timeout: 3000 }).toBe('done');
  expect(await sendAndWait(h, `读取 ${id}`)).toBe(`读取 ${id}`);
  expect(h.record()).toBeUndefined();
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
});

it('同步失败时不能把未知当成空，成功提交下一条后才停止重试', async () => {
  const delegateStatus = vi.fn(() => 'task_id: task_active').mockImplementationOnce(() => { throw new Error('读取中断'); });
  const h = await open({ delegateStatus });
  await finishCompact(h);
  expect(await sendAndWait(h, '第一条')).toContain('不要据此重复派工');
  expect(await sendAndWait(h, '第二条')).toContain('task_id: task_active');
  expect(await sendAndWait(h, '第三条')).toBe('第三条');
  expect(delegateStatus).toHaveBeenCalledTimes(2);
});

it('同号换绑新建原生会话也按 Cosyee 会话查询在办工作', async () => {
  const sessionId = randomUUID();
  const jobs = new DelegateJobs({ sessionId });
  const delegateStatus = vi.fn(() => 'task_id: task_existing');
  const h = await open({ sessionId, isNew: true, jobs, delegateStatus });
  expect(await sendAndWait(h, '继续')).toContain('task_existing');
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
  expect(delegateStatus).toHaveBeenCalledOnce();
});

it('同号恢复只同步一次，确认换模后重新查询，同一模型重配不重复提示', async () => {
  const delegateStatus = vi.fn(() => 'task_id: task_active');
  const h = await open({ isNew: false, delegateStatus });
  expect(await sendAndWait(h, '恢复')).toContain('task_active');
  await h.main.configureLive({ model: config.model }, () => true);
  expect(await sendAndWait(h, '重连')).toBe('重连');
  await h.main.configureLive({ model: 'two' }, () => true);
  expect(h.main.config.model).toBe('two');
  const count = h.f.requests.length;
  h.main.send('换模后', { ...config, model: 'two' });
  await expect.poll(() => h.f.requests.length > count && h.main.status === 'idle').toBe(true);
  expect(h.asked().at(-1)).toContain('task_active');
  expect(delegateStatus).toHaveBeenCalledTimes(2);
});

it('无委派状态时不注入空提示，后续消息不再查询', async () => {
  const delegateStatus = vi.fn(() => '');
  const h = await open({ delegateStatus });
  await finishCompact(h);
  expect(await sendAndWait(h, '原文')).toBe('原文');
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
  expect(delegateStatus).toHaveBeenCalledOnce();
});

it.each(['', hint])('恢复中断回合时原文已有的编号不重复，开轮后压缩收尾（纪要：%s）', async notes => {
  const sessionId = randomUUID();
  const id = 'res_' + 'a'.repeat(32);
  const jobs = new DelegateJobs({ sessionId, persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), status: 'done', result: '' }] }) } as never });
  const h = await open({ sessionId, claude: true, jobs, notes });
  h.main.send('/compact', config);
  await expect.poll(() => h.progress.at(-1)?.phase, { timeout: 3000 }).toBe('done');
  expect(h.record()).toBeUndefined();
  const { store } = h.f.registry;
  store.start(sessionId, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  const count = h.f.requests.length;
  await h.main.resumeInterrupted('old', `原文 ${id}`, () => true);
  await expect.poll(() => h.f.requests.length > count && h.main.status === 'idle', { interval: 10 }).toBe(true);
  expect(h.asked().slice(count)).toEqual([`原文 ${id}`]);
  expect(store.hasInflight(sessionId, 'old')).toBe(false);
  expect(h.record()).toBeUndefined();
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
});

it.each(['受理', '取消', '关闭'])('旧回合延迟续接在解扣退避期间保持许可：%s', async action => {
  const h = await open({ notes: '' });
  const { store, mailbox } = h.f.registry;
  const row = store.get(h.sessionId)!;
  store.start(h.sessionId, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  store.writeCompaction(h.sessionId, { id: randomUUID(), stage: 'inject', origin: 'request', attempt: 1, startedAt: 1,
    resume: true, completedBinding: { engine: row.account.type, accountId: 'a', nativeId: row.native!.id } });
  mailbox.applyHoldSync(h.sessionId, 'compact');
  const clear = vi.spyOn(mailbox, 'clearHoldSync').mockImplementationOnce(() => { throw Error('解扣回滚'); });
  let allowed = true;
  try {
    const result = h.main.resumeInterrupted('old', '续接', () => allowed, true).finally(() => { allowed = false; });
    await expect.poll(() => h.main.compactRetryPending, { interval: 10 }).toBe(true);
    expect(allowed).toBe(true);
    if (action === '取消') h.main.interrupt();
    if (action === '关闭') h.main.shutdown();
    expect(await result).toBe(action === '受理');
    await expect.poll(() => h.main.compactRetryPending).toBe(false);
    if (action === '受理') await expect.poll(h.asked).toEqual(['续接']);
    else expect(h.asked()).toEqual([]);
  } finally { clear.mockRestore(); }
});

it('旧回合解扣重试已入链后同号修改，执行失配立即结清原续接许可', async () => {
  let queued = false;
  const h = await open({ notes: '', admit: () => {
    if (!queued && h.main.compactRetryPending) {
      queued = true;
      // 退避校验同步通过，命令链的 then 执行前替换同号原件。
      queueMicrotask(() => store.writeCompaction(h.sessionId, { ...h.record() as CompactionRecord, resume: false }));
    }
    return true;
  } });
  const { store, mailbox } = h.f.registry;
  const row = store.get(h.sessionId)!;
  store.start(h.sessionId, { turnId: 'old', startedBy: 'engine', startedAt: 1, messageIds: [] });
  store.writeCompaction(h.sessionId, { id: randomUUID(), stage: 'inject', origin: 'request', attempt: 1, startedAt: 1,
    resume: true, completedBinding: { engine: row.account.type, accountId: 'a', nativeId: row.native!.id } });
  mailbox.applyHoldSync(h.sessionId, 'compact');
  const clear = vi.spyOn(mailbox, 'clearHoldSync').mockImplementationOnce(() => { throw Error('解扣回滚'); });
  try {
    const result = h.main.resumeInterrupted('old', '续接', () => true, true);
    await h.phase('failed');
    await expect(result).resolves.toBe(false);
    expect(queued).toBe(true);
    expect(clear).toHaveBeenCalledOnce();
    expect(h.record()).toMatchObject({ resume: false });
    expect(h.main.compactRetryPending).toBe(false);
    expect(h.asked()).toEqual([]);
  } finally { clear.mockRestore(); }
});

it.each([['', '同号修改'], [hint, '同号修改'], ['', '换代'], [hint, '换代']])('自动续接 send 在途迟到受理，不删也不覆盖原件：%s %s', async (notes, change) => {
  const h = await open({ notes });
  const { store } = h.f.registry;
  const session = await h.f.registry.session(h.sessionId);
  const row = store.get(h.sessionId)!;
  store.writeCompaction(h.sessionId, { id: randomUUID(), stage: 'inject', origin: 'request', attempt: 1, startedAt: 1,
    resume: true, completedBinding: { engine: row.account.type, accountId: 'a', nativeId: row.native!.id } });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const send = vi.spyOn(session, 'send').mockImplementationOnce(async () => { await gate; return { state: 'queued' as const }; });
  try {
    h.main.startCompactRecovery(h.record() as CompactionRecord, store.bindingEpoch(h.sessionId));
    await expect.poll(() => send.mock.calls.length).toBe(1);
    if (change === '换代') vi.spyOn(store, 'bindingEpoch').mockReturnValue('new-epoch');
    else store.writeCompaction(h.sessionId, { ...h.record() as CompactionRecord, resume: false });
    const changed = h.record();
    finish();
    await h.phase('failed');
    expect(h.record()).toStrictEqual(changed);
    expect(h.progress.filter(p => p.phase === 'done')).toHaveLength(0);
  } finally { finish(); send.mockRestore(); }
});

it('无带回内容时解扣首次回滚：原记录留到第二次解扣，只自动续接一次', async () => {
  const h = await open({ notes: '' });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('工作', config);
  await expect.poll(() => h.f.requests.length).toBe(1);
  const lane = h.f.registry.mailbox;
  const finish = lane.finishCompact.bind(lane);
  const pending: unknown[] = [];
  const release = vi.spyOn(lane, 'finishCompact').mockImplementation(id => {
    pending.push(h.record());
    if (pending.length === 1) throw Error('解扣事务回滚');
    finish(id);
  });
  try {
    h.main.requestCompaction();
    h.f.release('turn');
    await h.phase('done');
    await expect.poll(() => h.f.requests.length).toBe(2);
    expect(pending).toHaveLength(2);
    expect(pending[0]).toMatchObject({ stage: 'inject', resume: true, work: { released: false,
      delivery: { kind: 'auto', state: 'unaccepted', messageId: expect.any(String) } } });
    expect(pending[1]).toEqual(pending[0]);
    expect(pending[1]).not.toHaveProperty('terminalClaimed');
    expect(h.compact).toHaveBeenCalledOnce();
    expect(h.progress.filter(p => p.phase === 'done')).toHaveLength(1);
    expect(h.record()).toBeUndefined();
  } finally { release.mockRestore(); }
});

it.each(['换代', '替换', '同号修改', '撤权', '停止', '换代后停止', '同号修改后停止'])('接管打开后首次解扣排队时%s，旧许可不可执行', async change => {
  let checks = 0;
  const h = await open({ notes: '', admit: () => {
    if (++checks === 1) queueMicrotask(() => {
      if (change.startsWith('换代')) vi.spyOn(store, 'bindingEpoch').mockReturnValue('new-epoch');
      if (change === '替换') store.writeCompaction(h.sessionId, { ...record, id: 'other' });
      if (change.startsWith('同号修改')) store.writeCompaction(h.sessionId, { ...record, resume: false });
      if (change.endsWith('停止')) h.main.interrupt();
    });
    return checks === 1 || change !== '撤权';
  } });
  const { store, mailbox } = h.f.registry;
  const row = store.get(h.sessionId)!;
  const record = { id: randomUUID(), stage: 'inject', origin: 'request', attempt: 1, startedAt: 1, resume: true,
    completedBinding: { engine: row.account.type, accountId: 'a', nativeId: row.native!.id } };
  store.writeCompaction(h.sessionId, record);
  const finish = vi.spyOn(mailbox, 'finishCompact');
  h.main.startCompactRecovery(h.record() as CompactionRecord, store.bindingEpoch(h.sessionId));
  await h.phase('failed');
  expect(h.f.requests).toHaveLength(0);
  expect(h.main.compactRetryPending).toBe(false);
  if (change === '停止') expect(h.record()).toBeUndefined();
  else {
    expect(finish).not.toHaveBeenCalled();
    expect(h.record()).toStrictEqual({ ...record, id: change === '替换' ? 'other' : record.id, resume: !change.startsWith('同号修改') });
  }
});

it.each(['同号修改', '换代'])('接管解扣回滚后%s，退避到期不再解扣也不改写记录', async change => {
  const h = await open({ notes: '' });
  const { store, mailbox } = h.f.registry;
  const row = store.get(h.sessionId)!;
  store.writeCompaction(h.sessionId, { id: randomUUID(), stage: 'inject', origin: 'request', attempt: 1, startedAt: 1,
    resume: true, completedBinding: { engine: row.account.type, accountId: 'a', nativeId: row.native!.id } });
  const finish = vi.spyOn(mailbox, 'finishCompact').mockImplementationOnce(() => { throw Error('解扣回滚'); });
  h.main.startCompactRecovery(h.record() as CompactionRecord, store.bindingEpoch(h.sessionId));
  await expect.poll(() => h.main.compactRetryPending, { interval: 10 }).toBe(true);
  if (change === '同号修改') store.writeCompaction(h.sessionId, { ...h.record() as CompactionRecord, resume: false });
  else vi.spyOn(store, 'bindingEpoch').mockReturnValue('new-epoch');
  const saved = h.record();
  await h.phase('failed');
  expect(h.main.compactRetryPending).toBe(false);
  expect(finish).toHaveBeenCalledOnce();
  expect(h.record()).toStrictEqual(saved);
  expect(h.f.requests).toHaveLength(0);
});

it.each(['无许可', '拒绝', '回滚'])('双扣只重试未兑现的 restart：%s', async mode => {
  const h = await open({ notes: '' });
  const { store, mailbox } = h.f.registry;
  h.pauseCompact();
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  store.enqueue(h.sessionId, { messageId: 'tail', mode: 'queue', at: 1, content: [{ type: 'text', text: '队尾' }],
    state: 'held', heldReason: 'restart', meta: { holdReasons: ['compact', 'restart'] } });
  const finish = vi.spyOn(mailbox, 'finishCompact');
  const permit = vi.spyOn(mailbox, 'recoveryPermit').mockImplementationOnce(() => mode === '无许可' ? undefined : () => {
    if (mode === '回滚') throw Error('重启解扣事务回滚');
    return false;
  });
  h.releaseCompact();
  await expect.poll(() => h.main.compactRetryPending, { interval: 10 }).toBe(true);
  expect(h.record()).toMatchObject({ stage: 'inject' });
  expect(mailbox.holdReasons(h.sessionId)).toContain('restart');
  expect(h.progress.at(-1)?.phase).toBe('compact');
  await h.phase('done');
  expect(permit).toHaveBeenCalledTimes(2);
  expect(finish).toHaveBeenCalledOnce();
  expect(mailbox.holdReasons(h.sessionId)).not.toContain('restart');
});

it.each([false, true])('空带回重启按原号核对，不重放解扣（已入箱 %s）', async accepted => {
  const first = await open({ notes: '' });
  const { database, sessionId } = first;
  const messageId = randomUUID();
  const store = first.f.registry.store;
  const row = store.get(sessionId)!;
  if (accepted) {
    first.main.send('已经受理', config, messageId);
    await expect.poll(() => store.seen(sessionId, messageId) && first.main.status === 'idle').toBe(true);
  }
  const record = { id: randomUUID(), stage: 'inject', origin: 'request', attempt: 1, startedAt: 1, resume: true,
    completedBinding: { engine: row.account.type, accountId: 'a', nativeId: row.native!.id },
    work: { released: true, delivery: { kind: 'auto', messageId, state: 'unaccepted' } } };
  store.writeCompaction(sessionId, record);
  await first.stop();
  const h = await open({ database, sessionId, notes: '' });
  const finish = vi.spyOn(h.f.registry.mailbox, 'finishCompact');
  h.main.startCompactRecovery(h.record() as CompactionRecord, h.f.registry.store.bindingEpoch(sessionId));
  await h.phase('done');
  expect(finish).not.toHaveBeenCalled();
  expect(h.f.registry.store.seen(sessionId, messageId)).toBe(true);
  await expect.poll(() => h.f.requests.length).toBe(accepted ? 0 : 1);
  expect(h.record()).toBeUndefined();
});

it('压缩后自动续接发送失败时保留原号待核对，不污染下一条消息', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('工作', config);
  await expect.poll(() => h.f.requests.length, { interval: 10 }).toBe(1);
  const session = await h.f.registry.session(h.sessionId);
  const send = vi.spyOn(session, 'send').mockRejectedValueOnce(new Error('发送失败'));
  try {
    h.main.requestCompaction();
    h.f.release('turn');
    await expect.poll(() => send.mock.calls.length === 1 && h.main.status === 'idle', { interval: 10 }).toBe(true);
  } finally { send.mockRestore(); }
  await h.phase('failed');
  expect(h.record()).toMatchObject({ stage: 'inject', work: { released: true } });
  expect(h.ends).toMatchObject([{ ok: true, compactedInTurn: false, turnId: expect.any(String) }]);
  expect(h.turnOk).toHaveBeenCalledOnce();
  h.drain.setDraining(true);
  h.drain.setDraining(false);
  expect(await sendAndWait(h, '继续')).toBe('继续');
  expect(h.asked()).toHaveLength(2);
  expect(h.ends).toHaveLength(2);
  expect(h.ends[1]!.turnId).not.toBe(h.ends[0]!.turnId);
  expect(h.progress.filter(p => p.phase === 'failed')).toHaveLength(1);
});

it.each(['send', 'sendSteer'] as const)('续接重复或原生自压缩时不通过 %s 附加纪要', async method => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('工作', config);
  await expect.poll(() => h.f.requests.length, { interval: 10 }).toBe(1);
  const session = await h.f.registry.session(h.sessionId);
  const send = vi.spyOn(session, method).mockResolvedValueOnce({ state: 'duplicate' });
  try {
    if (method === 'sendSteer') {
      h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
      await h.phase('done');
    } else h.main.requestCompaction();
    h.f.release('turn');
    await expect.poll(() => h.main.status).toBe('idle');
    if (method === 'send') await h.phase('failed');
    expect(send).toHaveBeenCalledTimes(method === 'send' ? 1 : 0);
  } finally { send.mockRestore(); }
  expect(await sendAndWait(h, '继续')).toBe('继续');
});

it('同号重投不得释放先前已受理但尚无消费事件的载体', async () => {
  let deliver: (() => Promise<void>) | undefined;
  let wait = false;
  // 已交给驱动但还没开轮，此时没有消费事件。
  const h = await open({ claude: true, prompt: async run => { if (wait) deliver = run; else await run(); } });
  await finishCompact(h);
  const count = h.f.requests.length;
  wait = true;
  await acceptNotice(h, '先投', 'first');
  await expect.poll(() => !!deliver, { interval: 10 }).toBe(true);
  await acceptNotice(h, '重投', 'first');
  await acceptNotice(h, '随后', 'second');
  expect(h.asked().slice(count)).toEqual([]);
  wait = false;
  await deliver!();
  await expect.poll(() => h.asked().slice(count).join('|').includes('随后') && h.main.status === 'idle', { interval: 10 }).toBe(true);
  const text = h.asked().slice(count).join('|');
  expect(text).not.toContain(hint);
  expect(text.indexOf('先投')).toBeLessThan(text.indexOf('随后'));
  expect(text).not.toContain('重投');
  expect(h.record()).toBeUndefined();
});

/** 压缩期间排进 m1，压完后它第一次投递确定没发出，仍留在队列 */
async function unsentCarrier() {
  let fails = 0;
  const h = await open({ delegateStatus: () => '委派同步', prompt: async run => {
    if (fails) { fails--; throw notSent(new Error('没有发出')); }
    await run();
  } });
  h.pauseCompact();
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  h.main.send('原文', config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  fails = 1;
  h.releaseCompact();
  await expect.poll(() => fails === 0 && h.main.status === 'idle', { interval: 10, timeout: 3000 }).toBe(true);
  expect(h.f.requests).toHaveLength(0);
  expect(h.record()).toBeUndefined();
  expect(h.main.queueItems()).toMatchObject([{ id: 'm1' }]);
  return h;
}

it('载体确定没发出后重投同一条，仍只由它带回一次委派同步', async () => {
  const h = await unsentCarrier();
  await h.main.sendNow('m1');
  await expect.poll(() => h.f.requests.length === 1 && h.main.status === 'idle', { interval: 10 }).toBe(true);
  expect(h.asked()).toEqual(['委派同步\n\n原文']);
  expect(h.record()).toBeUndefined();
  expect(await sendAndWait(h, '下一条')).toBe('下一条');
});

it('没发出的载体被撤回后，改由下一条消息带回委派同步', async () => {
  const h = await unsentCarrier();
  expect(await h.main.cancelQueued('m1')).toMatchObject({ ok: true });
  expect(h.record()).toBeUndefined();
  expect(await sendAndWait(h, '下一条')).toBe('委派同步\n\n下一条');
  expect(h.record()).toBeUndefined();
});

it('Claude 自压缩不通过钩子或消息带回纪要', async () => {
  const h = await open({ claude: true });
  await sendAndWait(h, '开始');
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
  await h.phase('compact');
  expect(h.main.compactContext()).toBeNull();
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  await h.phase('done');
  expect(await sendAndWait(h, '继续')).toBe('继续');
});

it('禁用纪要后原生压缩和消息带回都不提供路径', async () => {
  let allowed = true;
  const h = await open({ recordAllowed: () => allowed });
  await sendAndWait(h, '开始');
  expect(h.main.compactContext()).toBeNull();
  expect(h.main.compactContext(false)).toBeNull();
  allowed = false;
  expect(h.main.compactContext(true)).toBeNull();
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
  await h.phase('compact');
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  await h.phase('done');
  expect(await sendAndWait(h, '继续')).not.toContain('/work/notes.md');
});

it('Claude 流程压缩时 SessionStart(compact) 不与消息载体重复注入未读编号', async () => {
  const id = 'res_' + 'd'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 's', persist: { load: () => ({ jobs: [], pendingNotifications: [],
    unreadNotifications: [{ resultId: id, conversationId: 'dlg_' + 'e'.repeat(24), taskId: 'task_' + 'f'.repeat(32), status: 'done', result: '' }] }) } as never });
  const hook: (string | null)[] = [];
  const h = await open({ claude: true, jobs, delegateStatus: () => `result_id ${id}`, compact: emit => {
    emit(event('running'));
    hook.push(h.main.compactContext());
    emit(event('done'));
  } });
  h.main.send('/compact', config);
  await h.phase('done');
  expect(hook).toEqual([null]);
  expect(h.main.compactContext()).toBeNull();
  h.main.send('继续', config);
  await expect.poll(() => h.asked().length).toBe(1);
  expect(h.asked().join('').split(id)).toHaveLength(2);
});

it('交接排空与原生压缩同时开始，不中断压缩中的回合', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'active' }]);
  h.main.send('继续工作', config);
  await expect.poll(h.asked).toEqual(['继续工作']);
  h.drain.setDraining(true, 'handoff');
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'running' } });
  await h.phase('compact');
  // 等排空动作和由它排入的中断检查都执行完。
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(h.ends).toEqual([]);
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  await expect.poll(() => h.ends).toMatchObject([{ interrupted: true }]);
  h.f.release('active');
});

it('无参压缩回执仅说明已受理，不读纪要', () => {
  const raw = vi.fn(() => '选甲');
  const filePath = vi.fn((id: string) => `/original/${id}/notes.md`);
  const host = createDecisionHost({ store: { notes: { raw, filePath } } as never });
  for (const sessionId of ['s', 't']) {
    const reply = host.request_compaction({ sessionId, args: {} } as never);
    expect(JSON.stringify(reply)).toContain('已受理');
    expect(JSON.stringify(reply)).not.toMatch(/整理|清单|再次调用/);
    expect(host.takeCompactRequest(sessionId)).toBe('');
  }
  expect(filePath).not.toHaveBeenCalled();
  expect(raw).not.toHaveBeenCalled();
});

it.each(['原轮结束前插话', '直接投递', '未发出后重投', '无排队消息'])('request_compaction 后只续接一次：%s', async mode => {
  let rejectNext = false;
  const h = await open({ prompt: async run => {
    if (rejectNext) { rejectNext = false; throw notSent(new Error('没有发出')); }
    await run();
  } });
  h.pauseCompact();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toEqual(['干活']);
  expect(h.main.requestCompaction()).toBeFalsy();
  const question = '临时问一下，构建要多久？';
  const queued = mode !== '无排队消息';
  if (mode === '原轮结束前插话') {
    h.main.send(question, config, 'm1', 'next');
    await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  }
  h.f.release('turn');
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  if (queued && mode !== '原轮结束前插话') {
    h.main.send(question, config, 'm1', 'later');
    await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  }
  rejectNext = mode === '未发出后重投';
  h.releaseCompact();
  if (mode === '未发出后重投') {
    await expect.poll(() => !rejectNext && h.main.status === 'idle').toBe(true);
    expect(h.asked()).toEqual(['干活']);
    expect(h.main.queueItems()).toMatchObject([{ id: 'm1' }]);
    await h.main.sendNow('m1');
  }
  await expect.poll(() => h.f.requests.length >= 2 && h.main.status === 'idle').toBe(true);
  expect(h.shown).toEqual(['干活', queued ? question : AUTO_CONTINUE_TEXT]);
  const delivered = h.asked()[1];
  expect(await sendAndWait(h, '下一轮')).toBe('下一轮');
  expect(h.asked()).toEqual(['干活', delivered, '下一轮']);
  if (queued) {
    expect(delivered).toContain(question);
    expect(delivered.match(/【任务续接】/g) ?? []).toHaveLength(1);
  } else expect(delivered).toBe(AUTO_CONTINUE_TEXT);
});

it('手动压缩：不请求整理，期间的消息按序暂存，模型与界面均收到原文', async () => {
  const h = await open();
  h.pauseCompact();
  h.main.send('/compact 保留结论', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  expect(h.asked()).toEqual([]);
  h.main.send('一', config, 'm1', 'later');
  h.main.send('二', config, 'm2', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }, { id: 'm2', held: 'compact' }]);
  h.releaseCompact();
  await expect.poll(() => h.shown).toEqual(['一', '二']);
  expect(h.asked()).toEqual(['一', '二']);
  expect(h.focuses).toEqual([undefined]);
  expect(h.compact).toHaveBeenCalledOnce();
  await expect.poll(h.record).toBeUndefined();
  expect(h.progress.map(p => p.phase)).toEqual(['compact', 'done']);
});

it.each([false, true])('空闲压缩只报压缩终态，反复解扣后不带回引用（重载 %s）', async reload => {
  const first = await open();
  first.main.send('/compact', config);
  await first.phase('done');
  expect(first.record()).toBeUndefined();
  expect(first.f.registry.mailbox.holdReasons(first.sessionId)).not.toContain('compact');
  // manager 的能力成功登记、未读和跨机通知均不能从空闲压缩进入轮末钩子。
  expect(first.ends).toEqual([]);
  expect(first.turnOk).not.toHaveBeenCalled();
  expect(first.asked()).toEqual([]);
  if (reload) await first.stop();
  const h = reload ? await open({ database: first.database }) : first;
  if (reload) await h.main.loadSession!();
  for (let i = 0; i < 2; i++) {
    h.drain.setDraining(true);
    h.drain.setDraining(false);
  }
  h.main.send('继续', config);
  await expect.poll(() => h.ends).toHaveLength(1);
  expect(h.ends[0]).toMatchObject({ ok: true, turnId: expect.any(String), compactedInTurn: false });
  expect(h.turnOk).toHaveBeenCalledOnce();
  expect(first.progress.filter(p => p.phase === 'done')).toHaveLength(1);
  if (reload) {
    expect(h.progress).toEqual([]);
    expect(h.compact).not.toHaveBeenCalled();
  }
  expect(h.asked()).toEqual(['继续']);
  expect(h.shown).toEqual(['继续']);
  expect(h.record()).toBeUndefined();
  // 已带回的内容留在会话历史里，重建后不重复补发。
  await h.stop();
  const again = await open({ database: h.database });
  again.main.send('再来', config);
  await expect.poll(again.asked).toEqual(['再来']);
});

it('压完才返回的引擎：期间消息立即进暂存，取消后不卡住', async () => {
  let finish!: () => void;
  const h = await open({ compact: async emit => {
    emit(event('running'));
    await new Promise<void>(resolve => { finish = resolve; });
    emit(event('done'));
  } });
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  h.main.send('等着', config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  h.main.interrupt();
  await h.phase('failed');
  expect(h.progress.at(-1)?.error).toBe('已取消');
  finish();
  await expect.poll(() => h.shown).toEqual(['等着']);
});

it('三次都没压成：原样放行，不带纪要', async () => {
  const h = await open({ compact: failed });
  h.pauseCompact();
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  h.main.send('原文', config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toHaveLength(1);
  h.releaseCompact();
  await expect.poll(() => h.shown).toEqual(['原文']);
  expect(h.compact).toHaveBeenCalledTimes(3);
  expect(h.f.adapter.compactedAfter).toHaveBeenCalledTimes(3);
  expect(h.asked().at(-1)).toBe('原文');
  expect(h.record()).toBeUndefined();
});

it('重试仅保存查证身份，不采集任务快照，正常投递时才取最新委派同步', async () => {
  const old = 'res_' + 'a'.repeat(32), fresh = 'res_' + 'b'.repeat(32);
  const jobs = new DelegateJobs({ sessionId: 's' });
  const unread = vi.spyOn(jobs, 'unreadResultIds').mockReturnValue([old]);
  vi.spyOn(jobs, 'list').mockReturnValue([{ state: 'running', conversationId: 'job', description: '委派正文' },
    { state: 'resuming', conversationId: 'resuming' }, { state: 'done', conversationId: 'ended' }] as never);
  const saved: unknown[] = [];
  const h = await open({ engine: 'codex', jobs, delegateStatus: () => jobs.unreadResultIds('s').join(' '), compact: emit => {
    expect(unread).not.toHaveBeenCalled();
    saved.push(h.record());
    unread.mockReturnValue([fresh]);
    if (saved.length === 1) failed(emit); else done(emit);
  } });
  h.f.script([{ kind: 'gate', id: 'work' }]);
  h.main.send('工作', config);
  await expect.poll(h.asked).toEqual([`${old}\n\n工作`]);
  expect(unread).toHaveBeenCalledTimes(1);
  unread.mockClear(); // 首次投递同步与随后两次压缩尝试分开计数。
  h.main.send('/compact', config);
  h.emit(background(false, 'task'));
  h.main.send('暂存正文', config, 'm1', 'later');
  await expect.poll(() => h.main.queueItems()).toMatchObject([{ id: 'm1', held: 'compact' }]);
  h.f.release('work');
  await expect.poll(() => h.shown).toEqual(['工作', '暂存正文']);
  expect(saved).toHaveLength(2);
  for (const [i, record] of saved.entries()) {
    expect(record).toMatchObject({ stage: 'compact', attempt: i + 1, callBinding: { engine: 'codex', accountId: 'a' } });
    expect(record).not.toHaveProperty('snapshot');
    expect(JSON.stringify(record)).not.toMatch(/正文|选甲/);
  }
  expect(h.asked().at(-1)).not.toContain(old);
  expect(h.asked().at(-1)).toContain(fresh);
});

it('阶段已提交但命令未发即退出，重开同一库可核对快照并继续压缩', async () => {
  const first = await open();
  await first.stop();
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const { Compaction } = await import(process.argv[1]);
    const db = new DatabaseSync(process.argv[2]);
    const flow = new Compaction({
      read: () => ({ id: 'test', stage: 'check', origin: 'manual', attempt: 0, resume: false, startedAt: 1 }),
      binding: () => ({ engine: process.argv[3], accountId: 'a', nativeId: 'native' }),
      write: record => db.prepare('INSERT INTO compactions VALUES(?,?)').run('s', JSON.stringify(record)),
      now: Date.now, suspended: () => false, running: () => false,
      publish: p => { if (p.phase === 'compact') process.exit(23); }, compact: () => process.exit(24),
    });
    flow.recover();
  `, new URL('../../session/coordinator/compaction.ts', import.meta.url).href, first.database, first.f.type], { timeout: 5000 });
  expect(child.status, child.stderr?.toString()).toBe(23);
  const h = await open({ database: first.database });
  expect(h.record()).toMatchObject({ stage: 'compact', attempt: 1, callBinding: { nativeId: 'native' } });
  await h.main.loadSession!();
  await h.phase('done');
  expect(h.compact).toHaveBeenCalledOnce();
});

it.each([true, false])('压缩途中重启（重启前已压完：%s）：消息不丢不重，不重复压缩', async compacted => {
  const first = await open({ compact: emit => { emit(event('running')); } });
  first.main.send('/compact', config);
  await expect.poll(() => first.compact.mock.calls.length).toBe(1);
  first.main.send('一', config, 'm1', 'later');
  first.main.send('二', config, 'm2', 'later');
  await expect.poll(() => first.main.queueItems()).toHaveLength(2);
  first.drain.setDraining(true);
  await first.stop();

  const h = await open({ database: first.database, compacted });
  expect(h.record()).toMatchObject({ stage: 'compact', attempt: 1 });
  await h.main.loadSession!();
  await expect.poll(() => h.shown, { timeout: 3000 }).toEqual(['一', '二']);
  expect(h.compact).toHaveBeenCalledTimes(compacted ? 0 : 1);
  expect(h.asked().join('|')).not.toContain(hint);
  await expect.poll(h.record).toBeUndefined();
  expect(h.main.queueItems()).toEqual([]);
});

it.each(['done', 'unchanged', 'unknown'])('Agy 压缩中重启：%s，只有确认未轮换才重试', async outcome => {
  const first = await open({ agy:true, compact: emit => { emit(event('running')); } });
  first.main.send('/compact', config);
  await expect.poll(() => first.progress.at(-1)?.error ?? first.compact.mock.calls.length).toBe(1);
  expect(first.record()).toMatchObject({ stage:'compact', previousNativeId:'original', callBinding:{ nativeId:'original' } });
  first.drain.setDraining(true);
  await first.stop();
  const h = await open({ database:first.database, agy:true });
  const store = h.f.registry.store;
  if (outcome !== 'unchanged') store.save({ ...store.get(h.sessionId)!, native:{ kind:'session', id:'rotated',
    extra: outcome === 'done' ? { pendingSummary:'本次新摘要' } : {} } });
  await h.main.loadSession!();
  await h.phase(outcome === 'unknown' ? 'failed' : 'done');
  expect(h.compact).toHaveBeenCalledTimes(outcome === 'unchanged' ? 1 : 0);
  if (outcome === 'unknown') expect(h.progress.at(-1)?.error).toContain('无法确认');
});

it.each(['一致', '更换', '缺失'] as const)('Agy 压完轮换后重启，完成绑定%s都不补发压缩内容', async change => {
  const first = await open({ agy: true, compact: emit => {
    emit(event('running'));
    emit({ kind: 'native', data: { kind: 'session', id: 'rotated', extra: { pendingSummary: '本次摘要' } } });
    emit(event('done'));
  } });
  await first.main.startQuotaCompact();
  await first.phase('done');
  expect(first.record()).toBeUndefined();
  await first.stop();
  const h = await open({ database: first.database, agy: true });
  const store = h.f.registry.store;
  if (change !== '一致') store.save({ ...store.get(h.sessionId)!, native: change === '缺失' ? undefined : { kind: 'session', id: 'other' } });
  h.main.send('接着做', config);
  await expect.poll(() => h.shown).toEqual(['接着做']);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.asked()).toEqual(['接着做']);
  await expect.poll(h.record).toBeUndefined();
});

it('普通压缩重启缺少快照中的原生编号：不重压、不带回，放行原消息', async () => {
  const first = await open({ compact: emit => emit(event('running')) });
  const store = first.f.registry.store;
  store.save({ ...store.get(first.sessionId)!, native: { kind: 'session', id: 'previous' } });
  first.main.send('/compact', config);
  await expect.poll(first.record).toMatchObject({ stage: 'compact', callBinding: { nativeId: 'previous' } });
  first.drain.setDraining(true);
  await first.stop();
  const h = await open({ database: first.database });
  const next = h.f.registry.store;
  next.save({ ...next.get(h.sessionId)!, native: undefined });
  await h.main.loadSession!();
  await h.phase('failed');
  h.main.send('继续', config);
  await expect.poll(h.asked).toEqual(['继续']);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.record()).toBeUndefined();
});

it('额度换号：不发整理提示，压完清库，切回后消息原样发送', async () => {
  const first = await open();
  await first.main.startQuotaCompact();
  await first.phase('done');
  expect(first.record()).toBeUndefined();
  expect(first.asked()).toEqual([]);
  await first.stop();
  const h = await open({ database: first.database });
  h.main.send('接着做', config);
  await expect.poll(() => h.shown).toEqual(['接着做']);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.asked()).toEqual(['接着做']);
  await expect.poll(h.record).toBeUndefined();
});

it('没有可带回的内容：不留记录，消息原样发送', async () => {
  const h = await open({ notes: '' });
  h.main.send('/compact', config);
  await h.phase('done');
  expect(h.record()).toBeUndefined();
  h.main.send('继续', config);
  await expect.poll(() => h.shown).toEqual(['继续']);
  expect(h.asked().at(-1)).toBe('继续');
});

it('系统通知按编号去重：空闲时重投、压缩暂存期间重投都只执行一次', async () => {
  const h = await open();
  await h.main.loadSession!();
  await acceptNotice(h, '通知一', 'res_1');
  await expect.poll(h.asked).toEqual(['通知一']);
  await acceptNotice(h, '通知一', 'res_1');
  h.pauseCompact();
  h.main.send('/compact', config);
  await expect.poll(() => h.compact.mock.calls.length).toBe(1);
  expect(h.asked()).toEqual(['通知一']);
  await acceptNotice(h, '通知一', 'res_1');
  await acceptNotice(h, '通知二', 'res_2');
  await acceptNotice(h, '通知二', 'res_2');
  h.releaseCompact();
  await h.phase('done');
  await expect.poll(() => h.ends.length).toBeGreaterThan(1);
  h.main.send('收尾', config);
  await expect.poll(() => h.asked().at(-1)).toContain('收尾');
  const text = h.asked().join('|');
  expect(text.match(/通知一/g)).toHaveLength(1);
  expect(text.match(/通知二/g)).toHaveLength(1);
});

const background = (awaited: boolean, ...ids: string[]): DriverEvent => ({ kind: 'background',
  data: { tasks: ids.map(taskId => ({ taskId, state: 'running', awaited })) } });

it('等结果的后台命令还在跑：不插话也不压缩，跑完才手动压缩，原轮已结束不重复开轮', async () => {
  const h = await open({ claude: true });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('跑构建', config);
  await expect.poll(h.asked).toEqual(['跑构建']);
  h.emit(background(true, 'build'));
  await expect.poll(() => h.main.waitingDetail()?.awaited).toBe(1);
  h.main.send('/compact', config);
  await h.phase('waiting');
  expect(h.asked()).toEqual(['跑构建']);
  expect(h.main.waitingDetail()?.awaited).toBe(1);
  expect(h.main.canReset()).toBe(false);
  expect(h.compact).not.toHaveBeenCalled();
  h.emit(background(true));
  h.f.release('turn');
  await expect.poll(() => h.main.canReset()).toBe(true);
  expect(h.compact).toHaveBeenCalledOnce();
  expect(h.shown).toEqual(['跑构建']);
  expect(h.asked()).toEqual(['跑构建']);
  expect(h.ends).toHaveLength(1);
});

it('启动内容改过、引擎自动压缩完但常驻后台命令还在：不重建，命令结束后只重建一次', async () => {
  let deny: string[] = [];
  const h = await open({ claude: true, inputs: () => ({ deny, agents: [], prompt: '' }) });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('起服务', config);
  await expect.poll(h.asked).toEqual(['起服务']);
  h.emit(background(false, 'dev'));
  await expect.poll(() => h.persistent.at(-1)).toBe(1);
  deny = ['NotebookEdit'];
  h.main.markInputsChanged();
  expect(h.main.resetPending).toBe(true);
  await new Promise(done => setTimeout(done, 5));
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  h.f.release('turn');
  await expect.poll(() => h.ends).toHaveLength(1);
  expect(h.main.compactedAt).toBeGreaterThan(h.main.liveChangedAt);
  expect(h.main.canReset()).toBe(false);
  expect(h.resets).toEqual([]);
  h.emit(background(false));
  await expect.poll(() => h.resets).toEqual([1]);
  await h.main.whenClosed();
  expect(h.resets).toEqual([1]);
});

it('Claude 有常驻后台命令：手动、模型请求都先说明原因，不白跑整理；命令结束后可以压缩', async () => {
  const h = await open({ claude: true });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('起服务', config);
  await expect.poll(h.asked).toEqual(['起服务']);
  h.emit(background(false, 'dev'));
  const reason = '压缩会重启 Claude Code，请先结束正在运行的后台命令';
  await expect.poll(() => h.persistent.at(-1)).toBe(1);
  expect(h.main.requestCompaction()).toBe(reason);
  h.f.release('turn');
  await expect.poll(() => h.ends).toHaveLength(1);
  h.main.send('/compact', config);
  await expect.poll(() => h.errors.join()).toContain(reason);
  expect(h.progress).toEqual([]);
  expect(h.asked()).toEqual(['起服务']);
  h.emit(background(false));
  await expect.poll(() => h.persistent.at(-1)).toBe(0);
  h.main.send('/compact', config);
  await h.phase('done');
  expect(h.compact).toHaveBeenCalledOnce();
});

it.each(['', ' 保留结论'])('运行中手动压缩（重点：%s），引擎先自动压了：不再压第二次，原轮自然结束不额外续接', async focus => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toEqual(['干活']);
  h.main.send('/compact' + focus, config);
  await h.phase('waiting');
  expect(h.asked()).toEqual(['干活']);
  h.emit({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  h.f.release('turn');
  await expect.poll(h.record).toBeUndefined();
  await expect.poll(() => h.main.canReset()).toBe(true);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.shown).toEqual(['干活']);
  expect(h.asked()).toEqual(['干活']);
});

it('压缩后的续接轮又请求压缩：各自独立压缩并续接', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'one' }]);
  h.f.script([{ kind: 'gate', id: 'two' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction();
  h.f.release('one');
  await expect.poll(h.asked).toHaveLength(2);
  await expect.poll(h.record).toBeUndefined();
  h.main.requestCompaction();
  h.f.release('two');
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT, AUTO_CONTINUE_TEXT]);
  expect(h.focuses).toEqual([undefined, undefined]);
  expect(h.asked()[2]).toBe(AUTO_CONTINUE_TEXT);
  await expect.poll(() => h.ends).toHaveLength(1);
});

it('压缩期间后台命令完成、引擎自己续了一轮：等它结束再续接，只续一次、只收尾一次', async () => {
  const h = await open({ compact: emit => {
    emit(event('running'));
    emit({ kind: 'turn.start', data: { turnId: 'auto', messageIds: [], startedBy: 'engine', startedAt: Date.now(), anchor: 'auto' } });
    emit(event('done'));
  } });
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction();
  h.f.release('turn');
  await expect.poll(h.record).toMatchObject({ stage: 'inject' });
  expect(h.shown).toEqual(['干活']);
  h.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT]);
  await expect.poll(() => h.ends).toHaveLength(1);
  await expect.poll(() => h.main.canReset()).toBe(true);
  expect(h.ends).toHaveLength(1);
});

it('有后台委派时手动压缩：照常收尾回空闲，可以再压一次', async () => {
  const jobs = new DelegateJobs({ sessionId: 's' });
  vi.spyOn(jobs, 'list').mockReturnValue([{ conversationId: 'job', description: '调研', state: 'running', background: true }] as never);
  const h = await open({ claude: true, jobs });
  for (const times of [1, 2]) {
    h.main.send('/compact', config);
    await expect.poll(() => h.progress.filter(p => p.phase === 'done')).toHaveLength(times);
    expect(h.ends).toEqual([]);
    expect(h.turnOk).not.toHaveBeenCalled();
    expect(h.compact).toHaveBeenCalledTimes(times);
    expect(h.main.status).toBe('idle');
    expect(h.progress.at(-1)?.phase).toBe('done');
  }
  expect(h.main.waitingDetail(true)?.delegates).toBe(1);
});

it('模型请求后用户又手动压缩：只压一次，不传重点', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction();
  h.main.send('/compact 用户重点', config);
  await expect.poll(h.record).toMatchObject({ stage: 'waiting' });
  expect(JSON.stringify(h.record())).not.toContain('重点');
  h.f.release('turn');
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT]);
  expect(h.focuses).toEqual([undefined]);
  expect(h.asked().at(-1)).toBe(AUTO_CONTINUE_TEXT);
});

it('排空中拒绝新压缩请求，不返回受理成功', async () => {
  const h = await open();
  await h.main.loadSession!();
  h.drain.setDraining(true, 'account');
  expect(h.main.requestCompaction()).toContain('未受理');
  expect(h.record()).toBeUndefined();
  expect(h.compact).not.toHaveBeenCalled();
});

it('排空时保留压缩请求，解除后接着压缩并续接', async () => {
  const h = await open();
  h.f.script([{ kind: 'gate', id: 'turn' }]);
  h.main.send('干活', config);
  await expect.poll(h.asked).toHaveLength(1);
  h.main.requestCompaction();
  h.drain.setDraining(true, 'account');
  h.f.release('turn');
  await expect.poll(() => h.ends).toHaveLength(1);
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.record()).toMatchObject({ origin: 'request', stage: 'waiting' });
  h.drain.setDraining(false);
  await expect.poll(() => h.shown).toEqual(['干活', AUTO_CONTINUE_TEXT]);
  expect(h.focuses).toEqual([undefined]);
});
