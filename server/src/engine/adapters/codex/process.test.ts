import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { SessionKind } from '@cosyee/shared';
import type { DriverContext, DriverEvent, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { localSpawn } from '../../host/localProcess.js';
import type { LocalDualOptions } from '../../host/localTypes.js';
import { createCodexDriver } from './driver.js';
import { prompt } from './common/fixture.js';
import type { Json } from './common/rpc.js';

// 自写的假服务：stuck 轮应答中断但永不收尾，关掉标准输入也不退出，并留一个子进程模拟正在运行的命令。
const server = String.raw`
const { spawn } = require('node:child_process');
const fs = require('node:fs');
setTimeout(() => process.exit(9), 30000);
const write = msg => process.stdout.write(JSON.stringify(msg) + '\n');
let seq = 0;
const waiting = new Map();
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params: p, result, error } = JSON.parse(line);
  if (!method) {
    fs.appendFileSync('replies.jsonl', JSON.stringify({ id, result, error }) + '\n');
    waiting.get(id)?.();
    return;
  }
  const reply = result => write({ id, result });
  if (method === 'initialize') return reply({ userAgent: 'codex/0.179.0' });
  if (method === 'thread/start' || method === 'thread/resume')
    return reply({ thread: { id: p.threadId ?? 'thread-' + process.pid + '-' + ++seq, turns: [] } });
  if (method === 'thread/unsubscribe' || method === 'turn/interrupt') return reply({});
  if (method !== 'turn/start') return id == null ? undefined : write({ id, error: { code: -32601, message: 'no' } });
  const threadId = p.threadId, text = p.input[0].text, turn = { id: 'turn-' + ++seq, status: 'inProgress', items: [] };
  const notify = (method, params) => write({ method, params: { threadId, ...params } });
  const done = () => notify('turn/completed', { turn: { ...turn, status: 'completed', error: null } });
  notify('turn/started', { turn });
  reply({ turn });
  if (text === 'stuck') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    fs.writeFileSync('child.pid', String(child.pid));
    return;
  }
  if (text === 'odd') {
    write({ method: 'future/global', params: { value: 1 } });
    write({ method: 'future/bare' });
    notify('future/thread', { turnId: turn.id, value: { nested: [] } });
    notify('item/started', { turnId: turn.id, item: { type: 'futureItem', id: 'x' } });
    notify('item/completed', { turnId: turn.id, item: { type: 'futureItem', id: 'x' } });
    notify('turn/completed', { turn: { id: 'someone-else', status: 'failed', error: { message: 'other' } } });
    write({ id: 9999, result: { ok: true } });
    write({ id: 'r-thread', method: 'future/request', params: { threadId, turnId: turn.id } });
    write({ id: 'r-other', method: 'future/request', params: { threadId: 'missing' } });
    write({ id: 'r-bare', method: 'future/request' });
    let left = 3;
    for (const key of ['r-thread', 'r-other', 'r-bare']) waiting.set(key, () => { if (!--left) done(); });
    return;
  }
  notify('item/agentMessage/delta', { turnId: turn.id, itemId: 'a', delta: 'done' });
  done();
});`;

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } // 只查存活，不发信号
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
};
const gone = (pid: number) => expect.poll(() => alive(pid), { timeout: 8000, interval: 20 }).toBe(false);

