import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineMessage, QuotaCompactSnapshot, StopInfo } from '@cosyee/shared';
import { COMPACT_TIMEOUT_MS, CompactionWatchdog } from '../runtime/compactionWatchdog.js';
import { Store } from '../runtime/store.js';
import {
  QuotaCompact, type QuotaCompactBinding, type QuotaCompactEvents, type QuotaCompactOptions, type QuotaCompactSession,
} from './quotaCompact.js';
import { StopStore } from './stops.js';
import { Recovery } from './recovery.js';
import { RetryPoller } from './retryPoller.js';

const id = 'chat';
const target = { account: 'b', model: 'small' };
const waiting: StopInfo = {
  kind: 'rate_limit', reason: 'limit', account: 'a', state: 'waiting', attempts: 2, at: 1,
  retryAt: 100, resetsAt: 1, cwd: '/repo', suggest: { account: 'b', remainPct: 85 },
  onReset: 'compact', onResetCompact: target,
};
const origin: QuotaCompactBinding = {
  account: { machine: 'test', type: 'codex', accountId: 'a' },
  binding: { kind: 'engine', binding: { engine: 'codex', accountId: 'a', nativeId: 'native' } },
  native: { kind: 'thread', id: 'native', extra: { history: [1, 2] } },
  config: { engine: 'codex', model: 'big', effort: 'high', permissionMode: 'plan', ultracode: true },
  extra: { resources: { skills: ['one'] }, systemPrompt: 'test' },
};
const borrowed: QuotaCompactBinding = {
  ...origin, account: { ...origin.account, accountId: target.account },
  binding: { kind: 'engine', binding: { engine: 'codex', accountId: 'b', nativeId: 'native' } },
  config: { ...origin.config, model: target.model },
};

const dbs = new Set<Store>();
const machines: QuotaCompact[] = [];
const unblock = new Set<() => void>();
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function latch() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  unblock.add(open);
  return { open, ready };
}

function fileName() {
  const dir = process.env.COSYEE_HOME;
  if (!dir || !path.basename(dir).startsWith('cosyee-') || path.relative(tmpdir(), dir).startsWith('..')) {
    throw new Error('需要独立的测试目录');
  }
  return path.join(dir, randomUUID() + '.sqlite');
}

function setup(file = ':memory:', initial = true) {
  const db = new Store(file);
  dbs.add(db);
  const stops = new StopStore(db);
  if (initial) stops.set(id, waiting);
  const states: StopInfo[] = [];
  stops.onChange((_, value) => { if (value) states.push(value); }, id);
  const log: string[] = [];
  const released: string[] = [];
  const sent: { message: EngineMessage; original: QuotaCompactBinding; stop: StopInfo | null }[] = [];
  const state = {
    current: true, busy: false, blocked: false, now: 200, auto: true, subscriptions: 0,
    selected: structuredClone(origin), events: undefined as QuotaCompactEvents | undefined,
    timer: undefined as { ms: number; run: () => void } | undefined,
  };
  let journal: string | undefined;
  const journalFile = file + '.origin';
  const session: QuotaCompactSession = {
    current: () => state.current,
    idle: () => ({
      hasBackground: () => false, hasRunningDelegateJobs: () => false, isCompacting: () => state.busy,
    }),
    read: () => state.selected,
    bound() {
      const { binding, account } = state.selected;
      return (binding.kind === 'engine' ? binding.binding.accountId : binding.boundAccount) ? account : undefined;
    },
    journal: {
      write(value) {
        if (file === ':memory:') journal = value;
        else writeFileSync(journalFile, value);
      },
      read() {
        if (file === ':memory:') return journal;
        return existsSync(journalFile) ? readFileSync(journalFile, 'utf8') || undefined : undefined;
      },
      clear(expected) {
        if (this.read() !== expected) return;
        if (file === ':memory:') journal = undefined;
        else writeFileSync(journalFile, '');
      },
    },
    async validate() { log.push('validate'); return waiting.cwd; },
    async migrate(mode) {
      log.push(mode);
      state.selected = structuredClone(mode === 'out' ? borrowed : origin);
    },
    startCompact(cwd, events) {
      log.push('compact ' + cwd);
      state.subscriptions++;
      state.events = events;
      if (!state.auto) unblock.add(() => events.stopped('测试收尾'));
      if (state.auto) events.end({ outcome: 'ok', compacted: true });
      return () => { state.subscriptions--; };
    },
    async stopTemporary() { log.push('stop'); },
    async restore(original) { log.push('restore'); state.selected = original; },
    quarantine() { state.blocked = true; },
    async resume(message, original) {
      log.push('resume');
      sent.push({ message, original, stop: stops.get(id) });
      return { state: 'started' };
    },
    held: () => ['first', 'second'],
    async release(messageId) { log.push(messageId); released.push(messageId); },
  };
  const options: QuotaCompactOptions = {
    stops, session: () => session, now: () => state.now, quarantined: () => state.blocked,
    schedule(_, ms, run) {
      state.timer = { ms, run };
      return () => { state.timer = undefined; };
    },
    changed: () => { log.push('changed'); },
  };
  const quota = new QuotaCompact(options);
  machines.push(quota);
  const execute = () => quota.execute(id, { target });
  return { quota, session, state, db, stops, states, log, released, sent, options, execute };
}

afterEach(async () => {
  for (const open of unblock) open();
  unblock.clear();
  for (const quota of machines.splice(0)) await quota.close();
  vi.restoreAllMocks();
  for (const db of dbs) db.close();
  dbs.clear();
});

function clean(h: ReturnType<typeof setup>) {
  expect(h.quota.isActive(id)).toBe(false);
  expect(h.state.timer).toBeUndefined();
  expect(h.state.subscriptions).toBe(0);
  expect(h.session.journal.read()).toBeUndefined();
}

it.each(['manual', 'due'] as const)('%s 逐段先写库，按原配置专用续接，再依次释放暂存', async mode => {
  const h = setup(fileName());
  const { state, session, stops, quota, sent, log } = h;
  const durable: string[] = [];
  const observe = () => durable.push((h.db.readStop(id) as StopInfo).quotaCompact?.phase ?? 'none');
  const migrate = session.migrate;
  session.migrate = (...params) => { observe(); return migrate(...params); };
  const start = session.startCompact;
  session.startCompact = (...params) => { observe(); return start(...params); };
  state.auto = false;
  const work = mode === 'due' ? quota.execute(id, { due: waiting }) : h.execute();
  expect(stops.get(id)?.quotaCompact?.phase).toBe('switching-out');
  expect(quota.isActive(id)).toBe(true);
  await turn();
  expect(stops.get(id)).toEqual({
    ...waiting, state: 'compacting', quotaCompact: {
      phase: 'compacting', originalAccount: 'a', originalConfig: origin.config, originalBinding: origin.binding, target,
    },
  });
  expect(state.timer?.ms).toBe(600_000);
  expect(COMPACT_TIMEOUT_MS).toBe(300_000);
  expect(['start', 'stop', 'ok'].map(k => quota.suppressTurn(id, k as 'start' | 'stop' | 'ok'))).toEqual([true, true, true]);
  state.events!.end({ outcome: 'ok', compacted: mode === 'due' }, mode === 'manual' ? { stage: 'restore' } : undefined);
  expect(await work).toEqual({ ok: true });
  expect(durable).toEqual(['switching-out', 'compacting', 'switching-back']);
  expect(log).toEqual(['validate', 'out', 'compact /repo', 'stop', 'back', 'restore', 'changed', 'resume', 'first', 'second']);
  expect(h.states.at(-2)).toEqual(waiting);
  expect(state.selected).toEqual(origin);
  const retrying = { kind: 'rate_limit', reason: 'limit', attempts: 3, at: 200, state: 'retrying', cwd: '/repo', retryAt: 100, resetsAt: 1 };
  expect(stops.get(id)).toEqual(retrying);
  expect(sent).toEqual([{
    original: origin, stop: retrying,
    message: { messageId: expect.any(String), source: 'system', content: [{ type: 'text',
      text: '【自动重试】上一次请求因额度用尽中断，现已恢复。请从中断处继续，不要重复已完成的步骤。' }] },
  }]);
  expect(quota.suppressTurn(id, 'ok')).toBe(false);
  clean(h);
});

it('到点复查完整记录、动作、时间和失败排期，允许原定未来的动作', async () => {
  const h = setup();
  const due = (stop: StopInfo) => h.quota.execute(id, { due: stop });
  expect((await due({ ...waiting, suggest: { account: 'b', remainPct: 80 } })).ok).toBe(false);
  for (const change of [{ onReset: 'switch' as const }, { retryAt: 201 }, { retryAt: undefined }, { at: 100, error: '失败' }]) {
    h.stops.set(id, { ...waiting, ...change });
    const before = h.stops.get(id)!;
    expect((await due(before)).ok).toBe(false);
    expect(h.stops.get(id)).toEqual(before);
  }
  expect(h.log).toEqual([]);
  h.stops.set(id, { ...waiting, error: '上次失败', at: 99 });
  expect(await due(h.stops.get(id)!)).toEqual({ ok: true });
  expect(h.sent).toHaveLength(1);
  clean(h);
});

it('拒绝非额度、非等待、无记录以及活动会话，保持原记录', async () => {
  const h = setup();
  h.stops.clear(id);
  expect(await h.execute()).toEqual({ ok: false, error: '该会话没有停止记录' });
  for (const change of [{ kind: 'transient' as const }, { state: 'retrying' as const }]) {
    h.stops.set(id, { ...waiting, ...change });
    const before = h.stops.get(id);
    expect(await h.execute()).toEqual({ ok: false, error: '只有等待额度重置的会话可以压缩后继续执行' });
    expect(h.stops.get(id)).toEqual(before);
  }
  h.stops.set(id, waiting);
  h.session.idle = () => undefined;
  expect(await h.execute()).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
  expect(h.stops.get(id)).toEqual(waiting);
  expect(h.log).toEqual([]);
  clean(h);
});

