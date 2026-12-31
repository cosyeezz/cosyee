import rules from '../../../engine-host/account-auth.json' with { type: 'json' };

/** Same resource as the one hashed and shipped with account_store.py. */
export const accountAuth = rules;
export type AccountEngine = keyof typeof rules;
export interface GuestAccount { engine: AccountEngine; accountId: string }
export interface AccountFile { name: string; size: number; sha256: string }
export type AccountTx = GuestAccount & { txId: string };
export type AccountRequest =
  | (AccountTx & { op: 'begin'; relogin?: boolean })
  | (AccountTx & { op: 'commit' | 'rollback' | 'purge' })
  | (AccountTx & { op: 'import'; files: AccountFile[] })
  | (AccountTx & { op: 'put'; file: AccountFile })
  | (GuestAccount & { op: 'inspect'; txId?: string; files?: boolean })
  | { op: 'recover' };
export type AccountState = 'ready' | 'verified' | 'committed' | 'rolled_back' | 'purged';
export interface AccountReceipt { txId: string; state: AccountState; generation: number }
export interface AccountInspection {
  exists: boolean;
  generation: number;
  /** Only with files: true, which needs the account unused. */
  files: Omit<AccountFile, 'sha256'>[];
  state: AccountState | 'unknown';
  txGeneration: number | null;
}
export interface AccountRecovery {
  transactions: (GuestAccount & (AccountReceipt | { state: 'busy' }))[];
}
export type AccountResult<R extends AccountRequest> =
  | { ok: true; result: R extends { op: 'inspect' } ? AccountInspection : R extends { op: 'recover' } ? AccountRecovery : AccountReceipt }
  | { ok: false; error: 'vm_not_running' | 'busy' | 'timeout' | 'disconnected' | 'rejected' };

/** One JSON line, then exactly the declared raw bytes in manifest order. */
export function accountHeader(request: AccountRequest): Buffer {
  const header = Buffer.from(JSON.stringify(request) + '\n');
  if (header.length > 2 ** 20) throw new Error('Account manifest too large');
  return header;
}
