import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Json } from '../acp/rpc.js';
import { pipeServer, type Answer } from '../codebuddy/pipe.fixture.js';
import { pluginEntries } from './plugin.js';
import { DSH_DISABLED_PLUGINS, DSH_LOCKED_DISABLED_PLUGINS } from './profile.js';

it('离线探测的停用和锁定插件与本机、客体共用的驱动配置一致', async () => {
  const file = new URL('../../../delegateProbe/assets/scripts/lib.mjs', import.meta.url);
  const { FALLBACK_TUNING_DEFAULTS } = await import(/* @vite-ignore */ file.href);
  expect(FALLBACK_TUNING_DEFAULTS.dsh.defaults).toEqual([...DSH_DISABLED_PLUGINS]);
  expect(FALLBACK_TUNING_DEFAULTS.dsh.locked).toEqual([...DSH_LOCKED_DISABLED_PLUGINS]);
});

async function setup(answer: Answer = () => '短', shaping = true) {
  const server = await pipeServer(answer);
  onTestFinished(server.close);
  const entries = await pluginEntries(server.dir, { pipe: server.address, shaping });
  const load = async (id: string) => import(/* @vite-ignore */ entries.find(e => e.id === id)!.name) as Promise<{ inject: string[]; apply(ctx: Json): void }>;
  return { ...server, entries, load };
}
type Listener = (...params: unknown[]) => unknown;
function context(services: Json = {}) {
  const listeners = new Map<string, Listener[]>();
  const ctx = { ...services, on: (name: string, listener: Listener) => { listeners.set(name, [...listeners.get(name) ?? [], listener]); } };
  return { ctx, fire: async (name: string, ...params: unknown[]) => {
    let value: unknown;
    for (const listener of listeners.get(name) ?? []) value = await listener(...params);
    return value;
  } };
}

async function tools(answer?: Answer) {
  const s = await setup(answer);
  const { ctx, fire } = context({ tools: {} });
  (await s.load('cosyee-tool-result')).apply(ctx);
  const after = (result: Json, decision: unknown = { kind: 'accept' }, name = 'pwsh') =>
    fire('tools/post-execute', { name, callId: 'c1' }, result, async () => decision);
  return { ...s, after };
}
const text = (value: string) => ({ type: 'text', text: value });

it('结果换成截短版，补回退出码，图片等内容原样保留', async () => {
  const s = await tools();
  const image = { type: 'image', data: 'x' };
  expect(await s.after({ content: [text('甲'), image, text('乙\n[exit code: 7]')], value: {} }))
    .toEqual({ kind: 'accept', content: [text('短\n[exit code: 7]'), image] });
  expect(s.received[0]).toEqual({ toolName: 'pwsh', toolUseId: 'c1', text: '甲\n乙\n[exit code: 7]', exitCode: 7 });
  await s.after({ content: [text('错')], isError: true });
  expect(s.received[1].isError).toBe(true);
});

it('dsh 自己存过文件的带上位置', async () => {
  const s = await tools(() => null);
  await s.after({ content: [text('甲')], value: { stdout: { spillPath: 'C:/a.txt' } } });
  await s.after({ content: [text('甲\n[output truncated; full output: C:/b.txt]')] });
  await s.after({ content: [text('甲')] }, { kind: 'accept', content: [text('预览\n(Omitted 9 bytes. Full formatted result stored at: C:/c.txt.)')] });
  expect(s.received.map(p => p.storedPath)).toEqual(['C:/a.txt', 'C:/b.txt', 'C:/c.txt']);
});

it('里层拒绝或换值、Cosyee 自带工具、没有文字时原样返回', async () => {
  const s = await tools();
  const content = [text('甲')];
  for (const decision of [{ kind: 'reject' }, { kind: 'accept', value: 1 }, null])
    expect(await s.after({ content }, decision)).toBe(decision);
  const accept = { kind: 'accept' };
  expect(await s.after({ content }, accept, 'mcp__cosyee__Read')).toBe(accept);
  expect(await s.after({ content: [] }, accept)).toBe(accept);
  expect(await s.after({}, accept)).toBe(accept);
  expect(s.received).toEqual([]);
});

