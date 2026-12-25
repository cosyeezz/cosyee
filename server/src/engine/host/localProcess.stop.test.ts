import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { localSpawn } from './localProcess.js';
import type { LocalDualOptions } from './localTypes.js';

const { kill } = vi.hoisted(() => ({ kill: vi.fn() }));
vi.mock('../../cli/process.js', async original => ({
  ...await original<typeof import('../../cli/process.js')>(), killTree: kill,
}));
vi.mock('../../childRegistry.js', async original => ({
  ...await original<typeof import('../../childRegistry.js')>(), recordChild: vi.fn(),
}));

let dir: string | undefined;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  kill.mockReset();
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  dir = undefined;
});

function start() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-stop-'));
  const spawn = localSpawn({} as LocalDualOptions, () => undefined);
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { CODEX_HOME: dir } });
}

it.runIf(process.platform === 'win32')('外壳先退出时，停止要等整棵进程树终止完', async () => {
  let treeGone!: () => void;
  kill.mockImplementation((pid: number) => {
    process.kill(pid);
    return new Promise<void>(resolve => { treeGone = resolve; });
  });
  const proc = await start();
  let stopped = false;
  const stopping = proc.stop().then(() => { stopped = true; });
  await proc.exited;
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(stopped).toBe(false);
  treeGone();
  await stopping;
});

it.runIf(process.platform === 'win32')('连续两次停止复用同一次等待，不重复发起终止覆盖', async () => {
  let treeGone!: () => void;
  kill.mockImplementation((pid: number) => {
    process.kill(pid);
    return new Promise<void>(resolve => { treeGone = resolve; });
  });
  const proc = await start();
  const first = proc.stop();
  const second = proc.stop();
  expect(second).toBe(first);
  await proc.exited;
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(kill).toHaveBeenCalledTimes(1);
  treeGone();
  await Promise.all([first, second]);
  expect(kill).toHaveBeenCalledTimes(1);
});

it.runIf(process.platform === 'win32')('终止命令卡住时最多等 5 秒，记中文警告且不拖住关闭', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  kill.mockImplementation((pid: number) => { process.kill(pid); return new Promise<void>(() => {}); });
  const proc = await start();
  const begin = Date.now();
  await proc.stop();
  expect(Date.now() - begin).toBeGreaterThanOrEqual(4900);
  expect(warn).toHaveBeenCalledTimes(1);
  const msg = String(warn.mock.calls[0]?.[0] ?? '');
  expect(msg).toContain('超过 5 秒');
  expect(msg).toContain(`pid=${proc.pid}`);
  expect(msg).not.toContain('setInterval');
}, 15000);
