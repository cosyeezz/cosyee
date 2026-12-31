import type { VmDirectory } from '@cosyee/shared';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse, resolve, sep, win32 } from 'node:path';
import { fault } from '../engine/contract.js';
import {
  accountsRoot, agyAccountsRoot, baseClaudeHome, baseCodexHome, codebuddyAccountsRoot,
  codexAccountsRoot, dshAccountsRoot, kirocliHomeRoot, piAccountsRoot, subagentAccountsRoot,
} from '../paths.js';
import { drvfs, macPaths, validGuestDirectory } from './paths.js';

const invalid = () => fault('INVALID_ARGUMENT', '额外目录必须是独立的本地目录，不能包含凭据、链接或重叠路径');
const key = (path: string) => resolve(path).toLowerCase();
const contains = (root: string, path: string, slash: string) => path === root || path.startsWith(root + slash);
const overlaps = (a: string, b: string, slash: string) => contains(a, b, slash) || contains(b, a, slash);

/** Compare whole components, including the inverse case (export of a credential root's parent). */
export function checkDirectoryAccess(host: string, home: string, workspace = false) {
  const path = key(host);
  const user = homedir();
  if (!workspace && path.split(sep).some(part => ['.claude', '.claude-accounts', '.claude-subagents', '.codex', '.ssh',
    '.aws', '.kiro', '.pi', '.dsh', '.codebuddy', '.gemini', 'engine-isolated'].includes(part))) throw invalid();
  const roots = [accountsRoot(), subagentAccountsRoot(), baseClaudeHome(), baseCodexHome(), agyAccountsRoot(),
    codebuddyAccountsRoot(), codexAccountsRoot(), dshAccountsRoot(), kirocliHomeRoot(), piAccountsRoot(),
    ...['.claude', '.codex', '.kiro', '.aws', '.ssh', '.pi', '.dsh', '.codebuddy', '.gemini', '.config',
      '.local/share/kiro', '.antigravity'].map(name => join(user, name))];
  // Built-in skills and the default collaboration workspace are existing on-demand grants, not extra exports.
  if (!workspace || !['collab-workspace', 'builtin', 'claude-plugin'].some(name => contains(key(join(home, name)), path, sep))) {
    roots.push(home);
  }
  if (roots.some(root => overlaps(path, key(root), sep))) throw invalid();
}

export function overlapsHost(a: string, b: string) {
  return overlaps(key(a), key(b), sep);
}

export async function validateDirectories(dirs: VmDirectory[], home: string): Promise<VmDirectory[]> {
  if (!Array.isArray(dirs) || dirs.length > 64 || !home) throw invalid();
  const result: VmDirectory[] = [];
  for (const dir of dirs) {
    if (!dir || typeof dir.host !== 'string' || typeof dir.guest !== 'string' || typeof dir.readOnly !== 'boolean'
      || !validGuestDirectory(dir.guest)) throw invalid();
    const { host: raw, guest, readOnly } = dir;
    const windows = process.platform === 'win32';
    (windows ? drvfs : macPaths).toGuest(raw);
    const host = resolve(raw);
    if (host === parse(host).root || (windows && win32.parse(host).root.length !== 3)) throw invalid();
    checkDirectoryAccess(host, home);
    if (result.some(other => overlapsHost(other.host, host) || overlaps(other.guest, guest, '/'))) throw invalid();
    try {
      const info = await lstat(host);
      if (!info.isDirectory() || info.isSymbolicLink() || key(await realpath(host)) !== key(host)) throw invalid();
    } catch { throw invalid(); }
    result.push({ host, guest, readOnly });
  }
  return result;
}