it.each(['missing', 'invalid', 'same', 'gone', 'config', 'model', 'cwd'] as const)('拒绝无效选择 %s，保留原排期', async mode => {
  const h = setup();
  let expected = '';
  let before = waiting;
  let pick = target;
  switch (mode) {
    case 'missing': {
      const { onResetCompact, ...rest } = waiting;
      before = rest; expected = '缺少压缩账号或模型'; break;
    }
    case 'invalid': pick = { ...target, model: ' ' }; expected = '请选择压缩账号和模型'; break;
    case 'same': pick = { ...target, account: 'a' }; expected = '请选择其它账号进行压缩'; break;
    case 'gone': h.session.read = () => undefined; expected = '原账号不可用'; break;
    case 'config': h.state.selected.config = undefined!; expected = '缺少原会话配置'; break;
    case 'model': h.session.validate = async () => { throw new Error('账号不存在'); }; expected = '账号不存在'; break;
    case 'cwd': {
      const { cwd, ...rest } = waiting;
      before = rest; h.session.validate = async () => undefined; expected = '找不到会话的工作目录'; break;
    }
  }
  h.stops.set(id, before);
  const request = mode === 'missing' ? { due: before } : { target: pick };
  expect(await h.quota.execute(id, request)).toEqual({ ok: false, error: expected });
  expect(h.stops.get(id)).toEqual({ ...before, error: expected, at: 200 });
  expect(h.log).toEqual([]);
  clean(h);
});

it.each(['json', 'native', 'projection', 'write', 'read'] as const)('丢字段或内部原件不可确认时不切出 %s', async mode => {
  const h = setup();
  if (mode === 'json') h.state.selected.extra = { unsupported: undefined };
  if (mode === 'native') delete h.state.selected.native;
  if (mode === 'projection') Object.assign(h.state.selected.config, { unsupported: true });
  if (mode === 'write') h.session.journal.write = () => { throw new Error('写原件失败'); };
  if (mode === 'read') h.session.journal.write = () => {};
  expect(await h.execute()).toEqual({ ok: false, error: mode === 'write' ? '写原件失败' : '压缩快照无效' });
  expect(h.stops.get(id)).toMatchObject({ state: 'waiting', error: expect.any(String), at: 200 });
  expect(h.log).toEqual([]);
  clean(h);
});

it('同步通知重入、手工和到期重复、启动恢复都不能二次借号', async () => {
  const h = setup();
  const gate = latch();
  const duplicate: Promise<unknown>[] = [];
  h.session.validate = async () => { await gate.ready; return '/repo'; };
  const off = h.stops.onChange((_, stop) => {
    if (stop?.quotaCompact?.phase === 'switching-out') duplicate.push(h.execute());
  });
  const work = h.execute();
  duplicate.push(h.execute(), h.quota.execute(id, { due: waiting }));
  await h.quota.recover();
  expect(await Promise.all(duplicate)).toEqual(Array(3).fill({ ok: false, error: '会话正在执行中，无法压缩' }));
  gate.open();
  expect(await work).toEqual({ ok: true });
  off();
  expect(h.log.filter(item => item === 'out')).toHaveLength(1);
  clean(h);
});

it.each(['busy', 'binding', 'record', 'deleted', 'instance', 'cancel'] as const)('查完异步目标再次核对 %s', async mode => {
  const h = setup();
  const gate = latch();
  h.session.validate = async () => { await gate.ready; return '/repo'; };
  const work = h.execute();
  const replacement = { ...h.stops.get(id)!, reason: 'new limit' };
  if (mode === 'busy') h.state.busy = true;
  if (mode === 'binding') h.state.selected.extra!.systemPrompt = 'changed';
  if (mode === 'record') h.stops.set(id, replacement);
  if (mode === 'deleted') h.stops.clear(id);
  if (mode === 'instance') h.state.current = false;
  if (mode === 'cancel') expect(h.quota.interrupt(id)).toBe(true);
  gate.open();
  expect((await work).ok).toBe(false);
  expect(h.log).toEqual([]);
  if (mode === 'record') expect(h.stops.get(id)).toEqual(replacement);
  else if (mode === 'deleted') expect(h.stops.get(id)).toBeNull();
  else if (mode === 'instance') expect(h.stops.get(id)?.quotaCompact?.phase).toBe('switching-out');
  else {
    expect(h.stops.get(id)).toEqual({ ...waiting, at: 200, error: mode === 'cancel'
      ? '压缩已取消' : mode === 'busy' ? '会话正在执行中，无法压缩' : '原账号已不可用或默认账号已改变' });
    clean(h);
  }
});

it.each(['switching-out', 'compacting', 'switching-back', 'waiting', 'retrying'] as const)('%s 落盘失败不能越过阶段', async phase => {
  const h = setup(fileName());
  let injected = false;
  const write = h.db.writeStop.bind(h.db);
  vi.spyOn(h.db, 'writeStop').mockImplementation((sid, data, at, expected) => {
    const info = data as StopInfo;
    if (!injected && (info.quotaCompact?.phase ?? info.state) === phase) {
      injected = true;
      throw new Error('disk full');
    }
    return write(sid, data, at, expected);
  });
  expect(await h.execute()).toEqual({ ok: false, error: 'disk full' });
  expect(injected).toBe(true);
  const before = ['validate', 'out'];
  const launched = [...before, 'compact /repo', 'stop'];
  expect(h.log).toEqual(phase === 'switching-out' ? []
    : phase === 'compacting' ? [...before, 'stop', 'cold', 'restore', 'changed']
    : phase === 'switching-back' ? [...launched, 'restore', 'changed']
    : [...launched, 'back', 'restore', 'changed']);
  expect(h.state.selected).toEqual(origin);
  expect(h.db.readStop(id)).toEqual({ ...waiting, error: 'disk full', at: 200 });
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
  clean(h);
});

it('持续写失败时停临时进程并封锁输入，保留最后可恢复的完整快照', async () => {
  const h = setup(fileName());
  h.state.auto = false;
  const work = h.execute();
  await turn();
  vi.spyOn(h.db, 'writeStop').mockImplementation(() => { throw new Error('disk full'); });
  h.state.events!.end({ outcome: 'ok', compacted: true });
  expect(await work).toEqual({ ok: false, error: 'disk full' });
  expect(h.stops.get(id)?.quotaCompact?.phase).toBe('compacting');
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.state.selected).toEqual(origin);
  expect(h.log).toEqual(['validate', 'out', 'compact /repo', 'stop', 'restore', 'changed']);
  expect(h.state.blocked).toBe(true);
  expect(h.state.timer).toBeUndefined();
  expect(h.state.subscriptions).toBe(0);
});

it.each([
  ['no boundary', '未收到压缩完成信号'], ['interrupted', '压缩已中断'], ['error', '压缩失败'],
  ['empty', '压缩失败'], ['quota', '再次限额'], ['cancel', '压缩已取消'], ['timeout', '压缩超时'],
  ['close', '服务正在关闭'], ['launch', '无法启动压缩'],
])('直压终态 %s 只冷切回，迟到 OK 无效，原到点动作不重复执行', async (mode, error) => {
  const h = setup();
  h.state.auto = false;
  if (mode === 'launch') h.session.startCompact = () => { throw new Error(''); };
  const work = h.execute();
  h.state.now = 1234;
  await turn();
  const events = h.state.events;
  if (mode === 'no boundary') events!.end({ outcome: 'ok' });
  if (mode === 'error') events!.end({ outcome: 'error', compacted: true });
  if (mode === 'interrupted') events!.end({ outcome: 'interrupted', compacted: true });
  if (mode === 'empty') events!.stopped('   ');
  if (mode === 'quota') events!.stopped(' 再次限额 ');
  if (mode === 'cancel') expect(h.quota.interrupt(id)).toBe(true);
  if (mode === 'timeout') h.state.timer!.run();
  if (mode === 'close') await h.quota.close();
  events?.end({ outcome: 'ok', compacted: true });
  expect(await work).toEqual({ ok: false, error });
  expect(h.stops.get(id)).toEqual({ ...waiting, at: 1234, error });
  expect(h.state.selected).toEqual(origin);
  expect(h.log.slice(-4)).toEqual(['stop', 'cold', 'restore', 'changed']);
  expect((await h.quota.execute(id, { due: h.stops.get(id)! })).ok).toBe(false);
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
  expect(h.quota.interrupt(id)).toBe(false);
  clean(h);
});

it.each(['before', 'after', 'model', 'machine', 'deleted', 'reverse'] as const)('切号异常 %s 按真实绑定反迁，独立修复全配置', async mode => {
  const h = setup();
  const migrate = h.session.migrate;
  h.session.migrate = async (...params) => {
    if (params[0] === 'out' && mode === 'before') throw new Error('迁移失败');
    if (params[0] === 'back' && mode === 'reverse') throw new Error('原账号已删除');
    await migrate(...params);
    if (params[0] !== 'out') return;
    if (mode === 'after') throw new Error('已绑定但加载失败');
    if (mode === 'model') h.state.selected.config.model = 'other';
    if (mode === 'machine') h.state.selected.account.machine = 'other';
    if (mode === 'deleted') h.session.read = () => h.state.selected.account.accountId === 'b' ? undefined : h.state.selected;
  };
  const result = await h.execute();
  expect(result.ok).toBe(false);
  if (mode === 'machine') {
    expect(h.state.blocked).toBe(true);
    expect(h.log).not.toContain('restore');
    expect(h.stops.get(id)?.error).toContain('切回原账号失败');
    return;
  }
  expect(h.log.includes('cold')).toBe(mode !== 'before' && mode !== 'reverse');
  expect(h.log.includes('compact /repo')).toBe(mode === 'reverse');
  expect(h.log).toContain('stop');
  expect(h.log).toContain('restore');
  expect(h.stops.get(id)).toEqual({ ...waiting, at: 200, error:
    mode === 'before' ? '迁移失败' : mode === 'after' ? '已绑定但加载失败' :
      mode === 'reverse' ? '切回原账号失败：原账号已删除' : '压缩账号或模型不可用' });
  expect(h.state.selected).toEqual(origin);
  expect(h.sent).toEqual([]);
  clean(h);
});

