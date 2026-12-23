import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineBackgroundTask } from '@cosyee/shared';
import { expect, it, onTestFinished } from 'vitest';
import { AgyTasks, taskDir } from './background.js';

async function setup(old: number[] = [], pollMs = 10) {
  const home = await mkdtemp(path.join(tmpdir(), 'cosyee-agy-tasks-'));
  const dir = taskDir(home, 'sid');
  const log = async (n: number) => { await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, `task-${n}.log`), ''); };
  for (const n of old) await log(n);
  const reports: EngineBackgroundTask[][] = [];
  const tasks = new AgyTasks(dir, 'sid', list => reports.push(list), pollMs);
  onTestFinished(async () => { tasks.close(); await rm(home, { recursive: true, force: true }); });
  await tasks.open();
  const states = () => reports.map(list => list.map(t => [t.taskId, t.toolUseId, t.state]));
  const count = (n: number) => expect.poll(() => reports.length, { interval: 5 }).toBe(n);
  return { dir, log, reports, tasks, states, count };
}

const run = (CommandLine: string) => ({ CommandLine, toolSummary: '用途 ' + CommandLine });

it('转后台的命令列出编号、用途、状态和输出位置，跑完后只报一次结束', async () => {
  const s = await setup();
  s.tasks.step('call', 4);
  s.tasks.started('call', run('npm test'));
  await s.log(4);
  await s.count(1);
  expect(s.reports[0]).toEqual([{ taskId: 'sid/task-4', toolUseId: 'call', kind: 'shell', state: 'running', command: 'npm test',
    description: '用途 npm test', outputPath: path.join(s.dir, 'task-4.log'), startedAt: expect.any(Number) }]);
  await s.tasks.ended('call', 'done');
  await s.tasks.ended('call', 'failed');
  expect(s.reports).toHaveLength(2);
  expect(s.reports[1]).toMatchObject([{ taskId: 'sid/task-4', state: 'done', endedAt: expect.any(Number) }]);
  s.tasks.close();
  expect(s.reports).toHaveLength(2);
});

it('前台命令和续接会话里的旧日志不列出', async () => {
  const s = await setup([1, 2]);
  s.tasks.started('call', run('ls'));
  await new Promise(r => setTimeout(r, 60));
  await s.tasks.ended('call', 'done');
  expect(s.reports).toEqual([]);
});

it('并行命令按步骤号对应，不受完成先后影响', async () => {
  const s = await setup();
  s.tasks.step('a', 2);
  s.tasks.step('b', 3);
  s.tasks.started('a', run('a'));
  s.tasks.started('b', run('b'));
  await s.log(3);
  await s.count(1);
  await s.log(2);
  await s.count(2);
  await s.tasks.ended('b', 'failed');
  await s.tasks.ended('a', 'done');
  expect(s.states()).toEqual([
    [['sid/task-3', 'b', 'running']],
    [['sid/task-3', 'b', 'running'], ['sid/task-2', 'a', 'running']],
    [['sid/task-3', 'b', 'failed'], ['sid/task-2', 'a', 'running']],
    [['sid/task-2', 'a', 'done']],
  ]);
});

it('没有步骤号时只在唯一对应时关联，否则只列编号，全部命令结束时一并结束', async () => {
  const one = await setup();
  one.tasks.started('a', run('a'));
  await one.log(5);
  await one.count(1);
  expect(one.states()[0]).toEqual([['sid/task-5', 'a', 'running']]);

  const two = await setup();
  two.tasks.started('a', run('a'));
  two.tasks.started('b', run('b'));
  await two.log(5);
  await two.count(1);
  expect(two.reports[0][0]).not.toHaveProperty('toolUseId');
  expect(two.reports[0][0]).not.toHaveProperty('command');
  await two.tasks.ended('a', 'done');
  expect(two.reports).toHaveLength(1);
  await two.tasks.ended('b', 'done');
  expect(two.states().at(-1)).toEqual([['sid/task-5', undefined, 'done']]);
});

it('刚转后台就结束的命令也登记出来', async () => {
  const s = await setup([], 60_000);
  s.tasks.started('a', run('a'));
  await s.log(1);
  await s.tasks.ended('a', 'done');
  expect(s.states()).toEqual([[['sid/task-1', 'a', 'running']], [['sid/task-1', 'a', 'done']]]);
});

it('取消报停止，关闭报空表，之后不再查看目录', async () => {
  const s = await setup();
  s.tasks.started('a', run('a'));
  await s.log(1);
  await s.count(1);
  s.tasks.stopAll();
  expect(s.states().at(-1)).toEqual([['sid/task-1', 'a', 'stopped']]);
  s.tasks.started('b', run('b'));
  await s.log(2);
  await s.count(3);
  s.tasks.close();
  expect(s.reports.at(-1)).toEqual([]);
  s.tasks.started('c', run('c'));
  await s.log(3);
  await new Promise(r => setTimeout(r, 60));
  expect(s.reports).toHaveLength(4);
});