async function setup() {
  const cwd = await mkdtemp(path.join(tmpdir(), 'cosyee-codex-exit-'));
  const home = path.join(cwd, 'home'), script = path.join(cwd, 'server.cjs');
  await mkdir(home);
  await writeFile(script, server);
  const pids: number[] = [];
  const spawn = localSpawn({} as LocalDualOptions, () => undefined);
  const ctx: DriverContext = {
    workDir: cwd, machine: 'local', platform: process.platform, log() {},
    cli: { command: process.execPath, args: [script], version: '0.179.0' },
    host: { async call() { return []; }, async api() { throw Error(); }, async callTool() { throw Error(); } },
    async fetch() { throw Error('unexpected fetch'); },
    spawn(...args) { const proc = spawn(...args); pids.push(proc.pid!); return proc; },
  };
  const driver = createCodexDriver(ctx, { limits: { cancel: 100 } });
  onTestFinished(async () => {
    await driver.dispose();
    for (const pid of pids) await gone(pid);
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  async function open(kind: SessionKind, sessionId: string, native?: DriverStart['native']) {
    const events: DriverEvent[] = [];
    const session = await driver.start(testDriverStart('codex', {
      cwd, sessionId, systemPrompt: '规则', account: { accountId: 'a', env: {}, home }, kind, model: 'gpt-5.5', native,
      unattended: false, ephemeral: false, resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] },
    }), e => events.push(e));
    const wait = async (kind: DriverEvent['kind'], n = 1): Promise<Json> => {
      const found = () => events.filter(e => e.kind === kind);
      await expect.poll(() => found().length, { timeout: 8000, interval: 10 }).toBeGreaterThanOrEqual(n);
      return found()[n - 1].data as Json;
    };
    return { session, events, wait };
  }
  const file = (name: string) => readFile(path.join(cwd, name), 'utf8');
  async function childPid() {
    await expect.poll(() => file('child.pid').catch(() => ''), { timeout: 8000, interval: 20 }).not.toBe('');
    return Number(await file('child.pid'));
  }
  return { driver, open, pids, file, childPid };
}

it('取消超时后真实进程和它的子进程都消失，账号与线程占用归还', async () => {
  const f = await setup();
  const a = await f.open('chat', 'one');
  await a.session.prompt(prompt('stuck'));
  const child = await f.childPid();
  const pid = f.pids.at(-1)!;
  expect(alive(pid)).toBe(true);
  await a.session.interrupt();
  expect(await a.wait('turn.end')).toMatchObject({ outcome: 'interrupted' });
  await a.wait('exit');
  // exit 事件发出时进程必须已经退出，不能只是发过停止请求。
  expect(alive(pid)).toBe(false);
  await gone(child);

  const b = await f.open('chat', 'one', a.session.native!);
  expect(f.pids.at(-1)).not.toBe(pid);
  await b.session.prompt(prompt('hi'));
  expect(await b.wait('turn.end')).toMatchObject({ outcome: 'ok', text: 'done' });
  await b.session.close();
  await f.driver.release('a');
  for (const p of f.pids) expect(alive(p)).toBe(false);
});

it('两个委派共用进程时，先取消超时的一方归还占用但不杀进程，最后一方离开才停', async () => {
  const f = await setup();
  const a = await f.open('delegate', 'one');
  const b = await f.open('delegate', 'two');
  const pid = f.pids.at(-1)!;
  const count = f.pids.length;
  await a.session.prompt(prompt('stuck'));
  await f.childPid();
  await a.session.interrupt();
  expect(await a.wait('turn.end')).toMatchObject({ outcome: 'interrupted' });
  await a.wait('exit');
  expect(alive(pid)).toBe(true);
  await b.session.prompt(prompt('hi'));
  expect(await b.wait('turn.end')).toMatchObject({ outcome: 'ok', text: 'done' });

  // 异常归还过的进程不再接新会话
  const c = await f.open('delegate', 'three');
  expect(f.pids).toHaveLength(count + 1);
  expect(f.pids.at(-1)).not.toBe(pid);
  await b.session.close();
  expect(alive(pid)).toBe(false);
  await c.session.close();
});

it('未知通知、未知条目、未知回执和未知反向请求都不影响当前轮，反向请求逐条答不支持', async () => {
  const f = await setup();
  const a = await f.open('chat', 'one');
  await a.session.prompt(prompt('odd'));
  expect(await a.wait('turn.end')).toMatchObject({ outcome: 'ok' });
  const replies = (await f.file('replies.jsonl')).trim().split('\n').map(l => JSON.parse(l));
  expect(replies.map(r => r.id).sort()).toEqual(['r-bare', 'r-other', 'r-thread']);
  for (const r of replies) expect(r).toMatchObject({ error: { code: -32601 } });
  await a.session.prompt(prompt('hi'));
  expect(await a.wait('turn.end', 2)).toMatchObject({ outcome: 'ok', text: 'done' });
  expect(a.events.filter(e => e.kind === 'turn.end')).toHaveLength(2);
  expect(a.events.some(e => e.kind === 'exit')).toBe(false);
  await a.session.close();
});
