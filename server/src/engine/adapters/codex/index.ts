import { codexAccountsRoot } from '../../../paths.js';
import { migrateSession } from '../../../delegate/migrate/codex.js';
import { createAdapter, type HostOptions } from './common/host.js';
import { createCodexDriver, type CodexOptions } from './driver.js';

export function createCodexAdapter(options: HostOptions & CodexOptions) {
  return createAdapter('codex', options, async ctx => createCodexDriver(ctx, options), codexAccountsRoot, migrateSession);
}