it.each(['BAD', 'CLOSE', null, undefined])('宿主回复 %s 时保留原结果，不抛错也不卡住', async reply => {
  const s = await tools(() => reply);
  const accept = { kind: 'accept' };
  expect(await s.after({ content: [text('甲')] }, accept)).toBe(accept);
}, 10_000);

it('没有截短能力时不插入截短插件，其余照常；缺服务时不报错', async () => {
  const s = await setup(undefined, false);
  expect(s.entries.map(e => e.id)).toEqual(['cosyee-turns', 'cosyee-jobs', 'cosyee-compact-limit']);
  for (const { id } of s.entries) expect((await s.load(id)).apply({})).toBeUndefined();
});

it('上报回合起止，次序不乱', async () => {
  const s = await setup();
  const { ctx, fire } = context();
  (await s.load('cosyee-turns')).apply(ctx);
  for (const type of ['turn/start', 'assistant/message', 'turn/end']) void fire('session/event', {}, { type, data: { turn: 3 } });
  await vi.waitFor(() => expect(s.received).toHaveLength(2));
  expect(s.received).toMatchObject([{ kind: 'dsh', event: 'turn/start', turn: 3 }, { kind: 'dsh', event: 'turn/end', turn: 3 }]);
});

it('压缩线按运行时的真实值算；没有窗口就不报', async () => {
  const s = await setup();
  let window: number | undefined = 200_000;
  const { ctx, fire } = context({ compaction: { config: { thresholdRatio: 0.9, headroomTokens: 65_536 } },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: window }, defaultMaxTokens: 8000 }) } });
  (await s.load('cosyee-compact-limit')).apply(ctx);
  const session = { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) };
  await fire('session/event', session, { type: 'assistant/message' });
  await fire('session/event', session, { type: 'assistant/message' });
  window = undefined;
  await fire('session/event', session, { type: 'assistant/message' });
  await vi.waitFor(() => expect(s.received).toHaveLength(1));
  await new Promise(r => setTimeout(r, 50));
  expect(s.received).toEqual([{ kind: 'dsh', event: 'limit', compactAt: 200_000 - 8000 - 65_536 }]);
});

async function jobs(kill: (id: string) => void = () => {}) {
  const s = await setup();
  let notify!: (event: Json) => void;
  let output = '';
  const service = { events: { subscribe: (_: unknown, listener: typeof notify) => { notify = listener; } },
    readAt: (_id: string, from: number) => ({ chunks: [{ text: output.slice(from) }], next: output.length }), kill: vi.fn(kill) };
  const { ctx, fire } = context({ tools: {}, jobs: service });
  (await s.load('cosyee-jobs')).apply(ctx);
  const job = (id: string, label: string, more: Json = {}) => ({ id, kind: 'pwsh', label, owner: 'o', status: 'running', startedAt: 1, ...more });
  const stop = async (id: string) => {
    await mkdir(path.join(s.dir, 'stop'), { recursive: true });
    await writeFile(path.join(s.dir, 'stop', randomUUID() + '.json'), JSON.stringify({ id }));
  };
  return { ...s, fire, notify: (event: Json) => notify(event), write: (value: string) => { output += value; }, job, stop, service };
}

it('后台任务报编号、命令、输出位置和结束状态，输出另存一份', async () => {
  const s = await jobs();
  s.notify({ type: 'registered', job: s.job('j/1', 'npm test') });
  await s.fire('tools/post-execute', { callId: 'c9', arguments: { description: '跑测试' } }, { value: { jobId: 'j/1' } }, async () => 1);
  s.write('第一段');
  s.notify({ type: 'output', id: 'j/1', owner: 'o' });
  s.write('第二段');
  s.notify({ type: 'settled', job: s.job('j/1', 'npm test', { status: 'completed', exitCode: 0, finishedAt: 9 }) });
  s.notify({ type: 'registered', job: s.job('j2', 'bad') });
  await s.fire('tools/post-execute', { callId: 'c10' }, { value: { jobId: 'j2' } }, async () => 1);
  s.notify({ type: 'settled', job: s.job('j2', 'bad', { status: 'completed', exitCode: 2 }) });
  await vi.waitFor(() => expect(s.received).toHaveLength(4));
  const { outputPath } = s.received[0];
  expect(readFileSync(outputPath, 'utf8')).toBe('第一段第二段');
  expect(s.received).toMatchObject([
    { event: 'job', id: 'j/1', jobKind: 'pwsh', command: 'npm test', state: 'running', startedAt: 1, toolUseId: 'c9', description: '跑测试' },
    { id: 'j/1', state: 'done', endedAt: 9 },
    { id: 'j2', state: 'running' }, { id: 'j2', state: 'failed' }]);
  await s.stop('j/1');
  await vi.waitFor(() => expect(s.received.at(-1)).toMatchObject({ event: 'stopped', id: 'j/1', stopped: false }));
  expect(s.service.kill).not.toHaveBeenCalled();
});

