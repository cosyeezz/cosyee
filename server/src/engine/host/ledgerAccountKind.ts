import type { UsageLedgerOptions } from './usageLedger.js';

type Kind = NonNullable<ReturnType<UsageLedgerOptions['accountKind']>>;
interface KeyedAccounts { accountFor(id: string): unknown; accountKind(id: string): Kind }

export interface LedgerAccountSources {
  claude?: { dirFor(id: string): string | null | undefined; isKiro(id: string): boolean; isApi(id: string): boolean } | null;
  codex?: KeyedAccounts | null;
  pi?: KeyedAccounts | null;
  /** 其余引擎的账号还能不能查到 */
  known(engine: 'agy' | 'codebuddy' | 'dsh' | 'kirocli', id: string): boolean;
}

/** 只认查得到的账号。查不到不猜计费类型，账本会等下次再核对。 */
export function ledgerAccountKind(type: string, id: string, sources: LedgerAccountSources): Kind | undefined {
  if (type === 'codex' || type === 'pi') {
    const accounts = sources[type];
    return accounts?.accountFor(id) ? accounts.accountKind(id) : undefined;
  }
  if (type === 'agy' || type === 'codebuddy' || type === 'dsh' || type === 'kirocli') {
    if (!sources.known(type, id)) return undefined;
    return type === 'dsh' ? 'api' : type === 'kirocli' ? 'kiro' : 'subscription';
  }
  const { claude } = sources;
  if (type !== 'claude' || claude?.dirFor(id) === undefined) return undefined;
  return claude.isKiro(id) ? 'kiro' : claude.isApi(id) ? 'api' : 'subscription';
}
