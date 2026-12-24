import { isIsolatedDir, isolatedAccountsRoot } from '../../../accounts/isolated.js';
import { agyAccountsRoot } from '../../../paths.js';
import { migrateSession } from '../../../delegate/migrate/agy.js';
import { createAdapter, type HostOptions } from '../codex/common/host.js';
import { createAgyDriver, type AgyOptions } from './driver.js';

export function createAgyAdapter(options: HostOptions & AgyOptions) {
  return createAdapter('agy', options, async ctx => createAgyDriver(ctx, options),
    dir => isIsolatedDir(dir, 'agy') ? isolatedAccountsRoot('agy') : agyAccountsRoot(), migrateSession);
}
