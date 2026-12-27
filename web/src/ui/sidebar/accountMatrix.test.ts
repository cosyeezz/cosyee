import { expect, it } from 'vitest';
import type { LedgerSummary } from '@cosyee/shared';
import { sourceBrand } from '../context/cost';
import { brandOf, creditSplit, EMPTY_TOTALS } from '../ledger/overviewModel';
import { hasQuotaData } from './quotaBoardData';

for (const [backend, kind, quota, dedicated] of [
  ['claude', 'claude', true, false], ['agy', 'agy', true, false], ['codex', 'codex', true, false],
  ['pi', 'pi', false, false], ['codebuddy', 'codebuddy', true, true], ['dsh', 'dsh', false, false],
  ['kirocli', 'kiro', true, false],
] as const) {
  it(`${backend}：额度资格与账本积分分组互不推导`, () => {
    expect(brandOf(backend)).toBe(kind);
    expect(sourceBrand(backend)).toBe(kind);
    expect(hasQuotaData(kind, { authMode: 'chatgpt' })).toBe(quota);
    const totals = { ...EMPTY_TOTALS, credits: 3 };
    const summary = { tree: [{ backend, ...totals }] } as LedgerSummary;
    const split = dedicated ? { codebuddy: 3, other: 0 } : { codebuddy: 0, other: 3 };
    expect(creditSplit(summary, { level: 'backend', backend, totals })).toEqual(split);
    expect(creditSplit(summary, { level: 'all', backend: null, totals })).toEqual(split);
  });
}

it('API、虚拟机 Kiro、Codex 密钥、DSH 自定地址不提供看板额度', () => {
  expect(hasQuotaData('api')).toBe(false);
  expect(hasQuotaData('kiro', { kiro: { vm: true } })).toBe(false);
  expect(hasQuotaData('codex', { authMode: 'apiKey' })).toBe(false);
  expect(hasQuotaData('dsh', { authMode: 'apiKey' })).toBe(true);
  expect(hasQuotaData('dsh', { authMode: 'account', baseUrl: 'custom' })).toBe(false);
});
