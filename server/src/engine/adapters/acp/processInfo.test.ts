import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import type { DriverEvent, DriverProcess, DriverSession, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { FakeCli } from './fake.js';
import type { Family } from './rpc.js';
import type { Session } from './session.js';

const identity = { COSYEE_SESSION_ID: 'parent', COSYEE_TASK_ID: 'dlg_1', COSYEE_BROWSER_CALLER: 'dlg_1' };

const acpFamilies = ['codebuddy', 'dsh', 'kirocli'] as const;
// Windows x64 source tests exercise the compatibility path when the addon is absent.
const hasSecurePipe = process.platform !== 'win32' || process.arch === 'x64'
  || existsSync(fileURLToPath(new URL('./secure-pipe.node', import.meta.url)));

async function setup(type: Family, wrap?: (p: DriverProcess) => DriverProcess) {
  const f = new FakeCli(type);
  const envs: (Record<string, string | undefined> | undefined)[] = [];
  const spawn = f.ctx.spawn;
  const driver = await f.adapter.createDriver({
    ...f.ctx,
    spawn: (...args) => {
      const proc = spawn(...args);
      envs.push(args[2]?.env);
      return wrap ? wrap(proc) : proc;
    },
  });
  const base = await f.spec();
  // dsh 默认会开启依赖私有管道的插件桥；隔离工作树若未构建 secure-pipe.node，用 only: [] 走真实 AcpSession 路径。
  const spec: DriverStart = type === 'dsh' && !hasSecurePipe
    ? { ...base, resources: { ...base.resources, tools: { only: [] } } }
    : base;
  const emit = (e: DriverEvent) => { f.events.push(e); };
  onTestFinished(async () => {
    for (const child of f.children) child.end();
    await Promise.all(f.children.map(child => child.process.exited));
    await driver.dispose();
    f.cleanup();
  });
  return { f, driver, spec, emit, envs };
}

async function assertReportsAndKeepsPid(type: Family) {
  const { f, driver, spec, emit } = await setup(type);
  const session = await driver.start(spec, emit) as Session & DriverSession;
  const pid = f.child.process.pid;
  expect(session.processInfo?.()).toEqual({ pid, activeSessions: 1, exclusive: true });

  // 触发崩溃退出：acp/session.ts 会先置 closed 再发 turn.end，processInfo 仍须返回原 PID 供残留检测。
  f.child.end();
  await f.child.process.exited;
  await expect.poll(() => f.events.some(e => e.kind === 'exit')).toBe(true);
  expect(session.processInfo?.()).toEqual({ pid, activeSessions: 1, exclusive: true });

  await session.close();
}

async function assertNullWhenInvalid(type: Family) {
  const { driver, spec, emit } = await setup(type, p => ({ ...p, pid: 0 }));
  const session = await driver.start(spec, emit) as Session & DriverSession;
  expect(session.processInfo?.()).toBeNull();

  // 模拟尚未挂载 rpc 的极端状态
  Object.assign(session, { rpc: undefined });
  expect(session.processInfo?.()).toBeNull();

  await session.close();
}

async function delegateEnv(type: Family) {
  const { driver, spec, emit, envs } = await setup(type);
  const session = await driver.start(testDriverStart(type, { ...spec, spec: undefined, kind: 'delegate', parent: { sessionId: 'parent', taskId: 'dlg_1' } }), emit);
  await session.close();
  return envs.at(-1);
}
it.each(acpFamilies)('%s 委派子进程带发起会话、任务号和浏览器标识', async type => {
  expect(await delegateEnv(type)).toMatchObject(identity);
});
it.runIf(hasSecurePipe)('pi 委派保留本会话编号供宿主核对，另带发起会话、任务号和浏览器标识', async () => {
  expect(await delegateEnv('pi')).toMatchObject({ ...identity, COSYEE_SESSION_ID: 'session', COSYEE_PI_PARENT_SESSION: 'parent' });
});

it.each(acpFamilies)('%s 启动后上报独占进程号，崩溃后仍保留原 PID', assertReportsAndKeepsPid);
it.each(acpFamilies)('%s 进程号无效或未挂载 rpc 时返回 null', assertNullWhenInvalid);

// PiSession 启动时需要私有管道，兼容模式也必须运行这些断言。
it.runIf(hasSecurePipe)('pi 启动后上报独占进程号，崩溃后仍保留原 PID', () => assertReportsAndKeepsPid('pi'));
it.runIf(hasSecurePipe)('pi 进程号无效或未挂载 rpc 时返回 null', () => assertNullWhenInvalid('pi'));
