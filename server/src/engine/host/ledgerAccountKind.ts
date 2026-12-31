import { MAIN_ENGINES, isMainEngineId, type MainEngineId } from '@cosyee/shared';
import type { UsageLedgerOptions } from './usageLedger.js';

type Kind = NonNullable<ReturnType<UsageLedgerOptions['accountKind']>>;
interface KeyedAccounts { accountFor(id: string): unknown; accountKind(id: string): Kind }

type Billing = typeof MAIN_ENGINES[MainEngineId]['ledger']['billing'];
type EnginesWith<B extends Billing> = { [K in MainEngineId]: typeof MAIN_ENGINES[K]['ledger']['billing'] extends B ? K : never }[MainEngineId];
function resolvesBy<B extends Billing>(engine: MainEngineId, billing: B): engine is EnginesWith<B> {
  return MAIN_ENGINES[engine].ledger.billing === billing;
}

export interface LedgerAccountSources {
  claude?: { guestAccount?(id: string): { api: boolean; source?: unknown } | undefined; dirFor(id: string): string | null | undefined; isKiro(id: string): boolean; isApi(id: string): boolean } | null;
  codex?: KeyedAccounts | null;
  pi?: KeyedAccounts | null;
  /** 其余引擎的账号还能不能查到 */
  known(engine: EnginesWith<Kind>, id: string): boolean;
}

/** 只认查得到的账号。查不到不猜计费类型，账本会等下次再核对。 */
export function ledgerAccountKind(type: string, id: string, sources: LedgerAccountSources): Kind | undefined {
  if (!isMainEngineId(type)) return undefined;
  if (resolvesBy(type, 'account')) {
    const accounts = sources[type];
    return accounts?.accountFor(id) ? accounts.accountKind(id) : undefined;
  }
  if (!resolvesBy(type, 'directory')) return sources.known(type, id) ? MAIN_ENGINES[type].ledger.billing : undefined;
  const claude = sources[type];
  const guest = claude?.guestAccount?.(id);
  if (guest) return guest.source ? guest.api ? 'api' : 'subscription' : undefined;
  if (claude?.dirFor(id) === undefined) return undefined;
  return claude.isKiro(id) ? 'kiro' : claude.isApi(id) ? 'api' : 'subscription';
}
