import { expect, it, vi } from 'vitest';
import { engineCliPool } from './cliPool.js';
import type { LocalDualRuntime } from './localTypes.js';

it('引擎没打开时按没有进程处理，打开后读同一类型的实时数量并转发重启', () => {
  let runtime: LocalDualRuntime | undefined;
  const pool = engineCliPool(() => runtime, 'kirocli');
  expect(pool.stats()).toEqual({ processes: 0 });
  expect(pool.runningCount()).toBe(0);
  expect(pool.stopAll(true)).toEqual({ stopped: true, running: 0 });
  expect(() => pool.retireAll()).not.toThrow();

  const stopAll = vi.fn((_type: string, force?: boolean) => ({ stopped: !!force, running: 1 }));
  const retire = vi.fn();
  runtime = { running: (t: string) => t === 'kirocli' ? 2 : 9, busy: (t: string) => t === 'kirocli' ? 1 : 9, retire, stopAll } as unknown as LocalDualRuntime;
  expect(pool.stats()).toEqual({ processes: 2 });
  expect(pool.runningCount()).toBe(1);
  expect(pool.stopAll()).toEqual({ stopped: false, running: 1 });
  expect(pool.stopAll(true)).toEqual({ stopped: true, running: 1 });
  expect(stopAll.mock.calls).toEqual([['kirocli', undefined], ['kirocli', true]]);
  pool.retireAll();
  expect(retire).toHaveBeenCalledWith('kirocli');
});
