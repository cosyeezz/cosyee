import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { JobRecord, ToolCallRecord } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduler } from '../scheduler/index.js';
import { Monitor, type MonitorSignal } from './monitor.js';

let dir: string;
let now: number;
let signals: MonitorSignal[];
let monitor: Monitor;

const make = () =>
  new Monitor({
    dir,
    config: () => ({ slowCallMs: 1000, severeCallMs: 5000, repeatCount: 3 }),
    now: () => now,
    onSignal: (s) => signals.push(s),
  });

beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-monitor-')), 'monitor');
  now = 1_000_000;
  signals = [];
  monitor = make();
});
afterEach(() => {
  monitor.stopTimer();
  vi.useRealTimers();
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

type StartInput = Parameters<Monitor['start']>[0];
const start = (id: string, extra: Partial<StartInput> = {}) =>
  monitor.start({ id, sessionId: 's1', scope: 'delegate', jobId: 'j1', backend: 'codex', tool: 'Bash', summary: `cmd ${id}`, ...extra });

/** 开始并经过 ms 后结束 */
function run(id: string, extra: Partial<StartInput> = {}, status: Parameters<Monitor['end']>[1] = 'ok', error?: string, ms = 10) {
  start(id, extra);
  now += ms;
  monitor.end(id, status, error);
}

const lines = (sessionId = 's1'): (ToolCallRecord | JobRecord)[] =>
  fs
    .readFileSync(path.join(dir, `${sessionId}.jsonl`), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const ofType = <T extends MonitorSignal['type']>(type: T) => signals.filter((s): s is Extract<MonitorSignal, { type: T }> => s.type === type);

const job = (jobId: string, extra: Partial<JobRecord> = {}): JobRecord => ({
  kind: 'job',
  jobId,
  sessionId: 's1',
  agent: 'research',
  backend: 'codex',
  state: 'done',
  durationMs: 100,
  retries: 0,
  ...extra,
});

describe('Monitor 记录', () => {
  it('结束时追加完整记录，summary 可后补，超长截断', () => {
    start('a', { summary: '' });
    expect(fs.existsSync(dir)).toBe(false);
    monitor.update('a', { summary: 'x'.repeat(400) });
    monitor.update('a', { summary: '' });
    now += 50;
    monitor.end('a', 'error', 'e'.repeat(600));
    monitor.end('a', 'ok');
    monitor.end('missing', 'ok');

    const all = lines() as ToolCallRecord[];
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ kind: 'call', id: 'a', status: 'error', startedAt: 1_000_000, endedAt: 1_000_050, durationMs: 50 });
    expect(all[0]!.summary).toHaveLength(300);
    expect(all[0]!.error).toHaveLength(500);
  });

  it('cancelOpen 只结束匹配的调用，空条件不做任何事；jobEnd 追加任务记录', () => {
    start('a');
    start('b', { jobId: 'j2' });
    monitor.cancelOpen({});
    expect(monitor.running()).toHaveLength(2);
    monitor.cancelOpen({ jobId: 'j1' });
    monitor.jobEnd(job('j1', { state: 'stopped', stopBy: 'user' }));

    expect(monitor.running().map((c) => c.id)).toEqual(['b']);
    expect(lines()).toMatchObject([
      { kind: 'call', id: 'a', status: 'cancelled' },
      { kind: 'job', jobId: 'j1', state: 'stopped', stopBy: 'user' },
    ]);
    monitor.cancelOpen({ sessionId: 's1' }, 'backgrounded');
    expect(monitor.running()).toEqual([]);
    expect(lines().at(-1)).toMatchObject({ id: 'b', status: 'backgrounded' });
  });

  it('cancelOpen 按 scope 过滤时只取消匹配的 scope，不影响同会话的委派调用', () => {
    start('main1', { scope: 'main', jobId: undefined, backend: 'claude', tool: 'Bash', summary: 'ls' });
    start('del1', { scope: 'delegate', jobId: 'j1', backend: 'codex', tool: 'Bash', summary: 'sleep 10' });
    start('main2', { sessionId: 's2', scope: 'main', jobId: undefined, backend: 'claude', tool: 'Read', summary: 'a.ts' });

    monitor.cancelOpen({ sessionId: 's1', scope: 'main' });
    expect(monitor.running().map((c) => c.id)).toEqual(['del1', 'main2']);
    expect(lines('s1')).toMatchObject([{ kind: 'call', id: 'main1', scope: 'main', status: 'cancelled' }]);
  });

  it('runningFor 返回该任务最早开始的运行中调用', () => {
    start('late', { startedAt: now + 10 });
    start('early', { startedAt: now });
    start('other', { jobId: 'j2', startedAt: now - 10 });
    expect(monitor.runningFor('j1')?.id).toBe('early');
    expect(monitor.runningFor('none')).toBeUndefined();
  });

  it('不安全的会话 id 不落盘', () => {
    run('a', { sessionId: '../escape' });
    expect(fs.existsSync(path.join(path.dirname(dir), 'escape.jsonl'))).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('超过 2000 条后批量重写，保留最新的记录', () => {
    fs.mkdirSync(dir, { recursive: true });
    const old = Array.from({ length: 2200 }, (_, i) => JSON.stringify({ kind: 'call', id: `old${i}`, tool: 'Bash', startedAt: i }));
    fs.writeFileSync(path.join(dir, 's1.jsonl'), `${old.join('\n')}\n`);

    run('new');
    const all = lines() as ToolCallRecord[];
    expect(all).toHaveLength(2000);
    expect(all[0]!.id).toBe('old201');
    expect(all.at(-1)!.id).toBe('new');
    // 重写后按新的行数继续追加
    run('next');
    expect(lines()).toHaveLength(2001);
    expect(fs.readdirSync(dir)).toEqual(['s1.jsonl']);
  });

  it('文件末尾有半行时另起一行追加', () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 's1.jsonl'), '{"kind":"ca');
    run('a');
    expect(monitor.stats().byTool).toMatchObject([{ key: 'Bash', count: 1 }]);
  });
});

