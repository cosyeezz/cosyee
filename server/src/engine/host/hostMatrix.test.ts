import { expect, it } from 'vitest';
import { engineTools, MAIN_ENGINE_IDS, scheduledViaSession } from '@cosyee/shared';
import { ADAPTER_DECLARATIONS, hostPolicy } from '../adapters/declarations.js';

it.each([
  ['claude', 'sdk', 'claude', 'bound'],
  ['agy', 'acp', 'session', 'site'],
  ['codex', 'app-server', 'thread', 'directory'],
  ['pi', 'rpc', 'file', 'site'],
  ['codebuddy', 'acp', 'acp', 'site'],
  ['dsh', 'acp', 'acp', 'site'],
  ['kirocli', 'acp', 'acp', 'site'],
] as const)('%s 本机启动、原生存储与账号来源', (type, spawn, kind, source) => {
  const adapter = ADAPTER_DECLARATIONS[type];
  expect(adapter.host.spawn).toBe(spawn);
  expect(adapter.storage.kind).toBe(kind);
  expect(adapter.directory).toBe(source);
});

// 初值不是总时限；开始输出、工具调用和暂停仍由运行看门狗处理。
const matrix = [
  ['claude', 'normal', 'progress', 600_000, true, true],
  ['agy', 'normal', 'first', 300_000, false, false],
  ['codex', 'pool', 'first', 300_000, false, false],
  ['pi', 'fast', 'quiet', 300_000, false, false],
  ['codebuddy', 'normal', 'first', 300_000, false, false],
  ['dsh', 'normal', 'first', 300_000, false, false],
  ['kirocli', 'normal', 'first', 300_000, false, false],
] as const;

it('覆盖全部宿主，未登记的委派使用普通进程', () => {
  expect(matrix.map(row => row[0])).toEqual(MAIN_ENGINE_IDS);
  expect(hostPolicy('synthetic').cancel).toBe('normal');
});

it.each(matrix)('%s 委派生命周期与任务执行路径', (type, cancel, watchdog, timeout, sdk, session) => {
  const host = hostPolicy(type);
  expect(host.cancel).toBe(cancel);
  expect(host.watchdog).toBe(watchdog);
  expect(host.compactTimeoutMs).toBe(timeout);
  expect(engineTools(type).route === 'sdk').toBe(sdk);
  expect(scheduledViaSession(type)).toBe(session);
  expect(!!host.autoTurnExitPlan).toBe(session);
});
