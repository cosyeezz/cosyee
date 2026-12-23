// ScheduleService 与新引擎 createScheduledAgent + RuntimeRegistry 联合测试：
// 定时任务走新引擎执行器到出结果、持久化运行记录、复用会话与失败回传。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerMsg } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegateBackend } from '../../delegate/backend.js';
import { SqliteSchedulerPersist } from '../../scheduler/db.js';
import { Scheduler } from '../../scheduler/engine.js';
import { ScheduleService } from '../../scheduler/tasks.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createScheduledAgent } from './automation.js';

let tmp: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sched-v2-'));
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  expect(path.dirname(tmp)).toBe(os.tmpdir());
  expect(path.basename(tmp)).toMatch(/^cosyee-sched-v2-/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('ScheduleService 与新引擎执行器联合', () => {
  it('定时任务走新引擎执行器执行到出结果，记录运行日志并支持会话复用与失败状态', async () => {
    const cwd = path.join(tmp, 'work');
    fs.mkdirSync(cwd, { recursive: true });

    const fake = fakeAdapter('local');
    const adapter = {
      ...fake.adapter,
      type: 'claude' as const,
      async accounts() {
        return [{ ref: { machine: 'local', type: 'claude', accountId: 'a' }, label: 'A', state: 'ready' as const, isDefault: true, disabled: false }];
      },
    };
    const registry = createHostTestRegistry([adapter], { database: ':memory:' });
    cleanups.push(() => registry.dispose());

    const runAgent = createScheduledAgent({
      engine: { registry, toolkitCommand: 'cosyee-toolkit' },
      supports: backend => backend === 'claude',
      owns: sessionId => registry.store.get(sessionId)?.kind === 'automation',
    });

    const db = new SqliteSchedulerPersist(':memory:');
    const engine = new Scheduler();
    const sendNotice = vi.fn(async () => true);
    const broadcast = vi.fn();
    const legacyBackendRun = vi.fn();
    const service = new ScheduleService({
      db,
      engine,
      manager: { sendNotice } as never,
      vault: { revealParam: () => null },
      workspaces: { list: () => ({ list: [] }) } as never,
      peers: { selfName: () => 'me' },
      backendFor: () => ({ run: legacyBackendRun }) as unknown as DelegateBackend,
      defaultClaudeAccount: () => 'a',
      toolkitCommand: 'cosyee-toolkit',
      broadcast: broadcast as unknown as (msg: ServerMsg) => void,
      runAgent,
    });
    cleanups.push(() => { service.close(); });
    service.start();

    // 1. 新建会话运行定时任务：走新引擎执行器并产出结果
    fake.script([{ kind: 'text', text: '巡检正常：无异常项' }, { kind: 'end' }]);
    const task = service.create({
      name: '新引擎巡检',
      trigger: { type: 'interval', everyMs: 60_000 },
      payload: {
        kind: 'agent',
        backend: 'claude',
        cwd,
        prompt: '执行一次系统巡检',
        session: 'reuse',
      },
      notify: { on: ['success', 'failure'], channels: ['session'], sessionId: 'main-s1' },
    });

    await engine.runNow('user:' + task.id);
    const runs1 = service.runs(task.id, 10);
    expect(runs1).toHaveLength(1);
    expect(runs1[0]).toMatchObject({
      status: 'ok',
      summary: expect.stringContaining('巡检正常：无异常项'),
    });
    const firstSessionId = runs1[0]!.sessionId;
    expect(firstSessionId).toBeTruthy();
    expect(registry.store.get(firstSessionId!)?.kind).toBe('automation');
    expect(legacyBackendRun).not.toHaveBeenCalled();
    expect(sendNotice).toHaveBeenCalledTimes(1);

    // 2. 再次运行：reuse 模式复用同一个新引擎会话
    fake.script([{ kind: 'text', text: '第二次巡检完成' }, { kind: 'end' }]);
    await engine.runNow('user:' + task.id);
    const runs2 = service.runs(task.id, 10);
    expect(runs2).toHaveLength(2);
    expect(runs2[0]).toMatchObject({
      status: 'ok',
      sessionId: firstSessionId,
      summary: expect.stringContaining('第二次巡检完成'),
    });

    // 3. 新引擎回合报错时，ScheduleService 记为 fail
    fake.script([{ kind: 'fail', code: 'INTERNAL' }]);
    await engine.runNow('user:' + task.id);
    const runs3 = service.runs(task.id, 10);
    expect(runs3).toHaveLength(3);
    expect(runs3[0]!.status).toBe('fail');
  });
});
