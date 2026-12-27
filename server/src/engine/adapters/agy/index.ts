import { migrateSession } from './migrate.js';
import { createAdapter, type HostOptions } from '../codex/common/host.js';
import { createAgyDriver, type AgyOptions } from './driver.js';

export function createAgyAdapter(options: HostOptions & AgyOptions, root: (dir: string) => string,
  isIsolatedDir: Parameters<typeof createAdapter>[4]) {
  return createAdapter('agy', options, async ctx => createAgyDriver(ctx, options),
    root, isIsolatedDir, migrateSession);
}
