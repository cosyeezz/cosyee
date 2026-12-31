import fs from 'node:fs';
import path from 'node:path';
import { claudeIdentityHash, localHash, oauthIdentity, readClaudeJsonAsync } from '../account.js';
import { baseClaudeHome, codexDefaultAccountHome } from '../paths.js';
import { API_FILE } from './api-config.js';
import { CODEBUDDY_LOGGED_OUT_MARKERS, credFileIn } from './codebuddy-env.js';
import { outsideHost } from './isolated.js';
import type { AccountRecord } from './database.js';

// 只在采集和核验边界读元数据。改写即失效，不区分续期与换号。
function stampOf(s: fs.BigIntStats) {
  if (s.isFile() && s.size > 0n) return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

export async function isolatedBinding(dir: string, expected?: string | null) {
  try {
    const file = path.join(dir, '.credentials.json');
    const credential = stampOf(await fs.promises.stat(file, { bigint: true }));
    const identity = localHash(oauthIdentity((await readClaudeJsonAsync(dir))?.oauthAccount));
    if (identity && credential && (!expected || expected === identity)) return `vm:${credential}/${identity}`;
  } catch { /* 缺证不能沿用旧样本 */ }
}

function stamp(file: string): string | undefined {
  try {
    return stampOf(fs.statSync(file, { bigint: true }));
  } catch { /* 缺证不能沿用旧样本 */ }
}

type Origin = Pick<AccountRecord, 'family' | 'id' | 'dir' | 'api'> & Partial<Pick<AccountRecord, 'place' | 'directoryPlace' | 'guest'>>;
const bindings: Partial<Record<Origin['family'], (row: Origin) => string | undefined>> = {
  claude({ id, dir, api }) {
    if (api) return api.kind === 'kiro' && dir ? stamp(path.join(dir, API_FILE)) : undefined;
    if (id !== 'default' && !dir) return;
    const home = id === 'default' ? null : dir;
    if (!home && outsideHost(baseClaudeHome())) return;
    const credential = stamp(path.join(home ?? baseClaudeHome(), '.credentials.json'));
    const identity = claudeIdentityHash(home);
    return credential && identity ? `${credential}/${identity}` : undefined;
  },
  agy: ({ dir }) => dir ? stamp(path.join(dir, 'antigravity-oauth-token')) : undefined,
  codex({ id, dir }) {
    const home = dir ?? (id === 'default' ? codexDefaultAccountHome() : null);
    if (!dir && outsideHost(home)) return;
    return home ? stamp(path.join(home, 'auth.json')) : undefined;
  },
  codebuddy({ dir }) {
    if (!dir) return;
    const file = credFileIn(dir);
    try {
      for (const marker of CODEBUDDY_LOGGED_OUT_MARKERS) {
        if (fs.lstatSync(path.join(path.dirname(file), marker), { throwIfNoEntry: false })) return;
      }
      return stamp(file);
    } catch { return; }
  },
};

export function quotaBinding(row: Origin) {
  if (row.guest) return `guest:${row.guest.vmId}:${row.guest.engine}:${row.id}:${row.guest.generation}`;
  if (row.place === 'vm' || row.directoryPlace || outsideHost(row.dir)) return;
  return bindings[row.family]?.(row);
}
