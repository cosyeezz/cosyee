import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { killTree } from '../../cli/process.js';
import { KernelProcess } from './process.js';

vi.mock('../../cli/process.js', () => ({ killTree: vi.fn(), killTreeSync: vi.fn() }));

const launch = { bin: 'fake', config: '{}', ports: [10001, 10002] };

function setup() {
  vi.useFakeTimers();
  const children: ChildProcess[] = [];
  const spawnFn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { pid: 101 + children.length, exitCode: null, signalCode: null }) as ChildProcess;
    children.push(child);
    return child;
  });
  const probe = vi.fn(async (_port: number) => true);
  const onReady = vi.fn();
  const proc = new KernelProcess('xray', { runDir: os.tmpdir, spawnFn: spawnFn as unknown as typeof spawn, probe, onReady });
  return { proc, children, probe, onReady };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('waits for the last of 32 inbound ports before publishing readiness', async () => {
  const { proc, children, probe, onReady } = setup();
  let release!: (ok: boolean) => void;
  const last = new Promise<boolean>(resolve => { release = resolve; });
  probe.mockImplementation(async port => port === 10031 ? last : true);
  const starting = proc.start({ ...launch, ports: Array.from({ length: 32 }, (_, i) => 10000 + i) });
  await vi.advanceTimersByTimeAsync(1);
  expect(proc.ready).toBe(false);
  expect(onReady).not.toHaveBeenCalled();
  release(true);
  await starting;
  expect(probe).toHaveBeenCalledTimes(32);
  expect(onReady).toHaveBeenCalledOnce();
  const stopping = proc.shutdown();
  children[0]!.emit('close', 0, null);
  await stopping;
});

it('cleans up a timed-out launch, waits for delayed close and allows a fresh start', async () => {
  const { proc, children, probe, onReady } = setup();
  probe.mockImplementation(async port => port === 10001);
  vi.mocked(killTree).mockImplementation(async () => {
    setTimeout(() => children[0]!.emit('close', 0, null), 500);
  });
  const pending = proc.start(launch);
  expect(proc.start(launch)).toBe(pending);
  const failed = expect(pending).rejects.toThrow('启动超时');
  await vi.advanceTimersByTimeAsync(10_100);
  expect(killTree).toHaveBeenCalledWith(101);
  expect(proc.pid()).toBe(101);
  expect(proc.ready).toBe(false);
  await vi.advanceTimersByTimeAsync(35_000);
  await failed;
  expect(proc.pid()).toBeNull();
  expect(children).toHaveLength(1);
  expect(onReady).not.toHaveBeenCalled();
  probe.mockResolvedValue(true);
  await proc.start(launch);
  expect(proc.pid()).toBe(102);
  expect(proc.ready).toBe(true);
});

it('retains a stuck child, rejects replacement and retries stop before allowing another launch', async () => {
  const { proc, children, probe } = setup();
  probe.mockResolvedValue(false);
  const failed = expect(proc.start(launch)).rejects.toThrow(/启动超时.*停止超时.*101/);
  await vi.advanceTimersByTimeAsync(14_000);
  await failed;
  expect(proc.state()).toMatchObject({ running: true, pid: 101 });
  expect(proc.ready).toBe(false);
  const blocked = expect(proc.start(launch)).rejects.toThrow('停止超时');
  await vi.advanceTimersByTimeAsync(3000);
  await blocked;
  expect(children).toHaveLength(1);
  const stop = proc.stop();
  const old = children[0]!;
  Object.assign(old, { exitCode: 0 });
  old.emit('exit', 0, null);
  await stop;
  expect(proc.state()).toEqual({ running: false, pid: null });
  probe.mockResolvedValue(true);
  await proc.start(launch);
  old.emit('close', 0, null);
  expect(proc.pid()).toBe(102);
  expect(proc.ready).toBe(true);
  expect(proc.state().error).toBeUndefined();
});

it('starts a replacement once when a new caller still needs it while the old child is stopping', async () => {
  const { proc, children } = setup();
  await proc.start(launch);
  const replacement = { ...launch, config: 'changed' };
  let needed = true;
  const first = proc.start(replacement, () => needed);
  await vi.advanceTimersByTimeAsync(1);
  expect(killTree).toHaveBeenCalledWith(101);
  needed = false;
  const second = proc.start(replacement, () => true);
  expect(second).toBe(first);
  children[0]!.emit('close', 0, null);
  await expect(second).resolves.toBeUndefined();
  expect(proc.ready).toBe(true);
  expect(children).toHaveLength(2);
});

it('cancels active and queued starts, shares stop and ignores late probe success', async () => {
  const { proc, probe, children, onReady } = setup();
  probe.mockImplementation(async () => new Promise(resolve => setTimeout(() => resolve(true), 500)));
  const active = expect(proc.start(launch)).rejects.toThrow('取消');
  await vi.advanceTimersByTimeAsync(1);
  const queued = expect(proc.start({ ...launch, config: 'changed' })).rejects.toThrow('取消');
  const stops = [proc.stop(), proc.shutdown()];
  await vi.advanceTimersByTimeAsync(500);
  await Promise.all([active, queued]);
  children[0]!.emit('close', 0, null);
  await Promise.all(stops);
  await vi.advanceTimersByTimeAsync(35_000);
  expect(killTree).toHaveBeenCalledTimes(1);
  expect(onReady).not.toHaveBeenCalled();
  expect(children).toHaveLength(1);
});

it('reuses a ready launch, stops normally and cancels pending crash recovery', async () => {
  const { proc, children } = setup();
  await Promise.all([proc.start(launch), proc.start(launch), proc.start(launch)]);
  expect(children).toHaveLength(1);
  const stop = proc.stop();
  expect(proc.ready).toBe(false);
  children[0]!.emit('close', 0, null);
  await stop;
  expect(proc.pid()).toBeNull();
  await proc.start(launch);
  children[1]!.emit('close', 1, null);
  await proc.shutdown();
  await vi.advanceTimersByTimeAsync(35_000);
  expect(children).toHaveLength(2);
});