it.each(['stop', 'restore', 'lost', 'actual'] as const)('无法核实原账号 %s，封锁输入并保留重启依据', async mode => {
  const h = setup();
  if (mode === 'stop') h.session.stopTemporary = async () => { throw new Error('进程未退出'); };
  if (mode === 'restore') h.session.restore = async () => { throw new Error('修复失败'); };
  if (mode === 'lost') h.session.restore = async () => { h.session.read = () => undefined; };
  if (mode === 'actual') h.session.restore = async original => {
    h.state.selected = original;
    h.session.bound = () => borrowed.account;
  };
  expect((await h.execute()).ok).toBe(false);
  expect(h.stops.get(id)).toMatchObject({
    ...waiting, at: 200, error: expect.stringContaining('切回原账号失败'), quotaCompact: { phase: 'switching-back' },
  });
  expect(h.state.blocked).toBe(true);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
  expect(h.state.subscriptions).toBe(0);
  expect(h.state.timer).toBeUndefined();
});

function closeDb(db: Store) {
  dbs.delete(db);
  db.close();
}

function snapshot(phase: QuotaCompactSnapshot['phase']): QuotaCompactSnapshot {
  return { phase, target, originalAccount: 'a', originalBinding: origin.binding, originalConfig: origin.config };
}

it.each(['switching-out', 'compacting', 'switching-back'] as const)('SQLite 在 %s 后中断，跨重开冷恢复先于轮询和中断续接', async phase => {
  const file = fileName();
  const old = setup(file);
  old.db.save({ sessionId: id, kind: 'chat', cwd: '/repo', model: 'big', account: origin.account,
    createdAt: 0, lastActiveAt: 0, revision: 0 });
  old.db.start(id, { turnId: 'direct', startedAt: 1, messageIds: [], startedBy: 'engine' });
  const off = old.stops.onChange((_, stop) => {
    if (stop?.quotaCompact?.phase === phase) old.state.current = false;
  });
  expect((await old.execute()).ok).toBe(false);
  expect(old.stops.get(id)?.quotaCompact).toEqual(snapshot(phase));
  off();
  await old.quota.close();
  closeDb(old.db);

  const h = setup(file, false);
  const { quota, db, stops, state } = h;
  // 即使持久阶段是 switching-out，也可能在写下一阶段前已经实际切到了临时账号。
  state.selected = structuredClone(borrowed);
  const gate = latch();
  const migrate = h.session.migrate;
  h.session.migrate = async (...params) => { await gate.ready; return migrate(...params); };
  expect(quota.isActive(id)).toBe(true);
  expect((await h.execute()).ok).toBe(false);
  const recovery = quota.recover();
  expect(quota.recover()).toBe(recovery);
  expect(stops.get(id)?.quotaCompact?.phase).toBe('switching-back');
  expect(quota.isActive(id)).toBe(true);
  gate.open();
  await recovery;
  expect(h.log).toEqual(['cold', 'restore', 'changed']);
  const failed = { ...waiting, at: state.now, error: '服务重启已切回原账号，压缩已中断' };
  expect(stops.get(id)).toEqual(failed);
  expect(state.selected).toEqual(origin);
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
  clean(h);

  const dispatch = vi.fn(async () => {});
  const poller = new RetryPoller({
    retryPollMs: 0, now: () => state.now, scheduler: { register: vi.fn(), unregister: vi.fn() },
    stops: { list: () => [{ sessionId: id, stop: stops.get(id)! }], get: key => stops.get(key),
      set: (key, stop) => stops.set(key, stop) },
    shuttingDown: () => false, draining: () => false, holding: () => false, idle: () => h.session.idle()!,
    executeRetry: dispatch, onReset: { switch: dispatch, handoff: dispatch, compact: dispatch },
  });
  await poller.tick();
  poller.dispose();
  expect(dispatch).not.toHaveBeenCalled();
  const schedule = vi.fn(() => () => {});
  const ordinary = new Recovery({ store: db, stops, canResume: () => true, markUnread: vi.fn(), schedule,
    resume: async () => { throw new Error('不能续跑'); } });
  ordinary.start();
  await ordinary.dispose();
  expect(schedule).not.toHaveBeenCalled();
  expect([...db.inflight()]).toEqual([]);
  closeDb(db);
  const next = setup(file, false);
  await next.quota.recover();
  expect(next.stops.get(id)).toEqual(failed);
  expect(next.log).toEqual([]);
  clean(next);
});

it.each(['unbound', 'explicit'] as const)('旧库冷恢复 %s 实际已切回，不反迁或覆盖新原生历史', async mode => {
  const h = setup();
  const original = structuredClone(origin);
  if (mode === 'unbound' && original.binding.kind === 'engine') delete original.binding.binding.accountId;
  const saved = { ...snapshot('switching-back'), originalBinding: original.binding };
  h.stops.set(id, { ...waiting, state: 'compacting', quotaCompact: saved });
  h.session.journal.legacy = () => original;
  h.state.selected = structuredClone(original);
  h.state.selected.native!.id = 'new';
  h.state.selected.native!.extra = { history: [3] };
  await h.quota.recover();
  expect(h.log).toEqual(['restore', 'changed']);
  expect(h.state.selected.native).toEqual({ kind: 'thread', id: 'new', extra: { history: [3] } });
  expect(h.state.selected.binding).toEqual({ kind: 'engine', binding: {
    engine: 'codex', nativeId: 'new', ...(mode === 'explicit' && { accountId: 'a' }),
  } });
  expect(h.stops.get(id)?.error).toBe('服务重启已切回原账号，压缩已中断');
  clean(h);
});

it.each(['absent', 'invalid', 'journal', 'corrupt', 'mismatch'] as const)('重启缺少可信快照 %s 不猜账号，文案与旧层逐字一致', async mode => {
  const h = setup();
  const saved = snapshot('compacting');
  if (mode === 'invalid') saved.originalAccount = 'b';
  const before: StopInfo = { ...waiting, state: 'compacting', ...(mode !== 'absent' && { quotaCompact: saved }) };
  h.stops.set(id, before);
  if (mode === 'corrupt') h.session.journal.write('{');
  if (mode === 'mismatch') h.session.journal.write(JSON.stringify({ target: { ...target, model: 'other' }, original: origin }));
  expect(h.quota.isActive(id)).toBe(true);
  await h.quota.recover();
  expect(h.stops.get(id)).toEqual({
    ...waiting, state: 'waiting', at: 200, error: '服务重启时缺少压缩快照，请检查账号',
    ...(!['absent', 'invalid'].includes(mode) && { quotaCompact: saved }),
  });
  expect(h.log).toEqual([]);
  expect(h.state.blocked).toBe(true);
  expect(h.quota.interrupt(id)).toBe(false);
});

it.each(['queued', 'duplicate', 'steered', 'throw', 'limit', 'same-time'] as const)('原号发送 %s 不放暂存，不覆盖同步新记录', async mode => {
  const h = setup();
  let during: boolean[] = [];
  let next: StopInfo | undefined;
  h.session.resume = async () => {
    during = [h.quota.suppressTurn(id, 'start'), h.quota.suppressTurn(id, 'stop'), h.quota.suppressTurn(id, 'ok')];
    h.state.now = 999;
    if (mode === 'throw') throw new Error('发送异常');
    if (mode === 'limit' || mode === 'same-time') {
      const retry = h.stops.get(id)!;
      next = mode === 'limit' ? { ...retry, state: 'waiting', reason: '再次限额', retryAt: 5000 }
        : { ...retry, cwd: '/another' };
      if (!during[1]) h.stops.set(id, next);
      if (mode === 'same-time') throw new Error('发送异常');
      return { state: 'started' };
    }
    return { state: mode };
  };
  expect((await h.execute()).ok).toBe(false);
  expect(during).toEqual([true, false, false]);
  expect(h.stops.get(id)).toEqual(next ?? { ...waiting, error: mode === 'throw' ? '发送异常' : '续跑失败', at: 999 });
  expect(h.released).toEqual([]);
  clean(h);
});

it('续接与暂存逐个等待，第一条在途时再限额，不能释放第二条', async () => {
  const h = setup();
  const send = latch();
  const hold = latch();
  const resume = h.session.resume;
  h.session.resume = async (...params) => { await send.ready; return resume(...params); };
  h.session.release = async (key, allowed) => {
    h.released.push(key);
    await hold.ready;
    if (allowed()) h.log.push('accepted');
  };
  const work = h.execute();
  await turn();
  expect(h.released).toEqual([]);
  expect(h.quota.isActive(id)).toBe(true);
  send.open();
  await turn();
  expect(h.released).toEqual(['first']);
  const replacement: StopInfo = { ...waiting, at: 300, reason: '新的额度' };
  h.stops.set(id, replacement);
  hold.open();
  expect((await work).ok).toBe(false);
  expect(h.released).toEqual(['first']);
  expect(h.log).not.toContain('accepted');
  expect(h.stops.get(id)).toEqual(replacement);
  clean(h);
});

it('续接已接收、暂存发送才失败时，不重新排期原请求', async () => {
  const h = setup();
  h.session.release = async key => { h.released.push(key); throw new Error('暂存失败'); };
  expect(await h.execute()).toEqual({ ok: false, error: '暂存失败', accepted: true });
  expect(h.released).toEqual(['first']);
  expect(h.stops.get(id)).toEqual(h.sent[0].stop);
  expect(h.stops.get(id)?.state).toBe('retrying');
  clean(h);
});

