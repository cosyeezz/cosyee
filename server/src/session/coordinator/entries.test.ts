import { expect, it, vi } from 'vitest';
import { createEntries } from './entries.js';

it.each(['退出', '替换', '换号', '受管', '换任务', '无实例换绑', '撤销许可'])('委派补发等待配置期间%s不投递也不确认', async change => {
  const id = 'session', runner = { alive: true, accountId: 'a' };
  const jobs = { hasPendingNotification: () => true, ackNotification: vi.fn() };
  const opts = { allowSpawn: ['无实例换绑', '撤销许可'].includes(change) };
  const runners = new Map<string, typeof runner>(), delegateJobs = new Map([[id, jobs]]);
  if (!opts.allowSpawn) runners.set(id, runner);
  let controlled = false, binding = 'a';
  const send = vi.fn();
  const port = {
    runners, delegateJobs, send, controlledOwner: () => controlled, cwdOf: new Map([[id, 'cwd']]),
    purging: new Set(), activeAccountSwitches: new Set(), activeHandoffs: new Map(),
    coordinator: { isDraining: () => false, isHolding: () => false }, isQuotaCompactActive: () => false,
    engineIdOf: () => 'claude', deliveryAccount: () => binding, checkRunnerAccount: vi.fn(),
    resolveConfig: vi.fn(async () => {
      await Promise.resolve();
      if (change === '退出') runner.alive = false;
      if (change === '替换') runners.set(id, { ...runner });
      if (change === '换号') runner.accountId = 'b';
      if (change === '受管') controlled = true;
      if (change === '换任务') delegateJobs.set(id, { ...jobs });
      if (change === '无实例换绑') binding = 'b';
      if (change === '撤销许可') opts.allowSpawn = false;
    }),
  };
  const entries = createEntries(port as unknown as Parameters<typeof createEntries>[0]);
  expect(await entries.delegate(id, { resultId: 'result' } as Parameters<typeof entries.delegate>[1], opts)).toBe(false);
  expect(port.resolveConfig).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  expect(jobs.ackNotification).not.toHaveBeenCalled();
});
