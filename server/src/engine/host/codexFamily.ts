import { isIsolatedDir, isolatedAccountsRoot } from '../../accounts/isolated.js';
import { agyAccountsRoot, codexAccountsRoot, isSafeId } from '../../paths.js';
import { createAgyAdapter as agy } from '../adapters/agy/index.js';
import { createCodexAdapter as codex } from '../adapters/codex/index.js';

export function createAgyAdapter(options: Parameters<typeof agy>[0]) {
  return agy(options, dir => isIsolatedDir(dir, 'agy') ? isolatedAccountsRoot('agy') : agyAccountsRoot(), isIsolatedDir);
}

export function createCodexAdapter(options: Parameters<typeof codex>[0]) {
  return codex(options, codexAccountsRoot, isIsolatedDir, isSafeId);
}