it.each([null, 'a'])('恢复旧绑定 %s 并保留切换过程中到来的消息', async boundAccount => {
  const h = setup();
  const explicit: QuotaCompactBinding = {
    account: { machine: 'test', type: 'claude', accountId: 'a' },
    binding: { kind: 'claude', boundAccount }, config: { model: 'large', effort: 'max', ultracode: false },
  };
  h.state.selected = structuredClone(explicit);
  h.session.migrate = async mode => {
    h.state.selected = mode === 'out' ? {
      account: { ...explicit.account, accountId: 'b' }, binding: { kind: 'claude', boundAccount: 'b' },
      config: { model: target.model, effort: 'medium' },
    } : structuredClone(explicit);
  };
  const held: string[] = [];
  h.session.held = () => held;
  h.state.auto = false;
  const work = h.execute();
  held.push('before');
  await turn();
  held.push('during');
  h.state.events!.end({ outcome: 'ok', compacted: true });
  expect((await work).ok).toBe(true);
  expect(h.released).toEqual(['before', 'during']);
  expect(h.sent[0].original).toEqual(explicit);
  expect(h.state.selected).toEqual(explicit);
  clean(h);
});

it('原始配置及目标不受调用方修改，反迁后的新 native 连同 extra 保留', async () => {
  const h = setup();
  const pick = { ...target };
  const gate = latch();
  const migrate = h.session.migrate;
  const native = { kind: 'thread', id: 'renewed', extra: { history: [3, 4] } };
  h.session.migrate = async (...params) => {
    await migrate(...params);
    if (params[0] === 'out') {
      params[1].originalConfig.model = 'tainted';
      await gate.ready;
    } else return native;
  };
  const work = h.quota.execute(id, { target: pick });
  pick.model = 'tainted';
  await turn();
  gate.open();
  expect(await work).toEqual({ ok: true });
  expect(h.state.selected).toEqual({ ...origin, native, binding: {
    kind: 'engine', binding: { engine: 'codex', accountId: 'a', nativeId: 'renewed' },
  } });
  expect(h.sent[0].original).toEqual(h.state.selected);
  clean(h);
});

it.each(['compacting', 'back', 'waiting', 'retrying'] as const)('同步通知在 %s 写入新记录，不能继续或用旧 waiting 覆写', async phase => {
  const h = setup();
  const replacement = { ...waiting, reason: 'other limit' };
  let replaced = false;
  const off = h.stops.onChange((_, stop) => {
    if (replaced || (stop?.quotaCompact?.phase ?? stop?.state) !== (phase === 'back' ? 'switching-back' : phase)) return;
    replaced = true;
    h.stops.set(id, replacement);
  });
  const result = await h.execute();
  off();
  expect(replaced).toBe(true);
  expect(result.ok).toBe(false);
  expect(h.stops.get(id)).toEqual(replacement);
  expect(h.log.includes('compact /repo')).toBe(phase !== 'compacting');
  expect(h.state.selected).toEqual(origin);
  expect(h.sent).toEqual([]);
  clean(h);
});

it('原号续接在宿主查账号期间转忙，发送前的保护回调必须拒绝', async () => {
  const h = setup();
  const gate = latch();
  const resume = h.session.resume;
  h.session.resume = async (msg, orig, allowed) => {
    await gate.ready;
    if (!allowed()) throw new Error('会话正在执行中，无法重试');
    return resume(msg, orig, allowed);
  };
  const work = h.execute();
  await turn();
  h.state.busy = true;
  gate.open();
  expect((await work).ok).toBe(false);
  expect(h.sent).toEqual([]);
  expect(h.stops.get(id)).toEqual({ ...waiting, at: 200, error: '会话正在执行中，无法重试' });
  clean(h);
});

it.each(['lookup', 'out', 'back', 'restore'] as const)('关停排空 %s，切换未落定前不并发反迁，不启动新请求', async phase => {
  const h = setup();
  const gate = latch();
  const migrate = h.session.migrate;
  const restore = h.session.restore;
  let signal: AbortSignal | undefined;
  if (phase === 'lookup') h.session.validate = async (_, abort) => {
    signal = abort;
    await gate.ready;
    return '/repo';
  };
  h.session.migrate = async (...params) => {
    if (params[0] === phase) { signal = params[3]; await gate.ready; }
    return migrate(...params);
  };
  if (phase === 'restore') h.session.restore = async original => { await gate.ready; return restore(original); };
  const work = h.execute();
  await turn();
  let ended = false;
  const close = h.quota.close();
  expect(h.quota.close()).toBe(close);
  void close.then(() => { ended = true; });
  await turn();
  const before = { ended, stopped: h.log.includes('stop'), signal: signal?.aborted };
  gate.open();
  await close;
  expect(before).toEqual({
    ended: false, stopped: phase === 'back' || phase === 'restore', signal: phase === 'restore' ? undefined : true,
  });
  expect(await work).toEqual({ ok: false, error: '服务正在关闭' });
  expect(h.stops.get(id)).toEqual({ ...waiting, at: 200, error: '服务正在关闭' });
  expect(h.state.selected).toEqual(origin);
  expect(h.sent).toEqual([]);
  expect(h.log.includes('cold')).toBe(phase === 'out');
  expect((await h.execute()).ok).toBe(false);
  clean(h);
});

it.each(['out', 'compact', 'exit', 'back', 'restore'] as const)('复用同 id 实例，旧 %s 不触碰新绑定和停止记录', async phase => {
  const h = setup();
  const gate = latch();
  const migrate = h.session.migrate;
  h.session.migrate = async (...params) => {
    const result = await migrate(...params);
    if (phase === params[0]) await gate.ready;
    return result;
  };
  if (phase === 'compact') h.state.auto = false;
  if (phase === 'exit') h.session.stopTemporary = async () => { await gate.ready; };
  if (phase === 'restore') h.session.restore = async () => { await gate.ready; };
  const work = h.execute();
  await turn();
  const marker = h.stops.get(id)!;
  h.state.current = false;
  const next = structuredClone(origin);
  h.state.selected = next;
  h.stops.set(id, marker);
  const before = [...h.log];
  gate.open();
  if (phase === 'compact') h.state.events!.end({ outcome: 'ok', compacted: true });
  expect((await work).ok).toBe(false);
  expect(h.stops.get(id)).toEqual(marker);
  expect(h.state.selected).toBe(next);
  expect(h.log).toEqual(before);
  expect(h.state.timer).toBeUndefined();
  expect(h.state.subscriptions).toBe(0);
});

it('子调用边界和迟到终态都不能完成下一次主回合', async () => {
  const h = setup();
  h.state.auto = false;
  const first = h.execute();
  await turn();
  const old = h.state.events!;
  const timeout = h.state.timer!;
  old.end({ outcome: 'ok', compacted: true }, { parentToolUseId: 'child', stage: 'restore' });
  expect(await first).toEqual({ ok: false, error: '未收到压缩完成信号' });
  const second = h.execute();
  await turn();
  old.stopped('late failure');
  old.end({ outcome: 'ok', compacted: true });
  timeout.run();
  await turn();
  expect(h.stops.get(id)?.quotaCompact?.phase).toBe('compacting');
  expect(h.sent).toEqual([]);
  h.state.events!.end({ outcome: 'ok' }, { stage: 'restore' });
  expect((await second).ok).toBe(true);
  expect(h.sent).toHaveLength(1);
  clean(h);
});

it('同 id 新操作接管后，旧操作收尾不撤新占用，关停等两者退出', async () => {
  const h = setup();
  const gate = latch();
  h.session.validate = async () => { await gate.ready; return '/repo'; };
  await h.quota.recover();
  const old = h.execute();
  const fresh = setup();
  fresh.state.auto = false;
  h.state.current = false;
  h.stops.set(id, waiting);
  h.options.session = () => fresh.session;
  const current = h.execute();
  await turn();
  gate.open();
  expect((await old).ok).toBe(false);
  expect(h.log).toEqual([]);
  expect(h.quota.isActive(id)).toBe(true);
  expect(fresh.state.subscriptions).toBe(1);
  expect((await h.execute()).ok).toBe(false);
  await h.quota.close();
  expect(await current).toEqual({ ok: false, error: '服务正在关闭' });
  expect(h.stops.get(id)?.error).toBe('服务正在关闭');
  expect(fresh.state.subscriptions).toBe(0);
  expect(fresh.state.timer).toBeUndefined();
  expect(h.log).toEqual(['changed']);
});

it('反迁引用缺失 native.extra 时不接受有损更新', async () => {
  const h = setup();
  const migrate = h.session.migrate;
  h.session.migrate = async (...params) => {
    await migrate(...params);
    if (params[0] === 'back') return { kind: 'thread', id: 'truncated' };
  };
  expect((await h.execute()).ok).toBe(false);
  expect(h.state.selected).toEqual(origin);
  expect(h.sent).toEqual([]);
  expect(h.stops.get(id)?.error).toContain('切回原账号失败');
  clean(h);
});

it('临时加载冲掉内部原件时不启动压缩，用内存中未污染的原件反迁', async () => {
  const h = setup();
  const migrate = h.session.migrate;
  let received: QuotaCompactBinding | undefined;
  h.session.migrate = async (...params) => {
    await migrate(...params);
    if (params[0] === 'out') {
      h.session.journal.write('');
      params[2].native!.id = 'changed';
    } else received = params[2];
  };
  expect(await h.execute()).toEqual({ ok: false, error: '压缩快照无效' });
  expect(received).toEqual(origin);
  expect(h.log).toEqual(['validate', 'out', 'stop', 'cold', 'restore', 'changed']);
  expect(h.state.selected).toEqual(origin);
});

it('宿主隔离标记也保存失败时，继续保护实际未切回的快照', async () => {
  const h = setup();
  await h.quota.recover();
  h.session.quarantine = () => { throw new Error('write failed'); };
  h.session.restore = async () => { throw new Error('恢复失败'); };
  expect((await h.execute()).ok).toBe(false);
  expect(h.stops.get(id)?.quotaCompact?.phase).toBe('switching-back');
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.quota.suppressTurn(id, 'ok')).toBe(true);
  expect(h.sent).toEqual([]);
  expect(h.state.timer).toBeUndefined();
});

