import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AUTO_CONTINUE_TEXT, type EngineCompaction } from '@cosyee/shared';
import type { RunnerInit, TurnEndInfo } from '../../claude/runnerTypes.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import type { DriverEvent } from '../contract.js';
import { fixture } from '../runtime/fake-adapter.js';
import { createV2MainEngine } from './mainEngine.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const config = { model: 'one', effort: 'default' } as const;
const event = (phase: EngineCompaction['phase']): DriverEvent => ({
  kind: 'compaction',
  data: { trigger: 'manual', phase },
});

it('等价 compactFlow.test.ts:910-948：request_compaction 有运行中后台委派时，压缩轮收尾并自动发出续接消息', async () => {
  const database = join(process.env.COSYEE_HOME!, `cosyee-compact-bg-${randomUUID()}.sqlite`);
  const f = fixture(true, { database });
  const { store } = f.registry;
  const sessionId = 's-compact-bg';
  store.save({
    sessionId, kind: 'chat', account: { type: 'claude', machine: f.registry.machine, accountId: 'a' },
    cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1,
  });

  const compact = vi.fn((emit: (e: DriverEvent) => void) => {
    emit(event('running'));
    emit(event('done'));
  });
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const { start } = driver;
    driver.start = async (spec, emit) => ({
      ...await start(spec, emit),
      async compact() { compact(emit); },
    });
    return driver;
  };
  f.registry.register({
    ...f.adapter,
    type: 'claude',
    accounts: async () => (await f.adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type: 'claude' } })),
  });

  const jobs = new DelegateJobs({ sessionId });
  vi.spyOn(jobs, 'list').mockReturnValue([
    {
      conversationId: 'bg-job-1',
      description: '后台分析任务',
      state: 'running',
    } as ReturnType<DelegateJobs['list']>[number],
  ]);

  const ends: TurnEndInfo[] = [];
  const shown: { text: string; origin?: string }[] = [];
  const main = createV2MainEngine({
    engine: 'claude',
    accountId: 'a',
    nativeId: () => undefined,
    init: {
      sessionId,
      delegateJobs: jobs,
      cwd: '/work',
      config,
      decisions: {
        compactContext: ({ phase }: { phase: string }) => (phase === 'before' ? '整理提示' : '【纪要】保留步骤 B'),
        resetCycle() {},
      },
      hooks: {
        onStatus() {},
        onExit() {},
        onSettings() {},
        onTurnEnd: (info: TurnEndInfo) => ends.push(info),
        onEvent: (e: { type?: string; text?: string; origin?: string }) => {
          if (e?.type === 'cosyee_user') shown.push({ text: e.text ?? '', origin: e.origin });
        },
      },
    } as unknown as RunnerInit,
    open: () => f.registry.session(sessionId),
  });
  cleanups.push(async () => {
    main.shutdown();
    await main.whenClosed().catch(() => {});
    await f.dispose();
  });

  // 第一轮：用户发送消息后模型调用 request_compaction，结束该轮后触发自动压缩并自动续接
  f.script([{ kind: 'gate', id: 'turn1' }]);
  main.send('TRIGGER_REQUEST_COMPACT', config);
  await expect.poll(() => f.requests.length, { timeout: 3000 }).toBe(1);
  main.requestCompaction('keep plan next: step B');
  f.release('turn1');

  // 压缩收尾后应自动发出 AUTO_CONTINUE_TEXT 续接消息，且模型侧携带进行中后台任务提示
  await expect.poll(() => shown.map(s => s.text), { timeout: 4000 }).toEqual([
    'TRIGGER_REQUEST_COMPACT',
    AUTO_CONTINUE_TEXT,
  ]);
  expect(shown[1]).toEqual({ text: AUTO_CONTINUE_TEXT, origin: 'continue' });
  expect(compact).toHaveBeenCalledOnce();
  const lastModelText = f.requests.at(-1)!.messages
    .flatMap(m => m.content.map(c => (c.type === 'text' ? c.text : '')))
    .join('');
  expect(lastModelText).toContain(AUTO_CONTINUE_TEXT);
  expect(lastModelText).toContain('bg-job-1');
  expect(lastModelText).toContain('后台分析任务');
  expect(ends.some(e => e.ok)).toBe(true);
});