describe('Monitor 慢调用', () => {
  it('slow 和 stuck 各只发一次，结束时不重复', () => {
    start('a');
    now += 1000;
    monitor.tick();
    expect(signals).toEqual([]);
    now += 1;
    monitor.tick();
    monitor.tick();
    expect(signals.map((s) => s.type)).toEqual(['slow']);
    expect(monitor.running()[0]!.slow).toBe(true);
    expect(monitor.stats().slow.map((c) => c.id)).toEqual(['a']);
    now += 5000;
    monitor.tick();
    monitor.tick();
    monitor.end('a', 'ok');
    expect(signals.map((s) => s.type)).toEqual(['slow', 'stuck']);
    expect(lines()[0]).toMatchObject({ slow: true });
  });

  it('两次扫描之间结束的慢调用在结束时补发', () => {
    run('a', {}, 'ok', undefined, 2000);
    expect(ofType('slow')).toHaveLength(1);
    expect(ofType('slow')[0]!.call).toMatchObject({ id: 'a', status: 'ok', durationMs: 2000 });
  });

  it('backgrounded 结束时不补判 slow / stuck', () => {
    run('bg1', { summary: 'npm run dev run_in_background' }, 'backgrounded', undefined, 10_000);
    expect(ofType('slow')).toHaveLength(0);
    expect(ofType('stuck')).toHaveLength(0);
  });

  it('定时器按间隔扫描，可停止', async () => {
    vi.useFakeTimers();
    scheduler.startForTest();
    try {
      monitor.startTimer(100);
      start('a');
      now += 2000;
      vi.advanceTimersByTime(100);
      expect(ofType('slow')).toHaveLength(1);
      monitor.stopTimer();
      now += 5000;
      vi.advanceTimersByTime(1000);
      expect(ofType('stuck')).toHaveLength(0);
    } finally {
      monitor.stopTimer();
      await scheduler.shutdown();
    }
  });
});