it('启动扫描固定后续实例，不能接管等待期间同 id 新建的会话', async () => {
  const h = setup();
  const next = setup();
  const nextId = 'next';
  const record = { ...waiting, state: 'compacting' as const, quotaCompact: snapshot('compacting') };
  h.session.journal.legacy = () => origin;
  h.state.selected = structuredClone(borrowed);
  next.session.journal.legacy = () => origin;
  h.stops.set(id, record);
  h.stops.set(nextId, record);
  const gate = latch();
  const migrate = h.session.migrate;
  h.session.migrate = async (...params) => { await gate.ready; return migrate(...params); };
  h.options.session = sid => sid === nextId ? next.session : h.session;
  const work = h.quota.recover();
  await turn();
  next.state.current = false;
  h.options.session = () => h.session;
  h.stops.set(nextId, record);
  gate.open();
  await work;
  expect(h.stops.get(nextId)).toEqual(record);
  expect(next.log).toEqual([]);
  expect(h.log).toEqual(['cold', 'restore', 'changed']);
});

it('启动扫描后普通热路径不读库，不写库，不留后台定时任务', async () => {
  const h = setup();
  await h.quota.recover();
  const read = vi.spyOn(h.db, 'readStop');
  const write = vi.spyOn(h.db, 'writeStop');
  let active = 0;
  for (let i = 0; i < 10_000; i++) {
    if (h.quota.isActive(id) || h.quota.suppressTurn(id, 'ok')) active++;
  }
  expect(active).toBe(0);
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  clean(h);
});

it('内部原件写入时已经认领，同步重入只能看到忙碌', async () => {
  const h = setup();
  await h.quota.recover();
  const write = h.session.journal.write;
  let duplicate: Promise<unknown> | undefined;
  let reentered = false;
  h.session.journal.write = raw => {
    if (!reentered) {
      reentered = true;
      duplicate = h.execute();
    }
    write(raw);
  };
  const work = h.execute();
  expect(await duplicate).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
  expect(await work).toEqual({ ok: true });
  expect(h.log.filter(action => action === 'out')).toHaveLength(1);
  clean(h);
});

it('中断不需要等待临时进程另发结束事件', async () => {
  const h = setup();
  h.state.auto = false;
  const work = h.execute();
  await turn();
  h.quota.interrupt(id);
  await turn();
  const stopped = h.log.includes('stop');
  h.state.events!.end({ outcome: 'ok', compacted: true });
  await work;
  expect(stopped).toBe(true);
  clean(h);
});

it.each(['journal', 'busy', 'bound', 'account', 'model'] as const)('异步及写后通知再次核验 %s', async mode => {
  const h = setup();
  if (mode === 'journal') h.session.validate = async () => { h.session.journal.write('changed'); return '/repo'; };
  const off = h.stops.onChange((_, stop) => {
    if (stop?.quotaCompact?.phase !== 'compacting') return;
    if (mode === 'busy') h.state.busy = true;
    if (mode === 'account') h.state.selected.account.type = 'other';
    if (mode === 'bound') h.session.bound = () => origin.account;
    if (mode === 'model') h.state.selected.config.model = 'wrong';
  });
  const result = await h.execute();
  off();
  expect(result.ok).toBe(false);
  expect(h.log.includes('out')).toBe(mode !== 'journal');
  expect(h.log).not.toContain('compact /repo');
  expect(h.sent).toEqual([]);
});

it('压缩结束前目标账号消失，仍然按实际绑定冷反迁', async () => {
  const h = setup();
  h.state.auto = false;
  const work = h.execute();
  await turn();
  h.session.read = () => h.state.selected.account.accountId === 'b' ? undefined : h.state.selected;
  h.state.events!.end({ outcome: 'ok', compacted: true });
  expect(await work).toEqual({ ok: false, error: '压缩账号或模型不可用' });
  expect(h.log.slice(-4)).toEqual(['stop', 'cold', 'restore', 'changed']);
  expect(h.sent).toEqual([]);
  clean(h);
});

it('反迁、绑定修复和隔离写入均失败，保留新 stop 和本实例输入保护', async () => {
  const h = setup(fileName());
  await h.quota.recover();
  const fresh = { ...waiting, reason: '新记录', at: 202 };
  h.session.migrate = async mode => {
    if (mode !== 'out') throw new Error('反迁失败');
    h.state.selected = structuredClone(borrowed);
  };
  h.session.restore = async () => {
    h.stops.set(id, fresh);
    throw new Error('修复失败');
  };
  h.session.quarantine = () => { throw new Error('隔离写失败'); };
  expect((await h.execute()).ok).toBe(false);
  expect(h.stops.get(id)).toEqual(fresh);
  expect(h.state.selected).toEqual(borrowed);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.quota.suppressTurn(id, 'start')).toBe(true);
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.sent).toEqual([]);
  h.state.current = false;
  expect(h.quota.isActive(id)).toBe(false);
});

it.each(['changed', 'waiting', 'retrying'] as const)('切回后的 %s 通知改变实际绑定，禁止续接和输入', async phase => {
  const h = setup(fileName());
  await h.quota.recover();
  const drift = () => { h.state.selected = structuredClone(borrowed); };
  if (phase === 'changed') h.options.changed = drift;
  const off = h.stops.onChange((_, stop) => {
    if (phase === stop?.state && !stop.error) drift();
  });
  expect((await h.execute()).ok).toBe(false);
  off();
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.stops.get(id)).toMatchObject({
    ...waiting, at: 200, error: expect.stringContaining('原账号已不可用'), quotaCompact: snapshot('switching-back'),
  });
  expect(h.states.some(stop => stop.state === 'retrying')).toBe(phase === 'retrying');
});

it('单独错误终态保留旧压缩失败文案，明确的停止原因仍优先', async () => {
  const h = setup();
  h.session.startCompact = (_, events) => {
    events.end({ outcome: 'error', error: { code: 'TIMEOUT', retryable: true, message: '驱动错误' } });
    return () => {};
  };
  expect(await h.execute()).toEqual({ ok: false, error: '压缩失败' });
  h.session.startCompact = (_, events) => {
    events.stopped('再次限额');
    events.end({ outcome: 'error' });
    return () => {};
  };
  expect(await h.execute()).toEqual({ ok: false, error: '再次限额' });
  clean(h);
});

it.each(['outer', 'inner', 'accepted'] as const)('默认计时器和 runtime 看门狗独立生效 %s', async mode => {
  const h = setup(fileName());
  delete h.options.schedule;
  h.state.auto = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const interrupted: string[] = [];
  const watchdog = new CompactionWatchdog({
    publish: data => h.state.events!.stopped(data.error!.message),
    currentTurnId: () => 'direct', interrupt: key => interrupted.push(key),
  });
  try {
    const work = h.execute();
    await turn();
    if (mode === 'inner') watchdog.running('manual');
    const limit = mode === 'inner' ? 300_000 : 600_000;
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(h.stops.get(id)?.quotaCompact?.phase).toBe('compacting');
    if (mode === 'accepted') h.state.events!.end({ outcome: 'ok', compacted: true });
    await vi.advanceTimersByTimeAsync(1);
    const result = mode === 'accepted' ? { ok: true } : { ok: false, error: '压缩超时' };
    expect(await work).toEqual(result);
    expect(interrupted).toEqual(mode === 'inner' ? ['direct'] : []);
    expect(vi.getTimerCount()).toBe(0);
    clean(h);
  } finally {
    watchdog.reset();
    vi.useRealTimers();
  }
});

it('手工目标与预约目标独立，未来原排期仍生效', async () => {
  const h = setup(fileName());
  const chosen = { account: 'c', model: 'later' };
  const scheduled = { ...waiting, onResetCompact: chosen };
  h.stops.set(id, scheduled);
  h.state.now = 60;
  h.state.auto = false;
  const done = h.execute();
  await turn();
  expect(h.stops.get(id)?.quotaCompact?.target).toEqual(target);
  expect(h.stops.get(id)?.onResetCompact).toEqual(chosen);
  h.state.events!.stopped('本次失败');
  expect((await done).ok).toBe(false);
  expect(h.stops.get(id)).toEqual({ ...scheduled, at: 60, error: '本次失败' });
  h.state.now = 100;
  h.session.validate = async pick => { h.log.push('chosen-' + pick.account); throw new Error('预约账号不存在'); };
  expect(await h.quota.execute(id, { due: h.stops.get(id)! })).toEqual({ ok: false, error: '预约账号不存在' });
  expect(h.log).toContain('chosen-c');
  clean(h);
});

it('最后一条暂存投递时被同步限额，保留新记录并报告失败', async () => {
  const h = setup();
  const fresh = { ...waiting, at: 310, reason: '再次限额' };
  h.session.release = async key => {
    h.released.push(key);
    if (key === 'second') h.stops.set(id, fresh);
  };
  expect(await h.execute()).toEqual({ ok: false, error: '停止记录已变更', accepted: true });
  expect(h.stops.get(id)).toEqual(fresh);
  expect(h.released).toEqual(['first', 'second']);
  clean(h);
});

it.each(['waiting', 'retrying'] as const)('恢复 %s 通知内转忙，使用旧续接文案且不发送', async state => {
  const h = setup();
  const off = h.stops.onChange((_, stop) => {
    if (stop?.state === state && !stop.error) h.state.busy = true;
  });
  const result = await h.execute();
  off();
  expect(result).toEqual({ ok: false, error: '会话正在执行中，无法重试' });
  expect(h.stops.get(id)).toEqual({ ...waiting, error: '会话正在执行中，无法重试', at: 200 });
  expect(h.sent).toEqual([]);
  clean(h);
});

it('同栈错误终态之后的临时号再限额仍保留具体原因', async () => {
  const h = setup();
  h.session.startCompact = (_, events) => {
    events.end({ outcome: 'error' });
    events.stopped('临时号再次限额');
    return () => {};
  };
  expect(await h.execute()).toEqual({ ok: false, error: '临时号再次限额' });
  expect(h.stops.get(id)).toEqual({ ...waiting, at: 200, error: '临时号再次限额' });
  clean(h);
});

