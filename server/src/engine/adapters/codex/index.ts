import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { codexAccountsRoot } from '../../../paths.js';
import { migrateSession } from '../../../delegate/migrate/codex.js';
import { fault } from '../../contract.js';
import { compactedIn } from '../compacted.js';
import { createAdapter, type HostOptions } from './common/host.js';
import { createCodexDriver, type CodexOptions } from './driver.js';

export function createCodexAdapter(options: HostOptions & CodexOptions) {
  const codex = createAdapter('codex', options, async ctx => createCodexDriver(ctx, options), codexAccountsRoot, migrateSession);
  codex.compactedAfter = async ({ native, accountId, since }) => {
    const root = path.join((await codex.site(accountId, 'host')).home, 'sessions');
    const files = await readdir(root, { recursive: true }).catch(() => []);
    const file = files.find(name => name.endsWith(`${native.id}.jsonl`));
    if (!native.id || !file) throw fault('SESSION_NOT_FOUND', '未找到 Codex 会话记录');
    return compactedIn(path.join(root, file), since, '"compacted"', e => e.type === 'compacted');
  };
  return codex;
}