describe('Monitor 规则', () => {
  it('同一命令执行次数达到 repeatCount 时发一次 repeat_cmd', () => {
    run('1', { summary: 'npm  test' });
    run('2', { summary: 'npm test ' });
    run('x', { summary: 'npm test', jobId: 'j2' });
    run('y', { summary: 'npm test', tool: 'Other' });
    run('z', { summary: 'npm run test:2' });
    expect(ofType('repeat_cmd')).toHaveLength(0);
    run('3', { summary: 'npm test' });
    run('4', { summary: 'npm test' });
    expect(ofType('repeat_cmd')).toHaveLength(1);
    expect(ofType('repeat_cmd')[0]!.calls.map((c) => c.id)).toEqual(['1', '2', '3']);
  });

  it('没有命令内容的调用不参与重复检测', () => {
    for (const id of ['1', '2', '3']) run(id, { summary: '' });
    expect(signals).toEqual([]);
  });

  it('主会话只看最近 30 分钟', () => {
    const main = { scope: 'main' as const, jobId: undefined, summary: 'git status' };
    run('1', main);
    run('2', main);
    now += 31 * 60_000;
    run('3', main);
    expect(ofType('repeat_cmd')).toHaveLength(0);
    run('4', main);
    run('5', main);
    expect(ofType('repeat_cmd')[0]!.calls.map((c) => c.id)).toEqual(['3', '4', '5']);
  });

  it('两次命令之间出现成功的写操作时重置该作用域的重复计数；失败的写操作不重置；写操作本身不判重', () => {
    // 改代码后重跑 typecheck / test 不算重复（覆盖主会话 Edit 与委派 edit_file/write_file/replace_file_content）
    run('t1', { tool: 'Bash', summary: 'npm run typecheck' });
    run('t2', { tool: 'Bash', summary: 'npm run typecheck' });
    run('w1', { tool: 'Edit', summary: 'F:/Cosyee/a.ts' });
    run('t3', { tool: 'Bash', summary: 'npm run typecheck' });
    run('t4', { tool: 'Bash', summary: 'npm run typecheck' });
    run('w2', { tool: 'edit_file', summary: 'F:/Cosyee/b.ts' });
    run('t5', { tool: 'Bash', summary: 'npm run typecheck' });
    run('t6', { tool: 'Bash', summary: 'npm run typecheck' });
    run('w3', { tool: 'replace_file_content', summary: 'F:/Cosyee/c.ts' });
    run('t7', { tool: 'Bash', summary: 'npm run typecheck' });
    expect(ofType('repeat_cmd')).toHaveLength(0);

    // 写操作失败时不重置其他命令的重复计数
    run('r1', { tool: 'Bash', summary: 'npm test', jobId: 'j-err' });
    run('r2', { tool: 'Bash', summary: 'npm test', jobId: 'j-err' });
    run('wf', { tool: 'Write', summary: 'F:/Cosyee/a.ts', jobId: 'j-err' }, 'error', 'EACCES');
    run('r3', { tool: 'Bash', summary: 'npm test', jobId: 'j-err' });
    expect(ofType('repeat_cmd')).toHaveLength(1);
    expect(ofType('repeat_cmd')[0]!.calls.map((c) => c.id)).toEqual(['r1', 'r2', 'r3']);

    // 反复修改同一文件是正常迭代，不算 repeat_cmd
    run('e1', { tool: 'Edit', summary: 'F:/Cosyee/same.ts', jobId: 'j-edit' });
    run('e2', { tool: 'Edit', summary: 'F:/Cosyee/same.ts', jobId: 'j-edit' });
    run('e3', { tool: 'Write', summary: 'F:/Cosyee/same.ts', jobId: 'j-edit' });
    run('e4', { tool: 'Write', summary: 'F:/Cosyee/same.ts', jobId: 'j-edit' });
    run('e5', { tool: 'Write', summary: 'F:/Cosyee/same.ts', jobId: 'j-edit' });
    expect(ofType('repeat_cmd')).toHaveLength(1);
  });

  it('同一工具同一错误连续失败 3 次发一次 retry_loop', () => {
    const error = `boom ${'x'.repeat(120)}`;
    run('1', {}, 'error', `${error} first`);
    run('2', {}, 'error', `${error} second`);
    // 其他工具成功不打断
    run('other', { tool: 'Read' });
    run('3', {}, 'error', `${error} third`);
    run('4', {}, 'error', error);
    expect(ofType('retry_loop')).toHaveLength(1);
    expect(ofType('retry_loop')[0]!.calls.map((c) => c.id)).toEqual(['1', '2', '3']);
  });

  it('中间成功或换了错误就重新计数', () => {
    run('1', {}, 'error', 'a');
    run('2', {}, 'error', 'a');
    run('ok');
    run('3', {}, 'error', 'a');
    run('4', {}, 'error', 'a');
    run('5', {}, 'error', 'b');
    run('6', {}, 'error', 'a');
    run('7', {}, 'error', 'a');
    expect(ofType('retry_loop')).toHaveLength(0);
  });

  it('与 30 分钟内已结束任务高度相似的新委派发 redelegated', () => {
    const prompt = '查一下 server/src 里所有读取配置文件的位置，列出文件和行号。';
    monitor.noteDelegateStart('s1', 'j1', prompt);
    monitor.noteDelegateStart('s1', 'j2', prompt);
    expect(signals).toEqual([]);
    monitor.jobEnd(job('j1'));
    // 同一任务续跑、其他会话、不相关的任务都不算
    monitor.noteDelegateStart('s1', 'j1', prompt);
    monitor.jobEnd(job('j1'));
    monitor.noteDelegateStart('s2', 'j3', prompt);
    monitor.noteDelegateStart('s1', 'j4', '给登录页加一个深色主题开关');
    expect(signals).toEqual([]);
    now += 60_000;
    monitor.noteDelegateStart('s1', 'j5', '查一下 server/src 里所有读取配置文件的位置,列出文件和行号!');
    expect(signals).toEqual([{ type: 'redelegated', sessionId: 's1', jobId: 'j5', prevJobId: 'j1' }]);
  });

  it('结束超过 30 分钟的任务不再比较', () => {
    monitor.noteDelegateStart('s1', 'j1', 'investigate the flaky test');
    monitor.jobEnd(job('j1'));
    now += 31 * 60_000;
    monitor.noteDelegateStart('s1', 'j2', 'investigate the flaky test');
    expect(signals).toEqual([]);
  });

  it('信号回调抛错不影响记录', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    monitor = new Monitor({
      dir,
      config: () => ({ slowCallMs: 1, severeCallMs: 2, repeatCount: 3 }),
      now: () => now,
      onSignal: () => {
        throw new Error('x');
      },
    });
    run('a');
    expect(lines()).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('Monitor 统计', () => {
  it('按工具和后端统计次数、错误数和 p50 / p95', () => {
    for (let i = 1; i <= 20; i++) run(`c${i}`, {}, i <= 2 ? 'error' : 'ok', i <= 2 ? `err ${i}` : undefined, i * 10);
    run('m', { sessionId: 's2', scope: 'main', jobId: undefined, backend: undefined, tool: 'Read' }, 'ok', undefined, 7);
    monitor.jobEnd(job('j1'));
    start('live');

    const s = monitor.stats();
    expect(s.byTool).toEqual([
      { key: 'Bash', count: 20, errors: 2, p50: 100, p95: 190 },
      { key: 'Read', count: 1, errors: 0, p50: 7, p95: 7 },
    ]);
    expect(s.byBackend.map((b) => [b.key, b.count])).toEqual([
      ['codex', 20],
      ['claude', 1],
    ]);
    expect(s.errors.map((c) => c.id)).toEqual(['c2', 'c1']);
    expect(s.running.map((c) => c.id)).toEqual(['live']);

    // 重启后从文件读回
    monitor = make();
    expect(monitor.stats().byTool[0]).toMatchObject({ count: 20 });
  });

  it('sinceMs 过滤已结束的调用，文件更新后缓存失效', () => {
    run('old');
    const since = (now += 1000);
    expect(monitor.stats(since).byTool).toEqual([]);
    run('new');
    expect(monitor.stats(since).byTool).toMatchObject([{ count: 1 }]);
    expect(monitor.stats().byTool).toMatchObject([{ count: 2 }]);
  });

  it('慢调用和报错只留最近 50 条', () => {
    for (let i = 0; i < 60; i++) run(`c${i}`, { summary: `s${i}` }, 'error', `e${i}`, 2000);
    const s = monitor.stats();
    expect(s.slow).toHaveLength(50);
    expect(s.errors).toHaveLength(50);
    expect(s.errors[0]!.id).toBe('c59');
  });

  it('孤儿进程在内存里维护，按 pid 清除', () => {
    const proc = (pid: number) => ({ pid, ppid: 1, cmd: 'sleep 400' });
    monitor.noteOrphans({ jobId: 'j1', sessionId: 's1', at: now, procs: [proc(1), proc(2)] });
    monitor.noteOrphans({ jobId: 'j2', sessionId: 's1', at: now, procs: [proc(3)] });
    monitor.clearOrphan([1, 3]);
    expect(monitor.orphans()).toEqual([{ jobId: 'j1', sessionId: 's1', at: now, procs: [proc(2)] }]);
    expect(monitor.stats().orphans).toHaveLength(1);
    monitor.noteOrphans({ jobId: 'j1', sessionId: 's1', at: now, procs: [] });
    expect(monitor.orphans()).toEqual([]);
  });

  it('启动时清理 mtime 超过 30 天的 jsonl，保留未过期的', () => {
    const DAY = 24 * 60 * 60_000;
    now = 200 * DAY;
    fs.mkdirSync(dir, { recursive: true });
    const oldFile = path.join(dir, 'old.jsonl');
    const freshFile = path.join(dir, 'fresh.jsonl');
    const otherFile = path.join(dir, 'notes.txt');
    fs.writeFileSync(oldFile, '{}\n');
    fs.writeFileSync(freshFile, '{}\n');
    fs.writeFileSync(otherFile, 'keep\n');
    const oldTime = new Date(now - 31 * DAY);
    const freshTime = new Date(now - 5 * DAY);
    fs.utimesSync(oldFile, oldTime, oldTime);
    fs.utimesSync(freshFile, freshTime, freshTime);
    fs.utimesSync(otherFile, oldTime, oldTime);

    monitor = make();
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
    expect(fs.existsSync(otherFile)).toBe(true);
  });
});

describe('Monitor 第 1 批新增信号', () => {
  const make2 = () =>
    new Monitor({
      dir,
      config: () => ({ slowCallMs: 1000, severeCallMs: 5000, shellSlowMs: 300, shellSevereMs: 600, repeatCount: 3 }),
      now: () => now,
      onSignal: (s) => signals.push(s),
    });

  it('Bash 类工具用 shell 阈值，其他工具用通用阈值；卡住时记录 stuck', () => {
    monitor = make2();
    start('b1', { tool: 'Bash' });
    start('r1', { tool: 'Read', summary: 'read a' });
    now += 700;
    monitor.tick();
    expect(signals.map((s) => s.type)).toEqual(['slow', 'stuck']);
    expect(monitor.running().find((c) => c.id === 'b1')).toMatchObject({ slow: true, stuck: true });
    expect(monitor.running().find((c) => c.id === 'r1')?.slow).toBeUndefined();
    now += 400;
    monitor.tick();
    expect(signals.filter((s) => s.type === 'slow')).toHaveLength(2);
    monitor.end('b1', 'ok');
    expect(lines().find((l) => (l as ToolCallRecord).id === 'b1')).toMatchObject({ stuck: true });
  });

  it('以超时错误结束时发 timeout 信号', () => {
    run('t1', {}, 'error', 'Command timed out after 2m');
    run('t2', {}, 'error', '执行超时');
    run('t3', {}, 'error', 'permission denied');
    expect(signals.filter((s) => s.type === 'timeout').map((s) => (s as { call: ToolCallRecord }).call.id)).toEqual(['t1', 't2']);
  });

  it('redelegated 带上先前任务的子代理', () => {
    const prompt = '查一下 server/src 里所有读取配置文件的位置，列出文件和行号';
    monitor.noteDelegateStart('s1', 'j1', prompt, 'research');
    monitor.jobEnd({ kind: 'job', jobId: 'j1', sessionId: 's1', agent: 'research', backend: 'codex', state: 'done', durationMs: 1, retries: 0 });
    monitor.noteDelegateStart('s1', 'j2', prompt, 'implement');
    expect(signals).toEqual([{ type: 'redelegated', sessionId: 's1', jobId: 'j2', prevJobId: 'j1', prevAgent: 'research' }]);
  });
});

describe('Monitor 按时间读取', () => {
  it('callsSince 只返回此后结束的调用；jobsSince 按 startedAt + durationMs 过滤并丢掉缺 startedAt 的', () => {
    run('a', {}, 'ok', undefined, 10);
    const mid = now;
    run('b', { sessionId: 's2' }, 'ok', undefined, 10);
    monitor.jobEnd(job('old', { startedAt: 0, durationMs: 100 }));
    monitor.jobEnd(job('new', { sessionId: 's2', startedAt: mid, durationMs: 100 }));
    monitor.jobEnd(job('nostart'));
    expect(monitor.callsSince(mid + 1).map((c) => c.id)).toEqual(['b']);
    expect(monitor.jobsSince(mid).map((j) => j.jobId)).toEqual(['new']);
    expect(monitor.jobsSince(0).map((j) => j.jobId).sort()).toEqual(['new', 'old']);
  });
});