it.each(['notice', 'send'] as const)('续接前改绑并拒绝 %s，不覆写新记录，保留原件', async mode => {
  const h = setup(fileName());
  await h.quota.recover();
  const fresh = { ...waiting, reason: '新原因', at: 210 };
  const off = h.stops.onChange((_, stop) => {
    if (mode === 'notice' && stop?.state === 'retrying') {
      h.state.selected = structuredClone(borrowed);
      h.stops.set(id, fresh);
    }
  });
  h.session.resume = async () => {
    h.state.selected = structuredClone(borrowed);
    throw new Error('续接被拒');
  };
  expect((await h.execute()).ok).toBe(false);
  off();
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.released).toEqual([]);
  expect(h.stops.get(id)).toEqual(mode === 'notice' ? fresh : {
    ...waiting, error: '原账号已不可用或默认账号已改变', at: 200, quotaCompact: snapshot('switching-back'),
  });
});

it.each(['out', 'compact', 'resume', 'send'] as const)('判忙回调在 %s 前同步换记录', async phase => {
  const h = setup();
  const fresh = { ...waiting, at: 1, reason: '新记录' };
  let armed = false;
  let replaced = false;
  h.session.validate = async () => { armed = phase === 'out'; return '/repo'; };
  const off = h.stops.onChange((_, stop) => {
    if (phase === 'compact' && stop?.quotaCompact?.phase === 'compacting') armed = true;
    if (phase === 'resume' && stop?.state === 'retrying') armed = true;
  });
  const idle = h.session.idle;
  h.session.idle = () => {
    if (armed && !replaced) {
      replaced = true;
      h.stops.set(id, fresh);
    }
    return idle();
  };
  if (phase === 'send') {
    const resume = h.session.resume;
    h.session.resume = async (msg, orig, allowed) => {
      armed = true;
      if (!allowed()) throw new Error('已换记录');
      return resume(msg, orig, allowed);
    };
  }
  const result = await h.execute();
  off();
  expect(replaced).toBe(true);
  expect(result.ok).toBe(false);
  expect(h.stops.get(id)).toEqual(fresh);
  expect(h.log).not.toContain(phase === 'out' ? 'out' : phase === 'compact' ? 'compact /repo' : 'resume');
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
  clean(h);
});

const missingSnapshot = '服务重启时缺少压缩快照，请检查账号';

it('隔离复核 历史错误同文案不占用已核实的正常账号', async () => {
  const h = setup(fileName());
  const historical = { ...waiting, at: 99, error: missingSnapshot };
  h.stops.set(id, historical);
  expect(h.quota.isActive(id)).toBe(false);
  await h.quota.recover();
  expect(h.state.blocked).toBe(false);
  expect(h.quota.suppressTurn(id, 'start')).toBe(false);
  expect(h.stops.get(id)).toEqual(historical);
  expect(h.log).toEqual([]);
});

it('隔离复核 确实缺原件时保持封锁，独立核实后解除，重开不按旧文案重封', async () => {
  const file = fileName();
  const h = setup(file);
  h.stops.set(id, { ...waiting, state: 'compacting' });
  h.state.selected = structuredClone(borrowed);
  await h.quota.recover();
  const historical = { ...waiting, at: 200, error: missingSnapshot };
  expect(h.stops.get(id)).toEqual(historical);
  expect(h.quota.isActive(id)).toBe(true);
  const clear = vi.fn(() => { h.state.blocked = false; return true; });
  h.session.clearQuarantine = clear;
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
  h.state.selected = structuredClone(origin);
  expect(h.quota.confirmRepair(id, origin, 'misdirected')).toBe(false);
  expect(h.quota.confirmRepair(id, origin, 'unknown')).toBe(false);
  h.session.journal.write('{');
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
  h.session.journal.clear('{');
  h.state.busy = true;
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
  h.state.busy = false;
  expect(clear).not.toHaveBeenCalled();
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(true);
  expect(clear).toHaveBeenCalledWith(origin);
  expect(h.quota.isActive(id)).toBe(false);
  expect(h.stops.get(id)).toEqual(historical);
  expect(h.log).toEqual([]);
  await h.quota.close();
  closeDb(h.db);
  const next = setup(file, false);
  await next.quota.recover();
  expect(next.quota.isActive(id)).toBe(false);
  expect(next.stops.get(id)).toEqual(historical);
});

it('隔离复核 持久隔离失败后的本实例封锁也只经宿主核实解除', async () => {
  const h = setup();
  h.stops.set(id, { ...waiting, state: 'compacting' });
  h.session.quarantine = () => { throw new Error('写隔离失败'); };
  await h.quota.recover();
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
  h.session.clearQuarantine = () => false;
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
  expect(h.quota.isActive(id)).toBe(true);
  h.session.clearQuarantine = () => true;
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(true);
  expect(h.quota.isActive(id)).toBe(false);
});

it.each(['orphan', 'compact', 'restore', 'retrying'] as const)('隔离复核 %s 原件损坏不能借号或续接', async phase => {
  const h = setup(fileName());
  await h.quota.recover();
  const corrupt = () => h.session.journal.write('{');
  if (phase === 'orphan') corrupt();
  if (phase === 'compact') h.state.auto = false;
  if (phase === 'restore') h.options.changed = corrupt;
  const off = h.stops.onChange((_, stop) => {
    if (phase === 'retrying' && stop?.state === 'retrying') corrupt();
  });
  const work = h.execute();
  if (phase === 'compact') {
    await turn();
    corrupt();
    h.state.events!.end({ outcome: 'ok', compacted: true });
  }
  const result = await work;
  off();
  expect(result.ok).toBe(false);
  if (phase === 'orphan') expect(h.log).toEqual([]);
  if (phase === 'compact') expect(h.log).toContain('cold');
  if (phase === 'restore') expect(h.stops.get(id)?.error).toBe('压缩快照无效');
  expect(h.session.journal.read()).toBe('{');
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
});

it('隔离复核 解析账号匹配但绑定投影指向别号时不能直压', async () => {
  const h = setup();
  const migrate = h.session.migrate;
  h.session.migrate = async (...params) => {
    await migrate(...params);
    const { binding } = h.state.selected;
    if (params[0] === 'out' && binding.kind === 'engine') binding.binding.accountId = 'c';
  };
  expect((await h.execute()).ok).toBe(false);
  expect(h.log).not.toContain('compact /repo');
  expect(h.sent).toEqual([]);
  clean(h);
});

it('隔离复核 重启原件的原生扩展损坏不能调用恢复或放行', async () => {
  const h = setup();
  const record = { ...waiting, state: 'compacting' as const, quotaCompact: snapshot('compacting') };
  h.stops.set(id, record);
  h.session.journal.write(JSON.stringify({ original: { ...origin, native: { ...origin.native, extra: [] } }, target }));
  await h.quota.recover();
  expect(h.log).toEqual([]);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.stops.get(id)?.error).toBe(missingSnapshot);
});

// 只在这里把 Store 的日志能力注入夹具。账号、迁移和投递仍是受控替身。
function durableWindow(file: string, initial = true) {
  const h = setup(file, initial);
  const { db, session } = h;
  if (initial) db.save({ sessionId: id, kind: 'chat', cwd: '/repo', model: 'big', account: origin.account,
    createdAt: 0, lastActiveAt: 0, revision: 0 });
  session.journal = {
    write: data => db.writeQuotaJournal(id, data),
    read: () => db.readQuotaState(id)?.value,
    clear: expected => { if (!db.clearQuotaJournal(id, expected, db.readQuotaRow(id)?.identity)) throw new Error('原件已变更'); },
  };
  session.quarantine = () => db.quarantineQuotaSession(id);
  h.options.quarantined = key => db.readQuotaState(key)?.quarantine !== undefined;
  return h;
}

function enqueueHeld(db: Store, messageId: string, heldReason: 'compact' | 'restart') {
  db.enqueue(id, { messageId, heldReason, at: 1, mode: 'queue', content: [{ type: 'text', text: messageId }] });
}

// 只记录到期分支，不执行发送、换号或交接。对照组省去宿主的占用和队列检查。
async function observeDue(h: ReturnType<typeof setup>, guarded: boolean) {
  const actions: string[] = [];
  const mark = (action: string) => async () => { actions.push(action); };
  const poller = new RetryPoller({
    retryPollMs: 0, now: () => h.stops.get(id)!.retryAt!, scheduler: { register: vi.fn(), unregister: vi.fn() },
    stops: { list: () => [{ sessionId: id, stop: h.stops.get(id)! }], get: key => h.stops.get(key),
      set: (key, stop) => h.stops.set(key, stop) },
    shuttingDown: () => false, draining: () => false, holding: () => false,
    idle: () => ({ ...h.session.idle()!, isCompacting: key => guarded && h.quota.isActive(key),
      state: { turn: null, compaction: null, queue: guarded ? h.db.pending(id) : [], requests: [], background: [] } }),
    executeRetry: mark('retry'), onReset: { switch: mark('switch'), handoff: mark('handoff'), compact: mark('compact') },
  });
  try { await poller.tick(); } finally { poller.dispose(); }
  return actions;
}