it('任务都结束后不再轮询，又有任务时恢复', async () => {
  const s = await jobs();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  for (const id of ['a', 'b']) {
    s.notify({ type: 'registered', job: s.job(id, 'dir') });
    vi.advanceTimersByTime(20_000);
    expect(vi.getTimerCount()).toBe(1);
    s.notify({ type: 'settled', job: s.job(id, 'dir', { status: 'completed', exitCode: 0 }) });
    vi.advanceTimersByTime(4000);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(vi.getTimerCount()).toBe(0);
  }
});

it('前台命令虽然也登记成任务，但不列入后台，也不留输出文件', async () => {
  const s = await jobs();
  s.notify({ type: 'registered', job: s.job('f', 'dir') });
  s.write('内容');
  s.notify({ type: 'output', id: 'f', owner: 'o' });
  s.notify({ type: 'settled', job: s.job('f', 'dir', { status: 'completed', exitCode: 0 }) });
  await s.fire('tools/post-execute', { callId: 'c1' }, { value: { jobId: 'f' } }, async () => 1);
  await new Promise(r => setTimeout(r, 50));
  expect(s.received).toEqual([]);
  expect(existsSync(path.join(s.dir, 'jobs', 'f.log'))).toBe(false);
});

it.skipIf(process.platform !== 'win32')('停止时连命令启动的子进程一起结束，不碰命令相同范围以外的进程', async () => {
  const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const mark = 'cosyee-' + randomUUID();
  const file = (name: string) => path.join(s.dir, name + '.pid');
  const label = (name: string) => `& '${process.execPath}' -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)" '${file(name)}' ${mark}-${name}`;
  const children = new Map<string, ChildProcess>();
  const s = await jobs(id => {
    // 与真实 dsh 一样，只结束外层进程。
    children.get(id)!.kill();
    s.notify({ type: 'settled', job: s.job(id, label(id), { status: 'killed' }) });
  });
  const pids: number[] = [];
  onTestFinished(async () => {
    for (const child of children.values()) child.kill();
    for (const pid of pids) try { process.kill(pid); } catch { /* 已结束 */ }
  });
  for (const id of ['a', 'b']) {
    children.set(id, spawn(powershell, ['-NoProfile', '-Command', label(id)], { windowsHide: true, stdio: 'ignore' }));
    s.notify({ type: 'registered', job: s.job(id, label(id), { startedAt: Date.now() }) });
  }
  await vi.waitFor(() => expect(['a', 'b'].every(id => existsSync(file(id)) && readFileSync(file(id), 'utf8'))).toBe(true), { timeout: 10_000 });
  pids.push(...['a', 'b'].map(id => Number(readFileSync(file(id), 'utf8'))));
  await s.stop('a');
  await vi.waitFor(() => expect(s.received.find(p => p.event === 'stopped')).toMatchObject({ id: 'a', stopped: true }), { timeout: 15_000 });
  expect(() => process.kill(pids[0], 0)).toThrow();
  expect(process.kill(pids[1], 0)).toBe(true);
}, 30_000);

it('停不掉时如实回报', async () => {
  const s = await jobs();
  s.notify({ type: 'registered', job: s.job('ghost', 'cosyee-no-such-' + randomUUID()) });
  await s.stop('ghost');
  await vi.waitFor(() => expect(s.received.at(-1)).toMatchObject({ event: 'stopped', id: 'ghost', stopped: false }), { timeout: 15_000 });
}, 20_000);
