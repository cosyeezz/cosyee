import { ApplicationPriority } from './applicationPriority.js';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.useRealTimers(); });

it('does not give a child or empty delta credit for a foreground reply', async () => {
  const priority = new ApplicationPriority();
  priority.begin('a');
  priority.begin('b');
  const frame = (text: string) => ({ type: 'stream_event', event: { delta: { type: 'text_delta', text } } });
  const done = vi.fn();
  const wait = priority.beforeRetry().then(done);
  try {
    priority.observe('a', { ...frame('child'), parent_tool_use_id: 'child' });
    priority.observe('a', frame(''));
    priority.observe('b', { type: 'result' });
    await new Promise<void>(resolve => setTimeout(resolve, 25));
    expect(done).not.toHaveBeenCalled();
    priority.observe('a', frame('yes'));
    await wait;
    expect(done).toHaveBeenCalledTimes(1);
  } finally { priority.close(); }
});

it('bounds a burst even when requests keep arriving and never produce text', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const priority = new ApplicationPriority();
  try {
    priority.begin('a');
    const wait = priority.beforeRetry();
    await vi.advanceTimersByTimeAsync(200);
    priority.begin('b');
    await vi.advanceTimersByTimeAsync(50);
    await wait;
    expect(vi.getTimerCount()).toBe(0);
  } finally { priority.close(); }
});