it.each(['journal', 'waiting', 'retrying', 'started', 'held'] as const)(
  '窗口核查 %s 已写原件但没有 stop 快照，跨重开需合并日志候选', async phase => {
    const file = fileName();
    const old = durableWindow(file);
    // 在真实写入之后撤销旧实例资格，阻止后续步骤及 finally 清原件。
    if (phase === 'journal') old.session.journal.write = raw => {
      old.db.writeQuotaJournal(id, raw);
      old.state.current = false;
    };
    const off = old.stops.onChange((_, stop) => {
      if ((phase === 'waiting' || phase === 'retrying') && stop?.state === phase) old.state.current = false;
    });
    if (phase === 'started') {
      const resume = old.session.resume;
      old.session.resume = async (...params) => {
        const sent = await resume(...params);
        old.state.current = false;
        return sent;
      };
    }
    if (phase === 'held') {
      const start = old.session.startCompact;
      old.session.startCompact = (...params) => {
        enqueueHeld(old.db, 'first', 'compact');
        enqueueHeld(old.db, 'second', 'compact');
        return start(...params);
      };
      old.session.held = () => old.db.pending(id).map(item => item.messageId);
      old.session.release = async (key, allowed) => {
        if (!allowed()) throw new Error('不可放行');
        old.db.acknowledge(id, key);
        old.state.current = false;
      };
    }
    expect((await old.execute()).ok).toBe(false);
    off();
    const retrying = phase !== 'journal' && phase !== 'waiting';
    const before = old.stops.get(id)!;
    expect(before.state).toBe(retrying ? 'retrying' : 'waiting');
    expect(before.quotaCompact).toBeUndefined();
    expect(old.sent).toHaveLength(phase === 'started' || phase === 'held' ? 1 : 0);
    expect(old.log.includes('out')).toBe(phase !== 'journal');
    const raw = old.session.journal.read();
    expect(raw).toBeTruthy();
    await old.quota.close();
    closeDb(old.db);

    const h = durableWindow(file, false);
    const after = h.stops.get(id)!;
    expect(after.state).toBe('waiting');
    expect(after.attempts).toBe(before.attempts);
    expect(after.onReset).toBe(retrying ? undefined : 'compact');
    expect([...h.db.quotaSessions()]).toEqual([id]);
    expect(h.session.journal.read()).toBe(raw);
    // 模拟宿主在开放投递前把无快照且投递归属未明的原件隔离。
    h.session.quarantine();
    await h.quota.recover();
    expect(h.stops.get(id)).toEqual(after);
    expect(h.quota.isActive(id)).toBe(true);
    expect(await observeDue(h, false)).toEqual([retrying ? 'retry' : 'compact']);
    expect(await observeDue(h, true)).toEqual([]);
    expect(h.db.pending(id).map(item => item.messageId)).toEqual(phase === 'held' ? ['second'] : []);
    expect(h.session.journal.read()).toBe(raw);
    expect(h.log).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.released).toEqual([]);
  });

it.each(['unknown', 'corrupt', 'restored'] as const)(
  '窗口核查 %s 重启遗留的 held 不因恢复、到期或解除隔离而放行', async mode => {
    const file = fileName();
    const old = durableWindow(file);
    enqueueHeld(old.db, 'old-compact', 'compact');
    enqueueHeld(old.db, 'old-restart', 'restart');
    const pending = old.db.pending(id);
    const prior = { ...waiting, state: 'compacting' as const, retryAt: 900 };
    if (mode === 'unknown') old.stops.set(id, prior);
    else {
      old.session.journal.write(mode === 'corrupt' ? '{' : JSON.stringify({ original: origin, target }));
      old.stops.set(id, { ...prior, quotaCompact: snapshot('compacting') });
    }
    await old.quota.close();
    closeDb(old.db);
    const h = durableWindow(file, false);
    h.state.selected = structuredClone(borrowed);
    const held = vi.fn(() => h.db.pending(id).map(item => item.messageId));
    h.session.held = held;
    await h.quota.recover();
    expect(h.log).toEqual(mode === 'restored' ? ['cold', 'restore', 'changed'] : []);
    expect(h.quota.isActive(id)).toBe(mode !== 'restored');
    if (mode === 'unknown') {
      expect(h.stops.get(id)?.error).toBe(missingSnapshot);
      const stale = h.db.readQuotaRow(id)!;
      h.session.clearQuarantine = () => h.db.releaseQuotaQuarantine(id, stale.quarantine!, stale.identity);
      expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
      h.state.selected = structuredClone(origin);
      h.session.quarantine(); // 核验期间有更新，旧标记作废。
      expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
      const current = h.db.readQuotaRow(id)!;
      h.session.clearQuarantine = () => h.db.releaseQuotaQuarantine(id, current.quarantine!, current.identity);
      expect(h.quota.confirmRepair(id, origin, 'none')).toBe(true);
      expect(h.quota.isActive(id)).toBe(false);
      expect(h.stops.get(id)?.error).toBe(missingSnapshot);
    }
    if (mode === 'corrupt') expect(h.session.journal.read()).toBe('{');
    expect(await observeDue(h, true)).toEqual([]);
    expect(h.db.pending(id)).toEqual(pending);
    expect(held).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    expect(h.released).toEqual([]);
  });

it.each([
  { mode: 'inner', runningAt: 120_000, endAt: 420_000 },
  { mode: 'tie', runningAt: 300_000, endAt: 600_000 },
  { mode: 'outer', runningAt: 360_000, endAt: 600_000 },
  { mode: 'success', runningAt: 120_000, endAt: 390_000 },
])('窗口核查 $mode 两个计时起点错开，迟到事件不二次结算', async ({ mode, runningAt, endAt }) => {
  const h = setup();
  delete h.options.schedule;
  h.state.auto = false;
  const interrupted: string[] = [];
  const watchdog = new CompactionWatchdog({
    publish: data => h.state.events!.stopped(data.error!.message),
    currentTurnId: () => 'direct', interrupt: key => interrupted.push(key),
  });
  const stop = h.session.stopTemporary;
  h.session.stopTemporary = async () => { watchdog.reset(); await stop(); };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const work = h.execute();
    await turn();
    const events = h.state.events!;
    await vi.advanceTimersByTimeAsync(runningAt);
    watchdog.running('manual');
    await vi.advanceTimersByTimeAsync(1_000);
    watchdog.running('manual');
    await vi.advanceTimersByTimeAsync(endAt - runningAt - 1_001);
    expect(h.stops.get(id)?.quotaCompact?.phase).toBe('compacting');
    if (mode === 'success') {
      await vi.advanceTimersByTimeAsync(1);
      expect(watchdog.terminal()).toBe(true);
      events.end({ outcome: 'ok', compacted: true });
    } else {
      await vi.advanceTimersByTimeAsync(1);
      // 先观察期限内是否结算，失败变异也不会靠测试进程超时证明。
      const stopped = h.log.includes('stop');
      events.end({ outcome: 'ok', compacted: true });
      expect(stopped).toBe(true);
    }
    expect(await work).toEqual(mode === 'success' ? { ok: true } : { ok: false, error: '压缩超时' });
    if (mode === 'tie') expect(interrupted.length).toBeLessThanOrEqual(1);
    else expect(interrupted).toEqual(mode === 'inner' ? ['direct'] : []);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.log.filter(entry => entry === 'stop')).toHaveLength(1);
    expect(h.log.filter(entry => entry === 'cold' || entry === 'back')).toEqual([mode === 'success' ? 'back' : 'cold']);
    expect(h.sent).toHaveLength(mode === 'success' ? 1 : 0);
    expect(h.released).toEqual(mode === 'success' ? ['first', 'second'] : []);
    clean(h);
  } finally {
    watchdog.reset();
    vi.useRealTimers();
  }
});

it('收尾保护 最后许可后出现新快照也要复查，不能把跨 await 两次读合并', async () => {
  const h = setup();
  await h.quota.recover();
  const fresh = { ...waiting, state: 'compacting' as const, quotaCompact: snapshot('switching-out') };
  const get = h.stops.get.bind(h.stops);
  const release = h.session.release;
  const clear = vi.spyOn(h.session.journal, 'clear');
  h.session.release = async (key, allowed) => {
    await release(key, allowed);
    if (key === 'second') {
      h.stops.get = query => {
        const result = get(query);
        h.stops.get = get;
        queueMicrotask(() => h.stops.set(id, fresh));
        return result;
      };
    }
  };
  expect(await h.execute()).toEqual(acceptedUnconfirmed);
  expect(h.stops.get(id)).toEqual(fresh);
  expect(h.session.journal.read()).toBeTruthy();
  expect(clear).not.toHaveBeenCalled();
  expect(h.state.blocked).toBe(false);
});

it('收尾保护 每次提交结束立即撤销各自许可，收尾期也不能再次提交', async () => {
  const h = setup();
  await h.quota.recover();
  const permitted: boolean[] = [];
  let old!: () => boolean;
  const resume = h.session.resume;
  h.session.resume = async (...params) => {
    old = params[2];
    permitted.push(old());
    return resume(...params);
  };
  h.session.release = async (key, allowed) => {
    permitted.push(old(), allowed());
    old = allowed;
    h.released.push(key);
  };
  const clear = h.session.journal.clear;
  h.session.journal.clear = expected => {
    permitted.push(old());
    clear.call(h.session.journal, expected);
  };
  expect(await h.execute()).toEqual({ ok: true });
  expect(permitted).toEqual([true, false, true, false, true, false]);
  expect(old()).toBe(false);
  expect(h.released).toEqual(['first', 'second']);
  clean(h);
});

const acceptedUnconfirmed = { ok: false, accepted: true, cleanup: 'unconfirmed', error: '已续接但原件清理未确认，不可重发' };

