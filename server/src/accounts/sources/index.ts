import type { AccountFamily, AccountRow } from '@cosyee/shared';
import type { AccountSource } from './types.js';
import { claude } from './claude.js';
import { agy } from './agy.js';
import { codex } from './codex.js';
import { pi } from './pi.js';
import { codebuddy } from './codebuddy.js';
import { dsh } from './dsh.js';

const sources: { [F in AccountFamily]: AccountSource<F> } = { claude, agy, codex, pi, codebuddy, dsh };

export function accountSource<F extends AccountFamily>(family: F): AccountSource<F> {
  return sources[family];
}

export function canHideLocal(family: AccountFamily): family is 'claude' | 'codex' {
  return sources[family]?.localDefault?.hideable === true;
}

export function ledgerName(row: AccountRow) {
  return row.label || accountSource(row.family).ledgerName(row) || (row.isDefault ? '默认账号' : null);
}
