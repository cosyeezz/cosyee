// 七家引擎的账本计费类型：新账本与旧账本（Manager）逐项一致，只有查不到的账号不同。
import { expect, it } from 'vitest';
import { Manager } from '../../claude/manager.js';
import { ledgerAccountKind, type LedgerAccountSources } from './ledgerAccountKind.js';

const claude = { dirFor: (id: string) => id === 'gone' ? undefined : '/' + id,
  isKiro: (id: string) => id === 'kiro', isApi: (id: string) => id === 'api' };
const keyed = { accountFor: (id: string) => id === 'gone' ? null : { id },
  accountKind: (id: string) => id === 'api' ? 'api' as const : 'subscription' as const };
const sources: LedgerAccountSources = { claude, codex: keyed, pi: keyed, known: (_engine, id) => id !== 'gone' };
const old = (type: string, id: string) => Manager.prototype['resolveLedgerAccountKind'].call(
  { accounts: claude, codexAccountKind: keyed.accountKind, piAccountKind: keyed.accountKind } as never, type as never, id);

it.each([
  ['claude', 'plan', 'subscription'], ['claude', 'api', 'api'], ['claude', 'kiro', 'kiro'],
  ['codex', 'plan', 'subscription'], ['codex', 'api', 'api'],
  ['pi', 'plan', 'subscription'], ['pi', 'api', 'api'],
  ['agy', 'any', 'subscription'], ['codebuddy', 'any', 'subscription'],
  ['dsh', 'any', 'api'], ['kirocli', 'any', 'kiro'],
])('%s 的 %s 账号记为 %s，与旧账本一致', (type, id, kind) => {
  expect(ledgerAccountKind(type, id, sources)).toBe(kind);
  expect(old(type, id)).toBe(kind);
});

it.each(['claude', 'codex', 'pi', 'agy', 'codebuddy', 'dsh', 'kirocli'])('%s 的账号查不到时不猜', type => {
  expect(ledgerAccountKind(type, 'gone', sources)).toBeUndefined();
});

it('账号服务还没就绪或引擎不认识时不猜', () => {
  const none: LedgerAccountSources = { known: () => false };
  for (const type of ['claude', 'codex', 'pi', 'other']) expect(ledgerAccountKind(type, 'plan', none)).toBeUndefined();
});
