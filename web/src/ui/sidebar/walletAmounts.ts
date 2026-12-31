import type { UnifiedQuotaSnapshot } from '@cosyee/shared';

/** 未知币种保留币种代码；不换算或合并不同币种。 */
export function formatMoney(amount: number, currency: string): string {
  const code = currency.toUpperCase();
  const sign = code === 'CNY' ? '¥' : code === 'USD' ? '$' : '';
  return sign ? `${amount < 0 ? '-' : ''}${sign}${Math.abs(amount).toFixed(2)}` : `${amount.toFixed(2)} ${currency}`;
}

export function walletAmounts(q: UnifiedQuotaSnapshot) {
  if (q.family !== 'dsh' || q.sampledAt == null) return;
  const amounts = q.windows.flatMap(w =>
    w.kind === 'balance' && w.currency && w.amount != null && Number.isFinite(w.amount) && !w.unavailableReason
      ? [formatMoney(w.amount, w.currency)] : []);
  if (amounts.length) return { amounts, low: q.windows.some(w => w.severity === 'critical') };
}