it.each(['throw', 'refuse', 'silent', 'readback'] as const)('收尾保护 %s 清理未确认只封本实例，不重发或泄露清理详情', async mode => {
  const h = setup();
  await h.quota.recover();
  const journal = h.session.journal;
  const read = journal.read;
  const clear = vi.fn(() => {
    if (mode === 'throw') throw new Error('不可回传的存储细节');
    if (mode === 'refuse') return false;
    if (mode === 'readback') journal.read = () => { throw new Error('不可回传的读回细节'); };
    // 旧 void 适配器静默返回，没有删除。
  });
  journal.clear = clear;
  const isolate = vi.spyOn(h.session, 'quarantine');
  const release = h.session.clearQuarantine = vi.fn(() => true);
  const result = await h.execute();
  journal.read = read;
  expect(result).toEqual(acceptedUnconfirmed);
  expect(clear).toHaveBeenCalledTimes(1);
  expect(clear).toHaveBeenCalledWith(journal.read());
  expect(isolate).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  expect(h.stops.get(id)).toEqual(h.sent[0].stop);
  expect(h.states.map(info => info.quotaCompact?.phase ?? info.state))
    .toEqual(['switching-out', 'compacting', 'switching-back', 'waiting', 'retrying']);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.quota.suppressTurn(id, 'start')).toBe(true);
  expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
  expect(h.quota.interrupt(id)).toBe(false);
  expect(h.state.timer).toBeUndefined();
  expect(h.state.subscriptions).toBe(0);
  h.stops.set(id, waiting); // 已排期的新通知，验证入口和轮询都尊重本实例封锁。
  expect(await h.execute()).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
  expect(await h.quota.execute(id, { due: waiting })).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
  expect(await observeDue(h, true)).toEqual([]);
  expect(await observeDue(h, true)).toEqual([]);
  expect(h.sent).toHaveLength(1);
  expect(h.released).toEqual(['first', 'second']);
  expect(clear).toHaveBeenCalledTimes(1);
  expect(h.stops.get(id)).toEqual(waiting);
  h.state.current = false;
  expect(h.quota.isActive(id)).toBe(false);
});

it('收尾保护 void 确认清空可静默成功，正常放行后不阻断新请求', async () => {
  const h = setup();
  const prior = h.session.journal.clear;
  const clear = vi.fn((expected: string) => { prior.call(h.session.journal, expected); });
  h.session.journal.clear = clear;
  expect(await h.execute()).toEqual({ ok: true });
  expect(clear).toHaveBeenCalledTimes(1);
  expect(h.released).toEqual(['first', 'second']);
  clean(h);
});

it('收尾保护 先拒收后拒清，保留原因和原排期，不能冒充已接收', async () => {
  const h = setup();
  h.session.resume = async () => { throw new Error('发送被拒绝'); };
  h.session.journal.clear = () => false;
  expect(await h.execute()).toEqual({ ok: false, error: '发送被拒绝', cleanup: 'unconfirmed' });
  expect(h.stops.get(id)).toEqual({ ...waiting, at: h.state.now, error: '发送被拒绝' });
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.sent).toEqual([]);
  expect(h.released).toEqual([]);
  expect(h.session.journal.read()).toBeTruthy();
});

it('收尾保护 写入提交后异常不能把原件当作已确认写入再清掉', async () => {
  const h = setup();
  const { write } = h.session.journal;
  h.session.journal.write = raw => { write(raw); throw new Error('提交结果未知'); };
  const clear = vi.spyOn(h.session.journal, 'clear');
  expect(await h.execute()).toEqual({ ok: false, error: '提交结果未知' });
  expect(clear).not.toHaveBeenCalled();
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.log).toEqual([]);
});

it('收尾保护 新 stop 带快照时禁止清理旧任务原件或触碰新快照', async () => {
  const h = setup();
  await h.quota.recover();
  const next = { ...waiting, state: 'compacting' as const, quotaCompact: snapshot('switching-out') };
  const clear = vi.spyOn(h.session.journal, 'clear');
  const release = h.session.release;
  h.session.release = async (key, allowed) => {
    await release(key, allowed);
    if (key === 'second') h.stops.set(id, next);
  };
  expect(await h.execute()).toEqual({ ok: false, accepted: true, error: '停止记录已变更', cleanup: 'unconfirmed' });
  expect(h.stops.get(id)).toEqual(next);
  expect(clear).not.toHaveBeenCalled();
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.state.blocked).toBe(false);
});

it('收尾保护 旧许可在清理异常和之后的新实例上均不可再次生效', async () => {
  const h = setup();
  let oldPermission!: () => boolean;
  const resume = h.session.resume;
  h.session.resume = (...params) => { oldPermission = params[2]; return resume(...params); };
  const next = setup();
  next.state.auto = false;
  const isolate = vi.spyOn(h.session, 'quarantine');
  let current!: ReturnType<typeof h.execute>;
  h.session.journal.clear = () => {
    h.state.current = false;
    h.options.session = () => next.session;
    h.stops.set(id, waiting);
    current = h.execute();
    throw new Error('旧任务清理失败');
  };
  expect(await h.execute()).toEqual(acceptedUnconfirmed);
  await turn();
  expect(oldPermission()).toBe(false);
  expect(h.quota.isActive(id)).toBe(true);
  expect(next.state.subscriptions).toBe(1);
  expect(next.state.blocked).toBe(false);
  expect(isolate).not.toHaveBeenCalled();
  next.state.events!.end({ outcome: 'ok', compacted: true });
  expect(await current).toEqual({ ok: true });
  expect(next.released).toEqual(['first', 'second']);
  expect(h.quota.isActive(id)).toBe(false);
  expect(oldPermission()).toBe(false);
  expect(next.state.subscriptions).toBe(0);
});

it('收尾保护 held 回调改写原件，逐次许可不能越过 held 和提交边界', async () => {
  const h = setup();
  h.session.held = () => {
    h.session.journal.write('新操作原件');
    return ['first', 'second'];
  };
  const isolate = vi.spyOn(h.session, 'quarantine');
  const clear = vi.spyOn(h.session.journal, 'clear');
  expect(await h.execute()).toEqual({ ok: false, error: '停止记录已变更', accepted: true, cleanup: 'unconfirmed' });
  expect(h.released).toEqual([]);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.session.journal.read()).toBe('新操作原件');
  expect(isolate).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
});

it('收尾保护 旧调用关闭等待受理和清理，保留部分投递及最初失败原因', async () => {
  const h = setup();
  const gate = latch();
  const release = h.session.release;
  const events: string[] = [];
  h.session.release = async (key, allowed) => {
    if (key === 'first') return release(key, allowed);
    await gate.ready;
    expect(allowed()).toBe(false);
    throw new Error('第二条未接收');
  };
  h.session.journal.clear = () => { events.push('clear'); throw new Error('清理详情'); };
  const work = h.execute();
  await turn();
  const close = h.quota.close();
  expect(h.quota.close()).toBe(close);
  void close.then(() => events.push('closed'));
  await turn();
  expect(events).toEqual([]);
  gate.open();
  expect(await work).toEqual({ ok: false, accepted: true, error: '第二条未接收', cleanup: 'unconfirmed' });
  await close;
  expect(events).toEqual(['clear', 'closed']);
  expect(h.stops.get(id)).toEqual(h.sent[0].stop);
  expect(h.released).toEqual(['first']);
  expect(h.sent).toHaveLength(1);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.state.timer).toBeUndefined();
  expect(h.state.subscriptions).toBe(0);
});

it.each(['refused', 'threw'] as const)('收尾回执 %s 原件已空也不能推断本次正常提交', async mode => {
  const h = setup();
  await h.quota.recover();
  const journal = h.session.journal;
  const clear = journal.clear.bind(journal);
  const attempt = vi.fn((expected: string) => {
    clear(expected);
    if (mode === 'threw') throw new Error('不得返回的存储故障详情');
    return false;
  });
  journal.clear = attempt;
  expect(await h.execute()).toEqual(acceptedUnconfirmed);
  expect(journal.read()).toBeUndefined();
  expect(attempt).toHaveBeenCalledTimes(1);
  expect(h.quota.isActive(id)).toBe(true);
  expect(h.sent).toHaveLength(1);
  expect(h.released).toEqual(['first', 'second']);
  expect(h.stops.get(id)).toEqual(h.sent[0].stop);
});

it('收尾回执 清理提交后实例更换，不能用旧回执确认新实例', async () => {
  const h = setup();
  await h.quota.recover();
  const clear = h.session.journal.clear.bind(h.session.journal);
  const fresh = { ...waiting, reason: '重新创建' };
  h.session.journal.clear = expected => {
    clear(expected);
    h.state.current = false;
    h.session.journal.write(expected);
    h.stops.set(id, fresh);
    return true;
  };
  expect(await h.execute()).toEqual(acceptedUnconfirmed);
  expect(h.quota.isActive(id)).toBe(false);
  expect(h.stops.get(id)).toEqual(fresh);
  expect(h.session.journal.read()).toBeTruthy();
  expect(h.state.blocked).toBe(false);
});

it('收尾回执 实例查询故障只保护旧引用，能核实时再解除占用', async () => {
  const h = setup();
  await h.quota.recover();
  const isolate = vi.spyOn(h.session, 'quarantine');
  h.session.journal.clear = () => {
    h.session.current = () => { throw new Error('实例不可查'); };
    return false;
  };
  expect(await h.execute()).toEqual(acceptedUnconfirmed);
  expect(h.quota.isActive(id)).toBe(true);
  h.session.current = () => true;
  expect(h.quota.isActive(id)).toBe(true);
  h.session.current = () => false;
  expect(h.quota.isActive(id)).toBe(false);
  expect(isolate).not.toHaveBeenCalled();
  expect(h.session.journal.read()).toBeTruthy();
});

it('收尾回执 读最后一次 stop 时换实例，不得调用旧清理', async () => {
  const h = setup();
  await h.quota.recover();
  const get = h.stops.get.bind(h.stops);
  const clear = vi.spyOn(h.session.journal, 'clear');
  const release = h.session.release;
  h.session.release = async (key, allowed) => {
    await release(key, allowed);
    if (key !== 'second') return;
    // 最后一项许可后安排在 work 与 settle 之间换掉读取回调。
    h.stops.get = query => {
      h.stops.get = get;
      queueMicrotask(() => {
        h.stops.get = current => {
          h.stops.get = get;
          h.state.current = false;
          return get(current);
        };
      });
      return get(query);
    };
  };
  expect(await h.execute()).toEqual(acceptedUnconfirmed);
  expect(clear).not.toHaveBeenCalled();
  expect(h.quota.isActive(id)).toBe(false);
  expect(h.session.journal.read()).toBeTruthy();
});
