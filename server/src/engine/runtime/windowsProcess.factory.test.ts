import { getEventListeners, once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createWindowsSpawn } from './windowsProcess.js';
import { createJob, windowsApi } from './windowsJob.js';

vi.mock('./windowsJob.js', () => ({
  windowsApi: vi.fn(() => ({ systemDir: 'C:\\Windows\\System32' })),
  createJob: vi.fn(() => ({
    pid: 1234, streams: [new PassThrough(), new PassThrough(), new PassThrough()],
    close: vi.fn(), terminate: vi.fn(), poll: () => 37,
  })),
}));

it('工厂只绑定一次，预取消不创建进程，启动后同步返回 Job 的 PID 和流，停止一次', async () => {
  const native = {};
  const start = createWindowsSpawn(native);
  const file = 'C:\\应用 目录\\probe.exe';
  const cwd = 'C:\\工作 目录';
  expect(() => start(file, [], { signal: AbortSignal.abort() })).toThrowError(expect.objectContaining({ code: 'CANCELLED' }));
  expect(createJob).not.toHaveBeenCalled();
  const proc = start(file, ['arg'], { cwd });
  expect(windowsApi).toHaveBeenCalledTimes(1);
  expect(windowsApi).toHaveBeenCalledWith(native);
  expect(createJob).toHaveBeenCalledTimes(1);
  const [api, spec] = vi.mocked(createJob).mock.calls[0];
  expect(api.systemDir).toBe('C:\\Windows\\System32');
  expect([spec.cwd, spec.file, spec.line]).toEqual([cwd, file, '"' + file + '" "arg"']);
  const job = vi.mocked(createJob).mock.results[0].value;
  expect(proc.pid).toBe(1234);
  expect(proc.child.pid).toBe(proc.pid);
  expect(proc.child.stdin).toBe(job.streams[0]);
  expect(proc.child.stdout).toBe(job.streams[1]);
  expect(proc.child.stderr).toBe(job.streams[2]);
  const stopped = proc.stop();
  expect(proc.stop()).toBe(stopped);
  await stopped;
  expect(job.terminate).toHaveBeenCalledTimes(1);
  expect(job.close).toHaveBeenCalledTimes(1);
  expect(await proc.exited).toEqual({ code: 37, signal: null });
});

it('创建失败转成 ENGINE_UNAVAILABLE，不退回普通 spawn', () => {
  vi.mocked(createJob).mockImplementationOnce(() => { throw new Error('create'); });
  const start = createWindowsSpawn({});
  expect(() => start('C:\\probe.exe', [])).toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
});

function pausedOutput() {
  const controller = new AbortController();
  const proc = createWindowsSpawn({})('C:\\probe.exe', [], { signal: controller.signal });
  const job = vi.mocked(createJob).mock.results.at(-1)!.value;
  const [, out, err]: PassThrough[] = job.streams;
  const events: string[] = [];
  out.setEncoding('utf8').on('data', chunk => events.push(JSON.parse(chunk).result)).pause();
  err.setEncoding('utf8').on('data', chunk => events.push(chunk)).pause();
  proc.child.once('exit', () => events.push('exit'));
  void proc.exited.then(() => events.push('exited'));
  out.end('{"id":1,"result":"最后一条"}\n');
  err.end('诊断');
  vi.advanceTimersByTime(500);
  return { proc, job, out, err, events, controller };
}

it.each(['stdout', 'stderr'])('自然退出先释放 Job，最后等待暂停的 %s 交付', async last => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { proc, job, out, err, events, controller } = pausedOutput();
  try {
    await nextTurn();
    expect(job.close).toHaveBeenCalledTimes(1);
    expect(proc.child.stdin!.destroyed).toBe(true);
    expect(events).toEqual([]);
    const [first, second] = last === 'stdout' ? [err, out] : [out, err];
    const end = once(first, 'end');
    first.resume();
    await end;
    await nextTurn();
    expect(events).toEqual([last === 'stdout' ? '诊断' : '最后一条']);
    second.resume();
    expect((await proc.exited).code).toBe(37);
    expect(events.slice(-2)).toEqual(['exit', 'exited']);
    expect(events.slice(0, 2).sort()).toEqual(['最后一条', '诊断'].sort());
    for (const stream of [out, err]) {
      expect(stream.listenerCount('end')).toBe(0);
      expect(stream.listenerCount('close')).toBe(0);
    }
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { await proc.stop(); vi.useRealTimers(); }
});

