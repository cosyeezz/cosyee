import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { migrateSession } from './migrate.js';
import { fault } from '../../contract.js';
import { compactedIn } from '../compacted.js';
import { createAdapter, type HostOptions } from './common/host.js';
import { createCodexDriver, type CodexOptions } from './driver.js';

export function createCodexAdapter(options: HostOptions & CodexOptions, root: (dir: string) => string,
  isIsolatedDir: Parameters<typeof createAdapter>[4], isSafeId: (id: string) => boolean) {
  const codex = createAdapter('codex', options, async ctx => createCodexDriver(ctx, options), root, isIsolatedDir, o => migrateSession(o, isSafeId));
  codex.compactedAfter = async ({ native, accountId, since }) => {
    const root = path.join(await codex.directory(accountId), 'sessions');
    const files = await readdir(root, { recursive: true }).catch(() => []);
    const file = files.find(name => name.endsWith(`${native.id}.jsonl`));
    if (!native.id || !file) throw fault('SESSION_NOT_FOUND', '未找到 Codex 会话记录');
    return compactedIn(path.join(root, file), since, '"compacted"', e => e.type === 'compacted');
  };
  return codex;
}
