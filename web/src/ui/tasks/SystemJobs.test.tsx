// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ScheduleJobSnapshot } from '@cosyee/shared';
import { SystemJobs } from './SystemJobs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('按完整实例 id 操作并独立加载历史', async () => {
  const jobs = ['a', 'b', 'c', 'd', 'e'].map((key): ScheduleJobSnapshot => ({
    id: `refresh:${key}`, baseId: 'refresh', key, title: key === 'b' ? '账号 B' : '续期',
    group: 'browser', owner: 'browser', lane: 'network', cost: 'low',
    critical: key === 'd', kind: key === 'e' ? 'observe' : 'internal',
    paused: key === 'c', enabled: true, running: false, nextAt: null,
    lastRunAt: null, lastDurationMs: null, lastError: null, runCount: 0, skipCount: 0, attempt: 0,
  }));
  const client = { action: vi.fn(async () => {}), history: vi.fn(async () => []) };
  const host = document.createElement('div');
  const root = createRoot(host);
  const click = async (selector: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  };
  try {
    act(() => root.render(<SystemJobs jobs={jobs} error={null} client={client} onChanged={vi.fn()} />));
    await click('.cz-tasks-sys__main');
    expect(host.querySelectorAll('.cz-tasks-sys__inst .cz-tasks-sys__acts button')).toHaveLength(5);
    await click('[aria-label="暂停 a"]');
    await click('[aria-label="立即运行 账号 B"]');
    await click('[aria-label="恢复 c"]');
    expect(client.action.mock.calls).toEqual([['refresh:a', 'pause'], ['refresh:b', 'run'], ['refresh:c', 'resume']]);
    expect(client.history).not.toHaveBeenCalled();
    await click('.cz-tasks-sys__inst > li:nth-child(2) .cz-tasks-sys__main');
    expect(client.history).toHaveBeenCalledWith('refresh:b');
    expect(host.textContent).toContain('本次启动后还没执行过');
  } finally {
    act(() => root.unmount());
  }
});