it.each(['stop', 'abort'])('%s 能打断末帧等待，重复停止不再操作已释放 Job', async action => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { proc, job, out, err, events, controller } = pausedOutput();
  try {
    await nextTurn();
    expect(events).toEqual([]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    const stopping = action === 'stop' ? proc.stop({ graceMs: 5000 }) : undefined;
    if (action === 'abort') controller.abort();
    await nextTurn();
    expect(events).toEqual(['exit', 'exited']);
    const repeated = proc.stop();
    expect(stopping ?? proc.stop()).toBe(repeated);
    await repeated;
    expect(job.terminate).not.toHaveBeenCalled();
    expect(job.close).toHaveBeenCalledTimes(1);
    for (const stream of [out, err]) {
      expect(stream.destroyed).toBe(true);
      expect(stream.listenerCount('end')).toBe(0);
      expect(stream.listenerCount('close')).toBe(0);
    }
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { out.resume(); err.resume(); vi.useRealTimers(); }
});

it('readline 在 end 回调中交付没有换行的最后一条 RPC', async () => {
  const proc = createWindowsSpawn({})('C:\\probe.exe', []);
  const job = vi.mocked(createJob).mock.results.at(-1)!.value;
  const [, out, err]: PassThrough[] = job.streams;
  const events: string[] = [];
  createInterface({ input: out, crlfDelay: Infinity }).on('line', line => events.push(JSON.parse(line).result));
  proc.child.on('exit', () => events.push('exit'));
  err.destroy();
  out.end('{"id":9,"result":"final"}');
  await proc.exited;
  expect(events).toEqual(['final', 'exit']);
});

it('退出前只排空已满且未承接的流，退出后排空未满的无人读取流', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const proc = createWindowsSpawn({})('C:\\probe.exe', []);
  const job = vi.mocked(createJob).mock.results.at(-1)!.value;
  const [, out, err]: PassThrough[] = job.streams;
  try {
    vi.spyOn(job, 'poll').mockReturnValueOnce(undefined);
    out.write(Buffer.alloc(out.readableHighWaterMark));
    err.write('pending');
    vi.advanceTimersByTime(500);
    expect([out.readableFlowing, err.readableFlowing]).toEqual([true, null]);
    vi.advanceTimersByTime(500);
    expect(err.readableFlowing).toBe(true);
    out.end();
    err.end();
    await proc.exited;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); await proc.stop(); }
});

it('读取端自行关闭也结束等待，不重复交付退出事件', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { proc, out, err, events } = pausedOutput();
  try {
    out.destroy();
    err.destroy();
    await nextTurn();
    expect(events).toEqual(['exit', 'exited']);
    expect(out.listenerCount('end') + err.listenerCount('end')).toBe(0);
  } finally { await proc.stop(); vi.useRealTimers(); }
});

it('写满的活动消费者已暂停时，检查进程状态不能抢读', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const proc = createWindowsSpawn({})('C:\\probe.exe', []);
  const job = vi.mocked(createJob).mock.results.at(-1)!.value;
  const [, out]: PassThrough[] = job.streams;
  const consume = vi.fn();
  try {
    vi.spyOn(job, 'poll').mockReturnValueOnce(undefined);
    out.on('data', consume).pause();
    out.write(Buffer.alloc(out.readableHighWaterMark));
    vi.advanceTimersByTime(500);
    await nextTurn();
    expect(consume).not.toHaveBeenCalled();
    expect(out.isPaused()).toBe(true);
  } finally { vi.useRealTimers(); await proc.stop(); }
});

it('进程仍在运行时请求停止，不等待已暂停的读取端恢复', async () => {
  vi.useFakeTimers();
  const proc = createWindowsSpawn({})('C:\\probe.exe', []);
  const out = proc.child.stdout!;
  const err = proc.child.stderr!;
  try {
    out.on('data', () => {}).pause();
    err.on('data', () => {}).pause();
    const stopped = proc.stop();
    vi.advanceTimersByTime(5);
    expect(out.destroyed && err.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await stopped;
  } finally { vi.useRealTimers(); out.destroy(); err.destroy(); }
});
